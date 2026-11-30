//! The transcription dictionary: words the user adds in Settings →
//! Transcription so local transcripts spell them right (names,
//! products, jargon), the way Wispr's dictionary works.
//!
//! Two uses, both on this machine only; the list is never uploaded:
//! - Apple Speech gets the words as contextual strings when a session opens
//!   (live SpeechAnalyzer, live SFSpeech, and the file fallback), so it
//!   prefers them while it listens. The downloadable Parakeet 110M
//!   transducer (`english-words`, the English fallback without the Neural
//!   Engine) gets every saved word, plus the take's screen names, as
//!   sherpa-onnx hotwords (`prompt_words`, passed through
//!   `transcription_models::transcribe`). Parakeet English on the Neural
//!   Engine gets the saved words with their "sounds like" spellings as
//!   FluidAudio vocabulary boosting terms (`boost_terms`), once its small
//!   keyword-spotting model is downloaded. A word either engine repeats
//!   three or more times in a row is collapsed to one (`term_runs`) before
//!   the spelling pass. Whisper small no longer gets the words as its prompt
//!   (it rewrote other words; 2026-11-29 benchmark).
//! - Every local transcript, whichever engine wrote it, goes through the
//!   spelling pass in `rules` before anything reads it: "sounds like"
//!   aliases become their word and the word gets the user's casing.
//!
//! "Learn from my edits" (on unless the user turned it off; off in Clipy
//! Local): after a Talk take pastes
//! its words, `watch` (macOS) reads the field once more when the user is done
//! with it, `learn` turns the words they corrected into dictionary entries,
//! and they are added straight away with a corner pop-up that names them and
//! offers Undo (`crate::learned_toast`, like Wispr Flow).
//! Undo removes exactly what that paste added and the pair is never learned
//! again. Suggestions saved before this change still wait in the Dictionary
//! panel for Add or Dismiss.
//!
//! Stored in `settings.json` under `transcription_dictionary` (and the
//! `transcription_dictionary_learn*` keys for learning). A copy is kept in
//! memory (`CURRENT`) because the live engines open from the capture path,
//! which has no `AppHandle` and must not touch the store.
//!
//! Names from your screen (macOS 14+, on by default since 2026-11-30; unset
//! reads as on, an explicit off stays off): when
//! `transcription_screen_names` is on, a new Local take also reads the
//! frontmost window that is not Clipy's and adds the people, organisations
//! and places on it to that one take, after the saved words (`screen_names`
//! for the rules, `screen_capture` for the native call). It runs on its own
//! thread and never delays the take: the first live session waits for it at
//! most `CONTEXT_WAIT` after the take started, and names that arrive later
//! still reach the spelling pass. They live in memory (`TAKE`) until the
//! take's processing ends; nothing is stored, uploaded or logged but counts.

pub mod learn;
pub mod rules;
#[cfg(target_os = "macos")]
mod screen_capture;
pub mod screen_names;
// Used from `transcription_models` (macOS) only; pure std and tested anywhere.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub mod term_runs;
#[cfg(target_os = "macos")]
mod watch;

use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::time::{Duration, Instant};

use parking_lot::RwLock;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tauri::{AppHandle, Emitter, Runtime};
use tauri_plugin_store::StoreExt;

use crate::commands::SETTINGS_STORE;

const STORE_KEY: &str = "transcription_dictionary";
const SCREEN_NAMES_KEY: &str = "transcription_screen_names";

/// How long after a take starts its first live session may wait for the
/// screen's names before opening without them. The wait is on the feeder
/// thread, never the capture pump; the feeder's queue holds ~2.5 s of audio,
/// so nothing is dropped meanwhile.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const CONTEXT_WAIT: Duration = Duration::from_millis(400);
/// The whole capture, text recognition and tagging is given up past this.
/// Names found after `CONTEXT_WAIT` but before this still feed the spelling
/// pass.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const CAPTURE_TIMEOUT: Duration = Duration::from_millis(2500);

/// Whether new Local takes read names from the screen. On by default: it
/// never asks for a permission (it skips the take without Screen Recording
/// access, `CGPreflightScreenCaptureAccess`), runs off the capture path, and
/// keeps the names in memory for that take only.
static SCREEN_NAMES: AtomicBool = AtomicBool::new(DEFAULT_SCREEN_NAMES);
/// Clipy Local keeps the old default (off); it has no switch for it.
const DEFAULT_SCREEN_NAMES: bool = crate::edition::CLOUD;

/// The take whose screen names are being read, or were read.
struct Take {
    dir: PathBuf,
    deadline: Instant,
    /// `None` while the capture is still running.
    names: Option<Vec<String>>,
}

static TAKE: parking_lot::Mutex<Option<Take>> = parking_lot::const_mutex(None);
static TAKE_READY: parking_lot::Condvar = parking_lot::Condvar::new();

/// Whether "Learn from my edits" is on. Absent reads as on (since
/// 2026-11-30); a stored `false` stays off. It still reads a field only with
/// Accessibility already granted (never asks for it) and never reads a
/// password field. Learned words are added at once, with Undo in the corner
/// pop-up.
/// Clipy Local keeps the old default (off).
const DEFAULT_LEARN: bool = crate::edition::CLOUD;
const LEARN_KEY: &str = "transcription_dictionary_learn";
/// Suggestions waiting for Add or Dismiss.
const SUGGESTIONS_KEY: &str = "transcription_dictionary_suggestions";
/// Pairs the user dismissed, as `learn::key` strings, never suggested again.
const DISMISSED_KEY: &str = "transcription_dictionary_dismissed";
/// Tells an open Settings window to read the dictionary again.
const CHANGED_EVENT: &str = "transcription-dictionary-changed";

static CURRENT: RwLock<Vec<rules::Entry>> = parking_lot::const_rwlock(Vec::new());
/// Mirrors `LEARN_KEY`, so the talk path can check it without the store.
static LEARN: AtomicBool = AtomicBool::new(DEFAULT_LEARN);
/// Saves read, check and write the store; one at a time.
static SAVE: parking_lot::Mutex<()> = parking_lot::const_mutex(());

#[derive(Clone, Debug, Default, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EntryDto {
    pub word: String,
    #[serde(default)]
    pub sounds_like: Vec<String>,
}

/// A suggestion as stored and as the panel shows it.
#[derive(Clone, Debug, Deserialize, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SuggestionDto {
    pub word: String,
    #[serde(default)]
    pub sounds_like: Option<String>,
    #[serde(default = "one")]
    pub seen: u32,
}

fn one() -> u32 {
    1
}

impl From<&learn::Suggestion> for SuggestionDto {
    fn from(s: &learn::Suggestion) -> Self {
        Self {
            word: s.word.clone(),
            sounds_like: s.sounds_like.clone(),
            seen: s.seen,
        }
    }
}

impl From<SuggestionDto> for learn::Suggestion {
    fn from(s: SuggestionDto) -> Self {
        Self {
            word: s.word,
            sounds_like: s.sounds_like,
            seen: s.seen.max(1),
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DictionaryDto {
    /// False where no local engine reads it (everything but macOS).
    supported: bool,
    entries: Vec<EntryDto>,
    max_entries: usize,
    /// How many words Apple Speech is given; the rest still get the
    /// spelling pass.
    apple_limit: usize,
    /// Words and spellings the spelling pass cannot use (punctuation at the
    /// start or end), so the settings screen can say so.
    unusable: Vec<String>,
    /// Names from your screen: whether new Local takes read them.
    screen_names: bool,
    /// "Learn from my edits" is on.
    learn_from_edits: bool,
    /// Waiting suggestions, newest first. Empty while learning is off.
    suggestions: Vec<SuggestionDto>,
}

fn to_rules(entries: Vec<EntryDto>) -> Vec<rules::Entry> {
    entries
        .into_iter()
        .map(|e| rules::Entry {
            word: e.word,
            sounds_like: e.sounds_like,
        })
        .collect()
}

fn entry_dtos(entries: &[rules::Entry]) -> Vec<EntryDto> {
    entries
        .iter()
        .map(|e| EntryDto {
            word: e.word.clone(),
            sounds_like: e.sounds_like.clone(),
        })
        .collect()
}

fn to_dto<R: Runtime>(app: &AppHandle<R>) -> DictionaryDto {
    let entries = CURRENT.read().clone();
    let learning = LEARN.load(Ordering::SeqCst);
    let suggestions = if learning {
        // One the user has since handled by hand is not shown.
        load_suggestions(app)
            .iter()
            .filter(|s| learn::still_useful(s, &entries))
            .map(SuggestionDto::from)
            .collect()
    } else {
        Vec::new()
    };
    DictionaryDto {
        supported: cfg!(target_os = "macos"),
        entries: entry_dtos(&entries),
        max_entries: rules::MAX_ENTRIES,
        apple_limit: rules::MAX_CONTEXT_STRINGS,
        unusable: rules::unusable_spellings(&entries),
        screen_names: SCREEN_NAMES.load(Ordering::Relaxed),
        learn_from_edits: learning,
        suggestions,
    }
}

/// What the store holds. Anything unreadable reads as an empty dictionary,
/// and a stored list that no longer passes `clean` keeps what does.
fn load<R: Runtime>(app: &AppHandle<R>) -> Vec<rules::Entry> {
    let stored = app
        .store(SETTINGS_STORE)
        .ok()
        .and_then(|store| store.get(STORE_KEY))
        .and_then(|value| serde_json::from_value::<Vec<EntryDto>>(value).ok())
        .unwrap_or_default();
    let entries = to_rules(stored);
    match rules::clean(entries.clone()) {
        Ok(cleaned) => cleaned,
        Err(error) => {
            tracing::warn!("transcription dictionary did not validate, keeping what does: {error}");
            entries
                .into_iter()
                .filter_map(|entry| rules::clean(vec![entry]).ok())
                .flatten()
                .take(rules::MAX_ENTRIES)
                .collect()
        }
    }
}

fn load_suggestions<R: Runtime>(app: &AppHandle<R>) -> Vec<learn::Suggestion> {
    app.store(SETTINGS_STORE)
        .ok()
        .and_then(|store| store.get(SUGGESTIONS_KEY))
        .and_then(|value| serde_json::from_value::<Vec<SuggestionDto>>(value).ok())
        .unwrap_or_default()
        .into_iter()
        .map(learn::Suggestion::from)
        .take(learn::MAX_PENDING)
        .collect()
}

fn load_dismissed<R: Runtime>(app: &AppHandle<R>) -> Vec<String> {
    app.store(SETTINGS_STORE)
        .ok()
        .and_then(|store| store.get(DISMISSED_KEY))
        .and_then(|value| serde_json::from_value::<Vec<String>>(value).ok())
        .unwrap_or_default()
}

/// Writes the learning lists. Caller holds `SAVE`.
fn write_learning<R: Runtime>(
    app: &AppHandle<R>,
    pending: &[learn::Suggestion],
    dismissed: &[String],
) -> Result<(), String> {
    let store = app.store(SETTINGS_STORE).map_err(|e| e.to_string())?;
    let pending: Vec<SuggestionDto> = pending.iter().map(SuggestionDto::from).collect();
    store.set(
        SUGGESTIONS_KEY,
        serde_json::to_value(&pending).map_err(|e| e.to_string())?,
    );
    store.set(
        DISMISSED_KEY,
        serde_json::to_value(dismissed).map_err(|e| e.to_string())?,
    );
    store.save().map_err(|e| e.to_string())
}

/// Validates and saves the whole dictionary. Caller holds `SAVE`.
fn write_entries<R: Runtime>(app: &AppHandle<R>, entries: Vec<rules::Entry>) -> Result<(), String> {
    let cleaned = rules::clean(entries)?;
    let store = app.store(SETTINGS_STORE).map_err(|e| e.to_string())?;
    store.set(
        STORE_KEY,
        serde_json::to_value(entry_dtos(&cleaned)).map_err(|e| e.to_string())?,
    );
    store.save().map_err(|e| e.to_string())?;
    *CURRENT.write() = cleaned;
    Ok(())
}

/// Reads the stored dictionary into memory. Called once at launch.
pub fn init<R: Runtime>(app: &AppHandle<R>) {
    *CURRENT.write() = load(app);
    let screen_names = app
        .store(SETTINGS_STORE)
        .ok()
        .and_then(|store| store.get(SCREEN_NAMES_KEY))
        .and_then(|value| value.as_bool())
        .unwrap_or(DEFAULT_SCREEN_NAMES);
    SCREEN_NAMES.store(screen_names, Ordering::Relaxed);
    let learning = app
        .store(SETTINGS_STORE)
        .ok()
        .and_then(|store| store.get(LEARN_KEY))
        .and_then(|value| value.as_bool())
        .unwrap_or(DEFAULT_LEARN);
    LEARN.store(learning, Ordering::SeqCst);
}

#[tauri::command]
pub fn get_transcription_dictionary(app: AppHandle) -> DictionaryDto {
    to_dto(&app)
}

#[tauri::command]
pub fn set_transcription_dictionary(
    app: AppHandle,
    entries: Vec<EntryDto>,
) -> Result<DictionaryDto, String> {
    let _one_at_a_time = SAVE.lock();
    write_entries(&app, to_rules(entries))?;
    Ok(to_dto(&app))
}

/// Turns "Learn from my edits" on or off. Off also forgets every waiting and
/// dismissed suggestion and stops a watch in flight, so off keeps nothing.
#[tauri::command]
pub fn set_transcription_dictionary_learning(
    app: AppHandle,
    enabled: bool,
) -> Result<DictionaryDto, String> {
    let _one_at_a_time = SAVE.lock();
    let store = app.store(SETTINGS_STORE).map_err(|e| e.to_string())?;
    store.set(LEARN_KEY, serde_json::json!(enabled));
    if !enabled {
        store.delete(SUGGESTIONS_KEY);
        store.delete(DISMISSED_KEY);
        #[cfg(target_os = "macos")]
        watch::cancel();
    }
    store.save().map_err(|e| e.to_string())?;
    LEARN.store(enabled, Ordering::SeqCst);
    Ok(to_dto(&app))
}

/// Add: applies a waiting suggestion through the same validation as a word
/// typed in Settings, then drops it from the list.
#[tauri::command]
pub fn accept_transcription_suggestion(
    app: AppHandle,
    word: String,
    sounds_like: Option<String>,
) -> Result<DictionaryDto, String> {
    let _one_at_a_time = SAVE.lock();
    let key = learn::key(&word, sounds_like.as_deref());
    let mut pending = load_suggestions(&app);
    let mut dismissed = load_dismissed(&app);
    let suggestion = pending
        .iter()
        .find(|s| s.key() == key)
        .cloned()
        .ok_or_else(|| "That suggestion is no longer waiting.".to_string())?;
    let entries = CURRENT.read().clone();
    write_entries(&app, learn::apply(&entries, &suggestion))?;
    learn::resolve(&mut pending, &mut dismissed, &key, false);
    write_learning(&app, &pending, &dismissed)?;
    Ok(to_dto(&app))
}

/// Dismiss: drops a waiting suggestion and never offers that pair again.
#[tauri::command]
pub fn dismiss_transcription_suggestion(
    app: AppHandle,
    word: String,
    sounds_like: Option<String>,
) -> Result<DictionaryDto, String> {
    let _one_at_a_time = SAVE.lock();
    let key = learn::key(&word, sounds_like.as_deref());
    let mut pending = load_suggestions(&app);
    let mut dismissed = load_dismissed(&app);
    learn::resolve(&mut pending, &mut dismissed, &key, true);
    write_learning(&app, &pending, &dismissed)?;
    Ok(to_dto(&app))
}

/// After a Talk paste of words into app `pid`: watch that field for the
/// user's corrections, when learning is on. A no-op off macOS.
pub fn watch_paste(app: &AppHandle, pid: i32, pasted: &str, words: &str) {
    if !LEARN.load(Ordering::SeqCst) {
        return;
    }
    #[cfg(target_os = "macos")]
    watch::start(app, pid, pasted, words);
    #[cfg(not(target_os = "macos"))]
    let _ = (app, pid, pasted, words);
}

/// Adds the corrections from one paste to the dictionary and shows the
/// "Added to your dictionary" pop-up with Undo.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn offer(app: &AppHandle, pairs: &[learn::Pair]) {
    let learned = {
        let _one_at_a_time = SAVE.lock();
        if !LEARN.load(Ordering::SeqCst) {
            return;
        }
        let entries = CURRENT.read().clone();
        let dismissed = load_dismissed(app);
        let (next, learned) = learn::learn_now(&entries, &dismissed, pairs);
        if learned.is_empty() {
            return;
        }
        if let Err(error) = write_entries(app, next) {
            tracing::warn!("learned words could not be saved: {error}");
            return;
        }
        // A waiting suggestion this paste just added is no longer waiting.
        let mut pending = load_suggestions(app);
        let waiting = pending.len();
        let now = CURRENT.read().clone();
        pending.retain(|s| learn::still_useful(s, &now));
        if pending.len() != waiting {
            if let Err(error) = write_learning(app, &pending, &dismissed) {
                tracing::warn!("dictionary suggestions could not be saved: {error}");
            }
        }
        learned
    };
    tracing::info!(added = learned.len(), "dictionary learned words from an edit");
    let _ = app.emit(CHANGED_EVENT, ());
    #[cfg(target_os = "macos")]
    crate::learned_toast::show(app, learned);
}

/// Undo from the pop-up: takes back what one paste added and remembers the
/// pairs, so the same fix is not learned again.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn undo_learned<R: Runtime>(app: &AppHandle<R>, learned: &[learn::Learned]) -> Result<(), String> {
    {
        let _one_at_a_time = SAVE.lock();
        let entries = CURRENT.read().clone();
        write_entries(app, learn::unlearn(&entries, learned))?;
        let pending = load_suggestions(app);
        let mut dismissed = load_dismissed(app);
        for item in learned {
            let key = item.key();
            if !dismissed.contains(&key) {
                dismissed.insert(0, key);
            }
        }
        dismissed.truncate(learn::MAX_DISMISSED);
        write_learning(app, &pending, &dismissed)?;
    }
    tracing::info!(removed = learned.len(), "dictionary undid learned words");
    let _ = app.emit(CHANGED_EVENT, ());
    Ok(())
}

/// Turns names from your screen on or off for new Local takes.
#[tauri::command]
pub fn set_transcription_screen_names(
    app: AppHandle,
    enabled: bool,
) -> Result<DictionaryDto, String> {
    let _one_at_a_time = SAVE.lock();
    let store = app.store(SETTINGS_STORE).map_err(|e| e.to_string())?;
    store.set(SCREEN_NAMES_KEY, Value::Bool(enabled));
    store.save().map_err(|e| e.to_string())?;
    SCREEN_NAMES.store(enabled, Ordering::Relaxed);
    Ok(to_dto(&app))
}

/// Starts reading names from the screen for a new Local take in `dir`, when
/// the setting is on. Returns at once: the capture runs on its own thread.
/// Call only for a take that is starting now, never a retry (the screen has
/// nothing to do with an old take).
pub fn begin_take(dir: &Path) {
    let mut take = TAKE.lock();
    *take = None;
    TAKE_READY.notify_all();
    if !cfg!(target_os = "macos") || !SCREEN_NAMES.load(Ordering::Relaxed) {
        return;
    }
    *take = Some(Take {
        dir: dir.to_path_buf(),
        deadline: Instant::now() + CONTEXT_WAIT,
        names: None,
    });
    drop(take);
    let thread_dir = dir.to_path_buf();
    let spawned = std::thread::Builder::new()
        .name("clipy-screen-names".into())
        .spawn(move || {
            let names = read_screen_names();
            deliver(&thread_dir, names);
        });
    if let Err(error) = spawned {
        tracing::warn!("screen names thread did not start: {error}");
        deliver(dir, Vec::new());
    }
}

/// Forgets the screen names of the take in `dir` once its processing ended.
pub fn end_take(dir: &Path) {
    let mut take = TAKE.lock();
    if take.as_ref().is_some_and(|t| t.dir == dir) {
        *take = None;
        TAKE_READY.notify_all();
    }
}

#[cfg(target_os = "macos")]
fn read_screen_names() -> Vec<String> {
    match screen_capture::capture(CAPTURE_TIMEOUT) {
        Ok(found) => {
            let names = screen_names::pick(&found.names);
            // Counts only; never the names or the text.
            tracing::info!(
                window = found.window,
                lines = found.lines,
                tagged = found.names.len(),
                kept = names.len(),
                ms = found.ms,
                "names from the screen read"
            );
            names
        }
        Err(reason) => {
            tracing::info!(
                reason = reason.as_str(),
                "names from the screen unavailable"
            );
            Vec::new()
        }
    }
}

#[cfg(not(target_os = "macos"))]
fn read_screen_names() -> Vec<String> {
    Vec::new()
}

/// Hands a finished capture to its take, if that take is still current.
/// Names that arrive after the live session opened are given to the engines
/// for the sessions they open from now on (SFSpeech rotations), and always
/// reach the spelling pass.
fn deliver(dir: &Path, names: Vec<String>) {
    let late = {
        let mut take = TAKE.lock();
        let Some(current) = take.as_mut().filter(|t| t.dir == dir) else {
            return;
        };
        let late = Instant::now() > current.deadline && !names.is_empty();
        current.names = Some(names);
        TAKE_READY.notify_all();
        late
    };
    #[cfg(target_os = "macos")]
    if late {
        crate::local::live_stt::refresh_context();
    }
    #[cfg(not(target_os = "macos"))]
    let _ = late;
}

/// The screen names of the take in `dir`, empty for any other take.
fn names_for(dir: &Path) -> Vec<String> {
    TAKE.lock()
        .as_ref()
        .filter(|t| t.dir == dir)
        .and_then(|t| t.names.clone())
        .unwrap_or_default()
}

/// The screen names of whichever take is current, without waiting.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn current_names() -> Vec<String> {
    TAKE.lock()
        .as_ref()
        .and_then(|t| t.names.clone())
        .unwrap_or_default()
}

/// The phrases to give Apple Speech for the take in `dir`: the saved words,
/// then that take's screen names, at most 100.
#[cfg_attr(target_os = "windows", allow(dead_code))]
pub fn contextual_strings(dir: &Path) -> Vec<String> {
    screen_names::contextual_strings(&CURRENT.read(), &names_for(dir))
}

/// The words for a downloaded model that takes them (the `english-words`
/// hotwords; Whisper small's prompt when its flag is on) for the take in
/// `dir`: every saved word in list order, not only Apple's first
/// 100, then that take's screen names. The hotwords take every word the
/// model's vocabulary can spell; a Whisper prompt keeps as many as fit,
/// first words first.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn prompt_words(dir: &Path) -> Vec<String> {
    merge_prompt_words(&CURRENT.read(), contextual_strings(dir))
}

/// The prompt words for a dictation (the Dictate key): every saved word,
/// and no screen names, since a dictation reads none.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn saved_prompt_words() -> Vec<String> {
    let saved = CURRENT.read().clone();
    let phrases = screen_names::contextual_strings(&saved, &[]);
    merge_prompt_words(&saved, phrases)
}

/// The terms for a model that boosts them while it transcribes (Parakeet on
/// the Neural Engine, FluidAudio's vocabulary boosting): every saved word
/// with its "sounds like" spellings as aliases, then `words` (a take's
/// prompt words, so its names from the screen) not already listed, at most
/// `rules::MAX_BOOST_TERMS`.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn boost_terms(words: &[String]) -> Vec<rules::BoostTerm> {
    rules::boost_terms(&CURRENT.read(), words)
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn merge_prompt_words(saved: &[rules::Entry], phrases: Vec<String>) -> Vec<String> {
    let mut out: Vec<String> = saved.iter().map(|e| e.word.clone()).collect();
    for phrase in phrases {
        if !out
            .iter()
            .any(|w| w.to_lowercase() == phrase.to_lowercase())
        {
            out.push(phrase);
        }
    }
    out
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn to_json(strings: &[String]) -> String {
    serde_json::to_string(strings).unwrap_or_else(|_| "[]".into())
}

/// The phrases for the live session of the current take, as a JSON array for
/// the C entry points. Called on the live feeder thread when a session
/// opens: while the screen's names are still being read it waits for them,
/// but never past `CONTEXT_WAIT` after the take started. Later opens (a mic
/// switch) do not wait.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn live_contextual_strings_json() -> String {
    let names = {
        let mut take = TAKE.lock();
        while let Some(deadline) = take
            .as_ref()
            .filter(|t| t.names.is_none())
            .map(|t| t.deadline)
        {
            if Instant::now() >= deadline || TAKE_READY.wait_until(&mut take, deadline).timed_out()
            {
                break;
            }
        }
        take.as_ref()
            .and_then(|t| t.names.clone())
            .unwrap_or_default()
    };
    to_json(&screen_names::contextual_strings(&CURRENT.read(), &names))
}

/// The saved words only, for a dictation's live session: no screen names
/// and no wait.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn saved_contextual_strings_json() -> String {
    to_json(&screen_names::contextual_strings(&CURRENT.read(), &[]))
}

/// The current take's phrases without waiting, for a refresh after late
/// screen names.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn current_contextual_strings_json() -> String {
    to_json(&screen_names::contextual_strings(
        &CURRENT.read(),
        &current_names(),
    ))
}

/// Applies the spelling pass to transcript segments (`startMs`, `endMs`,
/// `text`) of the take in `dir`. Returns how many segment changes it made.
/// Segments an alias spanned are merged into one covering their time; other
/// fields of the first are kept. Segments `protected` accepts (agent
/// narration) are never rewritten, and a spelling never spans one.
///
/// Two passes: the saved dictionary exactly as before, then, when the take
/// read names from the screen, casing for those names. Keeping them apart
/// means a screen name can never change what the saved words produced.
pub fn correct_segments(
    dir: &Path,
    segments: &mut Vec<Value>,
    protected: impl Fn(&str) -> bool,
) -> usize {
    let entries = CURRENT.read().clone();
    let mut changed = correct_with(segments, &entries, &protected);
    let screen = screen_names::spelling_entries(&entries, &names_for(dir));
    if !screen.is_empty() {
        changed += correct_with(segments, &screen, &protected);
    }
    changed
}

/// The spelling pass with the saved dictionary only, for a dictation, which
/// has no take folder and reads no names from the screen. Returns how many
/// segment changes it made.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn correct_saved_segments(segments: &mut Vec<Value>) -> usize {
    let entries = CURRENT.read().clone();
    correct_with(segments, &entries, |_| false)
}

fn correct_with(
    segments: &mut Vec<Value>,
    entries: &[rules::Entry],
    protected: impl Fn(&str) -> bool,
) -> usize {
    if entries.is_empty() || segments.is_empty() {
        return 0;
    }
    let is_protected = |segment: &Value| protected(segment["text"].as_str().unwrap_or(""));
    let mut changed = 0;
    let mut out = Vec::with_capacity(segments.len());
    let mut run: Vec<Value> = Vec::new();
    for segment in std::mem::take(segments) {
        if is_protected(&segment) {
            changed += correct_run(&mut run, entries);
            out.append(&mut run);
            out.push(segment);
        } else {
            run.push(segment);
        }
    }
    changed += correct_run(&mut run, entries);
    out.append(&mut run);
    *segments = out;
    changed
}

/// The spelling pass over consecutive unprotected segments.
fn correct_run(segments: &mut Vec<Value>, entries: &[rules::Entry]) -> usize {
    if segments.is_empty() {
        return 0;
    }
    let texts: Vec<&str> = segments
        .iter()
        .map(|s| s["text"].as_str().unwrap_or(""))
        .collect();
    let Some(groups) = rules::correct(&texts, entries) else {
        return 0;
    };
    let mut changed = 0;
    let mut out = Vec::with_capacity(groups.len());
    for group in groups {
        let mut segment = segments[group.first].clone();
        if group.changed {
            changed += 1;
            segment["text"] = Value::String(group.text);
            if group.last > group.first {
                let end = segments[group.first..=group.last]
                    .iter()
                    .filter_map(|s| s["endMs"].as_u64())
                    .max()
                    .unwrap_or(0);
                segment["endMs"] = Value::from(end);
            }
        }
        out.push(segment);
    }
    *segments = out;
    changed
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn segments_keep_their_shape_and_merge_time() {
        let entries = rules::clean(vec![rules::Entry {
            word: "Codewright".into(),
            sounds_like: vec!["code wright".into()],
        }])
        .unwrap();
        let mut segments = vec![
            json!({"startMs": 0, "endMs": 100, "text": "ask"}),
            json!({"startMs": 100, "endMs": 200, "text": "code"}),
            json!({"startMs": 200, "endMs": 300, "text": "wright"}),
        ];
        assert_eq!(correct_with(&mut segments, &entries, |_| false), 1);
        assert_eq!(
            segments,
            vec![
                json!({"startMs": 0, "endMs": 100, "text": "ask"}),
                json!({"startMs": 100, "endMs": 300, "text": "Codewright"}),
            ]
        );
    }

    #[test]
    fn protected_segments_are_untouched_and_never_spanned() {
        let entries = rules::clean(vec![rules::Entry {
            word: "Codewright".into(),
            sounds_like: vec!["code wright".into(), "clippy".into()],
        }])
        .unwrap();
        let narration = |text: &str| text.starts_with("Narration: ");
        let mut segments = vec![
            json!({"startMs": 0, "endMs": 100, "text": "code"}),
            json!({"startMs": 100, "endMs": 200, "text": "Narration: open clippy"}),
            json!({"startMs": 200, "endMs": 300, "text": "wright"}),
            json!({"startMs": 300, "endMs": 400, "text": "clippy"}),
        ];
        assert_eq!(correct_with(&mut segments, &entries, narration), 1);
        assert_eq!(
            segments,
            vec![
                json!({"startMs": 0, "endMs": 100, "text": "code"}),
                json!({"startMs": 100, "endMs": 200, "text": "Narration: open clippy"}),
                json!({"startMs": 200, "endMs": 300, "text": "wright"}),
                json!({"startMs": 300, "endMs": 400, "text": "Codewright"}),
            ]
        );
    }

    /// The take tests share `TAKE`; one at a time.
    static TAKE_TESTS: parking_lot::Mutex<()> = parking_lot::const_mutex(());

    fn pending(dir: &str, wait: Duration) {
        *TAKE.lock() = Some(Take {
            dir: PathBuf::from(dir),
            deadline: Instant::now() + wait,
            names: None,
        });
    }

    #[test]
    fn screen_names_reach_only_their_take_and_are_forgotten() {
        let _serial = TAKE_TESTS.lock();
        pending("/takes/a", Duration::from_secs(60));
        deliver(Path::new("/takes/b"), vec!["Lagos".into()]);
        deliver(Path::new("/takes/a"), vec!["Priya Raman".into()]);
        assert_eq!(names_for(Path::new("/takes/a")), vec!["Priya Raman"]);
        assert!(names_for(Path::new("/takes/b")).is_empty());

        let mut segments = vec![json!({"startMs": 0, "endMs": 100, "text": "ask priya raman"})];
        assert_eq!(
            correct_segments(Path::new("/takes/b"), &mut segments, |_| false),
            0
        );
        assert_eq!(
            correct_segments(Path::new("/takes/a"), &mut segments, |_| false),
            1
        );
        assert_eq!(segments[0]["text"], "ask Priya Raman");

        end_take(Path::new("/takes/b"));
        assert_eq!(names_for(Path::new("/takes/a")), vec!["Priya Raman"]);
        end_take(Path::new("/takes/a"));
        assert!(names_for(Path::new("/takes/a")).is_empty());
    }

    #[test]
    fn the_live_session_waits_no_longer_than_the_deadline() {
        let _serial = TAKE_TESTS.lock();
        pending("/takes/slow", Duration::from_millis(80));
        let started = Instant::now();
        let json = live_contextual_strings_json();
        let waited = started.elapsed();
        assert!(waited >= Duration::from_millis(60), "{waited:?}");
        assert!(waited < Duration::from_millis(600), "{waited:?}");
        assert!(!json.contains("Priya"));
        // A later open (a mic switch) does not wait again.
        let started = Instant::now();
        live_contextual_strings_json();
        assert!(started.elapsed() < Duration::from_millis(150));
        // Names that arrive late still reach the spelling pass.
        deliver(Path::new("/takes/slow"), vec!["Priya".into()]);
        assert_eq!(names_for(Path::new("/takes/slow")), vec!["Priya"]);
        end_take(Path::new("/takes/slow"));
    }

    #[test]
    fn the_live_session_opens_as_soon_as_names_arrive() {
        let _serial = TAKE_TESTS.lock();
        pending("/takes/quick", Duration::from_secs(10));
        let deliverer = std::thread::spawn(|| {
            std::thread::sleep(Duration::from_millis(30));
            deliver(Path::new("/takes/quick"), vec!["Priya".into()]);
        });
        let started = Instant::now();
        let json = live_contextual_strings_json();
        assert!(started.elapsed() < Duration::from_secs(2));
        assert!(json.contains("Priya"), "{json}");
        deliverer.join().unwrap();
        end_take(Path::new("/takes/quick"));
    }

    #[test]
    fn no_take_means_no_wait_and_no_names() {
        let _serial = TAKE_TESTS.lock();
        *TAKE.lock() = None;
        let started = Instant::now();
        assert_eq!(
            live_contextual_strings_json(),
            to_json(&contextual_strings(Path::new("/x")))
        );
        assert!(started.elapsed() < Duration::from_millis(150));
    }

    #[test]
    fn nothing_listed_changes_nothing() {
        let mut segments = vec![json!({"startMs": 0, "endMs": 1, "text": "hello"})];
        assert_eq!(correct_with(&mut segments, &[], |_| false), 0);
        assert_eq!(
            segments,
            vec![json!({"startMs": 0, "endMs": 1, "text": "hello"})]
        );
    }
}
