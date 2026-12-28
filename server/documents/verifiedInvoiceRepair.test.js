import test from "node:test"
import assert from "node:assert/strict"
import { readFile } from "node:fs/promises"
import { buildManualReviewExtraction } from "../gmail/documentProcessingFallback.js"
import { invoiceRepairCard, mountInvoiceRepair, planInvoiceRepair } from "./verifiedInvoiceRepair.js"

const id = "12345678-0000-4000-8000-123456789000"
const items = [
    ["Routine visit", "$20.00"], ["Other vial", "$45.00"], ["Procedure", "$30.00"],
    ["Injection Librela", "-$5.00"], ["Librela vial", "$50.00"], ["Injection Librela", "$10.00"],
]
function fixture() {
    const doc = { id, pet_id: "pet", status: "verified", doc_type: "receipt",
        updated_at: "2026-05-16T00:00:00Z", doc_date: "2026-05-15", raw_text: [
            "Date", "Patient", "Items", "Price excl.", "Sales Tax", "Qty", "Sales Tax%", "Sales Tax", "Sum",
            ...items.flatMap(([label, price]) => ["05/15/2026", "Poppy", label, price, "1 pc", "0 %", "$0.00", price]),
            "Total", "$0.00", "$150.00", "Payments", "Paid", "$150.00", "To be paid by customer", "$0.00",
        ].join("\n") }
    doc.text_extracted = buildManualReviewExtraction(doc)
    const events = [
        { id: "old", pet_id: "pet", doc_id: "old-receipt", event_type: "reminder", status: "planned",
            updated_at: "2026-04-01T01:00:00Z", event_date: "2026-05-06",
            details_json: { subtype: "Librela", anchor_event_date: "2026-03-25", due_date: "2026-05-13" } },
        { id: "claim", pet_id: "pet", doc_id: id, event_type: "reminder", status: "planned",
            details_json: { subtype: "Insurance claim" } },
    ]
    return { doc, costs: 0, runtime: { mode: "real", petId: "pet" }, events, patient: "Poppy", today: "2026-05-16" }
}

test("verified fallback opens a read-only preview with signed amounts anchored to the positive injection", () => {
    const input = fixture()
    const before = structuredClone(input)
    assert.equal(invoiceRepairCard(input.doc, 0, input.events, input.runtime).state, "available")
    const { args, preview } = planInvoiceRepair(input)
    assert.deepEqual(preview.items.map(i => i.amount), [20, 45, 30, -5, 50, 10])
    assert.equal(preview.paid, 150)
    assert.equal(preview.anchor_date, "2026-05-15")
    assert.equal(preview.reminder_date, "2026-06-26")
    assert.equal(preview.due_date, "2026-07-03")
    assert.equal(args.p_prior_id, "old")
    assert.equal(args.p_evidence_path, "cost_items[5]")
    assert.deepEqual(input, before)
    assert.ok(!JSON.stringify(preview).includes("Poppy"))
    assert.equal(planInvoiceRepair({ ...input, today: "2026-06-27" }).preview.calendarEligible, false)
})

test("rejects unsupported or unsafe sources, competing history and wrong patient", () => {
    for (const change of [
        x => x.runtime.mode = "demo", x => x.runtime.petId = "other", x => x.patient = "Other",
        x => x.doc.status = "needs_review", x => x.costs = 1, x => x.doc.text_extracted.invoice_repair = {},
        x => x.doc.text_extracted.totals.paid = 0, x => x.doc.text_extracted.events = [{}],
        x => x.doc.text_extracted.cost_items = [{}], x => x.doc.text_extracted.notes = "",
        x => x.doc.raw_text = x.doc.raw_text.replace("$150.00", "$150.01"),
        x => x.doc.raw_text = x.doc.raw_text.replace("Procedure", "Injection Librela"),
        x => x.doc.raw_text = x.doc.raw_text.replaceAll("Injection Librela", "Librela vial"),
        x => x.doc.raw_text = x.doc.raw_text.replace("05/15/2026", "05/14/2026"),
        x => x.today = "2026-05-14", x => x.events.shift(),
        x => x.events.push({ ...x.events[0], id: "second" }),
        x => x.events[0].details_json.due_date = "2026-05-16",
        x => x.events.push({ ...x.events[1], event_type: "visit" }),
        ...["2026-05-15", "2026-05-16"].map(event_date => x =>
            x.events.push({ event_date, pet_id: "pet", event_type: "injection", status: "verified",
                details_json: { subtype: "Librela" } })),
    ]) {
        const input = fixture()
        change(input)
        assert.equal(planInvoiceRepair(input), null, String(change))
    }
})

test("the preview expires on any source, care day or prior reminder change", () => {
    const original = planInvoiceRepair(fixture()).preview.token
    for (const change of [x => x.doc.raw_text += "\nPage 2", x => x.doc.updated_at += "1",
        x => x.events[0].updated_at += "2", x => x.today = "2026-05-17"]) {
        const input = fixture()
        change(input)
        assert.notEqual(planInvoiceRepair(input).preview.token, original)
    }
})

function harness({ runtime = fixture().runtime, rpcResult, load = () => planInvoiceRepair(fixture()) } = {}) {
    const writes = []
    const handlers = {}
    const router = { get: (_, fn) => handlers.get = fn, post: (_, fn) => handlers.post = fn }
    const client = { async rpc(name, args) {
        writes.push({ name, args })
        return rpcResult || { data: { next_reminder_id: "new" } }
    } }
    mountInvoiceRepair(router, client, runtime, load)
    return { writes, async call(method, body) {
        const res = { code: 200, set() {}, status(n) { this.code = n; return this }, json(v) { this.value = v } }
        await handlers[method]({ params: { docId: id }, body }, res)
        return res
    } }
}

test("read-only preview and explicit approval, no client-supplied charges or dates", async () => {
    const { call, writes } = harness()
    const { value: { preview } } = await call("get")
    assert.equal((await call("post", { token: preview.token })).code, 400)
    assert.equal((await call("post", { confirmed: true, token: "stale" })).code, 409)
    assert.equal(writes.length, 0)
    const result = await call("post", { token: preview.token, confirmed: true, p_paid: 999, p_items: [] })
    assert.equal(result.value.ok, true)
    assert.deepEqual(writes, [{ name: "repair_verified_librela_invoice", args: planInvoiceRepair(fixture()).args }])
})

test("already repaired, demo and read failures do not reach the transaction", async () => {
    const body = { confirmed: true, token: planInvoiceRepair(fixture()).preview.token }
    for (const options of [{ runtime: { mode: "demo" } }, { load: () => null },
        { load: () => { throw new Error("private details") } }]) {
        const { call, writes } = harness(options)
        const res = await call("post", body)
        assert.ok(res.code >= 400)
        assert.doesNotMatch(res.value.error, /private details/)
        assert.equal(writes.length, 0)
    }
})

test("database failures do not cause a second write or disclose private errors", async () => {
    for (const [code, expected] of [["P0001", 409], ["PGRST202", 503], ["other", 503]]) {
        const { call, writes } = harness({ rpcResult: { error: { code, message: "private details" } } })
        const result = await call("post", { confirmed: true, token: planInvoiceRepair(fixture()).preview.token })
        assert.equal(result.code, expected)
        assert.doesNotMatch(result.value.error, /private details/)
        assert.equal(writes.length, 1)
    }
})

test("only this repair's active unsynced and timely reminder gets the Calendar action", () => {
    const { doc, runtime } = fixture()
    doc.text_extracted.invoice_repair = { reminder_id: "new", injection_id: "shot" }
    const event = { event_type: "reminder", id: "new", doc_id: id, event_date: "2099-01-01", status: "planned",
        details_json: { subtype: "Librela", anchor_event_id: "shot", due_date: "2099-01-08" } }
    const card = change => invoiceRepairCard(doc, 6, [{ ...event, ...change }], runtime)
    assert.equal(card().reminderId, "new")
    for (const change of [{ status: "completed" }, { id: "unrelated" }, { doc_id: "other" },
        { event_date: "2001-01-01" }, { details_json: { ...event.details_json, calendar_sync_status: "synced" } }])
        assert.equal(card(change).reminderId, null)
})

test("migration keeps the original review and delegates one transaction without Calendar", async () => {
    const sql = await readFile(new URL("../../supabase/migrations/202612280001_repair_verified_librela_invoice.sql",
        import.meta.url), "utf8")
    assert.match(sql, /for update/i)
    assert.match(sql, /previous_totals/)
    assert.match(sql, /previous_cost_items/)
    assert.match(sql, /public\.reconcile_verified_librela_cycle\(/)
    assert.match(sql, /from public, anon, authenticated/i)
    assert.match(sql, /to service_role/i)
    assert.doesNotMatch(sql, /delete from|triage_result\s*=|update public\.events|google_calendar/i)
})

test("the actual database reader scopes all four queries and refuses truncated event history", async () => {
    const { createClient } = await import("@supabase/supabase-js")
    const { runtime, doc, events } = fixture()
    const seen = []
    let count = events.length
    const client = createClient("https://example.invalid", "synthetic", { global: {
        fetch: async (url, options) => {
            const { pathname, searchParams } = new URL(url)
            const table = pathname.split("/").pop()
            seen.push([table, searchParams.get(table === "pets" ? "id" : "pet_id"), options.method])
            if (table === "cost_items") return new Response(null, { headers: { "content-range": "*/0" } })
            if (table === "events") return Response.json(events, { headers: { "content-range": "0-1/" + count } })
            if (table === "pets") return Response.json({ name: "Poppy" })
            return Response.json([doc])
        },
    } })
    const handlers = {}
    mountInvoiceRepair({ get: (_, fn) => handlers.read = fn, post: () => {} }, client, runtime)
    const res = { set() {}, status(n) { this.code = n; return this }, json(v) { this.value = v } }
    await handlers.read({ params: { docId: id } }, res)
    assert.equal(res.value?.preview?.paid, 150)
    assert.equal(seen.length, 4)
    assert.ok(seen.every(([, scope, method]) => scope === "eq.pet" && ["GET", "HEAD"].includes(method)))
    count++
    await handlers.read({ params: { docId: id } }, res)
    assert.equal(res.code, 503)
})
