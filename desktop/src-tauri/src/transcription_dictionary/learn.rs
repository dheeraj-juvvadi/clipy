//! "Learn from my edits": the pure half, with no Tauri, serde or macOS in it
//! so it can be tested anywhere.
//!
//! After a Talk take pastes its words, the watcher (`watch.rs`, macOS only)
//! reads the text field it pasted into once right after the paste and once
//! when the user is done with it. This module turns those two readings into
//! dictionary suggestions:
//!
//! 1. `snapshot` finds the pasted words in the first reading and keeps only
//!    them plus a short anchor on each side; the rest of the field is
//!    dropped right away.
//! 2. `edited_words` finds the same stretch in the second reading by its
//!    anchors.
//! 3. `correction_pairs` aligns the two word by word and keeps only short,
//!    sound-alike replacements ("clippy" → "Clipy", "acme sera" →
//!    "Acmesera") and case fixes inside a sentence ("github" → "GitHub").
//! 4. `suggestion_for` checks a pair against the dictionary.
//! 5. `learn_now` adds the suggestions to the dictionary straight away
//!    (add, then offer Undo, like Wispr Flow), and
//!    `unlearn` takes back exactly what one paste added when the user
//!    presses Undo. The pending-list helpers remain for suggestions saved
//!    before that, which still wait for Add or Dismiss in Settings.

use super::rules::{self, Entry};

/// Longest phrase on either side of a learned pair, in words. Anything
/// longer is a rewrite, not a misheard word.
pub const MAX_PHRASE_WORDS: usize = 3;
/// Suggestions waiting for Add or Dismiss; the oldest drop off.
pub const MAX_PENDING: usize = 20;
/// Dismissed pairs remembered so they are not suggested again.
pub const MAX_DISMISSED: usize = 200;
/// Characters kept on each side of the pasted words to find them again.
pub const ANCHOR_CHARS: usize = 48;
/// Most pairs one take can produce.
pub const MAX_PAIRS_PER_TAKE: usize = 5;
/// Longer pastes or edits are not aligned (the alignment is quadratic).
const MAX_TOKENS: usize = 1500;
/// A pair's spellings must be at least this alike (1 is identical).
const MIN_SIMILARITY: f64 = 0.5;

/// What is kept from the field right after the paste.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PasteSnapshot {
    /// The words as they landed in the field.
    pub words: String,
    /// Up to `ANCHOR_CHARS` characters just before the words.
    pub left: String,
    /// Up to `ANCHOR_CHARS` characters just after the words.
    pub right: String,
    /// Byte offset of the words in the first reading, to pick the right
    /// anchor when it appears more than once.
    pub offset: usize,
}

fn utf16_len(value: &str) -> usize {
    value.encode_utf16().count()
}

fn last_chars(value: &str, n: usize) -> &str {
    match value.char_indices().rev().nth(n.saturating_sub(1)) {
        Some((index, _)) if n > 0 => &value[index..],
        _ if n == 0 => "",
        _ => value,
    }
}

fn first_chars(value: &str, n: usize) -> &str {
    match value.char_indices().nth(n) {
        Some((index, _)) => &value[..index],
        None => value,
    }
}

/// Finds the paste in the field read right after it. `pasted` is the whole
/// pasted text and `words` its leading words (the rest is the AREC path
/// line, which is never learned from). `caret_utf16` is the insertion point
/// the app reported, in UTF-16 units, used to pick between repeats.
pub fn snapshot(
    field: &str,
    pasted: &str,
    words: &str,
    caret_utf16: Option<usize>,
) -> Option<PasteSnapshot> {
    let words = words.trim();
    if words.is_empty() || !pasted.starts_with(words) {
        return None;
    }
    // Some fields reshape what is pasted (a single-line field drops the
    // newlines before the path), so fall back to the words alone.
    let start = find_near_caret(field, pasted, caret_utf16)
        .or_else(|| find_near_caret(field, words, None))?;
    let end = start + words.len();
    Some(PasteSnapshot {
        words: words.to_string(),
        left: last_chars(&field[..start], ANCHOR_CHARS).to_string(),
        right: first_chars(&field[end..], ANCHOR_CHARS).to_string(),
        offset: start,
    })
}

/// Byte offset of the occurrence of `needle` that ends nearest the caret, or
/// the last one when there is no caret.
fn find_near_caret(field: &str, needle: &str, caret_utf16: Option<usize>) -> Option<usize> {
    if needle.is_empty() {
        return None;
    }
    let starts: Vec<usize> = field.match_indices(needle).map(|(i, _)| i).collect();
    match caret_utf16 {
        None => starts.last().copied(),
        Some(caret) => starts.into_iter().min_by_key(|&start| {
            let end = utf16_len(&field[..start + needle.len()]);
            end.abs_diff(caret)
        }),
    }
}

/// The paste's words as they read now, found between the anchors. `None`
/// when the anchors are gone (the field was cleared, submitted or rewritten
/// around the words) or the stretch grew far past the words.
pub fn edited_words(snap: &PasteSnapshot, field_now: &str) -> Option<String> {
    let from = if snap.left.is_empty() {
        0
    } else {
        field_now
            .match_indices(snap.left.as_str())
            .map(|(i, _)| i + snap.left.len())
            .min_by_key(|end| end.abs_diff(snap.offset))?
    };
    let to = if snap.right.is_empty() {
        field_now.len()
    } else {
        from + field_now[from..].find(snap.right.as_str())?
    };
    let edited = field_now[from..to].trim();
    let limit = snap.words.chars().count() * 2 + 200;
    (!edited.is_empty() && edited.chars().count() <= limit).then(|| edited.to_string())
}

/// A word the user changed: `from` is what was pasted, `to` what they wrote.
/// When the two differ only in case, `to` is a word to add with no "sounds
/// like" spelling.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Pair {
    pub from: String,
    pub to: String,
}

impl Pair {
    pub fn is_case_only(&self) -> bool {
        self.from.to_lowercase() == self.to.to_lowercase()
    }
}

#[derive(Debug)]
struct Token<'a> {
    raw: &'a str,
    core: &'a str,
    norm: String,
}

fn token(raw: &str) -> Token<'_> {
    let start = raw.find(|c: char| c.is_alphanumeric()).unwrap_or(raw.len());
    let end = raw
        .rfind(|c: char| c.is_alphanumeric())
        .map(|i| i + raw[i..].chars().next().map_or(1, char::len_utf8))
        .unwrap_or(start)
        .max(start);
    let core = &raw[start..end];
    Token {
        raw,
        core,
        norm: core.to_lowercase(),
    }
}

fn tokens(text: &str) -> Vec<Token<'_>> {
    text.split_whitespace().map(token).collect()
}

/// Words so common that learning them would rewrite ordinary speech.
const COMMON: &[&str] = &[
    "a", "about", "after", "again", "all", "also", "am", "an", "and", "any", "are", "as", "at",
    "back", "be", "because", "been", "before", "being", "but", "by", "can", "could", "did", "do",
    "does", "doing", "done", "down", "each", "even", "every", "few", "first", "for", "from", "get",
    "go", "going", "good", "got", "had", "has", "have", "he", "her", "here", "him", "his", "how",
    "i", "if", "in", "into", "is", "it", "its", "just", "know", "last", "let", "like", "look",
    "make", "me", "more", "most", "much", "my", "need", "new", "no", "not", "now", "of", "off",
    "ok", "okay", "on", "one", "only", "or", "other", "our", "out", "over", "please", "put",
    "really", "right", "said", "same", "say", "see", "she", "should", "so", "some", "still",
    "such", "take", "than", "that", "the", "their", "them", "then", "there", "these", "they",
    "thing", "think", "this", "those", "through", "to", "too", "two", "up", "us", "use", "very",
    "want", "was", "way", "we", "well", "were", "what", "when", "where", "which", "while", "who",
    "why", "will", "with", "would", "yeah", "yes", "you", "your",
];

fn is_common(norm: &str) -> bool {
    COMMON.contains(&norm)
}

/// One side of a pair is too common when it is a single common word, or a
/// phrase made only of them.
fn side_is_common(side: &[Token]) -> bool {
    side.iter().all(|t| is_common(&t.norm))
}

fn levenshtein(a: &[char], b: &[char]) -> usize {
    let mut row: Vec<usize> = (0..=b.len()).collect();
    for (i, ca) in a.iter().enumerate() {
        let mut previous = row[0];
        row[0] = i + 1;
        for (j, cb) in b.iter().enumerate() {
            let substitution = previous + usize::from(ca != cb);
            previous = row[j + 1];
            row[j + 1] = substitution.min(row[j] + 1).min(row[j + 1] + 1);
        }
    }
    row[b.len()]
}

/// How alike two spellings are, letters and digits only, ignoring case and
/// spaces: "acme sera" and "Acmesera" are close, "fix" and "repair" are not.
fn similarity(a: &str, b: &str) -> f64 {
    let squash = |s: &str| -> Vec<char> {
        s.chars()
            .filter(|c| c.is_alphanumeric())
            .flat_map(char::to_lowercase)
            .collect()
    };
    let (a, b) = (squash(a), squash(b));
    let longest = a.len().max(b.len());
    if longest == 0 {
        return 0.0;
    }
    1.0 - levenshtein(&a, &b) as f64 / longest as f64
}

fn joined(side: &[Token]) -> String {
    side.iter().map(|t| t.core).collect::<Vec<_>>().join(" ")
}

/// A side whose inner words end a clause ("fix. Then") spans two thoughts.
fn crosses_a_clause(side: &[Token]) -> bool {
    side[..side.len() - 1]
        .iter()
        .any(|t| t.raw.ends_with(|c: char| ".,;:!?".contains(c)))
}

/// Whether a word as typed, punctuation and all, is a path, link or
/// address: `/logs`, `~/notes`, `./src`, `.env`, `C:\temp`, `https://…`,
/// `www.…`, `name@host`. Checked on the raw word, because the core has
/// already lost a leading `/`, `~` or `.`.
fn is_path_like(raw: &str) -> bool {
    let s = raw.trim_start_matches(['"', '\'', '(', '[', '{', '<', '`', '“', '‘']);
    let mut chars = s.chars();
    let drive = matches!(
        (chars.next(), chars.next(), chars.next()),
        (Some(letter), Some(':'), Some('\\' | '/')) if letter.is_ascii_alphabetic()
    );
    let dot_segment = s.strip_prefix('.').is_some_and(|rest| {
        rest.starts_with(|c: char| c.is_alphanumeric() || c == '.' || c == '/')
    });
    s.contains(['/', '\\', '@'])
        || s.contains("://")
        || s.starts_with('~')
        || dot_segment
        || drive
        || s.to_lowercase().starts_with("www.")
}

/// Paths, links and addresses are not words to learn.
fn looks_like_a_path(side: &[Token]) -> bool {
    side.iter().any(|t| is_path_like(t.raw))
}

/// Drops a possessive ("'s" or "’s", any case) from the end of a learned
/// spelling. The spelling pass matches "clippy's" through "clippy" and keeps
/// the "'s", but never matches a pattern that itself ends in one, so
/// "Clipy's" ← "clippy's" would be a dictionary entry that never fires.
fn without_possessive(value: &str) -> &str {
    for suffix in ["'s", "’s", "'S", "’S"] {
        if let Some(stem) = value.strip_suffix(suffix) {
            if stem.chars().any(char::is_alphanumeric) {
                return stem;
            }
        }
    }
    value
}

fn usable_side(side: &[Token]) -> bool {
    !side.is_empty()
        && side.len() <= MAX_PHRASE_WORDS
        && side.iter().all(|t| !t.core.is_empty())
        && !crosses_a_clause(side)
        && !looks_like_a_path(side)
        && joined(side).chars().count() <= rules::MAX_CHARS
}

fn ends_sentence(raw: &str) -> bool {
    raw.trim_end_matches(['"', '\'', ')', '”', '’'])
        .ends_with(['.', '!', '?'])
}

/// One step of the word alignment.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Step {
    /// The same word on both sides (`case` when only its case changed).
    Same { old: usize, new: usize, case: bool },
    /// A pasted word that is gone.
    Gone(usize),
    /// A word the user wrote that was not pasted.
    Added(usize),
}

/// A case change nobody needs to learn: a common word, a word lowered, or
/// only the first letter of a sentence.
fn trivial_case_change(old: &Token, new: &Token, sentence_start: bool) -> bool {
    if is_common(&new.norm) || !new.core.chars().any(char::is_uppercase) {
        return true;
    }
    let tail = |s: &str| s.chars().skip(1).collect::<String>();
    sentence_start && tail(old.core) == tail(new.core)
}

/// A run of words changed only in case ("github actions" → "GitHub
/// Actions"), as one word or phrase to add with no "sounds like" spelling.
fn case_pair(old: &[Token], new: &[Token]) -> Option<Pair> {
    if !usable_side(new) || side_is_common(new) || looks_like_a_path(old) {
        return None;
    }
    let from = without_possessive(&joined(old)).to_string();
    let to = without_possessive(&joined(new)).to_string();
    if to.chars().count() < 2 || !to.chars().any(char::is_alphabetic) || from == to {
        return None;
    }
    Some(Pair { from, to })
}

fn replacement_pair(old: &[Token], new: &[Token]) -> Option<Pair> {
    if !usable_side(old) || !usable_side(new) {
        return None;
    }
    if side_is_common(old) || side_is_common(new) {
        return None;
    }
    let from = without_possessive(&joined(old)).to_string();
    let to = without_possessive(&joined(new)).to_string();
    if from.is_empty() || from.to_lowercase() == to.to_lowercase() {
        return None;
    }
    if to.chars().count() < 2 || !to.chars().any(char::is_alphabetic) {
        return None;
    }
    if similarity(&from, &to) < MIN_SIMILARITY {
        return None;
    }
    Some(Pair { from, to })
}

/// Aligns what was pasted with what the user left in the field and returns
/// the corrections worth suggesting, in the order they appear. An edit that
/// changed most of the words is a rewrite and yields nothing.
pub fn correction_pairs(pasted: &str, edited: &str) -> Vec<Pair> {
    let old = tokens(pasted);
    let new = tokens(edited);
    let (n, m) = (old.len(), new.len());
    if n == 0 || m == 0 || n > MAX_TOKENS || m > MAX_TOKENS {
        return Vec::new();
    }
    // Longest common subsequence over the lowercased words.
    let width = m + 1;
    let mut lcs = vec![0u16; (n + 1) * width];
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            lcs[i * width + j] = if old[i].norm == new[j].norm {
                lcs[(i + 1) * width + j + 1] + 1
            } else {
                lcs[(i + 1) * width + j].max(lcs[i * width + j + 1])
            };
        }
    }
    let kept = lcs[0] as usize;
    if n >= 4 && kept * 2 < n {
        return Vec::new();
    }

    let mut steps = Vec::with_capacity(n.max(m));
    let (mut i, mut j) = (0, 0);
    while i < n || j < m {
        if i < n && j < m && old[i].norm == new[j].norm {
            steps.push(Step::Same {
                old: i,
                new: j,
                case: old[i].core != new[j].core,
            });
            i += 1;
            j += 1;
        } else if j >= m || (i < n && lcs[(i + 1) * width + j] >= lcs[i * width + j + 1]) {
            steps.push(Step::Gone(i));
            i += 1;
        } else {
            steps.push(Step::Added(j));
            j += 1;
        }
    }

    let sentence_start = |j: usize| j == 0 || ends_sentence(new[j - 1].raw);
    let trivial = |step: &Step| match *step {
        Step::Same {
            old: o,
            new: w,
            case,
        } => !case || trivial_case_change(&old[o], &new[w], sentence_start(w)),
        _ => false,
    };
    let unchanged = |step: &Step| matches!(step, Step::Same { case: false, .. });

    // Runs of steps that are not unchanged words. A run is a replacement
    // ("cloud code" → "Claude Code") when a word is gone or added in it, and
    // a case fix when every word in it kept its letters.
    let mut pairs = Vec::new();
    let mut k = 0;
    while k < steps.len() {
        if unchanged(&steps[k]) {
            k += 1;
            continue;
        }
        let start = k;
        while k < steps.len() && !unchanged(&steps[k]) {
            k += 1;
        }
        let mut run = &steps[start..k];
        // A capitalised sentence start or a common word at either end is
        // not part of the correction.
        while run.first().is_some_and(trivial) {
            run = &run[1..];
        }
        while run.last().is_some_and(trivial) {
            run = &run[..run.len() - 1];
        }
        let olds: Vec<usize> = run
            .iter()
            .filter_map(|s| match *s {
                Step::Same { old, .. } | Step::Gone(old) => Some(old),
                Step::Added(_) => None,
            })
            .collect();
        let news: Vec<usize> = run
            .iter()
            .filter_map(|s| match *s {
                Step::Same { new, .. } | Step::Added(new) => Some(new),
                Step::Gone(_) => None,
            })
            .collect();
        let (Some(&o0), Some(&o1), Some(&n0), Some(&n1)) =
            (olds.first(), olds.last(), news.first(), news.last())
        else {
            // Only additions or only deletions: nothing to learn.
            continue;
        };
        let (old_side, new_side) = (&old[o0..=o1], &new[n0..=n1]);
        let pair = if run.iter().all(|s| matches!(s, Step::Same { .. })) {
            case_pair(old_side, new_side)
        } else {
            replacement_pair(old_side, new_side)
        };
        pairs.extend(pair);
    }

    let mut unique: Vec<Pair> = Vec::new();
    for pair in pairs {
        let same = |p: &Pair| p.from.to_lowercase() == pair.from.to_lowercase() && p.to == pair.to;
        if !unique.iter().any(same) {
            unique.push(pair);
        }
    }
    unique.truncate(MAX_PAIRS_PER_TAKE);
    unique
}

/// A dictionary change waiting for the user: add `word`, with
/// `sounds_like` as a spelling to replace when there is one.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Suggestion {
    pub word: String,
    pub sounds_like: Option<String>,
    /// How many takes produced it.
    pub seen: u32,
}

impl Suggestion {
    /// Identity for dedupe and the dismissed list.
    pub fn key(&self) -> String {
        key(&self.word, self.sounds_like.as_deref())
    }
}

pub fn key(word: &str, sounds_like: Option<&str>) -> String {
    format!(
        "{}\u{1f}{}",
        word.to_lowercase(),
        sounds_like.unwrap_or("").to_lowercase()
    )
}

/// The dictionary with `suggestion` applied, as the user would get it by
/// clicking Add: a new word, or a spelling added to the word already listed.
/// Not yet validated; the save path runs `rules::clean` on it.
pub fn apply(entries: &[Entry], suggestion: &Suggestion) -> Vec<Entry> {
    let mut out = entries.to_vec();
    out.push(Entry {
        word: suggestion.word.clone(),
        sounds_like: suggestion.sounds_like.iter().cloned().collect(),
    });
    out
}

/// What to suggest for a pair, or `None` when the dictionary already does
/// it, it would fight a listed word, or the result would not validate.
pub fn suggestion_for(pair: &Pair, entries: &[Entry]) -> Option<Suggestion> {
    let from = pair.from.to_lowercase();
    let to = pair.to.to_lowercase();
    let listed = |w: &str| entries.iter().find(|e| e.word.to_lowercase() == w);
    let alias_of = |w: &str| {
        entries
            .iter()
            .find(|e| e.sounds_like.iter().any(|a| a.to_lowercase() == w))
    };
    let suggestion = if pair.is_case_only() {
        if listed(&to).is_some() || alias_of(&to).is_some() {
            return None;
        }
        Suggestion {
            word: pair.to.clone(),
            sounds_like: None,
            seen: 1,
        }
    } else {
        // The user changed a word they listed, or a spelling already
        // handled: leave both alone.
        if listed(&from).is_some() || alias_of(&from).is_some() || alias_of(&to).is_some() {
            return None;
        }
        Suggestion {
            word: listed(&to).map_or_else(|| pair.to.clone(), |e| e.word.clone()),
            sounds_like: Some(pair.from.clone()),
            seen: 1,
        }
    };
    // The sound-alike pass may turn `pair.from` into the word on its own when
    // the spelling stands alone, and still be offered here: the pasted words
    // had already been through the pass, so the user corrected a spot where
    // it did not fire (a near tie, a run, a list edited since). An exact
    // spelling always wins over the sound-alike pass, so adding it makes the
    // fix certain.
    // Only offer an entry the exact pass will use. Its own spelling (the
    // alias, or for a case fix the word) must be one the exact pass can
    // match: otherwise the check below could pass through the sound-alike
    // pass and another listed word ("Nemedron's" reaching "Nemotron's" via
    // "Nemotron"), and the new entry itself would never fire.
    let spelling = suggestion
        .sounds_like
        .as_deref()
        .unwrap_or(&suggestion.word);
    if !rules::is_exact_spelling(spelling) {
        return None;
    }
    // Then run what the user corrected through the dictionary with the
    // entry added and expect what they wrote. The exact pass runs first and
    // its matches are final, and the sound-alike pass never rewrites a word
    // of an entry or alias, which every word of `pair.from` now is.
    let cleaned = rules::clean(apply(entries, &suggestion)).ok()?;
    (fixes(&cleaned, &pair.from)?.to_lowercase() == to).then_some(suggestion)
}

/// What the spelling pass makes of `text` with `entries`, or `None` when it
/// leaves it alone.
fn fixes(entries: &[Entry], text: &str) -> Option<String> {
    let groups = rules::correct(&[text], entries)?;
    Some(
        groups
            .into_iter()
            .map(|group| group.text)
            .collect::<Vec<_>>()
            .join(" "),
    )
}

/// One word a paste added to the dictionary, with what Undo needs.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Learned {
    pub word: String,
    pub sounds_like: Option<String>,
    /// The word was not listed before, so Undo removes the whole entry
    /// (unless the user has since given it other spellings).
    pub new_entry: bool,
}

impl Learned {
    pub fn key(&self) -> String {
        key(&self.word, self.sounds_like.as_deref())
    }
}

/// Adds the corrections from one paste to the dictionary. Returns the new
/// list (already through `rules::clean`) and what was added, in order. A
/// pair the dictionary already handles, a dismissed or undone pair, and
/// anything the cleaned list would refuse (a full dictionary) are skipped.
pub fn learn_now(entries: &[Entry], dismissed: &[String], pairs: &[Pair]) -> (Vec<Entry>, Vec<Learned>) {
    let mut current = entries.to_vec();
    let mut learned = Vec::new();
    for pair in pairs.iter().take(MAX_PAIRS_PER_TAKE) {
        let Some(suggestion) = suggestion_for(pair, &current) else {
            continue;
        };
        if dismissed.contains(&suggestion.key()) {
            continue;
        }
        let new_entry = !current
            .iter()
            .any(|e| e.word.to_lowercase() == suggestion.word.to_lowercase());
        if let Ok(cleaned) = rules::clean(apply(&current, &suggestion)) {
            current = cleaned;
            learned.push(Learned {
                word: suggestion.word,
                sounds_like: suggestion.sounds_like,
                new_entry,
            });
        }
    }
    (current, learned)
}

/// Undo: the dictionary without what `learned` added. A spelling is taken
/// off its word; a word that was new is removed once it has no spellings
/// left. Anything else the user changed since is kept.
pub fn unlearn(entries: &[Entry], learned: &[Learned]) -> Vec<Entry> {
    let mut out = entries.to_vec();
    // Every spelling first, then the new words: one paste can add two
    // spellings to the same new word, and only the first of them is marked
    // new, so deciding per item would keep the word after its last spelling
    // went.
    for item in learned {
        let Some(spelling) = &item.sounds_like else {
            continue;
        };
        let word = item.word.to_lowercase();
        let spelling = spelling.to_lowercase();
        if let Some(entry) = out.iter_mut().find(|e| e.word.to_lowercase() == word) {
            entry.sounds_like.retain(|a| a.to_lowercase() != spelling);
        }
    }
    for item in learned.iter().filter(|item| item.new_entry) {
        let word = item.word.to_lowercase();
        out.retain(|e| e.word.to_lowercase() != word || !e.sounds_like.is_empty());
    }
    out
}

/// Whether a waiting suggestion still makes sense against the dictionary as
/// it is now (the user may have added the word by hand since).
pub fn still_useful(suggestion: &Suggestion, entries: &[Entry]) -> bool {
    let pair = Pair {
        from: suggestion
            .sounds_like
            .clone()
            .unwrap_or_else(|| suggestion.word.to_lowercase()),
        to: suggestion.word.clone(),
    };
    suggestion_for(&pair, entries).is_some_and(|s| s.key() == suggestion.key())
}

/// Puts a suggestion at the top of the pending list. A repeat moves up and
/// counts once more; a dismissed one is ignored. Returns whether the list
/// changed.
pub fn add_pending(
    pending: &mut Vec<Suggestion>,
    dismissed: &[String],
    suggestion: Suggestion,
) -> bool {
    let key = suggestion.key();
    if dismissed.contains(&key) {
        return false;
    }
    let mut suggestion = suggestion;
    if let Some(index) = pending.iter().position(|s| s.key() == key) {
        let previous = pending.remove(index);
        suggestion.seen = previous.seen.saturating_add(1);
    }
    pending.insert(0, suggestion);
    pending.truncate(MAX_PENDING);
    true
}

/// Removes a suggestion and, when `dismiss` is set, remembers it so the same
/// pair is never suggested again.
pub fn resolve(
    pending: &mut Vec<Suggestion>,
    dismissed: &mut Vec<String>,
    key: &str,
    dismiss: bool,
) {
    pending.retain(|s| s.key() != key);
    if dismiss && !dismissed.iter().any(|k| k == key) {
        dismissed.insert(0, key.to_string());
        dismissed.truncate(MAX_DISMISSED);
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn pair(from: &str, to: &str) -> Pair {
        Pair {
            from: from.into(),
            to: to.into(),
        }
    }

    fn entry(word: &str, aliases: &[&str]) -> Entry {
        Entry {
            word: word.into(),
            sounds_like: aliases.iter().map(|a| a.to_string()).collect(),
        }
    }

    #[test]
    fn a_misheard_word_and_a_split_name_become_pairs() {
        assert_eq!(
            correction_pairs(
                "open clippy and ask acme sera about the invoice",
                "open Clipy and ask Acmesera about the invoice"
            ),
            vec![pair("clippy", "Clipy"), pair("acme sera", "Acmesera")]
        );
    }

    #[test]
    fn a_split_word_on_the_other_side_is_kept() {
        assert_eq!(
            correction_pairs("ask cloud code to fix it", "ask Claude Code to fix it"),
            vec![pair("cloud code", "Claude Code")]
        );
    }

    #[test]
    fn punctuation_only_and_sentence_case_are_ignored() {
        assert!(
            correction_pairs("hello there how are you", "Hello there, how are you?").is_empty()
        );
        assert!(correction_pairs("done. next we ship", "Done. Next we ship").is_empty());
    }

    #[test]
    fn a_case_fix_inside_a_sentence_is_learned() {
        assert_eq!(
            correction_pairs("push it to github today", "push it to GitHub today"),
            vec![pair("github", "GitHub")]
        );
        // Lowering a word teaches nothing.
        assert!(correction_pairs("push it to GitHub today", "push it to github today").is_empty());
    }

    #[test]
    fn rewrites_additions_and_deletions_are_ignored() {
        // Four words replaced by three different ones.
        assert!(correction_pairs(
            "make the header blue please",
            "change the top bar colour to navy"
        )
        .is_empty());
        // A word added with no counterpart.
        assert!(correction_pairs("fix the login page", "fix the broken login page").is_empty());
        // A word removed.
        assert!(correction_pairs("fix the broken login page", "fix the login page").is_empty());
        // A long replacement in the middle.
        assert!(correction_pairs(
            "one two three four five six seven eight nine ten",
            "one two alpha beta gamma delta seven eight nine ten"
        )
        .is_empty());
    }

    #[test]
    fn common_words_and_unlike_words_are_ignored() {
        // "the" → "a": common words.
        assert!(correction_pairs("fix the login page now", "fix a login page now").is_empty());
        // A synonym is not a misheard word.
        assert!(correction_pairs("please fix the login", "please repair the login").is_empty());
    }

    #[test]
    fn paths_and_numbers_are_ignored() {
        assert!(correction_pairs("open the docs folder", "open the ~/docs folder").is_empty());
        assert!(correction_pairs("wait for seventy seconds", "wait for 70 seconds").is_empty());
    }

    #[test]
    fn paths_on_either_side_are_ignored_even_after_trimming() {
        for path in [
            "/logs",
            "~/notes",
            "./src",
            "C:\\temp",
            "https://clipy.online/docs",
            "www.clipy.online",
            ".env",
        ] {
            let pasted = "use the docs folder";
            let edited = format!("use the {path} folder");
            assert!(
                correction_pairs(pasted, &edited).is_empty(),
                "{path} was learned"
            );
            // A path in what was pasted is not learned from either.
            assert!(
                correction_pairs(&edited, pasted).is_empty(),
                "{path} was learned as the pasted side"
            );
        }
        // Quotes around a path do not hide it.
        assert!(correction_pairs("open the nodes file", "open the \"~/notes\" file").is_empty());
        // An ordinary fix next to punctuation still counts.
        assert_eq!(
            correction_pairs("open clippy.", "open Clipy."),
            vec![pair("clippy", "Clipy")]
        );
    }

    #[test]
    fn possessives_are_learned_as_the_bare_word() {
        assert_eq!(
            correction_pairs("check clippy's output", "check Clipy's output"),
            vec![pair("clippy", "Clipy")]
        );
        assert_eq!(
            correction_pairs("ask acme sera’s team", "ask Acmesera’s team"),
            vec![pair("acme sera", "Acmesera")]
        );
        assert_eq!(
            correction_pairs("push to github's api", "push to GitHub's api"),
            vec![pair("github", "GitHub")]
        );
        // Accepted, the entry fixes the possessive form in a transcript.
        let pairs = correction_pairs("check clippy's output", "check Clipy's output");
        let suggestion = suggestion_for(&pairs[0], &[]).unwrap();
        assert_eq!(suggestion.word, "Clipy");
        assert_eq!(suggestion.sounds_like.as_deref(), Some("clippy"));
        let entries = rules::clean(apply(&[], &suggestion)).unwrap();
        let groups = rules::correct(&["check clippy's output"], &entries).unwrap();
        assert_eq!(groups[0].text, "check Clipy's output");
    }

    #[test]
    fn a_suggestion_the_spelling_pass_would_never_use_is_not_offered() {
        // A possessive pattern built by hand is skipped by the pass.
        assert_eq!(suggestion_for(&pair("clippy's", "Clipy's"), &[]), None);
        // So is a spelling with punctuation at its edges.
        assert_eq!(suggestion_for(&pair("#clippy", "Clipy"), &[]), None);
        // A word with edge punctuation is fine as the result.
        assert!(suggestion_for(&pair("c plus plus", "C++"), &[]).is_some());
    }

    #[test]
    fn a_fix_the_sound_alike_pass_makes_alone_is_still_offered_as_exact() {
        let entries = vec![entry("Nemotron", &[])];
        // Alone, the sound-alike pass already turns this spelling into the
        // word; the user still corrected it in context, so it is offered.
        assert_eq!(fixes(&entries, "Nemedron").as_deref(), Some("Nemotron"));
        let s = suggestion_for(&pair("Nemedron", "Nemotron"), &entries).unwrap();
        assert_eq!(s.sounds_like.as_deref(), Some("Nemedron"));
        // Once added it is an exact spelling, which the sound-alike pass
        // can no longer touch or redirect.
        let applied = rules::clean(apply(&entries, &s)).unwrap();
        assert_eq!(applied[0].sounds_like, vec!["Nemedron".to_string()]);
        assert_eq!(fixes(&applied, "Nemedron").as_deref(), Some("Nemotron"));
        // A spelling the sound-alike pass would not reach is offered too.
        assert_eq!(fixes(&entries, "Nomatrone"), None);
        assert_eq!(
            suggestion_for(&pair("Nomatrone", "Nemotron"), &entries).map(|s| s.sounds_like),
            Some(Some("Nomatrone".into()))
        );
    }

    #[test]
    fn the_sound_alike_pass_never_vouches_for_an_unusable_spelling() {
        // A possessive pattern is skipped by the exact pass; the check must
        // not pass through a near-match either.
        assert_eq!(suggestion_for(&pair("Nemedron's", "Nemotron's"), &[]), None);
        // With "Nemotron" listed, the sound-alike pass alone turns
        // "Nemedron's" into "Nemotron's", which would make a useless entry
        // look like it works. It is still refused.
        let listed = vec![entry("Nemotron", &[])];
        assert_eq!(fixes(&listed, "Nemedron's").as_deref(), Some("Nemotron's"));
        assert_eq!(
            suggestion_for(&pair("Nemedron's", "Nemotron's"), &listed),
            None
        );
        // An accepted alias is a known word, so the sound-alike pass leaves
        // it to the exact pass: the alias wins even next to a closer word.
        let entries = vec![entry("Nemotron", &[]), entry("Nemetron", &[])];
        let s = suggestion_for(&pair("Nemedron", "Nemotron"), &entries).unwrap();
        let applied = rules::clean(apply(&entries, &s)).unwrap();
        assert_eq!(fixes(&applied, "Nemedron").as_deref(), Some("Nemotron"));
    }

    #[test]
    fn a_pair_never_spans_a_clause() {
        assert!(correction_pairs("ship it. clippy rocks", "ship Clipy rocks").is_empty());
    }

    #[test]
    fn a_repeated_fix_is_one_pair() {
        assert_eq!(
            correction_pairs("clippy is clippy", "Clipy is Clipy"),
            vec![pair("clippy", "Clipy")]
        );
    }

    #[test]
    fn snapshot_keeps_the_words_and_short_anchors_only() {
        let before = "x".repeat(500);
        let field = format!("{before} open clippy now\n\nClipy recording: /tmp/a.arec and then some more text trailing");
        let pasted = "open clippy now\n\nClipy recording: /tmp/a.arec";
        let snap = snapshot(&field, pasted, "open clippy now", None).unwrap();
        assert_eq!(snap.words, "open clippy now");
        assert_eq!(snap.left.chars().count(), ANCHOR_CHARS);
        assert!(snap.right.starts_with("\n\nClipy recording"));
        assert_eq!(snap.right.chars().count(), ANCHOR_CHARS);
    }

    #[test]
    fn snapshot_picks_the_occurrence_at_the_caret() {
        let field = "say hello. say hello. done";
        let first = snapshot(field, "say hello", "say hello", Some(9)).unwrap();
        assert_eq!(first.offset, 0);
        let second = snapshot(field, "say hello", "say hello", Some(20)).unwrap();
        assert_eq!(second.offset, 11);
        // No caret: the last one.
        assert_eq!(
            snapshot(field, "say hello", "say hello", None)
                .unwrap()
                .offset,
            11
        );
    }

    #[test]
    fn snapshot_falls_back_to_the_words_when_the_field_reshaped_the_paste() {
        // A single-line field dropped the blank line before the path.
        let field = "open clippy nowClipy recording: /tmp/a.arec";
        let pasted = "open clippy now\n\nClipy recording: /tmp/a.arec";
        let snap = snapshot(field, pasted, "open clippy now", None).unwrap();
        assert_eq!(snap.right, "Clipy recording: /tmp/a.arec");
        assert!(snapshot("nothing here", pasted, "open clippy now", None).is_none());
    }

    #[test]
    fn edited_words_come_back_from_between_the_anchors() {
        let pasted = "open clippy now\n\nClipy recording: /tmp/a.arec";
        let before = format!("Prompt: {pasted}");
        let snap = snapshot(&before, pasted, "open clippy now", None).unwrap();
        let after = "Prompt: open Clipy right now\n\nClipy recording: /tmp/a.arec";
        assert_eq!(
            edited_words(&snap, after).as_deref(),
            Some("open Clipy right now")
        );
        // Cleared or submitted: nothing.
        assert_eq!(edited_words(&snap, ""), None);
        assert_eq!(edited_words(&snap, "Prompt: "), None);
    }

    #[test]
    fn edited_words_at_the_ends_of_the_field() {
        let snap = snapshot("open clippy", "open clippy", "open clippy", None).unwrap();
        assert!(snap.left.is_empty() && snap.right.is_empty());
        assert_eq!(
            edited_words(&snap, "open Clipy").as_deref(),
            Some("open Clipy")
        );
    }

    #[test]
    fn edited_words_refuse_a_stretch_that_grew_far_past_the_paste() {
        let snap = snapshot("A: hi B", "hi", "hi", None).unwrap();
        let grown = format!("A: {} B", "word ".repeat(100));
        assert_eq!(edited_words(&snap, &grown), None);
    }

    #[test]
    fn anchors_count_characters_not_bytes() {
        let field = format!("{} open clippy", "é".repeat(60));
        let snap = snapshot(&field, "open clippy", "open clippy", None).unwrap();
        assert_eq!(snap.left.chars().count(), ANCHOR_CHARS);
        let after = format!("{} open Clipy", "é".repeat(60));
        assert_eq!(edited_words(&snap, &after).as_deref(), Some("open Clipy"));
    }

    #[test]
    fn suggestions_respect_the_dictionary() {
        let entries = vec![entry("Clipy", &["klippy"]), entry("Acmesera", &[])];
        // New word with a spelling.
        assert_eq!(
            suggestion_for(&pair("cloud code", "Claude Code"), &entries),
            Some(Suggestion {
                word: "Claude Code".into(),
                sounds_like: Some("cloud code".into()),
                seen: 1
            })
        );
        // A listed word gets the spelling added, in its listed casing.
        assert_eq!(
            suggestion_for(&pair("clippy", "clipy"), &entries).map(|s| (s.word, s.sounds_like)),
            Some(("Clipy".into(), Some("clippy".into())))
        );
        // Already handled, or would fight the list.
        assert_eq!(suggestion_for(&pair("klippy", "Clipy"), &entries), None);
        assert_eq!(suggestion_for(&pair("Acmesera", "Acme"), &entries), None);
        assert_eq!(suggestion_for(&pair("clipper", "klippy"), &entries), None);
        // Case only: a new word with no spelling, unless listed.
        assert_eq!(
            suggestion_for(&pair("github", "GitHub"), &entries).map(|s| s.sounds_like),
            Some(None)
        );
        assert_eq!(
            suggestion_for(&pair("acmesera", "AcmeSera"), &entries),
            None
        );
    }

    #[test]
    fn a_full_dictionary_gets_no_new_words() {
        let entries: Vec<Entry> = (0..rules::MAX_ENTRIES)
            .map(|i| entry(&format!("Word{i}"), &[]))
            .collect();
        assert_eq!(suggestion_for(&pair("clippy", "Clipy"), &entries), None);
        // A spelling on a listed word still fits.
        assert!(suggestion_for(&pair("werd7", "Word7"), &entries).is_some());
    }

    #[test]
    fn accepting_merges_into_the_listed_word() {
        let entries = vec![entry("Clipy", &["klippy"])];
        let s = suggestion_for(&pair("clippy", "Clipy"), &entries).unwrap();
        assert_eq!(
            rules::clean(apply(&entries, &s)).unwrap(),
            vec![entry("Clipy", &["klippy", "clippy"])]
        );
        assert!(!still_useful(
            &s,
            &rules::clean(apply(&entries, &s)).unwrap()
        ));
        assert!(still_useful(&s, &entries));
    }

    #[test]
    fn learn_now_adds_and_unlearn_takes_back_exactly_that() {
        let start = vec![entry("Jira", &["jera"])];
        let pairs = [
            pair("clippy", "Clipy"),
            pair("acme sera", "Acmesera"),
            pair("github", "GitHub"),
            pair("jyra", "Jira"),
        ];
        let (after, learned) = learn_now(&start, &[], &pairs);
        let words: Vec<_> = learned.iter().map(|l| (l.word.as_str(), l.sounds_like.as_deref(), l.new_entry)).collect();
        assert_eq!(
            words,
            vec![
                ("Clipy", Some("clippy"), true),
                ("Acmesera", Some("acme sera"), true),
                ("GitHub", None, true),
                ("Jira", Some("jyra"), false),
            ]
        );
        assert!(rules::correct(&["ask clippy"], &after).is_some());
        // Undo puts the list back as it was, including the spelling added to
        // an existing word.
        let undone = unlearn(&after, &learned);
        assert_eq!(undone, rules::clean(start.clone()).unwrap());
        // Undoing one item leaves the others.
        let partly = unlearn(&after, &learned[..1]);
        assert!(!partly.iter().any(|e| e.word == "Clipy"));
        assert!(partly.iter().any(|e| e.word == "Acmesera"));
    }

    #[test]
    fn learn_now_skips_dismissed_handled_and_full() {
        let pairs = [pair("clippy", "Clipy")];
        let dismissed = vec![key("Clipy", Some("clippy"))];
        assert!(learn_now(&[], &dismissed, &pairs).1.is_empty());
        let (after, _) = learn_now(&[], &[], &pairs);
        assert!(learn_now(&after, &[], &pairs).1.is_empty());
        let full: Vec<Entry> = (0..rules::MAX_ENTRIES).map(|i| entry(&format!("Word{i}"), &[])).collect();
        let (same, learned) = learn_now(&full, &[], &pairs);
        assert!(learned.is_empty());
        assert_eq!(same.len(), rules::MAX_ENTRIES);
    }

    #[test]
    fn unlearn_removes_a_new_word_given_two_spellings_in_one_paste() {
        let pairs = correction_pairs("ask clippy then ask klippy", "ask Clipy then ask Clipy");
        let (after, learned) = learn_now(&[], &[], &pairs);
        assert_eq!(learned.len(), 2, "{learned:?}");
        assert_eq!(after.len(), 1);
        assert!(unlearn(&after, &learned).is_empty());
        // Any order gives the same result.
        let reversed: Vec<_> = learned.iter().rev().cloned().collect();
        assert!(unlearn(&after, &reversed).is_empty());
    }

    #[test]
    fn unlearn_keeps_spellings_the_user_added_since() {
        let (after, learned) = learn_now(&[], &[], &[pair("clippy", "Clipy")]);
        let mut edited = after.clone();
        edited[0].sounds_like.push("klippy".into());
        let undone = unlearn(&edited, &learned);
        assert_eq!(undone, vec![entry("Clipy", &["klippy"])]);
    }

    #[test]
    fn pending_is_deduped_capped_and_honours_dismissals() {
        let s = |word: &str, from: &str| Suggestion {
            word: word.into(),
            sounds_like: Some(from.into()),
            seen: 1,
        };
        let mut pending = Vec::new();
        let mut dismissed = Vec::new();
        assert!(add_pending(&mut pending, &dismissed, s("Clipy", "clippy")));
        assert!(add_pending(
            &mut pending,
            &dismissed,
            s("Acmesera", "acme sera")
        ));
        assert!(add_pending(&mut pending, &dismissed, s("clipy", "Clippy")));
        assert_eq!(pending.len(), 2);
        assert_eq!(pending[0].word, "clipy");
        assert_eq!(pending[0].seen, 2);
        for i in 0..30 {
            add_pending(
                &mut pending,
                &dismissed,
                s(&format!("W{i}"), &format!("w{i}x")),
            );
        }
        assert_eq!(pending.len(), MAX_PENDING);
        assert_eq!(pending[0].word, "W29");

        let key = s("Acmesera", "acme sera").key();
        resolve(&mut pending, &mut dismissed, &key, true);
        assert!(!add_pending(
            &mut pending,
            &dismissed,
            s("Acmesera", "acme sera")
        ));
        assert_eq!(dismissed, vec![key]);
    }
}
