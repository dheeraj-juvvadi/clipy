//! "Learn from my edits" on macOS: after a Talk take pastes its words, read
//! the text field it pasted into once right after the paste and once when the
//! user is done with it, then hand the two readings to `learn`.
//!
//! What is read, and only when the switch is on and Accessibility is granted:
//! - The focused element of the app the paste went to, found through that
//!   app's own `AXFocusedUIElement` (never the system-wide element), and only
//!   when it belongs to that app and not to Clipy.
//! - Only plain text fields and text areas. A secure field (`AXSecureTextField`
//!   as role or subrole) is never read.
//! - Its `AXValue` exactly twice: once about a quarter second after the paste
//!   (plus its `AXSelectedTextRange`, to find where the paste landed) and once
//!   when focus leaves it or `DEADLINE` passes. In between only the focused
//!   element is compared, which reads no text.
//!
//! The first reading is cut down at once to the pasted words and a short
//! anchor on each side; the second to the stretch between the anchors. The
//! rest of the field is dropped as soon as it is read. Nothing but the
//! resulting suggestions is stored, and logs carry counts only.
//!
//! Threading: this runs on its own thread, like the cursor tracker's AX
//! labels. Every AX call targets a foreign pid (checked before and after),
//! which macOS serves over IPC, so it never runs AppKit's accessibility code
//! for one of Clipy's own windows on this thread (background threads never
//! touch Clipy's own UI). The NSWorkspace read of
//! the frontmost app is the same one the talk thread already makes.

use std::ffi::c_void;
use std::os::raw::c_char;
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::{Duration, Instant};

use tauri::AppHandle;

use super::learn;

/// Time for the target app to apply the ⌘V before the first reading.
const SETTLE: Duration = Duration::from_millis(250);
/// How often focus is checked between the two readings.
const POLL: Duration = Duration::from_millis(500);
/// The second reading happens by then even if focus never left the field.
const DEADLINE: Duration = Duration::from_secs(60);
/// A field longer than this (a terminal's whole scrollback) is not read.
const MAX_FIELD_UTF16: isize = 200_000;
/// Seconds an AX call may block on an app that is not answering.
const AX_TIMEOUT_SECONDS: f32 = 0.5;

/// Each paste starts a new generation; a watcher whose generation is stale
/// (a newer paste, or the switch turned off) stops without reading again.
static GENERATION: AtomicU64 = AtomicU64::new(0);

/// Stops any watcher in flight without its second reading.
pub fn cancel() {
    GENERATION.fetch_add(1, Ordering::SeqCst);
}

/// Starts watching the field a Talk take just pasted into in app `pid`.
/// `pasted` is everything pasted, `words` its leading spoken words.
pub fn start(app: &AppHandle, pid: i32, pasted: &str, words: &str) {
    let generation = GENERATION.fetch_add(1, Ordering::SeqCst) + 1;
    if pid <= 0 || pid == std::process::id() as i32 || words.trim().is_empty() {
        return;
    }
    if !cidre::ax::is_process_trusted() {
        return;
    }
    let app = app.clone();
    let pasted = pasted.to_string();
    let words = words.to_string();
    if let Err(err) = std::thread::Builder::new()
        .name("clipy-dict-learn".to_string())
        .spawn(move || run(app, generation, pid, pasted, words))
    {
        tracing::warn!("dictionary learning watcher did not start: {err}");
    }
}

fn current(generation: u64) -> bool {
    GENERATION.load(Ordering::SeqCst) == generation
}

fn target_is_frontmost(pid: i32) -> bool {
    match crate::clipboard_history::frontmost_target() {
        Some(crate::clipboard_history::PasteTarget::Pid(front)) => front == pid,
        None => false,
    }
}

fn run(app: AppHandle, generation: u64, pid: i32, pasted: String, words: String) {
    std::thread::sleep(SETTLE);
    if !current(generation) || !target_is_frontmost(pid) {
        return;
    }
    let Some(field) = guarded(|| Field::focused_in(pid)) else {
        tracing::debug!("dictionary learning: no readable text field after the paste");
        return;
    };
    let snapshot = guarded(|| {
        let text = field.text()?;
        learn::snapshot(&text, &pasted, &words, field.caret_utf16())
    });
    drop(pasted);
    drop(words);
    let Some(snapshot) = snapshot else {
        tracing::debug!("dictionary learning: the paste was not found in the field");
        return;
    };

    let deadline = Instant::now() + DEADLINE;
    loop {
        std::thread::sleep(POLL);
        if !current(generation) {
            return;
        }
        if Instant::now() >= deadline
            || !target_is_frontmost(pid)
            || !guarded(|| Some(field.still_focused())).unwrap_or(false)
        {
            break;
        }
    }
    if !current(generation) {
        return;
    }
    let edited = guarded(|| {
        // Checked again: a field can turn secure while it is edited.
        if !field.is_plain_text() {
            return None;
        }
        let text = field.text()?;
        learn::edited_words(&snapshot, &text)
    });
    let Some(edited) = edited else {
        tracing::debug!("dictionary learning: the edited words could not be found");
        return;
    };
    let pairs = learn::correction_pairs(&snapshot.words, &edited);
    tracing::info!(pairs = pairs.len(), "dictionary learning finished a paste");
    if !pairs.is_empty() && current(generation) {
        super::offer(&app, &pairs);
    }
}

/// Runs AX work under the same foreign-exception guard the cursor tracker
/// uses: an NSException from the AX runtime must never abort the thread.
fn guarded<T>(work: impl FnOnce() -> Option<T>) -> Option<T> {
    objc2::exception::catch(std::panic::AssertUnwindSafe(work))
        .ok()
        .flatten()
}

const K_AX_ERROR_SUCCESS: i32 = 0;
const K_CFSTRING_ENCODING_UTF8: u32 = 0x0800_0100;
/// `kAXValueTypeCFRange` in AXValue.h.
const K_AX_VALUE_TYPE_CFRANGE: u32 = 4;

#[repr(C)]
#[derive(Default)]
struct CFRange {
    location: isize,
    length: isize,
}

#[link(name = "ApplicationServices", kind = "framework")]
extern "C" {
    fn AXUIElementCreateApplication(pid: i32) -> *mut c_void;
    fn AXUIElementCopyAttributeValue(
        element: *mut c_void,
        attribute: *const c_void,
        value: *mut *mut c_void,
    ) -> i32;
    fn AXUIElementGetPid(element: *mut c_void, pid: *mut i32) -> i32;
    fn AXUIElementSetMessagingTimeout(element: *mut c_void, timeout_seconds: f32) -> i32;
    fn AXValueGetTypeID() -> usize;
    fn AXValueGetValue(value: *const c_void, the_type: u32, value_ptr: *mut c_void) -> u8;
}

#[link(name = "CoreFoundation", kind = "framework")]
extern "C" {
    fn CFStringCreateWithCString(
        alloc: *const c_void,
        c_str: *const u8,
        encoding: u32,
    ) -> *const c_void;
    fn CFStringGetLength(the_string: *const c_void) -> isize;
    fn CFStringGetMaximumSizeForEncoding(length: isize, encoding: u32) -> isize;
    fn CFStringGetCString(
        the_string: *const c_void,
        buffer: *mut c_char,
        buffer_size: isize,
        encoding: u32,
    ) -> u8;
    fn CFGetTypeID(cf: *const c_void) -> usize;
    fn CFStringGetTypeID() -> usize;
    fn CFEqual(a: *const c_void, b: *const c_void) -> u8;
    fn CFRelease(cf: *const c_void);
}

/// An owned (+1) CoreFoundation reference, released on drop.
struct Owned(*mut c_void);

impl Owned {
    fn new(ptr: *mut c_void) -> Option<Self> {
        (!ptr.is_null()).then_some(Self(ptr))
    }
}

impl Drop for Owned {
    fn drop(&mut self) {
        // SAFETY: a non-null +1 reference this wrapper owns alone.
        unsafe { CFRelease(self.0 as *const c_void) }
    }
}

fn cf_string(bytes: &'static [u8]) -> Option<Owned> {
    // SAFETY: `bytes` is a NUL-terminated literal; the result is +1.
    Owned::new(unsafe {
        CFStringCreateWithCString(std::ptr::null(), bytes.as_ptr(), K_CFSTRING_ENCODING_UTF8)
            as *mut c_void
    })
}

fn copy_attribute(element: &Owned, name: &'static [u8]) -> Option<Owned> {
    let attribute = cf_string(name)?;
    let mut value = std::ptr::null_mut();
    // SAFETY: both references are live; a returned value is +1.
    let err = unsafe { AXUIElementCopyAttributeValue(element.0, attribute.0, &mut value) };
    if err == K_AX_ERROR_SUCCESS {
        Owned::new(value)
    } else {
        None
    }
}

/// The value as a Rust string, only when it is a CFString no longer than
/// `MAX_FIELD_UTF16`.
fn to_string(value: &Owned) -> Option<String> {
    // SAFETY: `value` is live; the buffer is sized by CoreFoundation for the
    // string's length plus the terminator.
    unsafe {
        if CFGetTypeID(value.0) != CFStringGetTypeID() {
            return None;
        }
        let length = CFStringGetLength(value.0);
        if !(0..=MAX_FIELD_UTF16).contains(&length) {
            return None;
        }
        let size = CFStringGetMaximumSizeForEncoding(length, K_CFSTRING_ENCODING_UTF8) + 1;
        let mut buffer = vec![0u8; usize::try_from(size).ok()?];
        if CFStringGetCString(
            value.0,
            buffer.as_mut_ptr().cast(),
            size,
            K_CFSTRING_ENCODING_UTF8,
        ) == 0
        {
            return None;
        }
        let text = std::ffi::CStr::from_bytes_until_nul(&buffer).ok()?;
        Some(text.to_string_lossy().into_owned())
    }
}

fn element_pid(element: &Owned) -> Option<i32> {
    let mut pid = 0;
    // SAFETY: `element` is a live AXUIElement.
    (unsafe { AXUIElementGetPid(element.0, &mut pid) } == K_AX_ERROR_SUCCESS).then_some(pid)
}

/// The text field the paste went into, held between the two readings.
struct Field {
    app: Owned,
    element: Owned,
}

impl Field {
    /// The focused element of app `pid`, when it is a plain text field in
    /// that app and not in Clipy.
    fn focused_in(pid: i32) -> Option<Self> {
        let own_pid = std::process::id() as i32;
        if pid == own_pid {
            return None;
        }
        // SAFETY: a +1 reference for a foreign pid, owned by `Owned`.
        let app = Owned::new(unsafe { AXUIElementCreateApplication(pid) })?;
        // SAFETY: `app` is live. A failure keeps the system default.
        unsafe { AXUIElementSetMessagingTimeout(app.0, AX_TIMEOUT_SECONDS) };
        let element = copy_attribute(&app, b"AXFocusedUIElement\0")?;
        let element_pid = element_pid(&element)?;
        if element_pid != pid || element_pid == own_pid {
            return None;
        }
        let field = Self { app, element };
        field.is_plain_text().then_some(field)
    }

    fn string_attribute(&self, name: &'static [u8]) -> Option<String> {
        to_string(&copy_attribute(&self.element, name)?)
    }

    /// A text field, text area or combo box, and never a secure field.
    fn is_plain_text(&self) -> bool {
        let role = self.string_attribute(b"AXRole\0");
        let subrole = self.string_attribute(b"AXSubrole\0");
        let secure = "AXSecureTextField";
        if role.as_deref() == Some(secure) || subrole.as_deref() == Some(secure) {
            return false;
        }
        matches!(
            role.as_deref(),
            Some("AXTextField" | "AXTextArea" | "AXComboBox")
        )
    }

    /// The field's whole text. Called twice per paste, never more.
    fn text(&self) -> Option<String> {
        self.string_attribute(b"AXValue\0")
    }

    /// Where the insertion point is, in UTF-16 units, to pick the pasted
    /// copy when the same words appear twice.
    fn caret_utf16(&self) -> Option<usize> {
        let value = copy_attribute(&self.element, b"AXSelectedTextRange\0")?;
        let mut range = CFRange::default();
        // SAFETY: the value's type is checked before it is unpacked into a
        // CFRange-sized buffer.
        let ok = unsafe {
            CFGetTypeID(value.0) == AXValueGetTypeID()
                && AXValueGetValue(
                    value.0,
                    K_AX_VALUE_TYPE_CFRANGE,
                    (&mut range as *mut CFRange).cast(),
                ) != 0
        };
        if !ok || range.location < 0 || range.length < 0 {
            return None;
        }
        usize::try_from(range.location + range.length).ok()
    }

    /// Whether the app's focused element is still this field. Reads no text.
    fn still_focused(&self) -> bool {
        let Some(now) = copy_attribute(&self.app, b"AXFocusedUIElement\0") else {
            return false;
        };
        // SAFETY: both references are live.
        unsafe { CFEqual(now.0 as *const c_void, self.element.0 as *const c_void) != 0 }
    }
}
