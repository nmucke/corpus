import Foundation
import AVFoundation
import Speech

@main
struct Transcribe {
  static func main() async {
    let args = CommandLine.arguments
    guard args.count > 1 else { FileHandle.standardError.write("usage: transcribe <audiofile> [locale]\n".data(using:.utf8)!); exit(2) }
    let path = args[1]
    let localeID = args.count > 2 ? args[2] : "en-US"

    guard SpeechTranscriber.isAvailable else {
      FileHandle.standardError.write("SpeechTranscriber not available on this device\n".data(using:.utf8)!); exit(3)
    }

    let supported = await SpeechTranscriber.supportedLocales
    FileHandle.standardError.write("supportedLocales count=\(supported.count)\n".data(using:.utf8)!)
    let installed = await SpeechTranscriber.installedLocales
    FileHandle.standardError.write("installedLocales=\(installed.map{$0.identifier})\n".data(using:.utf8)!)

    guard let loc = supported.first(where: { $0.identifier(.bcp47).lowercased() == localeID.lowercased() })
                 ?? supported.first(where: { $0.identifier.hasPrefix("en") }) else {
      FileHandle.standardError.write("no suitable locale\n".data(using:.utf8)!); exit(4)
    }
    FileHandle.standardError.write("using locale \(loc.identifier)\n".data(using:.utf8)!)

    let transcriber = SpeechTranscriber(locale: loc,
        transcriptionOptions: [],
        reportingOptions: [],
        attributeOptions: [.audioTimeRange])

    // Ensure model assets are installed
    do {
      if let req = try await AssetInventory.assetInstallationRequest(supporting: [transcriber]) {
        FileHandle.standardError.write("downloading model assets...\n".data(using:.utf8)!)
        let t0 = Date()
        try await req.downloadAndInstall()
        FileHandle.standardError.write("model download took \(String(format:"%.1f", -t0.timeIntervalSinceNow))s\n".data(using:.utf8)!)
      } else {
        FileHandle.standardError.write("model already installed\n".data(using:.utf8)!)
      }
    } catch { FileHandle.standardError.write("asset install error: \(error)\n".data(using:.utf8)!) }

    guard let analyzerFormat = await SpeechAnalyzer.bestAvailableAudioFormat(compatibleWith: [transcriber]) else {
      FileHandle.standardError.write("no analyzer format\n".data(using:.utf8)!); exit(5)
    }

    let (stream, cont) = AsyncStream<AnalyzerInput>.makeStream()
    let analyzer = SpeechAnalyzer(modules: [transcriber])

    // Collect results concurrently
    let collector = Task { () -> [(Double, Double, String)] in
      var out: [(Double, Double, String)] = []
      do {
        for try await r in transcriber.results {
          let txt = String(r.text.characters)
          let s = CMTimeGetSeconds(r.range.start)
          let e = CMTimeGetSeconds(r.range.end)
          out.append((s, e, txt))
        }
      } catch { FileHandle.standardError.write("results error: \(error)\n".data(using:.utf8)!) }
      return out
    }

    do {
      try await analyzer.start(inputSequence: stream)
      let file = try AVAudioFile(forReading: URL(fileURLWithPath: path))
      let inFormat = file.processingFormat
      let conv = AVAudioConverter(from: inFormat, to: analyzerFormat)!
      let chunk: AVAudioFrameCount = 16384
      var pos: AVAudioFramePosition = 0
      while pos < file.length {
        let buf = AVAudioPCMBuffer(pcmFormat: inFormat, frameCapacity: chunk)!
        try file.read(into: buf, frameCount: chunk)
        if buf.frameLength == 0 { break }
        pos += AVAudioFramePosition(buf.frameLength)
        let ratio = analyzerFormat.sampleRate / inFormat.sampleRate
        let outCap = AVAudioFrameCount(Double(buf.frameLength) * ratio) + 1024
        let outBuf = AVAudioPCMBuffer(pcmFormat: analyzerFormat, frameCapacity: outCap)!
        var err: NSError?
        var supplied = false
        conv.convert(to: outBuf, error: &err) { _, st in
          if supplied { st.pointee = .noDataNow; return nil }
          supplied = true; st.pointee = .haveData; return buf
        }
        if let err { FileHandle.standardError.write("convert error: \(err)\n".data(using:.utf8)!); break }
        if outBuf.frameLength > 0 { cont.yield(AnalyzerInput(buffer: outBuf)) }
      }
      cont.finish()
      try await analyzer.finalizeAndFinishThroughEndOfInput()
    } catch {
      cont.finish()
      FileHandle.standardError.write("analyze error: \(error)\n".data(using:.utf8)!); exit(6)
    }

    let results = await collector.value
    // Emit JSON
    var segs: [[String: Any]] = []
    var full = ""
    for (s, e, t) in results { segs.append(["start": s, "end": e, "text": t]); full += t }
    let obj: [String: Any] = ["locale": loc.identifier, "text": full, "segments": segs]
    if let d = try? JSONSerialization.data(withJSONObject: obj, options: [.prettyPrinted]) {
      FileHandle.standardOutput.write(d)
    }
  }
}
