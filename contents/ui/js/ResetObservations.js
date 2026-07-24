.pragma library

/**
 * Per-window observation tracking, reset-history-based expiry estimation, and
 * reset-envelope enrichment for misprediction auditing.
 *
 * Why: providers (kimi especially) may omit or move their reported reset time.
 * Recording what we observed and what we showed the user lets us (a) estimate
 * the approximate expiry of the current window from recorded reset history and
 * (b) investigate every reset event — including "we thought it would be in X
 * hours but it reset early".
 *
 * Pure module — no Plasma, filesystem, or network. The controller owns the
 * in-memory state and the log-reset.sh writes.
 */

var SESSION_WINDOW_MS = 5 * 60 * 60 * 1000
var RING_LIMIT = 8
var MATERIAL_USAGE_DELTA_PP = 1
var HEARTBEAT_MS = 60 * 60 * 1000
// Drift-triggered records (usage/eta moves) need this much time since the
// last log, so usage flapping ±1pp across the logged value cannot spawn a
// shell write on every poll. Heartbeats are exempt.
var MIN_LOG_INTERVAL_MS = 5 * 60 * 1000
// An ETA that moved less than this is provider clock jitter, not a change.
var ETA_JITTER_MS = 60 * 1000

function observationKey(provider, profileId, windowId) {
    return String(provider || "unknown") + "|"
        + String(profileId || "profile") + "|"
        + String(windowId || "window")
}

function windowStartMsFromReset(resetAtMs, periodMs) {
    var reset = Number(resetAtMs) || 0
    var period = Number(periodMs) || 0
    if (reset <= 0 || period <= 0)
        return 0
    return reset - period
}

/**
 * Estimate the current window's expiry from a recorded reset event (the
 * envelopes written to resets/latest/*.json). Window start is derived from
 * the new reset timestamp when known (provider-precision), else from our
 * observation time. When the estimate is already in the past (missed resets
 * while the widget was off), roll forward by whole periods — cadence assumed
 * fixed, confidence reported as "rolled".
 *
 * @returns {object|null} { etaMs, windowStartMs, confidence, basedOnObservedAtMs }
 */
function estimateExpiryMs(historyEntry, periodMs, nowMs) {
    if (!historyEntry)
        return null
    var period = Number(periodMs) || 0
    if (period <= 0)
        return null
    var now = Number(nowMs) || 0

    var start = windowStartMsFromReset(historyEntry.newResetAtMs, period)
    if (start <= 0)
        start = Number(historyEntry.observedAtMs) || 0
    if (start <= 0)
        return null

    var eta = start + period
    var confidence = "high"
    if (now > 0 && eta <= now) {
        var periods = Math.floor((now - start) / period)
        eta = start + (periods + 1) * period
        confidence = "rolled"
    }
    return {
        etaMs: eta,
        windowStartMs: start,
        confidence: confidence,
        basedOnObservedAtMs: Number(historyEntry.observedAtMs) || 0
    }
}

/**
 * Annotate parsed windows in place with an expiry source and, when the
 * provider gave no reset time, a history-based estimate. Provider-reported
 * values always win. Returns the same array for chaining.
 */
function applyExpiryFallback(windows, historyByKey, provider, profileId, nowMs) {
    if (!windows || !windows.length)
        return windows
    for (var i = 0; i < windows.length; i++) {
        var w = windows[i]
        if (!w || !w.id)
            continue
        var reported = Number(w.resetAtMs) || 0
        w.reportedResetAtMs = reported
        if (reported > 0) {
            w.resetAtSource = "provider"
            continue
        }
        var key = observationKey(provider, profileId, w.id)
        var entry = historyByKey ? historyByKey[key] : null
        var est = estimateExpiryMs(entry, Number(w.periodMs) || 0, nowMs)
        if (est) {
            w.resetAtMs = est.etaMs
            w.resetAtSource = "history"
            w.resetAtEstimated = true
            w.resetAtEstimateConfidence = est.confidence
        } else {
            w.resetAtSource = "none"
        }
    }
    return windows
}

function copyWindowObservation(window, nowMs) {
    var source = String((window && window.resetAtSource) || "provider")
    var reported = Number(window && window.reportedResetAtMs) || 0
    // Only provider-sourced windows may treat resetAtMs as "reported" — for a
    // history estimate that would record our own guess as provider truth.
    if (reported <= 0 && source === "provider")
        reported = Number(window && window.resetAtMs) || 0
    return {
        t: Number(nowMs) || 0,
        usage: Math.round((Number(window && window.usagePercent) || 0) * 10) / 10,
        reportedResetAtMs: reported,
        shownEtaMs: Number(window && window.resetAtMs) || 0,
        etaSource: source
    }
}

/**
 * Track one window observation in the shared state map. Ring per key keeps
 * the last RING_LIMIT observations. Material change = usage drifted ≥1pp
 * from the last LOGGED record (not the previous poll, so a slow steady climb
 * still gets logged), the shown ETA moved beyond jitter, the reported reset
 * changed, or a heartbeat is due.
 *
 * @returns {object} { state, entry, material, record }
 */
function trackObservation(state, key, window, nowMs) {
    var next = state || {}
    var now = Number(nowMs) || 0
    var record = copyWindowObservation(window, now)
    var entry = next[key]
    if (!entry) {
        entry = { ring: [], last: null, lastLogged: null, lastLoggedT: 0 }
        next[key] = entry
    }

    var material = false
    var ref = entry.lastLogged
    if (!ref) {
        material = true
    } else {
        var drift = false
        if (Math.abs(record.usage - (Number(ref.usage) || 0)) >= MATERIAL_USAGE_DELTA_PP)
            drift = true
        var refEta = Number(ref.shownEtaMs) || 0
        if ((record.shownEtaMs > 0) !== (refEta > 0))
            drift = true
        else if (record.shownEtaMs > 0
                && Math.abs(record.shownEtaMs - refEta) > ETA_JITTER_MS)
            drift = true
        // NB: the jittered ETA check above also absorbs provider reset_at
        // clock nudges; a strict reportedResetAtMs compare would log every poll.
        var sinceLog = now - (Number(entry.lastLoggedT) || 0)
        if (sinceLog >= HEARTBEAT_MS)
            material = true
        else if (drift && sinceLog >= MIN_LOG_INTERVAL_MS)
            material = true
    }

    entry.ring.push(record)
    while (entry.ring.length > RING_LIMIT)
        entry.ring.shift()
    entry.last = record
    if (material) {
        entry.lastLogged = record
        entry.lastLoggedT = now
    }

    return { state: next, entry: entry, material: material, record: record }
}

/**
 * Add the misprediction audit block to a reset envelope:
 * - prediction: the ETA we last showed the user, its source, when we showed
 *   it, how long was left at that moment, and how wrong it turned out to be
 *   (errorMs = observed reset − expected reset; negative = reset came early)
 * - historyEstimateMs: what reset-history estimation said at detection time
 * - recentObservations: the observation ring leading up to the reset
 */
function enrichEnvelope(envelope, obsEntry, historyByKey, nowMs) {
    if (!envelope || typeof envelope !== "object")
        return envelope
    var out = envelope
    var key = observationKey(envelope.provider, envelope.profileId, envelope.windowId)

    // The ring's newest observation is POST-reset (tracking runs on the same
    // poll that detected the reset). The prediction we must audit is the last
    // observation whose shown ETA was superseded by this reset.
    var newReset = Number(envelope.newResetAtMs) || 0
    var ring = obsEntry && obsEntry.ring ? obsEntry.ring : []
    var last = null
    for (var i = ring.length - 1; i >= 0; i--) {
        var eta = Number(ring[i].shownEtaMs) || 0
        if (eta > 0 && eta !== newReset) {
            last = ring[i]
            break
        }
    }
    if (last) {
        var shownAt = Number(last.t) || 0
        out.prediction = {
            source: String(last.etaSource || "provider"),
            shownEtaMs: Number(last.shownEtaMs) || 0,
            shownEtaAtMs: shownAt,
            remainingMsWhenShownMs: shownAt > 0
                ? (Number(last.shownEtaMs) || 0) - shownAt : null,
            errorMs: (Number(envelope.observedAtMs) || 0) - (Number(last.shownEtaMs) || 0)
        }
    } else if ((Number(envelope.expectedResetAtMs) || 0) > 0) {
        // No observation ring yet (e.g. first poll after restart): fall back
        // to the previous window's expected reset as the believed prediction.
        out.prediction = {
            source: String(envelope.expectedResetSource || "provider"),
            shownEtaMs: Number(envelope.expectedResetAtMs) || 0,
            shownEtaAtMs: 0,
            remainingMsWhenShownMs: null,
            errorMs: (Number(envelope.observedAtMs) || 0)
                - (Number(envelope.expectedResetAtMs) || 0)
        }
    } else {
        out.prediction = { source: "none", shownEtaMs: 0, shownEtaAtMs: 0,
                           remainingMsWhenShownMs: null, errorMs: null }
    }

    var historyEntry = historyByKey ? historyByKey[key] : null
    var period = Number(envelope.periodMs) || 0
    var est = estimateExpiryMs(historyEntry, period, nowMs)
    out.historyEstimateMs = est ? est.etaMs : 0
    out.historyEstimateConfidence = est ? est.confidence : ""

    out.recentObservations = ring.slice()
    return out
}

/** JSONL record appended on material change (batched per profile poll). */
function buildObservationRecord(profile, windowId, record, nowMs) {
    return {
        observedAtMs: Number(nowMs) || 0,
        provider: String((profile && profile.provider) || "unknown"),
        profileId: String((profile && profile.id) || ""),
        windowId: String(windowId || ""),
        usagePercent: Number(record && record.usage) || 0,
        reportedResetAtMs: Number(record && record.reportedResetAtMs) || 0,
        shownEtaMs: Number(record && record.shownEtaMs) || 0,
        etaSource: String((record && record.etaSource) || "provider")
    }
}
