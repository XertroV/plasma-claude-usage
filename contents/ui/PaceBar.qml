import QtQuick
import org.kde.plasma.components as PlasmaComponents
import org.kde.kirigami as Kirigami
import "js/QuotaCommon.js" as QC

// Multi-part usage bar with pace context:
//   [ under-pace fill | over-pace fill | empty ]
//                    ^ time marker (elapsed fraction of the window)
// Under pace  → usage stays left of the marker
// Over pace   → amber/red segment past the marker
// Soft green wash between usage and marker when under pace (headroom)
//
// When windowData.usageSegments has 2+ product parts (e.g. Grok Api + Build),
// the usage fill is stacked by product with distinct colors instead of solid.
Item {
    id: barRoot

    property real usagePercent: 0
    property real timePercent: 0
    property string colorMode: "capacity"
    property bool compact: false
    /** Optional full window object for QC.windowPaceColor / usageSegments */
    property var windowData: null

    readonly property real usage: Math.max(0, Math.min(100, Number(usagePercent) || 0))
    readonly property real timeP: Math.max(0, Math.min(100, Number(timePercent) || 0))
    readonly property bool hasPace: timeP > 0.5
    readonly property real pace: hasPace ? (usage / Math.max(timeP, 1)) : 0

    readonly property var segments: QC.usageSegmentsList(windowData)
    readonly property bool multiSegment: segments.length >= 2

    // Live timeP/usage props (fed from QuotaRow.nowMs), not stored window.timePercent,
    // so color tracks the clock without a profile model rebuild (B027).
    readonly property color paceColor: {
        if (barRoot.timeP > 0.5) {
            var pace = barRoot.usage / Math.max(1, barRoot.timeP)
            return colorMode === "efficiency"
                ? QC.efficiencyPaceColor(pace, barRoot.timeP, Kirigami.Theme)
                : QC.capacityPaceColor(pace, Kirigami.Theme)
        }
        if (windowData || barRoot.usage > 0)
            return QC.usageColor(barRoot.usage, Kirigami.Theme)
        return Kirigami.Theme.positiveTextColor
    }

    // Track
    Rectangle {
        id: track
        anchors.fill: parent
        radius: compact ? 2 : 3
        color: Kirigami.Theme.backgroundColor
        border.color: Kirigami.Theme.disabledTextColor
        border.width: 1
        clip: true

        // Multi-product stacked fill (Api + Build, …). Each segment width is its
        // share of the 100% bar; total used = sum, capped by usagePercent.
        Row {
            id: segmentRow
            visible: barRoot.multiSegment && barRoot.usage > 0
            width: parent.width * (barRoot.usage / 100)
            height: parent.height
            clip: true

            Repeater {
                model: barRoot.multiSegment ? barRoot.segments : []
                delegate: Rectangle {
                    readonly property real segPct: Math.max(0, Number(modelData.percent) || 0)
                    // Width relative to full track (not the Row); scale so the
                    // visible stack sums to usage when products sum to usage.
                    width: {
                        var sum = 0
                        var segs = barRoot.segments
                        for (var i = 0; i < segs.length; i++)
                            sum += Math.max(0, Number(segs[i].percent) || 0)
                        if (sum <= 0) return 0
                        // Segment's share of the filled portion of the track
                        var share = segPct / sum
                        return segmentRow.width * share
                    }
                    height: parent.height
                    // First pixel radius only on leftmost visible segment
                    radius: index === 0 ? track.radius : 0
                    color: QC.productSegmentColor(
                        modelData.id || modelData.label,
                        Kirigami.Theme,
                        barRoot.paceColor)
                }
            }
        }

        // No time axis: solid usage fill (single product / no breakdown)
        Rectangle {
            visible: !barRoot.multiSegment && !barRoot.hasPace
            width: parent.width * (barRoot.usage / 100)
            height: parent.height
            radius: track.radius
            color: barRoot.paceColor
        }

        // 0 → min(usage, time): on-budget / under-pace portion
        Rectangle {
            visible: !barRoot.multiSegment && barRoot.hasPace
            width: parent.width * (Math.min(barRoot.usage, barRoot.timeP) / 100)
            height: parent.height
            radius: track.radius
            color: barRoot.paceColor
        }

        // time → usage: over-pace burn (ahead of schedule).
        // Always one notch more severe than the base pace color, so the
        // over-burn past the time marker reads as a distinct escalation.
        // Multi-segment bars still escalate past the marker when over pace.
        Rectangle {
            visible: barRoot.hasPace && barRoot.usage > barRoot.timeP + 0.25
            x: parent.width * (barRoot.timeP / 100)
            width: parent.width * ((barRoot.usage - barRoot.timeP) / 100)
            height: parent.height
            color: QC.escalateSeverityColor(barRoot.paceColor, Kirigami.Theme)
            // On multi-segment fills, blend the escalation over the stack
            opacity: barRoot.multiSegment ? 0.55 : 1
        }

        // usage → time: soft headroom when under pace
        Rectangle {
            visible: barRoot.hasPace && barRoot.usage + 0.25 < barRoot.timeP
            x: parent.width * (barRoot.usage / 100)
            width: parent.width * ((barRoot.timeP - barRoot.usage) / 100)
            height: parent.height
            color: Kirigami.Theme.positiveTextColor
            opacity: 0.2
        }
    }

    // Time marker (elapsed fraction of the quota window)
    Rectangle {
        visible: barRoot.hasPace
        x: Math.min(parent.width - 1,
                    Math.max(0, Math.round(parent.width * (barRoot.timeP / 100)) - (compact ? 0 : 1)))
        y: -1
        width: compact ? 1 : 2
        height: parent.height + 2
        radius: 1
        color: Kirigami.Theme.textColor
        opacity: 0.8
    }

    HoverHandler {
        id: hover
        enabled: !compact
    }

    PlasmaComponents.ToolTip {
        visible: hover.hovered
        delay: Kirigami.Units.toolTipDelay
        text: {
            var base
            if (!barRoot.hasPace)
                base = Math.round(barRoot.usage) + "% used"
            else {
                var rel = barRoot.usage - barRoot.timeP
                var delta = (rel >= 0 ? "+" : "") + Math.round(rel) + "pp vs even pace"
                base = Math.round(barRoot.usage) + "% used · "
                    + Math.round(barRoot.timeP) + "% time elapsed\n"
                    + barRoot.pace.toFixed(2) + "× pace · " + delta
            }
            if (barRoot.multiSegment) {
                var parts = []
                for (var i = 0; i < barRoot.segments.length; i++) {
                    var s = barRoot.segments[i]
                    parts.push((s.label || s.id || "?") + " "
                               + Math.round(Number(s.percent) || 0) + "%")
                }
                base += "\n" + parts.join(" · ")
            }
            return base
        }
    }
}
