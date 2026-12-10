import AppKit
import AVFoundation
import Combine
import SwiftUI

/// VOICEVOX shares the pinned model and CPU runtime used by Kanji Islands.
@MainActor
final class LocalSpeech: NSObject, ObservableObject, AVAudioPlayerDelegate {
    static let shared = LocalSpeech()
    static let voices = [(2, "四国めたん"), (3, "ずんだもん"), (8, "春日部つむぎ"), (10, "雨晴はう")]
    @Published var style = 2 {
        didSet { UserDefaults.standard.set(style, forKey: "speechVoice"); stop() }
    }
    @Published private(set) var text = ""
    @Published private(set) var message = ""
    @Published private(set) var active = false
    private var generation = UUID()
    private var worker: SpeechWorker?
    private var synthesizing = false
    private var player: AVAudioPlayer?
    private var streamEngine: AVAudioEngine?
    private var streamNode: AVAudioPlayerNode?
    private var queuedBuffers = 0

    var credit: String { "VOICEVOX:" + (Self.voices.first { $0.0 == style }?.1 ?? "四国めたん") }

    override init() {
        super.init()
        let savedVoice = UserDefaults.standard.integer(forKey: "speechVoice")
        if Self.voices.contains(where: { $0.0 == savedVoice }) { style = savedVoice }
        NotificationCenter.default.addObserver(self, selector: #selector(shutDown), name: NSApplication.willTerminateNotification, object: nil)
    }

    @objc func stop() {
        generation = UUID()
        player?.stop()
        player = nil
        streamNode?.stop()
        streamEngine?.stop()
        streamNode = nil
        streamEngine = nil
        queuedBuffers = 0
        if synthesizing { discardWorker() }
        synthesizing = false
        active = false
        text = ""
        message = ""
    }

    private func discardWorker() {
        worker?.terminate()
        worker = nil
    }

    @objc private func shutDown() {
        stop()
        discardWorker()
    }

    private var cacheDirectory: URL {
        let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        let directory = ProcessInfo.processInfo.environment["YOMITOKI_DATA_DIRECTORY"].map { URL(fileURLWithPath: $0) }
            ?? support.appendingPathComponent("Yomitoki")
        return directory.appendingPathComponent("speech/voicevox")
    }

    private func openWorker(warm: Bool = false) throws -> SpeechWorker {
        if let worker, worker.process.isRunning { return worker }
        guard let executable = Bundle.main.resourceURL?.appendingPathComponent("voicevox-worker/voicevox-worker"),
              FileManager.default.isExecutableFile(atPath: executable.path) else {
            throw CocoaError(.fileNoSuchFile)
        }
        let worker = try SpeechWorker(executable: executable, cache: cacheDirectory, warm: warm)
        self.worker = worker
        return worker
    }

    func warmIfInstalled() {
        guard FileManager.default.fileExists(atPath: cacheDirectory.appendingPathComponent("ready.json").path) else { return }
        _ = try? openWorker(warm: true)
    }

    func speak(_ value: String) {
        let value = value.trimmingCharacters(in: .whitespacesAndNewlines)
        if active && text == value { stop(); return }
        stop()
        guard !value.isEmpty, value.utf16.count <= 8000 else {
            message = "请选择要朗读的文字（最多 8000 字符）。"
            return
        }
        let token = generation
        do {
            let worker = try openWorker()
            let request = try JSONSerialization.data(withJSONObject: ["text": value, "style": style])
            text = value
            active = true
            synthesizing = true
            message = "正在准备朗读…"
            Task.detached { [weak self] in
                do {
                    try await worker.synthesize(request) { response in
                        await self?.receive(response, token: token)
                    }
                } catch {
                    await self?.workerFailed(token: token)
                }
            }
        } catch {
            message = (error as? CocoaError)?.code == .fileNoSuchFile
                ? "缺少语音运行环境，请重新构建或安装应用。" : "朗读启动失败，请重试。"
        }
    }

    private func receive(_ response: SpeechResponse, token: UUID) {
        guard generation == token else { return }
        if response.isFinal { synthesizing = false }
        if let error = response.error {
            stop()
            message = error
        } else if let pcm = response.pcm {
            do {
                try enqueue(pcm, token: token)
            } catch {
                stop()
                message = "音频播放失败，请重试。"
            }
        } else if response.state == "complete" {
            finishStreamIfDrained()
        } else if let data = response.wav {
            do {
                guard data.count >= 44, data.count <= 64 * 1024 * 1024,
                      String(data: data.prefix(4), encoding: .ascii) == "RIFF" else { throw CocoaError(.fileReadCorruptFile) }
                player = try AVAudioPlayer(data: data)
                player?.delegate = self
                guard player?.play() == true else { throw CocoaError(.fileReadCorruptFile) }
                message = "正在朗读"
            } catch {
                active = false
                message = "音频播放失败，请重试。"
            }
        } else if response.state == "downloading", let done = response.done, let total = response.total, total > 0 {
            message = "正在下载语音资源 \(Int(done * 100 / total))% · 首次约 83 MB"
        } else if response.state == "synthesizing", streamEngine == nil {
            message = "正在合成语音…"
        }
    }

    // Schedule contiguous PCM on one audio timeline so packet boundaries are inaudible.
    private func enqueue(_ pcm: Data, token: UUID) throws {
        guard !pcm.isEmpty, pcm.count.isMultiple(of: 2), pcm.count <= 1024 * 1024,
              let format = AVAudioFormat(standardFormatWithSampleRate: 24_000, channels: 1),
              let buffer = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: AVAudioFrameCount(pcm.count / 2)),
              let samples = buffer.floatChannelData?[0] else { throw CocoaError(.fileReadCorruptFile) }
        buffer.frameLength = buffer.frameCapacity
        pcm.withUnsafeBytes { bytes in
            for i in 0..<Int(buffer.frameLength) {
                let sample = bytes.loadUnaligned(fromByteOffset: i * 2, as: Int16.self)
                samples[i] = Float(Int16(littleEndian: sample)) / 32768
            }
        }

        let node: AVAudioPlayerNode
        if let streamNode {
            node = streamNode
        } else {
            let engine = AVAudioEngine()
            node = AVAudioPlayerNode()
            engine.attach(node)
            engine.connect(node, to: engine.mainMixerNode, format: format)
            try engine.start()
            streamEngine = engine
            streamNode = node
        }
        queuedBuffers += 1
        node.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
            Task { @MainActor in
                guard let self, self.generation == token else { return }
                self.queuedBuffers -= 1
                self.finishStreamIfDrained()
            }
        }
        if !node.isPlaying { node.play() }
        if message != "正在朗读" { message = "正在朗读" }
    }

    private func finishStreamIfDrained() {
        guard !synthesizing, queuedBuffers == 0 else { return }
        stop()
        message = "朗读完成"
    }

    private func workerFailed(token: UUID) {
        guard generation == token else { return }
        stop()
        message = "朗读引擎已退出，请重试。"
    }

    nonisolated func audioPlayerDidFinishPlaying(_ player: AVAudioPlayer, successfully flag: Bool) {
        Task { @MainActor in
            guard self.player === player else { return }
            self.player = nil
            self.active = false
            self.message = flag ? "朗读完成" : "音频播放失败，请重试。"
        }
    }
}

private struct SpeechResponse: Decodable, Sendable {
    var state: String?
    var done: Double?
    var total: Double?
    var pcm: Data?
    var wav: Data?
    var error: String?
    var isFinal: Bool { wav != nil || error != nil || state == "complete" }
}

/// One request at a time. Cancelling pending synthesis discards this worker and its pipes.
private final class SpeechWorker: Sendable {
    let process = Process()
    private let input = Pipe()
    private let output = Pipe()

    init(executable: URL, cache: URL, warm: Bool) throws {
        process.executableURL = executable
        process.arguments = [cache.path] + (warm ? ["--warm"] : [])
        process.standardInput = input
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        _ = fcntl(input.fileHandleForWriting.fileDescriptor, F_SETNOSIGPIPE, 1)
        try process.run()
    }

    func terminate() {
        if process.isRunning { process.terminate() }
    }

    func synthesize(_ request: Data, receive: (SpeechResponse) async -> Void) async throws {
        let timeout = DispatchSource.makeTimerSource(queue: .global())
        timeout.setEventHandler { [weak self] in self?.terminate() }
        timeout.schedule(deadline: .now() + 600)
        timeout.resume()
        defer { timeout.cancel() }
        try input.fileHandleForWriting.write(contentsOf: request + Data([10]))
        var line = Data()
        while true {
            var chunk = output.fileHandleForReading.availableData
            guard !chunk.isEmpty else { throw CocoaError(.fileReadUnknown) }
            // Scan only new bytes; a long WAV can span thousands of pipe reads.
            while let end = chunk.firstIndex(of: 10) {
                line.append(chunk[..<end])
                let response = try JSONDecoder().decode(SpeechResponse.self, from: line)
                if !response.isFinal { timeout.schedule(deadline: .now() + 600) }
                else { timeout.cancel() }
                await receive(response)
                if response.isFinal { return }
                line.removeAll(keepingCapacity: true)
                chunk = chunk.suffix(from: end + 1)
            }
            line.append(chunk)
            guard line.count <= 90 * 1024 * 1024 else { throw CocoaError(.fileReadTooLarge) }
        }
    }
}

struct SpeechButton: View {
    @ObservedObject private var speech = LocalSpeech.shared
    let text: String
    var label = "朗读"
    var body: some View {
        let playing = speech.active && speech.text == text
        let action = playing ? "停止朗读" : label
        Button { speech.speak(text) } label: {
            Label(action, systemImage: playing ? "stop.fill" : "speaker.wave.2")
        }
        .labelStyle(.iconOnly)
        .buttonStyle(AppActionButtonStyle(quiet: true))
        .help(action)
    }
}

struct SpeechStatusView: View {
    @ObservedObject private var speech = LocalSpeech.shared
    var body: some View {
        if !speech.message.isEmpty {
            HStack(alignment: .firstTextBaseline, spacing: 12) {
                VStack(alignment: .leading, spacing: 3) {
                    Text(speech.message)
                    Text(speech.credit).foregroundStyle(AppTheme.secondary)
                }.font(.system(size: 12)).fixedSize(horizontal: false, vertical: true)
                Spacer(minLength: 4)
                let action = speech.active ? "停止朗读" : "关闭"
                Button(action: speech.stop) {
                    Label(action, systemImage: speech.active ? "stop.fill" : "xmark")
                }
                .labelStyle(.iconOnly)
                .buttonStyle(AppActionButtonStyle(quiet: true))
                .help(action)
            }.padding(10).background(AppTheme.surface)
        }
    }
}

struct SpeechSettingsView: View {
    @ObservedObject private var speech = LocalSpeech.shared
    var body: some View {
        Section("日语朗读") {
            Picker("VOICEVOX 角色", selection: $speech.style) {
                ForEach(LocalSpeech.voices, id: \.0) { voice in Text(voice.1).tag(voice.0) }
            }
            Text("首次朗读下载模型和词典（约 83 MB），之后可离线使用。\(speech.credit)")
                .font(.system(size: 12)).foregroundStyle(AppTheme.secondary)
            SpeechButton(text: "こんにちは。日本語の本を読みましょう。", label: "下载并试听")
            SpeechStatusView()
        }
    }
}

/// Expand Meikyo headword placeholders exactly as Kanji Islands does for speech.
enum MeikyoSpeech {
    static func expand(_ example: String, heading: String, head: String, reading: String) -> String {
        func hiragana(_ value: String) -> String {
            String(String.UnicodeScalarView(value.unicodeScalars.map { scalar in
                (0x30A1...0x30F6).contains(scalar.value) ? UnicodeScalar(scalar.value - 0x60)! : scalar
            }))
        }
        let headingReading = heading.components(separatedBy: CharacterSet(charactersIn: "［⟨（(")).first?.trimmingCharacters(in: .whitespaces) ?? ""
        let endingRange = headingReading.range(of: #"・[ぁ-ゖァ-ヺ]+$"#, options: .regularExpression)
        let ending = endingRange.map { String(headingReading[$0].dropFirst()) }
            ?? (heading.range(of: #"⟨[自他]?[上下]一⟩"#, options: .regularExpression) == nil ? "" : "る")
        let kana = hiragana(ending)
        let spelling = kana.isEmpty ? nil : [head, reading].first { hiragana($0).hasSuffix(kana) }
        let stem = spelling.map { String($0.dropLast(kana.count)) }
        let pattern = #"(\p{Nd}\s*[~～〜]\s*(?=\p{Nd}))|[~～〜](・(?=[ぁ-ゖァ-ヺ]))?"#
        guard let regex = try? NSRegularExpression(pattern: pattern) else { return example }
        let matches = regex.matches(in: example, range: NSRange(example.startIndex..., in: example))
        var result = example
        for match in matches.reversed() {
            guard match.range(at: 1).location == NSNotFound, let range = Range(match.range, in: result) else { continue }
            let dot = match.range(at: 2).location != NSNotFound
            result.replaceSubrange(range, with: dot ? (stem ?? head + "・") : head)
        }
        return result
    }
}
