#!/usr/bin/env node
/**
 * Seam wiring: the DetailWindow must stay live while open.
 *
 * main.qml declares bindings (nowMs/dataEpoch/profiles/color modes/i18n) on
 * the DetailWindow instantiation. openDetailFor() must NOT re-assign those
 * properties imperatively — a QML imperative assignment permanently destroys
 * the declarative binding, freezing the detail window's countdown clock at
 * the moment it was first opened.
 */
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

const here = dirname(fileURLToPath(import.meta.url))
const main = readFileSync(join(here, "..", "contents", "ui", "main.qml"), "utf8")

// Declarative bindings on the DetailWindow instantiation must exist…
assert.match(main, /DetailWindow\s*\{[^}]*nowMs:\s*root\.nowMs/s)
assert.match(main, /DetailWindow\s*\{[^}]*dataEpoch:\s*root\.dataEpoch/s)
assert.match(main, /DetailWindow\s*\{[^}]*profiles:\s*root\.profileList/s)

// …and no imperative assignment may clobber them (binding-break regression).
const bound = ["nowMs", "dataEpoch", "profiles",
               "sessionColorMode", "weeklyColorMode", "i18n"]
for (const prop of bound) {
    const clobber = new RegExp("detailWindow\\." + prop + "\\s*=")
    assert.doesNotMatch(main, clobber,
        "openDetailFor must not imperatively assign detailWindow." + prop
        + " — it destroys the declarative binding and freezes the countdown")
}

// The intentional re-bind path for profile rows must remain (B032).
assert.match(main, /detailWindow\.profile\s*=/)

console.log("test-detail-window-live-bindings: OK")
