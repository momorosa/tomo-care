import { recoverInvoice, invoiceIssue, addInvoiceToDraft } from "../../shared/invoiceRecovery.js"
import { buildVerifiedDocumentMaterialization } from "../documents/verifiedDocumentMaterialization.js"

import test from "node:test"
import assert from "node:assert/strict"
import {
    buildVerificationAssessment,
    validateVerificationApproval,
    getBlockingAssessmentPaths,
    enumerateVerificationFields,
} from "./verificationIntelligence.js"
import { getTriageReviewState } from "../../src/pages/VerifyDocs/triageReviewState.js"
import { prepareCorrection, validateExtracted } from "../../src/pages/VerifyDocs/validation.js"

const base = {
    invoice_id: "TEST", doc_date: "2026-10-10", source_org: "Fictional clinic",
    summary: null, totals: { paid: null, currency: "USD" }, cost_items: [], events: [],
}
function review(extracted = base, states = {}, failed = false) {
    const fields = enumerateVerificationFields(extracted).map(({ path, value }) => ({
        path, state: states[path] || (value == null ? "not_present" : "source_match"),
    }))
    return buildVerificationAssessment({ extracted, sourceReview: { fields }, sourceReviewFailed: failed })
}

test("a source with neither a summary nor charges does not demand fabricated values", () => {
    const assessment = review()
    assert.deepEqual(getBlockingAssessmentPaths(assessment), [])
    assert.equal(assessment.summary.counts.optional_absent, 2)
    assert.equal(getTriageReviewState({ triageResult: assessment }).blocksApprove, false)
    assert.equal(assessment.fields.some(f => f.path === "checks.invoice_arithmetic"), false)
    assert.equal(validateVerificationApproval({ assessment, extracted: base }).ok, false)
})

test("missing, ambiguous, unreadable or contradictory summaries still require a decision", () => {
    for (const state of ["missing_in_candidate", "uncertain", "unreadable"]) {
        assert.deepEqual(getBlockingAssessmentPaths(review(base, { summary: state })), ["summary"])
    }
    const extracted = { ...base, summary: "Unconfirmed text" }
    const assessment = review(extracted, { summary: "not_present" })
    assert.deepEqual(getBlockingAssessmentPaths(assessment), ["summary"])
    const approval = { assessment, extracted, candidateFingerprint: assessment.candidate_fingerprint }
    assert.equal(validateVerificationApproval(approval).reason, "review_required")
    assert.equal(validateVerificationApproval({ ...approval, acceptedPaths: ["summary"] }).ok, true)
    assert.equal(validateVerificationApproval({ ...approval, extracted: base }).ok, false)
})

test("manual fallback keeps blank fields reviewable and an independent conflict stays blocked", () => {
    assert.ok(getBlockingAssessmentPaths(review(base, {}, true)).includes("summary"))
    assert.deepEqual(getBlockingAssessmentPaths(review(base, { source_org: "uncertain" })), ["source_org"])
    assert.deepEqual(getBlockingAssessmentPaths(review(base, { "totals.paid": "missing_in_candidate" })), ["checks.invoice_arithmetic"])
})

test("a blank payment is distinct from a printed zero and never inferred from charges", () => {
    const bill = { ...base, cost_items: [{ label: "Exam", amount: 42 }] }
    const check = (ex, states) => review(ex, states).fields.find(f => f.path === "checks.invoice_arithmetic")
    assert.equal(check(bill).extracted_value.source_paid_total, null)
    assert.equal(check(bill).blocks_approval, false)
    const zero = { ...bill, totals: { paid: 0 } }
    assert.equal(check(zero).blocks_approval, true)
    assert.equal(check(zero).extracted_value.source_paid_total, 0)
    const match = { ...bill, totals: { paid: 42 } }
    assert.equal(check(match).blocks_approval, false)
    assert.equal(check(match, { "totals.paid": "uncertain" }).blocks_approval, true)
    assert.equal(check({ ...bill, cost_items: [{ label: "Exam", amount: null }] }).blocks_approval, true)
})

test("draft edits preserve metadata, real zeros, multiline text and deliberate blanks", () => {
    const draft = { ...base, summary: " One\nTwo ", totals: { ...base.totals, paid: "0" } }
    assert.deepEqual(validateExtracted(draft), {})
    const corrected = prepareCorrection(draft, base)
    assert.equal(corrected.summary, "One\nTwo")
    assert.deepEqual(corrected.totals, { paid: 0, currency: "USD" })
    assert.equal(draft.totals.paid, "0")
    assert.deepEqual(prepareCorrection({ ...draft, summary: "  ", totals: { paid: "", currency: "USD" } }, corrected), base)
    for (const paid of ["oops", "1.001", "1e5", "0x10"]) {
        assert.ok(validateExtracted({ totals: { paid } })["totals.paid"])
    }
})

// Fictional receipt: repeated labels are separate signed entries, including a credit.
const rows = [
    ["Routine procedure", "$25.00", "1"],
    ["Adequan vial", "$100.00", "1 Vial"],
    ["Nurse visit", "$50.00", "1"],
    ["Injection Librela", "-$10.00", "1 pc"],
    ["Librela vial", "$80.00", "1 pc"],
    ["Injection Librela", "$20.00", "1 pc"],
]
const receipt = [
    "Date", "Patient", "Items", "Price excl.", "Sales Tax", "Qty", "Sales Tax%", "Sales Tax", "Sum",
    ...rows.flatMap(([label, amount, qty]) =>
        ["10/10/2026", "Poppy", label, amount, qty, "0 %", "$0.00", amount]),
    "Total", "$0.00", "$265.00", "Consolidated invoice #", "$165.00", "$100.00",
    "Total", "$0.00", "$265.00", "$265.00", "$265.00", "Payments", "Info", "Payment type", "Paid",
    "10/10/2026", "Example payment", "$265.00", "To be paid by customer", "$0.00",
    "Given medicine", "Adequan vial", "Dispensed",
].join("\n")

test("recover only six item rows and the explicit payment, preserving signed credits", () => {
    const source = recoverInvoice(receipt)
    const next = addInvoiceToDraft(base, source)
    assert.equal(next.totals.paid, 265)
    assert.equal(base.totals.paid, null)
    assert.equal(base.cost_items.length, 0)
    assert.equal(invoiceIssue(source, next), null)
    assert.deepEqual(next.cost_items.map(i => i.amount), [25, 100, 50, -10, 80, 20])
    assert.equal(addInvoiceToDraft(next, source), next)
    assert.deepEqual(validateExtracted(next), {})
    const assessment = review(next)
    assert.equal(getBlockingAssessmentPaths(assessment).length, 0)
    assert.equal(validateVerificationApproval({
        assessment, extracted: next, rawText: receipt, candidateFingerprint: assessment.candidate_fingerprint,
    }).ok, true)
    const result = buildVerifiedDocumentMaterialization({
        document: { id: "example", pet_id: "fictional", doc_type: "receipt" }, extracted: next,
    })
    assert.equal(result.costItems.length, 6)
    assert.equal(result.costItems.reduce((sum, i) => sum + i.amount, 0), 265)
    assert.deepEqual(result.events.map(e => e.event_type), ["injection"])
})

test("ambiguous tables, different patients, split payments and inconsistent amounts are never imported", () => {
    for (const unsafe of [
        receipt.replace("$25.00", "$28.00"), receipt.replace("Poppy", "Other"),
        receipt.replace("0 %", "5 %"), receipt.replace("1 Vial", "2 Vial"),
        receipt.replace("Example payment", "$100.00"), receipt.replace("Paid", "Due"),
        receipt.replace("$265.00\nTo be", "$0.00\nTo be"), receipt.replace("10/10/2026", "02/30/2026"),
        receipt + "\n" + receipt, receipt.split("Payments")[0],
    ]) assert.equal(recoverInvoice(unsafe), null)
})

test("cached acceptance cannot bypass missing rows, a lump sum or a reversed credit", () => {
    const source = recoverInvoice(receipt)
    const next = addInvoiceToDraft(base, source)
    const wrongSign = structuredClone(next)
    wrongSign.cost_items[3].amount = 10
    for (const extracted of [base, { ...base, totals: { paid: 265 }, cost_items: [
        { amount: 265, label: "Payment", currency: "USD" },
    ] }, wrongSign, { ...next, totals: { paid: 0 } }]) {
        const assessment = review(extracted)
        const result = validateVerificationApproval({
            rawText: receipt, assessment, extracted, candidateFingerprint: assessment.candidate_fingerprint,
            acceptedPaths: getBlockingAssessmentPaths(assessment),
        })
        assert.equal(result.reason, "invoice_items_required")
    }
    const current = buildVerificationAssessment({ rawText: receipt, extracted: base })
    assert.ok(getBlockingAssessmentPaths(current).includes("checks.invoice_arithmetic"))
})

test("an empty receipt still needs review even when an optional payment is absent", () => {
    assert.deepEqual(getBlockingAssessmentPaths(review({ ...base, doc_type: "receipt" })), ["checks.invoice_arithmetic"])
})
