import AppKit
import PDFKit
import SwiftUI

private struct InteractionFailure: Error { let message: String }
private func require(_ condition: @autoclosure () -> Bool, _ message: String) throws {
    if !condition() { throw InteractionFailure(message: message) }
}

@main struct ReadingInteractionTests {
    @MainActor static func main() throws {
        _ = NSApplication.shared
        let chapter = String(repeating: "駅まで歩いた。☕️ 明日もここで会おう。\n\n", count: 60)
        let styledChapter = NSAttributedString(string: chapter, attributes: [.font: NSFont.systemFont(ofSize: 26)])
        let smallPages = ReadingText.pageStarts(for: styledChapter, size: CGSize(width: 280, height: 240))
        let largePages = ReadingText.pageStarts(for: styledChapter, size: CGSize(width: 560, height: 480))
        try require(smallPages.count > largePages.count && largePages.count > 1, "EPUB page count follows viewport size")
        let slices = zip(smallPages, smallPages.dropFirst() + [styledChapter.length]).compactMap { start, end in
            Range(NSRange(location: start, length: end - start), in: chapter).map { String(chapter[$0]) }
        }
        try require(slices.count == smallPages.count && slices.joined() == chapter, "Screen pages preserve all Unicode text")
        let source = "雨が上がった。私は喫茶店に入った。\n\n寒い。\n\n明日は駅へ行く"
        for selected in ["雨が上がった。", "雨が上がった", "私は喫茶店に入った。", "雨が上がった。私は喫茶店に入った。", "寒い。", "明日は駅へ行く", source] {
            let range = (source as NSString).range(of: selected)
            try require(ReadingSelection.isEligible(range, in: source), "Complete sentence/paragraph must be recognized: \(selected)")
        }
        for selected in ["雨", "喫茶店", "入った", "寒い", "駅", "私は喫茶店", "が上がった。", "。", "\n\n"] {
            let range = (source as NSString).range(of: selected)
            try require(!ReadingSelection.isEligible(range, in: source), "Word/fragment must be recognized as a fragment: \(selected)")
        }
        for word in ["喫茶店", "取り出した", "食べました", "国際連合教育科学文化機関", "カフェラテ"] {
            try require(!ReadingSelection.isEligible(NSRange(location: 0, length: word.utf16.count), in: word),
                        "A standalone word must not become a paragraph because of length: \(word)")
        }
        try require(!ReadingSelection.isEligible(NSRange(location: NSNotFound, length: 10), in: source), "Invalid range stays disabled")
        try require(!ReadingSelection.isEligible(NSRange(location: 1, length: 1), in: "😀"), "Invalid Unicode boundary stays disabled")
        let levels: [(String, ReadingSelection.Level)] = [
            ("喫茶店", .word), ("入った", .word), ("私は喫茶店", .word),
            ("雨が上がった。", .sentence), ("雨が上がった", .sentence), ("寒い。", .sentence),
            ("雨が上がった。私は喫茶店に入った。", .paragraph), (source, .paragraph)
        ]
        for (selected, expected) in levels {
            try require(ReadingSelection.level(of: (source as NSString).range(of: selected), in: source) == expected,
                        "Selection level: \(selected)")
        }
        try require(ReadingSelection.level(of: NSRange(location: 0, length: 0), in: source) == nil, "Empty selection has no actions")
        try require(ReadingSelection.level(of: NSRange(location: 1, length: 1), in: "😀") == nil, "Invalid Unicode has no actions")
        let policy: [(ReadingSelection.Level, [ReadingSelection.Action], [String])] = [
            (.word, [.dictionary, .modelChat], ["词典释义", "大模型对话"]),
            (.sentence, [.modelChat], ["大模型对话"]),
            (.paragraph, [.modelChat], ["大模型对话"])
        ]
        let toolbar = ReadingSelectionToolbar()
        for (level, expectedActions, expectedTitles) in policy {
            try require(level.actions == expectedActions, "Each level has exactly the requested actions")
            let buttons = level.actions.map { toolbar.button(for: $0) }
            try require(buttons.map(\.title) == expectedTitles && buttons.allSatisfy { $0.action != nil },
                        "Rendered toolbar buttons match the three-level policy")
        }
        let chat = toolbar.button(for: .modelChat)
        try require(chat.imagePosition == .imageOnly && chat.toolTip == "大模型对话", "Chat uses a labeled icon")
        let view = ReadingTextView(frame: NSRect(x: 0, y: 0, width: 640, height: 300))
        view.isEditable = false
        view.isSelectable = true
        view.string = "☕️ 雨が上がったので、傘を閉じて小さな喫茶店に入った。"
        let coordinator = ReadingText.Coordinator()
        view.delegate = coordinator
        var lookups = 0
        var lastSelection: NSRange?
        coordinator.onTap = { _ in lookups += 1; return NSRange(location: 0, length: 99) }
        coordinator.onSelectionChange = { range, _ in lastSelection = range }
        for text in ["上がった", "がった", "傘を閉じて小さな", "☕️", "、", " "] {
            let range = (view.string as NSString).range(of: text)
            view.setSelectedRange(range)
            coordinator.selectionChanged(in: view, showActions: false)
            try require(view.selectedRange() == range, "Manual selection was changed by lookup: \(text)")
            try require(lookups == 0, "Manual selection invoked automatic segmentation")
            try require((view.string as NSString).substring(with: view.selectedRange()) == text,
                        "Selected text must preserve exact characters, not the dictionary lemma")
            if text.unicodeScalars.contains(where: { CharacterSet.letters.contains($0) }) {
                try require(lastSelection == range, "Dictionary and model actions use the exact manual range")
            }
        }
        view.setSelectedRange(NSRange(location: 0, length: 0))

        let range = (view.string as NSString).range(of: "雨")
        let layout = view.layoutManager!
        let container = view.textContainer!
        layout.ensureLayout(for: container)
        let glyphs = layout.glyphRange(forCharacterRange: range, actualCharacterRange: nil)
        let rect = layout.boundingRect(forGlyphRange: glyphs, in: container)
        let point = NSPoint(x: rect.midX + view.textContainerOrigin.x, y: rect.midY + view.textContainerOrigin.y)
        coordinator.singleClickLookupEnabled = false
        coordinator.singleClick(at: point, in: view)
        try require(lookups == 0, "Disabled single-click lookup must not run the dictionary")
        coordinator.singleClickLookupEnabled = true
        coordinator.singleClick(at: point, in: view)
        try require(lookups == 1, "Enabled single-click lookup still works")
        coordinator.singleClickLookupEnabled = false
        coordinator.singleClick(at: point, in: view)
        try require(lookups == 1, "Changing the switch takes effect immediately")

        coordinator.observeSelection(in: view, scroll: NSScrollView())
        var automatic: [NSRange] = []
        coordinator.toolbar.actions.onDictionaryLookup = { automatic.append($0) }
        coordinator.toolbar.actions.selectionLevel = { _ in .word }
        view.sourceOffset = 40
        view.setSelectedRange(range)
        view.onSelectionEnded()
        try require(automatic.isEmpty, "With the switch off, selecting a word leaves lookup manual")
        coordinator.singleClickLookupEnabled = true
        view.onSelectionEnded()
        try require(automatic == [NSRange(location: 40 + range.location, length: range.length)],
                    "Releasing a word selection looks up its exact source occurrence")
        coordinator.toolbar.actions.selectionLevel = { _ in .sentence }
        view.onSelectionEnded()
        try require(automatic.count == 1, "Completing a sentence selection leaves the dictionary alone")
        coordinator.stopObserving()
        view.sourceOffset = 0

        let window = NSWindow(contentRect: NSRect(x: 0, y: 0, width: 640, height: 300),
                              styleMask: [.titled], backing: .buffered, defer: false)
        window.contentView = view
        window.makeFirstResponder(view)
        let panel = SelectionActionsPanel(contentRect: .zero, styleMask: [.borderless, .nonactivatingPanel],
                                          backing: .buffered, defer: false)
        window.addChildWindow(panel, ordered: .above)
        try require(window.firstResponder === view && !panel.canBecomeKey && !panel.canBecomeMain,
                    "Selection actions must leave keyboard copy with the reader")
        window.removeChildWindow(panel)
        panel.close()
        window.orderFront(nil)
        defer { window.orderOut(nil) }
        coordinator.toolbar.actions.selectionLevel = { _ in .word }
        var corrected: NSRange?
        coordinator.toolbar.actions.onEditReading = { corrected = $0 }
        var spokenRange: NSRange?
        coordinator.toolbar.actions.onSpeech = { spokenRange = $0 }
        view.setSelectedRange(range)
        coordinator.toolbar.dismissActions()
        coordinator.restoreActions(at: point, in: view)
        RunLoop.main.run(until: Date().addingTimeInterval(0.3))
        guard let toolbarPanel = window.childWindows?.compactMap({ $0 as? SelectionActionsPanel }).first,
              let stack = toolbarPanel.contentView?.subviews.compactMap({ $0 as? NSStackView }).first,
              let speaker = stack.arrangedSubviews.last as? NSButton else {
            throw InteractionFailure(message: "Hovering a retained selection restores its toolbar")
        }
        try require(speaker.imagePosition == .imageOnly && speaker.accessibilityLabel() == "朗读",
                    "Speech is the final icon-only action, including when reading correction is available")
        try require(speaker.frame.width == 34 && stack.frame.width + 12 == toolbarPanel.frame.width,
                    "The toolbar fits the compact speech control")
        try require(view.selectedRange() == range && window.firstResponder === view,
                    "Restoring the toolbar preserves the selection and keyboard focus")
        let buttons = stack.arrangedSubviews.compactMap { $0 as? NSButton }
        try require(buttons.map(\.toolTip) == ["词典释义", "大模型对话", "朗读"] &&
                    buttons.allSatisfy { $0.image != nil && $0.imagePosition == .imageOnly },
                    "Word toolbar has three labeled icons")
        speaker.performClick(nil)
        try require(spokenRange == range, "The speech icon reads the exact selected word")
        let event = NSEvent.mouseEvent(with: .rightMouseDown, location: view.convert(point, to: nil), modifierFlags: [],
                                       timestamp: 0, windowNumber: window.windowNumber, context: nil, eventNumber: 1,
                                       clickCount: 1, pressure: 1)!
        view.sourceOffset = 100
        let menu = NSMenu()
        menu.addItem(withTitle: "复制", action: nil, keyEquivalent: "")
        _ = coordinator.textView(view, menu: menu, for: event, at: range.location)
        try require(menu.item(withTitle: "校正读音") != nil && menu.item(withTitle: "复制") != nil, "Correction extends the selection menu")
        menu.performActionForItem(at: menu.indexOfItem(withTitle: "校正读音"))
        try require(corrected == NSRange(location: range.location + 100, length: range.length), "Correction keeps the paginated source range")
        for size in [NSSize(width: 1180, height: 740), NSSize(width: 900, height: 570)] {
            window.setContentSize(size)
            try checkPDFToolbar(in: window)
        }
        print("Passed sentence/paragraph recognition, word/fragment rejection, single-click switch, exact selection, Unicode, and toolbar focus checks.")
    }

    @MainActor private static func checkPDFToolbar(in window: NSWindow) throws {
        let text = "雨が上がった。明日も雨が降る。"
        let source = NSTextView(frame: NSRect(x: 0, y: 0, width: 400, height: 160))
        source.string = "雨が上がった。\n明日も雨が\n降る。"
        source.font = .systemFont(ofSize: 20)
        let url = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString + ".pdf")
        try source.dataWithPDF(inside: source.bounds).write(to: url)
        defer { try? FileManager.default.removeItem(at: url) }

        var invoked: NSRange?
        let actions = ReadingSelectionActions(onDictionaryLookup: { invoked = $0 },
                                              selectionLevel: { ReadingSelection.level(of: $0, in: text) },
                                              onModelChat: { invoked = $0 }, onEditReading: { invoked = $0 })
        let original = OriginalPDFView(url: url, page: 0, pages: [text], actions: actions,
                                       onPage: { _ in }, onSelection: { _ in }, onFailure: {})
        let host = NSHostingView(rootView: original)
        window.contentView = host
        RunLoop.main.run(until: Date().addingTimeInterval(0.1))
        func pdfView(in view: NSView) -> PDFView? {
            if let pdf = view as? PDFView { return pdf }
            return view.subviews.lazy.compactMap { pdfView(in: $0) }.first
        }
        guard let pdf = pdfView(in: host), let page = pdf.document?.page(at: 0), let raw = page.string else {
            throw InteractionFailure(message: "The PDF original opens in its normal reading view")
        }
        let rawText = raw as NSString
        let sentenceStart = rawText.range(of: "明日も雨が"), sentenceEnd = rawText.range(of: "降る。")
        try require(sentenceStart.location != NSNotFound && sentenceEnd.location != NSNotFound, "PDF fixture has split lines")
        let cases = [("雨", "词典释义", rawText.range(of: "雨", options: .backwards)),
                     ("明日も雨が降る。", "大模型对话", NSUnionRange(sentenceStart, sentenceEnd))]
        for (value, action, range) in cases {
            guard range.location != NSNotFound, let selected = page.selection(for: range) else {
                throw InteractionFailure(message: "Expected selectable PDF text")
            }
            pdf.setCurrentSelection(selected, animate: false)
            RunLoop.main.run(until: Date().addingTimeInterval(0.35))
            guard let panel = window.childWindows?.compactMap({ $0 as? SelectionActionsPanel }).first,
                  let stack = panel.contentView?.subviews.compactMap({ $0 as? NSStackView }).first,
                  let button = stack.arrangedSubviews.compactMap({ $0 as? NSButton }).first(where: { $0.title == action }) else {
                throw InteractionFailure(message: "PDF selection must show " + action)
            }
            let originalView = pdf as! OriginalPDFView.View
            invoked = nil
            originalView.singleClickLookupEnabled = false
            originalView.finishLookup(at: .zero, singleClick: false)
            try require(invoked == nil, "Disabled auto lookup leaves the exact selection available")
            originalView.singleClickLookupEnabled = true
            originalView.finishLookup(at: .zero, singleClick: false)
            let expectedAutoRange = action == "词典释义" ? (text as NSString).range(of: value, options: .backwards) : nil
            try require(invoked == expectedAutoRange, "Auto lookup uses the selected word and skips sentences")
            invoked = nil
            button.performClick(nil)
            try require(invoked == (text as NSString).range(of: value, options: .backwards),
                        "PDF actions receive the selected occurrence")
            if action == "词典释义" {
                let bounds = pdf.convert(selected.bounds(for: page), from: page)
                let point = pdf.convert(NSPoint(x: bounds.midX, y: bounds.midY), to: nil)
                let event = NSEvent.mouseEvent(with: .rightMouseDown, location: point, modifierFlags: [], timestamp: 0,
                                               windowNumber: window.windowNumber, context: nil, eventNumber: 1, clickCount: 1, pressure: 1)!
                let menu = pdf.menu(for: event)
                guard let menu, let item = menu.item(withTitle: "校正读音") else { throw InteractionFailure(message: "PDF context menu correction missing") }
                menu.performActionForItem(at: menu.index(of: item))
                try require(invoked == (text as NSString).range(of: value, options: .backwards), "PDF correction targets the selected occurrence")
            }
            try require(pdf.currentSelection?.string?.filter({ !$0.isWhitespace }) == value, "The PDF action preserves native selection")
        }
    }

}
