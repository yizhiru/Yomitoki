import PDFKit
import SwiftUI

/// PDFKit owns page geometry, continuous scrolling, zoom and native text selection.
struct OriginalPDFView: NSViewRepresentable {
    let url: URL
    let page: Int
    let pages: [String]
    let actions: ReadingSelectionActions
    var singleClickLookupEnabled = false
    var onTap: (Int) -> NSRange? = { _ in nil }
    let onPage: (Int) -> Void
    let onSelection: (NSRange?) -> Void
    let onFailure: () -> Void

    final class View: PDFView {
        var source: URL?
        var requestedPage: Int?
        var pages: [String] = []
        let toolbar = ReadingSelectionToolbar()
        private var mappedRange: NSRange?
        var onPage: ((Int) -> Void)?
        var onSelection: ((NSRange?) -> Void)?
        var updating = false
        var singleClickLookupEnabled = false
        var onTap: ((Int) -> NSRange?)?
        private var releasePoint: NSPoint?
        private var clickTimer: Timer?
        private var monitor: Any?

        func observeNavigation() {
            let center = NotificationCenter.default
            center.addObserver(self, selector: #selector(pageChanged), name: .PDFViewPageChanged, object: self)
            center.addObserver(self, selector: #selector(selectionChanged), name: .PDFViewSelectionChanged, object: self)
            center.addObserver(self, selector: #selector(dismissToolbar), name: .PDFViewScaleChanged, object: self)
            center.addObserver(self, selector: #selector(windowResignedKey(_:)), name: NSWindow.didResignKeyNotification, object: nil)
            monitor = NSEvent.addLocalMonitorForEvents(matching: [.keyDown, .leftMouseDown, .rightMouseDown, .leftMouseUp, .mouseMoved, .scrollWheel]) { [weak self] event in
                guard let self, let window = self.window else { return event }
                if [.leftMouseDown, .rightMouseDown].contains(event.type), event.window !== self.toolbar.panel {
                    self.dismissToolbar()
                }
                guard event.window === window, window.attachedSheet == nil else { return event }
                let point = self.convert(event.locationInWindow, from: nil)
                switch event.type {
                case .leftMouseDown:
                    self.clickTimer?.invalidate()
                    if self.singleClickLookupEnabled, self.visibleRect.contains(point),
                       let hit = window.contentView?.hitTest(event.locationInWindow), hit.isDescendant(of: self) {
                        self.trackLookup(from: point, window: window, clickCount: event.clickCount)
                    }
                case .leftMouseUp:
                    self.releasePoint = point
                    if self.toolbar.isIdle, self.visibleRect.contains(point) { self.scheduleToolbar() }
                case .mouseMoved:
                    if self.toolbar.isIdle, self.visibleRect.contains(point), self.mappedRange != nil,
                       self.selectionRects().contains(where: { $0.contains(point) }) { self.scheduleToolbar() }
                case .scrollWheel:
                    self.clickTimer?.invalidate()
                    self.dismissToolbar()
                case .keyDown:
                    self.clickTimer?.invalidate()
                    if event.keyCode == 53 { self.dismissToolbar() }
                default: break
                }
                guard event.type == .keyDown,
                      let responder = window.firstResponder,
                      responder === window || responder === window.contentView || (responder as? NSView)?.isDescendant(of: self) == true,
                      (responder as? NSTextView)?.isEditable != true,
                      let forward = event.readingPageForward,
                      let document = self.document, let current = self.requestedPage else { return event }
                let index = current + (forward ? 1 : -1)
                if (0..<document.pageCount).contains(index), let next = document.page(at: index) {
                    self.clearSelection()
                    self.go(to: next)
                    self.pageChanged()
                }
                return nil
            }
        }

        // PDFKit can consume mouse-up inside its own tracking loop. Commit only after release.
        private func trackLookup(from start: NSPoint, window: NSWindow, clickCount: Int) {
            releasePoint = nil
            let clickDeadline = Date().addingTimeInterval(NSEvent.doubleClickInterval)
            clickTimer = Timer.scheduledTimer(withTimeInterval: 0.05, repeats: true) { [weak self, weak window] timer in
                MainActor.assumeIsolated {
                    guard let self, let window, self.window === window, window.isVisible, window.attachedSheet == nil,
                          self.singleClickLookupEnabled else { timer.invalidate(); return }
                    guard NSEvent.pressedMouseButtons & 1 == 0 else { return }
                    let end = self.releasePoint ?? self.convert(window.mouseLocationOutsideOfEventStream, from: nil)
                    self.releasePoint = end
                    guard self.mappedRange != nil || Date() >= clickDeadline else { return }
                    timer.invalidate()
                    self.finishLookup(at: start, singleClick: clickCount == 1 && hypot(end.x - start.x, end.y - start.y) < 3)
                }
            }
        }

        func finishLookup(at point: NSPoint, singleClick: Bool) {
            guard singleClickLookupEnabled else { return }
            if let range = mappedRange {
                if toolbar.actions.selectionLevel(range) == .word { toolbar.actions.onDictionaryLookup(range) }
                return
            }
            guard singleClick, let page = page(for: point, nearest: false), let raw = page.string,
                  let index = document?.index(for: page), pages.indices.contains(index) else { return }
            let location = convert(point, to: page)
            let character = page.characterIndex(at: location)
            guard character >= 0, character < raw.utf16.count, page.characterBounds(at: character).contains(location),
                  page.annotation(at: location)?.type != "Link" else { return }
            let glyph = (raw as NSString).rangeOfComposedCharacterSequence(at: character)
            guard let range = OriginalPDFView.readingRange(glyph, raw: raw, text: pages[index]) else { return }
            if requestedPage != index { requestedPage = index; onPage?(index) }
            _ = onTap?(range.location)
        }

        func stopObserving() {
            clickTimer?.invalidate()
            dismissToolbar()
            if let monitor { NSEvent.removeMonitor(monitor) }
            monitor = nil
            NotificationCenter.default.removeObserver(self, name: .PDFViewPageChanged, object: self)
            NotificationCenter.default.removeObserver(self, name: .PDFViewSelectionChanged, object: self)
            NotificationCenter.default.removeObserver(self, name: .PDFViewScaleChanged, object: self)
            NotificationCenter.default.removeObserver(self, name: NSWindow.didResignKeyNotification, object: nil)
        }

        @objc private func windowResignedKey(_ notification: Notification) {
            if notification.object as? NSWindow === window {
                clickTimer?.invalidate()
                dismissToolbar()
            }
        }

        @objc func dismissToolbar() { toolbar.dismissActions() }

        @objc private func pageChanged() {
            guard !updating, let document, let currentPage else { return }
            let index = document.index(for: currentPage)
            guard index != requestedPage else { return }
            dismissToolbar()
            mappedRange = nil
            requestedPage = index
            onPage?(index)
        }

        @objc private func selectionChanged() {
            guard !updating else { return }
            dismissToolbar()
            mappedRange = nil
            guard let selection = currentSelection, selection.pages.count == 1, let page = selection.pages.first,
                  let index = document?.index(for: page), pages.indices.contains(index),
                  let raw = page.string else { onSelection?(nil); return }
            let count = selection.numberOfTextRanges(on: page)
            guard count > 0 else { onSelection?(nil); return }
            var span = selection.range(at: 0, on: page)
            for i in 1..<count { span = NSUnionRange(span, selection.range(at: i, on: page)) }
            // Multi-line selections can contain several PDFKit runs. Only act on a contiguous passage.
            if count > 1 {
                guard let slice = Range(span, in: raw),
                      raw[slice].filter({ !$0.isWhitespace }) == selection.string?.filter({ !$0.isWhitespace }) else {
                    onSelection?(nil)
                    return
                }
            }
            guard let range = OriginalPDFView.readingRange(span, raw: raw, text: pages[index]) else {
                onSelection?(nil)
                return
            }
            if requestedPage != index {
                requestedPage = index
                onPage?(index)
            }
            mappedRange = range
            onSelection?(range)
            scheduleToolbar()
        }

        private func selectionRects() -> [NSRect] {
            guard let selection = currentSelection, let page = selection.pages.first else { return [] }
            return selection.selectionsByLine().map { convert($0.bounds(for: page), from: page) }
        }

        override func menu(for event: NSEvent) -> NSMenu? {
            let menu = super.menu(for: event) ?? NSMenu()
            let point = convert(event.locationInWindow, from: nil)
            if selectionRects().contains(where: { $0.contains(point) }),
               let range = mappedRange, let index = requestedPage, pages.indices.contains(index),
               let selected = Range(range, in: pages[index]) {
                toolbar.addReadingCorrection(to: menu, range: range, surface: String(pages[index][selected]))
            }
            return menu
        }

        private func scheduleToolbar() {
            guard let range = mappedRange, let index = requestedPage, pages.indices.contains(index),
                  let selected = Range(range, in: pages[index]) else { return }
            let surface = String(pages[index][selected])
            guard surface.rangeOfCharacter(from: .letters) != nil else { return }
            toolbar.schedule(range, in: self) { [weak self] in
                guard let self, self.requestedPage == index, self.mappedRange == range else { return nil }
                return self.selectionRects().reduce(NSRect.null) { $0.union($1.intersection(self.visibleRect)) }
            }
        }

        func resetSelection() {
            clickTimer?.invalidate()
            mappedRange = nil
            dismissToolbar()
        }
    }

    // Import only changes whitespace. Match UTF-16 positions even when a word occurs several times.
    static func readingRange(_ range: NSRange, raw: String, text: String) -> NSRange? {
        guard let selected = Range(range, in: raw) else { return nil }
        let before = raw[..<selected.lowerBound].filter { !$0.isWhitespace }.utf16.count
        let value = raw[selected].filter { !$0.isWhitespace }
        guard !value.isEmpty else { return nil }
        let end = before + value.utf16.count
        var ordinal = 0, offset = 0, start: Int?
        for char in text {
            let length = char.utf16.count
            defer { offset += length }
            if char.isWhitespace { continue }
            if ordinal == before { start = offset }
            ordinal += length
            if ordinal >= end, let start {
                let result = NSRange(location: start, length: offset + length - start)
                return (text as NSString).substring(with: result).filter { !$0.isWhitespace } == value ? result : nil
            }
        }
        return nil
    }

    func makeNSView(context: Context) -> View {
        let view = View()
        view.displayMode = .singlePageContinuous
        view.displayDirection = .vertical
        view.displaysPageBreaks = true
        view.autoScales = true
        view.setAccessibilityLabel("PDF 原页")
        view.observeNavigation()
        return view
    }

    func updateNSView(_ view: View, context: Context) {
        view.updating = true
        defer { view.updating = false }
        view.onPage = onPage
        view.onSelection = onSelection
        view.singleClickLookupEnabled = singleClickLookupEnabled
        view.onTap = onTap
        view.pages = pages
        view.toolbar.actions = actions
        if view.source != url {
            view.resetSelection()
            view.source = url
            view.requestedPage = nil
            view.document = PDFDocument(url: url)
            guard view.document?.isLocked == false, view.document?.pageCount ?? 0 > 0 else {
                DispatchQueue.main.async(execute: onFailure)
                return
            }
        }
        if view.requestedPage != page, let target = view.document?.page(at: page) {
            view.resetSelection()
            view.requestedPage = page
            view.go(to: target)
        }
    }

    static func dismantleNSView(_ view: View, coordinator: ()) { view.stopObserving() }
}
