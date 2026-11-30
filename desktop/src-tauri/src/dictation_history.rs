//! Dictation history: every Talk take that produced text (Dictate on Control,
//! Show on Option) is kept here, newest first, so nothing said is ever lost,
//! even when its paste did not land. The main window's Transcribe tab lists
//! it (`src/components/TranscribePanel.tsx`).
//!
//! - Local only: `dictation-history.json` in the app data folder, like the
//!   clipboard history. Never uploaded, never sent anywhere.
//! - Kept: the newest `MAX_ENTRIES`, none older than `MAX_AGE_MS`.
//! - Written off the UI thread (`spawn_blocking`), one write at a time, each
//!   writing the latest list, so a burst of changes cannot land out of order.
//! - The words are never logged; logs carry counts and errors only.
//! - A take thrown away with Esc, or one that pasted nothing, is never
//!   recorded: `record` is called only where the paste happens.

use std::path::PathBuf;

use parking_lot::Mutex;
use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, Manager};
use tauri_plugin_clipboard_manager::ClipboardExt;

pub(crate) const FILE_NAME: &str = "dictation-history.json";
/// The Transcribe tab listens for this to refresh.
pub(crate) const EVENT_CHANGED: &str = "dictation-history-changed";
/// How many dictations are kept. Past it the oldest go first.
pub(crate) const MAX_ENTRIES: usize = 1_000;
/// Dictations older than this go: 90 days.
pub(crate) const MAX_AGE_MS: i64 = 90 * 24 * 60 * 60 * 1000;
/// A single take is at most five minutes of speech, a few thousand
/// characters; this only bounds a pathological transcript.
pub(crate) const MAX_TEXT_BYTES: usize = 64 * 1024;

/// Which key made the take.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum DictationKind {
    /// Control by default: words only.
    Dictate,
    /// Option by default: words plus the recording's AREC path.
    Show,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Dictation {
    pub id: u64,
    /// Exactly what was pasted (for Show, the words and the recording line).
    pub text: String,
    pub kind: DictationKind,
    /// Unix milliseconds.
    pub at: i64,
}

/// The text as stored: trimmed, and cut at a character boundary past
/// `MAX_TEXT_BYTES`. `None` when there is nothing to keep.
pub(crate) fn clean_text(text: &str) -> Option<String> {
    let text = text.trim();
    if text.is_empty() {
        return None;
    }
    if text.len() <= MAX_TEXT_BYTES {
        return Some(text.to_string());
    }
    let mut end = MAX_TEXT_BYTES;
    while !text.is_char_boundary(end) {
        end -= 1;
    }
    Some(text[..end].to_string())
}

/// Adds a dictation at the top and prunes. Returns the new item's id, or
/// `None` when the text was empty.
pub(crate) fn push(
    entries: &mut Vec<Dictation>,
    text: &str,
    kind: DictationKind,
    now_ms: i64,
) -> Option<u64> {
    let text = clean_text(text)?;
    let id = entries.iter().map(|e| e.id).max().map_or(1, |max| max + 1);
    entries.insert(
        0,
        Dictation {
            id,
            text,
            kind,
            at: now_ms,
        },
    );
    prune(entries, now_ms);
    Some(id)
}

/// Newest first, at most `MAX_ENTRIES`, none older than `MAX_AGE_MS`. An item
/// dated in the future (a clock that jumped back) is kept, not dropped.
/// Returns whether anything changed.
pub(crate) fn prune(entries: &mut Vec<Dictation>, now_ms: i64) -> bool {
    let before = entries.len();
    let oldest = now_ms.saturating_sub(MAX_AGE_MS);
    entries.retain(|e| e.at >= oldest);
    entries.sort_by(|a, b| b.at.cmp(&a.at).then(b.id.cmp(&a.id)));
    entries.truncate(MAX_ENTRIES);
    entries.len() != before
}

/// Removes one item. False when it was already gone.
pub(crate) fn remove(entries: &mut Vec<Dictation>, id: u64) -> bool {
    let before = entries.len();
    entries.retain(|e| e.id != id);
    entries.len() != before
}

/// Reads a saved history. A missing, unreadable or corrupt file is an empty
/// history rather than an error: it only ever holds a convenience copy.
pub(crate) fn parse(bytes: &[u8], now_ms: i64) -> Vec<Dictation> {
    let mut entries = serde_json::from_slice::<Vec<Dictation>>(bytes).unwrap_or_default();
    prune(&mut entries, now_ms);
    entries
}

pub(crate) fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| d.as_millis() as i64)
        .unwrap_or(0)
}

/// The list in memory plus where it is saved.
pub struct DictationHistory {
    entries: Mutex<Vec<Dictation>>,
    path: Option<PathBuf>,
    /// Held across a write so two writes never interleave; each writes the
    /// list as it is when it gets the lock, so the last write is the newest.
    writing: Mutex<()>,
}

impl DictationHistory {
    pub(crate) fn load(path: Option<PathBuf>) -> Self {
        let entries = path
            .as_ref()
            .and_then(|p| std::fs::read(p).ok())
            .map(|bytes| parse(&bytes, now_ms()))
            .unwrap_or_default();
        Self {
            entries: Mutex::new(entries),
            path,
            writing: Mutex::new(()),
        }
    }

    pub(crate) fn snapshot(&self) -> Vec<Dictation> {
        self.entries.lock().clone()
    }

    pub(crate) fn entry(&self, id: u64) -> Option<Dictation> {
        self.entries.lock().iter().find(|e| e.id == id).cloned()
    }

    pub(crate) fn add(&self, text: &str, kind: DictationKind, now_ms: i64) -> Option<u64> {
        push(&mut self.entries.lock(), text, kind, now_ms)
    }

    pub(crate) fn delete(&self, id: u64) -> bool {
        remove(&mut self.entries.lock(), id)
    }

    pub(crate) fn clear(&self) {
        self.entries.lock().clear();
    }

    pub(crate) fn expire(&self, now_ms: i64) -> bool {
        prune(&mut self.entries.lock(), now_ms)
    }

    /// Writes the current list. Blocking: call it from `spawn_blocking`.
    /// An empty history is no file at all, so nothing cleared lingers.
    pub(crate) fn save(&self) -> std::io::Result<()> {
        let Some(path) = &self.path else {
            return Ok(());
        };
        let _writing = self.writing.lock();
        let entries = self.snapshot();
        let tmp = path.with_extension("json.tmp");
        if entries.is_empty() {
            for file in [path, &tmp] {
                match std::fs::remove_file(file) {
                    Err(err) if err.kind() != std::io::ErrorKind::NotFound => return Err(err),
                    _ => {}
                }
            }
            return Ok(());
        }
        if let Some(dir) = path.parent() {
            std::fs::create_dir_all(dir)?;
        }
        let bytes = serde_json::to_vec(&entries).map_err(std::io::Error::other)?;
        std::fs::write(&tmp, bytes)?;
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            std::fs::set_permissions(&tmp, std::fs::Permissions::from_mode(0o600))?;
        }
        std::fs::rename(&tmp, path)
    }
}

// ---------- App glue ----------

pub(crate) fn init(app: &AppHandle) {
    let path = app
        .path()
        .app_data_dir()
        .ok()
        .map(|dir| dir.join(FILE_NAME));
    let history = DictationHistory::load(path);
    app.manage(history);
}

/// Saves off the calling thread and tells the Transcribe tab.
fn persist(app: &AppHandle) {
    let app = app.clone();
    tauri::async_runtime::spawn_blocking(move || {
        if let Err(err) = app.state::<DictationHistory>().save() {
            tracing::warn!("dictation history could not be saved: {err}");
        }
        let _ = app.emit(EVENT_CHANGED, ());
    });
}

/// Keeps a take's text. Called once per take, where it is pasted.
pub(crate) fn record(app: &AppHandle, text: &str, kind: DictationKind) {
    let Some(history) = app.try_state::<DictationHistory>() else {
        return;
    };
    if history.add(text, kind, now_ms()).is_some() {
        persist(app);
    }
}

/// Async so the list is cloned off the main thread.
#[tauri::command]
pub async fn get_dictation_history(app: AppHandle) -> Vec<Dictation> {
    let history = app.state::<DictationHistory>();
    if history.expire(now_ms()) {
        persist(&app);
    }
    history.snapshot()
}

#[tauri::command]
pub async fn copy_dictation(app: AppHandle, id: u64) -> Result<(), String> {
    let entry = app
        .state::<DictationHistory>()
        .entry(id)
        .ok_or_else(|| "That dictation is no longer in the history.".to_string())?;
    app.clipboard()
        .write_text(entry.text)
        .map_err(|e| e.to_string())
}

#[tauri::command]
pub async fn delete_dictation(app: AppHandle, id: u64) -> Result<(), String> {
    if app.state::<DictationHistory>().delete(id) {
        persist(&app);
    }
    Ok(())
}

#[tauri::command]
pub async fn clear_dictation_history(app: AppHandle) -> Result<(), String> {
    app.state::<DictationHistory>().clear();
    persist(&app);
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    const DAY: i64 = 24 * 60 * 60 * 1000;

    #[test]
    fn newest_goes_first_with_increasing_ids() {
        let mut list = Vec::new();
        assert_eq!(
            push(&mut list, " first ", DictationKind::Dictate, 1_000),
            Some(1)
        );
        assert_eq!(
            push(&mut list, "second", DictationKind::Show, 2_000),
            Some(2)
        );
        assert_eq!(list[0].text, "second");
        assert_eq!(list[0].kind, DictationKind::Show);
        assert_eq!(list[1].text, "first");
    }

    #[test]
    fn blank_text_is_not_kept() {
        let mut list = Vec::new();
        assert_eq!(push(&mut list, "  \n ", DictationKind::Dictate, 1), None);
        assert!(list.is_empty());
    }

    #[test]
    fn the_history_is_capped_oldest_first() {
        let mut list = Vec::new();
        for i in 0..(MAX_ENTRIES as i64 + 5) {
            push(
                &mut list,
                &format!("take {i}"),
                DictationKind::Dictate,
                10_000 + i,
            );
        }
        assert_eq!(list.len(), MAX_ENTRIES);
        assert_eq!(list[0].text, format!("take {}", MAX_ENTRIES + 4));
        assert_eq!(list.last().unwrap().text, "take 5");
    }

    #[test]
    fn items_older_than_ninety_days_go() {
        let now = 200 * DAY;
        let mut list = vec![
            Dictation {
                id: 1,
                text: "old".into(),
                kind: DictationKind::Dictate,
                at: now - 91 * DAY,
            },
            Dictation {
                id: 2,
                text: "recent".into(),
                kind: DictationKind::Show,
                at: now - 89 * DAY,
            },
        ];
        assert!(prune(&mut list, now));
        assert_eq!(list.len(), 1);
        assert_eq!(list[0].text, "recent");
        assert!(!prune(&mut list, now));
    }

    #[test]
    fn ids_are_not_reused_after_a_delete() {
        let mut list = Vec::new();
        push(&mut list, "a", DictationKind::Dictate, 1);
        push(&mut list, "b", DictationKind::Dictate, 2);
        assert!(remove(&mut list, 1));
        assert!(!remove(&mut list, 1));
        assert_eq!(push(&mut list, "c", DictationKind::Dictate, 3), Some(3));
    }

    #[test]
    fn long_text_is_cut_on_a_character_boundary() {
        let text = "é".repeat(MAX_TEXT_BYTES); // two bytes each
        let kept = clean_text(&text).unwrap();
        assert!(kept.len() <= MAX_TEXT_BYTES);
        assert!(kept.chars().all(|c| c == 'é'));
    }

    #[test]
    fn it_round_trips_and_a_corrupt_file_is_empty() {
        let mut list = Vec::new();
        push(
            &mut list,
            "make this blue\n\nClipy recording: /x/recording.arec",
            DictationKind::Show,
            5,
        );
        let json = serde_json::to_string(&list).unwrap();
        assert!(json.contains("\"kind\":\"show\""));
        assert!(json.contains("\"at\":5"));
        assert_eq!(parse(json.as_bytes(), 5), list);
        assert!(parse(b"{not json", 5).is_empty());
    }

    #[test]
    fn saving_survives_a_restart_and_an_empty_history_leaves_no_file() {
        let dir = std::env::temp_dir().join(format!("clipy-dictation-{}", std::process::id()));
        let path = dir.join(FILE_NAME);
        let history = DictationHistory::load(Some(path.clone()));
        history.add("hello there", DictationKind::Dictate, now_ms());
        history.save().unwrap();
        let reloaded = DictationHistory::load(Some(path.clone()));
        assert_eq!(reloaded.snapshot().len(), 1);
        assert_eq!(reloaded.snapshot()[0].text, "hello there");
        reloaded.clear();
        reloaded.save().unwrap();
        assert!(!path.exists());
        let _ = std::fs::remove_dir_all(dir);
    }
}
