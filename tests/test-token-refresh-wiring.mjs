#!/usr/bin/env node
/**
 * Seam wiring checks for I007: OAuth token refresh (grok first).
 *
 * Static wiring (controller/DataSource/gating) plus behavioral checks of the
 * pure gate module (whitelist, command building, path expansion).
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { loadQmlJs } from "./helpers/load-qml-js.mjs"

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, "..")

function read(rel) {
    return readFileSync(join(root, rel), "utf8")
}

const controller = read("contents/ui/ProfileController.qml")
const script = read("contents/scripts/refresh-token.py")

const TR = loadQmlJs(join(root, "contents/ui/js/TokenRefresh.js"), {}, [
    "supportsProvider", "buildCommand", "expandPath"
])

// ── pure gate module ──────────────────────────────────────────────────
assert.equal(TR.supportsProvider("grok"), true)
assert.equal(TR.supportsProvider("claude"), false)
assert.equal(TR.supportsProvider("codex"), false)
assert.equal(TR.supportsProvider("zai"), false)
assert.equal(TR.supportsProvider(""), false)
assert.equal(TR.supportsProvider(undefined), false)

const cmd = TR.buildCommand("/pkg/contents/scripts/refresh-token.py",
    "$HOME/.grok-2/auth.json", "/home/u")
assert.ok(cmd.startsWith("timeout 150 python3 "), cmd)
assert.ok(cmd.includes("'/pkg/contents/scripts/refresh-token.py'"), cmd)
assert.ok(cmd.endsWith(" '/home/u/.grok-2/auth.json'"), cmd)
assert.equal(TR.buildCommand("/s", "~/x/auth.json", ""), "")
assert.equal(TR.buildCommand("", "~/.grok/auth.json", "/h"), "")
assert.equal(TR.buildCommand("/s", "", "/h"), "")
// absolute paths pass through untouched
assert.ok(TR.buildCommand("/s", "/abs/auth.json", "/h").endsWith("'/abs/auth.json'"))
// shell-quote safety: single quotes in path are escaped
assert.ok(TR.buildCommand("/s", "/a b/o'n.json", "/h").includes("o'\\''n.json"))

// ── controller wiring ─────────────────────────────────────────────────
assert.match(controller, /import "js\/TokenRefresh\.js" as TokenRefresh/)
assert.match(controller, /refreshTokenScript[\s\S]*refresh-token\.py/)
// gated on manual + whitelist + credPath
assert.match(controller,
    /if \(manual && TokenRefresh\.supportsProvider\(snapshot\.provider\)\s*&& snapshot\.credPath\)/)
// advisory: normal transaction runs either way
assert.match(controller, /return runRefreshTransaction\(snapshot, generation, manual\)/)
assert.match(controller, /runRefreshTransaction\(pending\.snapshot,\s*pending\.generation, true\)/)
// dedicated one-shot DataSource, never the credential reader
assert.match(controller, /id: tokenRefresher/)
assert.match(controller, /tokenRefresher\.connectSource\(tagged\)/)
assert.match(controller, /tokenRefresher\._pendingBySource/)
// row marked busy while the script runs (no parallel transaction)
assert.match(controller, /startTokenRefresh[\s\S]*?type: "started"[\s\S]*?loading: true/)
// tagged source names (B001-style attribution)
assert.match(controller, /cu-tokenrefresh=/)
// never leaves the row stuck loading: launch guarded, follow-up handled
assert.match(controller, /try \{[\s\S]*?tokenRefresher\.connectSource\(tagged\)[\s\S]*?\} catch \(e\)/)
assert.match(controller, /function clearRowLoading\(/)
assert.match(controller, /var accepted = runRefreshTransaction\(/)
assert.match(controller, /if \(!accepted\)[\s\S]*?clearRowLoading\(pending\.profileId[\s\S]*?queueProfileRefresh\(pending\.profileId, true\)/)

// ── script protocol anchors (drift guards vs grok-build client) ───────
assert.match(script, /auth\.json\.lock/)
assert.match(script, /LOCK_EX \| fcntl\.LOCK_NB|LOCK_EX \| LOCK_NB/)
assert.match(script, /well-known\/openid-configuration/)
assert.match(script, /grant_type.*refresh_token|\"refresh_token\"/)
assert.match(script, /principal_type/)
assert.match(script, /principal_id/)
assert.match(script, /invalid_grant/)
assert.match(script, /invalid_client/)
assert.match(script, /os\.replace\(tmp_path, auth_path\)/)
assert.match(script, /0o600/)
assert.match(script, /fsync/)
assert.match(script, /--dry-run/)
assert.match(script, /EARLY_INVALIDATION_SECS = 300/)
// post-exchange lock revalidation + sibling adopt before overwrite
assert.match(script, /lock lost during refresh; re-acquiring/)
assert.match(script, /via.*post-exchange re-check/)
// discovery retries like the client (1 + 2 attempts)
assert.match(script, /def discover_token_endpoint[\s\S]*?attempts = 1 \+ 2/)
// never print token material: only suffixes
assert.doesNotMatch(script, /print\(.*access_token/)
assert.match(script, /token_suffix/)

console.log("All token-refresh wiring tests passed.")
