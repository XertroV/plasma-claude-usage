#!/usr/bin/env node
// Regression guard for the loading-watchdog loop fix and the 90-minute
// auth-failure hold. The watchdog + dueProfiles scheduling live in QML, so
// these are source-pattern assertions (same seam as the other *-wiring tests).
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const read = (p) => readFileSync(join(here, "..", p), "utf8")

const pc = read("contents/ui/ProfileController.qml")
const reg = read("contents/ui/js/ProfileRegistry.js")

// --- 90-minute auth-failure hold ---
assert.match(pc, /authRetryHoldMs:\s*90\s*\*\s*60\s*\*\s*1000/,
    "authRetryHoldMs is 90 minutes")
// suspended re-cat must never poll faster than the auth hold
assert.match(pc,
    /var interval = Math\.max\(effectiveRefreshIntervalMs\(p\),\s*authRetryHoldMs\)/,
    "dueProfiles floors the suspended interval to authRetryHoldMs")

// --- loading watchdog (loop fix) ---
assert.match(pc, /readonly property int loadingWatchdogMs:/,
    "loadingWatchdogMs constant declared")
assert.match(pc, /function reconcileStuckLoading\s*\(/,
    "reconcileStuckLoading defined")
assert.match(pc, /now - since < loadingWatchdogMs/,
    "watchdog compares elapsed loading against loadingWatchdogMs")
assert.match(pc, /purgePendingForProfile\(p\.id\)/,
    "watchdog frees the stuck profile's pending credential slot")
assert.match(pc, /refreshGeneration:\s*newGen/,
    "watchdog fences the generation so a late reply is dropped")
// timer wiring
assert.match(pc,
    /id:\s*loadingWatchdog[\s\S]{0,160}onTriggered:\s*controller\.reconcileStuckLoading\(\)/,
    "loadingWatchdog Timer triggers reconcileStuckLoading")
// loadingSince stamped when a row enters loading
assert.match(pc, /started\.loadingSince = Date\.now\(\)/,
    "started transition stamps loadingSince")

// --- loadingSince must survive rediscovery reconciliation ---
assert.match(reg, /"loadingSince"/,
    "ProfileRegistry LIVE_FIELDS includes loadingSince")
assert.match(reg, /loadingSince:\s*0/,
    "ProfileRegistry BLANK_LIVE_DEFAULTS seeds loadingSince")

console.log("All loop-watchdog + auth-hold wiring tests passed.")
