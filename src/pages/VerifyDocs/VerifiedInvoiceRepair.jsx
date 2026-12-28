import { useRef, useState } from "react"
import ReminderCompletionActions from "./ReminderCompletionActions.jsx"
import { repairedReminderId } from "./reminderCompletion.js"
import { formatDisplayDate as date } from "../../lib/displayDate.js"
import { syncReminderToGoogleCalendar } from "./api.js"

const money = new Intl.NumberFormat("en-US", { style: "currency", currency: "USD" })
const primary = "tomo-btn tomo-btn-primary w-full disabled:opacity-50"

export default function VerifiedInvoiceRepair({ docId, card, extracted }) {
    const [preview, setPreview] = useState(null)
    const [checked, setChecked] = useState(false)
    const [busy, setBusy] = useState(false)
    const [error, setError] = useState("")
    const [synced, setSynced] = useState(card.synced)
    const saved = card.state === "saved"
    const [staying, setStaying] = useState(false)
    const heading = useRef(null)
    const reminderId = repairedReminderId(card, extracted)

    async function review(apply) {
        if (busy || saved || (apply && (!checked || !preview?.token))) return
        setBusy(true)
        setError("")
        try {
            const response = await fetch("/api/documents/" + encodeURIComponent(docId) +
                "/actions/verified-invoice-repair", apply ? {
                method: "POST", headers: { "Content-Type": "application/json" },
                body: JSON.stringify({ token: preview.token, confirmed: true }),
            } : { cache: "no-store" })
            const result = await response.json()
            if (!response.ok || !result.ok) {
                setError(result.error || "Reload the receipt and check its status.")
                setPreview(null)
                setChecked(false)
            } else if (apply) {
                // Reload the authoritative counts, audit and reminder in one read.
                if (window.location.pathname.replace(/\/$/, "") === "/review/" + docId) window.location.reload()
            } else {
                setPreview(result.preview)
            }
        } catch {
            setError(apply ? "Save status unknown. Reload the receipt before retrying." :
                "The preview is unavailable. Check that the updated server is running.")
            setPreview(null)
            setChecked(false)
        } finally {
            setBusy(false)
        }
    }

    async function sync() {
        if (busy || !saved || !card.reminderId || synced) return
        setBusy(true)
        setError("")
        try {
            const result = await syncReminderToGoogleCalendar(card.reminderId)
            if (result.blocked) {
                setError("The reminder is saved. Its Calendar window has passed.")
            } else if (result.ok) {
                setSynced(true)
                setStaying(false)
            } else throw new Error()
        } catch {
            setError("The repair is saved. Check Google Calendar before retrying the sync.")
        } finally {
            setBusy(false)
        }
    }

    const rows = saved ? extracted.cost_items : preview?.items
    return (
        <section aria-label="Invoice repair" aria-busy={busy}
            className="mb-4 rounded-xl border border-tomo-accent/50 bg-tomo-accent/5 p-3 space-y-3 text-xs text-tomo-text leading-relaxed">
            <h3 ref={heading} tabIndex={-1} className="text-sm font-semibold text-tomo-text-h">
                {saved ? "Receipt repaired" : "Missing charges and Librela injection"}
            </h3>
            {!saved && !preview && <>
                <p>The receipt includes charges that were left out of the verified record.</p>
                <button type="button" className={primary} disabled={busy} onClick={() => review(false)}>
                    {busy ? "Checking receipt…" : "Review repair"}
                </button>
            </>}
            {rows && <>
                {saved ? (
                    <p>Librela injection recorded for {date(extracted.doc_date)}. The previous reminder is closed.</p>
                ) : (
                    <>
                        <p>Check against the PDF · {date(preview.anchor_date)}</p>
                        <InvoiceCharges rows={rows} paid={preview.paid} />
                        <p>Record one Librela injection and close the reminder due {date(preview.previousDue)}.
                            Insurance and appointments stay unchanged.</p>
                    </>
                )}
                {(!saved || card.remind) && (
                    <dl className="grid grid-cols-2 gap-2 rounded-lg bg-white/[0.04] px-3 py-2">
                        <div><dt>Next reminder</dt>
                            <dd className="font-semibold text-tomo-text-h tabular-nums">{date(saved ? card.remind : preview.reminder_date)}</dd>
                        </div>
                        <div><dt>Expected due</dt>
                            <dd className="font-semibold text-tomo-text-h tabular-nums">{date(saved ? card.due : preview.due_date)}</dd>
                        </div>
                    </dl>
                )}
            </>}
            {saved ? <>
                <p role="status">{synced ? "Added to Google Calendar." : card.reminderId ?
                    "Saved in TomoCare. Calendar sync is optional." : "Check Reminders for the current cycle."}</p>
                {card.reminderId && !synced && <button type="button" className="tomo-btn tomo-btn-secondary w-full disabled:opacity-50"
                    disabled={busy} onClick={sync}>
                    {busy ? "Adding…" : "Add to Google Calendar"}
                </button>}
                {reminderId && !staying && (
                    <ReminderCompletionActions
                        stacked
                        busy={busy}
                        reminderId={reminderId}
                        onStay={() => {
                            setStaying(true)
                            heading.current?.focus()
                        }}
                    />
                )}
                <details className="border-t border-tomo-border pt-2">
                    <summary className="cursor-pointer font-medium text-tomo-text-h">
                        Receipt details · {money.format(extracted.totals.paid)} paid
                    </summary>
                    <InvoiceCharges rows={rows} paid={extracted.totals.paid} />
                </details>
                <p>The original review appears below for reference.</p>
            </> : preview && <>
                <p>{preview.calendarEligible ? "You can add this to Google Calendar after saving." :
                    "The reminder window has passed. Calendar sync is unavailable."}</p>
                <label className="flex items-start gap-2 text-tomo-text-h">
                    <input type="checkbox" className="mt-1" disabled={busy} checked={checked}
                        onChange={event => setChecked(event.target.checked)} />
                    I checked the amounts and confirmed the injection and date against the receipt.
                </label>
                <button type="button" disabled={!checked || busy} className={primary} onClick={() => review(true)}>
                    {busy ? "Saving…" : "Confirm repair"}
                </button>
                <button type="button" disabled={busy} className="tomo-btn tomo-btn-secondary w-full"
                    onClick={() => { setChecked(false); setPreview(null) }}>Cancel</button>
            </>}
            {error && <p role="alert" className="text-red-200">{error}</p>}
        </section>
    )
}


function InvoiceCharges({ rows, paid }) {
    return (
        <>
            <ul className="divide-y divide-tomo-border">
                {rows.map((item, i) => (
                    <li key={i} className="flex justify-between gap-2 py-1.5">
                        <span className="min-w-0 break-words">{item.label}
                            {item.amount < 0 ? " (credit)" : ""}</span>
                        <span className="shrink-0 tabular-nums">{money.format(item.amount)}</span>
                    </li>
                ))}
            </ul>
            <p className="flex justify-between text-tomo-text-h font-semibold">
                <span>Paid</span><span>{money.format(paid)}</span>
            </p>
        </>
    )
}
