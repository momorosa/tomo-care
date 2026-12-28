// A Calendar retry, a weight-only update or an unsuccessful action must not
// replace the last saved reminder with an unconfirmed target.
export function updateVerificationStatus(current, key, change) {
    const status = { ...current[key], ...change }
    const saved = (key === "librela" || key === "insurance") &&
        (status.phase === "synced" || status.phase === "saved_only") &&
        typeof status.reminderId === "string" && status.reminderId.trim()

    return {
        ...current,
        [key]: status,
        ...(saved ? { lastReminderId: status.reminderId } : {}),
    }
}

export function repairedReminderId(card, extracted) {
    if (card?.state !== "saved" || !card.remind) return null
    // The API intentionally clears the Calendar action ID after sync.
    // The receipt audit retains the link to the active reminder.
    const id = extracted?.invoice_repair?.reminder_id
    return typeof id === "string" && id.trim() ? id : null
}
