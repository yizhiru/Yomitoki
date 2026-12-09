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
    private var process: Process?
    private var player: AVAudioPlayer?

    var credit: String { "VOICEVOX:" + (Self.voices.first { $0.0 == style }?.1 ?? "四国めたん") }

    override init() {
        super.init()
        let savedVoice = UserDefaults.standard.integer(forKey: "speechVoice")
        if Self.voices.contains(where: { $0.0 == savedVoice }) { style = savedVoice }
        NotificationCenter.default.addObserver(self, selector: #selector(stop), name: NSApplication.willTerminateNotification, object: nil)
    }

    @objc func stop() {
        generation = UUID()
        player?.stop()
        player = nil
        if let process, process.isRunning { process.terminate() }
        process = nil
        active = false
        text = ""
        message = ""
    }

    func speak(_ value: String) {
        if active && text == value { stop(); return }
        stop()
        let value = value.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !value.isEmpty, value.utf16.count <= 8000 else {
            message = "请选择要朗读的文字（最多 8000 字符）。"
            return
        }
        guard let resources = Bundle.main.resourceURL else { return }
        let executable = resources.appendingPathComponent("voicevox-worker/voicevox-worker")
        guard FileManager.default.isExecutableFile(atPath: executable.path) else {
            message = "缺少语音运行环境，请重新构建或安装应用。"
            return
        }
        let support = FileManager.default.urls(for: .applicationSupportDirectory, in: .userDomainMask)[0]
        let directory = ProcessInfo.processInfo.environment["YOMITOKI_DATA_DIRECTORY"].map { URL(fileURLWithPath: $0) }
            ?? support.appendingPathComponent("Yomitoki")
        let cache = directory.appendingPathComponent("speech/voicevox")
        let process = Process(), input = Pipe(), output = Pipe()
        process.executableURL = executable
        process.arguments = [cache.path]
        process.standardInput = input
        process.standardOutput = output
        process.standardError = FileHandle.nullDevice
        let token = generation
        do {
            try process.run()
            self.process = process
            text = value
            active = true
            message = "正在准备朗读，首次使用会下载约 83 MB 语音资源…"
            let request = try JSONSerialization.data(withJSONObject: ["text": value, "style": style])
            try input.fileHandleForWriting.write(contentsOf: request + Data([10]))
            try input.fileHandleForWriting.close()
            Task.detached { [weak self] in
                let timeout = DispatchWorkItem { if process.isRunning { process.terminate() } }
                DispatchQueue.global().asyncAfter(deadline: .now() + 600, execute: timeout)
                defer { timeout.cancel() }
                var buffer = Data()
                while true {
                    let chunk = output.fileHandleForReading.availableData
                    if chunk.isEmpty { break }
                    buffer.append(chunk)
                    if buffer.count > 90 * 1024 * 1024 { process.terminate(); break }
                    while let end = buffer.firstIndex(of: 10) {
                        let line = buffer[..<end]
                        buffer.removeSubrange(...end)
                        if let message = try? JSONDecoder().decode(SpeechResponse.self, from: Data(line)) {
                            await self?.receive(message, token: token)
                        }
                    }
                }
                process.waitUntilExit()
                await self?.finished(token: token)
            }
        } catch {
            stop()
            message = "朗读启动失败，请重试。"
        }
    }

    private func receive(_ response: SpeechResponse, token: UUID) {
        guard generation == token else { return }
        if let error = response.error {
            active = false
            message = error
        } else if let encoded = response.wav, let data = Data(base64Encoded: encoded) {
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
        } else if response.state == "synthesizing" {
            message = "正在合成语音…"
        }
    }

    private func finished(token: UUID) {
        guard generation == token else { return }
        process = nil
        if active && player == nil {
            active = false
            message = "朗读引擎已退出，请重试。"
        }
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
    var wav: String?
    var error: String?
}

struct SpeechButton: View {
    @ObservedObject private var speech = LocalSpeech.shared
    let text: String
    var label = "朗读"
    var body: some View {
        Button { speech.speak(text) } label: {
            Label(speech.active && speech.text == text ? "停止朗读" : label,
                  systemImage: speech.active && speech.text == text ? "stop.fill" : "speaker.wave.2")
        }
        .buttonStyle(AppActionButtonStyle())
        .help(text)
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
                if speech.active { Button("停止朗读", action: speech.stop).buttonStyle(AppActionButtonStyle()) }
                else { Button("关闭", action: speech.stop).buttonStyle(AppActionButtonStyle()) }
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
