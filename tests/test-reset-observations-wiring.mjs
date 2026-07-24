#!/usr/bin/env node
// Wiring contract for I008 kimi 5h monitoring: observation tracking, expiry
// fallback, envelope enrichment, and history bootstrap in ProfileController.
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, "..")
const read = (p) => readFileSync(join(root, p), "utf8")

const controller = read("contents/ui/ProfileController.qml")
const resetEvents = read("contents/ui/js/QuotaResetEvents.js")

function functionBlock(src, name) {
    const start = src.indexOf("function " + name + "(")
    assert.ok(start >= 0, name + " must exist")
    let depth = 0, i = src.indexOf("{", start)
    const begin = i
    for (; i < src.length; i++) {
        if (src[i] === "{") depth++
        else if (src[i] === "}") { depth--; if (depth === 0) return src.slice(begin, i + 1) }
    }
    throw new Error("unbalanced braces in " + name)
}

// Module is imported and state properties exist.
assert.match(controller, /import "js\/ResetObservations\.js" as ResetObs/)
assert.match(controller, /property var observationState: \(\{\}\)/)
assert.match(controller, /property var resetHistoryByKey: \(\{\}\)/)

// Observation tracking runs on every accepted poll, BEFORE reset detection
// (which may early-return) and before any notification.
const handle = functionBlock(controller, "handleQuotaResets")
const trackAt = handle.indexOf("trackWindowObservations(profile, nextWindows)")
const detectAt = handle.indexOf("QuotaReset.detectResets(")
assert.ok(trackAt >= 0 && detectAt >= 0 && trackAt < detectAt,
    "observation tracking must precede detectResets in handleQuotaResets")

// Envelope enrichment (prediction audit + history update) precedes logging,
// and history update is not gated behind the log toggle.
const enrichAt = handle.indexOf("enrichResetEnvelopes(profile, result.envelopes)")
const logAt = handle.indexOf("logQuotaResetEnvelopes(result.envelopes)")
assert.ok(enrichAt >= 0 && logAt >= 0 && enrichAt < logAt,
    "enrichment must precede logQuotaResetEnvelopes")
assert.match(handle, /if \(result\.envelopes && result\.envelopes\.length\)\s*\n\s*enrichResetEnvelopes/,
    "enrichment must run even when the log toggle is off")

// Expiry fallback annotates windows in BOTH usageResult paths, before the
// registry transition, using the effective provider.
const applyLegacy = functionBlock(controller, "applyUsageResult")
assert.match(applyLegacy, /ResetObs\.applyExpiryFallback\(\s*result\.windows, resetHistoryByKey,/)
const fallbackAtLegacy = applyLegacy.indexOf("ResetObs.applyExpiryFallback(")
const transitionAtLegacy = applyLegacy.indexOf("applyRegistryResult(Registry.transition({")
assert.ok(fallbackAtLegacy >= 0 && fallbackAtLegacy < transitionAtLegacy,
    "fallback must precede the registry transition in applyUsageResult")

const applyTransition = functionBlock(controller, "applyRefreshTransition")
assert.match(applyTransition, /ResetObs\.applyExpiryFallback\(\s*transition\.usageResult\.windows, resetHistoryByKey,/)
const fallbackAtT = applyTransition.indexOf("ResetObs.applyExpiryFallback(")
const acceptedAtT = applyTransition.indexOf("var usageAccepted = applyRegistryResult(")
assert.ok(fallbackAtT >= 0 && fallbackAtT < acceptedAtT,
    "fallback must precede the registry transition in applyRefreshTransition")

// Observation writes reuse the reset log writer with a distinct quoted tag and
// the dedicated batched command builder.
const track = functionBlock(controller, "trackWindowObservations")
assert.match(track, /QuotaReset\.buildObservationLogCommand\(settings, provider, profile\.id, payload\)/)
assert.match(track, /"OBS_LOG="/)
assert.match(track, /resetLogWriter\.connectSource\(": " \+ shellQuote\(tag\)/)
assert.match(track, /QuotaReset\.effectiveProvider\(profile\)/)

// History bootstrap: reader DataSource + load on home resolution + merge keeps
// the freshest record per window.
assert.match(controller, /id: resetHistoryReader[\s\S]*?engine: "executable"/)
assert.match(controller, /controller\.loadResetHistory\(\)/)
const consume = functionBlock(controller, "consumeResetHistory")
assert.match(consume, /JSON\.parse\(line\)/)
assert.match(consume, />= \(Number\(cur\.observedAtMs\)/)

// Pure-side helpers exist with the fixed transport shapes.
assert.match(resetEvents, /function buildObservationPaths\(/)
assert.match(resetEvents, /resets\/observations\/last-/)
assert.match(resetEvents, /function buildObservationLogCommand\(/)
assert.match(resetEvents, /function buildHistoryReadCommand\(/)
assert.match(resetEvents, /resets\/latest\//)

console.log("All reset-observations wiring tests passed.")
