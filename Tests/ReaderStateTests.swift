import Foundation
import SQLite3

private struct ReaderTestFailure: Error { let message: String }

private func require(_ condition: @autoclosure () -> Bool, _ message: String) throws {
    if !condition() { throw ReaderTestFailure(message: message) }
}

@main struct ReaderStateTests {
    @MainActor static func waitForAnalysis(_ state: ReaderState) async throws {
        for _ in 0..<200 {
            if !state.sentenceAnalysis.analyzing { return }
            try await Task.sleep(nanoseconds: 5_000_000)
        }
        throw ReaderTestFailure(message: "Analysis did not finish")
    }
    @MainActor static func main() async throws {
        let root = FileManager.default.temporaryDirectory.appendingPathComponent(UUID().uuidString)
        try FileManager.default.createDirectory(at: root, withIntermediateDirectories: true)
        defer { try? FileManager.default.removeItem(at: root) }
        var db: OpaquePointer?
        guard sqlite3_open(root.appendingPathComponent("jmdict.sqlite").path, &db) == SQLITE_OK else {
            throw ReaderTestFailure(message: "Fixture database")
        }
        let sql = """
        CREATE TABLE entries(form TEXT, head TEXT, reading TEXT, meaning TEXT, pos TEXT, rank INTEGER);
        INSERT INTO entries VALUES('喫茶店','喫茶店','きっさてん','coffee shop','n',1);
        INSERT INTO entries VALUES('雨','雨','あめ','rain','n',1);
        """
        let status = sqlite3_exec(db, sql, nil, nil, nil)
        sqlite3_close(db)
        try require(status == SQLITE_OK, "Create fixture")
        try "喫茶店\t咖啡馆\n雨\t雨\n".write(to: root.appendingPathComponent("zh.tsv"), atomically: true, encoding: .utf8)
        var settings = DefinitionSettings()
        settings.source = .model // An old global setting must no longer trigger automatic model requests.
        settings.provider = .custom
        settings.customURL = "https://example.com/v1"
        settings.customModel = "test-model"
        try JSONEncoder().encode(settings).write(to: root.appendingPathComponent("settings.json"))
        var analysisRequests: [String] = []
        let sentence = "雨が上がったので、傘を閉じて小さな喫茶店に入った。"
        let analysis = SentenceAnalysis(translation: "雨停了，我收起伞走进咖啡馆。", mainStructure: "（私は）喫茶店に入った。",
            modifiers: ["雨が上がったので → 入った：原因"], grammarPoints: ["ので表示原因"],
            diagram: "［雨が上がったので］ ➔ 喫茶店に入った。\n        └── 原因状语 ──┘", notes: "主语省略")
        let state = ReaderState(directory: root, resources: root, fetchAnalysis: { text, config in
            analysisRequests.append(text)
            try require(config.customModel == "test-model", "Analysis uses exact sentence and existing API model")
            return analysis
        })
        let legacyLibrary = """
        {"books":[],"words":[],"current":"\(state.book.id)"}
        """
        let decodedLibrary = try JSONDecoder().decode(LibraryData.self, from: Data(legacyLibrary.utf8))
        try require(decodedLibrary.notes.isEmpty, "Existing libraries load without a notes field")
        let empty = ReadingNote(bookID: state.book.id, page: 1, excerpt: nil, body: "")
        try require(!state.saveNote(empty), "Reject a note without content")
        var note = ReadingNote(bookID: state.book.id, page: 1, excerpt: "珈琲", body: "")
        try require(state.saveNote(note), "Save an excerpt without a note body")
        note.body = "复习这段的时态"
        try require(state.saveNote(note), "Edit the saved note")
        let restoredNotes = ReaderState(directory: root, resources: root)
        try require(restoredNotes.library.notes.count == 1 && restoredNotes.library.notes.first?.body == note.body
                    && restoredNotes.library.notes.first?.excerpt == "珈琲", "Note and excerpt survive reload")
        state.destination = .notes
        state.openBook(note.bookID, page: note.page)
        try require(state.destination == .reading && state.book.page == 1, "Return from notes to the source page")
        state.deleteNote(note.id)
        try require(state.library.notes.isEmpty, "Delete the note")
        state.showPage(0)
        let range = (state.book.pages[0] as NSString).range(of: "喫茶店")
        state.choose(range.location)
        try require(state.lookup?.definition.source == nil,
                    "Single clicks always use offline dictionary, even with old model source setting")
        try require(state.lookup?.definition.english?.contains("coffee shop") == true, "Offline English remains available")
        state.textSelection = range
        state.defineSelection()
        try require(state.lookup?.definition.head == "喫茶店", "Selected-text dictionary action never requests the model")
        state.save(state.lookup!)

        state.chatSelection(range)
        try require(state.analysisAction(for: state.modelChat.current!.context) == nil, "Word chat has no analysis option")
        let sentenceRange = (state.book.pages[0] as NSString).range(of: sentence)
        state.chatSelection(sentenceRange)
        try require(analysisRequests.isEmpty, "Opening a sentence chat does not analyze it")
        state.textSelection = range
        state.analysisAction(for: state.modelChat.current!.context)?()
        try await waitForAnalysis(state)
        try require(state.sentenceAnalysis.result == analysis && analysisRequests == [sentence],
                    "Explicit sentence analysis uses configured API")
        state.choose(range.location)
        try require(state.sentenceAnalysis.source == nil, "Dictionary action dismisses analysis")
        state.chatSelection(sentenceRange)
        state.analysisAction(for: state.modelChat.current!.context)?()
        try await waitForAnalysis(state)
        try require(state.sentenceAnalysis.reused && analysisRequests == [sentence], "Reader reuses cached sentence analysis")
        let analysisArchive = SentenceAnalysisState(directory: root)
        try require(analysisArchive.history.count == 1, "A cached analysis does not duplicate the archive entry")
        if let entry = analysisArchive.history.first {
            try require(entry.bookID == state.book.id && entry.page == 0 && entry.offset == sentenceRange.location,
                        "The archive restores the book and location")
            analysisArchive.show(entry)
            try require(analysisArchive.result == analysis && !analysisArchive.canRetry, "Opening an archive entry restores the result")
            analysisArchive.delete(entry.id)
            try require(SentenceAnalysisState(directory: root).history.isEmpty, "Archive deletion persists")
        }
        state.showPage(1)
        try require(state.sentenceAnalysis.source == nil && !state.sentenceAnalysis.analyzing, "Page change dismisses analysis")
        state.showPage(0)
        let paragraph = state.book.pages[0].components(separatedBy: "\n\n")[0]
        let paragraphRange = (state.book.pages[0] as NSString).range(of: paragraph)
        state.chatSelection(paragraphRange)
        try require(state.selectedContentLevel == .paragraph && analysisRequests == [sentence], "Opening paragraph chat is local")
        state.analysisAction(for: state.modelChat.current!.context)?()
        try await waitForAnalysis(state)
        try require(analysisRequests == [sentence, paragraph] && state.sentenceAnalysis.result == analysis, "Analyze the complete pinned paragraph")
        let requestsBeforeChat = analysisRequests
        for selected in ["喫茶店", "傘を閉じて小さな", sentence, paragraph] {
            let selectedRange = (state.book.pages[0] as NSString).range(of: selected)
            state.chatSelection(selectedRange)
            try require(state.modelChat.isPresented && state.modelChat.current?.context.selectedText == selected
                        && state.modelChat.current?.context.bookID == state.book.id && state.textSelection == selectedRange,
                        "Word, partial sentence, sentence and paragraph selections open exact chat context")
            try require(!state.modelChat.sending && state.modelChat.current?.messages.isEmpty == true && analysisRequests == requestsBeforeChat,
                        "Opening selected-text chat never performs model definitions or automatic chat requests")
        }
        let conversationCount = state.modelChat.conversations.count
        let currentChatID = state.modelChat.activeID
        state.chatSelection(NSRange(location: NSNotFound, length: 1))
        try require(state.modelChat.activeID == currentChatID && state.modelChat.conversations.count == conversationCount,
                    "Invalid chat selections preserve the existing conversation")
        state.showPage(1)
        try require(!state.modelChat.isPresented && state.modelChat.conversations.count == conversationCount,
                    "Changing pages hides chat while preserving its pinned source and history")
        state.openChat()
        try require(state.modelChat.isPresented && state.modelChat.activeID == currentChatID,
                    "Reader toolbar can resume the previous chat without a selection")
        state.inNotebook = true
        try require(!state.modelChat.isPresented, "Entering notebook dismisses chat")
        state.inNotebook = false
        state.showPage(0)
        state.chatSelection(range)
        state.choose(range.location)
        try require(!state.modelChat.isPresented && state.modelChat.conversations.count == conversationCount,
                    "Dictionary actions restore the definition panel and preserve chat records")
        let deletionDirectory = root.appendingPathComponent("word-deletion")
        try FileManager.default.createDirectory(at: deletionDirectory, withIntermediateDirectories: true)
        let saved = state.library.words[0]
        let example = saved.examples[0]
        let secondExample = Occurrence(bookID: example.bookID, filename: example.filename, kind: example.kind,
            page: example.page, offset: example.offset + 1, context: example.context)
        let target = SavedWord(definition: saved.definition, examples: [example, secondExample])
        let remaining = SavedWord(definition: Definition(head: "雨", reading: "あめ", chinese: "雨", english: "rain"), examples: [example])
        var deletionFixture = state.library
        deletionFixture.words = [target, remaining]
        let deletionPath = deletionDirectory.appendingPathComponent("library.json")
        try JSONEncoder().encode(deletionFixture).write(to: deletionPath)
        let deleting = ReaderState(directory: deletionDirectory, resources: root)
        deleting.selectedWord = target.id
        deleting.remove(target)
        try require(deleting.library.words == [remaining] && deleting.selectedWord == remaining.id,
                    "Deleting a word removes all its examples and selects a remaining word")
        try require(ReaderState(directory: deletionDirectory, resources: root).library.words == [remaining],
                    "Word deletion persists across restart")
        // A failed write must preserve the current word and selection.
        try FileManager.default.removeItem(at: deletionPath)
        try FileManager.default.createDirectory(at: deletionPath, withIntermediateDirectories: true)
        deleting.remove(remaining)
        try require(deleting.library.words == [remaining] && deleting.selectedWord == remaining.id && deleting.failure != nil,
                    "Failed deletion preserves the word and current selection")
        try FileManager.default.removeItem(at: deletionPath)
        deleting.remove(remaining)
        try require(deleting.library.words.isEmpty && deleting.selectedWord == nil, "Deleting the final word clears selection")
        let subtitle = root.appendingPathComponent("字幕.srt")
        try """
        1
        00:00:01,000 --> 00:00:03,000
        <i>駅まで歩いた。</i>
        また明日。

        2
        00:00:04,000 --> 00:00:05,000
        おやすみ。
        """.write(to: subtitle, atomically: true, encoding: .utf8)
        let importedSubtitle = try await BookImport.read(subtitle)
        try require(importedSubtitle.kind == "SRT" && importedSubtitle.pages == ["駅まで歩いた。\nまた明日。\n\nおやすみ。"],
                    "SRT import strips timings and styling and keeps cue order")
        let textFile = root.appendingPathComponent("日本語.txt")
        let markdownFile = root.appendingPathComponent("日本語.md")
        try Data("\u{FEFF}日本語の文章。\r\n\r\n次の段落。".utf8).write(to: textFile)
        try "# 日本語\n文章。".data(using: .utf16)!.write(to: markdownFile)
        let textBook = try await BookImport.read(textFile)
        let parserResources = CommandLine.arguments.dropFirst().first.map { URL(fileURLWithPath: $0) }
        let markdownBook = try await BookImport.read(markdownFile, ebookResources: parserResources)
        try require(textBook.kind == "TXT" && textBook.pages.joined().contains("日本語の文章。"), "UTF-8 BOM TXT import")
        try require(markdownBook.kind == "MD" && markdownBook.pages.joined().contains("日本語")
                    && !markdownBook.pages.joined().contains("# 日本語")
                    && markdownBook.markdown?.first?.first?.kind == "heading", "UTF-16 Markdown import retains heading formatting")
        try Data([0xff, 0xff]).write(to: textFile)
        do {
            _ = try await BookImport.read(textFile)
            throw NSError(domain: "ReadingTest", code: 1)
        } catch is BookImport.Failure {}
        let progressDirectory = root.appendingPathComponent("reading-progress")
        try FileManager.default.createDirectory(at: progressDirectory, withIntermediateDirectories: true)
        let firstBook = Book(name: "第一冊", kind: "EPUB", pages: ["最初の節", "次の節の読みかけの文章"])
        let secondBook = Book(name: "第二冊", kind: "PDF", pages: ["長いページの読みかけの文章"])
        let progressLibrary = LibraryData(books: [firstBook, secondBook], words: [], current: firstBook.id)
        try JSONEncoder().encode(progressLibrary).write(to: progressDirectory.appendingPathComponent("library.json"))
        let reading = ReaderState(directory: progressDirectory, resources: root)
        try require(reading.readingOffset == 0, "Books without an offset start at the beginning of their saved section")
        reading.turnReadingPage(section: 1, offset: 4)
        reading.openBook(secondBook.id)
        let previousRevision = reading.revision
        reading.recordReadingProgress(6, revision: previousRevision)
        reading.openBook(firstBook.id)
        try require(reading.book.page == 1 && reading.readingOffset == 4, "Switching books restores the EPUB section and text offset")
        reading.recordReadingProgress(2, revision: previousRevision)
        reading.openBook(secondBook.id)
        try require(reading.readingOffset == 6, "Switching books flushes the pending scroll position")
        let restoredReading = ReaderState(directory: progressDirectory, resources: root)
        try require(restoredReading.book.id == secondBook.id && restoredReading.readingOffset == 6,
                    "Restart restores the last book and scroll position")
        restoredReading.openBook(firstBook.id)
        try require(restoredReading.book.page == 1 && restoredReading.readingOffset == 4,
                    "Other books retain their own positions after restart")
        print("Passed reader actions, cache, cancellation, word deletion persistence, and failed-write preservation checks.")
    }
}
