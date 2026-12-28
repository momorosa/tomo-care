import { useCallback, useState } from "react"
import { addInvoiceToDraft } from "../../../../shared/invoiceRecovery.js"
import { validateExtracted } from "../validation.js"

// Owns the editable draft of a document's extracted fields: the working copy,
// dirty/validation flags, and every field mutator. Orchestration of *saving*
// the draft (network + status transitions) stays in the page, since that has
// to coordinate with the document/triage state.
export function useDraftEditor(detail, isVerified) {
    const [editMode, setEditMode] = useState(false)
    const [draftExtracted, setDraftExtracted] = useState(null)
    const [editTargetPath, setEditTargetPath] = useState(null)
    const [dirty, setDirty] = useState(false)
    const [validationErrors, setValidationErrors] = useState({})

    function markDirty() {
        setDirty(true)
        setValidationErrors((prev) => (Object.keys(prev).length ? {} : prev))
    }

    const reset = useCallback(() => {
        setEditMode(false)
        setDraftExtracted(null)
        setEditTargetPath(null)
        setDirty(false)
        setValidationErrors({})
    }, [])

    function startEdit(targetPath = null) {
        if (isVerified) return

        setDraftExtracted(structuredClone(detail?.text_extracted || {}))
        setEditTargetPath(targetPath)
        setValidationErrors({})
        setDirty(false)
        setEditMode(true)
    }

    function validate() {
        const errs = validateExtracted(draftExtracted)
        setValidationErrors(errs)
        return errs
    }

    // ── Generic list helpers (events, cost_items share the same shape) ──

    function updateListItem(key, index, patch) {
        setDraftExtracted((prev) => {
            const next = structuredClone(prev || {})
            next[key] = Array.isArray(next[key]) ? next[key] : []
            next[key][index] = { ...(next[key][index] || {}), ...patch }
            return next
        })
        markDirty()
    }

    function addListItem(key, item) {
        setDraftExtracted((prev) => {
            const next = structuredClone(prev || {})
            next[key] = Array.isArray(next[key]) ? next[key] : []
            next[key].push(item(next))
            return next
        })
        markDirty()
    }

    function removeListItem(key, index) {
        setDraftExtracted((prev) => {
            const next = structuredClone(prev || {})
            next[key] = (next[key] || []).filter((_, i) => i !== index)
            return next
        })
        markDirty()
    }

    function onUpdateInvoiceId(value) {
        setDraftExtracted((prev) => ({ ...(prev || {}), invoice_id: value }))
        markDirty()
    }

    function onUpdateSourceOrg(value) {
        setDraftExtracted((prev) => ({ ...(prev || {}), source_org: value }))
        markDirty()
    }

    function onRecoverInvoice(source) {
        if (isVerified || !editMode) return
        const next = addInvoiceToDraft(draftExtracted, source)
        if (next === draftExtracted) return
        setDraftExtracted(next)
        markDirty()
    }

    function onUpdateSummary(value) {
        setDraftExtracted((prev) => ({ ...prev, summary: value || null }))
        markDirty()
    }

    function onUpdatePaid(value) {
        setDraftExtracted((prev) => ({
            ...prev,
            totals: { ...prev?.totals, paid: value || null },
        }))
        markDirty()
    }

    function onUpdateDocDate(value) {
        setDraftExtracted((prev) => ({ ...(prev || {}), doc_date: value }))
        markDirty()
    }

    function onUpdateWeightMeasurement(patch) {
        setDraftExtracted((prev) => {
            const next = structuredClone(prev || {})

            if (patch === null) {
                next.weight_measurement = null
            } else {
                next.weight_measurement = {
                    ...(next.weight_measurement || {}),
                    ...patch,
                }
            }

            return next
        })
        markDirty()
    }

    function onUpdateVaccineEvidence(index, candidate) {
        setDraftExtracted((prev) => {
            const next = structuredClone(prev || {})
            next.vaccine_evidence = Array.isArray(next.vaccine_evidence)
                ? next.vaccine_evidence
                : []
            next.vaccine_evidence[index] = candidate
            return next
        })
        markDirty()
    }

    function onAddRabiesEvidence() {
        setDraftExtracted((prev) => {
            const next = structuredClone(prev || {})
            next.vaccine_evidence = Array.isArray(next.vaccine_evidence)
                ? next.vaccine_evidence
                : []
            if (next.vaccine_evidence.length) return next
            next.vaccine_evidence.push({
                schema_version: 1,
                care_kind: "vaccine",
                care_item: "rabies",
                source_record_type: "vaccination_certificate",
                assertions: [],
                product_details: {},
            })
            return next
        })
        markDirty()
    }

    function onRemoveVaccineEvidence(index) {
        setDraftExtracted((prev) => {
            const next = structuredClone(prev || {})
            next.vaccine_evidence = (next.vaccine_evidence || []).filter(
                (_, candidateIndex) => candidateIndex !== index
            )
            return next
        })
        markDirty()
    }

    const onUpdateEvent = (index, patch) => updateListItem("events", index, patch)
    const onRemoveEvent = (index) => removeListItem("events", index)
    const onAddEvent = () =>
        addListItem("events", (next) => ({
            status: "completed",
            event_type: "injection",
            event_date: next.doc_date || detail?.doc_date || "",
            details_json: { description: "" },
        }))

    const onUpdateCostItem = (index, patch) =>
        updateListItem("cost_items", index, patch)
    const onRemoveCostItem = (index) => removeListItem("cost_items", index)
    const onAddCostItem = () =>
        addListItem("cost_items", (next) => ({
            label: "",
            notes: null,
            amount: 0,
            category: "other",
            currency: "USD",
            service_date: next.doc_date || detail?.doc_date || "",
        }))

    return {
        editMode,
        draftExtracted,
        editTargetPath,
        dirty,
        validationErrors,
        startEdit,
        cancelEdit: reset,
        reset,
        validate,
        setDirty,
        onUpdateInvoiceId,
        onUpdateSourceOrg,
        onRecoverInvoice,
        onUpdateSummary,
        onUpdatePaid,
        onUpdateDocDate,
        onUpdateWeightMeasurement,
        onUpdateVaccineEvidence,
        onAddRabiesEvidence,
        onRemoveVaccineEvidence,
        onUpdateEvent,
        onAddEvent,
        onRemoveEvent,
        onUpdateCostItem,
        onAddCostItem,
        onRemoveCostItem,
    }
}
