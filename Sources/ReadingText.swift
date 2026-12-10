import AppKit
import SwiftUI

extension NSEvent {
    var readingPageForward: Bool? {
        guard modifierFlags.intersection([.shift, .control, .option, .command]).isEmpty else { return nil }
        switch keyCode {
        case 123: return false
        case 124: return true
        default: return nil
        }
    }
}

/// Keeps native selection, dragging, contextual menus, and copy behavior intact.
final class ReadingTextView: NSTextView {
    static let kanaAttribute = NSAttributedString.Key("ReadingKana")
    static let kanaStart = NSAttributedString.Key("ReadingKanaStart")
    var sourceOffset = 0
    var showsKana = false

    override func draw(_ dirtyRect: NSRect) {
        guard showsKana else { super.draw(dirtyRect); return }
        NSGraphicsContext.saveGraphicsState()
        super.draw(dirtyRect)
        NSGraphicsContext.restoreGraphicsState()
        guard let storage = textStorage, let layout = layoutManager, let container = textContainer,
              storage.length > 0 else { return }
        let origin = textContainerOrigin
        let drawingBounds = dirtyRect.offsetBy(dx: -origin.x, dy: -origin.y)
        let glyphs = layout.glyphRange(forBoundingRect: NSRect(
            x: 0, y: max(0, drawingBounds.minY),
            width: container.size.width, height: max(1, drawingBounds.height + textContainerInset.height)
        ), in: container)
        let visible = layout.characterRange(forGlyphRange: glyphs, actualGlyphRange: nil)
        storage.enumerateAttribute(Self.kanaStart, in: visible, options: [.longestEffectiveRangeNotRequired]) { value, range, _ in
            guard let start = value as? Int, start >= sourceOffset else { return }
            var range = range
            _ = storage.attribute(Self.kanaStart, at: range.location, effectiveRange: &range)
            guard let kana = storage.attribute(Self.kanaAttribute, at: range.location, effectiveRange: nil) as? String else { return }
            let glyphRange = layout.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
            var line = NSRange()
            _ = layout.lineFragmentRect(forGlyphAt: glyphRange.location, effectiveRange: &line)
            let bounds = layout.boundingRect(forGlyphRange: NSIntersectionRange(glyphRange, line), in: container)
            let baseSize = (storage.attribute(.font, at: range.location, effectiveRange: nil) as? NSFont)?.pointSize ?? 26
            let reading = kana as NSString
            var attributes: [NSAttributedString.Key: Any] = [.font: NSFont.systemFont(ofSize: baseSize * 0.47),
                                                              .foregroundColor: AppTheme.accentColor]
            let naturalWidth = reading.size(withAttributes: attributes).width
            if naturalWidth > bounds.width, bounds.width > 0 {
                attributes[.font] = NSFont.systemFont(ofSize: baseSize * 0.47 * bounds.width / naturalWidth)
            }
            let size = reading.size(withAttributes: attributes)
            reading.draw(at: NSPoint(x: origin.x + bounds.midX - size.width / 2,
                                     y: origin.y + bounds.minY - size.height), withAttributes: attributes)
        }
    }

    var onSelectionBegan: () -> Void = {}
    var onSelectionEnded: () -> Void = {}
    var onSingleClick: (NSPoint) -> Void = { _ in }
    var onSelectionHover: (NSPoint) -> Void = { _ in }
    var onPageTurn: ((Bool) -> Void)?
    private(set) var trackingSelection = false
    private var selectionTrackingArea: NSTrackingArea?

    override func updateTrackingAreas() {
        super.updateTrackingAreas()
        if let selectionTrackingArea { removeTrackingArea(selectionTrackingArea) }
        let area = NSTrackingArea(rect: .zero, options: [.mouseMoved, .activeInKeyWindow, .inVisibleRect],
                                  owner: self, userInfo: nil)
        addTrackingArea(area)
        selectionTrackingArea = area
    }

    override func mouseMoved(with event: NSEvent) {
        super.mouseMoved(with: event)
        onSelectionHover(convert(event.locationInWindow, from: nil))
    }

    override func mouseDown(with event: NSEvent) {
        onSelectionBegan()
        trackingSelection = true
        var dragged = false
        let start = event.locationInWindow
        let monitor = NSEvent.addLocalMonitorForEvents(matching: .leftMouseDragged) { drag in
            if hypot(drag.locationInWindow.x - start.x, drag.locationInWindow.y - start.y) >= 3 { dragged = true }
            return drag
        }
        super.mouseDown(with: event)
        if let monitor { NSEvent.removeMonitor(monitor) }
        trackingSelection = false
        if event.clickCount == 1, selectedRange().length == 0, !dragged {
            onSingleClick(convert(event.locationInWindow, from: nil))
        }
        onSelectionEnded()
    }

    override func keyDown(with event: NSEvent) {
        if let onPageTurn, let forward = event.readingPageForward {
            onPageTurn(forward)
            return
        }
        super.keyDown(with: event)
    }

}

struct ReadingPagination: Equatable {
    let revision: UUID
    let index: Int
    let count: Int
    let previousOffset: Int?
    let nextOffset: Int?
}

struct ReadingText: NSViewRepresentable {
    let bodyText: String
    let revision: UUID
    let selection: NSRange?
    let fontSize: CGFloat
    let singleClickLookupEnabled: Bool
    let onTap: (Int) -> NSRange?
    let onSelectionChange: (NSRange?, Bool) -> Void
    let actions: ReadingSelectionActions
    var searchHighlight: NSRange?
    var pageSize: CGSize?
    var readingOffset = 0
    var onPagination: ((ReadingPagination) -> Void)?
    var onPageTurn: ((Bool) -> Void)?
    var onReadingProgress: ((Int, UUID) -> Void)?

    var annotations: [ReadingAnnotation] = []
    var epubHighlights: [NSRange] = []
    var markdown: [MarkdownBlock]?
    var horizontalInset: CGFloat = 4

    final class RubyLineBreaks: NSObject, NSLayoutManagerDelegate {
        static let shared = RubyLineBreaks()
        func layoutManager(_ layoutManager: NSLayoutManager, shouldBreakLineByWordBeforeCharacterAt index: Int) -> Bool {
            guard let storage = layoutManager.textStorage, index < storage.length,
                  let group = storage.attribute(ReadingTextView.kanaStart, at: index, effectiveRange: nil) as? Int,
                  index > 0 else { return true }
            return storage.attribute(ReadingTextView.kanaStart, at: index-1, effectiveRange: nil) as? Int != group
        }
    }

    static func pageStarts(for text: NSAttributedString, size: CGSize, verticalInset: CGFloat = 12) -> [Int] {
        let storage = NSTextStorage(attributedString: text)
        let layout = NSLayoutManager()
        let container = NSTextContainer(containerSize: CGSize(width: max(11, size.width - 8),
                                                              height: .greatestFiniteMagnitude))
        layout.addTextContainer(container)
        layout.delegate = RubyLineBreaks.shared
        storage.addLayoutManager(layout)
        let glyphs = layout.glyphRange(for: container)
        var starts = [0]
        var pageTop: CGFloat = 0
        layout.enumerateLineFragments(forGlyphRange: glyphs) { rect, _, _, line, _ in
            guard line.location > 0, rect.maxY - pageTop > max(1, size.height - 2 * verticalInset) else { return }
            let offset = layout.characterRange(forGlyphRange: line, actualGlyphRange: nil).location
            guard offset > (starts.last ?? 0), offset < text.length else { return }
            starts.append(offset)
            pageTop = rect.minY
        }
        return starts
    }

    @MainActor final class Coordinator: NSObject, NSTextViewDelegate {
        var onTap: (Int) -> NSRange? = { _ in nil }
        var onSelectionChange: (NSRange?, Bool) -> Void = { _, _ in }
        let toolbar = ReadingSelectionToolbar()
        var updating = false
        var revision: UUID?
        var fontSize: CGFloat = 0
        var selection: NSRange?
        var searchMatch: NSRange?
        var pageSize: CGSize?
        var pageStarts = [0]
        var visibleRange: NSRange?
        var pagination: ReadingPagination?
        var attributedText = NSAttributedString()
        var annotations: [ReadingAnnotation] = []
        var epubHighlights: [NSRange] = []
        var requestedReadingOffset: Int?
        var appliedReadingOffset: Int?
        var onReadingProgress: ((Int, UUID) -> Void)?
        var singleClickLookupEnabled = false
        private weak var textView: ReadingTextView?
        private var mouseMonitor: Any?
        private var observers: [NSObjectProtocol] = []

        func textViewDidChangeSelection(_ notification: Notification) {
            guard !updating, let view = notification.object as? ReadingTextView else { return }
            selectionChanged(in: view, showActions: !view.trackingSelection && NSEvent.pressedMouseButtons == 0)
        }

        func selectionChanged(in view: ReadingTextView, showActions: Bool) {
            toolbar.dismissActions()
            let range = view.selectedRange()
            guard range.length > 0, let selected = Range(range, in: view.string) else {
                onSelectionChange(nil, false)
                return
            }
            let text = view.string[selected]
            let hasLetters = text.unicodeScalars.contains { CharacterSet.letters.contains($0) }
            let canQuote = !text.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty
            onSelectionChange(canQuote ? range : nil, hasLetters)
            if showActions, hasLetters { scheduleActions(range, in: view) }
        }

        func singleClick(at point: NSPoint, in view: ReadingTextView) {
            guard singleClickLookupEnabled, let index = character(at: point, in: view) else { return }
            _ = onTap(index)
        }

        private func character(at point: NSPoint, in view: ReadingTextView) -> Int? {
            guard view.visibleRect.contains(point), let layout = view.layoutManager,
                  let container = view.textContainer else { return nil }
            let local = NSPoint(x: point.x - view.textContainerOrigin.x, y: point.y - view.textContainerOrigin.y)
            let index = layout.characterIndex(for: local, in: container, fractionOfDistanceBetweenInsertionPoints: nil)
            guard index < view.string.utf16.count else { return nil }
            let glyphs = layout.glyphRange(forCharacterRange: NSRange(location: index, length: 1), actualCharacterRange: nil)
            return layout.boundingRect(forGlyphRange: glyphs, in: container).contains(local) ? index : nil
        }

        func observeSelection(in view: ReadingTextView, scroll: NSScrollView) {
            textView = view
            view.onSelectionBegan = { [weak self] in self?.toolbar.dismissActions() }
            view.onSingleClick = { [weak self, weak view] point in
                if let view { self?.singleClick(at: point, in: view) }
            }
            view.onSelectionEnded = { [weak self, weak view] in
                guard let self, let view else { return }
                self.selectionChanged(in: view, showActions: true)
                let local = view.selectedRange()
                let source = NSRange(location: local.location + view.sourceOffset, length: local.length)
                if self.singleClickLookupEnabled, local.length > 0, self.toolbar.actions.selectionLevel(source) == .word {
                    self.toolbar.actions.onDictionaryLookup(source)
                }
            }
            view.onSelectionHover = { [weak self, weak view] point in
                if let view { self?.restoreActions(at: point, in: view) }
            }
            mouseMonitor = NSEvent.addLocalMonitorForEvents(matching: [.leftMouseDown, .rightMouseDown, .keyDown]) { [weak self] event in
                guard let self else { return event }
                if event.type == .keyDown {
                    if event.keyCode == 53 { self.toolbar.dismissActions() }
                    if let view = self.textView, let window = view.window, event.window === window,
                       window.attachedSheet == nil, let responder = window.firstResponder,
                       responder === window || responder === window.contentView,
                       let turn = view.onPageTurn, let forward = event.readingPageForward {
                        turn(forward)
                        return nil
                    }
                } else if event.window !== self.toolbar.panel {
                    self.toolbar.dismissActions()
                }
                return event
            }
            scroll.contentView.postsBoundsChangedNotifications = true
            observers.append(NotificationCenter.default.addObserver(forName: NSView.boundsDidChangeNotification,
                object: scroll.contentView, queue: .main) { [weak self, weak scroll] _ in
                    MainActor.assumeIsolated {
                        self?.toolbar.dismissActions()
                        if let scroll { self?.recordScroll(in: scroll) }
                    }
                })
            observers.append(NotificationCenter.default.addObserver(forName: NSWindow.didResignKeyNotification,
                object: nil, queue: .main) { [weak self] notification in
                    MainActor.assumeIsolated {
                        if let window = notification.object as? NSWindow, window === self?.textView?.window {
                            self?.toolbar.dismissActions()
                        }
                    }
                })
        }

        func restoreActions(at point: NSPoint, in view: ReadingTextView) {
            let range = view.selectedRange()
            guard toolbar.isIdle, !view.trackingSelection, range.length > 0,
                  let index = character(at: point, in: view), NSLocationInRange(index, range) else { return }
            scheduleActions(range, in: view)
        }

        private func recordScroll(in scroll: NSScrollView) {
            guard !updating, pageSize == nil, let revision, let view = textView,
                  let layout = view.layoutManager, let container = view.textContainer,
                  let onReadingProgress else { return }
            let top = scroll.documentVisibleRect.minY - view.textContainerOrigin.y
            let offset = top <= 0 ? 0 : layout.characterIndex(
                for: NSPoint(x: container.lineFragmentPadding, y: top), in: container,
                fractionOfDistanceBetweenInsertionPoints: nil)
            guard offset != appliedReadingOffset else { return }
            appliedReadingOffset = offset
            onReadingProgress(offset, revision)
        }

        func restoreScroll(_ offset: Int, in scroll: NSScrollView, view: ReadingTextView) {
            appliedReadingOffset = offset
            let clip = scroll.contentView
            guard offset > 0, let layout = view.layoutManager, let container = view.textContainer,
                  let length = view.textStorage?.length, length > 0 else {
                clip.scroll(to: NSPoint(x: clip.bounds.minX, y: 0))
                scroll.reflectScrolledClipView(clip)
                return
            }
            layout.ensureLayout(for: container)
            let character = min(offset, length - 1)
            let glyph = layout.glyphIndexForCharacter(at: character)
            let line = layout.lineFragmentRect(forGlyphAt: glyph, effectiveRange: nil)
            // Ensure the text view has sized itself before moving the clip view to this line.
            view.scrollRangeToVisible(NSRange(location: character, length: 1))
            let top = line.minY + (view.showsKana ? 0 : view.textContainerOrigin.y)
            let bounds = clip.constrainBoundsRect(NSRect(
                origin: NSPoint(x: clip.bounds.minX, y: top),
                size: clip.bounds.size))
            clip.scroll(to: bounds.origin)
            scroll.reflectScrolledClipView(clip)
        }

        func textView(_ textView: NSTextView, menu: NSMenu, for event: NSEvent, at charIndex: Int) -> NSMenu? {
            guard let view = textView as? ReadingTextView else { return menu }
            let range = view.selectedRange()
            if NSLocationInRange(charIndex, range), let selected = Range(range, in: view.string) {
                let source = NSRange(location: range.location + view.sourceOffset, length: range.length)
                toolbar.addReadingCorrection(to: menu, range: source, surface: String(view.string[selected]))
            }
            return menu
        }

        private func scheduleActions(_ range: NSRange, in view: ReadingTextView) {
            let source = NSRange(location: range.location + view.sourceOffset, length: range.length)
            toolbar.schedule(source, in: view) { [weak view] in
                guard let view, view.selectedRange() == range,
                      let layout = view.layoutManager, let container = view.textContainer else { return nil }
                let glyphs = layout.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
                return layout.boundingRect(forGlyphRange: glyphs, in: container)
                    .offsetBy(dx: view.textContainerOrigin.x, dy: view.textContainerOrigin.y)
            }
        }

        func stopObserving() {
            toolbar.dismissActions()
            if let mouseMonitor { NSEvent.removeMonitor(mouseMonitor) }
            observers.forEach { NotificationCenter.default.removeObserver($0) }
            observers = []
            mouseMonitor = nil
        }
    }

    func makeCoordinator() -> Coordinator { Coordinator() }
    func makeNSView(context: Context) -> NSScrollView {
        let scroll = NSScrollView()
        scroll.hasVerticalScroller = pageSize == nil
        scroll.autohidesScrollers = true
        scroll.drawsBackground = false
        let view = ReadingTextView(frame: scroll.contentView.bounds)
        view.isEditable = false
        view.isSelectable = true
        view.linkTextAttributes = [.foregroundColor: AppTheme.accentColor, .underlineStyle: NSUnderlineStyle.single.rawValue]
        view.drawsBackground = false
        view.isVerticallyResizable = true
        view.isHorizontallyResizable = false
        view.autoresizingMask = [.width]
        view.minSize = .zero
        view.maxSize = NSSize(width: CGFloat.greatestFiniteMagnitude, height: CGFloat.greatestFiniteMagnitude)
        view.textContainer?.containerSize = NSSize(width: scroll.contentSize.width, height: CGFloat.greatestFiniteMagnitude)
        view.textContainer?.widthTracksTextView = true
        view.textContainerInset = NSSize(width: 4, height: 12)
        view.delegate = context.coordinator
        view.layoutManager?.delegate = RubyLineBreaks.shared
        view.setAccessibilityLabel("日语正文，双击或拖选文字后可复制、查释义或与大模型对话")
        scroll.documentView = view
        context.coordinator.observeSelection(in: view, scroll: scroll)
        return scroll
    }
    static func dismantleNSView(_ nsView: NSScrollView, coordinator: Coordinator) { coordinator.stopObserving() }

    private func styleMarkdown(_ blocks: [MarkdownBlock], in text: NSMutableAttributedString,
                               base: NSFont, paragraph: NSParagraphStyle) {
        for block in blocks {
            guard block.start >= 0, block.end > block.start, block.end <= text.length else { continue }
            let range = NSRange(location: block.start, length: block.end - block.start)
            let style = paragraph.mutableCopy() as! NSMutableParagraphStyle
            var font = base
            switch block.kind {
            case "heading":
                let scale: CGFloat = block.depth == 1 ? 1.46 : block.depth == 2 ? 1.22 : 1.08
                font = .systemFont(ofSize: round(base.pointSize * scale), weight: .semibold)
                style.lineSpacing = max(3, paragraph.lineSpacing)
            case "quote":
                style.headIndent = 16
                style.firstLineHeadIndent = 16
                text.addAttribute(.foregroundColor, value: AppTheme.markdownSecondaryColor, range: range)
            case "list":
                style.firstLineHeadIndent = CGFloat(min(max(block.depth, 0), 4)) * 16
                style.headIndent = style.firstLineHeadIndent + base.pointSize
            case "code", "table", "tableHeading":
                font = .monospacedSystemFont(ofSize: max(14, base.pointSize * 0.82),
                                           weight: block.kind == "tableHeading" ? .semibold : .regular)
                style.lineSpacing = max(3, paragraph.lineSpacing)
                text.addAttribute(.backgroundColor, value: AppTheme.markdownCodeColor, range: range)
                style.headIndent = 8
                style.firstLineHeadIndent = 8
            case "rule":
                text.addAttribute(.foregroundColor, value: AppTheme.markdownSecondaryColor, range: range)
                font = .systemFont(ofSize: max(14, base.pointSize * 0.75))
            default:
                break
            }
            text.addAttributes([.font: font, .paragraphStyle: style], range: range)
            for span in block.spans {
                guard span.start >= 0, span.end > span.start, span.end <= range.length else { continue }
                let inline = NSRange(location: block.start + span.start, length: span.end - span.start)
                var displayFont = font
                if span.traits.contains("code") {
                    displayFont = .monospacedSystemFont(ofSize: font.pointSize * 0.88, weight: .regular)
                    text.addAttribute(.backgroundColor, value: AppTheme.markdownCodeColor, range: inline)
                }
                if span.traits.contains("strong") { displayFont = NSFontManager.shared.convert(displayFont, toHaveTrait: .boldFontMask) }
                if span.traits.contains("em") {
                    let italic = NSFontManager.shared.convert(displayFont, toHaveTrait: .italicFontMask)
                    if italic == displayFont { text.addAttribute(.obliqueness, value: 0.15, range: inline) }
                    displayFont = italic
                }
                if span.traits.contains("del") { text.addAttribute(.strikethroughStyle, value: NSUnderlineStyle.single.rawValue, range: inline) }
                if span.traits.contains("image") { text.addAttribute(.foregroundColor, value: AppTheme.markdownSecondaryColor, range: inline) }
                if let href = span.href, let url = URL(string: href), ["https", "http"].contains(url.scheme) {
                    text.addAttribute(.link, value: url, range: inline)
                }
                text.addAttribute(.font, value: displayFont, range: inline)
            }
        }
    }

    func updateNSView(_ scroll: NSScrollView, context: Context) {
        guard let view = scroll.documentView as? ReadingTextView, let storage = view.textStorage else { return }
        let coordinator = context.coordinator
        coordinator.updating = true
        coordinator.onReadingProgress = onReadingProgress
        defer { coordinator.updating = false }
        let newPage = coordinator.revision != revision
        let newText = newPage || coordinator.fontSize != fontSize || coordinator.annotations != annotations
            || coordinator.epubHighlights != epubHighlights
        let kanaSpace = annotations.contains { !$0.kana.isEmpty } ? ceil(fontSize * 0.65) : 0
        let verticalInset = max(12, kanaSpace)
        view.showsKana = kanaSpace > 0
        let inset = NSSize(width: horizontalInset, height: verticalInset)
        if view.textContainerInset != inset { view.textContainerInset = inset }
        if newText {
            let paragraph = NSMutableParagraphStyle()
            paragraph.lineSpacing = max(markdown == nil ? 10 : 5, kanaSpace + 3)
            paragraph.paragraphSpacing = markdown == nil ? 7 : 0
            paragraph.paragraphSpacingBefore = kanaSpace
            let font = NSFont(name: "HiraginoSans-W3", size: fontSize) ?? .systemFont(ofSize: fontSize)
            let text = NSMutableAttributedString(
                string: bodyText.isEmpty ? "此页没有可提取的文字。" : bodyText,
                attributes: [.font: font, .foregroundColor: AppTheme.textColor, .paragraphStyle: paragraph])
            if let markdown { styleMarkdown(markdown, in: text, base: font, paragraph: paragraph) }
            for annotation in annotations where annotation.coreVocabulary {
                text.addAttribute(.backgroundColor, value: AppTheme.jlptHighlightColor, range: annotation.range)
            }
            for annotation in annotations {
                if !annotation.kana.isEmpty {
                    text.addAttributes([ReadingTextView.kanaAttribute: annotation.kana, ReadingTextView.kanaStart: annotation.range.location], range: annotation.range)
                }
                if annotation.saved {
                    text.removeAttribute(.backgroundColor, range: annotation.range)
                    text.addAttributes([.underlineStyle: NSUnderlineStyle.single.rawValue,
                                        .underlineColor: AppTheme.accentColor,
                                        .foregroundColor: AppTheme.accentColor], range: annotation.range)
                }
            }
            for range in epubHighlights {
                text.addAttribute(.backgroundColor, value: AppTheme.epubHighlightColor, range: range)
            }
            coordinator.annotations = annotations
            coordinator.epubHighlights = epubHighlights
            coordinator.attributedText = text
        }
        if let pageSize, newText || coordinator.pageSize != pageSize {
            coordinator.pageStarts = Self.pageStarts(for: coordinator.attributedText, size: pageSize, verticalInset: verticalInset)
        }
        let starts = coordinator.pageStarts
        let index = pageSize == nil ? 0 : (starts.lastIndex { $0 <= readingOffset } ?? 0)
        let start = pageSize == nil ? 0 : starts[index]
        let next = pageSize != nil && index + 1 < starts.count ? starts[index + 1] : nil
        let visible = NSRange(location: start, length: (next ?? coordinator.attributedText.length) - start)
        view.sourceOffset = start
        let changedSlice = coordinator.visibleRange != visible
        coordinator.pageSize = pageSize
        coordinator.visibleRange = visible
        if let onPagination, pageSize != nil {
            let pagination = ReadingPagination(revision: revision, index: index, count: starts.count,
                previousOffset: index > 0 ? starts[index - 1] : nil, nextOffset: next)
            if pagination != coordinator.pagination {
                coordinator.pagination = pagination
                DispatchQueue.main.async { [weak coordinator] in
                    if coordinator?.pagination == pagination { onPagination(pagination) }
                }
            }
        } else { coordinator.pagination = nil }
        let sourceRange: (NSRange) -> NSRange = { NSRange(location: $0.location + start, length: $0.length) }
        let localRange: (NSRange) -> NSRange? = { range in
            guard range.location >= start, NSMaxRange(range) <= NSMaxRange(visible) else { return nil }
            return NSRange(location: range.location - start, length: range.length)
        }
        coordinator.onTap = { onTap($0 + start).flatMap(localRange) }
        coordinator.singleClickLookupEnabled = singleClickLookupEnabled
        coordinator.onSelectionChange = { range, hasLetters in
            onSelectionChange(range.map(sourceRange), hasLetters)
        }
        coordinator.toolbar.actions = actions
        view.setAccessibilityLabel(singleClickLookupEnabled
            ? "日语正文，单击自动查词，选词可查释义，句子和段落可在对话中分析，按 ⌘C 复制"
            : "日语正文，选词可查释义，句子和段落可在对话中分析，按 ⌘C 复制")
        scroll.hasVerticalScroller = pageSize == nil
        scroll.verticalScrollElasticity = pageSize == nil ? .automatic : .none
        view.onPageTurn = onPageTurn
        view.isVerticallyResizable = pageSize == nil
        if let pageSize {
            view.frame.size = pageSize
        }
        if newText || changedSlice {
            coordinator.toolbar.dismissActions()
            let previousSelection = view.selectedRange()
            let selectedRange = newPage || changedSlice ? NSRange(location: 0, length: 0) : previousSelection
            storage.setAttributedString(coordinator.attributedText.attributedSubstring(from: visible))
            if NSMaxRange(selectedRange) <= storage.length { view.setSelectedRange(selectedRange) }
            coordinator.revision = revision
            coordinator.fontSize = fontSize
            coordinator.selection = nil
            coordinator.searchMatch = nil
            if pageSize != nil, newPage || changedSlice { view.scrollToBeginningOfDocument(nil) }
            if changedSlice && !newPage && previousSelection.length > 0 {
                DispatchQueue.main.async { [weak coordinator, weak view] in
                    guard let coordinator, coordinator.revision == revision, coordinator.visibleRange == visible,
                          view?.selectedRange().length == 0 else { return }
                    coordinator.onSelectionChange(nil, false)
                }
            }
        }
        if pageSize == nil {
            let changedOffset = coordinator.requestedReadingOffset != readingOffset
            if newPage || changedOffset && coordinator.appliedReadingOffset != readingOffset {
                coordinator.restoreScroll(readingOffset, in: scroll, view: view)
            } else if newText {
                coordinator.restoreScroll(coordinator.appliedReadingOffset ?? readingOffset, in: scroll, view: view)
            }
            coordinator.requestedReadingOffset = readingOffset
        }
        let match = searchHighlight.map { NSIntersectionRange($0, visible) }
            .flatMap { $0.length > 0 ? localRange($0) : nil }
        let selection = match ?? selection.flatMap(localRange)
        if coordinator.selection != selection || coordinator.searchMatch != match {
            if let old = coordinator.selection, NSMaxRange(old) <= storage.length {
                let original = NSRange(location: visible.location + old.location, length: old.length)
                coordinator.attributedText.enumerateAttribute(.backgroundColor, in: original) { color, range, _ in
                    let local = NSRange(location: range.location - visible.location, length: range.length)
                    if let color { storage.addAttribute(.backgroundColor, value: color, range: local) }
                    else { storage.removeAttribute(.backgroundColor, range: local) }
                }
            }
            if let selection, NSMaxRange(selection) <= storage.length {
                storage.addAttribute(.backgroundColor,
                    value: match == nil ? AppTheme.selectionColor : NSColor(calibratedRed: 1, green: 0.86, blue: 0.49, alpha: 1),
                    range: selection)
            }
            coordinator.selection = selection
            coordinator.searchMatch = match
            if let match, pageSize == nil { view.scrollRangeToVisible(match) }
        }
    }
}
