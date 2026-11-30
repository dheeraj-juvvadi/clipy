// Parakeet TDT 0.6B on the Apple Neural Engine for Mac local transcripts.
//
// A thin C surface over FluidAudio's batch ASR (`AsrModels` + `AsrManager`),
// loaded by `src/parakeet_ane.rs` with dlopen on macOS 14+ only. It runs on a
// sealed take after Stop, like the downloaded sherpa-onnx models in
// `transcription_models.rs`; Apple Speech still writes the live transcript.
//
// Entry points (all prefixed `clipy_pk_`):
//   abi_version      the contract version Rust checks before using anything
//                    else (2: vocabulary boosting)
//   installed        whether a model's files are complete on disk (no
//                    download)
//   boost_installed  whether the keyword spotter for vocabulary boosting is
//                    complete on disk (no download)
//   download         blocking download + Core ML compile warm-up, with
//                    progress and cancel callbacks; NULL on success or an
//                    owned error. The English model also fetches the spotter.
//   transcribe       blocking transcription of 16 kHz mono float samples,
//                    with the dictionary's boosting terms as a JSON array
//                    `[{"text","aliases"}]`; owned JSON
//                    `{"words":[{"t","s","e"}],"text","durationMs"}` or
//                    `{"error":...}`
//   supports         1 when this library knows a model code. Optional and
//                    added after contract 2 with Parakeet Ultra (code 4):
//                    Rust lists a model past 2 and 3 only when this says
//                    so, so an older library hides Ultra instead of failing
//                    its download.
//   unload           drops every loaded model, spotter and boosting session
//                    now, before Remove model deletes files. Optional: Rust
//                    looks it up but does not require it, so the contract
//                    stays 2. Deleting is done in Rust
//                    (`fluidaudio_paths.rs`), which removes only Clipy's
//                    own model folders, never the rest of FluidAudio's
//                    shared folder.
//   free             frees any string returned above
//
// Vocabulary boosting (the transcription dictionary): FluidAudio's
// `VocabularyBoostingSession` runs Parakeet CTC 110M (a separate ~103 MB
// Core ML model, "Approach 2" in FluidAudio's CustomVocabulary.md) over the
// same audio, spots the dictionary's terms and rescores the TDT transcript,
// replacing a span only when the term wins on acoustics too. Thresholds are
// FluidAudio's dictation settings (`cbw: 0, minSimilarity: 0.7`), which
// replace far fewer correctly heard words than its recall-tuned defaults.
// English model only: the spotter's vocabulary is English. It runs only
// when the spotter is already on disk (never downloads here), and any
// failure keeps the plain transcript.
//
// Model codes: 2 = Parakeet TDT 0.6B v2 (English), 3 = v3 (25 European
// languages), 4 = Parakeet Ultra (Moondream's post-training of v3, same
// architecture, contract and 25 languages; FluidAudio's `.ultra`, Core ML
// build by FluidInference, CC-BY-4.0). Ultra's download is pinned to one
// Hugging Face commit (`pinnedRevisions`), so a later push to that repo
// cannot change what this build loads, and after a fresh download its
// weight files are checked against the SHA-256 that commit lists
// (`pinnedWeights`); a mismatch deletes the folder and fails. Files live where FluidAudio keeps them,
// ~/Library/Application Support/FluidAudio/Models/<repo>, so another
// FluidAudio app's download is reused. Nothing here downloads unless
// `download` is called: from Settings, or the app's automatic download of
// its default model, which the user can cancel.
//
// Threading: every entry point is called from a plain Rust thread, never the
// Swift cooperative pool, so blocking it on a semaphore while a detached task
// does the async work is safe (same pattern as `speech_analyzer.swift`).

import CoreML
import CryptoKit
import FluidAudio
import Foundation

private let abiVersion: Int32 = 2

/// FluidAudio's keyword spotter for vocabulary boosting.
private let boostVariant: CtcModelVariant = .ctc110m
/// At most this many boosting terms are used (Rust sends at most 100 too).
private let maxBoostTerms = 100
/// Download sizes in MB, to weigh the two downloads in one progress bar.
private let tdtMegabytes = 465.0
private let boostMegabytes = 103.0

/// Whether model `code` gets the dictionary as boosting terms: the English
/// model only, since the spotter is English.
private func boostsDictionary(_ code: Int32) -> Bool { code == 2 }

/// The spotter's Core ML models, vocabulary and tokenizer are all on disk.
/// `CtcModels.load` downloads a missing file itself, so this is checked
/// first and nothing ever downloads outside `clipy_pk_download`.
private func boostFilesPresent() -> Bool {
    let directory = CtcModels.defaultCacheDirectory(for: boostVariant)
    return CtcModels.modelsExist(at: directory)
        && FileManager.default.fileExists(atPath: directory.appendingPathComponent("tokenizer.json").path)
}

private struct BoostTermInput: Decodable {
    let text: String
    let aliases: [String]?
}

/// The terms Rust sent (`parakeet_ane::terms_json`), bounded and tidied.
private func boostTerms(_ raw: UnsafePointer<CChar>?) -> (terms: [CustomVocabularyTerm], key: String) {
    guard let raw else { return ([], "") }
    let json = String(cString: raw)
    guard let data = json.data(using: .utf8),
          let decoded = try? JSONDecoder().decode([BoostTermInput].self, from: data)
    else { return ([], "") }
    let terms = decoded.prefix(maxBoostTerms).compactMap { input -> CustomVocabularyTerm? in
        let text = input.text.trimmingCharacters(in: .whitespacesAndNewlines)
        guard !text.isEmpty else { return nil }
        let aliases = (input.aliases ?? [])
            .map { $0.trimmingCharacters(in: .whitespacesAndNewlines) }
            .filter { !$0.isEmpty }
        return CustomVocabularyTerm(text: text, aliases: aliases.isEmpty ? nil : aliases)
    }
    return (terms, terms.isEmpty ? "" : json)
}

private func isWordCharacter(_ character: Character) -> Bool {
    character.isLetter || character.isNumber
}

/// Applies the rescorer's replacements to the words it indexed (the words
/// `buildWordTimings(from:)` groups from the same token timings, counted
/// before any replacement). A span becomes one word over the span's time,
/// keeping the punctuation before its first word and after its last.
/// Replacements without a contiguous word range, or overlapping an earlier
/// one, are skipped; the Rust spelling pass still runs afterwards.
private func applyReplacements(
    _ words: [WordTiming],
    _ replacements: [VocabularyRescorer.RescoringResult]
) -> [WordTiming] {
    let spans = replacements
        .compactMap { result -> (Range<Int>, String)? in
            guard result.shouldReplace, let range = result.wordRange,
                  let word = result.replacementWord?.trimmingCharacters(in: .whitespaces), !word.isEmpty,
                  !range.isEmpty, range.lowerBound >= 0, range.upperBound <= words.count
            else { return nil }
            return (range, word)
        }
        .sorted { $0.0.lowerBound < $1.0.lowerBound }
    guard !spans.isEmpty else { return words }
    var out: [WordTiming] = []
    var next = 0
    for (range, replacement) in spans where range.lowerBound >= next {
        out.append(contentsOf: words[next..<range.lowerBound])
        let first = words[range.lowerBound]
        let last = words[range.upperBound - 1]
        let opening = String(first.word.prefix(while: { !isWordCharacter($0) }))
        let closing = String(last.word.reversed().prefix(while: { !isWordCharacter($0) }).reversed())
        var word = replacement
        if !opening.isEmpty, opening.count < first.word.count, !word.hasPrefix(opening) { word = opening + word }
        if !closing.isEmpty, closing.count < last.word.count, !word.hasSuffix(closing) { word += closing }
        out.append(WordTiming(word: word, startTime: first.startTime, endTime: last.endTime))
        next = range.upperBound
    }
    out.append(contentsOf: words[next...])
    return out
}

/// Unloaded this long after the last transcription, so a menu-bar app does
/// not keep ~0.5 GB of Core ML models resident between takes.
private let idleUnloadSeconds: UInt64 = 120

private func modelVersion(for code: Int32) -> AsrModelVersion? {
    switch code {
    case 2: return .v2
    case 3: return .v3
    case 4: return .ultra
    default: return nil
    }
}

/// Hugging Face commits the downloads are pinned to, by FluidAudio's
/// upstream repository path. FluidAudio 0.18.5 fetches v2 and v3 from
/// `main` (unchanged here, so existing installs are not fetched again);
/// Ultra is new, so it starts pinned. Checked 2026-11-30: the commit of
/// FluidInference/parakeet-ultra-coreml with the int8 encoder (595 MB).
private let pinnedRevisions: [String: String] = [
    "FluidInference/parakeet-ultra-coreml": "95eaa59a39d4394f047a4dc5cce480388a60d1b6"
]

/// SHA-256 of the weight files of a pinned model, by model code, from the
/// pinned commit's Hugging Face listing (the LFS object ids). The small
/// metadata files are left to FluidAudio's size check.
private let pinnedWeights: [Int32: (folder: String, files: [String: String])] = [
    4: (
        folder: "parakeet-ultra-coreml",
        files: [
            "Encoder.mlmodelc/weights/weight.bin":
                "315ba01f33cadbf601d43ac7f5c86208b7aa75fdaa34705c9869d5abe3521c9b",
            "Decoder.mlmodelc/weights/weight.bin":
                "02a0d219f281b9665bc10c8768649403b2eebbbf4b44c627041d948e0de11bb4",
            "JointDecisionv3.mlmodelc/weights/weight.bin":
                "3f310b85b82341c53ec383025ab094a4e462ee1c592e1ad7c6bfe39cff66ca25",
            "Preprocessor.mlmodelc/weights/weight.bin":
                "129b76e3aeafa8afa3ea76d995b964b145fe83700d579f6ff42c4c38fa0968ea",
        ]
    )
]

/// Checks a freshly downloaded pinned model's weights against
/// `pinnedWeights`. On a mismatch or a missing file it deletes that model's
/// own folder (only when the folder has the expected name) and throws, so
/// nothing unverified is ever loaded. Models without pins pass.
private func verifyPinned(_ code: Int32, in directory: URL) throws {
    guard let pins = pinnedWeights[code] else { return }
    func fail() -> Failure {
        if directory.lastPathComponent == pins.folder {
            try? FileManager.default.removeItem(at: directory)
        }
        return Failure(message: "The downloaded model did not match its checksum and was removed. Try again.")
    }
    for (path, expected) in pins.files.sorted(by: { $0.key < $1.key }) {
        try Task.checkCancellation()
        guard let handle = try? FileHandle(forReadingFrom: directory.appendingPathComponent(path)) else {
            throw fail()
        }
        defer { try? handle.close() }
        var hasher = SHA256()
        while let chunk = try handle.read(upToCount: 4 << 20), !chunk.isEmpty {
            hasher.update(data: chunk)
        }
        let digest = hasher.finalize().map { String(format: "%02x", $0) }.joined()
        guard digest == expected else { throw fail() }
    }
}

/// Applies `pinnedRevisions` once, before any download or install check.
private let pinRevisions: Void = {
    var overrides = ModelRegistry.revisionOverrides
    for (repo, revision) in pinnedRevisions where overrides[repo] == nil {
        overrides[repo] = revision
    }
    ModelRegistry.revisionOverrides = overrides
}()

private func copyOut(_ value: String) -> UnsafeMutablePointer<CChar>? {
    strdup(value)
}

private func jsonOut(_ object: [String: Any]) -> UnsafeMutablePointer<CChar>? {
    guard let data = try? JSONSerialization.data(withJSONObject: object),
          let text = String(data: data, encoding: .utf8)
    else { return copyOut("{\"error\":\"Parakeet produced unreadable output.\"}") }
    return copyOut(text)
}

private func describe(_ error: Error) -> String {
    if error is CancellationError { return "cancelled" }
    return (error as? LocalizedError)?.errorDescription ?? String(describing: error)
}

private struct Failure: LocalizedError {
    let message: String
    var errorDescription: String? { message }
}

public typealias ProgressCallback = @convention(c) (UnsafeMutableRawPointer?, Double) -> Void
public typealias CancelledCallback = @convention(c) (UnsafeMutableRawPointer?) -> Int32

/// The caller's context and callbacks, carried into a detached task. The
/// caller keeps `context` alive until the entry point returns, and the
/// callbacks are only invoked before that (see `runBlocking`).
private struct Callbacks: @unchecked Sendable {
    let context: UnsafeMutableRawPointer?
    let progress: ProgressCallback?
    let cancelled: CancelledCallback?

    var isCancelled: Bool { (cancelled?(context) ?? 0) != 0 }
}

/// Holds a detached task's result for the thread waiting on it. Once the
/// waiter returns, later progress reports are dropped so a callback can never
/// run after the Rust context it points at is gone.
private final class Waiter<T>: @unchecked Sendable {
    private let lock = NSLock()
    private var stored: Result<T, Error>?
    private var closed = false
    let done = DispatchSemaphore(value: 0)

    func finish(_ value: Result<T, Error>) {
        lock.lock()
        stored = value
        lock.unlock()
        done.signal()
    }

    func take() -> Result<T, Error>? {
        lock.lock(); defer { lock.unlock() }
        return stored
    }

    /// Runs `body` only while the waiter is still listening.
    func ifOpen(_ body: () -> Void) {
        lock.lock(); defer { lock.unlock() }
        if !closed { body() }
    }

    func close() {
        lock.lock(); closed = true; lock.unlock()
    }
}

/// Runs `body` on a detached task and waits for it, polling `cancelled` every
/// 200 ms and cancelling the task when it says so. A cancelled call returns as
/// soon as it is noticed; the task may finish in the background, but every
/// input it uses was copied first and its result is discarded.
private func runBlocking<T>(
    _ callbacks: Callbacks,
    priority: TaskPriority? = nil,
    _ body: @escaping @Sendable (Waiter<T>) async throws -> T
) -> Result<T, Error> {
    let waiter = Waiter<T>()
    let task = Task.detached(priority: priority) {
        do {
            waiter.finish(.success(try await body(waiter)))
        } catch {
            waiter.finish(.failure(error))
        }
    }
    while waiter.done.wait(timeout: .now() + .milliseconds(200)) == .timedOut {
        if callbacks.isCancelled {
            task.cancel()
            waiter.close()
            return .failure(CancellationError())
        }
    }
    waiter.close()
    return waiter.take() ?? .failure(Failure(message: "Parakeet stopped without a result."))
}

/// FluidAudio's download runs one operation per model file (preprocessor,
/// encoder, decoder, joint), each reporting its own 0...1. This turns that
/// into one rising fraction, weighted roughly by file size (the encoder is
/// ~95% of the bytes for v2, v3 and Ultra).
private final class ProgressSmoother: @unchecked Sendable {
    private let lock = NSLock()
    private let weights: [Double] = [0.01, 0.93, 0.04, 0.02]
    private var stage = -1
    private var last = 0.0
    private var reported = 0.0

    func overall(_ progress: DownloadProgress) -> Double {
        lock.lock(); defer { lock.unlock() }
        let fraction = min(max(progress.fractionCompleted, 0), 1)
        var restarted = fraction + 0.05 < last
        if case .listing = progress.phase, last > 0 { restarted = true }
        if stage < 0 || restarted {
            stage = min(stage + 1, weights.count - 1)
        }
        last = fraction
        let before = weights.prefix(stage).reduce(0, +)
        let value = min(before + weights[stage] * fraction, 0.99)
        reported = max(reported, value)
        return reported
    }
}

/// One loaded model at a time, reused across takes and unloaded when idle,
/// with the keyword spotter and the boosting session for the last
/// dictionary.
private actor EngineCache {
    static let shared = EngineCache()

    private var loadedVersion: AsrModelVersion?
    private var current: AsrManager?
    private var generation = 0
    private var spotter: CtcModels?
    private var session: VocabularyBoostingSession?
    private var sessionKey = ""

    /// A boosting session for `terms`, reused while the dictionary (`key`)
    /// stays the same. Call only when `boostFilesPresent()`.
    func boostingSession(terms: [CustomVocabularyTerm], key: String) async throws -> VocabularyBoostingSession {
        generation += 1
        if let session, sessionKey == key { return session }
        let models: CtcModels
        if let spotter {
            models = spotter
        } else {
            models = try await CtcModels.load(
                from: CtcModels.defaultCacheDirectory(for: boostVariant), variant: boostVariant)
            spotter = models
        }
        let made = try await VocabularyBoostingSession(
            vocabulary: CustomVocabularyContext(terms: terms),
            ctcModels: models,
            thresholds: .init(cbw: 0, minSimilarity: 0.7)
        )
        session = made
        sessionKey = key
        return made
    }

    func loadedManager(for version: AsrModelVersion) async throws -> AsrManager {
        generation += 1
        if let current, loadedVersion == version { return current }
        await current?.cleanup()
        current = nil
        loadedVersion = nil
        let directory = AsrModels.defaultCacheDirectory(for: version)
        guard AsrModels.modelsExist(at: directory, version: version) else {
            throw Failure(message: "The Parakeet model is not downloaded. Download it in Settings → Transcription.")
        }
        let models = try await AsrModels.load(from: directory, version: version)
        let loaded = AsrManager(config: .default)
        try await loaded.loadModels(models)
        current = loaded
        loadedVersion = version
        return loaded
    }

    func scheduleUnload() {
        let scheduled = generation
        Task {
            try? await Task.sleep(nanoseconds: idleUnloadSeconds * 1_000_000_000)
            await self.unload(ifStill: scheduled)
        }
    }

    /// Drops everything loaded, before Remove deletes the files.
    func unloadNow() async {
        generation += 1
        session = nil
        sessionKey = ""
        spotter = nil
        if let current { await current.cleanup() }
        current = nil
        loadedVersion = nil
    }

    private func unload(ifStill scheduled: Int) async {
        guard scheduled == generation else { return }
        session = nil
        sessionKey = ""
        spotter = nil
        guard let current else { return }
        await current.cleanup()
        self.current = nil
        loadedVersion = nil
    }
}

@_cdecl("clipy_pk_abi_version")
public func clipy_pk_abi_version() -> Int32 {
    abiVersion
}

@_cdecl("clipy_pk_free")
public func clipy_pk_free(_ value: UnsafeMutablePointer<CChar>?) {
    free(value)
}

/// 1 when the model's files are complete on disk, 0 otherwise. Never
/// downloads and never loads a model.
@_cdecl("clipy_pk_installed")
public func clipy_pk_installed(_ code: Int32) -> Int32 {
    _ = pinRevisions
    guard let version = modelVersion(for: code) else { return 0 }
    let directory = AsrModels.defaultCacheDirectory(for: version)
    return AsrModels.modelsExist(at: directory, version: version) ? 1 : 0
}

/// 1 when this library knows model `code` (2, 3 and, since Ultra, 4).
/// Optional: Rust treats a library without it as knowing 2 and 3 only.
@_cdecl("clipy_pk_supports")
public func clipy_pk_supports(_ code: Int32) -> Int32 {
    modelVersion(for: code) == nil ? 0 : 1
}

/// 1 when the keyword spotter for vocabulary boosting is complete on disk.
@_cdecl("clipy_pk_boost_installed")
public func clipy_pk_boost_installed() -> Int32 {
    boostFilesPresent() ? 1 : 0
}

/// Downloads the model and warms Core ML's compiled cache for the Neural
/// Engine, then, for the English model, the keyword spotter. Files already
/// on disk are skipped, so this also adds the spotter to an install made
/// before it existed. Blocking. NULL on success, otherwise an owned error
/// string ("cancelled" when the cancel callback stopped it). A spotter that
/// fails to download is not an error: the model works without it, and
/// Settings offers it again.
@_cdecl("clipy_pk_download")
public func clipy_pk_download(
    _ code: Int32,
    _ context: UnsafeMutableRawPointer?,
    _ progress: ProgressCallback?,
    _ cancelled: CancelledCallback?
) -> UnsafeMutablePointer<CChar>? {
    _ = pinRevisions
    guard let version = modelVersion(for: code) else { return copyOut("Unknown Parakeet model.") }
    let callbacks = Callbacks(context: context, progress: progress, cancelled: cancelled)
    let smoother = ProgressSmoother()
    let tdtPresent = AsrModels.modelsExist(at: AsrModels.defaultCacheDirectory(for: version), version: version)
    let wantsSpotter = boostsDictionary(code) && !boostFilesPresent()
    // The share of the bar the model's own files take; the rest is the spotter.
    let tdtShare: Double = {
        guard wantsSpotter else { return 1 }
        if tdtPresent { return 0 }
        return tdtMegabytes / (tdtMegabytes + boostMegabytes)
    }()
    // The app's automatic download of its default model calls in from a
    // thread it lowered to utility QoS; the download and Core ML's compile
    // then run at utility too, below anything the user is doing.
    let background = qos_class_self().rawValue <= QOS_CLASS_UTILITY.rawValue
    let result: Result<Void, Error> = runBlocking(callbacks, priority: background ? .utility : nil) { waiter in
        let directory = try await AsrModels.download(
            version: version,
            progressHandler: { report in
                let fraction = smoother.overall(report) * tdtShare
                waiter.ifOpen { callbacks.progress?(callbacks.context, fraction) }
            }
        )
        guard AsrModels.modelsExist(at: directory, version: version) else {
            throw Failure(message: "The Parakeet download finished incomplete. Try again.")
        }
        // Only files this call fetched: a model already on disk may be
        // another FluidAudio app's copy, which is not ours to delete.
        if !tdtPresent {
            try verifyPinned(code, in: directory)
        }
        guard wantsSpotter else { return }
        do {
            try Task.checkCancellation()
            try await CtcModels.download(
                variant: boostVariant,
                progressHandler: { report in
                    let part = min(max(report.fractionCompleted, 0), 1)
                    let fraction = min(tdtShare + (1 - tdtShare) * part, 0.99)
                    waiter.ifOpen { callbacks.progress?(callbacks.context, fraction) }
                }
            )
        } catch {
            // A cancel stops the whole download; any other spotter failure
            // leaves a working model without vocabulary boosting.
            if error is CancellationError || Task.isCancelled { throw error }
        }
    }
    switch result {
    case .success: return nil
    case .failure(let error): return copyOut(describe(error))
    }
}

/// Unloads every loaded model, the keyword spotter and the boosting session
/// now, so Remove model can delete their files. Blocking. Deletes nothing:
/// Rust removes only Clipy's own model folders (`fluidaudio_paths.rs`).
@_cdecl("clipy_pk_unload")
public func clipy_pk_unload() {
    let callbacks = Callbacks(context: nil, progress: nil, cancelled: nil)
    let _: Result<Void, Error> = runBlocking(callbacks) { _ in
        await EngineCache.shared.unloadNow()
    }
}

/// Transcribes `count` samples of 16 kHz mono float PCM. Blocking. Returns an
/// owned JSON string: word timings in milliseconds from the start of the
/// samples, or `{"error":...}`.
@_cdecl("clipy_pk_transcribe")
public func clipy_pk_transcribe(
    _ code: Int32,
    _ samples: UnsafePointer<Float>?,
    _ count: Int,
    _ termsJson: UnsafePointer<CChar>?,
    _ context: UnsafeMutableRawPointer?,
    _ cancelled: CancelledCallback?
) -> UnsafeMutablePointer<CChar>? {
    guard let version = modelVersion(for: code) else { return jsonOut(["error": "Unknown Parakeet model."]) }
    guard let samples, count > 0 else { return jsonOut(["error": "No audio to transcribe."]) }
    guard count >= ASRConstants.minimumRequiredSamples(forSampleRate: ASRConstants.sampleRate) else {
        return jsonOut(["error": "The recording is too short for Parakeet."])
    }
    // FluidAudio takes a Swift array, so the copy happens anyway; doing it
    // here means a cancelled call can return while the task still runs.
    let audio = Array(UnsafeBufferPointer(start: samples, count: count))
    // Copied before returning to the caller, like the samples.
    let boost: (terms: [CustomVocabularyTerm], key: String) =
        boostsDictionary(code) ? boostTerms(termsJson) : (terms: [], key: "")
    let callbacks = Callbacks(context: context, progress: nil, cancelled: cancelled)
    let result: Result<[String: Any], Error> = runBlocking(callbacks) { _ in
        let manager = try await EngineCache.shared.loadedManager(for: version)
        defer { Task { await EngineCache.shared.scheduleUnload() } }
        try Task.checkCancellation()
        var decoderState = TdtDecoderState.make(decoderLayers: await manager.decoderLayerCount)
        let transcription = try await manager.transcribe(audio, decoderState: &decoderState)
        let tokenTimings = transcription.tokenTimings ?? []
        var wordTimings = buildWordTimings(from: tokenTimings)
        var text = transcription.text
        var boosted = 0
        if !boost.terms.isEmpty, !tokenTimings.isEmpty, boostFilesPresent() {
            try Task.checkCancellation()
            // Boosting must never cost the transcript: any failure keeps it.
            if let session = try? await EngineCache.shared.boostingSession(terms: boost.terms, key: boost.key),
               session.hasCTCRescoringCandidates(text: text, tokenTimings: tokenTimings),
               let output = await session.rescore(text: text, tokenTimings: tokenTimings, audioSamples: audio),
               output.wasModified
            {
                wordTimings = applyReplacements(wordTimings, output.replacements)
                boosted = output.replacements.filter(\.shouldReplace).count
                text = output.text
            }
        }
        let words = wordTimings.map { word -> [String: Any] in
            [
                "t": word.word,
                "s": max(0, Int((word.startTime * 1000).rounded())),
                "e": max(0, Int((word.endTime * 1000).rounded())),
            ]
        }
        return [
            "words": words,
            "text": text,
            "durationMs": max(0, Int((transcription.duration * 1000).rounded())),
            "processingMs": max(0, Int((transcription.processingTime * 1000).rounded())),
            "boosted": boosted,
        ]
    }
    switch result {
    case .success(let object): return jsonOut(object)
    case .failure(let error): return jsonOut(["error": describe(error)])
    }
}
