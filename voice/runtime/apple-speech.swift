import AVFAudio
import Foundation
import Speech

@available(macOS 26, *)
func run() async throws {
    let args = Array(CommandLine.arguments.dropFirst())
    let locales = await SpeechTranscriber.installedLocales
    if args.first == "locales" {
        print(locales.map(\.identifier).joined(separator: "\n"))
        return
    }
    guard args.count == 2 else { throw Failure("需要音频路径和语言") }
    let requested = Locale(identifier: args[1] == "zh" ? "zh_CN" : args[1])
    guard SpeechTranscriber.isAvailable, let locale = locales.first(where: { $0.identifier == requested.identifier })
        ?? locales.first(where: { $0.language.languageCode == requested.language.languageCode }) else {
        throw Failure("本机未安装该语言的 Apple Speech 转写资源")
    }
    let transcriber = SpeechTranscriber(locale: locale, preset: .transcription)
    let analyzer = SpeechAnalyzer(modules: [transcriber])
    let output = Task {
        var pieces = [String]()
        for try await result in transcriber.results where result.isFinal {
            pieces.append(String(result.text.characters))
        }
        return pieces.joined()
    }
    try await analyzer.start(inputAudioFile: AVAudioFile(forReading: URL(fileURLWithPath: args[0])), finishAfterFile: true)
    print(try await output.value)
}

struct Failure: Error, CustomStringConvertible {
    let description: String
    init(_ description: String) { self.description = description }
}

do {
    if #available(macOS 26, *) { try await run() }
    else { throw Failure("Apple Speech 文件转写需要 macOS 26 或更新版本") }
} catch {
    FileHandle.standardError.write(Data("\(error)\n".utf8))
    exit(1)
}
