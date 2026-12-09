import AppKit
import Combine
import UniformTypeIdentifiers

struct JLPTLevels: OptionSet {
    let rawValue: Int
    static let all = Self(rawValue: 0b11111)

    subscript(level: Int) -> Bool {
        get { contains(Self(rawValue: 1 << (level - 1))) }
        set {
            let option = Self(rawValue: 1 << (level - 1))
            if newValue { insert(option) } else { remove(option) }
        }
    }
}

private struct AutomaticReading: Decodable {
    struct Vocabulary: Decodable {
        let start: Int
        let end: Int
        let levels: [Int]
    }

    let readings: [BookReading]
    let jlpt: [Vocabulary]
}

private actor SudachiReader {
    let executable: URL
    init(resources: URL) { executable = resources.appendingPathComponent("sudachi-reader/sudachi-reader") }
    func read(_ text: String, includeJLPT: Bool) -> AutomaticReading? {
        guard !Task.isCancelled, FileManager.default.isExecutableFile(atPath: executable.path) else { return nil }
        let process = Process(), input = Pipe(), output = Pipe()
        process.executableURL = executable
        if includeJLPT { process.arguments = ["--annotations"] }
        process.standardInput = input
        process.standardOutput = output
        do {
            try process.run()
            let timeout = DispatchWorkItem { if process.isRunning { process.terminate() } }
            DispatchQueue.global().asyncAfter(deadline: .now() + 20, execute: timeout)
            defer { timeout.cancel(); if process.isRunning { process.terminate() } }
            try input.fileHandleForWriting.write(contentsOf: Data(text.utf8))
            try input.fileHandleForWriting.close()
            let data = try output.fileHandleForReading.readToEnd() ?? Data()
            process.waitUntilExit()
            guard process.terminationStatus == 0 else { return nil }
            let decoder = JSONDecoder()
            if includeJLPT, let page = try? decoder.decode(AutomaticReading.self, from: data) { return page }
            return AutomaticReading(readings: try decoder.decode([BookReading].self, from: data), jlpt: [])
        } catch { return nil }
    }
}

@MainActor final class ReaderState: ObservableObject {
    @Published private(set) var library: LibraryData
    @Published var lookup: Lookup?
    @Published var textSelection: NSRange?
    var noteSelection: NSRange?
    @Published private(set) var querying = false
    @Published private(set) var lookupFailure: String?
    @Published private(set) var reusedDefinition = false
    @Published private(set) var cacheWarning: String?
    enum Destination { case reading, vocabulary, notes, history }
    @Published var destination = Destination.reading {
        didSet {
            guard destination != .reading else { return }
            flushReadingProgress()
            cancelImport()
            translation.clear()
            sentenceAnalysis.clear()
            modelChat.dismiss()
            textSelection = nil
            noteSelection = nil
            if querying {
                cancelLookup()
                lookup = nil
            }
        }
    }
    var inNotebook: Bool {
        get { destination == .vocabulary }
        set { destination = newValue ? .vocabulary : .reading }
    }
    @Published var selectedWord: String?
    @Published private(set) var importing = false
    @Published private(set) var exportingEPUB = false
    @Published var epubExported = false
    private var importTask: Task<Void, Never>?
    @Published var search = ""
    @Published var fontSize: CGFloat = 26
    @Published var failure: String?
    @Published private(set) var revision = UUID()
    @Published private(set) var readingOffset = 0
    private var pendingReadingOffset: Int?
    private var readingProgressTask: Task<Void, Never>?
    @Published private(set) var dictionaryCatalog = DictionaryCatalog()
    @Published private(set) var selectedDictionary: UUID?
    @Published private(set) var updatingDictionaries = false
    @Published private(set) var dictionaryMessage: String?
    private let dictionaryFiles: ImportedDictionaryFiles
    private var importedDictionary: ImportedDictionaryIndex?
    private let sudachi: SudachiReader
    private var automaticReadings: (revision: UUID, includesJLPT: Bool, page: AutomaticReading)?
    @Published private(set) var readingGeneration = 0
    let dictionary: Lexicon
    let preferences: DefinitionPreferences
    let translation: LocalTranslation
    let sentenceAnalysis: SentenceAnalysisState
    let modelChat: ModelChatState
    let path: URL
    private let definitionResolver: DefinitionResolver
    private let fetchModel: (SentenceContext, DefinitionSettings) async throws -> Definition
    private var canSave = true
    private var lookupTask: Task<Void, Never>?
    private var lookupRequest = UUID()
    private(set) var tokens: [NSRange] = []

    init(directory customDirectory: URL? = nil, resources: URL? = nil,
         fetchAnalysis: ((String, DefinitionSettings) async throws -> SentenceAnalysis)? = nil,
         fetchModel: @escaping (SentenceContext, DefinitionSettings) async throws -> Definition = { context, settings in
             let key = try APIKeyStore.read(settings.provider)
             return try await ModelLexicon().definition(context: context, settings: settings, apiKey: key)
         }) {
        self.fetchModel = fetchModel
        let appSupport = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        // Keep the previous data directory and environment override compatible after renaming.
        let environment = ProcessInfo.processInfo.environment
        let directory = customDirectory ?? (environment["YOMITOKI_DATA_DIRECTORY"]
            ?? environment["KOTOBAHIROI_DATA_DIRECTORY"] ?? environment["BUNMYAKU_DATA_DIRECTORY"])
            .map { URL(fileURLWithPath: $0, isDirectory: true) } ?? appSupport.appendingPathComponent("Bunmyaku")
        path = directory.appendingPathComponent("library.json")
        dictionaryFiles = ImportedDictionaryFiles(directory: directory.appendingPathComponent("dictionaries", isDirectory: true))
        translation = LocalTranslation(directory: directory)
        modelChat = ModelChatState(directory: directory)
        sentenceAnalysis = fetchAnalysis.map { SentenceAnalysisState(directory: directory, fetch: $0) }
            ?? SentenceAnalysisState(directory: directory)
        preferences = DefinitionPreferences(path: directory.appendingPathComponent("settings.json"))
        if let data = try? Data(contentsOf: path) {
            do {
                let decoded = try JSONDecoder().decode(LibraryData.self, from: data)
                guard !decoded.books.isEmpty, decoded.books.allSatisfy({ $0.pages.indices.contains($0.page) }) else {
                    throw CocoaError(.fileReadCorruptFile)
                }
                library = decoded
            } catch {
                canSave = false
                library = .initial
                failure = "本地书架数据无法读取。现有数据保留在 \(path.path)。"
            }
        } else {
            library = .initial
        }
        sudachi = SudachiReader(resources: resources ?? Bundle.main.resourceURL!)
        dictionary = Lexicon(resources: resources ?? Bundle.main.resourceURL!)
        definitionResolver = DefinitionResolver(path: directory.appendingPathComponent("definitions.json"), dictionary: dictionary)
        let normalized = dictionary.normalizedWords(library.words)
        if normalized != library.words {
            do {
                let backups = directory.appendingPathComponent("backups", isDirectory: true)
                try FileManager.default.createDirectory(at: backups, withIntermediateDirectories: true)
                try FileManager.default.copyItem(at: path,
                    to: backups.appendingPathComponent("library-before-lemma-\(UUID().uuidString).json"))
                var candidate = library
                candidate.words = normalized
                _ = persist(candidate)
            } catch {
                failure = "旧生词本备份失败，暂未合并词形。\(error.localizedDescription)"
            }
        }
        do {
            dictionaryCatalog = try dictionaryFiles.catalog()
            if let id = dictionaryCatalog.selected {
                guard let info = dictionaryCatalog.dictionaries.first(where: { $0.id == id }) else {
                    throw CocoaError(.fileReadCorruptFile)
                }
                importedDictionary = try dictionaryFiles.load(info)
                selectedDictionary = id
            }
        } catch {
            dictionaryMessage = "无法载入上次使用的词典，已启用内置词典。"
        }
        refreshTokens()
    }

    var shelfBooks: [Book] { library.books.filter { $0.removedFromShelf != true } }
    var activeBook: Book? {
        guard let current = library.current else { return nil }
        return library.books.first { $0.id == current } ?? shelfBooks.first
    }
    var book: Book { activeBook ?? .sample }
    var selectedSavedWord: SavedWord? { library.words.first { $0.id == selectedWord } }
    private var annotationCache: (revision: UUID, saved: Set<String>, kana: Bool,
                                  jlpt: JLPTLevels, values: [ReadingAnnotation])?

    func readingAnnotations(showSaved: Bool, showKana: Bool, jlptLevels: JLPTLevels = []) -> [ReadingAnnotation] {
        let saved = showSaved ? Set(library.words.map { $0.definition.head }) : []
        if let cache = annotationCache, cache.revision == revision, cache.saved == saved,
           cache.kana == showKana, cache.jlpt == jlptLevels {
            return cache.values
        }
        let text = book.pages[book.page] as NSString
        let auto = automaticReadings.flatMap { $0.revision == revision ? $0.page : nil }
        let legacy = (showKana && auto == nil) || !saved.isEmpty
            ? dictionary.readingAnnotations(text as String, tokens: tokens, saved: saved, showKana: showKana && auto == nil) : []
        var values: [ReadingAnnotation] = []
        if !jlptLevels.isEmpty, let auto {
            for word in auto.jlpt where word.levels.contains(where: { jlptLevels[$0] }) {
                guard word.start >= 0, word.end > word.start, word.end <= text.length else { continue }
                let range = NSRange(location: word.start, length: word.end - word.start)
                values.append(ReadingAnnotation(range: range, kana: "", saved: false, coreVocabulary: true))
            }
        }
        values.append(contentsOf: legacy.filter(\.saved))
        if showKana {
            var occupied = IndexSet()
            func add(_ note: BookReading) {
                let length = note.surface.utf16.count
                guard length > 0, note.start >= 0, note.start <= text.length - length else { return }
                let span = note.start..<(note.start + length)
                guard !occupied.intersects(integersIn: span), text.substring(with: note.range) == note.surface else { return }
                occupied.insert(integersIn: span)
                values.append(ReadingAnnotation(range: note.range, kana: note.kana, saved: false))
            }
            (book.localReadings?[book.page] ?? []).forEach(add)
            if let rules = book.bookReadings, !rules.isEmpty {
                let starts = Set(tokens.map(\.location)), ends = Set(tokens.map(NSMaxRange))
                for (surface, kana) in rules.sorted(by: { $0.key.utf16.count > $1.key.utf16.count }) where !surface.isEmpty {
                    var pos = 0
                    while pos < text.length {
                        let r = text.range(of: surface, options: .literal, range: NSRange(location: pos, length: text.length-pos))
                        guard r.location != NSNotFound else { break }
                        pos = NSMaxRange(r)
                        if starts.contains(r.location), ends.contains(pos) {
                            add(BookReading(start: r.location, surface: surface, kana: kana))
                        }
                    }
                }
            }
            if let source = book.sourceReadings, source.indices.contains(book.page) { source[book.page].forEach(add) }
            if let auto { auto.readings.forEach(add) }
            else {
                for r in legacy where !r.kana.isEmpty {
                    add(BookReading(start: r.range.location, surface: text.substring(with: r.range), kana: r.kana))
                }
            }
        }
        annotationCache = (revision, saved, showKana, jlptLevels, values)
        return values
    }

    func loadAutomaticReadings(includeJLPT: Bool = false) async {
        let id = revision
        let cache = automaticReadings
        guard activeBook != nil, cache?.revision != id || (includeJLPT && cache?.includesJLPT == false),
              let page = await sudachi.read(book.pages[book.page], includeJLPT: includeJLPT),
              !Task.isCancelled, id == revision else { return }
        automaticReadings = (id, includeJLPT, page)
        annotationCache = nil
        readingGeneration += 1
    }

    func saveReading(_ note: BookReading, bookID: UUID, page: Int, wholeBook: Bool) -> Bool {
        guard let i = library.books.firstIndex(where: { $0.id == bookID }), library.books[i].pages.indices.contains(page),
              note.start >= 0, note.surface.utf16.count <= 80, !note.surface.isEmpty,
              note.start <= library.books[i].pages[page].utf16.count - note.range.length,
              (library.books[i].pages[page] as NSString).substring(with: note.range) == note.surface,
              note.kana.range(of: #"^[ぁ-ゖァ-ヺゝゞヽヾー]{1,128}$"#, options: .regularExpression) != nil else { return false }
        var candidate = library, book = candidate.books[i]
        var notes = book.localReadings ?? [:]
        notes[page] = (notes[page] ?? []).filter { NSIntersectionRange($0.range, note.range).length == 0 } + [note]
        book.localReadings = notes
        if wholeBook {
            var rules = book.bookReadings ?? [:]
            rules[note.surface] = note.kana
            book.bookReadings = rules
        }
        candidate.books[i] = book
        guard persist(candidate) else { return false }
        annotationCache = nil
        readingGeneration += 1
        return true
    }

    func refreshTokens() {
        textSelection = nil
        noteSelection = nil
        readingOffset = book.clampedReadingOffset(book.readingOffset ?? 0)
        tokens = activeBook.map { Lexicon.tokens($0.pages[$0.page]) } ?? []
        revision = UUID()
    }
    @discardableResult private func persist(_ candidate: LibraryData) -> Bool {
        guard canSave else {
            failure = "原书架无法读取，当前无法保存。数据文件位于 \(path.path)。"
            return false
        }
        do {
            try FileManager.default.createDirectory(at: path.deletingLastPathComponent(), withIntermediateDirectories: true)
            try JSONEncoder().encode(candidate).write(to: path, options: .atomic)
            library = candidate
            return true
        } catch {
            failure = "保存失败。\(error.localizedDescription)"
            return false
        }
    }
    func recordReadingProgress(_ offset: Int, revision: UUID) {
        guard revision == self.revision, destination == .reading, activeBook != nil else { return }
        pendingReadingOffset = book.clampedReadingOffset(offset)
        guard readingProgressTask == nil else { return }
        readingProgressTask = Task { [weak self] in
            do { try await Task.sleep(for: .milliseconds(350)) }
            catch { return }
            self?.flushReadingProgress()
        }
    }

    func flushReadingProgress() {
        readingProgressTask?.cancel()
        readingProgressTask = nil
        guard let offset = pendingReadingOffset else { return }
        pendingReadingOffset = nil
        guard let index = library.books.firstIndex(where: { $0.id == book.id }),
              offset != (book.readingOffset ?? 0) else { return }
        var candidate = library
        candidate.books[index].readingOffset = offset
        if persist(candidate) { readingOffset = offset }
    }

    func openBook(_ id: UUID, page: Int? = nil, offset: Int = 0) {
        cancelImport()
        flushReadingProgress()
        guard let index = library.books.firstIndex(where: { $0.id == id }) else { return }
        if let page, !library.books[index].pages.indices.contains(page) { return }
        var candidate = library
        candidate.current = id
        if let page {
            candidate.books[index].page = page
            candidate.books[index].readingOffset = candidate.books[index].clampedReadingOffset(offset)
        }
        let sectionChanged = candidate.current != library.current || candidate.books[index].page != library.books[index].page
        if sectionChanged || (candidate.books[index].readingOffset ?? 0) != (library.books[index].readingOffset ?? 0) {
            guard persist(candidate) else { return }
        }
        if sectionChanged {
            refreshTokens()
        } else {
            readingOffset = book.clampedReadingOffset(book.readingOffset ?? 0)
            if page != nil { revision = UUID() }
        }
        clearReadingActions()
        inNotebook = false
    }

    private func clearReadingActions() {
        cancelLookup()
        modelChat.dismiss()
        translation.clear()
        sentenceAnalysis.clear()
        textSelection = nil
        noteSelection = nil
        lookup = nil
    }

    func removeFromShelf(_ id: UUID) {
        guard let index = library.books.firstIndex(where: { $0.id == id && $0.removedFromShelf != true }) else { return }
        let removingCurrent = activeBook?.id == id
        if removingCurrent { flushReadingProgress() }
        var candidate = library
        candidate.books[index].removedFromShelf = true
        if removingCurrent {
            candidate.current = candidate.books.first { $0.removedFromShelf != true }?.id
        }
        if persist(candidate), removingCurrent {
            cancelImport()
            clearReadingActions()
            refreshTokens()
        }
    }
    func saveBookMetadata(_ metadata: BookMetadata, for id: UUID) -> Bool {
        guard let index = library.books.firstIndex(where: { $0.id == id }) else { return false }
        var candidate = library
        candidate.books[index].metadata = metadata
        return persist(candidate)
    }

    func saveNote(_ note: ReadingNote) -> Bool {
        guard note.hasBody || note.hasExcerpt || note.type == .bookmark,
              let book = library.books.first(where: { $0.id == note.bookID }),
              book.pages.indices.contains(note.page) else { return false }
        var candidate = library
        if let index = candidate.notes.firstIndex(where: { $0.id == note.id }) {
            candidate.notes[index].body = note.body
        } else {
            candidate.notes.insert(note, at: 0)
        }
        return persist(candidate)
    }

    func saveEPUBMark(_ kind: ReadingNoteKind, selection: NSRange? = nil) {
        guard let book = activeBook, book.kind == "EPUB" else { return }
        if kind == .bookmark { flushReadingProgress() }
        let content = book.pages[book.page] as NSString
        let offset = selection?.location ?? readingOffset
        let stamp = ISO8601DateFormatter().string(from: .now)
        if kind == .bookmark {
            _ = saveNote(ReadingNote(bookID: book.id, page: book.page, excerpt: nil, body: "", kind: kind,
                                     start: offset, end: offset, created: stamp))
        } else if kind == .highlight, let selection, selection.location >= 0,
                  selection.length > 0, NSMaxRange(selection) <= content.length {
            let excerpt = content.substring(with: selection)
            guard !EpubOffsets.compact(excerpt).isEmpty else { return }
            _ = saveNote(ReadingNote(bookID: book.id, page: book.page, excerpt: excerpt,
                                     body: "", kind: kind, start: selection.location, end: NSMaxRange(selection),
                                     color: "yellow", created: stamp))
        }
    }

    func epubHighlights() -> [NSRange] {
        guard let book = activeBook, book.kind == "EPUB" else { return [] }
        let length = book.pages[book.page].utf16.count
        return library.notes.compactMap { note in
            note.bookID == book.id ? note.highlightRange(page: book.page, length: length) : nil
        }
    }

    func exportAnnotatedEPUB(_ book: Book) {
        guard book.kind == "EPUB", !exportingEPUB else { return }
        var source = book.epubSourcePath.map { URL(fileURLWithPath: $0) }
        if source.map({ FileManager.default.isReadableFile(atPath: $0.path) }) != true {
            let picker = NSOpenPanel()
            picker.title = "选择原 EPUB 文件"
            picker.allowedContentTypes = [UTType(filenameExtension: "epub") ?? .data]
            guard picker.runModal() == .OK else { return }
            source = picker.url
        }
        guard let source else { return }
        let picker = NSSavePanel()
        picker.title = "导出含批注的 EPUB"
        picker.prompt = "导出"
        picker.allowedContentTypes = [UTType(filenameExtension: "epub") ?? .data]
        picker.nameFieldStringValue = "\(book.filenameTitle)（含批注）.epub"
        guard picker.runModal() == .OK, let destination = picker.url else { return }
        let notes = library.notes.filter { $0.bookID == book.id }
        exportingEPUB = true
        Task {
            defer { exportingEPUB = false }
            do {
                let request = try EpubOffsets(book.pages).embedding(book: book, notes: notes)
                try await EbookImport.embed(source, to: destination, request: request)
                epubExported = true
            } catch { failure = error.localizedDescription }
        }
    }

    func deleteNote(_ id: UUID) {
        var candidate = library
        candidate.notes.removeAll { $0.id == id }
        _ = persist(candidate)
    }
    func showPage(_ page: Int) {
        guard book.pages.indices.contains(page) else { return }
        openBook(book.id, page: page)
    }
    func turnReadingPage(section: Int, offset: Int) {
        guard book.pages.indices.contains(section) else { return }
        openBook(book.id, page: section, offset: offset)
    }
    @discardableResult func choose(_ offset: Int) -> NSRange? {
        let selected = dictionary.lookup(book: book, page: book.page, at: offset, tokens: tokens)
        showDictionary(selected)
        return selected?.range
    }
    func defineSelection() {
        guard let selection = textSelection, selectionLevel(selection) == .word else { return }
        showDictionary(dictionary.lookup(book: book, page: book.page, selection: selection))
    }
    var canDefineModelSelection: Bool { destination == .reading && selectedContentLevel == .word }

    func defineSelectedWordWithModel() {
        guard canDefineModelSelection, let textSelection else { return }
        defineModelSelection(textSelection)
    }

    func defineModelSelection(_ range: NSRange) {
        guard selectionLevel(range) == .word else { return }
        textSelection = range
        showDictionary(dictionary.lookup(book: book, page: book.page, selection: range))
        requestModelLookup(lookup)
    }
    func translateSelection(_ range: NSRange) {
        guard canTranslate(range) else { return }
        guard let text = TranslationModel.selectedText(range, in: book.pages[book.page]) else { return }
        textSelection = range
        cancelLookup()
        modelChat.dismiss()
        sentenceAnalysis.clear()
        translation.translate(text)
    }
    func analyzeSelection(_ range: NSRange) {
        guard selectionLevel(range) == .sentence, let text = TranslationModel.selectedText(range, in: book.pages[book.page]) else { return }
        textSelection = range
        cancelLookup()
        modelChat.dismiss()
        translation.clear()
        sentenceAnalysis.analyze(text, settings: preferences.settings, location: (book.id, book.page, range.location))
    }
    func openHistorySource(bookID: UUID, page: Int, offset: Int) -> Bool {
        guard let source = library.books.first(where: { $0.id == bookID }), source.pages.indices.contains(page) else {
            failure = "找不到这条记录的原文位置。"
            return false
        }
        openBook(bookID, page: page, offset: offset)
        guard book.id == bookID, book.page == page, destination == .reading else { return false }
        return true
    }
    func chatSelection(_ range: NSRange, preservingResult: Bool = false) {
        guard selectionLevel(range) != nil, let selected = Range(range, in: book.pages[book.page]) else { return }
        let text = String(book.pages[book.page][selected])
        guard text.count <= ModelChatAPI.maximumSelection else {
            failure = "对话选文一次最多 8000 个字符，请缩短选文。"
            return
        }
        let context = Lexicon.context(book: book, page: book.page, range: range)
        do {
            try modelChat.open(ModelChatContext(bookID: book.id, filename: book.name, kind: book.kind, page: book.page,
                offset: range.location, selectedText: text, before: String(context.before.suffix(1600)), after: String(context.after.prefix(1600))))
            textSelection = range
            cancelLookup()
            if !preservingResult {
                translation.clear()
                sentenceAnalysis.clear()
            }
        } catch { failure = error.localizedDescription }
    }
    func openChat() {
        if let range = textSelection { chatSelection(range) }
        else if !modelChat.conversations.isEmpty {
            cancelLookup()
            translation.clear()
            sentenceAnalysis.clear()
            modelChat.resume()
        }
    }
    var canTranslateSelection: Bool {
        textSelection.map(canTranslate) ?? false
    }
    var selectedContentLevel: TranslationSelection.Level? {
        textSelection.flatMap(selectionLevel)
    }
    var canAnalyzeSelection: Bool { selectedContentLevel == .sentence }
    func selectionLevel(_ range: NSRange) -> TranslationSelection.Level? {
        TranslationSelection.level(of: range, in: book.pages[book.page])
    }
    func canTranslate(_ range: NSRange) -> Bool {
        selectionLevel(range)?.actions.contains(.translation) == true
    }
    private func showDictionary(_ selected: Lookup?) {
        modelChat.dismiss()
        sentenceAnalysis.clear()
        translation.clear()
        cancelLookup()
        guard let selected, let importedDictionary else {
            lookup = selected
            return
        }
        let original = selected.definition
        let surface = selected.occurrence.context.word
        let text = importedDictionary.meaning(for: [surface, original.head, original.reading], reading: original.reading)
        let definition = Definition(head: original.head, reading: original.reading, chinese: nil, english: nil,
                                    dictionaryName: importedDictionary.info.name, dictionaryText: text)
        var occurrence = selected.occurrence
        occurrence.definition = definition
        lookup = Lookup(definition: definition, occurrence: occurrence)
    }
    func retryLookup() {
        requestModelLookup(lookup)
    }
    func regenerateLookup() {
        requestModelLookup(lookup, refresh: true)
    }
    func stopLookup() {
        cancelLookup()
    }
    private func requestModelLookup(_ selected: Lookup?, refresh: Bool = false) {
        modelChat.dismiss()
        sentenceAnalysis.clear()
        translation.clear()
        cancelLookup()
        guard let selected else {
            lookup = nil
            return
        }
        var settings = preferences.settings
        settings.source = .model
        // Keep the offline definition visible while a user-requested model lookup runs.
        lookup = selected
        querying = true
        let request = lookupRequest
        lookupTask = Task {
            do {
                let resolution = try await definitionResolver.resolve(selected, settings: settings,
                    savedWords: library.words, refresh: refresh, requireExactContext: true) {
                    try await fetchModel(selected.occurrence.context, settings)
                }
                guard !Task.isCancelled, request == lookupRequest else { return }
                var occurrence = selected.occurrence
                var definition = dictionary.addingDictionaryEnglish(to: resolution.definition)
                definition.dictionaryName = selected.definition.dictionaryName
                definition.dictionaryText = selected.definition.dictionaryText
                occurrence.definition = definition
                lookup = Lookup(definition: definition, occurrence: occurrence)
                reusedDefinition = resolution.reused
                cacheWarning = resolution.warning
            } catch {
                guard !Task.isCancelled, request == lookupRequest else { return }
                lookupFailure = error.localizedDescription
            }
            querying = false
            lookupTask = nil
        }
    }
    private func cancelLookup() {
        lookupTask?.cancel()
        lookupTask = nil
        lookupRequest = UUID()
        querying = false
        lookupFailure = nil
        reusedDefinition = false
        cacheWarning = nil
    }
    func saveSettings(_ settings: DefinitionSettings, apiKey: String) throws {
        try preferences.save(settings, apiKey: apiKey)
        sentenceAnalysis.clear()
        let selection = lookup?.range
        cancelLookup()
        if destination == .reading, let selection {
            showDictionary(dictionary.lookup(book: book, page: book.page, selection: selection))
        }
    }
    func show(_ word: SavedWord, at example: Occurrence) {
        openBook(example.bookID, page: example.page, offset: example.offset)
        guard book.id == example.bookID, book.page == example.page else { return }
        lookup = Lookup(definition: example.definition ?? word.definition, occurrence: example)
    }
    func contains(_ lookup: Lookup) -> Bool {
        guard let word = library.words.first(where: { $0.id == lookup.key }) else { return false }
        return word.examples.contains {
            let saved = $0.definition ?? word.definition
            return $0.samePlace(as: lookup.occurrence)
                && (saved == lookup.definition || (saved.source != nil && lookup.definition.source == nil))
        }
    }
    func hasSavedExample(_ lookup: Lookup) -> Bool {
        library.words.first(where: { $0.id == lookup.key })?.examples.contains(where: { $0.samePlace(as: lookup.occurrence) }) ?? false
    }
    func save(_ lookup: Lookup) {
        guard !querying, !contains(lookup) else { return }
        var candidate = library
        if let index = candidate.words.firstIndex(where: { $0.id == lookup.key }) {
            if let example = candidate.words[index].examples.firstIndex(where: { $0.samePlace(as: lookup.occurrence) }) {
                var occurrence = lookup.occurrence
                occurrence.id = candidate.words[index].examples[example].id
                candidate.words[index].examples[example] = occurrence
            } else {
                candidate.words[index].examples.append(lookup.occurrence)
            }
        } else {
            candidate.words.insert(SavedWord(definition: lookup.definition, examples: [lookup.occurrence]), at: 0)
        }
        candidate.words = dictionary.normalizedWords(candidate.words)
        if persist(candidate) { selectedWord = lookup.key }
    }
    func remove(_ word: SavedWord) {
        var candidate = library
        guard candidate.words.contains(where: { $0.id == word.id }) else { return }
        candidate.words.removeAll { $0.id == word.id }
        if persist(candidate), selectedSavedWord == nil { selectedWord = library.words.first?.id }
    }
    func remove(_ occurrence: Occurrence, from word: SavedWord) {
        var candidate = library
        guard let index = candidate.words.firstIndex(where: { $0.id == word.id }) else { return }
        candidate.words[index].examples.removeAll { $0.id == occurrence.id }
        if candidate.words[index].examples.isEmpty { candidate.words.remove(at: index) }
        if persist(candidate), selectedSavedWord == nil { selectedWord = library.words.first?.id }
    }
    func importDictionary() {
        guard !updatingDictionaries else { return }
        let panel = NSOpenPanel()
        panel.title = "导入本地词典"
        panel.prompt = "导入"
        panel.allowedContentTypes = [UTType(filenameExtension: "mdx", conformingTo: .data) ?? .data, .zip]
        guard panel.runModal() == .OK, let url = panel.url else { return }
        importDictionary(url)
    }

    func importDictionary(_ url: URL, resources: URL? = nil) {
        guard !updatingDictionaries else { return }
        let format = url.pathExtension.lowercased()
        guard ["mdx", "zip"].contains(format) else {
            dictionaryMessage = "请选择 MDX 或 Yomitan ZIP 词典。"
            return
        }
        updatingDictionaries = true
        dictionaryMessage = nil
        let files = dictionaryFiles
        Task {
            defer { updatingDictionaries = false }
            do {
                let parsed = try await EbookImport.read(url, resources: resources, timeout: 120)
                let name = format == "zip" ? parsed[0] : url.deletingPathExtension().lastPathComponent
                let chunks = format == "zip" ? Array(parsed.dropFirst()) : parsed
                let info = ImportedDictionaryInfo(id: UUID(), name: name)
                let (catalog, index) = try await Task.detached(priority: .userInitiated) {
                    var catalog = try files.catalog()
                    let index = try ImportedDictionaryIndex(info: info, chunks: chunks)
                    try FileManager.default.createDirectory(at: files.directory, withIntermediateDirectories: true)
                    try JSONEncoder().encode(chunks).write(to: files.file(for: info), options: .atomic)
                    catalog.dictionaries.append(info)
                    catalog.selected = info.id
                    do { try files.save(catalog) }
                    catch {
                        try? FileManager.default.removeItem(at: files.file(for: info))
                        throw error
                    }
                    return (catalog, index)
                }.value
                applyDictionary(catalog, index: index)
            } catch { dictionaryMessage = "词典导入失败。\(error.localizedDescription)" }
        }
    }

    func selectDictionary(_ id: UUID?) {
        guard !updatingDictionaries, id != selectedDictionary else { return }
        updatingDictionaries = true
        dictionaryMessage = nil
        let files = dictionaryFiles
        Task {
            defer { updatingDictionaries = false }
            do {
                let (catalog, index) = try await Task.detached(priority: .userInitiated) {
                    var catalog = try files.catalog()
                    var index: ImportedDictionaryIndex?
                    if let id {
                        guard let info = catalog.dictionaries.first(where: { $0.id == id }) else {
                            throw CocoaError(.fileNoSuchFile)
                        }
                        index = try files.load(info)
                    }
                    catalog.selected = id
                    try files.save(catalog)
                    return (catalog, index)
                }.value
                applyDictionary(catalog, index: index)
            } catch { dictionaryMessage = "无法切换词典。\(error.localizedDescription)" }
        }
    }

    private func applyDictionary(_ catalog: DictionaryCatalog, index: ImportedDictionaryIndex?) {
        importedDictionary = index
        dictionaryCatalog = catalog
        selectedDictionary = index?.info.id
        if destination == .reading, let lookup, lookup.definition.source == nil, !querying {
            showDictionary(dictionary.lookup(book: book, page: book.page, selection: lookup.range))
        }
    }

    func importBook() {
        guard !importing else { return }
        let panel = NSOpenPanel()
        panel.title = "导入阅读文件"
        panel.prompt = "导入"
        panel.allowedContentTypes = ["pdf", "epub", "mobi", "srt", "txt", "md"].compactMap { UTType(filenameExtension: $0, conformingTo: .data) }
        panel.allowsMultipleSelection = false
        guard panel.runModal() == .OK, let url = panel.url else { return }
        importBook(url)
    }
    func cancelImport() { importTask?.cancel() }
    func importBook(_ url: URL, ebookResources: URL? = nil) {
        guard !importing else { return }
        importing = true
        importTask = Task {
            defer { importing = false; importTask = nil }
            do {
                var new = try await BookImport.read(url, ebookResources: ebookResources)
                let marks = new.epubMarks ?? []
                new.epubMarks = nil
                try Task.checkCancellation()
                flushReadingProgress()
                var candidate = library
                let index: Int
                if let existing = candidate.books.firstIndex(where: { $0.name == new.name && $0.kind == new.kind && $0.pages == new.pages }) {
                    index = existing
                    candidate.books[index].removedFromShelf = nil
                    if let notes = new.sourceReadings { candidate.books[index].sourceReadings = notes }
                    if let markdown = new.markdown { candidate.books[index].markdown = markdown }
                    if let source = new.epubSourcePath { candidate.books[index].epubSourcePath = source }
                    let metadata = candidate.books[index].metadata ?? BookMetadata()
                    candidate.books[index].metadata = metadata.fillingMissing(from: new.metadata)
                    candidate.current = candidate.books[index].id
                } else {
                    index = candidate.books.count
                    candidate.books.append(new)
                    candidate.current = new.id
                }
                var skipped = new.skippedEpubMarks ?? 0
                if !marks.isEmpty {
                    let offsets = EpubOffsets(new.pages)
                    var known = Set(candidate.books[index].importedEpubIDs ?? [])
                    known.formUnion(candidate.notes.filter { $0.bookID == candidate.books[index].id }.map {
                        $0.epubID ?? "urn:uuid:\($0.id.uuidString.lowercased())"
                    })
                    for mark in marks where !known.contains(mark.id) {
                        if let note = offsets.note(mark, bookID: candidate.books[index].id) {
                            candidate.notes.insert(note, at: 0)
                            known.insert(mark.id)
                        } else { skipped += 1 }
                    }
                    candidate.books[index].importedEpubIDs = known.sorted()
                }
                if persist(candidate) {
                    modelChat.dismiss()
                    sentenceAnalysis.clear()
                    translation.clear()
                    cancelLookup()
                    lookup = nil
                    inNotebook = false
                    refreshTokens()
                    if skipped > 0 { failure = "正文已导入，有 \(skipped) 条内嵌批注无法读取或定位。" }
                }
            } catch is CancellationError {
                // Cancellation preserves the current book and all saved data.
            } catch { failure = error.localizedDescription }
        }
    }
}
