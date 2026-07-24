import QtQuick
import QtQuick.Layouts
import QtQuick.Controls as QQC2
import org.kde.plasma.components as PlasmaComponents
import org.kde.kirigami as Kirigami
import "js/QuotaPresentation.js" as QP
import "js/CelebrationMotion.js" as CelebrationMotion

// One profile/account card for the panel flow layout.
Rectangle {
    id: cardRoot

    property var profile: null
    property double nowMs: Date.now()
    /** Bumped with controller dataEpoch so nested windows re-present after fetch. */
    property int dataEpoch: 0
    property string sessionColorMode: "capacity"
    property string weeklyColorMode: "efficiency"
    property bool showBankedBadge: true
    property int minWidth: Kirigami.Units.gridUnit * 11
    /** When celebrateGeneration bumps and celebrateProfileId matches, party. */
    property string celebrateProfileId: ""
    property int celebrateGeneration: 0
    /**
     * Same-instance guard: only play when generation advances past the last one
     * we already handled. Survives profile-id rebinds without replaying; does not
     * alone fix delegate recreation (controller clears the sticky pulse for that).
     */
    property int lastPlayedCelebrateGeneration: 0
    /** Injectable for deterministic tests; callers use Plasma's duration convention. */
    property bool reducedMotion: false
    /** Writable deterministic visual-review seam, animated from 0 to 1 in production. */
    property real celebrationProgress: 0
    readonly property var celebrationState: CelebrationMotion.at(
        celebrationProgress, reducedMotion)

    readonly property int contentFontPixelSize: Math.round(
        (Kirigami.Theme.smallFont.pixelSize + Kirigami.Theme.defaultFont.pixelSize) / 2)

    signal detailRequested(var profile)
    signal refreshRequested(var profile)

    // Explicit deps: QML does not deep-track profile.windows for .pragma library calls.
    readonly property var quotaPresentation: {
        var _epoch = dataEpoch
        var p = profile
        var _winLen = p && p.windows ? p.windows.length : 0
        var _last = p ? p.lastFetchMs : 0
        var _loading = p ? p.loading : false
        return QP.presentProfile(p, {
            sessionColorMode: sessionColorMode,
            weeklyColorMode: weeklyColorMode
        })
    }
    readonly property var quotaRows: {
        var presentation = quotaPresentation
        return presentation && presentation.rows ? presentation.rows : []
    }
    // Any in-flight fetch (refresh or first load)
    readonly property bool refreshing: !!(profile && profile.loading)
    // First load only — no windows yet. Never collapse existing rows while refreshing.
    readonly property bool initialLoad: refreshing
            && !(profile && profile.windows && profile.windows.length)
    readonly property bool hasError: !!(profile && profile.error)
    readonly property string title: profile
            ? (profile.displayName || profile.id || "?") : "…"

    // Idle chrome (overridden during celebration)
    readonly property color idleFill: Qt.rgba(Kirigami.Theme.textColor.r,
            Kirigami.Theme.textColor.g, Kirigami.Theme.textColor.b, 0.06)
    readonly property color idleBorder: Qt.rgba(Kirigami.Theme.textColor.r,
            Kirigami.Theme.textColor.g, Kirigami.Theme.textColor.b, 0.12)
    readonly property color partyBorder: Kirigami.Theme.positiveTextColor
            || Kirigami.Theme.highlightColor
    readonly property color partyFill: Qt.rgba(partyBorder.r, partyBorder.g,
            partyBorder.b, 0.18)

    property bool celebrating: false
    property real partyGlow: 0
    property real partyEmojiOpacity: 0
    property real partyEmojiScale: 0.78
    property real partyGlyphY: 0
    property color fillColor: idleFill
    property color borderColor: idleBorder
    property real borderPx: 1

    function mixedColor(from, to, amount) {
        var t = Math.max(0, Math.min(1, amount))
        return Qt.rgba(from.r + (to.r - from.r) * t,
                       from.g + (to.g - from.g) * t,
                       from.b + (to.b - from.b) * t,
                       from.a + (to.a - from.a) * t)
    }

    function applyCelebrationState() {
        var state = celebrationState
        partyGlow = state.washOpacity
        partyEmojiOpacity = state.glyphOpacity
        partyEmojiScale = state.glyphScale
        partyGlyphY = state.glyphY
        fillColor = mixedColor(idleFill, partyFill, state.washOpacity)
        borderColor = mixedColor(idleBorder, partyBorder, state.borderMix)
        borderPx = state.borderWidth
        shakeX.x = state.translateX
        bounceScale.xScale = state.scale
        bounceScale.yScale = state.scale
    }

    implicitWidth: Math.max(minWidth, contentCol.implicitWidth + Kirigami.Units.smallSpacing * 2)
    implicitHeight: contentCol.implicitHeight + Kirigami.Units.smallSpacing * 2
    width: implicitWidth
    height: implicitHeight

    radius: Kirigami.Units.smallSpacing
    color: fillColor
    border.color: borderColor
    border.width: borderPx
    // Allow shake/bounce to paint slightly outside bounds during the party.
    clip: !celebrating

    transform: [
        Translate { id: shakeX; x: 0 },
        Scale {
            id: bounceScale
            origin.x: cardRoot.width / 2
            origin.y: cardRoot.height / 2
            xScale: 1
            yScale: 1
        }
    ]

    // Only generation bumps start the party. Profile id is set first in the
    // controller so the match is already correct when this fires; reacting to
    // profile-id changes would risk playing against a stale non-zero generation.
    onCelebrateGenerationChanged: tryPlayCelebration()

    function tryPlayCelebration() {
        // Controller clears the pulse to 0 after delivery; forget the last played
        // gen so a later 0→1 pulse on this same instance can party again.
        if (celebrateGeneration <= 0) {
            lastPlayedCelebrateGeneration = 0
            return
        }
        if (celebrateGeneration <= lastPlayedCelebrateGeneration)
            return
        if (!profile || !profile.id)
            return
        if (String(profile.id) !== String(celebrateProfileId))
            return
        lastPlayedCelebrateGeneration = celebrateGeneration
        playCelebration()
    }

    onCelebrationProgressChanged: {
        if (celebrating)
            applyCelebrationState()
    }
    onReducedMotionChanged: {
        if (celebrating)
            applyCelebrationState()
    }

    function restoreIdleChrome() {
        // Progress assignments temporarily override these values. Rebind them so
        // a theme switch after completion or an interrupted retrigger stays live.
        fillColor = Qt.binding(function() { return idleFill })
        borderColor = Qt.binding(function() { return idleBorder })
        borderPx = 1
        celebrationProgress = 0
        celebrating = false
        shakeX.x = 0
        bounceScale.xScale = 1
        bounceScale.yScale = 1
        partyGlow = 0
        partyEmojiOpacity = 0
        partyEmojiScale = 0.78
        partyGlyphY = 0
    }

    function playCelebration() {
        celebrateAnim.stop()
        restoreIdleChrome()
        celebrationProgress = 0
        celebrating = true
        applyCelebrationState()
        celebrateAnim.start()
    }

    NumberAnimation {
        id: celebrateAnim
        target: cardRoot
        property: "celebrationProgress"
        from: 0
        to: 1
        // Fixed set-piece duration. Kirigami.Units durations are scaled by the
        // user's animation-speed factor (kdeglobals AnimationDurationFactor);
        // on fast settings (e.g. 0.18) the old units-based formula collapsed to
        // ~160ms — a ~10-frame flicker that reads as broken. A celebration is a
        // set piece, not a UI transition, so only "animations off" (reduced
        // motion) shortens it.
        duration: cardRoot.reducedMotion ? 480 : 1100
        easing.type: Easing.Linear
        onFinished: cardRoot.restoreIdleChrome()
    }

    // Soft highlight wash over the card face during celebration
    Rectangle {
        anchors.fill: parent
        radius: parent.radius
        z: 1
        color: cardRoot.partyBorder
        opacity: cardRoot.partyGlow * 0.22
        visible: opacity > 0.01
        // Let clicks pass through to controls underneath
        enabled: false
    }

    // Theme-resilient positive halo and glyph: legible in light and dark themes.
    Item {
        id: partyGlyph
        anchors.horizontalCenter: parent.horizontalCenter
        anchors.top: parent.top
        anchors.topMargin: -height * 0.42 + cardRoot.partyGlyphY
        width: Math.max(24, Math.round(cardRoot.height * 0.31))
        height: width
        z: 2
        opacity: cardRoot.partyEmojiOpacity
        scale: cardRoot.partyEmojiScale
        visible: opacity > 0.01
        enabled: false

        Rectangle {
            anchors.fill: parent
            radius: width / 2
            color: cardRoot.partyBorder
            opacity: 0.92
            border.color: Qt.rgba(1, 1, 1, 0.38)
            border.width: 1
        }

        Kirigami.Icon {
            anchors.centerIn: parent
            width: parent.width * 0.58
            height: width
            source: "emblem-favorite-symbolic"
            isMask: true
            color: Kirigami.Theme.highlightedTextColor
        }
    }

    ColumnLayout {
        id: contentCol
        anchors.fill: parent
        anchors.margins: Kirigami.Units.smallSpacing
        spacing: Math.max(2, Kirigami.Units.smallSpacing / 2)
        z: 0

        // Header: name · inline error · banked · refresh/spinner · detail
        RowLayout {
            id: headerRow
            Layout.fillWidth: true
            spacing: Kirigami.Units.smallSpacing

            // This slot absorbs width pressure before the always-allocated controls do.
            Item {
                id: headerTextSlot
                Layout.fillWidth: true
                Layout.minimumWidth: 0
                implicitHeight: Math.max(nameLabel.implicitHeight, errorLabel.implicitHeight)

                PlasmaComponents.Label {
                    id: nameLabel
                    anchors.left: parent.left
                    anchors.verticalCenter: parent.verticalCenter
                    width: Math.min(
                        implicitWidth,
                        headerTextSlot.width * (cardRoot.hasError ? 0.4 : 1))
                    text: cardRoot.title
                    font.bold: true
                    font.pixelSize: cardRoot.contentFontPixelSize
                    color: Kirigami.Theme.textColor
                    elide: Text.ElideRight

                    HoverHandler { id: nameHover }
                    QQC2.ToolTip {
                        visible: nameHover.hovered
                        text: {
                            var bits = [cardRoot.title]
                            if (profile && profile.planName) bits.push(profile.planName)
                            if (profile && profile.configDir) bits.push(profile.configDir)
                            if (cardRoot.refreshing) bits.push("Refreshing…")
                            return bits.join("\n")
                        }
                    }
                }

                PlasmaComponents.Label {
                    id: errorLabel
                    anchors.left: nameLabel.right
                    anchors.leftMargin: visible ? Kirigami.Units.smallSpacing : 0
                    anchors.right: parent.right
                    anchors.verticalCenter: parent.verticalCenter
                    visible: cardRoot.hasError
                    text: cardRoot.hasError ? ("⚠ " + cardRoot.profile.error) : ""
                    textFormat: Text.PlainText
                    font.pixelSize: cardRoot.contentFontPixelSize
                    color: Kirigami.Theme.negativeTextColor
                    elide: Text.ElideRight
                    wrapMode: Text.NoWrap
                    maximumLineCount: 1
                    horizontalAlignment: Text.AlignRight
                    verticalAlignment: Text.AlignVCenter
                    Accessible.name: cardRoot.hasError
                        ? ("Error: " + cardRoot.profile.error) : ""
                    Accessible.role: Accessible.StaticText
                    Accessible.ignored: !cardRoot.hasError

                    HoverHandler { id: errorHover }
                    QQC2.ToolTip {
                        visible: errorHover.hovered && cardRoot.hasError
                        text: cardRoot.hasError ? cardRoot.profile.error : ""
                    }
                }
            }

            PlasmaComponents.Label {
                visible: showBankedBadge && profile && profile.bankedResets > 0
                text: "↻" + profile.bankedResets
                font.pixelSize: Kirigami.Theme.smallFont.pixelSize
                color: Kirigami.Theme.highlightColor
                HoverHandler { id: bankedHover }
                QQC2.ToolTip {
                    visible: bankedHover.hovered
                    text: profile.bankedResets + " banked reset(s)"
                }
            }

            // Always-allocated slot: refresh control idle, spinner while this profile loads
            Item {
                id: refreshSlot
                Layout.preferredWidth: Kirigami.Units.iconSizes.small
                Layout.preferredHeight: Kirigami.Units.iconSizes.small
                Layout.alignment: Qt.AlignVCenter

                PlasmaComponents.BusyIndicator {
                    anchors.fill: parent
                    visible: cardRoot.refreshing
                    running: cardRoot.refreshing
                    Accessible.name: "Refreshing"
                    Accessible.ignored: !cardRoot.refreshing
                }

                Kirigami.Icon {
                    anchors.fill: parent
                    source: "view-refresh"
                    opacity: refreshMouse.containsMouse ? 1 : 0.55
                    visible: !cardRoot.refreshing
                    color: Kirigami.Theme.textColor
                    Accessible.name: "Refresh"
                    Accessible.role: Accessible.Button
                    Accessible.ignored: cardRoot.refreshing
                }

                MouseArea {
                    id: refreshMouse
                    anchors.fill: parent
                    anchors.margins: -Kirigami.Units.smallSpacing / 2
                    enabled: !cardRoot.refreshing && !!cardRoot.profile
                    hoverEnabled: true
                    cursorShape: enabled ? Qt.PointingHandCursor : Qt.ArrowCursor
                    onClicked: {
                        if (cardRoot.profile)
                            cardRoot.refreshRequested(cardRoot.profile)
                    }
                }
                QQC2.ToolTip {
                    visible: refreshMouse.containsMouse && !cardRoot.refreshing
                    text: "Refresh"
                }
            }

            // B022: never put MouseArea as a bare RowLayout child (zero size).
            // Wrap the "⋯" control in an Item with real implicit size for hit testing.
            Item {
                id: detailBtn
                implicitWidth: Math.max(Kirigami.Units.iconSizes.small,
                                        detailDots.implicitWidth + Kirigami.Units.smallSpacing * 2)
                implicitHeight: Math.max(Kirigami.Units.iconSizes.small,
                                         detailDots.implicitHeight + Kirigami.Units.smallSpacing * 2)
                Layout.preferredWidth: implicitWidth
                Layout.preferredHeight: implicitHeight
                Layout.alignment: Qt.AlignVCenter
                Accessible.name: "Details"
                Accessible.role: Accessible.Button
                Accessible.onPressAction: cardRoot.detailRequested(cardRoot.profile)

                PlasmaComponents.Label {
                    id: detailDots
                    anchors.centerIn: parent
                    text: "⋯"
                    font.bold: true
                    font.pixelSize: Kirigami.Theme.smallFont.pixelSize
                    color: detailHover.hovered
                           ? Kirigami.Theme.textColor
                           : Kirigami.Theme.disabledTextColor
                }

                HoverHandler { id: detailHover }
                TapHandler {
                    cursorShape: Qt.PointingHandCursor
                    onTapped: cardRoot.detailRequested(cardRoot.profile)
                }
                QQC2.ToolTip {
                    visible: detailHover.hovered
                    text: "Details"
                }
            }
        }

        // Selected quota rows or first-load skeleton (stale rows kept while refreshing)
        ColumnLayout {
            Layout.fillWidth: true
            spacing: Math.max(2, Kirigami.Units.smallSpacing / 2)
            visible: !hasError || (quotaRows && quotaRows.length)

            // Index model (not a JS object array): more reliable under Flow/Repeater
            // than modelData-from-array, which can lose nested windowData in some Qt builds.
            Repeater {
                model: {
                    var rows = cardRoot.quotaRows
                    if (rows && rows.length > 0)
                        return rows.length
                    // First load / empty: two skeleton rows (not on mid-refresh with data)
                    if (cardRoot.initialLoad || (profile && !profile.lastFetchMs && !hasError))
                        return 2
                    return 0
                }
                QuotaRow {
                    required property int index
                    Layout.fillWidth: true
                    presentationRow: {
                        var rows = cardRoot.quotaRows
                        return (rows && index < rows.length) ? rows[index] : null
                    }
                    nowMs: cardRoot.nowMs
                    mode: {
                        var rows = cardRoot.quotaRows
                        return (rows && index < rows.length && rows[index]) ? "data" : "skeleton"
                    }
                    compact: true
                    textPixelSize: cardRoot.contentFontPixelSize
                    // Slight dim while refreshing existing data
                    opacity: {
                        var rows = cardRoot.quotaRows
                        return (rows && index < rows.length && cardRoot.refreshing) ? 0.75 : 1
                    }
                }
            }
        }
    }
}
