import QtQuick
import QtQuick.Controls as QQC2
import QtQuick.Layouts
import org.kde.plasma.plasmoid
import org.kde.plasma.components as PlasmaComponents
import org.kde.kirigami as Kirigami
import "js/QuotaCommon.js" as QC
import "js/QuotaPresentation.js" as QP

PlasmoidItem {
    id: root

    Translations {
        id: i18n
        currentLanguage: Plasmoid.configuration.language || "system"
    }

    // Compact representation only binds to root.* (Plasma instantiates it outside
    // the PlasmoidItem child tree; sibling ids like `controller` are unreliable).
    property string compactName: ""
    property string errorMsg: ""
    property int bankedResets: 0
    property bool isLoading: true
    property int profilesTotal: 0
    property int profilesDone: 0
    property int profilesLoading: 0
    // e.g. "0/1" while fetching, empty once usage is shown
    property string loadingCountText: ""
    property var profileList: []
    property int lastSyncedEpoch: -1
    // Suppress identical consecutive sync-compact diagnostics (epoch bumps 3x
    // per refresh while the compact row state is unchanged)
    property string lastSyncCompactLine: ""
    // Mirrored for fullRepresentation / CardsView (sibling ids do not resolve there)
    property int dataEpoch: 0
    property double nowMs: Date.now()
    property string lastGlobalUpdate: ""
    // Discovery failure surfaced on panel empty state (B017)
    property string discoveryError: ""
    property alias usageController: controller
    property alias i18nObj: i18n
    // Ignore config signals during bootstrap so we don't double-discover (B003)
    property bool configWatchReady: false

    ProfileController {
        id: controller
        visible: false
        width: 0
        height: 0
        plasmoid: Plasmoid
        i18n: i18n
        Component.onCompleted: {
            bootstrapLegacyProfiles()
            if (profiles.length === 0 && Plasmoid.configuration.discoverOnLoad !== false)
                discoverProfiles()
            root.syncCompactFromController()
            // Defer watching until after initial config property binds settle
            Qt.callLater(function() {
                controller.configWatchReady = true
                root.configWatchReady = true
            })
        }
        onProfilesChanged: {
            root.syncCompactFromController()
            root.syncDetailProfileFromList()
        }
        onDataEpochChanged: {
            root.syncCompactFromController()
            root.syncDetailProfileFromList()
        }
        // B027: clock tick must NOT rebuild profileList (Repeater model → tooltip flicker).
        // Countdown / pace UI binds to root.nowMs directly.
        onNowMsChanged: root.nowMs = controller.nowMs
        onDiscoveringChanged: root.syncCompactFromController()
        onDiscoveryErrorChanged: root.syncCompactFromController()
        onLastGlobalUpdateChanged: root.syncCompactFromController()
    }

    // B003: Apply in KCM must re-bind multi-profile settings without plasmashell restart.
    // Main only reports changed kcfg keys; controller/registry coalesce and classify.
    Connections {
        target: Plasmoid.configuration
        enabled: root.configWatchReady

        function onMultiProfileModeChanged() { controller.noteRegistryConfigChanged("multiProfileMode") }
        function onCredentialsPathChanged() { controller.noteRegistryConfigChanged("credentialsPath") }
        function onProviderChanged() { controller.noteRegistryConfigChanged("provider") }
        function onOpencodeSubProviderChanged() { controller.noteRegistryConfigChanged("opencodeSubProvider") }
        function onCustomProfilesJsonChanged() { controller.noteRegistryConfigChanged("customProfilesJson") }
        function onEnabledProfilesJsonChanged() { controller.noteRegistryConfigChanged("enabledProfilesJson") }
        function onProfileDisplayNamesJsonChanged() { controller.noteRegistryConfigChanged("profileDisplayNamesJson") }
        function onVisibleWindowsJsonChanged() { controller.noteRegistryConfigChanged("visibleWindowsJson") }
        function onDisplayNameChanged() { controller.noteRegistryConfigChanged("displayName") }
    }

    // Belt-and-suspenders: poll while anything is still loading so panel never sticks
    Timer {
        id: compactSyncTimer
        interval: 400
        repeat: true
        running: root.isLoading || root.profilesLoading > 0
        onTriggered: root.syncCompactFromController()
    }

    function syncCompactFromController() {
        if (!controller) return
        // Controller-internal profiles still hold tokens for XHR; UI list uses
        // registry-built publicProfileList (12-field allowlist, deep-copied windows).
        var list = controller.profiles || []
        var uiList = controller.publicProfileList || []
        profileList = uiList
        dataEpoch = controller.dataEpoch
        nowMs = controller.nowMs
        lastGlobalUpdate = controller.lastGlobalUpdate || ""
        discoveryError = controller.discoveryError || ""

        var stats = controller.loadingStats ? controller.loadingStats()
            : { total: list.length, done: 0, loading: 0 }
        profilesTotal = stats.total || 0
        profilesDone = stats.done || 0
        profilesLoading = stats.loading || 0

        var p = null
        for (var i = 0; i < list.length; i++) {
            if (list[i] && list[i].enabled !== false) {
                p = list[i]
                break
            }
        }

        if (!p) {
            // All hidden (list non-empty, zero enabled) is an idle empty state, not loading (B032).
            // Empty discovery success or discovery failure: also idle (B017) — not perpetual skeleton.
            var hasRows = list.length > 0
            var discErr = controller.discoveryError || ""
            compactName = Plasmoid.configuration.displayName
                || defaultProviderLabel()
                || (hasRows ? i18n.tr("Hidden")
                    : (discErr ? i18n.tr("Discovery failed")
                        : (controller.discovering ? i18n.tr("Loading...") : i18n.tr("No profiles"))))
            errorMsg = discErr
            bankedResets = 0
            isLoading = !!controller.discovering
            loadingCountText = controller.discovering
                ? (profilesTotal > 0 ? (profilesDone + "/" + profilesTotal) : "…")
                : ""
            return
        }

        compactName = p.displayName || p.id || defaultProviderLabel()
        errorMsg = p.error || ""
        bankedResets = p.bankedResets || 0

        // Presentation-row count drives loading diagnostics (visible windows, any role).
        var presentation = QP.presentProfile(p, {
            sessionColorMode: Plasmoid.configuration.sessionColorMode || "capacity",
            weeklyColorMode: Plasmoid.configuration.weeklyColorMode || "efficiency"
        })
        var quotaRowCount = presentation.rows.length

        var stillLoading = !!controller.discovering
            || profilesLoading > 0
            || (profilesTotal > 0 && profilesDone < profilesTotal)
            || (!!p.loading)
            || (errorMsg === "" && quotaRowCount === 0 && !p.lastFetchMs)

        isLoading = stillLoading
        if (stillLoading || (profilesTotal > 1 && profilesDone < profilesTotal))
            loadingCountText = profilesDone + "/" + Math.max(profilesTotal, 1)
        else
            loadingCountText = ""

        if (controller.dataEpoch !== lastSyncedEpoch) {
            lastSyncedEpoch = controller.dataEpoch
            // Diagnostic: compare internal vs public windows (empty public rows => blank cards)
            var pubWins = 0
            if (uiList && uiList.length) {
                for (var ui = 0; ui < uiList.length; ui++) {
                    if (uiList[ui] && uiList[ui].id === p.id) {
                        pubWins = (uiList[ui].windows && uiList[ui].windows.length) || 0
                        break
                    }
                }
            }
            var line = "Claude Usage: sync compact name=" + compactName
                       + " loading=" + isLoading + " count=" + loadingCountText
                       + " rows=" + quotaRowCount
                       + " pubWins=" + pubWins
                       + " uiProfiles=" + (uiList ? uiList.length : 0)
                       + " err=" + errorMsg
            if (line !== lastSyncCompactLine) {
                lastSyncCompactLine = line
                console.log(line)
            }
        }
    }

    function defaultProviderLabel() {
        var provider = Plasmoid.configuration.provider || "claude"
        if (provider === "codex") return "Codex"
        if (provider === "zai") return "Z.ai"
        if (provider === "grok") return "Grok"
        if (provider === "opencode") {
            var sub = Plasmoid.configuration.opencodeSubProvider || "anthropic"
            var names = { "anthropic": "Claude", "openai": "Codex", "zai": "Z.ai", "kimi": "Kimi", "gemini": "Gemini" }
            return names[sub] || sub
        }
        return Plasmoid.configuration.displayName || "Claude"
    }

    function openDetailFor(profile) {
        if (!profile) {
            var list = root.profileList || []
            // Prefer a visible account; fall back to any (incl. hidden) so unhide works (B032)
            for (var i = 0; i < list.length; i++) {
                if (list[i] && list[i].enabled !== false) {
                    profile = list[i]
                    break
                }
            }
            if (!profile) {
                for (var j = 0; j < list.length; j++) {
                    if (list[j] && list[j].id) {
                        profile = list[j]
                        break
                    }
                }
            }
        }
        if (!profile) return
        // nowMs/dataEpoch/profiles/color modes/i18n are declaratively bound on the
        // DetailWindow instantiation. Never assign them here: an imperative
        // assignment destroys the binding and freezes the countdown clock.
        detailWindow.showFor(profile)
    }

    /** Re-bind open detail window to the live profile row after membership changes (B032). */
    function syncDetailProfileFromList() {
        if (!detailWindow.visible || !detailWindow.profile || !detailWindow.profile.id)
            return
        var id = detailWindow.profile.id
        var list = root.profileList || []
        for (var i = 0; i < list.length; i++) {
            if (list[i] && list[i].id === id) {
                detailWindow.profile = list[i]
                detailWindow.syncHiddenFromProfile()
                return
            }
        }
    }

    function enabledProfiles() {
        var out = []
        var list = root.profileList || []
        for (var i = 0; i < list.length; i++) {
            if (list[i] && list[i].enabled !== false)
                out.push(list[i])
        }
        return out
    }

    DetailWindow {
        id: detailWindow
        profiles: root.profileList
        nowMs: root.nowMs
        dataEpoch: root.dataEpoch
        sessionColorMode: Plasmoid.configuration.sessionColorMode || "capacity"
        weeklyColorMode: Plasmoid.configuration.weeklyColorMode || "efficiency"
        i18n: root.i18nObj
        onRefreshRequested: {
            // Manual refresh of the open account (works even when Hidden) (B032)
            if (!root.usageController) return
            if (detailWindow.profile && detailWindow.profile.id)
                root.usageController.refreshProfile(detailWindow.profile.id)
            else
                root.usageController.refreshAll()
        }
        onConfigureRequested: {
            try {
                Plasmoid.internalAction("configure").trigger()
            } catch (e) {
                console.log("Claude Usage: configure action failed", e)
            }
        }
        onHiddenToggled: function(profileId, hidden) {
            if (root.usageController)
                root.usageController.setProfileHidden(profileId, hidden)
        }
    }

    // Cards are the product for both panel (compact) and main/windowed (full).
    preferredRepresentation: fullRepresentation
    switchWidth: Kirigami.Units.gridUnit * 12
    switchHeight: Kirigami.Units.gridUnit * 6

    compactRepresentation: Item {
        id: compactRoot

        implicitWidth: Math.max(Kirigami.Units.gridUnit * 14, cardsCompact.implicitWidth + Kirigami.Units.smallSpacing * 2)
        implicitHeight: Math.max(Kirigami.Units.iconSizes.medium, cardsCompact.implicitHeight + Kirigami.Units.smallSpacing)

        Layout.minimumWidth: Kirigami.Units.gridUnit * 10
        Layout.minimumHeight: Kirigami.Units.iconSizes.medium
        Layout.preferredWidth: implicitWidth
        Layout.preferredHeight: implicitHeight

        CardsView {
            id: cardsCompact
            anchors.fill: parent
            anchors.margins: Kirigami.Units.smallSpacing / 2
            profiles: root.profileList
            dataEpoch: root.dataEpoch
            nowMs: root.nowMs
            sessionColorMode: Plasmoid.configuration.sessionColorMode || "capacity"
            weeklyColorMode: Plasmoid.configuration.weeklyColorMode || "efficiency"
            showBankedBadge: Plasmoid.configuration.showBankedBadge !== false
            isLoading: root.isLoading
            loadingText: root.loadingCountText
            discoveryError: root.discoveryError
            celebrateProfileId: root.usageController
                    ? root.usageController.celebrateProfileId : ""
            celebrateGeneration: root.usageController
                    ? root.usageController.celebrateGeneration : 0
            reducedMotion: Kirigami.Units.longDuration <= 0
            maxCards: root.usageController.compactCardLimit
            cardMinWidth: Kirigami.Units.gridUnit * 10
            fillWidth: true
            i18n: root.i18nObj
            onDetailRequested: function(p) { root.openDetailFor(p) }
            onRefreshRequested: function(p) {
                if (root.usageController && p && p.id)
                    root.usageController.refreshProfile(p.id)
            }
            // Test celebrations target a random *visible* card
            onVisibleProfileIdsChanged: if (root.usageController)
                root.usageController.testCelebrationVisibleIds = visibleProfileIds
            Component.onCompleted: if (root.usageController)
                root.usageController.testCelebrationVisibleIds = visibleProfileIds
        }
    }

    // Main widget surface (plasmawindowed, desktop widget, expanded): card list
    fullRepresentation: Item {
        id: fullRoot

        Layout.minimumWidth: Kirigami.Units.gridUnit * 16
        Layout.minimumHeight: Kirigami.Units.gridUnit * 10
        Layout.preferredWidth: Kirigami.Units.gridUnit * 28
        // Prefer content-sized height; avoid a huge empty body when few card rows
        Layout.preferredHeight: Math.min(
            Kirigami.Units.gridUnit * 28,
            Math.max(Kirigami.Units.gridUnit * 12,
                     cardsFull.implicitHeight + Kirigami.Units.gridUnit * 6))
        Layout.maximumWidth: Kirigami.Units.gridUnit * 48
        clip: true

        ColumnLayout {
            anchors.fill: parent
            anchors.margins: Kirigami.Units.largeSpacing
            spacing: Kirigami.Units.smallSpacing

            PlasmaComponents.ScrollView {
                id: fullScroll
                Layout.fillWidth: true
                Layout.fillHeight: true
                clip: true
                contentWidth: availableWidth
                QQC2.ScrollBar.horizontal.policy: QQC2.ScrollBar.AlwaysOff

                CardsView {
                    id: cardsFull
                    width: fullScroll.availableWidth
                    // Height follows flow content so ScrollView can scroll when many cards
                    height: Math.max(implicitHeight, fullScroll.availableHeight > 0
                                     ? fullScroll.availableHeight : implicitHeight)
                    profiles: root.profileList
                    dataEpoch: root.dataEpoch
                    nowMs: root.nowMs
                    sessionColorMode: Plasmoid.configuration.sessionColorMode || "capacity"
                    weeklyColorMode: Plasmoid.configuration.weeklyColorMode || "efficiency"
                    showBankedBadge: Plasmoid.configuration.showBankedBadge !== false
                    isLoading: root.isLoading
                    loadingText: ""
                    discoveryError: root.discoveryError
                    celebrateProfileId: root.usageController
                            ? root.usageController.celebrateProfileId : ""
                    celebrateGeneration: root.usageController
                            ? root.usageController.celebrateGeneration : 0
                    reducedMotion: Kirigami.Units.longDuration <= 0
                    maxCards: root.usageController.fullCardLimit
                    cardMinWidth: Kirigami.Units.gridUnit * 11
                    fillWidth: true
                    i18n: root.i18nObj
                    onDetailRequested: function(p) { root.openDetailFor(p) }
                    onRefreshRequested: function(p) {
                        if (root.usageController && p && p.id)
                            root.usageController.refreshProfile(p.id)
                    }
                    // Test celebrations target a random *visible* card
                    onVisibleProfileIdsChanged: if (root.usageController)
                        root.usageController.testCelebrationVisibleIds = visibleProfileIds
                    Component.onCompleted: if (root.usageController)
                        root.usageController.testCelebrationVisibleIds = visibleProfileIds
                }
            }

            RowLayout {
                Layout.fillWidth: true
                spacing: Kirigami.Units.smallSpacing

                PlasmaComponents.Button {
                    icon.name: "view-refresh"
                    text: root.i18nObj ? root.i18nObj.tr("Refresh") : "Refresh"
                    onClicked: {
                        if (root.usageController) root.usageController.refreshAll()
                    }
                }
                PlasmaComponents.Label {
                    Layout.fillWidth: true
                    elide: Text.ElideRight
                    text: {
                        if (root.discoveryError && root.discoveryError !== "")
                            return root.discoveryError
                        if (root.lastGlobalUpdate && root.lastGlobalUpdate !== "")
                            return (root.i18nObj ? root.i18nObj.tr("Updated:") : "Updated:") + " " + root.lastGlobalUpdate
                        if (root.isLoading)
                            return root.i18nObj ? root.i18nObj.tr("Loading...") : "Loading..."
                        return ""
                    }
                    font.pixelSize: Kirigami.Theme.smallFont.pixelSize
                    color: (root.discoveryError && root.discoveryError !== "")
                           ? Kirigami.Theme.negativeTextColor
                           : Kirigami.Theme.disabledTextColor
                }
                PlasmaComponents.Label {
                    id: loadingCounter
                    visible: root.isLoading
                    text: root.loadingCountText || (root.profilesDone + "/" + Math.max(root.profilesTotal, 1))
                    font.pixelSize: Kirigami.Theme.smallFont.pixelSize
                    color: Kirigami.Theme.disabledTextColor
                }
                PlasmaComponents.Button {
                    icon.name: "configure"
                    text: root.i18nObj ? root.i18nObj.tr("Configure…") : "Configure…"
                    onClicked: {
                        try { Plasmoid.internalAction("configure").trigger() } catch (e) {}
                    }
                }
            }
        }
    }

    function tooltipText() {
        var list = root.profileList || []
        if (!list.length)
            return root.isLoading
                ? ((root.loadingCountText || (root.profilesDone + "/" + Math.max(root.profilesTotal, 1)))
                   + " — " + (root.i18nObj ? root.i18nObj.tr("Loading...") : "Loading..."))
                : (root.compactName || "—")
        var lines = []
        for (var i = 0; i < list.length; i++) {
            var p = list[i]
            if (!p || p.enabled === false) continue
            var parts = []
            var presentation = QP.presentProfile(p, {
                sessionColorMode: Plasmoid.configuration.sessionColorMode || "capacity",
                weeklyColorMode: Plasmoid.configuration.weeklyColorMode || "efficiency"
            })
            var rows = presentation.rows
            for (var j = 0; j < rows.length; j++) {
                var row = rows[j]
                var windowData = row.windowData
                var cd = QC.formatCountdown(windowData.resetAtMs, root.nowMs)
                parts.push(row.label + " " + Math.round(windowData.usagePercent || 0) + "%"
                    + (cd ? " (" + cd + ")" : ""))
            }
            if (p.bankedResets > 0) parts.push("↻" + p.bankedResets)
            if (parts.length) lines.push((p.displayName || p.id) + ": " + parts.join(" | "))
            else if (p.error) lines.push((p.displayName || p.id) + ": " + p.error)
            else if (p.loading) lines.push((p.displayName || p.id) + ": "
                + (root.profilesDone + "/" + Math.max(root.profilesTotal, 1)))
            else lines.push((p.displayName || p.id) + ": —")
        }
        if (lines.length) return lines.join("\n")
        return root.compactName || (root.i18nObj ? root.i18nObj.tr("Loading...") : "Loading...")
    }

    Plasmoid.icon: "claude-usage"
    toolTipMainText: i18n.tr("AI Usage")
    toolTipSubText: tooltipText()

    Component.onCompleted: {
        console.log("Claude Usage: multi-profile widget loaded")
        syncCompactFromController()
    }
}
