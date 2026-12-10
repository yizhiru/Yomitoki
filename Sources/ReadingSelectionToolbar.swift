import AppKit

final class SelectionActionsPanel: NSPanel {
    override var canBecomeKey: Bool { false }
    override var canBecomeMain: Bool { false }
}

struct ReadingSelectionActions {
    var onDictionaryLookup: (NSRange) -> Void = { _ in }
    var selectionLevel: (NSRange) -> ReadingSelection.Level? = { _ in nil }
    var onSpeech: (NSRange) -> Void = { _ in }
    var onModelChat: (NSRange) -> Void = { _ in }
    var onEditReading: ((NSRange) -> Void)?
}

@MainActor final class ReadingSelectionToolbar: NSObject {
    var actions = ReadingSelectionActions()
    private(set) var panel: SelectionActionsPanel?
    private var actionRange: NSRange?
    private var pendingActions: DispatchWorkItem?
    var isIdle: Bool { panel == nil && pendingActions == nil }

    func schedule(_ range: NSRange, in view: NSView, anchor: @escaping () -> NSRect?) {
        dismissActions()
        let work = DispatchWorkItem { [weak self, weak view] in
            guard let self else { return }
            self.pendingActions = nil
            guard let view, let window = view.window, window.isVisible, window.attachedSheet == nil,
                  let bounds = anchor() else { return }
            let rect = bounds.intersection(view.visibleRect)
            guard !rect.isNull, !rect.isEmpty else { return }
            let screenRect = window.convertToScreen(view.convert(rect, to: nil))
            let frame = window.screen?.visibleFrame ?? screenRect.insetBy(dx: -400, dy: -200)
            var buttons = (self.actions.selectionLevel(range)?.actions ?? []).map { self.button(for: $0) }
            buttons.append(self.button("朗读", symbol: "speaker.wave.2", action: #selector(self.speakSelection)))
            let stack = NSStackView(views: buttons)
            stack.orientation = .horizontal
            stack.alignment = .centerY
            stack.spacing = 4
            let panelWidth = stack.fittingSize.width + 12
            let panel = SelectionActionsPanel(contentRect: NSRect(x: 0, y: 0, width: panelWidth, height: 44),
                styleMask: [.borderless, .nonactivatingPanel], backing: .buffered, defer: false)
            panel.becomesKeyOnlyIfNeeded = true
            panel.isFloatingPanel = true
            panel.hidesOnDeactivate = true
            panel.isReleasedWhenClosed = false
            panel.hasShadow = true
            panel.isOpaque = false
            panel.backgroundColor = .clear
            panel.level = .floating
            let background = NSVisualEffectView(frame: panel.contentView!.bounds)
            background.material = .popover
            background.state = .active
            background.wantsLayer = true
            background.layer?.cornerRadius = 10
            background.layer?.masksToBounds = true
            stack.translatesAutoresizingMaskIntoConstraints = false
            background.addSubview(stack)
            NSLayoutConstraint.activate([
                stack.centerXAnchor.constraint(equalTo: background.centerXAnchor),
                stack.centerYAnchor.constraint(equalTo: background.centerYAnchor)
            ])
            panel.contentView = background
            let x = min(max(frame.minX + 8, screenRect.midX - panelWidth / 2), frame.maxX - panelWidth - 8)
            let above = screenRect.maxY + 8
            let y = above + 44 <= frame.maxY - 8 ? above : max(frame.minY + 8, screenRect.minY - 52)
            panel.setFrameOrigin(NSPoint(x: x, y: y))
            self.panel = panel
            self.actionRange = range
            window.addChildWindow(panel, ordered: .above)
            panel.orderFront(nil) // Never make the toolbar key: ⌘C stays with the reader.
        }
        pendingActions = work
        DispatchQueue.main.asyncAfter(deadline: .now() + 0.18, execute: work)
    }

    private func button(_ title: String, symbol: String, action: Selector) -> NSButton {
        let button = NSButton(title: title, target: self, action: action)
        button.image = NSImage(systemSymbolName: symbol, accessibilityDescription: nil)
        button.imagePosition = .imageOnly
        button.toolTip = title
        button.font = .systemFont(ofSize: 14, weight: .semibold)
        button.isBordered = false
        button.contentTintColor = AppTheme.accentColor
        NSLayoutConstraint.activate([
            button.widthAnchor.constraint(equalToConstant: 34),
            button.heightAnchor.constraint(equalToConstant: 34)
        ])
        button.setAccessibilityLabel(title)
        return button
    }
    func button(for action: ReadingSelection.Action) -> NSButton {
        let selector: Selector
        switch action {
        case .dictionary: selector = #selector(defineSelection)
        case .modelChat: selector = #selector(startModelChat)
        }
        return button(action.title, symbol: action.symbol, action: selector)
    }

    private func permits(_ action: ReadingSelection.Action, at range: NSRange) -> Bool {
        actions.selectionLevel(range)?.actions.contains(action) == true
    }

    @objc private func speakSelection() {
        guard let range = actionRange else { return }
        dismissActions()
        actions.onSpeech(range)
    }
    func addReadingCorrection(to menu: NSMenu, range: NSRange, surface: String) {
        guard actions.onEditReading != nil, range.length <= 80,
              surface.range(of: #"\p{Han}"#, options: .regularExpression) != nil,
              surface.range(of: #"[\s。！？、]"#, options: .regularExpression) == nil else { return }
        let item = NSMenuItem(title: "校正读音", action: #selector(editReading(_:)), keyEquivalent: "")
        item.target = self
        item.representedObject = NSValue(range: range)
        if !menu.items.isEmpty { menu.insertItem(.separator(), at: 0) }
        menu.insertItem(item, at: 0)
    }

    @objc private func editReading(_ sender: NSMenuItem) {
        guard let range = (sender.representedObject as? NSValue)?.rangeValue else { return }
        dismissActions()
        actions.onEditReading?(range)
    }
    @objc private func defineSelection() {
        guard let range = actionRange, permits(.dictionary, at: range) else { return }
        dismissActions()
        actions.onDictionaryLookup(range)
    }
    @objc private func startModelChat() {
        guard let range = actionRange, permits(.modelChat, at: range) else { return }
        dismissActions()
        actions.onModelChat(range)
    }
    func dismissActions() {
        pendingActions?.cancel()
        pendingActions = nil
        if let panel {
            panel.parent?.removeChildWindow(panel)
            panel.close()
        }
        panel = nil
        actionRange = nil
    }
}
