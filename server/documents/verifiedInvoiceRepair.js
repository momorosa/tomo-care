import { createHash } from "node:crypto"
import { recoverInvoice, addInvoiceToDraft } from "../../shared/invoiceRecovery.js"
import { buildLibrelaReconciliationPlan } from "../lib/librelaReconciliation.js"
import { isVerifiedLibrelaInjectionEvent } from "../lib/librelaEvidence.js"
import { getCareDate } from "../lib/careDates.js"
import { resolveReminderTimingState } from "../reminders/reminderTiming.js"

const route = "/documents/:docId/actions/verified-invoice-repair"
const rpc = "repair_verified_librela_invoice"
const empty = value => Array.isArray(value) && value.length === 0

// The only supported case is a manually accepted fallback with no saved lines.
function candidate(doc, costs, events, runtime) {
    const ex = doc.text_extracted
    if (runtime.mode !== "real" || doc.pet_id !== runtime.petId ||
        doc.status !== "verified" || !["receipt", "invoice"].includes(doc.doc_type) ||
        !doc.doc_date || !doc.updated_at || costs !== 0 || !ex || ex.invoice_repair ||
        !empty(ex.cost_items) || !empty(ex.events) || ex.totals?.paid != null ||
        ex.totals?.currency !== "USD" || ex.doc_date !== doc.doc_date ||
        !ex.notes?.startsWith?.("Automatic extraction did not finish.") ||
        events.some(e => e.doc_id === doc.id && e.event_type !== "reminder")) return null
    const source = recoverInvoice(doc.raw_text)
    if (!source || source.items.some(i => i.service_date !== doc.doc_date)) return null
    const injections = source.items.filter(i => /^injection librela$/i.test(i.label) && i.amount > 0)
    if (injections.length !== 1) return null
    return source
}

export function invoiceRepairCard(doc, costs, events, runtime) {
    if (runtime.mode !== "real" || doc.pet_id !== runtime.petId || doc.status !== "verified") return null
    const audit = doc.text_extracted?.invoice_repair
    if (!audit) return candidate(doc, costs, events, runtime) ? { state: "available" } : null
    const reminder = events.find(e => e.id === audit.reminder_id && e.doc_id === doc.id &&
        e.event_type === "reminder" && e.details_json?.subtype === "Librela" &&
        e.details_json.anchor_event_id === audit.injection_id && e.status === "planned")
    const synced = !!reminder && (reminder.details_json.calendar_sync_status === "synced" ||
        Boolean(reminder.details_json.external_refs?.google_calendar_html_link))
    return {
        state: "saved",
        synced,
        reminderId: reminder && !synced && resolveReminderTimingState(reminder) === "upcoming"
            ? reminder.id : null,
        remind: reminder?.event_date,
        due: reminder?.details_json?.due_date,
    }
}

export function planInvoiceRepair({ doc, costs, events, runtime, patient, today }) {
    const source = candidate(doc, costs, events, runtime)
    if (!source || doc.doc_date > today || !patient?.trim()) return null
    // recoverInvoice validated the table has exactly one patient across all rows.
    const lines = doc.raw_text.split(/\r?\n/).map(s => s.trim().replace(/\s+/g, " ")).filter(Boolean)
    if (lines[lines.indexOf("Sum") + 2]?.toLowerCase() !== patient.trim().toLowerCase()) return null
    if (events.some(e => e.pet_id !== runtime.petId ||
        (isVerifiedLibrelaInjectionEvent(e) && e.event_date >= doc.doc_date))) return null
    const plan = buildLibrelaReconciliationPlan({
        document: { ...doc, text_extracted: addInvoiceToDraft(doc.text_extracted, source) },
        documentEvents: events.filter(e => e.doc_id === doc.id),
        petEvents: events,
    })
    const index = source.items.findIndex(i => /^injection librela$/i.test(i.label) && i.amount > 0)
    if (!plan.actionable || plan.target_reminder || plan.prior_reminders.length !== 1 ||
        plan.expected.anchor_date !== doc.doc_date ||
        plan.assessment.evidence_path !== "cost_items[" + index + "]") return null
    const prior = plan.prior_reminders[0]
    if (!prior.id || !prior.updated_at || !prior.details_json.due_date ||
        prior.details_json.due_date > doc.doc_date || prior.event_date > doc.doc_date ||
        prior.details_json.anchor_event_date >= doc.doc_date || prior.doc_id === doc.id) return null
    const preview = {
        items: source.items, paid: source.paid, previousDue: prior.details_json.due_date,
        ...plan.expected, calendarEligible: plan.expected.reminder_date >= today,
    }
    const token = createHash("sha256").update(JSON.stringify([
        doc.id, doc.pet_id, doc.updated_at, doc.raw_text, doc.text_extracted,
        prior.updated_at, plan.preview_token, preview, today,
    ])).digest("hex")
    return {
        preview: { ...preview, token },
        args: {
            p_doc_id: doc.id, p_pet_id: doc.pet_id, p_doc_version: doc.updated_at,
            p_prior_id: prior.id, p_prior_version: prior.updated_at, p_date: doc.doc_date,
            p_items: source.items, p_paid: source.paid, p_today: today,
            p_evidence_path: plan.assessment.evidence_path,
            p_classifier: plan.assessment.classifier_version,
        },
    }
}

async function readPlan(client, runtime, id) {
    const scope = q => q.eq("pet_id", runtime.petId)
    const [doc, costs, events, patient] = await Promise.all([
        scope(client.from("documents").select("id,pet_id,doc_type,doc_date,updated_at,status,text_extracted,raw_text"))
            .eq("id", id).eq("status", "verified").maybeSingle(),
        scope(client.from("cost_items").select("id", { count: "exact", head: true })).eq("doc_id", id),
        scope(client.from("events").select("id,pet_id,doc_id,event_type,event_date,status,details_json,updated_at",
            { count: "exact" })).or("event_type.in.(injection,reminder),doc_id.eq." + id),
        client.from("pets").select("name").eq("id", runtime.petId).single(),
    ])
    if ([doc, costs, events, patient].some(r => r.error) || events.count !== events.data.length) {
        throw new Error("Incomplete repair context")
    }
    return doc.data && planInvoiceRepair({ doc: doc.data, costs: costs.count, events: events.data,
        patient: patient.data.name, runtime, today: getCareDate() })
}

export function mountInvoiceRepair(router, client, runtime, load = readPlan) {
    const handle = apply => async (req, res) => {
        res.set("Cache-Control", "no-store")
        const fail = (status, error) => res.status(status).json({ ok: false, error })
        const id = req.params.docId
        if (runtime.mode !== "real" || !/^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i.test(id))
            return fail(404, "This invoice repair is unavailable.")
        if (apply && (req.body?.confirmed !== true || !req.body?.token))
            return fail(400, "Compare the receipt and confirm the repair first.")
        try {
            const plan = await load(client, runtime, id)
            if (!plan) return fail(409, "This receipt or the current Librela cycle no longer matches the repair. Refresh and check the record.")
            if (!apply) return res.json({ ok: true, preview: plan.preview })
            if (req.body.token !== plan.preview.token)
                return fail(409, "The record changed. Review a fresh preview before saving.")
            const { data, error } = await client.rpc(rpc, plan.args)
            if (error?.code === "PGRST202" || error?.code === "42883")
                return fail(503, "The database repair function is missing. Check the invoice repair migration.")
            if (error?.code === "P0001")
                return fail(409, "The repair was blocked. Refresh and review the receipt and reminders again.")
            if (error || !data?.next_reminder_id) throw new Error("Unconfirmed repair")
            return res.json({ ok: true })
        } catch {
            return fail(503, apply ? "Could not confirm the save. Reload this receipt to check its status before retrying."
                : "Could not load the repair preview. Check your connection and try again.")
        }
    }
    router.get(route, handle(false))
    router.post(route, handle(true))
}
