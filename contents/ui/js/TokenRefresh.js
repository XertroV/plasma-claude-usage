.pragma library

/**
 * OAuth token-refresh gate (I007).
 *
 * Whitelist of providers whose expired OAuth tokens the widget may refresh
 * at the credential source, exactly like the owning client would. Manual
 * refresh only — the controller gates on `manual` before consulting this
 * module; background/polling refreshes never touch refresh tokens.
 *
 * grok: OIDC refresh against the discovered token_endpoint, auth.json.lock
 * flock + sibling adoption + atomic 0600 write (contents/scripts/refresh-token.py,
 * protocol lifted from ~/src/refs/grok-build auth/{oidc,manager,storage}).
 */

var SUPPORTED = {
    "grok": true
}

function supportsProvider(provider) {
    return SUPPORTED[String(provider || "")] === true
}

function shellQuote(value) {
    return "'" + String(value).replace(/'/g, "'\\''") + "'"
}

function expandPath(path, homeDir) {
    if (!path) return ""
    var p = String(path).trim()
    if (!p) return ""
    if (p === "~")
        return homeDir ? String(homeDir) : ""
    if (p.indexOf("~/") === 0)
        return homeDir ? String(homeDir).replace(/\/+$/, "") + "/" + p.substring(2) : ""
    if (p.indexOf("${HOME}") === 0)
        return homeDir ? String(homeDir).replace(/\/+$/, "") + p.substring(7) : ""
    if (p.indexOf("$HOME") === 0)
        return homeDir ? String(homeDir).replace(/\/+$/, "") + p.substring(5) : ""
    return p
}

/**
 * One-shot refresh command for the credential file backing a profile.
 * The script self-gates (valid tokens → not_needed), so it is safe to run on
 * every manual refresh of a whitelisted provider. Advisory: callers proceed
 * with the normal refresh transaction regardless of outcome.
 */
function buildCommand(pythonScript, credPath, homeDir) {
    var abs = expandPath(credPath, homeDir)
    if (!abs || !pythonScript)
        return ""
    // timeout(1) backstop: a wedged run must not pin the profile row loading
    // forever. The script's own lock/network timeouts are much tighter.
    return "timeout 150 python3 " + shellQuote(pythonScript) + " " + shellQuote(abs)
}
