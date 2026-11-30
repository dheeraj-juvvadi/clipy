//! The native half of "names from your screen" (`screen_names.m`): one call
//! that captures the frontmost window that is not Clipy's, reads its text and
//! returns the names in it. Blocking, time-boxed, and only ever called from
//! the `clipy-screen-names` thread.

#![cfg(target_os = "macos")]

use std::os::raw::{c_char, c_int};
use std::time::Duration;

use serde_json::Value;

extern "C" {
    fn clipy_screen_names(exclude_pid: c_int, timeout_seconds: f64) -> *mut c_char;
    fn clipy_screen_names_free(value: *mut c_char);
}

/// What one capture found. Only counts are ever logged; `names` stays in
/// memory for the take.
pub struct ScreenText {
    pub names: Vec<String>,
    /// Lines of text Vision read.
    pub lines: u64,
    /// False when no window other than Clipy's was on screen.
    pub window: bool,
    /// How long the native side took, in milliseconds.
    pub ms: u64,
}

/// Captures and reads the frontmost foreign window. The error is a fixed
/// reason word (`timeout`, `permission`, `unsupported`, `window`, `capture`,
/// `recognize`), never screen content, so it is safe to log.
pub fn capture(timeout: Duration) -> Result<ScreenText, String> {
    let pid = c_int::try_from(std::process::id()).unwrap_or(0);
    // SAFETY: Category 8 — FFI contract. Returns an owned, NUL-terminated
    // `strdup`'d string (never NULL in practice) freed by
    // `clipy_screen_names_free` below, after it is copied.
    let raw = unsafe { clipy_screen_names(pid, timeout.as_secs_f64()) };
    if raw.is_null() {
        return Err("empty".into());
    }
    // SAFETY: Category 8 — FFI contract, see above; read once, then freed.
    let json = unsafe { std::ffi::CStr::from_ptr(raw) }
        .to_string_lossy()
        .into_owned();
    unsafe { clipy_screen_names_free(raw) };
    let value: Value = serde_json::from_str(&json).map_err(|_| "decode".to_string())?;
    if let Some(reason) = value["error"].as_str() {
        return Err(reason.to_string());
    }
    Ok(ScreenText {
        names: value["names"]
            .as_array()
            .map(|names| {
                names
                    .iter()
                    .filter_map(|n| n.as_str().map(str::to_string))
                    .collect()
            })
            .unwrap_or_default(),
        lines: value["lines"].as_u64().unwrap_or(0),
        window: value["window"].as_bool().unwrap_or(false),
        ms: value["ms"].as_u64().unwrap_or(0),
    })
}
