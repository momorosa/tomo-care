import { invoiceRepairCard, mountInvoiceRepair } from "../documents/verifiedInvoiceRepair.js"
import { getServerRuntimeContext } from "../config/runtimeContext.js"
import express from "express"
import { sbAdmin } from "../supabase.js"
import {
    buildLibrelaReminderRecommendation,
} from "../lib/librelaEvidence.js"
import {
    buildWeightMaterializationRecommendation,
} from "../lib/verifiedWeight.js"
import { buildVerifiedDocumentMaterialization } from "../documents/verifiedDocumentMaterialization.js"
import {
    buildStaleAssessment,
    validateVerificationApproval,
} from "../verification/verificationIntelligence.js"

const router = express.Router()
const repairRuntime = getServerRuntimeContext()
mountInvoiceRepair(router, sbAdmin, repairRuntime)

// Shared by /approve and /text-extracted: pick the first value that looks like
// a valid YYYY-MM-DD date, falling back through the given candidates.
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/

function firstValidDate(...values) {
    return values.find((value) => typeof value === "string" && DATE_RE.test(value)) || null
}

// List documents for left panel (lightweight: no raw_text/text_extracted)
router.get("/pets/:petId/documents", async (req, res) => {
    const { petId } = req.params
    const { status = "all", limit = "50" } = req.query

    let q = sbAdmin
        .from("documents")
        .select("id, doc_type, title, doc_date, source_org, status, created_at, file_url, remarks")
        .eq("pet_id", petId)
        .order("doc_date", { ascending: false })
        .order("created_at", { ascending: false })
        .limit(Number(limit))

    if (status !== "all") q = q.eq("status", status)

    const { data, error } = await q
    if (error) return res.status(500).json({ error: error.message })

    const list = (data || []).map((d) => ({
        id: d.id,
        doc_type: d.doc_type,
        title: d.title,
        doc_date: d.doc_date,
        source_org: d.source_org,
        status: d.status,
        created_at: d.created_at,
        file_url: d.file_url,
        remarks: d.remarks,
    }))

    res.json({ documents: list })
})

// Get doc detail (right panel)
router.get("/documents/:docId", async (req, res) => {
    const { docId } = req.params

    const { data: doc, error } = await sbAdmin
        .from("documents")
        .select("id, pet_id, doc_type, title, doc_date, source_org, status, file_url, raw_text, text_extracted, triage_result, remarks, updated_at")
        .eq("id", docId)
        .single()

    if (error) return res.status(404).json({ error: error.message })

    // counts for "materialized outputs"
    const [events, labs, costItems, facts, pet] = await Promise.all([
        sbAdmin
            .from("events")
            .select(
                "id, pet_id, doc_id, event_type, event_date, status, details_json"
            )
            .eq("doc_id", docId),
        sbAdmin.from("labs").select("id", { count: "exact", head: true }).eq("doc_id", docId),
        sbAdmin.from("cost_items").select("id", { count: "exact", head: true }).eq("doc_id", docId),
        sbAdmin
            .from("facts")
            .select("id, pet_id, doc_id, fact_type, fact_date, value_json, status, confidence, verified_at, verified_by")
            .eq("doc_id", docId),
        sbAdmin
            .from("pets")
            .select("id, weight_value, weight_unit, updated_at")
            .eq("id", doc.pet_id)
            .single(),
    ])

    if (events.error) return res.status(500).json({ error: events.error.message })
    if (labs.error) return res.status(500).json({ error: labs.error.message })
    if (costItems.error) {
        return res.status(500).json({ error: costItems.error.message })
    }
    if (facts.error) return res.status(500).json({ error: facts.error.message })
    if (pet.error) return res.status(500).json({ error: pet.error.message })

    const materializedEvents = events.data || []
    const actionRecommendations = {
        invoiceRepair: invoiceRepairCard(doc, costItems.count, materializedEvents, repairRuntime),
        librelaReminder: buildLibrelaReminderRecommendation({
            document: doc,
            materializedEvents,
        }),
        weightMaterialization: buildWeightMaterializationRecommendation({
            document: doc,
            facts: facts.data || [],
            pet: pet.data,
        }),
    }

    res.json({
        doc: {
            ...doc,
            action_recommendations: actionRecommendations,
        },
        counts: {
            events: materializedEvents.length,
            labs: labs.count ?? 0,
            cost_items: costItems.count ?? 0,
            facts: (facts.data || []).length,
        },
    })
})

// Signed URL for PDF preview (middle panel)
router.get("/documents/:docId/view-url", async (req, res) => {
    const { docId } = req.params

    const { data: doc, error } = await sbAdmin
        .from("documents")
        .select("file_url")
        .eq("id", docId)
        .single()

    if (error || !doc?.file_url) return res.status(404).json({ error: "Missing file_url" })

    // file_url stores stable storage key, ex: `${pet_id}/2025-04-16/receipt.pdf`
    const { data, error: signErr } = await sbAdmin
        .storage
        .from("tomo-docs")
        .createSignedUrl(doc.file_url, 60 * 10)

    if (signErr) return res.status(500).json({ error: signErr.message })
    res.json({ url: data.signedUrl })
})

router.get("/documents/:docId/source-url", async (req, res) => {
    try {
        const { docId } = req.params

        const { data: doc, error } = await sbAdmin
            .from("documents")
            .select("id, title, file_url")
            .eq("id", docId)
            .single()

        if (error) throw new Error(error.message)

        if (!doc?.file_url) {
            return res.status(404).json({
                error: "No source PDF is available for this document.",
            })
        }

        const storagePath = getStoragePathFromFileUrl(doc.file_url)

        if (!storagePath) {
            return res.status(400).json({
                error: "Could not resolve source PDF storage path.",
            })
        }

        const { data, error: signedUrlError } = await sbAdmin.storage
            .from("tomo-docs")
            .createSignedUrl(storagePath, 300)

        if (signedUrlError) throw new Error(signedUrlError.message)

        return res.json({
            url: data.signedUrl,
            expires_in_seconds: 300,
            title: doc.title,
        })
    } catch (error) {
        console.error("Failed to create source PDF URL:", error)
        return res.status(500).json({
            error: "Failed to create source PDF URL.",
        })
    }
})

function getStoragePathFromFileUrl(fileUrl) {
    if (!fileUrl) return null

    const decoded = decodeURIComponent(String(fileUrl))

    const bucketMarker = "/tomo-docs/"
    if (decoded.includes(bucketMarker)) {
        return decoded
            .split(bucketMarker)[1]
            .split("?")[0]
    }

    if (decoded.startsWith("tomo-docs/")) {
        return decoded.replace("tomo-docs/", "")
    }

    return decoded.split("?")[0]
}

// Approve + auto-materialize (Phase 1 PoC)
// - documents.status: ingested -> verified
// - materialized rows: status = "verified" (simple PoC)
// - normalize Librela subtype during event materialization (aligns with reminder/calendar flow)
// - keep calendar sync as a separate explicit action (not triggered here)
router.post("/documents/:docId/approve", async (req, res) => {
    const { docId } = req.params
    const {
        verifiedBy = "rosa",
        notes = "",
        candidateFingerprint = null,
        acceptedPaths = [],
    } = req.body || {}

    try {
        // 1) Load doc + extracted JSON
        const { data: doc, error } = await sbAdmin
            .from("documents")
            .select("id, pet_id, doc_type, doc_date, source_org, title, status, raw_text, text_extracted, triage_result, updated_at")
            .eq("id", docId)
            .single()

        if (error || !doc) return res.status(404).json({ error: error?.message || "Document not found" })

        if (doc.status === "verified") {
            return res.status(409).json({
                error:
                    "This document is already verified. Use the repair workflow instead of re-verifying it.",
                reason: "already_verified",
            })
        }

        const extracted = doc.text_extracted
        if (!extracted || typeof extracted !== "object" || Object.keys(extracted).length === 0) {
            return res.status(400).json({ error: "No text_extracted found for this document." })
        }

        const approval = validateVerificationApproval({
            assessment: doc.triage_result,
            rawText: doc.raw_text,
            extracted,
            candidateFingerprint,
            acceptedPaths,
        })

        if (!approval.ok) {
            return res.status(409).json(approval)
        }

        const nowIso = new Date().toISOString()

        const materialization = buildVerifiedDocumentMaterialization({
            document: doc,
            extracted,
            verifiedBy,
            verifiedAt: nowIso,
            notes,
        })

        // 2) Mark doc verified (doc-level gate)
        const { documentUpdate: docUpdate } = materialization
        docUpdate.triage_result = {
            ...doc.triage_result,
            review: {
                accepted_paths: approval.accepted_paths,
                accepted_at: nowIso,
                accepted_by: verifiedBy,
                candidate_fingerprint: approval.candidate_fingerprint,
            },
        }
        docUpdate.updated_at = nowIso

        let verifyUpdate = sbAdmin
            .from("documents")
            .update(docUpdate)
            .eq("id", docId)

        verifyUpdate = doc.updated_at
            ? verifyUpdate.eq("updated_at", doc.updated_at)
            : verifyUpdate.is("updated_at", null)

        const { data: verifiedDoc, error: upErr } = await verifyUpdate
            .select("id")
            .maybeSingle()

        if (upErr) return res.status(500).json({ error: upErr.message })
        if (!verifiedDoc) {
            return res.status(409).json({
                error: "The document changed while it was being verified. Run the review again.",
                reason: "stale_candidate",
            })
        }

        // 3) Materialize outputs (MVP: delete then insert for this doc_id)
        // Keeps iteration idempotent and avoids duplicate rows during PoC.
        const [delEv, delCi, delLabs] = await Promise.all([
            sbAdmin.from("events").delete().eq("doc_id", docId),
            sbAdmin.from("cost_items").delete().eq("doc_id", docId),
            sbAdmin.from("labs").delete().eq("doc_id", docId),
        ])

        if (delEv.error) return res.status(500).json({ error: delEv.error.message })
        if (delCi.error) return res.status(500).json({ error: delCi.error.message })
        if (delLabs.error) return res.status(500).json({ error: delLabs.error.message })

        // 4) Build insert payloads from the same deterministic contract used by
        // lifecycle tests. Labs remain an empty Phase 1 scaffold.
        const eventsToInsert = materialization.events
        const costItemsToInsert = materialization.costItems
        const labsToInsert = materialization.labs

        // Vaccine evidence is the strictest contract in this slice. Run its
        // server-only transaction before any other trusted output so a due-date
        // conflict cannot leave partial events, costs, labs, or weight facts.
        for (const vaccineEvidence of materialization.vaccineEvidence) {
            const { error: vaccineErr } = await sbAdmin.rpc(
                "materialize_verified_vaccine_evidence",
                {
                    p_doc_id: docId,
                    p_evidence: vaccineEvidence,
                    p_verified_by: verifiedBy,
                }
            )

            if (vaccineErr) {
                await sbAdmin
                    .from("documents")
                    .update({
                        status: "needs_review",
                        triage_result: doc.triage_result,
                        updated_at: new Date().toISOString(),
                    })
                    .eq("id", docId)
                    .eq("status", "verified")

                return res.status(409).json({
                    error:
                        "The Rabies evidence conflicts with trusted data or could not be saved. The document remains in review.",
                    reason: "vaccine_evidence_materialization_failed",
                })
            }
        }

        // 5) Insert rows
        if (eventsToInsert.length) {
            const { error: evErr } = await sbAdmin.from("events").insert(eventsToInsert)
            if (evErr) return res.status(500).json({ error: evErr.message })
        }

        if (costItemsToInsert.length) {
            const { error: ciErr } = await sbAdmin.from("cost_items").insert(costItemsToInsert)
            if (ciErr) return res.status(500).json({ error: ciErr.message })
        }

        if (labsToInsert.length) {
            const { error: labErr } = await sbAdmin.from("labs").insert(labsToInsert)
            if (labErr) return res.status(500).json({ error: labErr.message })
        }

        const verifiedWeight = materialization.weightMeasurement

        if (verifiedWeight) {
            const { error: weightErr } = await sbAdmin.rpc(
                "materialize_verified_weight_measurement",
                {
                    p_doc_id: docId,
                    p_measurement: verifiedWeight,
                    p_verified_by: verifiedBy,
                }
            )

            if (weightErr) {
                return res.status(500).json({
                    error:
                        "The document was verified, but its weight could not be saved. Reopen the document to review the weight recovery action.",
                })
            }
        }

        // 6) Return updated counts
        const [eventsCount, costCount, labsCount, factsCount] = await Promise.all([
            sbAdmin.from("events").select("id", { count: "exact", head: true }).eq("doc_id", docId),
            sbAdmin.from("cost_items").select("id", { count: "exact", head: true }).eq("doc_id", docId),
            sbAdmin.from("labs").select("id", { count: "exact", head: true }).eq("doc_id", docId),
            sbAdmin.from("facts").select("id", { count: "exact", head: true }).eq("doc_id", docId),
        ])

        res.json({
            ok: true,
            status: "verified",
            materialized: {
                events: eventsCount.count ?? 0,
                cost_items: costCount.count ?? 0,
                labs: labsCount.count ?? 0,
                facts: factsCount.count ?? 0,
            },
        })
    } catch (err) {
        res.status(500).json({ error: err?.message || "Unexpected error" })
    }
})

// Update candidate truth (Phase 1 edit flow)
// Saves documents.text_extracted only (no materialization).
// Intended usage:
// - Save draft: status = "needs_review"
// - Save & verify: client calls this, then calls POST /approve
router.patch("/documents/:docId/text-extracted", async (req, res) => {
    const { docId } = req.params
    const { text_extracted, remarks = null, status = "needs_review" } = req.body || {}

    if (!text_extracted || typeof text_extracted !== "object") {
        return res.status(400).json({ error: "text_extracted must be a JSON object." })
    }

    // Optional: restrict allowed statuses to keep things sane
    const allowed = new Set(["ingested", "needs_review", "verified", "rejected"])
    const nextStatus = allowed.has(status) ? status : "needs_review"

    const { data: currentDoc, error: currentError } = await sbAdmin
        .from("documents")
        .select("id, status, text_extracted, triage_result")
        .eq("id", docId)
        .single()

    if (currentError || !currentDoc) {
        return res.status(404).json({
            error: currentError?.message || "Document not found",
        })
    }

    if (currentDoc.status === "verified") {
        return res.status(409).json({
            error: "Verified records must use the governed repair workflow.",
            reason: "already_verified",
        })
    }

    const nextDocDate = firstValidDate(
        text_extracted.doc_date,
        text_extracted.events?.[0]?.event_date,
        text_extracted.cost_items?.[0]?.service_date
    )

    const changedAt = new Date().toISOString()
    const updatePayload = {
        text_extracted,
        source_org:
            typeof text_extracted.source_org === "string" &&
            text_extracted.source_org.trim()
                ? text_extracted.source_org.trim()
                : null,
        remarks,
        status: nextStatus,
        updated_at: changedAt,
        triage_result: buildStaleAssessment({
            previousAssessment: currentDoc.triage_result,
            previousExtracted: currentDoc.text_extracted,
            nextExtracted: text_extracted,
            changedAt,
        }),
    }

    if (nextDocDate) {
        updatePayload.doc_date = nextDocDate
    }

    const { data, error } = await sbAdmin
        .from("documents")
        .update(updatePayload)
        .eq("id", docId)
        .select("id, status, updated_at")
        .single()

    if (error) return res.status(500).json({ error: error.message })
    res.json({ ok: true, doc: data })
})

export default router
