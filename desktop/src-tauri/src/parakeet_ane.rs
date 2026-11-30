//! NVIDIA Parakeet TDT 0.6B on the Apple Neural Engine, through FluidAudio:
//! the one recommended downloadable engine for local Mac transcripts
//! (Settings → Transcription, `transcription_choice`
//! picks v2 or v3 by system language).
//!
//! FluidAudio needs macOS 14, the app supports 12.3, so the Swift side is a
//! separate `libClipyParakeet.dylib` (`parakeet/`, built by `build.rs` only
//! with `CLIPY_PARAKEET_ANE=1`) that this module opens with `dlopen`, and
//! only on Apple silicon running macOS 14 or later. Anything missing (an
//! older Mac, a build without the library, a library from another contract
//! version) makes [`available`] false and the engine never shows up.
//!
//! Like the sherpa-onnx models it runs on the sealed take after Stop and
//! Apple Speech's live transcript stays when it fails. On Apple silicon the
//! English model is the default and downloads by itself in the background
//! (`model_auto_download`), with a notice the user can
//! cancel; the 25-language model downloads from Settings. Remove model
//! deletes only that model's own folders inside FluidAudio's shared models
//! folder ([`remove`], `fluidaudio_paths`).
//!
//! The dictionary: the English model also downloads FluidAudio's Parakeet
//! CTC 110M keyword-spotting model (about 103 MB) and gets the saved words,
//! with their "sounds like" spellings as aliases, through FluidAudio's
//! `VocabularyBoostingSession` (CTC keyword spotting plus constrained
//! rescoring of the TDT transcript; `rules::boost_terms`, at most 100
//! terms). The multilingual model does not: the spotter is English. Every
//! transcript still gets the spelling pass afterwards (exact and
//! sound-alike), whichever engine wrote it.

use std::ffi::{c_char, c_void, CStr, CString};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Mutex, OnceLock};

use clipy_local_stt::{CancelToken, Segment, Transcript};

use crate::transcription_dictionary::rules::BoostTerm;
use serde::Deserialize;

/// The contract `clipy_pk_abi_version` must report. 2 added vocabulary
/// boosting (`clipy_pk_boost_installed`, the terms argument of
/// `clipy_pk_transcribe`).
const ABI_VERSION: i32 = 2;
/// Parakeet CTC 110M (Core ML), FluidAudio's keyword spotter for vocabulary
/// boosting: the files `CtcModels.download` fetches (Hugging Face listing of
/// FluidInference/parakeet-ctc-110m-coreml, 2026-11-29: 102.8 MB).
pub(crate) const BOOST_BYTES: u64 = 103_000_000;
const LIBRARY: &str = "libClipyParakeet.dylib";

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub(crate) enum AneModel {
    /// Parakeet TDT 0.6B v2: English, the most accurate on English.
    English,
    /// Parakeet TDT 0.6B v3: 25 European languages.
    Multilingual,
    /// Parakeet Ultra: Moondream's post-training of v3 (same architecture,
    /// tokenizer and 25 languages; its card claims 5.80% English Open ASR
    /// WER against v3's 6.26%). Core ML build by FluidInference, loaded as
    /// FluidAudio's `.ultra`, download pinned to one commit (Swift side).
    Ultra,
}

impl AneModel {
    pub(crate) const ALL: [AneModel; 3] =
        [AneModel::English, AneModel::Multilingual, AneModel::Ultra];

    pub(crate) fn as_str(self) -> &'static str {
        match self {
            AneModel::English => "parakeet-ane-en",
            AneModel::Multilingual => "parakeet-ane-multilingual",
            AneModel::Ultra => "parakeet-ane-ultra",
        }
    }

    pub(crate) fn parse(value: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|model| model.as_str() == value)
    }

    pub(crate) fn label(self) -> &'static str {
        match self {
            AneModel::English => "Parakeet English (Neural Engine)",
            AneModel::Multilingual => "Parakeet, 25 languages (Neural Engine)",
            AneModel::Ultra => "Parakeet Ultra, 25 languages (Neural Engine)",
        }
    }

    /// Whether the model gets the dictionary as vocabulary boosting terms
    /// (once the keyword spotter is downloaded, [`boost_installed`]). The
    /// spotter is English, so only the English model does.
    pub(crate) fn boosts_dictionary(self) -> bool {
        matches!(self, AneModel::English)
    }

    /// The language every transcript from this model is in, when the model
    /// itself fixes it. FluidAudio reports no language, and transcript
    /// cleanup removes fillers only from a transcript known to be English,
    /// so without this the English model's takes never lost their "um"s.
    /// The multilingual models give no answer; their takes keep fillers.
    pub(crate) fn language(self) -> Option<&'static str> {
        match self {
            AneModel::English => Some("en"),
            AneModel::Multilingual | AneModel::Ultra => None,
        }
    }

    /// Download size: the Core ML preprocessor, int8 encoder, decoder, joint
    /// and vocabulary files FluidAudio fetches (Hugging Face listing,
    /// 2026-11-29; Ultra at its pinned commit, 2026-11-30).
    pub(crate) fn size_bytes(self) -> u64 {
        match self {
            AneModel::English => 465_000_000,
            AneModel::Multilingual => 483_000_000,
            AneModel::Ultra => 632_000_000,
        }
    }

    fn code(self) -> i32 {
        match self {
            AneModel::English => 2,
            AneModel::Multilingual => 3,
            AneModel::Ultra => 4,
        }
    }

    /// The folders in FluidAudio's shared models folder that belong to this
    /// model, the only ones Remove model deletes (`fluidaudio_paths`).
    fn folders(self) -> &'static [&'static str] {
        use crate::fluidaudio_paths as paths;
        match self {
            AneModel::English => paths::ENGLISH,
            AneModel::Multilingual => paths::MULTILINGUAL,
            AneModel::Ultra => paths::ULTRA,
        }
    }
}

type ProgressFn = unsafe extern "C" fn(*mut c_void, f64);
type CancelledFn = unsafe extern "C" fn(*mut c_void) -> i32;
type AbiFn = unsafe extern "C" fn() -> i32;
type InstalledFn = unsafe extern "C" fn(i32) -> i32;
type BoostInstalledFn = unsafe extern "C" fn() -> i32;
type DownloadFn =
    unsafe extern "C" fn(i32, *mut c_void, Option<ProgressFn>, Option<CancelledFn>) -> *mut c_char;
type TranscribeFn = unsafe extern "C" fn(
    i32,
    *const f32,
    isize,
    *const c_char,
    *mut c_void,
    Option<CancelledFn>,
) -> *mut c_char;
type FreeFn = unsafe extern "C" fn(*mut c_char);
type UnloadFn = unsafe extern "C" fn();
type SupportsFn = unsafe extern "C" fn(i32) -> i32;

struct Library {
    installed: InstalledFn,
    boost_installed: BoostInstalledFn,
    download: DownloadFn,
    transcribe: TranscribeFn,
    free: FreeFn,
    /// Optional (added after contract 2): drops the loaded models before
    /// Remove model deletes their files. Without it the files are still
    /// deleted; the loaded copy goes at the next idle unload.
    unload: Option<UnloadFn>,
    /// Optional (added with Parakeet Ultra): whether the library knows a
    /// model code. Without it only v2 and v3 are offered.
    supports: Option<SupportsFn>,
}

// SAFETY: Category 8 — FFI contract. The fields are plain function pointers
// into a library that is never unloaded; the Swift side is thread-safe.
unsafe impl Send for Library {}
unsafe impl Sync for Library {}

/// True when this Mac can run the engine: Apple silicon, macOS 14+, and the
/// library present with the expected contract. Loaded once.
pub(crate) fn available() -> bool {
    library().is_some()
}

fn library() -> Option<&'static Library> {
    static LOADED: OnceLock<Option<Library>> = OnceLock::new();
    LOADED.get_or_init(load).as_ref()
}

fn macos_major() -> Option<u32> {
    crate::capture_health::operating_system_version()?
        .split('.')
        .next()?
        .trim()
        .parse()
        .ok()
}

fn candidate_paths() -> Vec<PathBuf> {
    let mut paths = Vec::new();
    // Bundled: Clipy.app/Contents/MacOS/<exe> → Contents/Frameworks.
    if let Some(macos_dir) = std::env::current_exe()
        .ok()
        .and_then(|exe| exe.parent().map(PathBuf::from))
    {
        paths.push(macos_dir.join("../Frameworks").join(LIBRARY));
    }
    // Dev builds only: the copy `build.rs` made on this machine.
    if cfg!(debug_assertions) {
        if let Some(path) = option_env!("CLIPY_PARAKEET_DYLIB") {
            paths.push(PathBuf::from(path));
        }
    }
    paths
}

fn load() -> Option<Library> {
    if std::env::consts::ARCH != "aarch64" {
        return None;
    }
    match macos_major() {
        Some(major) if major >= 14 => {}
        _ => return None,
    }
    let path = candidate_paths().into_iter().find(|path| path.exists())?;
    let c_path = CString::new(path.to_string_lossy().as_bytes()).ok()?;
    // SAFETY: Category 8 — FFI contract. dlopen with a NUL-terminated path;
    // the handle is intentionally never closed, so symbols stay valid.
    let handle = unsafe { libc::dlopen(c_path.as_ptr(), libc::RTLD_NOW | libc::RTLD_LOCAL) };
    if handle.is_null() {
        // SAFETY: dlerror returns a thread-local message or NULL.
        let reason = unsafe { libc::dlerror() };
        let reason = if reason.is_null() {
            "unknown error".to_string()
        } else {
            unsafe { CStr::from_ptr(reason) }
                .to_string_lossy()
                .into_owned()
        };
        tracing::warn!("Parakeet library could not be opened: {reason}");
        return None;
    }
    let symbol = |name: &CStr| {
        // SAFETY: Category 8 — FFI contract. Looks up a symbol in the handle
        // opened above.
        let pointer = unsafe { libc::dlsym(handle, name.as_ptr()) };
        (!pointer.is_null()).then_some(pointer)
    };
    let abi = symbol(c"clipy_pk_abi_version")?;
    // SAFETY: Category 8 — FFI contract. Every symbol below is a `@_cdecl`
    // function in ClipyParakeet.swift with exactly this signature, checked by
    // the contract version before any other is used.
    unsafe {
        let abi = std::mem::transmute::<*mut c_void, AbiFn>(abi);
        if abi() != ABI_VERSION {
            tracing::warn!("Parakeet library has another contract version; ignoring it");
            return None;
        }
        Some(Library {
            installed: std::mem::transmute::<*mut c_void, InstalledFn>(symbol(
                c"clipy_pk_installed",
            )?),
            boost_installed: std::mem::transmute::<*mut c_void, BoostInstalledFn>(symbol(
                c"clipy_pk_boost_installed",
            )?),
            download: std::mem::transmute::<*mut c_void, DownloadFn>(symbol(c"clipy_pk_download")?),
            transcribe: std::mem::transmute::<*mut c_void, TranscribeFn>(symbol(
                c"clipy_pk_transcribe",
            )?),
            free: std::mem::transmute::<*mut c_void, FreeFn>(symbol(c"clipy_pk_free")?),
            unload: symbol(c"clipy_pk_unload")
                .map(|pointer| std::mem::transmute::<*mut c_void, UnloadFn>(pointer)),
            supports: symbol(c"clipy_pk_supports")
                .map(|pointer| std::mem::transmute::<*mut c_void, SupportsFn>(pointer)),
        })
    }
}

fn take_string(library: &Library, raw: *mut c_char) -> Option<String> {
    if raw.is_null() {
        return None;
    }
    // SAFETY: Category 8 — FFI contract. Every string the library returns is
    // `strdup`'d and owned by its `free`; read once, then freed.
    let owned = unsafe { CStr::from_ptr(raw) }
        .to_string_lossy()
        .into_owned();
    unsafe { (library.free)(raw) };
    Some(owned)
}

/// Whether this Mac can run `model`: the engine is available, and for a
/// model added after v2 and v3 (Ultra) the library says it knows it.
pub(crate) fn supports(model: AneModel) -> bool {
    library().is_some_and(|library| match model {
        AneModel::English | AneModel::Multilingual => true,
        // SAFETY: Category 8 — FFI contract. Pure lookup, no side effects.
        _ => library
            .supports
            .is_some_and(|supports| unsafe { supports(model.code()) } == 1),
    })
}

/// Whether the model's files are complete on disk. False when the engine is
/// not available here.
pub(crate) fn installed(model: AneModel) -> bool {
    supports(model)
        && library().is_some_and(|library| {
            // SAFETY: Category 8 — FFI contract. Reads the disk only.
            unsafe { (library.installed)(model.code()) == 1 }
        })
}

/// Whether the keyword-spotting model for vocabulary boosting is complete on
/// disk. False when the engine is not available here.
pub(crate) fn boost_installed() -> bool {
    library().is_some_and(|library| {
        // SAFETY: Category 8 — FFI contract. Reads the disk only.
        unsafe { (library.boost_installed)() == 1 }
    })
}

/// Whether Remove model is offered for a Parakeet model: wherever the
/// engine runs.
pub(crate) fn can_remove() -> bool {
    available()
}

/// FluidAudio's models folder,
/// `~/Library/Application Support/FluidAudio/Models` (the app is not
/// sandboxed, so this is what FluidAudio's `defaultCacheDirectory` uses).
fn fluidaudio_models_dir() -> Option<PathBuf> {
    let home = std::env::var_os("HOME").filter(|home| !home.is_empty())?;
    Some(crate::fluidaudio_paths::models_dir(
        &PathBuf::from(home)
            .join("Library")
            .join("Application Support"),
    ))
}

/// Remove model: unloads what is loaded, then deletes only this model's
/// own folders inside FluidAudio's shared models folder (the v2, v3 or
/// Ultra TDT folder, and for the English model the keyword spotter, which
/// only it uses), by their exact names, refusing links and anything that resolves
/// elsewhere (`fluidaudio_paths`). Other apps' FluidAudio models stay.
/// Blocking. Errors when the model still reads as installed afterwards,
/// which would mean FluidAudio keeps it somewhere else.
pub(crate) fn remove(model: AneModel) -> Result<(), String> {
    let library = library().ok_or_else(unavailable)?;
    if let Some(unload) = library.unload {
        // SAFETY: Category 8 — FFI contract. No arguments, no result; the
        // Swift side only drops its cached models.
        unsafe { unload() };
    }
    let models = fluidaudio_models_dir().ok_or("Could not find the home folder.")?;
    let removed = crate::fluidaudio_paths::remove_model_folders(&models, model.folders())?;
    tracing::info!(folders = removed.len(), "Parakeet model folders removed");
    if installed(model) {
        return Err(
            "The Parakeet model is still on this Mac. Try again after restarting Clipy.".into(),
        );
    }
    Ok(())
}

struct DownloadContext<'a> {
    progress: Mutex<&'a mut (dyn FnMut(f64) + Send)>,
    cancel: &'a CancelToken,
}

extern "C" fn download_progress(context: *mut c_void, fraction: f64) {
    // SAFETY: `context` is the `DownloadContext` that `download` keeps alive
    // until the blocking call returns, and the Swift side stops calling back
    // before it returns.
    let context = unsafe { &*(context as *const DownloadContext<'_>) };
    if let Ok(mut progress) = context.progress.lock() {
        (progress)(fraction);
    }
}

extern "C" fn download_cancelled(context: *mut c_void) -> i32 {
    // SAFETY: as in `download_progress`.
    let context = unsafe { &*(context as *const DownloadContext<'_>) };
    i32::from(context.cancel.is_cancelled())
}

extern "C" fn flag_cancelled(context: *mut c_void) -> i32 {
    // SAFETY: `context` is the `AtomicBool` `transcribe` borrows for the
    // whole blocking call.
    let flag = unsafe { &*(context as *const AtomicBool) };
    i32::from(flag.load(Ordering::SeqCst))
}

/// Downloads the model and warms Core ML's compiled cache, and for the
/// English model the keyword spotter for vocabulary boosting too (files
/// already on disk are skipped, so this also adds the spotter to an older
/// install). Blocking; call it from a plain thread.
pub(crate) fn download(
    model: AneModel,
    on_progress: &mut (dyn FnMut(f64) + Send),
    cancel: &CancelToken,
) -> Result<(), String> {
    let library = library().ok_or_else(unavailable)?;
    let context = DownloadContext {
        progress: Mutex::new(on_progress),
        cancel,
    };
    // SAFETY: Category 8 — FFI contract. `context` outlives the call, and
    // the callbacks match the Swift `@convention(c)` types.
    let error = take_string(library, unsafe {
        (library.download)(
            model.code(),
            &context as *const DownloadContext<'_> as *mut c_void,
            Some(download_progress as ProgressFn),
            Some(download_cancelled as CancelledFn),
        )
    });
    match error {
        None => Ok(()),
        Some(_) if cancel.is_cancelled() => Err("cancelled".into()),
        Some(error) => Err(error),
    }
}

fn unavailable() -> String {
    "Parakeet on the Neural Engine needs a Mac with Apple silicon on macOS 14 or later.".into()
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct Reply {
    #[serde(default)]
    error: Option<String>,
    #[serde(default)]
    words: Vec<Word>,
    #[serde(default)]
    text: String,
    #[serde(default)]
    duration_ms: u64,
    /// How many spans vocabulary boosting replaced.
    #[serde(default)]
    boosted: usize,
}

#[derive(Deserialize)]
struct Word {
    t: String,
    s: u64,
    e: u64,
}

/// The boosting terms as the JSON array `clipy_pk_transcribe` reads:
/// `[{"text":"Clipy","aliases":["clippy"]}]`.
pub(crate) fn terms_json(terms: &[BoostTerm]) -> String {
    let terms: Vec<serde_json::Value> = terms
        .iter()
        .map(|term| serde_json::json!({ "text": term.text, "aliases": term.aliases }))
        .collect();
    serde_json::Value::Array(terms).to_string()
}

/// Transcribes 16 kHz mono samples. Blocking; `cancel` is polled about every
/// 200 ms. `terms` are the dictionary's boosting terms, sent only for a
/// model that boosts ([`AneModel::boosts_dictionary`]); the Swift side uses
/// them once the spotter is installed, and any boosting failure keeps the
/// plain transcript.
pub(crate) fn transcribe(
    model: AneModel,
    pcm: &[f32],
    cancel: &AtomicBool,
    terms: &[BoostTerm],
) -> Result<Transcript, String> {
    let library = library().ok_or_else(unavailable)?;
    let terms = if model.boosts_dictionary() {
        terms_json(terms)
    } else {
        "[]".to_string()
    };
    let terms = CString::new(terms).map_err(|_| "Dictionary words contain a NUL character")?;
    // SAFETY: Category 8 — FFI contract. `pcm`, `terms` and `cancel` outlive
    // the call; the Swift side copies the samples and the terms before doing
    // any work.
    let reply = take_string(library, unsafe {
        (library.transcribe)(
            model.code(),
            pcm.as_ptr(),
            pcm.len() as isize,
            terms.as_ptr(),
            cancel as *const AtomicBool as *mut c_void,
            Some(flag_cancelled as CancelledFn),
        )
    })
    .ok_or("Parakeet returned nothing")?;
    let reply: Reply =
        serde_json::from_str(&reply).map_err(|error| format!("Parakeet reply: {error}"))?;
    if let Some(error) = reply.error {
        return Err(error);
    }
    if reply.boosted > 0 {
        // A count only, never the words.
        tracing::info!(
            replaced = reply.boosted,
            "Parakeet vocabulary boosting applied the dictionary"
        );
    }
    let words: Vec<(String, u64, u64)> = reply
        .words
        .into_iter()
        .map(|word| (word.t, word.s, word.e))
        .collect();
    let segments = if words.is_empty() {
        // No token timings: one segment over the whole take.
        let text = reply.text.trim();
        if text.is_empty() {
            Vec::new()
        } else {
            vec![Segment {
                start_ms: 0,
                end_ms: reply.duration_ms,
                text: text.to_string(),
            }]
        }
    } else {
        group_words(&words)
    };
    Ok(Transcript {
        segments,
        engine: format!("local:{}", model.as_str()),
        language: model.language().map(str::to_string),
        gaps: Vec::new(),
    })
}

/// A silence this long between words starts a new segment.
const PAUSE_MS: u64 = 800;
/// A segment this long ends at the next word boundary.
const MAX_SEGMENT_MS: u64 = 12_000;
/// A sentence end closes a segment once it is at least this long, so short
/// replies ("Yes.") do not each become a segment of their own.
const MIN_SENTENCE_MS: u64 = 1_500;

/// Words `(text, start_ms, end_ms)` into transcript segments: split on
/// pauses, on sentence ends, and before a segment grows past 12 s.
pub(crate) fn group_words(words: &[(String, u64, u64)]) -> Vec<Segment> {
    let mut segments = Vec::new();
    let mut current: Option<Segment> = None;
    for (text, start, end) in words {
        let text = text.trim();
        if text.is_empty() {
            continue;
        }
        let end = (*end).max(*start);
        if let Some(segment) = current.as_mut() {
            let pause = start.saturating_sub(segment.end_ms);
            if pause >= PAUSE_MS || end.saturating_sub(segment.start_ms) > MAX_SEGMENT_MS {
                segments.push(current.take().expect("current segment"));
            }
        }
        match current.as_mut() {
            Some(segment) => {
                segment.text.push(' ');
                segment.text.push_str(text);
                segment.end_ms = segment.end_ms.max(end);
            }
            None => {
                current = Some(Segment {
                    start_ms: *start,
                    end_ms: end,
                    text: text.to_string(),
                })
            }
        }
        let sentence_end = text.ends_with(['.', '?', '!']);
        if sentence_end {
            if let Some(segment) = current.as_ref() {
                if segment.end_ms.saturating_sub(segment.start_ms) >= MIN_SENTENCE_MS {
                    segments.push(current.take().expect("current segment"));
                }
            }
        }
    }
    segments.extend(current);
    segments
}

#[cfg(test)]
mod tests {
    use super::*;

    fn words(list: &[(&str, u64, u64)]) -> Vec<(String, u64, u64)> {
        list.iter()
            .map(|(t, s, e)| (t.to_string(), *s, *e))
            .collect()
    }

    #[test]
    fn ids_round_trip() {
        for model in AneModel::ALL {
            assert_eq!(AneModel::parse(model.as_str()), Some(model));
        }
        assert_eq!(AneModel::parse("english-fast"), None);
    }

    #[test]
    fn only_the_english_model_boosts_the_dictionary() {
        assert!(AneModel::English.boosts_dictionary());
        assert!(!AneModel::Multilingual.boosts_dictionary());
        assert!(!AneModel::Ultra.boosts_dictionary());
    }

    #[test]
    fn each_model_removes_only_its_own_folders() {
        use crate::fluidaudio_paths as paths;
        assert_eq!(
            AneModel::English.folders(),
            [paths::TDT_V2, paths::CTC_110M]
        );
        assert_eq!(AneModel::Multilingual.folders(), [paths::TDT_V3]);
        assert_eq!(AneModel::Ultra.folders(), [paths::TDT_ULTRA]);
    }

    #[test]
    fn terms_serialize_for_the_swift_side() {
        let terms = vec![
            BoostTerm {
                text: "Clipy".into(),
                aliases: vec!["clippy".into()],
            },
            BoostTerm {
                text: "Say \"hi\"".into(),
                aliases: vec![],
            },
        ];
        let parsed: serde_json::Value = serde_json::from_str(&terms_json(&terms)).unwrap();
        assert_eq!(
            parsed,
            serde_json::json!([
                {"text": "Clipy", "aliases": ["clippy"]},
                {"text": "Say \"hi\"", "aliases": []}
            ])
        );
        assert_eq!(terms_json(&[]), "[]");
    }

    #[test]
    fn english_model_marks_its_transcripts_english() {
        assert_eq!(AneModel::English.language(), Some("en"));
        assert_eq!(AneModel::Multilingual.language(), None);
        assert_eq!(AneModel::Ultra.language(), None);
    }

    #[test]
    fn splits_on_sentence_end_and_pause() {
        let segments = group_words(&words(&[
            ("Open", 0, 300),
            ("the", 300, 450),
            ("settings", 450, 1_000),
            ("page.", 1_000, 1_600),
            ("Then", 1_700, 1_900),
            ("click", 1_900, 2_200),
            ("save", 3_500, 3_900),
        ]));
        let texts: Vec<_> = segments.iter().map(|s| s.text.as_str()).collect();
        assert_eq!(texts, ["Open the settings page.", "Then click", "save"]);
        assert_eq!((segments[0].start_ms, segments[0].end_ms), (0, 1_600));
        assert_eq!((segments[2].start_ms, segments[2].end_ms), (3_500, 3_900));
    }

    #[test]
    fn short_sentences_stay_together() {
        let segments = group_words(&words(&[
            ("Yes.", 0, 300),
            ("Okay.", 400, 700),
            ("Go", 800, 1_000),
        ]));
        assert_eq!(segments.len(), 1);
        assert_eq!(segments[0].text, "Yes. Okay. Go");
    }

    #[test]
    fn long_runs_split_before_twelve_seconds() {
        let list: Vec<(String, u64, u64)> = (0..40)
            .map(|i| ("word".to_string(), i * 500, i * 500 + 400))
            .collect();
        let segments = group_words(&list);
        assert!(segments.len() >= 2);
        assert!(segments
            .iter()
            .all(|s| s.end_ms - s.start_ms <= MAX_SEGMENT_MS));
        assert_eq!(
            segments
                .iter()
                .map(|s| s.text.split(' ').count())
                .sum::<usize>(),
            40
        );
    }

    #[test]
    fn empty_words_and_backwards_times_are_tolerated() {
        let segments = group_words(&words(&[(" ", 0, 10), ("hi", 500, 400)]));
        assert_eq!(segments.len(), 1);
        assert_eq!((segments[0].start_ms, segments[0].end_ms), (500, 500));
    }
}
