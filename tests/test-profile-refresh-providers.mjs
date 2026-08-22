#!/usr/bin/env node
/**
 * P1.M2.E1.T001 / I002 Task 1 — fixture-driven provider adapter characterisation.
 * No network access; drives prepare() → finalize() with fixture/inline bodies.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { loadQmlJs } from "./helpers/load-qml-js.mjs"
import { RESPONSE_CACHE_ENDPOINT_CASES } from "./fixtures/response-cache-endpoints.mjs"

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, "..")
const NOW = Date.parse("2026-07-17T00:00:00Z")

const QC = loadQmlJs(join(root, "contents/ui/js/QuotaCommon.js"), {}, [
    "formatWindowDuration", "makeWindow", "parseResetMs"
])
const QP = loadQmlJs(join(root, "contents/ui/js/QuotaParsers.js"), { QC }, [
    "parseClaude", "parseCodex", "parseGrok", "parseMinimax", "parseZai", "parseKimi"
])
const Providers = loadQmlJs(
    join(root, "contents/ui/js/ProfileRefreshProviders.js"), { QC, QP },
    ["prepare"]
)

function fixture(name) {
    return readFileSync(join(root, "fixture-examples", name), "utf8")
}

function okExchange(request, body) {
    return {
        key: request.key,
        endpoint: request.endpoint,
        url: request.url,
        status: 200,
        responseText: body,
        fromTimeout: false
    }
}

// ── Claude ──────────────────────────────────────────────────────────
const claude = Providers.prepare(
    { id: "c", provider: "claude" },
    JSON.stringify({
        claudeAiOauth: {
            accessToken: "claude-token",
            rateLimitTier: "default_claude_pro"
        }
    }),
    NOW
)
assert.equal(claude.auth.token, "claude-token")
assert.equal(claude.auth.planName, "Pro")
assert.equal(claude.effectiveProvider, "claude")
assert.equal(claude.requests.length, 1)
assert.equal(claude.requests[0].url, "https://api.anthropic.com/api/oauth/usage")
assert.equal(claude.requests[0].endpoint, "oauth-usage")
assert.equal(claude.requests[0].method, "GET")
assert.equal(claude.requests[0].timeoutMs, 25000)
assert.equal(claude.requests[0].headers.Authorization, "Bearer claude-token")
assert.equal(claude.requests[0].headers["anthropic-beta"], "oauth-2025-04-20")
assert.equal(claude.requests[0].headers["Content-Type"], "application/json")
const claudeOut = claude.finalize([
    okExchange(claude.requests[0], fixture("2026-07-02-claude.json"))
])
assert.equal(claudeOut.kind, "success")
assert.ok(claudeOut.usageResult.windows.length >= 2)
assert.equal(claudeOut.usageResult.windows[0].id, "5h")

// plan-name fallback: parser may omit planName; auth/profile fill in
const claudeNoTier = Providers.prepare(
    { id: "c2", provider: "claude", planName: "ProfilePlan" },
    JSON.stringify({ claudeAiOauth: { accessToken: "t" } }),
    NOW
)
// default tier → auth planName Pro; result planName prefers parser then auth
const claudePlan = claudeNoTier.finalize([
    okExchange(claudeNoTier.requests[0], JSON.stringify({
        five_hour: { utilization: 1, resets_at: "2026-07-17T12:00:00Z" }
    }))
])
assert.equal(claudePlan.kind, "success")
assert.equal(claudePlan.usageResult.planName, "Pro")

// ── Codex ───────────────────────────────────────────────────────────
const codex = Providers.prepare(
    { id: "o", provider: "codex" },
    JSON.stringify({ tokens: { access_token: "codex-token", account_id: "acct" } }),
    NOW
)
assert.equal(codex.auth.token, "codex-token")
assert.equal(codex.auth.accountId, "acct")
assert.equal(codex.requests[0].url, "https://chatgpt.com/backend-api/wham/usage")
assert.equal(codex.requests[0].endpoint, "wham-usage")
assert.equal(codex.requests[0].headers.Authorization, "Bearer codex-token")
assert.equal(codex.requests[0].headers["ChatGPT-Account-Id"], "acct")
const codexOut = codex.finalize([
    okExchange(codex.requests[0], fixture("2026-07-13-codex-wham-usage.json"))
])
assert.equal(codexOut.kind, "success")
assert.ok(codexOut.usageResult.windows.length > 0)

// Codex without account id: no ChatGPT-Account-Id header
const codexNoAcct = Providers.prepare(
    { id: "o2", provider: "codex" },
    JSON.stringify({ tokens: { access_token: "tok" } }),
    NOW
)
assert.equal(codexNoAcct.requests[0].headers["ChatGPT-Account-Id"], undefined)

// ── Grok ────────────────────────────────────────────────────────────
const grok = Providers.prepare(
    { id: "g", provider: "grok" },
    JSON.stringify({
        accounts: {
            main: {
                key: "grok-token",
                expires_at: "2099-01-01T00:00:00Z",
                create_time: "2026-01-01T00:00:00Z"
            }
        }
    }),
    NOW
)
assert.equal(grok.auth.token, "grok-token")
assert.equal(grok.requests.length, 2)
assert.equal(grok.requests[0].key, "default")
assert.equal(grok.requests[1].key, "credits")
assert.equal(grok.requests[0].endpoint, "billing")
assert.equal(grok.requests[1].endpoint, "billing-credits")
assert.equal(grok.requests[0].url, "https://cli-chat-proxy.grok.com/v1/billing")
assert.equal(grok.requests[1].url, "https://cli-chat-proxy.grok.com/v1/billing?format=credits")
assert.deepEqual(
    grok.requests.map(r => r.headers.Authorization),
    ["Bearer grok-token", "Bearer grok-token"]
)
for (const r of grok.requests) {
    assert.equal(r.headers["x-grok-client-version"], "0.2.93")
    assert.equal(r.headers["x-grok-client-surface"], "grok-build")
    assert.equal(r.headers.Accept, "application/json")
    assert.equal(r.headers["Cache-Control"], "no-cache")
    assert.equal(r.headers.Pragma, "no-cache")
}

const grokBodies = {
    default: fixture("2026-07-13-grok-billing-default.json"),
    credits: fixture("2026-07-13-grok-billing-credits.json")
}
// Completion-order independence
for (const order of [[0, 1], [1, 0]]) {
    const exchanges = order.map(i => okExchange(grok.requests[i],
        grokBodies[grok.requests[i].key]))
    const outcome = grok.finalize(exchanges)
    assert.equal(outcome.kind, "success", `order ${order} should succeed`)
    assert.ok(outcome.usageResult.windows.length > 0, `order ${order} has windows`)
}
// Monthly-only partial success when credits leg fails
const monthlyOnly = grok.finalize([
    okExchange(grok.requests[0], grokBodies.default),
    { ...okExchange(grok.requests[1], ""), status: 500 }
])
assert.equal(monthlyOnly.kind, "success")
assert.ok(monthlyOnly.usageResult.windows.some(w => w.id === "weekly"))

// Grok token freshness vs create_time: prefer fresh older over expired newer
const grokPick = Providers.prepare(
    { id: "g2", provider: "grok" },
    JSON.stringify({
        accounts: {
            newer_expired: {
                key: "expired-new",
                expires_at: "2020-01-01T00:00:00Z",
                create_time: "2026-06-01T00:00:00Z"
            },
            older_fresh: {
                key: "fresh-old",
                expires_at: "2099-01-01T00:00:00Z",
                create_time: "2026-01-01T00:00:00Z"
            }
        }
    }),
    NOW
)
assert.equal(grokPick.auth.token, "fresh-old")

// Malformed default JSON at HTTP 200 → API-error outcome with status 200
const grokBadDefault = grok.finalize([
    { ...okExchange(grok.requests[0], "not-json{"), status: 200 },
    okExchange(grok.requests[1], grokBodies.credits)
])
assert.equal(grokBadDefault.kind, "transport_error")
assert.equal(grokBadDefault.status, 200)

// Malformed credits JSON with valid default → monthly-only success
const grokBadCredits = grok.finalize([
    okExchange(grok.requests[0], grokBodies.default),
    { ...okExchange(grok.requests[1], "{not json"), status: 200 }
])
assert.equal(grokBadCredits.kind, "success")
assert.ok(grokBadCredits.usageResult.windows.some(w => w.id === "weekly"))

// Auth fail both legs → auth_error
const grokAuth = grok.finalize([
    { key: "default", endpoint: "billing", url: grok.requests[0].url, status: 401, responseText: "", fromTimeout: false },
    { key: "credits", endpoint: "billing-credits", url: grok.requests[1].url, status: 401, responseText: "", fromTimeout: false }
])
assert.equal(grokAuth.kind, "auth_error")
assert.equal(grokAuth.status, 401)

// Credits auth fail but monthly body present → partial success
const grokPartialAuth = grok.finalize([
    okExchange(grok.requests[0], grokBodies.default),
    { key: "credits", endpoint: "billing-credits", url: grok.requests[1].url, status: 403, responseText: "", fromTimeout: false }
])
assert.equal(grokPartialAuth.kind, "success")

// Default 429 → rate_limited
const grok429 = grok.finalize([
    { key: "default", endpoint: "billing", url: grok.requests[0].url, status: 429, responseText: "", fromTimeout: false },
    { key: "credits", endpoint: "billing-credits", url: grok.requests[1].url, status: 500, responseText: "", fromTimeout: false }
])
assert.equal(grok429.kind, "rate_limited")

// Default timeout → transport_error fromTimeout
const grokTimeout = grok.finalize([
    { key: "default", endpoint: "billing", url: grok.requests[0].url, status: 0, responseText: "", fromTimeout: true },
    { key: "credits", endpoint: "billing-credits", url: grok.requests[1].url, status: 0, responseText: "", fromTimeout: true }
])
assert.equal(grokTimeout.kind, "transport_error")
assert.equal(grokTimeout.fromTimeout, true)

// ── MiniMax ─────────────────────────────────────────────────────────
const minimax = Providers.prepare(
    { id: "m", provider: "minimax", resourceUrl: "https://api.minimax.io" },
    JSON.stringify({ oauth: { access_token: "mini-token" } }),
    NOW
)
assert.equal(minimax.auth.token, "mini-token")
assert.equal(
    minimax.requests[0].url,
    "https://api.minimax.io/v1/api/openplatform/coding_plan/remains"
)
assert.equal(minimax.requests[0].endpoint, "coding-plan-remains")
assert.equal(minimax.requests[0].headers.Authorization, "Bearer mini-token")
assert.equal(minimax.finalize([
    okExchange(minimax.requests[0], fixture("2026-07-14-minimax-coding-plan-remains.json"))
]).kind, "success")

// MiniMax custom resource_url from oauth
const minimaxCustom = Providers.prepare(
    { id: "m2", provider: "minimax" },
    JSON.stringify({ oauth: { access_token: "t", resource_url: "https://api.minimaxi.com" } }),
    NOW
)
assert.equal(
    minimaxCustom.requests[0].url,
    "https://api.minimaxi.com/v1/api/openplatform/coding_plan/remains"
)

// MiniMax flat-file token
const minimaxFlat = Providers.prepare(
    { id: "m3", provider: "minimax", isFlatFile: true },
    "flat-token-line\n",
    NOW
)
assert.equal(minimaxFlat.auth.token, "flat-token-line")

// ── Z.ai ────────────────────────────────────────────────────────────
const zai = Providers.prepare(
    { id: "z", provider: "zai" },
    JSON.stringify({ "zai-coding-plan": { key: "zai-key" } }),
    NOW
)
assert.equal(zai.auth.token, "zai-key")
assert.equal(zai.requests[0].url, "https://api.z.ai/api/monitor/usage/quota/limit")
assert.equal(zai.requests[0].endpoint, "quota-limit")
// Z.ai uses raw Authorization (no Bearer prefix)
assert.equal(zai.requests[0].headers.Authorization, "zai-key")
const zaiBody = JSON.stringify({
    code: 200,
    msg: "Operation successful",
    data: {
        level: "max",
        limits: [
            { type: "TIME_LIMIT", unit: 5, number: 1, usage: 4000,
              currentValue: 89, remaining: 3911, percentage: 2,
              nextResetTime: 1785504055979 },
            { type: "TOKENS_LIMIT", unit: 3, number: 5, percentage: 0 }
        ]
    }
})
const zaiOut = zai.finalize([okExchange(zai.requests[0], zaiBody)])
assert.equal(zaiOut.kind, "success")
assert.equal(zaiOut.usageResult.planName, "Z.ai max")
assert.equal(zaiOut.usageResult.windows.length, 2)
const zaiMonthly = zaiOut.usageResult.windows[0]
assert.equal(zaiMonthly.id, "monthly_mcp")
assert.equal(zaiMonthly.label, "mo")
assert.ok(Math.abs(zaiMonthly.usagePercent - 2.225) < 0.001) // 89/4000, not percentage field
assert.equal(zaiMonthly.resetAtMs, 1785504055979)
const zaiSession = zaiOut.usageResult.windows[1]
assert.equal(zaiSession.id, "session")
assert.equal(zaiSession.label, "5h")
assert.equal(zaiSession.usagePercent, 0)

// Weekly token window (unit 6) maps to weekly/7d, not a second 5h session
const zaiWeeklyBody = JSON.stringify({
    data: { level: "pro", limits: [
        { type: "TOKENS_LIMIT", unit: 6, number: 7, usage: 5000000,
          currentValue: 2650000, remaining: 2350000, percentage: 53,
          nextResetTime: 1713388800000 }
    ] }
})
const zaiWeeklyOut = zai.finalize([okExchange(zai.requests[0], zaiWeeklyBody)])
assert.equal(zaiWeeklyOut.usageResult.windows.length, 1)
assert.equal(zaiWeeklyOut.usageResult.windows[0].id, "weekly")
assert.equal(zaiWeeklyOut.usageResult.windows[0].label, "7d")
assert.equal(zaiWeeklyOut.usageResult.windows[0].usagePercent, 53)
assert.equal(zaiWeeklyOut.usageResult.windows[0].periodMs, 7 * 86400000)

// Docs shape (2026-04): label-style type + rawType discriminator
const zaiDocsBody = JSON.stringify({
    data: { level: "pro", limits: [
        { type: "5h Token", rawType: "TOKENS_LIMIT", unit: 3, percentage: 7,
          nextResetTime: 1712956800000 },
        { type: "Weekly Token", rawType: "TOKENS_LIMIT", unit: 6, percentage: 53,
          nextResetTime: 1713388800000 },
        { type: "MCP usage(1 Month)", rawType: "TIME_LIMIT", unit: 5,
          percentage: 4 }
    ] }
})
const zaiDocsOut = zai.finalize([okExchange(zai.requests[0], zaiDocsBody)])
assert.deepEqual(zaiDocsOut.usageResult.windows.map(w => w.id),
    ["session", "weekly", "monthly_mcp"])
// monthly MCP without nextResetTime → next 1st-of-month UTC
assert.ok(zaiDocsOut.usageResult.windows[2].resetAtMs > NOW)

// Business-error envelope at HTTP 200 → parse_error, not an empty card
const zaiErrOut = zai.finalize([okExchange(zai.requests[0],
    JSON.stringify({ code: 401, msg: "Invalid API key" }))])
assert.equal(zaiErrOut.kind, "parse_error")
assert.match(zaiErrOut.detail, /401.*Invalid API key/)

// Hardening: null/non-object payloads and non-array limits → empty result
assert.deepEqual(QP.parseZai(null).windows, [])
assert.deepEqual(QP.parseZai({ data: { limits: "nope" } }).windows, [])
assert.deepEqual(QP.parseZai({}).windows, [])

// Hardening: computed ratio clamped when usage/currentValue disagree
const clamped = QP.parseZai({ data: { limits: [
    { type: "TIME_LIMIT", unit: 5, usage: 4000, currentValue: 5000 }
] } })
assert.equal(clamped.windows[0].usagePercent, 100)
const clampedNeg = QP.parseZai({ data: { limits: [
    { type: "TIME_LIMIT", unit: 5, usage: 4000, currentValue: -5 }
] } })
assert.equal(clampedNeg.windows[0].usagePercent, 0)

// ── Kimi ────────────────────────────────────────────────────────────
const kimi = Providers.prepare(
    { id: "k", provider: "kimi" },
    JSON.stringify({ key: "kimi-token" }),
    NOW
)
assert.equal(kimi.auth.token, "kimi-token")
assert.equal(kimi.requests[0].url, "https://api.kimi.com/coding/v1/usages")
assert.equal(kimi.requests[0].endpoint, "coding-usages")
assert.equal(kimi.requests[0].headers.Authorization, "Bearer kimi-token")
const kimiBody = JSON.stringify({
    usage: { used: 50, limit: 100, reset_at: "2026-07-24T00:00:00Z" },
    limits: [{
        window: { duration: 5, timeUnit: "HOUR" },
        detail: { used: 1, limit: 10 },
        reset_at: "2026-07-17T05:00:00Z"
    }]
})
const kimiOut = kimi.finalize([okExchange(kimi.requests[0], kimiBody)])
assert.equal(kimiOut.kind, "success")
assert.ok(kimiOut.usageResult.windows.length >= 1)
assert.equal(kimiOut.usageResult.windows[0].id, "session")
assert.equal(kimiOut.usageResult.windows[0].resetAtMs,
    Date.parse("2026-07-17T05:00:00Z"), "entry-level reset_at still honoured")

// Live payload shape: enum-prefixed time unit, reset time + counters nested
// under `detail`, string-typed. `detail.used` is absent here because the
// protobuf JSON mapping omits zero-valued fields — derive it from remaining.
const kimiLive = QP.parseKimi({
    usage: { limit: "100", used: "21", remaining: "79",
             resetTime: "2026-07-20T09:59:07.479363Z" },
    limits: [{
        window: { duration: 300, timeUnit: "TIME_UNIT_MINUTE" },
        detail: { limit: "100", remaining: "60",
                  resetTime: "2026-07-15T07:59:07.479363Z" }
    }]
})
const kimiSession = kimiLive.windows.find(w => w.id === "session")
assert.ok(kimiSession, "kimi live payload yields a session window")
assert.equal(kimiSession.resetAtMs, Date.parse("2026-07-15T07:59:07.479Z"),
    "5h reset comes from limits[].detail.resetTime")
assert.equal(kimiSession.periodMs, 300 * 60000, "5h period from window duration")
assert.equal(kimiSession.label, "5h")
assert.equal(kimiSession.usagePercent, 40, "used derived from limit - remaining")
const kimiWeekly = kimiLive.windows.find(w => w.id === "weekly")
assert.ok(kimiWeekly, "kimi live payload yields a weekly window")
assert.equal(kimiWeekly.resetAtMs, Date.parse("2026-07-20T09:59:07.479Z"))
assert.equal(Math.round(kimiWeekly.usagePercent), 21)

// A window outside the 2h-8h band must not be mislabelled as the 5h session.
const kimiDay = QP.parseKimi({
    limits: [{
        window: { duration: 1, timeUnit: "TIME_UNIT_DAY" },
        detail: { limit: "10", remaining: "10", resetTime: "2026-07-16T00:00:00Z" }
    }]
})
assert.equal(kimiDay.windows[0].periodMs, 1440 * 60000)
assert.equal(kimiDay.windows[0].label, "1d")

// ── OpenCode account selection ──────────────────────────────────────
const ocAccounts = {
    accounts: [
        { access: "acct-0-token" },
        { access: "acct-1-token" },
        { access: "acct-2-token" }
    ]
}
const oc0 = Providers.prepare(
    { id: "oc0", provider: "opencode", profileKey: "anthropic-accounts", opencodeAccountIndex: 0 },
    JSON.stringify(ocAccounts),
    NOW
)
assert.equal(oc0.auth.token, "acct-0-token")
assert.equal(oc0.auth.opencodeSlot, "anthropic")
assert.equal(oc0.effectiveProvider, "anthropic")
assert.equal(oc0.requests[0].url, "https://api.anthropic.com/api/oauth/usage")
assert.equal(oc0.requests[0].headers["anthropic-beta"], "oauth-2025-04-20")

const oc1 = Providers.prepare(
    { id: "oc1", provider: "opencode", profileKey: "anthropic-accounts", opencodeAccountIndex: 1 },
    JSON.stringify(ocAccounts),
    NOW
)
assert.equal(oc1.auth.token, "acct-1-token")

// Clamp high index
const ocHigh = Providers.prepare(
    { id: "ocH", provider: "opencode", profileKey: "anthropic-accounts", opencodeAccountIndex: 99 },
    JSON.stringify(ocAccounts),
    NOW
)
assert.equal(ocHigh.auth.token, "acct-2-token")

// OpenCode multi-slot priority: openai present → codex-compatible
const ocOpenAI = Providers.prepare(
    { id: "ocO", provider: "opencode" },
    JSON.stringify({
        openai: { access: "oa-token", accountId: "oa-acct" }
    }),
    NOW
)
assert.equal(ocOpenAI.auth.token, "oa-token")
assert.equal(ocOpenAI.auth.opencodeSlot, "openai")
assert.equal(ocOpenAI.auth.accountId, "oa-acct")
assert.equal(ocOpenAI.effectiveProvider, "openai")
assert.equal(ocOpenAI.requests[0].url, "https://chatgpt.com/backend-api/wham/usage")
assert.equal(ocOpenAI.requests[0].headers["ChatGPT-Account-Id"], "oa-acct")

// Priority prefers anthropic over openai
const ocPrio = Providers.prepare(
    { id: "ocP", provider: "opencode" },
    JSON.stringify({
        anthropic: { access: "anth-tok" },
        openai: { access: "oa-tok" }
    }),
    NOW
)
assert.equal(ocPrio.auth.token, "anth-tok")
assert.equal(ocPrio.effectiveProvider, "anthropic")

// ── Missing token / malformed credentials ───────────────────────────
const missing = Providers.prepare(
    { id: "miss", provider: "claude" },
    JSON.stringify({ claudeAiOauth: {} }),
    NOW
)
assert.equal(missing.auth.token, "")
assert.equal(missing.requests.length, 0)
assert.equal(missing.finalize([]).kind, "auth_error")

const malformed = Providers.prepare(
    { id: "bad", provider: "claude" },
    "this is not json",
    NOW
)
assert.equal(malformed.requests.length, 0)
assert.equal(malformed.finalize([]).kind, "auth_error")

// ── Non-200 / malformed JSON (standard providers) ───────────────────
assert.equal(
    claude.finalize([{
        key: claude.requests[0].key, endpoint: claude.requests[0].endpoint,
        url: claude.requests[0].url, status: 401, responseText: "", fromTimeout: false
    }]).kind,
    "auth_error"
)
assert.equal(
    claude.finalize([{
        key: claude.requests[0].key, endpoint: claude.requests[0].endpoint,
        url: claude.requests[0].url, status: 403, responseText: "", fromTimeout: false
    }]).status,
    403
)
assert.equal(
    claude.finalize([{
        key: claude.requests[0].key, endpoint: claude.requests[0].endpoint,
        url: claude.requests[0].url, status: 429, responseText: "", fromTimeout: false
    }]).kind,
    "rate_limited"
)
assert.equal(
    claude.finalize([{
        key: claude.requests[0].key, endpoint: claude.requests[0].endpoint,
        url: claude.requests[0].url, status: 500, responseText: "err", fromTimeout: false
    }]).kind,
    "transport_error"
)
const netErr = claude.finalize([{
    key: claude.requests[0].key, endpoint: claude.requests[0].endpoint,
    url: claude.requests[0].url, status: 0, responseText: "", fromTimeout: false
}])
assert.equal(netErr.kind, "transport_error")
assert.equal(netErr.fromTimeout, false)
const toErr = claude.finalize([{
    key: claude.requests[0].key, endpoint: claude.requests[0].endpoint,
    url: claude.requests[0].url, status: 0, responseText: "", fromTimeout: true
}])
assert.equal(toErr.fromTimeout, true)

const badJson = claude.finalize([
    okExchange(claude.requests[0], "not-json")
])
assert.equal(badJson.kind, "parse_error")

// Non-JSON credential text is a flat token regardless of profile.isFlatFile.
// Custom profiles configured by hand usually lack the flag (e.g. a raw z.ai
// key at ~/.zai-coding-plan added as a custom profile) — the content itself
// proves it cannot be a JSON credentials file.
const kimiStr = Providers.prepare(
    { id: "ks", provider: "kimi", planName: "FromProfile" },
    "  raw-kimi-token  ",
    NOW
)
assert.equal(kimiStr.auth.token, "raw-kimi-token", "kimi raw token without flat flag")

const zaiFlatNoFlag = Providers.prepare(
    { id: "zai-custom-3", provider: "zai" },
    "zai-raw-token-value\n",
    NOW
)
assert.equal(zaiFlatNoFlag.auth.token, "zai-raw-token-value", "zai raw token without flat flag")
assert.equal(zaiFlatNoFlag.requests.length, 1)
assert.match(zaiFlatNoFlag.requests[0].url, /api\.z\.ai/)

// Codex OpenCode slot mapping already covered.
// Verify token snapshot lives only in auth (no mutation of input profile)
const snapProfile = { id: "snap", provider: "claude", planName: "Keep" }
const snapCreds = JSON.stringify({ claudeAiOauth: { accessToken: "snap-tok", rateLimitTier: "default_claude_max_5x" } })
const snap = Providers.prepare(snapProfile, snapCreds, NOW)
assert.equal(snap.auth.token, "snap-tok")
assert.equal(snap.auth.planName, "Max 5x")
assert.equal(snapProfile.planName, "Keep")
assert.equal(snapProfile.accessToken, undefined)

// ── Shared response-cache endpoint fixture (request seam) ───────────
// Locks { key, endpoint } at prepare() for every direct alias, OpenCode
// alias/fallback, and both Grok legs. Same fixture as cache path/envelope.
assert.ok(!RESPONSE_CACHE_ENDPOINT_CASES.some(c => /gemini/i.test(c.name)
    || /gemini/i.test(c.provider) || /gemini/i.test(c.endpoint)),
    "no Gemini fixture/request endpoint exists")

function credsForEndpointCase(c) {
    // Direct anthropic/openai aliases are endpoint-selector aliases, reached as
    // OpenCode effective providers (or equivalent credential shapes).
    if (c.provider === "claude") {
        return JSON.stringify({ claudeAiOauth: { accessToken: "tok-" + c.name } })
    }
    if (c.provider === "anthropic") {
        return JSON.stringify({ anthropic: { access: "tok-" + c.name } })
    }
    if (c.provider === "codex") {
        return JSON.stringify({ tokens: { access_token: "tok-" + c.name, account_id: "acct" } })
    }
    if (c.provider === "openai") {
        return JSON.stringify({ openai: { access: "tok-" + c.name, accountId: "oa" } })
    }
    if (c.provider === "zai") {
        return JSON.stringify({ "zai-coding-plan": { key: "tok-" + c.name } })
    }
    if (c.provider === "kimi") {
        return JSON.stringify({ key: "tok-" + c.name })
    }
    if (c.provider === "minimax") {
        return JSON.stringify({ oauth: { access_token: "tok-" + c.name } })
    }
    if (c.provider === "grok") {
        return JSON.stringify({
            accounts: {
                main: {
                    key: "tok-" + c.name,
                    expires_at: "2099-01-01T00:00:00Z",
                    create_time: "2026-01-01T00:00:00Z"
                }
            }
        })
    }
    if (c.provider === "opencode") {
        // credentialAlias documents OpenCode source keys; pick one matching slot.
        if (!c.opencodeSlot || c.opencodeSlot === "anthropic") {
            // missing/default and explicit anthropic both resolve to anthropic
            return JSON.stringify({ anthropic: { access: "tok-" + c.name } })
        }
        if (c.opencodeSlot === "openai") {
            return JSON.stringify({ openai: { access: "tok-" + c.name, accountId: "oa" } })
        }
        if (c.opencodeSlot === "minimax") {
            return JSON.stringify({ "minimax-coding-plan": { access: "tok-" + c.name } })
        }
        if (c.opencodeSlot === "zai") {
            return JSON.stringify({ "zai-coding-plan": { key: "tok-" + c.name } })
        }
        if (c.opencodeSlot === "kimi") {
            return JSON.stringify({ "kimi-for-coding": { key: "tok-" + c.name } })
        }
    }
    throw new Error("no credentials mapping for " + c.name)
}

function profileForEndpointCase(c) {
    // anthropic/openai top-level rows are selector aliases: exercise via opencode
    // so prepare() yields the same effective provider + endpoint as the cache seam.
    if (c.provider === "anthropic" || c.provider === "openai") {
        return { id: "ep-" + c.name, provider: "opencode" }
    }
    const p = { id: "ep-" + c.name, provider: c.provider }
    if (c.provider === "opencode" && c.opencodeSlot)
        p.opencodeSlot = c.opencodeSlot
    return p
}

// Grok appears twice in the fixture (default + credits); prepare once and
// match each request leg by requestKey.
const preparedByName = new Map()
for (const c of RESPONSE_CACHE_ENDPOINT_CASES) {
    const profile = profileForEndpointCase(c)
    const key = profile.provider + "|" + (c.opencodeSlot || c.provider) + "|" + c.effectiveProvider
    if (!preparedByName.has(key)) {
        const prep = Providers.prepare(
            profile,
            credsForEndpointCase(c),
            NOW
        )
        preparedByName.set(key, prep)
    }
    const prep = preparedByName.get(key)
    assert.ok(prep.requests.length > 0, c.name + " must produce requests")
    assert.equal(prep.effectiveProvider, c.effectiveProvider, c.name + " effectiveProvider")
    const match = prep.requests.find(r => r.key === c.requestKey)
    assert.ok(match, c.name + " missing request key " + c.requestKey
        + " got " + prep.requests.map(r => r.key).join(","))
    assert.equal(match.endpoint, c.endpoint, c.name + " endpoint")
    assert.equal(match.key, c.requestKey, c.name + " key")
}

// anthropic-accounts multi-account OpenCode path also yields oauth-usage
const ocAccountsEp = Providers.prepare(
    {
        id: "oc-accounts-ep",
        provider: "opencode",
        profileKey: "anthropic-accounts",
        opencodeAccountIndex: 0
    },
    JSON.stringify({ accounts: [{ access: "acct-tok" }] }),
    NOW
)
assert.equal(ocAccountsEp.effectiveProvider, "anthropic")
assert.equal(ocAccountsEp.requests[0].key, "default")
assert.equal(ocAccountsEp.requests[0].endpoint, "oauth-usage")

// Source has no Gemini request construction
const providersSrc = readFileSync(
    join(root, "contents/ui/js/ProfileRefreshProviders.js"), "utf8")
assert.doesNotMatch(providersSrc, /gemini/i)

console.log("All profile refresh provider tests passed.")
