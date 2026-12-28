import test from "node:test"
import assert from "node:assert/strict"
import { createConversationalHomeState } from "../Dashboard/conversationalHomeState.js"
import { repairedReminderId, updateVerificationStatus } from "./reminderCompletion.js"

const audit = { invoice_repair: { reminder_id: "shot-1" } }
const saved = { state: "saved", remind: "2027-01-04" }

test("a synced repair can navigate after reload even when the API removed the Calendar action ID", () => {
    assert.equal(repairedReminderId({ ...saved, synced: true, reminderId: null }, audit), "shot-1")
    assert.equal(repairedReminderId({ ...saved, synced: false, reminderId: "shot-1" }, audit), "shot-1")
})

test("unconfirmed, inactive, and unlinked repairs cannot select an unrelated reminder", () => {
    assert.equal(repairedReminderId({ state: "available" }, audit), null)
    assert.equal(repairedReminderId({ ...saved, remind: null }, audit), null)
    assert.equal(repairedReminderId(saved, {}), null)
    assert.equal(repairedReminderId(saved, { invoice_repair: { reminder_id: " " } }), null)
})

test("standard verification targets the latest saved reminder, even when Calendar fails", () => {
    const previous = updateVerificationStatus({}, "librela", { phase: "synced", reminderId: "shot-1" })
    const next = updateVerificationStatus(previous, "insurance", { phase: "saved_only", reminderId: "claim-2" })
    assert.equal(previous.lastReminderId, "shot-1")
    assert.equal(next.lastReminderId, "claim-2")
    assert.equal(next.librela.reminderId, "shot-1")
    assert.equal(updateVerificationStatus(next, "librela", { phase: "error" }).lastReminderId, "claim-2")
})

test("a successful Calendar retry keeps the reminder ID, and a weight action cannot replace it", () => {
    const state = updateVerificationStatus({}, "insurance", { phase: "syncing", reminderId: "claim-1" })
    assert.equal(state.lastReminderId, undefined)
    const success = updateVerificationStatus(state, "insurance", { phase: "synced" })
    assert.equal(success.lastReminderId, "claim-1")
    assert.equal(updateVerificationStatus(success, "weight", { phase: "synced" }).lastReminderId, "claim-1")
})

test("no completion actions for previews, failures, weight only or missing IDs", () => {
    for (const phase of ["creating", "previewing", "repair_ready", "repairing", "error"]) {
        assert.equal(updateVerificationStatus({}, "librela", { phase, reminderId: "x" }).lastReminderId, undefined)
    }
    assert.equal(updateVerificationStatus({}, "insurance", { phase: "saved_only" }).lastReminderId, undefined)
    assert.equal(updateVerificationStatus({}, "weight", { phase: "synced", reminderId: "x" }).lastReminderId, undefined)
})

test("only an explicit target opens Reminders on desktop and compact screens", () => {
    for (const compact of [false, true]) {
        const opened = createConversationalHomeState({ compact, reminderId: "shot-1" })
        assert.equal(opened.activeSection, "reminders")
        assert.equal(opened.drawerOpen, true)
        for (const reminderId of [undefined, null, "", " ", {}]) {
            const normal = createConversationalHomeState({ compact, reminderId })
            assert.equal(normal.activeSection, "profile")
            assert.equal(normal.drawerOpen, !compact)
        }
    }
})
