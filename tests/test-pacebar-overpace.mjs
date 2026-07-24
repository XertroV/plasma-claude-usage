#!/usr/bin/env node
import assert from "node:assert/strict"
import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"
import { loadQmlJs } from "./helpers/load-qml-js.mjs"

const here = dirname(fileURLToPath(import.meta.url))
const root = join(here, "..")
const QC = loadQmlJs(join(root, "contents/ui/js/QuotaCommon.js"), {},
    ["capacityPaceColor", "efficiencyPaceColor", "usageColor", "escalateSeverityColor"])

const theme = {
    positiveTextColor: "#00ff00",
    neutralTextColor: "#ffaa00",
    negativeTextColor: "#ff0000",
    activeTextColor: "#0088ff"
}

// Escalation contract: always one notch more severe than the base pace color.
assert.equal(QC.escalateSeverityColor(theme.positiveTextColor, theme), theme.neutralTextColor)
assert.equal(QC.escalateSeverityColor(theme.activeTextColor, theme), theme.neutralTextColor)
assert.equal(QC.escalateSeverityColor(theme.neutralTextColor, theme), theme.negativeTextColor)
assert.equal(QC.escalateSeverityColor(theme.negativeTextColor, theme), theme.negativeTextColor)

// End to end with real pace colors: an amber (over-pace, <2x) base escalates to red.
const amberBase = QC.capacityPaceColor(1.5, theme)
assert.equal(amberBase, theme.neutralTextColor)
assert.equal(QC.escalateSeverityColor(amberBase, theme), theme.negativeTextColor)
// A red base (>=2x) stays red.
assert.equal(QC.escalateSeverityColor(QC.capacityPaceColor(2.5, theme), theme), theme.negativeTextColor)
// A green efficiency-mode base (mildly over pace early in the window) escalates to amber.
const greenBase = QC.efficiencyPaceColor(1.1, 50, theme)
assert.equal(greenBase, theme.positiveTextColor)
assert.equal(QC.escalateSeverityColor(greenBase, theme), theme.neutralTextColor)

// PaceBar source: the over-pace segment is colored by escalating the live base
// pace color — never by bare theme literals or a fixed pace threshold.
const paceBar = readFileSync(join(root, "contents/ui/PaceBar.qml"), "utf8")
assert.match(paceBar, /color:\s*QC\.escalateSeverityColor\(barRoot\.paceColor,\s*Kirigami\.Theme\)/)
assert.doesNotMatch(paceBar, /pace\s*>=\s*2\.0/)

console.log("All pacebar over-pace tests passed.")
