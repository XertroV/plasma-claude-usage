#!/usr/bin/env node
import assert from "node:assert/strict"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { loadQmlJs } from "./helpers/load-qml-js.mjs"

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, "..")
const RO = loadQmlJs(join(root, "contents/ui/js/ResetObservations.js"), {}, [
    "SESSION_WINDOW_MS",
    "observationKey",
    "estimateExpiryMs",
    "applyExpiryFallback",
    "trackObservation",
    "enrichEnvelope",
    "buildObservationRecord"
])

const MS_5H = 5 * 60 * 60 * 1000
const T0 = Date.parse("2026-07-25T00:00:00.000Z")
const M = 60e3

// --- estimateExpiryMs ---------------------------------------------------------
{
    assert.equal(RO.estimateExpiryMs(null, MS_5H, T0), null)
    assert.equal(RO.estimateExpiryMs({ observedAtMs: T0 }, 0, T0), null)

    // Provider-precision: newResetAtMs pins the window start exactly.
    let est = RO.estimateExpiryMs(
        { observedAtMs: T0 - 60e3, newResetAtMs: T0 + MS_5H }, MS_5H, T0)
    assert.equal(est.etaMs, T0 + MS_5H)
    assert.equal(est.confidence, "high")

    // Observation-time fallback when the event lacks a new reset timestamp.
    est = RO.estimateExpiryMs({ observedAtMs: T0, newResetAtMs: 0 }, MS_5H, T0 + 1000)
    assert.equal(est.etaMs, T0 + MS_5H)
    assert.equal(est.confidence, "high")

    // Stale history (missed resets while off): roll forward by whole periods.
    est = RO.estimateExpiryMs({ observedAtMs: T0, newResetAtMs: 0 }, MS_5H, T0 + 12 * 60 * 60 * 1000)
    assert.equal(est.etaMs, T0 + 15 * 60 * 60 * 1000) // next 5h boundary after now
    assert.equal(est.confidence, "rolled")

    // Exact boundary: eta == now is already expired -> roll forward.
    est = RO.estimateExpiryMs({ observedAtMs: T0 - MS_5H, newResetAtMs: 0 }, MS_5H, T0)
    assert.equal(est.etaMs, T0 + MS_5H)
    assert.equal(est.confidence, "rolled")
}

// --- applyExpiryFallback ------------------------------------------------------
{
    const key = RO.observationKey("kimi", "kimi-1", "session")
    const history = {}
    history[key] = { observedAtMs: T0 - 4 * 60 * 60e3, newResetAtMs: 0 }

    // Provider value always wins.
    let wins = [{ id: "session", resetAtMs: T0 + 999, periodMs: MS_5H }]
    RO.applyExpiryFallback(wins, history, "kimi", "kimi-1", T0)
    assert.equal(wins[0].resetAtMs, T0 + 999)
    assert.equal(wins[0].resetAtSource, "provider")
    assert.equal(wins[0].reportedResetAtMs, T0 + 999)
    assert.equal(wins[0].resetAtEstimated, undefined)

    // Missing provider value -> history estimate fills in.
    wins = [{ id: "session", resetAtMs: 0, periodMs: MS_5H }]
    RO.applyExpiryFallback(wins, history, "kimi", "kimi-1", T0)
    assert.equal(wins[0].resetAtMs, T0 + 60 * 60e3) // observedAt(T0-4h) + 5h
    assert.equal(wins[0].resetAtSource, "history")
    assert.equal(wins[0].resetAtEstimated, true)
    assert.equal(wins[0].resetAtEstimateConfidence, "high")

    // No history -> untouched, marked source none.
    wins = [{ id: "session", resetAtMs: 0, periodMs: MS_5H }]
    RO.applyExpiryFallback(wins, {}, "kimi", "kimi-1", T0)
    assert.equal(wins[0].resetAtMs, 0)
    assert.equal(wins[0].resetAtSource, "none")
}

// --- trackObservation ---------------------------------------------------------
{
    let state = {}
    const key = "kimi|kimi-1|session"
    const win = (usage, eta) => ({ id: "session", usagePercent: usage, resetAtMs: eta,
                                   reportedResetAtMs: eta, resetAtSource: "provider" })

    let r = RO.trackObservation(state, key, win(10, T0 + MS_5H), T0)
    assert.equal(r.material, true, "first observation is material")
    state = r.state

    r = RO.trackObservation(state, key, win(10.4, T0 + MS_5H), T0 + 1 * M)
    assert.equal(r.material, false, "sub-1pp usage move is not material")

    r = RO.trackObservation(state, key, win(11.2, T0 + MS_5H), T0 + 2 * M)
    assert.equal(r.material, false, "drift inside the 5m cooldown is suppressed")

    r = RO.trackObservation(state, key, win(11.2, T0 + MS_5H), T0 + 6 * M)
    assert.equal(r.material, true, "drift vs last logged is material after cooldown")
    state = r.state

    r = RO.trackObservation(state, key, win(11.2, T0 + MS_5H + 30e3), T0 + 7 * M)
    assert.equal(r.material, false, "sub-jitter eta move is not material")

    r = RO.trackObservation(state, key, win(11.2, T0 + MS_5H + 5 * M), T0 + 8 * M)
    assert.equal(r.material, false, "eta drift inside cooldown is suppressed")

    r = RO.trackObservation(state, key, win(11.2, T0 + MS_5H + 5 * M), T0 + 12 * M)
    assert.equal(r.material, true, "eta drift beyond jitter is material after cooldown")
    state = r.state

    // Oscillation: flapping ±1pp across the logged value cannot spam the log.
    r = RO.trackObservation(state, key, win(12.5, T0 + MS_5H + 5 * M), T0 + 13 * M)
    assert.equal(r.material, false, "flap up inside cooldown suppressed")
    r = RO.trackObservation(state, key, win(11.2, T0 + MS_5H + 5 * M), T0 + 14 * M)
    assert.equal(r.material, false, "flap down inside cooldown suppressed")
    r = RO.trackObservation(state, key, win(12.5, T0 + MS_5H + 5 * M), T0 + 18 * M)
    assert.equal(r.material, true, "sustained drift logs once the cooldown elapses")
    state = r.state

    // Heartbeat fires at exactly HEARTBEAT_MS since the last log.
    r = RO.trackObservation(state, key, win(12.5, T0 + MS_5H + 5 * M), T0 + 18 * M + 60 * M)
    assert.equal(r.material, true, "heartbeat at exactly 60m is material")

    // Ring caps at 8.
    for (let i = 0; i < 20; i++)
        state = RO.trackObservation(state, key, win(11.2, T0 + MS_5H), T0 + 90 * M + i).state
    assert.equal(state[key].ring.length, 8)
}

// --- observation labeling: history estimates are not "reported" ---------------
{
    let state = {}
    const r = RO.trackObservation(state, "kimi|k|session", {
        id: "session", usagePercent: 5,
        resetAtMs: T0 + 2 * 60 * 60e3,      // shown estimate
        reportedResetAtMs: 0,               // provider gave nothing
        resetAtSource: "history"
    }, T0)
    assert.equal(r.record.shownEtaMs, T0 + 2 * 60 * 60e3)
    assert.equal(r.record.etaSource, "history")
    assert.equal(r.record.reportedResetAtMs, 0,
        "history-sourced windows must not record the estimate as provider-reported")
}

// --- enrichEnvelope -----------------------------------------------------------
{
    const key = "kimi|kimi-1|session"
    let state = {}
    // Pre-reset observations: believed eta T0+5h.
    state = RO.trackObservation(state, key, {
        id: "session", usagePercent: 80, resetAtMs: T0 + MS_5H,
        reportedResetAtMs: T0 + MS_5H, resetAtSource: "provider"
    }, T0 - 10 * 60e3).state
    // Post-reset observation (same poll that detected the reset): new eta.
    state = RO.trackObservation(state, key, {
        id: "session", usagePercent: 2, resetAtMs: T0 + 2 * MS_5H,
        reportedResetAtMs: T0 + 2 * MS_5H, resetAtSource: "provider"
    }, T0).state

    const envelope = {
        observedAtMs: T0,
        provider: "kimi", profileId: "kimi-1", windowId: "session",
        kind: "early",
        expectedResetAtMs: T0 + MS_5H,
        expectedResetSource: "provider",
        newResetAtMs: T0 + 2 * MS_5H,
        periodMs: MS_5H
    }
    // Ring's newest obs shows the post-reset eta; enrichment must audit the
    // PRE-reset prediction (shownEta != newResetAtMs).
    const hist = {}
    hist[key] = { observedAtMs: T0 - 6 * 60 * 60e3, newResetAtMs: 0 }
    RO.enrichEnvelope(envelope, state[key], hist, T0)

    assert.equal(envelope.prediction.source, "provider")
    assert.equal(envelope.prediction.shownEtaMs, T0 + MS_5H)
    assert.equal(envelope.prediction.shownEtaAtMs, T0 - 10 * 60e3)
    // We thought 310 minutes remained; it reset at T0 — 5h early.
    assert.equal(envelope.prediction.remainingMsWhenShownMs, MS_5H + 10 * 60e3)
    assert.equal(envelope.prediction.errorMs, -MS_5H)
    // Stale history (T0-6h) rolls forward to the next future 5h boundary.
    assert.equal(envelope.historyEstimateMs, T0 + 4 * 60 * 60e3)
    assert.equal(envelope.historyEstimateConfidence, "rolled")
    assert.equal(envelope.recentObservations.length, 2)

    // No ring: falls back to the previous window's expected reset.
    const env2 = {
        observedAtMs: T0, provider: "kimi", profileId: "kimi-1", windowId: "session",
        expectedResetAtMs: T0 + MS_5H, expectedResetSource: "history",
        newResetAtMs: T0 + 2 * MS_5H, periodMs: MS_5H
    }
    RO.enrichEnvelope(env2, null, {}, T0)
    assert.equal(env2.prediction.source, "history")
    assert.equal(env2.prediction.shownEtaMs, T0 + MS_5H)
    assert.equal(env2.prediction.errorMs, -MS_5H)

    // Nothing known: source none, null error.
    const env3 = { observedAtMs: T0, provider: "kimi", profileId: "k", windowId: "session",
                   expectedResetAtMs: 0, newResetAtMs: T0 + MS_5H, periodMs: MS_5H }
    RO.enrichEnvelope(env3, null, {}, T0)
    assert.equal(env3.prediction.source, "none")
    assert.equal(env3.prediction.errorMs, null)
}

// --- buildObservationRecord ---------------------------------------------------
{
    const rec = RO.buildObservationRecord(
        { provider: "kimi", id: "kimi-1" }, "session",
        { t: T0, usage: 42.34, reportedResetAtMs: T0 + MS_5H,
          shownEtaMs: T0 + MS_5H, etaSource: "history" }, T0)
    assert.deepEqual(rec, {
        observedAtMs: T0,
        provider: "kimi",
        profileId: "kimi-1",
        windowId: "session",
        usagePercent: 42.34,
        reportedResetAtMs: T0 + MS_5H,
        shownEtaMs: T0 + MS_5H,
        etaSource: "history"
    })
}

console.log("All reset-observations tests passed.")
