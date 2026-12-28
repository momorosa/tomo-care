// Conservative recovery for a single patient's vertical, tax-free USD table.
// A draft is offered only if every row, the printed total and a single payment agree.
function cents(value) {
    const match = /^(-?)\$((?:\d{1,3}(?:,\d{3})+|\d+)\.\d{2})$/.exec(value)
    if (!match) return null
    const amount = Number(match[2].replace(/[,.]/g, ""))
    return Number.isSafeInteger(amount) ? (match[1] ? -amount : amount) : null
}

function isoDate(value) {
    const match = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(value)
    if (!match) return null
    const date = [match[3], match[1].padStart(2, "0"), match[2].padStart(2, "0")].join("-")
    const parsed = new Date(date + "T00:00:00Z")
    return Number.isFinite(parsed.valueOf()) && parsed.toISOString().startsWith(date) ? date : null
}

function category(label) {
    if (/\b(adequan|librela|vial)\b/i.test(label)) return "medication"
    if (/\bvisit\b/i.test(label)) return "visit"
    if (/\bgland expression\b/i.test(label)) return "procedure"
    return "other"
}

export function recoverInvoice(rawText) {
    if (typeof rawText !== "string" || rawText.length > 120000) return null
    const lines = rawText.split(/\r?\n/).map(line =>
        line.replace(/\s+/g, " ").trim().replace(/^−/, "-")
    ).filter(Boolean)
    const headers = lines.map((line, i) => line === "Sum" ? i : -1).filter(i => i >= 0)
    if (headers.length !== 1) return null
    const start = headers[0]
    if (!lines.slice(Math.max(0, start - 10), start).join(" ").endsWith(
        "Date Patient Items Price excl. Sales Tax Qty Sales Tax% Sales Tax"
    )) return null
    const items = []
    let total = 0
    let patient
    let i = start + 1
    while (i < lines.length && lines[i] !== "Total") {
        const [date, name, label, price, quantity, taxRate, tax, sum] = lines.slice(i, i + 8)
        const serviceDate = isoDate(date)
        const amount = cents(sum)
        if (!serviceDate || !name || !label || label.length > 200 ||
            (patient && patient !== name) || amount == null || amount !== cents(price) ||
            !/^1(?: (?:pc|vial))?$/i.test(quantity) || !/^0 ?%$/.test(taxRate) ||
            cents(tax) !== 0 || items.length >= 100) return null
        patient = name
        total += amount
        items.push({
            service_date: serviceDate, label, amount: amount / 100, currency: "USD",
            category: category(label), notes: null,
        })
        i += 8
    }
    if (!items.length || !Number.isSafeInteger(total) || total <= 0 ||
        lines[i] !== "Total" || cents(lines[i + 1]) !== 0 || cents(lines[i + 2]) !== total) return null

    // Exclude consolidated subtotals, balances and the repeated dispensing section.
    const payments = lines.indexOf("Payments", i + 3)
    const balance = lines.indexOf("To be paid by customer", payments + 1)
    if (payments < 0 || payments !== lines.lastIndexOf("Payments") || balance <= payments ||
        cents(lines[balance + 1]) !== 0) return null
    const section = lines.slice(payments + 1, balance)
    const amounts = section.filter(line => line.includes("$"))
    if (!section.includes("Paid") || amounts.length !== 1 ||
        amounts[0] !== section.at(-1) || cents(amounts[0]) !== total) return null
    return { items, paid: cents(amounts[0]) / 100 }
}

export function invoiceIssue(source, extracted) {
    if (!source) return null
    const items = Array.isArray(extracted?.cost_items) ? extracted.cost_items : []
    if (items.length !== source.items.length) {
        return `The invoice lists ${source.items.length} cost items. Your draft has ${items.length}. Check the individual charges and credits before verifying.`
    }
    const amounts = items.map(item => Number(item?.amount)).sort((a, b) => a - b)
    const expected = source.items.map(item => item.amount).sort((a, b) => a - b)
    if (items.some(item => item?.amount == null || String(item.amount).trim() === "" ||
            typeof item?.label !== "string" || !item.label.trim() || item.currency !== "USD") ||
        expected.some((amount, i) => amounts[i] !== amount)) {
        return "Check each amount and credit against the invoice, including any negative signs."
    }
    if (Number(extracted?.totals?.paid) !== source.paid ||
        (extracted?.totals?.currency && extracted.totals.currency !== "USD")) {
        return `The Payments section shows $${source.paid.toFixed(2)} paid. Check the paid total.`
    }
    return null
}

export function addInvoiceToDraft(draft, source) {
    if (!source || (draft?.cost_items != null &&
        (!Array.isArray(draft.cost_items) || draft.cost_items.length))) return draft
    if (draft?.totals?.currency && draft.totals.currency !== "USD") return draft
    return {
        ...draft,
        cost_items: source.items.map(item => ({ ...item })),
        totals: { ...draft?.totals, paid: source.paid, currency: "USD" },
    }
}
