import { useNavigate } from "react-router-dom"

export default function ReminderCompletionActions({ reminderId, busy, onStay, stacked = false }) {
    const navigate = useNavigate()
    if (!reminderId) return null

    return (
        <div role="group" aria-label="After saving the reminder"
            className={stacked ? "grid gap-1" : "flex flex-wrap items-center justify-end gap-2"}>
            <button type="button" className="tomo-btn tomo-btn-primary disabled:opacity-50"
                disabled={busy}
                onClick={() => navigate("/", { state: { savedReminderId: reminderId } })}>
                View reminders
            </button>
            <button type="button" className="tomo-btn tomo-btn-tertiary disabled:opacity-50"
                disabled={busy} onClick={onStay}>
                Stay on this page
            </button>
        </div>
    )
}
