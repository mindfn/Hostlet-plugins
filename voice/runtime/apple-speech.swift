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
    guard args.count == 2 || (args.count == 3 && args[0] == "stream") else { throw Failure("需要音频路径和语言") }
    let requested = Locale(identifier: args[1] == "zh" ? "zh_CN" : args[1])
    guard SpeechTranscriber.isAvailable, let locale = locales.first(where: { $0.identifier == requested.identifier })
        ?? locales.first(where: { $0.language.languageCode == requested.language.languageCode }) else {
        throw Failure("本机未安装该语言的 Apple Speech 转写资源")
    }
    if args[0] == "stream", args.count == 3 {
        guard let rate = Double(args[2]) else { throw Failure("无效的录音采样率") }
        try await stream(locale: locale, rate: rate)
        return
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

@available(macOS 26, *)
func stream(locale: Locale, rate: Double) async throws {
    let transcriber = SpeechTranscriber(locale: locale, preset: .progressiveTranscription)
    let analyzer = SpeechAnalyzer(modules: [transcriber])
    guard let pcm = AVAudioFormat(commonFormat: .pcmFormatInt16, sampleRate: rate, channels: 1, interleaved: true),
          let format = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber], considering: pcm) else {
        throw Failure("Apple Speech 找不到可用的录音格式")
    }
    let (input, feed) = AsyncStream<AnalyzerInput>.makeStream()
    try await analyzer.prepareToAnalyze(in: format)
    try await analyzer.start(inputSequence: input)
    let output = Task {
        var finalized = ""
        var shown = ""
        for try await result in transcriber.results {
            let piece = String(result.text.characters)
            if result.isFinal { finalized += piece }
            let snapshot = result.isFinal ? finalized : finalized + piece
            if snapshot != shown {
                try emit(snapshot, final: false)
                shown = snapshot
            }
        }
        try emit(finalized, final: true)
    }
    do {
        try await Task.detached { try feedPCM(feed, from: pcm, to: format) }.value
        try await analyzer.finalizeAndFinishThroughEndOfInput()
        try await output.value
    } catch {
        output.cancel()
        await analyzer.cancelAndFinishNow()
        throw error
    }
}

private struct Transcript: Encodable {
    let text: String
    let final: Bool
}

private func emit(_ text: String, final: Bool) throws {
    var line = try JSONEncoder().encode(Transcript(text: text, final: final))
    line.append(10)
    try FileHandle.standardOutput.write(contentsOf: line)
}

@available(macOS 26, *)
private func feedPCM(_ feed: AsyncStream<AnalyzerInput>.Continuation, from pcm: AVAudioFormat, to format: AVAudioFormat) throws {
    defer { feed.finish() }
    let converter = pcm == format ? nil : AVAudioConverter(from: pcm, to: format)
    if pcm != format && converter == nil { throw Failure("无法转换录音格式") }
    let stdin = FileHandle.standardInput
    var tail = Data()
    while let data = try stdin.read(upToCount: 8192), !data.isEmpty {
        tail.append(data)
        let count = tail.count / 2
        if count == 0 { continue }
        guard let buffer = AVAudioPCMBuffer(pcmFormat: pcm, frameCapacity: AVAudioFrameCount(count)),
              let samples = buffer.int16ChannelData else { throw Failure("无法读入录音") }
        buffer.frameLength = AVAudioFrameCount(count)
        tail.copyBytes(to: UnsafeMutableBufferPointer(start: samples[0], count: count), from: tail.startIndex..<(tail.startIndex + count * 2))
        tail.removeFirst(count * 2)
        if let converter {
            let capacity = AVAudioFrameCount(ceil(Double(count) * format.sampleRate / pcm.sampleRate)) + 64
            guard let converted = AVAudioPCMBuffer(pcmFormat: format, frameCapacity: capacity) else {
                throw Failure("无法分配转写缓冲区")
            }
            var error: NSError?
            var supplied = false
            let status = converter.convert(to: converted, error: &error) { _, status in
                status.pointee = supplied ? .noDataNow : .haveData
                if supplied { return nil }
                supplied = true
                return buffer
            }
            if status == .error { throw error ?? Failure("无法转换录音格式") }
            if converted.frameLength > 0 { feed.yield(AnalyzerInput(buffer: converted)) }
        } else {
            feed.yield(AnalyzerInput(buffer: buffer))
        }
    }
    if !tail.isEmpty { throw Failure("录音末尾缺少采样字节") }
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
