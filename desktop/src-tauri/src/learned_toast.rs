//! "Added to your dictionary": the corner pop-up shown when "Learn from my
//! edits" adds words after the user fixed a Talk paste
//! (`src/routes/LearnedToast.tsx`). It names the words and offers Undo, like
//! Wispr Flow: words are added straight away and Undo takes them back,
//! instead of waiting for Add in Settings.
//!
//! It works like the paste pop-up (`paste_fallback.rs`), and uses its timing
//! and placement: bottom-right of the display under the pointer, never takes
//! focus, excluded from screen capture, hides 10 s after it appears unless
//! the pointer is over it. Undo and close hand focus back to the app the
//! user was in if a click brought Clipy forward.
//!
//! Undo takes back exactly what that paste added
//! (`transcription_dictionary::undo_learned`) and remembers the pairs so the
//! same fix is not learned again. Logs carry counts only, never the words.

#![cfg_attr(not(target_os = "macos"), allow(dead_code))]

use serde::Serialize;

use crate::transcription_dictionary::learn::Learned;

/// Logical width of the pop-up. Its height follows the number of lines
/// (`height`), measured from the page: about 145 px with one word, plus 21
/// per extra line, rounded up for font rendering.
pub(crate) const WIDTH: f64 = 340.0;
const BASE_HEIGHT: f64 = 128.0;
const LINE_HEIGHT: f64 = 22.0;
/// Words listed by name; the rest read as "and N more".
pub(crate) const LISTED_WORDS: usize = 3;

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LearnedWordDto {
    word: String,
    sounds_like: Option<String>,
}

/// What the pop-up shows. `id` ties Undo to this showing, so a click on a
/// pop-up that has since been replaced cannot undo the newer words.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LearnedToastDto {
    id: u64,
    words: Vec<LearnedWordDto>,
    more: usize,
}

/// Window height for what `toast` lists: its words, plus the "and N more"
/// line when there is one.
pub(crate) fn height(toast: &LearnedToastDto) -> f64 {
    let lines = toast.words.len().max(1) + usize::from(toast.more > 0);
    BASE_HEIGHT + LINE_HEIGHT * lines as f64
}

pub(crate) fn dto(id: u64, learned: &[Learned]) -> LearnedToastDto {
    LearnedToastDto {
        id,
        words: learned
            .iter()
            .take(LISTED_WORDS)
            .map(|l| LearnedWordDto {
                word: l.word.clone(),
                sounds_like: l.sounds_like.clone(),
            })
            .collect(),
        more: learned.len().saturating_sub(LISTED_WORDS),
    }
}

#[cfg(target_os = "macos")]
pub(crate) use mac::show;

/// What the pop-up shows, read by its window when it opens.
#[cfg(target_os = "macos")]
#[tauri::command]
pub fn get_learned_toast() -> Option<LearnedToastDto> {
    mac::current()
}

/// Undo: removes the words this pop-up announced, then closes it.
#[cfg(target_os = "macos")]
#[tauri::command]
pub fn undo_learned_words(app: tauri::AppHandle, id: u64) -> Result<(), String> {
    mac::undo(&app, id)
}

#[cfg(target_os = "macos")]
#[tauri::command]
pub fn close_learned_toast(app: tauri::AppHandle) {
    mac::close(&app)
}

#[cfg(target_os = "macos")]
mod mac {
    use super::*;
    use crate::clipboard_history::PasteTarget;
    use crate::paste_fallback::{corner_position, hide_due, MARGIN};
    use parking_lot::Mutex;
    use std::sync::atomic::{AtomicU64, Ordering};
    use std::time::{Duration, Instant};
    use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

    const LABEL: &str = "dictionary-toast";
    const EVENT_SHOW: &str = "dictionary-toast-show";

    struct Shown {
        dto: LearnedToastDto,
        learned: Vec<Learned>,
        /// The app to hand focus back to after Undo or close.
        return_to: Option<PasteTarget>,
    }

    static SHOWN: Mutex<Option<Shown>> = Mutex::new(None);
    /// Each showing gets a new number; a stale auto-hide timer stops.
    static GENERATION: AtomicU64 = AtomicU64::new(0);

    /// Shows the pop-up for words just added. Never blocks the caller (the
    /// learning watcher's thread): the window work runs on the async
    /// runtime, like the paste pop-up's.
    pub(crate) fn show(app: &AppHandle, learned: Vec<Learned>) {
        if learned.is_empty() {
            return;
        }
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            let count = learned.len();
            if let Err(err) = show_now(&app, learned).await {
                tracing::warn!(count, "dictionary pop-up could not be shown: {err}");
            }
        });
    }

    fn window(app: &AppHandle) -> Result<tauri::WebviewWindow, String> {
        if let Some(window) = app.get_webview_window(LABEL) {
            return Ok(window);
        }
        let window = WebviewWindowBuilder::new(
            app,
            LABEL,
            WebviewUrl::App("index.html#dictionary-toast".into()),
        )
        .title(crate::i18n::t("notifications.talkTitle"))
        .inner_size(WIDTH, BASE_HEIGHT + LINE_HEIGHT)
        .decorations(false)
        .transparent(true)
        .shadow(true)
        .always_on_top(true)
        .skip_taskbar(true)
        .resizable(false)
        .accept_first_mouse(true)
        // Never takes focus from the app the user is typing in.
        .focused(false)
        .focusable(false)
        .visible(false)
        .build()
        .map_err(|e| format!("open dictionary pop-up: {e}"))?;
        let _ = window.set_visible_on_all_workspaces(true);
        let sharing_window = window.clone();
        crate::commands::run_on_main_thread_result(app, "dictionary pop-up sharing", move |_| {
            if let Ok(ns_window) = sharing_window.ns_window() {
                // SAFETY: the live Tauri window owns this NSWindow, and AppKit
                // is called on the main thread. The user's words never belong
                // in a recording.
                unsafe { crate::commands::set_window_sharing_none(ns_window) };
            }
            Ok(())
        })?;
        Ok(window)
    }

    /// Bottom-right of the display under the pointer.
    fn place(app: &AppHandle, window: &tauri::WebviewWindow, height: f64) {
        let monitor = app
            .cursor_position()
            .ok()
            .and_then(|p| app.monitor_from_point(p.x, p.y).ok().flatten())
            .or_else(|| app.primary_monitor().ok().flatten());
        let Some(monitor) = monitor else { return };
        let scale = monitor.scale_factor();
        let work = monitor.work_area();
        let (x, y) = corner_position(
            (
                f64::from(work.position.x),
                f64::from(work.position.y),
                f64::from(work.size.width),
                f64::from(work.size.height),
            ),
            (WIDTH * scale, height * scale),
            MARGIN * scale,
        );
        let position = tauri::PhysicalPosition::new(x.round() as i32, y.round() as i32);
        // Move, size, move: see `clipboard_history::place` for why.
        let _ = window.set_position(position);
        let _ = window.set_size(tauri::PhysicalSize::new(
            (WIDTH * scale).round() as u32,
            (height * scale).round() as u32,
        ));
        let _ = window.set_position(position);
    }

    async fn show_now(app: &AppHandle, learned: Vec<Learned>) -> Result<(), String> {
        let generation = GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
        let dto = dto(generation, &learned);
        *SHOWN.lock() = Some(Shown {
            dto: dto.clone(),
            learned,
            return_to: crate::clipboard_history::frontmost_target(),
        });
        let window = window(app)?;
        place(app, &window, height(&dto));
        let _ = window.emit_to(LABEL, EVENT_SHOW, &dto);
        window.show().map_err(|e| e.to_string())?;
        let app = app.clone();
        tauri::async_runtime::spawn(async move { auto_hide(app, generation).await });
        Ok(())
    }

    fn pointer_over(app: &AppHandle, window: &tauri::WebviewWindow) -> bool {
        let (Ok(pointer), Ok(origin), Ok(size)) = (
            app.cursor_position(),
            window.outer_position(),
            window.outer_size(),
        ) else {
            return false;
        };
        let (left, top) = (f64::from(origin.x), f64::from(origin.y));
        pointer.x >= left
            && pointer.x <= left + f64::from(size.width)
            && pointer.y >= top
            && pointer.y <= top + f64::from(size.height)
    }

    async fn auto_hide(app: AppHandle, generation: u64) {
        let shown = Instant::now();
        let mut last_hover: Option<Instant> = None;
        loop {
            tokio::time::sleep(Duration::from_millis(250)).await;
            if GENERATION.load(Ordering::SeqCst) != generation {
                return;
            }
            let Some(window) = app.get_webview_window(LABEL) else {
                return;
            };
            if !window.is_visible().unwrap_or(false) {
                return;
            }
            let hovered = pointer_over(&app, &window);
            if hovered {
                last_hover = Some(Instant::now());
            }
            let since_hover = last_hover.map(|at| at.elapsed().as_millis() as u64);
            if hide_due(shown.elapsed().as_millis() as u64, since_hover, hovered) {
                hide(&app, false);
                return;
            }
        }
    }

    /// Hides the pop-up; `give_focus_back` after a click on it, in case the
    /// click brought Clipy forward.
    fn hide(app: &AppHandle, give_focus_back: bool) -> Option<Shown> {
        GENERATION.fetch_add(1, Ordering::SeqCst);
        let shown = SHOWN.lock().take();
        if let Some(window) = app.get_webview_window(LABEL) {
            let _ = window.hide();
        }
        if give_focus_back && crate::clipboard_history::clipy_is_frontmost() {
            if let Some(target) = shown.as_ref().and_then(|s| s.return_to) {
                crate::clipboard_history::activate_target(target);
            }
        }
        shown
    }

    pub(super) fn current() -> Option<LearnedToastDto> {
        SHOWN.lock().as_ref().map(|s| s.dto.clone())
    }

    pub(super) fn undo(app: &AppHandle, id: u64) -> Result<(), String> {
        let learned = {
            let shown = SHOWN.lock();
            match shown.as_ref() {
                Some(s) if s.dto.id == id => s.learned.clone(),
                _ => return Err("Those words were already kept.".into()),
            }
        };
        crate::transcription_dictionary::undo_learned(app, &learned)?;
        hide(app, true);
        Ok(())
    }

    pub(super) fn close(app: &AppHandle) {
        hide(app, true);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn learned(word: &str, from: Option<&str>) -> Learned {
        Learned {
            word: word.into(),
            sounds_like: from.map(str::to_string),
            new_entry: true,
        }
    }

    #[test]
    fn lists_three_words_and_counts_the_rest() {
        let all = [
            learned("Clipy", Some("clippy")),
            learned("Acmesera", Some("acme sera")),
            learned("GitHub", None),
            learned("Jira", Some("jera")),
            learned("Linear", Some("liner")),
        ];
        let shown = dto(7, &all);
        assert_eq!(shown.id, 7);
        assert_eq!(shown.words.len(), LISTED_WORDS);
        assert_eq!(shown.words[0].word, "Clipy");
        assert_eq!(shown.words[2].sounds_like, None);
        assert_eq!(shown.more, 2);
        assert_eq!(dto(1, &all[..1]).more, 0);
    }

    #[test]
    fn height_fits_the_measured_page() {
        // Heights measured from the built page (Chromium, 340 px wide).
        let all = [
            learned("Clipy", Some("clippy")),
            learned("Acmesera", Some("acme sera")),
            learned("GitHub", None),
            learned("Jira", Some("jera")),
        ];
        for (count, needed) in [(1, 144.2), (2, 165.4), (3, 186.6), (4, 208.6)] {
            let h = height(&dto(1, &all[..count]));
            assert!(h >= needed + 4.0 && h <= needed + 12.0, "{count} words: {h} for {needed}");
        }
    }
}
