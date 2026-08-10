#!/usr/bin/env node
/**
 * QC.formatCountdown: countdown text for "time to reset" on every surface
 * (card rows, tooltips, detail window). Guards the 24–48h band, which used
 * to drop the day component (36h rendered as "12h 0m").
 */
import assert from "node:assert/strict"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { loadQmlJs } from "./helpers/load-qml-js.mjs"

const here = dirname(fileURLToPath(import.meta.url))
const qc = loadQmlJs(
    join(here, "..", "contents", "ui", "js", "QuotaCommon.js"),
    {},
    ["formatCountdown"]
)

const MS_MIN = 60000
const MS_HOUR = 3600000

const NOW = 1754800000000

function at(offsetMs) {
    return qc.formatCountdown(NOW + offsetMs, NOW)
}

// No reset time known → empty (row shows nothing)
assert.equal(qc.formatCountdown(0, NOW), "")
assert.equal(qc.formatCountdown(null, NOW), "")

// Past / immediate reset → "now"
assert.equal(at(0), "now")
assert.equal(at(-5 * MS_MIN), "now")

// Sub-hour: minutes + seconds
assert.equal(at(30 * MS_MIN), "30m 0s")
assert.equal(at(59 * MS_MIN + 59000), "59m 59s")

// 1h–24h: hours + minutes
assert.equal(at(MS_HOUR), "1h 0m")
assert.equal(at(5 * MS_HOUR), "5h 0m")
assert.equal(at(23 * MS_HOUR + 30 * MS_MIN), "23h 30m")
assert.equal(at(24 * MS_HOUR - 1000), "23h 59m")

// 24h–48h: must keep the day (regression: this band lost 24h and showed
// "0h 0m" at exactly 24h, "12h 0m" at 36h)
assert.equal(at(24 * MS_HOUR), "1d 0h")
assert.equal(at(30 * MS_HOUR), "1d 6h")
assert.equal(at(36 * MS_HOUR), "1d 12h")
assert.equal(at(47 * MS_HOUR + 54 * MS_MIN), "1d 23h")

// ≥48h: days + hours
assert.equal(at(48 * MS_HOUR), "2d 0h")
assert.equal(at(72 * MS_HOUR), "3d 0h")
assert.equal(at(6 * 24 * MS_HOUR + 13 * MS_HOUR), "6d 13h")

console.log("test-format-countdown: OK")
