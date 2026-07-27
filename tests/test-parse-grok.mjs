#!/usr/bin/env node
/**
 * Grok billing parse: combined 7d = creditUsagePercent (Api + Build pool),
 * product breakdown as usageSegments (+ hidden extras). Parity with quotas.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { loadQmlJs } from "./helpers/load-qml-js.mjs"

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, "..")
const QC = loadQmlJs(join(root, "contents/ui/js/QuotaCommon.js"), {},
    ["makeWindow", "parseResetMs", "productSegmentColor", "usageSegmentsList"])
const QP = loadQmlJs(join(root, "contents/ui/js/QuotaParsers.js"), { QC },
    ["parseGrok", "shortenGrokProduct", "grokProductSegments", "formatGrokSegmentTooltip"])

function fixture(name) {
    return JSON.parse(readFileSync(join(root, "fixture-examples", name), "utf8"))
}

function byId(windows, id) {
    return windows.find(w => w.id === id)
}

// ── shorten helpers ─────────────────────────────────────────────────
assert.equal(QP.shortenGrokProduct("GrokBuild"), "build")
assert.equal(QP.shortenGrokProduct("Api"), "api")
assert.equal(QP.shortenGrokProduct("API"), "api")
assert.equal(QP.shortenGrokProduct("GrokChat"), "chat")

// ── Live-shape: Api 46% + Build 54% = combined 100% ─────────────────
{
    const defaultBody = fixture("2026-07-13-grok-billing-default.json")
    const credits = fixture("2026-07-28-grok-billing-credits-api-build.json")
    const r = QP.parseGrok(defaultBody, credits)
    const session = byId(r.windows, "session")
    assert.ok(session, "session window present")
    assert.equal(session.label, "7d")
    assert.equal(session.usagePercent, 100,
        "combined creditUsagePercent, not first product alone")
    assert.ok(session.usageSegments && session.usageSegments.length === 2)
    assert.deepEqual(
        session.usageSegments.map(s => [s.id, s.percent]),
        [["build", 54], ["api", 46]]
    )
    assert.equal(session.tooltipExtra, "build 54% · api 46%")
    // GrokChat without percent must not become a segment or window
    assert.equal(session.usageSegments.some(s => s.id === "chat"), false)
    assert.equal(r.windows.some(w => w.id === "extra_chat"), false)
    // Optional extras (hidden)
    const buildExtra = byId(r.windows, "extra_build")
    const apiExtra = byId(r.windows, "extra_api")
    assert.ok(buildExtra)
    assert.equal(buildExtra.usagePercent, 54)
    assert.equal(buildExtra.defaultVisible, false)
    assert.ok(apiExtra)
    assert.equal(apiExtra.usagePercent, 46)
    assert.equal(apiExtra.defaultVisible, false)
    // Monthly still present
    assert.ok(byId(r.windows, "weekly"))
}

// ── Single-product fixture: overall still wins, one segment ─────────
{
    const r = QP.parseGrok(
        fixture("2026-07-13-grok-billing-default.json"),
        fixture("2026-07-13-grok-billing-credits.json")
    )
    const session = byId(r.windows, "session")
    assert.equal(session.usagePercent, 75)
    assert.equal(session.label, "7d")
    assert.deepEqual(session.usageSegments.map(s => [s.id, s.percent]),
        [["build", 75]])
    // Single segment → PaceBar treats as non-multi (need 2+)
    assert.equal(QC.usageSegmentsList(session).length, 1)
}

// ── creditUsagePercent without productUsage ─────────────────────────
{
    const r = QP.parseGrok(
        { monthlyLimit: 10000, used: 1000, billingPeriodEnd: "2026-08-01T00:00:00Z" },
        { currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY",
                           end: "2026-07-24T00:00:00Z" },
          creditUsagePercent: 12 }
    )
    const session = byId(r.windows, "session")
    assert.equal(session.usagePercent, 12)
    assert.equal(session.usageSegments, undefined)
    assert.equal(r.windows.some(w => String(w.id).indexOf("extra_") === 0), false)
}

// ── No overall: sum products (capped at 100) ────────────────────────
{
    const r = QP.parseGrok({}, {
        currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY",
                         start: "2026-07-01T00:00:00Z",
                         end: "2026-07-08T00:00:00Z" },
        productUsage: [
            { product: "GrokBuild", usagePercent: 40 },
            { product: "Api", usagePercent: 30 }
        ]
    })
    const session = byId(r.windows, "session")
    assert.equal(session.usagePercent, 70)
    assert.equal(session.usageSegments.length, 2)
}

// ── Sum over 100 without overall: cap combined ──────────────────────
{
    const r = QP.parseGrok({}, {
        currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY",
                         end: "2026-07-08T00:00:00Z" },
        productUsage: [
            { product: "GrokBuild", usagePercent: 60 },
            { product: "Api", usagePercent: 60 }
        ]
    })
    assert.equal(byId(r.windows, "session").usagePercent, 100)
}

// ── Overall prefers creditUsage over product first-row ──────────────
{
    // Regression: old parser used first product (54) and dropped Api.
    const r = QP.parseGrok({}, {
        currentPeriod: { type: "USAGE_PERIOD_TYPE_WEEKLY",
                         end: "2026-07-28T00:00:00Z" },
        creditUsagePercent: 100,
        productUsage: [
            { product: "GrokBuild", usagePercent: 54 },
            { product: "Api", usagePercent: 46 }
        ]
    })
    assert.equal(byId(r.windows, "session").usagePercent, 100)
    assert.notEqual(byId(r.windows, "session").usagePercent, 54)
}

// ── productSegmentColor stability ───────────────────────────────────
{
    const theme = {
        positiveTextColor: "#00ff00",
        activeTextColor: "#0088ff",
        neutralTextColor: "#ffaa00",
        negativeTextColor: "#ff0000"
    }
    assert.equal(QC.productSegmentColor("build", theme, theme.positiveTextColor),
        theme.positiveTextColor)
    assert.equal(QC.productSegmentColor("api", theme, theme.positiveTextColor),
        theme.activeTextColor)
    assert.equal(QC.productSegmentColor("chat", theme, theme.positiveTextColor),
        theme.neutralTextColor)
}

// ── PaceBar multi-segment wiring ────────────────────────────────────
{
    const paceBar = readFileSync(join(root, "contents/ui/PaceBar.qml"), "utf8")
    assert.match(paceBar, /usageSegmentsList/)
    assert.match(paceBar, /productSegmentColor/)
    assert.match(paceBar, /multiSegment/)
    assert.match(paceBar, /color:\s*QC\.escalateSeverityColor\(barRoot\.paceColor,\s*Kirigami\.Theme\)/)
}

console.log("All parse-grok tests passed.")
