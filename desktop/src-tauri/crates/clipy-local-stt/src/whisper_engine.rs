//! `whisper-small` through whisper.cpp (`whisper-rs-sys`), optionally with
//! the user's dictionary as the initial prompt.
//!
//! The prompt is off by default ([`WHISPER_DICTIONARY_PROMPT`]). On the
//! 2026-11-29 benchmark (9 English recordings, 92 dictionary words) it took
//! dictionary recall from 79% (the spelling pass alone) to 87%, but rewrote
//! 9% of the words that were not dictionary words: it tidied speech,
//! invented possessives and once invented a sentence. The spelling pass
//! still runs on Whisper small's output, so the words keep their spelling.
//!
//! Why whisper.cpp and not the sherpa-onnx Whisper the `multilingual` model
//! uses: sherpa-onnx cannot take a prompt, and a prompt listing the words is
//! what makes Whisper spell names right. Three settings make the prompt work
//! (measured with whisper.cpp on 2026-11-28, see the PR that added this):
//!
//! - timestamps stay on. With them off whisper.cpp decodes each 30 s window
//!   as one run and silently dropped about half the speech on the test file;
//! - the prompt is carried into every window (`carry_initial_prompt`), not
//!   only the first;
//! - the text context holds the prompt and nothing else (`n_max_text_ctx`),
//!   so a window's own output never becomes the next window's prompt. That
//!   output feedback is how Whisper starts repeating a line to the end of a
//!   long recording.
//!
//! Audio still arrives in the crate's silence-cut pieces (under 28 s, see
//! `local::chunking_for`), so silence is never sent (Whisper invents words in
//! it) and a failed piece is a gap, not a failed transcript.

// The pure helpers below are used by the engine only, but stay compiled
// (and tested) in builds without it.
#![cfg_attr(not(feature = "whisper"), allow(dead_code))]

use crate::chunking::RelativeSegment;

/// Whether `whisper-small` gets the dictionary as its prompt. Off: the
/// prompt rewrote 9% of the other words for about 8 points of dictionary
/// recall over the spelling pass alone (see the module docs). With it off
/// no prompt is built, so [`echoes_prompt`] has no entries to match and
/// never drops a segment. Kept so the prompt can be measured again.
pub(crate) const WHISPER_DICTIONARY_PROMPT: bool = false;

/// Prompt tokens kept at most. whisper.cpp uses at most `n_text_ctx / 2`
/// (224 for every Whisper size) for the prompt, one of which marks it, and
/// keeps the *last* tokens of a longer prompt. Words are dropped from the end
/// of the list instead, so the first words, the ones the user listed first,
/// always reach the model.
pub(crate) const MAX_PROMPT_TOKENS: usize = 200;

/// The dictionary entries that go into the prompt: in list order, trimmed,
/// without repeats (ignoring case). Each stays one unit, whatever
/// punctuation it holds ("Acme Corporation, Inc.").
pub(crate) fn prompt_entries(words: &[String]) -> Vec<String> {
    let mut seen: Vec<String> = Vec::new();
    let mut out: Vec<String> = Vec::new();
    for w in words {
        let w = w.trim();
        if w.is_empty() || w.contains('\0') {
            continue;
        }
        let key = w.to_lowercase();
        if seen.contains(&key) {
            continue;
        }
        seen.push(key);
        out.push(w.to_string());
    }
    out
}

/// The dictionary as a prompt: [`prompt_entries`] separated by commas and
/// ending with a full stop, the way a list of names would be written in a
/// transcript. `None` for no words.
pub(crate) fn build_prompt(words: &[String]) -> Option<String> {
    let entries = prompt_entries(words);
    if entries.is_empty() {
        None
    } else {
        Some(format!("{}.", entries.join(", ")))
    }
}

/// A prompt that fits: its text, its token count, and the entries it holds
/// (for [`echoes_prompt`], which must never re-split the text on commas).
#[derive(Clone, Debug, PartialEq)]
pub(crate) struct FittedPrompt {
    pub text: String,
    pub tokens: usize,
    pub entries: Vec<String>,
}

/// The longest leading part of `words` whose prompt fits in `max_tokens`,
/// given a tokenizer. Returns `None` when not even the first word fits.
pub(crate) fn fit_prompt(
    words: &[String],
    max_tokens: usize,
    count_tokens: &mut dyn FnMut(&str) -> Option<usize>,
) -> Option<FittedPrompt> {
    let mut n = words.len();
    while n > 0 {
        if let Some(text) = build_prompt(&words[..n]) {
            match count_tokens(&text) {
                Some(tokens) if tokens <= max_tokens => {
                    return Some(FittedPrompt {
                        text,
                        tokens,
                        entries: prompt_entries(&words[..n]),
                    })
                }
                _ => {}
            }
        }
        n -= 1;
    }
    None
}

/// Lowercase letters and digits, one string per word.
fn plain_words(s: &str) -> Vec<String> {
    s.split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .map(str::to_lowercase)
        .collect()
}

/// A segment's text with whisper.cpp's non-speech annotations removed, or
/// `None` when nothing spoken is left: `[BLANK_AUDIO]`, `[Music]`,
/// `(upbeat music)`, `*sighs*`, `♪`. Square brackets are removed anywhere in
/// the text (whisper.cpp writes non-speech in them, speech never uses them).
/// Parentheses and asterisks only count when they are all there is, since a
/// speaker can say something that ends up in parentheses.
pub(crate) fn clean_segment_text(text: &str) -> Option<String> {
    let mut out = String::with_capacity(text.len());
    let mut depth = 0usize;
    for c in text.chars() {
        match c {
            '[' => depth += 1,
            ']' if depth > 0 => depth -= 1,
            _ if depth == 0 => out.push(c),
            _ => {}
        }
    }
    let collapsed = out.split_whitespace().collect::<Vec<_>>().join(" ");
    let only_annotation = {
        let t = collapsed
            .trim_matches(|c: char| !c.is_alphanumeric() && c != '(' && c != ')' && c != '*');
        (t.starts_with('(')
            && t.ends_with(')')
            && !t[1..t.len().saturating_sub(1)].contains(['(', ')']))
            || (t.len() > 1 && t.starts_with('*') && t.ends_with('*'))
    };
    if only_annotation || !collapsed.chars().any(char::is_alphanumeric) {
        return None;
    }
    Some(collapsed)
}

/// Whether a segment is the prompt's list read back rather than speech.
/// Given a list of names and little to hear, Whisper sometimes writes the
/// list itself. A segment is dropped only when it is nothing but two or more
/// whole dictionary entries, back to back in the prompt's order, and at least
/// three words: that is the list, not a name. A single entry, however many
/// words or commas it has ("Amazon Web Services", "Acme Corporation, Inc."),
/// and any sentence that names dictionary words among other words are always
/// kept. `entries` are the prompt's entries as the user wrote them
/// ([`prompt_entries`]), never the prompt text split on commas.
pub(crate) fn echoes_prompt(text: &str, entries: &[String]) -> bool {
    let seg = plain_words(text);
    if seg.len() < 3 {
        return false;
    }
    let entries: Vec<Vec<String>> = entries
        .iter()
        .map(|e| plain_words(e))
        .filter(|e| !e.is_empty())
        .collect();
    (0..entries.len()).any(|start| {
        let mut at = 0;
        let mut whole = 0;
        for entry in &entries[start..] {
            if seg.len() - at < entry.len() || seg[at..at + entry.len()] != entry[..] {
                break;
            }
            at += entry.len();
            whole += 1;
            if at == seg.len() {
                return whole >= 2;
            }
        }
        false
    })
}

/// Turn whisper.cpp's segments (centiseconds from the start of the piece)
/// into piece-relative seconds, dropping non-speech and read-backs of the
/// prompt's `entries` (empty when there was no prompt).
pub(crate) fn tidy_segments(
    raw: impl IntoIterator<Item = (i64, i64, String)>,
    entries: &[String],
) -> Vec<RelativeSegment> {
    raw.into_iter()
        .filter_map(|(t0, t1, text)| {
            let text = clean_segment_text(&text)?;
            if echoes_prompt(&text, entries) {
                return None;
            }
            let start = t0.max(0) as f64 / 100.0;
            let end = (t1.max(t0).max(0)) as f64 / 100.0;
            Some(RelativeSegment { start, end, text })
        })
        .collect()
}

#[cfg(feature = "whisper")]
pub(crate) use real::WhisperCpp;

#[cfg(feature = "whisper")]
mod real {
    use std::ffi::{c_char, c_void, CStr, CString};
    use std::path::Path;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Arc, Once};

    use whisper_rs_sys as sys;

    use super::{fit_prompt, tidy_segments, MAX_PROMPT_TOKENS};
    use crate::engine::PieceAnswer;
    use crate::models::{model_file_paths, LocalModelId};

    /// One loaded whisper.cpp model and its decoding state.
    pub(crate) struct WhisperCpp {
        ctx: *mut sys::whisper_context,
        prompt: Option<(CString, usize)>,
        /// The entries the prompt holds, for spotting a read-back.
        prompt_entries: Vec<String>,
        threads: i32,
        stop: Option<Arc<AtomicBool>>,
    }

    // SAFETY: created, used and freed on one worker thread; only moved there.
    unsafe impl Send for WhisperCpp {}

    unsafe extern "C" fn quiet_log(
        _level: sys::ggml_log_level,
        _text: *const c_char,
        _user: *mut c_void,
    ) {
    }

    /// The crate never logs; whisper.cpp and ggml print to stderr unless told otherwise.
    fn silence_logs() {
        static ONCE: Once = Once::new();
        // SAFETY: installs a callback that ignores its arguments.
        ONCE.call_once(|| unsafe { sys::whisper_log_set(Some(quiet_log), std::ptr::null_mut()) });
    }

    unsafe extern "C" fn should_abort(data: *mut c_void) -> bool {
        if data.is_null() {
            return false;
        }
        // SAFETY: `data` points at the AtomicBool inside the `Arc` that
        // `decode` keeps alive for the whole `whisper_full` call.
        (*(data as *const AtomicBool)).load(Ordering::SeqCst)
    }

    impl WhisperCpp {
        pub fn new(dir: &Path, words: &[String], threads: i32) -> Result<Self, String> {
            silence_logs();
            let path = model_file_paths(LocalModelId::WhisperSmall, dir)
                .into_iter()
                .next()
                .map(|(_, p)| p)
                .ok_or("missing model file")?;
            let path = path
                .to_str()
                .ok_or("the model folder path is not valid UTF-8")?;
            let path = CString::new(path).map_err(|_| "a model path contains a NUL byte")?;
            // SAFETY: plain C calls; `path` outlives them.
            let ctx = unsafe {
                let mut params = sys::whisper_context_default_params();
                // Metal when the `metal` feature built it in; CPU otherwise.
                params.use_gpu = cfg!(feature = "metal");
                params.flash_attn = true;
                sys::whisper_init_from_file_with_params(path.as_ptr(), params)
            };
            if ctx.is_null() {
                return Err("the speech model could not be loaded".into());
            }
            let mut me = WhisperCpp {
                ctx,
                prompt: None,
                prompt_entries: Vec::new(),
                threads: threads.max(1),
                stop: None,
            };
            let words: &[String] = if super::WHISPER_DICTIONARY_PROMPT {
                words
            } else {
                &[]
            };
            let fitted = fit_prompt(words, MAX_PROMPT_TOKENS, &mut |p| me.count_tokens(p));
            if let Some(fitted) = fitted {
                if let Ok(text) = CString::new(fitted.text) {
                    me.prompt = Some((text, fitted.tokens));
                    me.prompt_entries = fitted.entries;
                }
            }
            Ok(me)
        }

        fn count_tokens(&self, text: &str) -> Option<usize> {
            let c = CString::new(text).ok()?;
            // SAFETY: a live context and a NUL-terminated string. With no
            // buffer whisper_tokenize returns minus the number of tokens.
            let n = unsafe { sys::whisper_token_count(self.ctx, c.as_ptr()) };
            usize::try_from(n).ok()
        }

        pub fn set_stop(&mut self, stop: Arc<AtomicBool>) {
            self.stop = Some(stop);
        }

        pub fn decode(&mut self, samples: &[f32]) -> Result<PieceAnswer, String> {
            let len = i32::try_from(samples.len()).map_err(|_| "piece too long".to_string())?;
            let stop = self.stop.clone();
            // SAFETY: every pointer placed in `params` (prompt, language,
            // abort flag) outlives the `whisper_full` call; the segment
            // strings are copied out before the next call can free them.
            unsafe {
                let mut params = sys::whisper_full_default_params(
                    sys::whisper_sampling_strategy_WHISPER_SAMPLING_GREEDY,
                );
                params.n_threads = self.threads;
                params.translate = false;
                params.no_context = true;
                params.no_timestamps = false;
                params.single_segment = false;
                params.print_special = false;
                params.print_progress = false;
                params.print_realtime = false;
                params.print_timestamps = false;
                params.suppress_blank = true;
                params.suppress_nst = true;
                params.language = c"auto".as_ptr();
                params.detect_language = false;
                // Carry the prompt into every window and size the text
                // context to the prompt alone (see the module docs).
                if let Some((prompt, tokens)) = &self.prompt {
                    params.initial_prompt = prompt.as_ptr();
                    params.carry_initial_prompt = true;
                    // The prompt plus its marker token, and no room for the
                    // previous window's text.
                    params.n_max_text_ctx = (*tokens as i32) + 1;
                }
                if let Some(flag) = &stop {
                    params.abort_callback = Some(should_abort);
                    params.abort_callback_user_data = Arc::as_ptr(flag) as *mut c_void;
                }
                let rc = sys::whisper_full(self.ctx, params, samples.as_ptr(), len);
                if rc != 0 {
                    return Err(format!("whisper.cpp stopped with code {rc}"));
                }
                let n = sys::whisper_full_n_segments(self.ctx);
                let mut raw = Vec::with_capacity(n.max(0) as usize);
                for i in 0..n {
                    let text = sys::whisper_full_get_segment_text(self.ctx, i);
                    if text.is_null() {
                        continue;
                    }
                    raw.push((
                        sys::whisper_full_get_segment_t0(self.ctx, i),
                        sys::whisper_full_get_segment_t1(self.ctx, i),
                        CStr::from_ptr(text).to_string_lossy().into_owned(),
                    ));
                }
                let lang_id = sys::whisper_full_lang_id(self.ctx);
                let lang = if lang_id >= 0 {
                    let s = sys::whisper_lang_str(lang_id);
                    (!s.is_null()).then(|| CStr::from_ptr(s).to_string_lossy().into_owned())
                } else {
                    None
                };
                let segments = tidy_segments(raw, &self.prompt_entries);
                drop(stop);
                Ok(PieceAnswer {
                    text: segments
                        .iter()
                        .map(|s| s.text.as_str())
                        .collect::<Vec<_>>()
                        .join(" "),
                    tokens: Vec::new(),
                    timestamps: Vec::new(),
                    lang: lang.filter(|l| !l.is_empty()),
                    segments,
                })
            }
        }
    }

    impl Drop for WhisperCpp {
        fn drop(&mut self) {
            // SAFETY: created by whisper_init_from_file_with_params, freed once.
            unsafe { sys::whisper_free(self.ctx) }
        }
    }
}

/// Stand-in when the crate is built without the `whisper` feature.
#[cfg(not(feature = "whisper"))]
pub(crate) struct WhisperCpp;

#[cfg(not(feature = "whisper"))]
impl WhisperCpp {
    pub fn new(_dir: &std::path::Path, _words: &[String], _threads: i32) -> Result<Self, String> {
        Err("this build has no Whisper engine".into())
    }
    pub fn set_stop(&mut self, _stop: std::sync::Arc<std::sync::atomic::AtomicBool>) {}
    pub fn decode(&mut self, _samples: &[f32]) -> Result<crate::engine::PieceAnswer, String> {
        Err("this build has no Whisper engine".into())
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn words(list: &[&str]) -> Vec<String> {
        list.iter().map(|s| s.to_string()).collect()
    }

    #[test]
    fn prompt_lists_words_once_in_order() {
        assert_eq!(build_prompt(&[]), None);
        assert_eq!(build_prompt(&words(&["  ", ""])), None);
        assert_eq!(
            build_prompt(&words(&["Clipy", " Acmesera ", "clipy", "Claude Code"])).as_deref(),
            Some("Clipy, Acmesera, Claude Code.")
        );
    }

    #[test]
    fn a_long_list_keeps_its_first_words() {
        let list = words(&["Alpha", "Bravo", "Charlie", "Delta"]);
        // One "token" per character, to keep the arithmetic visible.
        let mut count = |p: &str| Some(p.len());
        let fitted = fit_prompt(&list, 20, &mut count).unwrap();
        assert_eq!(fitted.text, "Alpha, Bravo.");
        assert_eq!(fitted.tokens, fitted.text.len());
        assert_eq!(fitted.entries, words(&["Alpha", "Bravo"]));
        assert!(fit_prompt(&list, 3, &mut count).is_none());
        let all = fit_prompt(&list, 1000, &mut count).unwrap();
        assert_eq!(all.text, "Alpha, Bravo, Charlie, Delta.");
        assert_eq!(all.entries, list);
    }

    #[test]
    fn non_speech_annotations_are_dropped() {
        for junk in [
            "[BLANK_AUDIO]",
            " [ Silence ] ",
            "(upbeat music)",
            "*sighs*",
            "♪ ♪",
            " - ",
            "[Music] [Applause]",
        ] {
            assert_eq!(clean_segment_text(junk), None, "{junk:?}");
        }
        assert_eq!(
            clean_segment_text(" Open Clipy [BLANK_AUDIO] now.").as_deref(),
            Some("Open Clipy now.")
        );
        assert_eq!(
            clean_segment_text("It works (mostly) fine.").as_deref(),
            Some("It works (mostly) fine.")
        );
        assert_eq!(
            clean_segment_text("Two times 3*4*5 is it").as_deref(),
            Some("Two times 3*4*5 is it")
        );
    }

    #[test]
    fn the_prompt_read_back_is_dropped_but_real_speech_is_not() {
        let entries = prompt_entries(&words(&[
            "Clipy",
            "Acmesera",
            "Nemotron",
            "Parakeet",
            "Claude Code",
        ]));
        assert!(echoes_prompt("Clipy, Acmesera, Nemotron.", &entries));
        assert!(echoes_prompt("Nemotron Parakeet Claude Code", &entries));
        assert!(!echoes_prompt(
            "Open Clipy and paste it into Claude Code.",
            &entries
        ));
        assert!(!echoes_prompt("Clipy, Acmesera.", &entries));
        assert!(!echoes_prompt("Acmesera, Clipy, Nemotron.", &entries));
        // Starting or ending inside an entry is not the list.
        assert!(!echoes_prompt(
            "Acmesera Nemotron Parakeet Claude",
            &entries
        ));
        // No prompt, no read-back.
        assert!(!echoes_prompt("Clipy, Acmesera, Nemotron.", &[]));
    }

    #[test]
    fn a_multiword_entry_heard_on_its_own_is_kept() {
        let entries = prompt_entries(&words(&[
            "Clipy",
            "Amazon Web Services",
            "Priyanka Venkataraman",
            "Tauri",
        ]));
        // One entry, however many words: speech, not an echo.
        assert!(!echoes_prompt("Amazon Web Services.", &entries));
        assert!(!echoes_prompt("Priyanka Venkataraman", &entries));
        let kept = tidy_segments(vec![(0, 200, "Amazon Web Services.".to_string())], &entries);
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].text, "Amazon Web Services.");
        // Spoken inside a sentence.
        assert!(!echoes_prompt(
            "We moved the build to Amazon Web Services last week.",
            &entries
        ));
        // The list itself is still a read-back.
        assert!(echoes_prompt(
            "Clipy, Amazon Web Services, Priyanka Venkataraman, Tauri.",
            &entries
        ));
        assert!(echoes_prompt(
            "Amazon Web Services, Priyanka Venkataraman.",
            &entries
        ));
        assert!(tidy_segments(
            vec![(
                0,
                300,
                " Clipy, Amazon Web Services, Priyanka Venkataraman.".to_string()
            )],
            &entries
        )
        .is_empty());
    }

    #[test]
    fn an_entry_with_a_comma_stays_one_entry() {
        let list = words(&["Acme Corporation, Inc.", "Clipy", "Tauri"]);
        let entries = prompt_entries(&list);
        assert_eq!(entries[0], "Acme Corporation, Inc.");
        // The prompt text has the entry's own comma in it, but the detector
        // reads the entries, so the name heard on its own is kept.
        assert_eq!(
            build_prompt(&list).as_deref(),
            Some("Acme Corporation, Inc., Clipy, Tauri.")
        );
        assert!(!echoes_prompt("Acme Corporation, Inc.", &entries));
        let kept = tidy_segments(
            vec![(0, 200, "Acme Corporation, Inc.".to_string())],
            &entries,
        );
        assert_eq!(kept.len(), 1);
        assert_eq!(kept[0].text, "Acme Corporation, Inc.");
        assert!(!echoes_prompt(
            "We signed with Acme Corporation, Inc. yesterday.",
            &entries
        ));
        // Two entries read back, one of them with a comma, are still the list.
        assert!(echoes_prompt("Acme Corporation, Inc., Clipy.", &entries));
        assert!(tidy_segments(
            vec![(0, 300, " Acme Corporation, Inc., Clipy, Tauri.".to_string())],
            &entries
        )
        .is_empty());
        // A fitted prompt carries the same entries.
        let fitted = fit_prompt(&list, 1000, &mut |p| Some(p.len())).unwrap();
        assert_eq!(fitted.entries, entries);
    }

    #[test]
    fn segments_become_seconds_and_junk_goes() {
        let segs = tidy_segments(
            vec![
                (0, 250, " Open Clipy.".to_string()),
                (250, 300, "[BLANK_AUDIO]".to_string()),
                (300, 290, " Clipy, Acmesera, Nemotron.".to_string()),
                (310, 480, " Ship it.".to_string()),
            ],
            &words(&["Clipy", "Acmesera", "Nemotron"]),
        );
        assert_eq!(
            segs,
            vec![
                RelativeSegment {
                    start: 0.0,
                    end: 2.5,
                    text: "Open Clipy.".into()
                },
                RelativeSegment {
                    start: 3.1,
                    end: 4.8,
                    text: "Ship it.".into()
                },
            ]
        );
    }
}
