import { useMediaQuery } from "../../components/useMediaQuery.js"
import { useCallback, useEffect, useMemo, useState } from "react"
import { useNavigate, useParams } from "react-router-dom"
import VerifyHeader from "./VerifyHeader.jsx"
import ReviewQueuePanel from "./ReviewQueuePanel.jsx"
import SourcePreviewPanel from "./SourcePreviewPanel.jsx"
import WorkingPanel from "./WorkingPanel.jsx"
import PostVerifyActionsModal from "./PostVerifyActionsModal.jsx"
import * as api from "./api.js"
import { PET_ID, EMPTY_COUNTS } from "./constants.js"
import { looksLikeLibrela } from "./utils.js"
import { useToast } from "./hooks/useToast.js"
import { useTriage } from "./hooks/useTriage.js"
import { invoiceIssue, recoverInvoice } from "../../../shared/invoiceRecovery.js"
import { prepareCorrection } from "./validation.js"
import { useDraftEditor } from "./hooks/useDraftEditor.js"
import { usePostVerifyActions } from "./hooks/usePostVerifyActions.js"
import { getPostVerifyRecommendations } from "./recommendations.js"
import {
    getTriageReviewState,
    preserveUnchangedAcceptedPaths,
} from "./triageReviewState.js"
import { useRuntimeContext } from "../../runtime/RuntimeContext.jsx"

export default function VerifyDocs() {
    const { docId } = useParams()
    const navigate = useNavigate()
    const runtime = useRuntimeContext()
    const wideLayout = useMediaQuery("(min-width: 1200px)")
    const [queueOpen, setQueueOpen] = useState(false)

    const [docs, setDocs] = useState([])
    const [selectedId, setSelectedId] = useState(null)

    const [detail, setDetail] = useState(null)
    const [counts, setCounts] = useState(EMPTY_COUNTS)
    const [viewUrl, setViewUrl] = useState(null)

    const [tab, setTab] = useState("fields")
    const [loading, setLoading] = useState(false)
    const [approving, setApproving] = useState(false)
    const [saving, setSaving] = useState(false)
    const [error, setError] = useState("")

    const selectedDoc = useMemo(
        () => docs.find((d) => d.id === selectedId) || null,
        [docs, selectedId]
    )

    const postVerifyRecommendations = useMemo(
        () => getPostVerifyRecommendations(detail),
        [detail]
    )

    const currentStatus = detail?.status || selectedDoc?.status || null
    const isVerified = currentStatus === "verified"

    const { toast, showToast } = useToast()
    const triage = useTriage(isVerified)
    const draft = useDraftEditor(detail, isVerified)
    const postVerify = usePostVerifyActions({
        selectedId,
        showToast,
        setError,
        onReconciled: refreshSelectedDoc,
    })
    const resetTriage = triage.reset
    const runTriage = triage.runTriage
    const setTriageResult = triage.setTriageResult
    const resetDraft = draft.reset
    const setShowPostVerifyActions = postVerify.setShowPostVerifyActions

    const resetSelectedDocumentState = useCallback(() => {
        setSelectedId(null)
        setDetail(null)
        setCounts(EMPTY_COUNTS)
        setViewUrl(null)
        setError("")
        resetTriage()
        resetDraft()
    }, [resetDraft, resetTriage])

    useEffect(() => {
        if (!docId) {
            resetSelectedDocumentState()
            return
        }

        setSelectedId(docId)
    }, [docId, resetSelectedDocumentState])

    useEffect(() => {
        resetDraft()
        resetTriage()
        setTab("fields")
    }, [selectedId, resetDraft, resetTriage])

    async function refreshSelectedDoc() {
        if (!selectedId) return

        const { doc, counts: nextCounts } = await api.fetchDocument(selectedId)

        setDetail(doc)
        setCounts(nextCounts)

        if (doc?.triage_result) {
            setTriageResult(doc.triage_result)
        }
    }

    function handleSelectDocument(id) {
        if (!id) return
        setSelectedId(id)
        navigate(`/review/${id}`)
    }

    // Load the document list once.
    useEffect(() => {
        let ignore = false

        setLoading(true)
        setError("")

        api.fetchDocumentList(PET_ID)
            .then((list) => {
                if (!ignore) setDocs(list)
            })
            .catch((e) => setError(e.message))
            .finally(() => {
                if (!ignore) setLoading(false)
            })

        return () => {
            ignore = true
        }
    }, [])

    // Load the selected document's detail + view URL, and kick off triage when
    // the extraction hasn't been reviewed yet.
    useEffect(() => {
        if (!selectedId) {
            setDetail(null)
            setCounts(EMPTY_COUNTS)
            setViewUrl(null)
            setTriageResult(null)
            return
        }

        let ignore = false

        setError("")
        setDetail(null)
        setCounts(EMPTY_COUNTS)
        setViewUrl(null)

        api.fetchDocument(selectedId)
            .then(async ({ doc, counts: nextCounts }) => {
                if (ignore) return

                setDetail(doc)
                setCounts(nextCounts)
                // Preloaded history has no PDF by design. Keep its audit record readable.
                if (doc.file_url) {
                    const url = await api.fetchViewUrl(selectedId)
                    if (ignore) return
                    setViewUrl(url)
                }

                if (
                    doc.status === "verified" ||
                    doc.triage_result?.status === "ready"
                ) {
                    setTriageResult(doc.triage_result)
                } else if (
                    doc.text_extracted &&
                    doc.raw_text &&
                    doc.status !== "verified"
                ) {
                    runTriage(doc.id).catch(() => {})
                }
            })
            .catch((e) => {
                if (!ignore) setError(e.message)
            })

        return () => {
            ignore = true
        }
    }, [selectedId, runTriage, setTriageResult])

    // Temporary visual QA helper:
    // Open the post-verification action modal with ?previewPostVerify=1
    useEffect(() => {
        if (!detail) return

        const params = new URLSearchParams(window.location.search)
        if (params.get("previewPostVerify") === "1") {
            setShowPostVerifyActions(true)
        }
    }, [detail, setShowPostVerifyActions])

    async function approveDoc({
        assessment = triage.triageResult,
        acceptedPaths = triage.acceptedPaths,
    } = {}) {
        if (!canApprove || approving) return

        setApproving(true)
        setError("")

        try {
            const j = await api.approveDocument(selectedId, {
                candidateFingerprint: assessment?.candidate_fingerprint,
                acceptedPaths: [...acceptedPaths],
            })

            setCounts(j.materialized || counts)

            setDocs((prev) =>
                prev.map((x) =>
                    x.id === selectedId ? { ...x, status: "verified" } : x
                )
            )

            setDetail((prev) => (prev ? { ...prev, status: "verified" } : prev))

            if (triage.triageResult?.fields) {
                triage.setAcceptedPaths(
                    new Set(triage.triageResult.fields.map((field) => field.path))
                )
            }

            await refreshSelectedDoc()

            showToast(
                `Verified · events ${j.materialized?.events ?? 0} · costs ${
                    j.materialized?.cost_items ?? 0
                } · facts ${j.materialized?.facts ?? 0}`
            )

            postVerify.openPostVerifyActions()
        } catch (e) {
            setError(e.message)
        } finally {
            setApproving(false)
        }
    }

    async function saveAndRecheck() {
        if (!selectedId || !draft.draftExtracted || isVerified || saving || triage.triageLoading) return

        setError("")

        if (Object.keys(draft.validate()).length) return
        setSaving(true)

        try {
            const previousAssessment = triage.triageResult
            const previousAcceptedPaths = new Set(triage.acceptedPaths)
            const corrected = prepareCorrection(draft.draftExtracted, detail?.text_extracted)
            await api.patchExtracted(selectedId, corrected)
            // The previous review is stale even if the next comparison fails.
            setTriageResult(null)
            triage.setAcceptedPaths(new Set())
            setDetail((prev) => prev && ({
                ...prev, text_extracted: corrected, triage_result: null, status: "needs_review",
            }))
            draft.reset()

            const assessment = await triage.runTriage(selectedId, {
                force: true,
            })
            const preservedAcceptedPaths = preserveUnchangedAcceptedPaths({
                previousAssessment,
                nextAssessment: assessment,
                acceptedPaths: previousAcceptedPaths,
            })
            triage.setAcceptedPaths(preservedAcceptedPaths)
            const nextReviewState = getTriageReviewState({
                triageResult: assessment,
                acceptedPaths: preservedAcceptedPaths,
                isVerified: false,
            })

            setDetail((prev) => prev && ({ ...prev, triage_result: assessment }))

            showToast(
                nextReviewState.blocksApprove
                    ? `Correction saved and rechecked · review ${nextReviewState.unreviewedCount} attention item${
                          nextReviewState.unreviewedCount === 1 ? "" : "s"
                      } before verifying`
                    : "Correction saved and rechecked · ready to verify"
            )
        } catch (e) {
            setError(e.message)
        } finally {
            setSaving(false)
        }
    }

    async function retryVerificationReview() {
        if (!selectedId || isVerified) return

        setError("")
        const previousAssessment = triage.triageResult
        const previousAcceptedPaths = new Set(triage.acceptedPaths)

        try {
            const assessment = await triage.runTriage(selectedId, {
                force: true,
            })
            const preservedAcceptedPaths = preserveUnchangedAcceptedPaths({
                previousAssessment,
                nextAssessment: assessment,
                acceptedPaths: previousAcceptedPaths,
            })

            triage.setAcceptedPaths(preservedAcceptedPaths)
            setDetail((prev) =>
                prev
                    ? {
                          ...prev,
                          triage_result: assessment,
                          status: "needs_review",
                      }
                    : prev
            )

            showToast(
                assessment?.fail_safe
                    ? "AI comparison still unavailable · manual review is ready"
                    : "AI review completed"
            )
        } catch {
            // useTriage keeps the saved candidate and presents recovery actions.
        }
    }

    function reviewLater() {
        navigate("/")
    }

    const extracted = detail?.text_extracted || {}
    const rawText = detail?.raw_text || ""

    const sourceInvoice = useMemo(() => isVerified ? null : recoverInvoice(rawText), [isVerified, rawText])
    const invoiceProblem = invoiceIssue(sourceInvoice, draft.editMode ? draft.draftExtracted : extracted)
    const canApprove =
        !!selectedId &&
        !isVerified &&
        !draft.editMode &&
        !saving &&
        !invoiceProblem &&
        !triage.triageLoading &&
        triage.hasCurrentAssessment &&
        !triage.triageBlocksApprove

    const flaggedFields =
        triage.triageResult?.fields?.filter(
            (f) =>
                f.state === "needs-confirmation" ||
                f.state === "unreadable-source" ||
                f.blocks_approval === true
        ) || []
    const flaggedTotal = flaggedFields.length
    const flaggedResolved = isVerified
        ? flaggedTotal
        : flaggedFields.filter((f) => triage.acceptedPaths.has(f.path)).length

    return (
        <main className="tomo-verification bg-tomo-bg">
            <div className="tomo-verification__inner">
                <VerifyHeader
                    statusPill={null}
                    approving={approving}
                    canApprove={canApprove}
                    onApprove={approveDoc}
                    isVerified={isVerified}
                    unreviewedCount={draft.editMode ? 0 : triage.unreviewedCount}
                    flaggedTotal={flaggedTotal}
                    flaggedResolved={flaggedResolved}
                    triageLoading={triage.triageLoading}
                />

                {toast && (
                    <div className="fixed top-5 right-5 z-50 tomo-surface px-4 py-3 rounded-xl">
                        <p className="text-tomo-text-h text-sm font-medium">
                            {toast}
                        </p>
                    </div>
                )}

                <PostVerifyActionsModal
                    open={postVerify.showPostVerifyActions}
                    onClose={postVerify.closePostVerifyActions}
                    documentTitle={detail?.title || selectedDoc?.title}
                    isLibrela={looksLikeLibrela(detail)}
                    recommendations={postVerifyRecommendations}
                    actionStatus={postVerify.postVerifyActionStatus}
                    weightLoading={postVerify.postVerifyActionLoading === "weight"}
                    librelaLoading={postVerify.postVerifyActionLoading === "librela"}
                    insuranceClaimLoading={postVerify.postVerifyActionLoading === "insurance"}
                    onMaterializeWeight={
                        postVerify.handleWeightMaterialization
                    }
                    onCreateLibrelaReminder={() =>
                        postVerify.handleCreateLibrelaReminder(
                            postVerifyRecommendations.librelaReminder.state
                        )
                    }
                    onCreateInsuranceClaimReminder={
                        postVerify.handleCreateInsuranceClaimReminder
                    }
                    onRetryLibrelaCalendar={
                        postVerify.handleRetryLibrelaCalendar
                    }
                    onRetryInsuranceCalendar={
                        postVerify.handleRetryInsuranceCalendar
                    }
                    runtimeMode={runtime.mode}
                    onDraftAppointmentRequest={() =>
                        navigate("/", {
                            state: {
                                assistantPrompt:
                                    "Draft a Librela appointment request.",
                            },
                        })
                    }
                />

                <p className="tomo-verification-guidance">
                    For careful verification, use a laptop or larger screen to compare the PDF
                    with each entry side by side. You can still review here; AI checks support
                    your review, and adding information to the care record requires your approval.
                </p>
                <div className="tomo-verification-grid">
                    <details className="tomo-review-queue" open={wideLayout || queueOpen}
                        onToggle={(event) => { if (!wideLayout) setQueueOpen(event.currentTarget.open) }}>
                    <summary>Documents · review queue</summary>
                    <ReviewQueuePanel
                        docs={docs}
                        selectedId={selectedId}
                        onSelect={handleSelectDocument}
                        loading={loading}
                    />

                    </details>

                    <SourcePreviewPanel
                        document={detail}
                        demoMode={runtime.mode === "demo"}
                        viewUrl={viewUrl}
                        fileUrl={selectedDoc?.file_url || detail?.file_url}
                    />

                    <WorkingPanel
                        repairDocument={runtime.mode === "real" && detail?.id === selectedId && selectedId === docId ? detail : null}
                        tab={tab}
                        setTab={setTab}
                        extracted={extracted}
                        rawText={rawText}
                        detailJson={
                            detail?.text_extracted
                                ? JSON.stringify(detail.text_extracted, null, 2)
                                : ""
                        }
                        counts={counts}
                        error={error}
                        isVerified={isVerified}
                        editMode={draft.editMode}
                        draftExtracted={draft.draftExtracted}
                        editTargetPath={draft.editTargetPath}
                        dirty={draft.dirty}
                        validationErrors={draft.validationErrors}
                        onStartEdit={draft.startEdit}
                        onCancelEdit={saving ? null : draft.cancelEdit}
                        onSaveAndRecheck={saving ? null : saveAndRecheck}
                        onUpdateInvoiceId={draft.onUpdateInvoiceId}
                        onUpdateSourceOrg={draft.onUpdateSourceOrg}
                        sourceInvoice={sourceInvoice}
                        invoiceProblem={invoiceProblem}
                        onRecoverInvoice={draft.onRecoverInvoice}
                        onUpdateSummary={draft.onUpdateSummary}
                        onUpdatePaid={draft.onUpdatePaid}
                        onUpdateDocDate={draft.onUpdateDocDate}
                        onUpdateWeightMeasurement={
                            draft.onUpdateWeightMeasurement
                        }
                        onUpdateVaccineEvidence={draft.onUpdateVaccineEvidence}
                        onAddRabiesEvidence={draft.onAddRabiesEvidence}
                        onRemoveVaccineEvidence={draft.onRemoveVaccineEvidence}
                        onUpdateEvent={draft.onUpdateEvent}
                        onAddEvent={draft.onAddEvent}
                        onRemoveEvent={draft.onRemoveEvent}
                        onUpdateCostItem={draft.onUpdateCostItem}
                        onAddCostItem={draft.onAddCostItem}
                        onRemoveCostItem={draft.onRemoveCostItem}
                        triageResult={triage.triageResult}
                        orchestrationTrace={triage.orchestrationTrace}
                        triageLoading={triage.triageLoading}
                        triageFailure={triage.triageFailure}
                        acceptedPaths={triage.acceptedPaths}
                        onAcceptField={triage.acceptField}
                        onAcceptAllConfirmed={triage.acceptAllConfirmed}
                        onRetryReview={retryVerificationReview}
                        onReviewLater={reviewLater}
                    />
                </div>
            </div>
        </main>
    )
}
