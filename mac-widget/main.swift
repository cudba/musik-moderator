import AppKit
import Carbon.HIToolbox
import ServiceManagement
import SwiftUI

// Buttons should react to the first click, although the widget never becomes the active window
final class ClickThroughView: NSHostingView<WidgetView> {
    override func acceptsFirstMouse(for event: NSEvent?) -> Bool { true }
}

@MainActor
final class WidgetApp: NSObject, NSApplicationDelegate, NSMenuDelegate {
    private let player = Player()
    private let statusItem = NSStatusBar.system.statusItem(withLength: NSStatusItem.squareLength)
    private var panel: NSPanel!
    private var hideTimer: Timer?
    private var failedShortcuts: [String] = []
    private var isVisible: Bool {
        get { UserDefaults.standard.object(forKey: "isVisible") as? Bool ?? true }
        set { UserDefaults.standard.set(newValue, forKey: "isVisible") }
    }
    private var showsOnlyOnChange: Bool {
        get { UserDefaults.standard.bool(forKey: "showsOnlyOnChange") }
        set { UserDefaults.standard.set(newValue, forKey: "showsOnlyOnChange") }
    }

    func applicationDidFinishLaunching(_ notification: Notification) {
        panel = NSPanel(contentRect: NSRect(origin: .zero, size: size), styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
        panel.level = .floating
        panel.collectionBehavior = [.canJoinAllSpaces, .fullScreenAuxiliary, .stationary]
        panel.hidesOnDeactivate = false
        panel.backgroundColor = .clear
        panel.isOpaque = false
        panel.hasShadow = true
        let view = ClickThroughView(rootView: WidgetView(player: player))
        view.sizingOptions = [] // The size of the window is set here
        panel.contentView = view
        if panel.setFrameUsingName("Widget") {
            // The widget may have been expanded when its position was saved
            panel.setFrame(frameForSize(), display: false)
        } else {
            moveToCorner()
        }
        panel.setFrameAutosaveName("Widget")
        player.onSizeChange = { [weak self] in self?.resize() }

        statusItem.button?.image = NSImage(systemSymbolName: "radio", accessibilityDescription: "Radio widget")
        let menu = NSMenu()
        menu.delegate = self
        statusItem.menu = menu

        registerShortcut(id: 1, keyCode: kVK_ANSI_L, name: "⌃⌥L")
        registerShortcut(id: 2, keyCode: kVK_ANSI_R, name: "⌃⌥R")
        player.onSongChange = { [weak self] in
            guard let self, self.isVisible, self.showsOnlyOnChange else { return }
            self.showBriefly()
        }
        player.start()
        if isVisible && !showsOnlyOnChange { show() }
    }

    // MARK: Showing and hiding

    private func show() {
        hideTimer?.invalidate()
        panel.alphaValue = 1
        panel.orderFrontRegardless()
    }

    private func hide() {
        hideTimer?.invalidate()
        NSAnimationContext.runAnimationGroup({ context in
            context.duration = 0.4
            panel.animator().alphaValue = 0
        }, completionHandler: { [weak self] in
            MainActor.assumeIsolated {
                guard let self, self.panel.alphaValue == 0 else { return }
                self.panel.orderOut(nil)
            }
        })
    }

    private func showBriefly() {
        show()
        hideTimer = Timer.scheduledTimer(withTimeInterval: 6, repeats: false) { [weak self] _ in
            MainActor.assumeIsolated {
                guard let self else { return }
                // Not while it is being read or used
                if self.player.isExpanded || self.panel.frame.contains(NSEvent.mouseLocation) { self.showBriefly() } else { self.hide() }
            }
        }
    }

    private var size: CGSize {
        WidgetView.size(isPortrait: player.isPortrait, isExpanded: player.isExpanded, showsCover: player.showsCover)
    }

    // The top edge and the side closer to the edge of the screen stay in place, unless it would leave the screen
    private func frameForSize() -> NSRect {
        var frame = NSRect(x: panel.frame.minX, y: panel.frame.maxY - size.height, width: size.width, height: size.height)
        guard let area = panel.screen?.visibleFrame ?? NSScreen.main?.visibleFrame else { return frame }
        let isOnTheRight = panel.frame.midX > area.midX
        if isOnTheRight { frame.origin.x = panel.frame.maxX - size.width }
        player.opensToTheLeft = isOnTheRight
        frame.origin.x = max(area.minX, min(frame.minX, area.maxX - size.width))
        if frame.minY < area.minY { frame.origin.y = area.minY }
        return frame
    }

    private func resize() {
        let frame = frameForSize()
        NSAnimationContext.runAnimationGroup({ context in
            context.duration = NSWorkspace.shared.accessibilityDisplayShouldReduceMotion ? 0 : 0.25
            context.timingFunction = CAMediaTimingFunction(name: .easeInEaseOut)
            panel.animator().setFrame(frame, display: true)
        }, completionHandler: { [weak self] in
            MainActor.assumeIsolated { self?.panel.invalidateShadow() }
        })
    }

    private func moveToCorner() {
        guard let area = NSScreen.main?.visibleFrame else { return }
        panel.setFrameOrigin(NSPoint(x: area.maxX - panel.frame.width - 16, y: area.maxY - panel.frame.height - 12))
    }

    // MARK: Menu

    func menuNeedsUpdate(_ menu: NSMenu) {
        menu.removeAllItems()
        let state = player.state
        add(to: menu, state?.song?.isLiked == true ? "Remove Like  (⌃⌥L)" : "Like  (⌃⌥L)", #selector(like), isEnabled: state?.song != nil)
        add(to: menu, "Show YouTube Music", #selector(showYouTubeMusic), isEnabled: state != nil)
        add(to: menu, "On Air", #selector(toggleOnAir), isOn: state?.isOnAir == true, isEnabled: state != nil)
        menu.addItem(.separator())
        add(to: menu, "Show Widget  (⌃⌥R)", #selector(toggleVisible), isOn: isVisible)
        add(to: menu, "Portrait", #selector(togglePortrait), isOn: player.isPortrait)
        add(to: menu, "Show Cover", #selector(toggleCover), isOn: player.showsCover)
        add(to: menu, "Only When the Song Changes", #selector(toggleOnlyOnChange), isOn: showsOnlyOnChange)
        add(to: menu, "Move to Top Right Corner", #selector(resetPosition))
        menu.addItem(.separator())
        add(to: menu, "Open at Login", #selector(toggleLogin), isOn: SMAppService.mainApp.status == .enabled)
        if !failedShortcuts.isEmpty { add(to: menu, "Shortcut used by another app: \(failedShortcuts.joined(separator: ", "))", nil, isEnabled: false) }
        add(to: menu, "Quit", #selector(quit))
    }

    private func add(to menu: NSMenu, _ title: String, _ action: Selector?, isOn: Bool = false, isEnabled: Bool = true) {
        let item = NSMenuItem(title: title, action: isEnabled ? action : nil, keyEquivalent: "")
        item.target = self
        item.state = isOn ? .on : .off
        menu.addItem(item)
    }

    @objc private func like() {
        guard player.state?.song != nil else { return }
        player.send("toggle-like")
        // Confirms the like when the widget is hidden
        if !panel.isVisible || hideTimer?.isValid == true { showBriefly() }
    }

    @objc private func toggleOnAir() { player.send("on-air", isEnabled: player.state?.isOnAir != true) }

    @objc private func toggleVisible() {
        isVisible.toggle()
        if !isVisible { hide() } else if showsOnlyOnChange { showBriefly() } else { show() }
    }

    @objc private func togglePortrait() { player.isPortrait.toggle() }

    @objc private func toggleCover() { player.showsCover.toggle() }

    @objc private func showYouTubeMusic() { player.showYouTubeMusic() }

    @objc private func toggleOnlyOnChange() {
        showsOnlyOnChange.toggle()
        isVisible = true
        if showsOnlyOnChange { showBriefly() } else { show() }
    }

    @objc private func resetPosition() {
        moveToCorner()
        if !panel.isVisible { showBriefly() }
    }

    @objc private func toggleLogin() {
        do {
            if SMAppService.mainApp.status == .enabled { try SMAppService.mainApp.unregister() } else { try SMAppService.mainApp.register() }
        } catch {
            NSAlert(error: error).runModal()
        }
    }

    @objc private func quit() { NSApp.terminate(nil) }

    // MARK: Shortcuts that work in every app

    private func registerShortcut(id: UInt32, keyCode: Int, name: String) {
        if id == 1 {
            var eventType = EventTypeSpec(eventClass: OSType(kEventClassKeyboard), eventKind: UInt32(kEventHotKeyPressed))
            InstallEventHandler(GetApplicationEventTarget(), { _, event, _ in
                var hotKey = EventHotKeyID()
                GetEventParameter(event, EventParamName(kEventParamDirectObject), EventParamType(typeEventHotKeyID), nil, MemoryLayout<EventHotKeyID>.size, nil, &hotKey)
                let pressedId = hotKey.id
                MainActor.assumeIsolated {
                    guard let app = NSApp.delegate as? WidgetApp else { return }
                    if pressedId == 1 { app.like() } else { app.toggleVisible() }
                }
                return noErr
            }, 1, &eventType, nil, nil)
        }
        var reference: EventHotKeyRef?
        let status = RegisterEventHotKey(UInt32(keyCode), UInt32(controlKey | optionKey), EventHotKeyID(signature: 0x52414449, id: id), GetApplicationEventTarget(), 0, &reference)
        if status != noErr { failedShortcuts.append(name) }
    }
}

MainActor.assumeIsolated {
    let app = NSApplication.shared
    let delegate = WidgetApp()
    app.delegate = delegate
    app.setActivationPolicy(.accessory)
    withExtendedLifetime(delegate) { app.run() }
}
