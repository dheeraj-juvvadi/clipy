//! The dictionary's rules, with no Tauri or serde in them so they can be
//! tested anywhere: cleaning what the user typed, the phrases handed to Apple
//! Speech, and the spelling pass over a finished transcript.
//!
//! The spelling pass is plain string matching, not a model. It does three
//! things and nothing else:
//! - a "sounds like" alias is replaced by its word ("clippy" → "Clipy",
//!   "code wright" → "Codewright"), across segment boundaries;
//! - the word itself, matched ignoring case, is written the way the user
//!   typed it ("clipy" → "Clipy");
//! - a word, or a short run of words, that is close to a dictionary word in
//!   both spelling and pronunciation becomes that word ("Nemedron" →
//!   "Nemotron", "clawed code" → "Claude Code"). See `sound_alike` for the
//!   rules: it refuses common words, short words, literals and anything
//!   ambiguous rather than guess.
//!
//! The first two are exact and always win; the sound-alike pass only looks
//! at words they left alone.

use std::collections::HashMap;

/// Most words a dictionary holds.
pub const MAX_ENTRIES: usize = 200;
/// Longest word or alias, in characters.
pub const MAX_CHARS: usize = 64;
/// Most "sounds like" spellings per word.
pub const MAX_ALIASES: usize = 8;
/// Apple documents its contextual strings as up to 100 phrases; past that it
/// gives no guarantee they are used, so only the first 100 words are sent.
pub const MAX_CONTEXT_STRINGS: usize = 100;

#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct Entry {
    pub word: String,
    pub sounds_like: Vec<String>,
}

/// What the spelling pass made of the segments: each output segment covers
/// input segments `first..=last` (more than one when an alias spanned them).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Group {
    pub first: usize,
    pub last: usize,
    pub text: String,
    pub changed: bool,
}

fn tidy(value: &str) -> String {
    value.split_whitespace().collect::<Vec<_>>().join(" ")
}

fn check(value: &str) -> Result<(), String> {
    if value.chars().count() > MAX_CHARS {
        return Err(format!("“{value}” is longer than {MAX_CHARS} characters."));
    }
    if value.chars().any(char::is_control) {
        return Err("Words cannot contain control characters.".into());
    }
    if !value.chars().any(char::is_alphanumeric) {
        return Err(format!("“{value}” has no letters or numbers."));
    }
    Ok(())
}

/// Tidies what the user typed: whitespace collapsed, blanks dropped, the same
/// word listed twice merged into the first. Refuses a list Apple or the
/// spelling pass could not use as the user meant it.
pub fn clean(entries: Vec<Entry>) -> Result<Vec<Entry>, String> {
    let mut out: Vec<Entry> = Vec::new();
    // Lowercased alias → the word it belongs to, to refuse one alias on two
    // different words (which word would it become?).
    let mut alias_owner: HashMap<String, String> = HashMap::new();
    for entry in entries {
        let word = tidy(&entry.word);
        if word.is_empty() {
            continue;
        }
        check(&word)?;
        let index = match out
            .iter()
            .position(|e| e.word.to_lowercase() == word.to_lowercase())
        {
            Some(index) => index,
            None => {
                out.push(Entry {
                    word: word.clone(),
                    sounds_like: Vec::new(),
                });
                out.len() - 1
            }
        };
        for alias in entry.sounds_like {
            let alias = tidy(&alias);
            if alias.is_empty() || alias.to_lowercase() == out[index].word.to_lowercase() {
                continue;
            }
            check(&alias)?;
            let key = alias.to_lowercase();
            if let Some(owner) = alias_owner.get(&key) {
                if owner.to_lowercase() != out[index].word.to_lowercase() {
                    return Err(format!(
                        "“{alias}” is listed under both {owner} and {}.",
                        out[index].word
                    ));
                }
                continue;
            }
            alias_owner.insert(key, out[index].word.clone());
            out[index].sounds_like.push(alias);
        }
        if out[index].sounds_like.len() > MAX_ALIASES {
            return Err(format!(
                "{} has more than {MAX_ALIASES} “sounds like” spellings.",
                out[index].word
            ));
        }
    }
    // A word typed as another word's alias would loop between the two.
    for entry in &out {
        if let Some(owner) = alias_owner.get(&entry.word.to_lowercase()) {
            return Err(format!(
                "{} is a word and also a “sounds like” spelling of {owner}.",
                entry.word
            ));
        }
    }
    if out.len() > MAX_ENTRIES {
        return Err(format!("The dictionary holds up to {MAX_ENTRIES} words."));
    }
    Ok(out)
}

/// The phrases handed to Apple Speech: the words as spelled, in list order,
/// at most `MAX_CONTEXT_STRINGS`. Aliases are not sent; they are the wrong
/// spellings.
pub fn contextual_strings(entries: &[Entry]) -> Vec<String> {
    entries
        .iter()
        .take(MAX_CONTEXT_STRINGS)
        .map(|entry| entry.word.clone())
        .collect()
}

/// Most terms handed to a model that boosts them while it transcribes
/// (Parakeet on the Neural Engine, through FluidAudio's vocabulary
/// boosting). FluidAudio reports no noticeable latency up to 100 terms.
pub const MAX_BOOST_TERMS: usize = 100;

/// One term for a model's vocabulary boosting: the word as spelled, and its
/// "sounds like" spellings as aliases (the misrecognitions it replaces).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct BoostTerm {
    pub text: String,
    pub aliases: Vec<String>,
}

/// The terms for vocabulary boosting: the saved words in list order with
/// their spellings, then `extra` words (a take's names from the screen)
/// that are not already listed, at most `MAX_BOOST_TERMS` in all.
pub fn boost_terms(entries: &[Entry], extra: &[String]) -> Vec<BoostTerm> {
    let mut out: Vec<BoostTerm> = Vec::new();
    let listed = |out: &[BoostTerm], word: &str| {
        let lower = word.to_lowercase();
        out.iter().any(|term| term.text.to_lowercase() == lower)
    };
    for entry in entries {
        let text = tidy(&entry.word);
        if text.is_empty() || listed(&out, &text) {
            continue;
        }
        let aliases = entry
            .sounds_like
            .iter()
            .map(|alias| tidy(alias))
            .filter(|alias| !alias.is_empty())
            .take(MAX_ALIASES)
            .collect();
        out.push(BoostTerm { text, aliases });
    }
    for word in extra {
        let text = tidy(word);
        if text.is_empty() || listed(&out, &text) {
            continue;
        }
        out.push(BoostTerm {
            text,
            aliases: Vec::new(),
        });
    }
    out.truncate(MAX_BOOST_TERMS);
    out
}

/// A transcript word split into the punctuation around it and the word.
#[derive(Debug)]
struct Token {
    segment: usize,
    lead: String,
    core: String,
    /// "'s" or "’s" kept off the end of the core, so "clippy's" matches.
    possessive: String,
    trail: String,
}

fn split_token(segment: usize, raw: &str) -> Token {
    let start = raw.find(|c: char| c.is_alphanumeric()).unwrap_or(raw.len());
    let end = raw
        .rfind(|c: char| c.is_alphanumeric())
        .map(|i| i + raw[i..].chars().next().map_or(1, char::len_utf8))
        .unwrap_or(start)
        .max(start);
    let mut core = raw[start..end].to_string();
    let mut possessive = String::new();
    for suffix in ["'s", "’s", "'S", "’S"] {
        if core.len() > suffix.len() && core.ends_with(suffix) {
            possessive = core[core.len() - suffix.len()..].to_string();
            core.truncate(core.len() - suffix.len());
            break;
        }
    }
    Token {
        segment,
        lead: raw[..start].to_string(),
        core,
        possessive,
        trail: raw[end..].to_string(),
    }
}

/// One spelling to look for and the word it becomes.
struct Pattern<'a> {
    /// Each word's lowercased core, and whether it is spelled with "'s".
    tokens: Vec<(String, bool)>,
    replacement: &'a str,
}

/// Whether a learned suggestion may use `value` as its spelling: the exact
/// pass must be able to match it (no punctuation at a word's edge), and it
/// carries no "'s". The pass does match a typed entry with "'s"
/// ("McDonald's"), but learning stays with the plain form ("Clipy" for
/// "clippy's"), which also fixes the possessive.
pub fn is_exact_spelling(value: &str) -> bool {
    pattern_tokens(value).is_some_and(|tokens| tokens.iter().all(|(_, possessive)| !possessive))
}

/// Pattern words are compared with the transcript word's core, and one
/// spelled with "'s" ("Let's", "McDonald's") only with a transcript word that
/// has one too. A pattern whose own words carry punctuation inside the
/// letters ("node.js") still works, since the core keeps inner punctuation;
/// one with punctuation at the edges ("C++") is skipped, because its core
/// ("c") would match every "c".
fn pattern_tokens(value: &str) -> Option<Vec<(String, bool)>> {
    let mut tokens = Vec::new();
    for raw in value.split_whitespace() {
        let token = split_token(0, raw);
        if !token.lead.is_empty() || !token.trail.is_empty() {
            return None;
        }
        tokens.push((token.core.to_lowercase(), !token.possessive.is_empty()));
    }
    (!tokens.is_empty()).then_some(tokens)
}

/// The words and "sounds like" spellings the spelling pass cannot use,
/// because they start or end with punctuation ("C++", "(beta)"). They are
/// still saved, and a word still goes to Apple Speech; they just never fix a
/// transcript. In list order, each word before its aliases.
pub fn unusable_spellings(entries: &[Entry]) -> Vec<String> {
    entries
        .iter()
        .flat_map(|entry| std::iter::once(&entry.word).chain(entry.sounds_like.iter()))
        .filter(|spelling| pattern_tokens(spelling).is_none())
        .cloned()
        .collect()
}

/// Applies the dictionary to the segments' texts, in order. Returns `None`
/// when nothing changed, so the caller can leave its transcript untouched.
///
/// Two passes over the words. The exact pass (listed spellings and casing)
/// runs first and its matches are final. The sound-alike pass then looks only
/// at the words the exact pass left alone.
pub fn correct(segments: &[&str], entries: &[Entry]) -> Option<Vec<Group>> {
    if entries.is_empty() || segments.is_empty() {
        return None;
    }
    let mut by_first: HashMap<String, Vec<Pattern>> = HashMap::new();
    for entry in entries {
        for spelling in std::iter::once(&entry.word).chain(entry.sounds_like.iter()) {
            if let Some(tokens) = pattern_tokens(spelling) {
                by_first
                    .entry(tokens[0].0.clone())
                    .or_default()
                    .push(Pattern {
                        tokens,
                        replacement: &entry.word,
                    });
            }
        }
    }
    // Longest first, so "code wright" wins over a shorter "code".
    for patterns in by_first.values_mut() {
        patterns.sort_by_key(|p| std::cmp::Reverse(p.tokens.len()));
    }

    let mut tokens: Vec<Token> = Vec::new();
    for (index, segment) in segments.iter().enumerate() {
        for raw in segment.split_whitespace() {
            tokens.push(split_token(index, raw));
        }
    }
    let lower: Vec<String> = tokens.iter().map(|t| t.core.to_lowercase()).collect();

    // matches[i]: a match starting at token i, as (tokens it covers, the
    // word it becomes).
    let mut matches: Vec<Option<(usize, String)>> = vec![None; tokens.len()];
    let mut covered = vec![false; tokens.len()];
    let mut i = 0;
    while i < tokens.len() {
        let found = by_first.get(&lower[i]).and_then(|patterns| {
            patterns.iter().find(|p| {
                let n = p.tokens.len();
                i + n <= tokens.len()
                    // A word spelled with "'s" needs one in the transcript.
                    // Only the last word of a match may carry one it is
                    // spelled without ("clippy's"), or punctuation inside
                    // the run ("code, wright" is not "code wright").
                    && p.tokens.iter().enumerate().all(|(j, (core, possessive))| {
                        let has = !tokens[i + j].possessive.is_empty();
                        *core == lower[i + j] && (has == *possessive || (has && j == n - 1))
                    })
                    && tokens[i..i + n - 1].iter().all(|t| t.trail.is_empty())
                    && tokens[i + 1..i + n].iter().all(|t| t.lead.is_empty())
            })
        });
        match found {
            Some(pattern) => {
                let n = pattern.tokens.len();
                matches[i] = Some((n, pattern.replacement.to_string()));
                covered[i..i + n].fill(true);
                i += n;
            }
            None => i += 1,
        }
    }

    sound_alike::SoundAlike::new(entries).fill(&tokens, &covered, &mut matches);

    // Rebuilt text per token; `None` drops the token (it was folded into the
    // first token of a multi-word match).
    let mut rebuilt: Vec<Option<String>> = Vec::with_capacity(tokens.len());
    let mut changed_segment = vec![false; segments.len()];
    // merge_into_previous[s]: segment s joins the group of segment s - 1.
    let mut merge_into_previous = vec![false; segments.len()];
    let mut i = 0;
    while i < tokens.len() {
        let Some((n, word)) = matches[i].take() else {
            rebuilt.push(Some(token_text(&tokens[i])));
            i += 1;
            continue;
        };
        let first = &tokens[i];
        let last = &tokens[i + n - 1];
        // A word that already ends in "'s" ("McDonald's") does not get the
        // transcript's added again.
        let possessive = if ends_possessive(&word) { "" } else { &last.possessive };
        let replacement = format!("{}{}{}{}", first.lead, word, possessive, last.trail);
        let original: Vec<String> = tokens[i..i + n].iter().map(token_text).collect();
        if original.join(" ") != replacement || first.segment != last.segment {
            for t in &tokens[i..i + n] {
                changed_segment[t.segment] = true;
            }
        }
        merge_into_previous[first.segment + 1..=last.segment].fill(true);
        rebuilt.push(Some(replacement));
        rebuilt.extend(std::iter::repeat_with(|| None).take(n - 1));
        i += n;
    }

    if !changed_segment.iter().any(|&c| c) {
        return None;
    }

    let mut words_by_segment: Vec<Vec<String>> = vec![Vec::new(); segments.len()];
    for (token, text) in tokens.iter().zip(rebuilt) {
        if let Some(text) = text {
            words_by_segment[token.segment].push(text);
        }
    }
    let mut groups: Vec<Group> = Vec::new();
    for (index, segment) in segments.iter().enumerate() {
        let joins = merge_into_previous[index] && !groups.is_empty();
        let changed = changed_segment[index];
        let words = std::mem::take(&mut words_by_segment[index]);
        if joins {
            let group = groups.last_mut().expect("checked non-empty");
            group.last = index;
            group.changed = true;
            if !words.is_empty() {
                if !group.text.is_empty() {
                    group.text.push(' ');
                }
                group.text.push_str(&words.join(" "));
            }
            continue;
        }
        groups.push(Group {
            first: index,
            last: index,
            // An untouched segment keeps its text byte for byte.
            text: if changed {
                words.join(" ")
            } else {
                (*segment).to_string()
            },
            changed,
        });
    }
    Some(groups)
}

/// Whether a dictionary word's last word ends in "'s" ("McDonald's").
fn ends_possessive(word: &str) -> bool {
    word.split_whitespace()
        .last()
        .is_some_and(|last| !split_token(0, last).possessive.is_empty())
}

fn token_text(t: &Token) -> String {
    format!("{}{}{}{}", t.lead, t.core, t.possessive, t.trail)
}

/// Only the last word of a run may carry a possessive or trailing
/// punctuation, and only the first may carry leading punctuation ("code,
/// wright" is not "code wright").
fn run_is_unbroken(run: &[Token]) -> bool {
    let n = run.len();
    run[..n - 1]
        .iter()
        .all(|t| t.possessive.is_empty() && t.trail.is_empty())
        && run[1..].iter().all(|t| t.lead.is_empty())
}

/// The sound-alike pass: a transcript word, or a short run of words, that is
/// close to a dictionary word in spelling AND in pronunciation becomes that
/// word ("Nemedron" → "Nemotron", "clawed code" → "Claude Code").
///
/// It is written to refuse rather than guess. A word is only ever rewritten
/// when all of these hold:
/// - the exact pass left it alone (listed spellings and casing always win);
/// - it is plain ASCII letters: anything with digits, inner punctuation,
///   code-like punctuation around it, or written in capitals ("NASA") is a
///   literal and stays as typed;
/// - it has at least `MIN_LETTERS` letters, is not a common English word
///   (`COMMON_WORDS`, with simple endings stripped: "codes" counts as
///   "code") and is not itself a word of any dictionary entry or alias;
/// - its first letter or first sound agrees with the dictionary word's;
/// - it is not the dictionary word plus an ending ("cursors", "Codexes"):
///   those are other words, not misspellings;
/// - both the spelling distance and the pronunciation distance are small
///   (thresholds below), and no second dictionary word is about as close.
///
/// Three shapes of match:
/// - one word to one word, conservative ("Nemedron" → "Nemotron");
/// - a run where some words already equal the entry's words ("clawed code"
///   → "Claude Code", "Sherpa Onks" → "sherpa onnx"): the exact words anchor
///   it, so each other word may be a little further off;
/// - the same letters split differently ("speech analyzer" →
///   "SpeechAnalyzer", "Whisperflow" → "Wispr Flow" when close enough).
///
/// A long word of a multi-word entry also stands alone as a target
/// ("Venkoteriman" → "Venkataraman" from "Priyanka Venkataraman"), when it
/// has at least `MIN_COMPONENT_LETTERS` letters and is not common.
///
/// Cost: the dictionary is indexed once per call by first letter, first
/// sound, every word, and the joined letters; a run is at most `MAX_SPAN`
/// words; edit distances stop as soon as they pass their cutoff. Common
/// words never reach the edit-distance step.
mod sound_alike {
    use super::{run_is_unbroken, Entry, Token};
    use std::collections::{HashMap, HashSet};
    use std::sync::OnceLock;

    /// Longest run of transcript words one match may cover.
    const MAX_SPAN: usize = 6;
    /// Shortest transcript word the pass may rewrite.
    const MIN_LETTERS: usize = 4;
    /// Shortest word of a multi-word entry that is also a target by itself.
    const MIN_COMPONENT_LETTERS: usize = 6;
    /// Longest joined spelling compared, in letters.
    const MAX_LETTERS: usize = 64;
    /// Two dictionary words closer than this to each other's cost: abstain.
    const NEAR_TIE: f64 = 0.05;

    // Thresholds are fractions of the longer string's length.
    /// One word, or a merge or split with no exact anchor: spelling and
    /// pronunciation both close...
    const LONE_SPELL: f64 = 0.25;
    const LONE_SOUND: f64 = 0.25;
    /// ...or pronunciation identical and spelling a little further.
    const LONE_SPELL_SAME_SOUND: f64 = 0.30;
    /// A word next to an exact anchor: both moderately close...
    const ANCHORED_SPELL: f64 = 0.34;
    const ANCHORED_SOUND: f64 = 0.34;
    /// ...or pronunciation identical and up to half the letters differ.
    const ANCHORED_SPELL_SAME_SOUND: f64 = 0.5;

    /// One target: a dictionary entry's word, or a long word of a
    /// multi-word entry.
    struct Term {
        /// What the match becomes, as the user typed it.
        text: String,
        words: Vec<Vec<u8>>,
        word_keys: Vec<Vec<u8>>,
        joined: Vec<u8>,
        key: Vec<u8>,
    }

    pub struct SoundAlike {
        terms: Vec<Term>,
        /// First letter (lowercase) and first sound code (uppercase).
        by_start: HashMap<u8, Vec<usize>>,
        /// Each word of a multi-word target, for anchored runs.
        by_word: HashMap<Vec<u8>, Vec<usize>>,
        /// Joined letters, for runs that only split a target differently.
        /// More than one target can share them ("Super Bowl", "Superb
        /// Owl"); they then compete, and a tie means no match.
        by_joined: HashMap<Vec<u8>, Vec<usize>>,
        /// Every word of every entry and alias, lowercase.
        known: HashSet<Vec<u8>>,
        longest_words: usize,
        longest_letters: usize,
    }

    /// What the pass may do with one transcript word.
    struct Word {
        /// Lowercase ASCII letters; empty for a literal.
        letters: Vec<u8>,
        key: Vec<u8>,
        literal: bool,
        /// A word of some entry or alias.
        known: bool,
        /// May be rewritten: long enough, not common, not known.
        eligible: bool,
    }

    fn ascii_letters(value: &str) -> Option<Vec<u8>> {
        (!value.is_empty() && value.bytes().all(|b| b.is_ascii_alphabetic()))
            .then(|| value.to_ascii_lowercase().into_bytes())
    }

    impl SoundAlike {
        pub fn new(entries: &[Entry]) -> Self {
            let mut known = HashSet::new();
            for entry in entries {
                for spelling in std::iter::once(&entry.word).chain(&entry.sounds_like) {
                    for word in spelling.split_whitespace() {
                        known.insert(word.to_lowercase().into_bytes());
                    }
                }
            }
            let mut out = SoundAlike {
                terms: Vec::new(),
                by_start: HashMap::new(),
                by_word: HashMap::new(),
                by_joined: HashMap::new(),
                known,
                longest_words: 0,
                longest_letters: 0,
            };
            let parsed: Vec<(Vec<&str>, Vec<Vec<u8>>)> = entries
                .iter()
                .filter_map(|entry| {
                    let raw: Vec<&str> = entry.word.split_whitespace().collect();
                    let words: Option<Vec<Vec<u8>>> =
                        raw.iter().map(|w| ascii_letters(w)).collect();
                    let words = words?;
                    (!words.is_empty() && words.len() <= MAX_SPAN).then_some((raw, words))
                })
                .collect();
            // Whole entries first, so an entry wins over the same word
            // appearing inside a longer entry.
            for (raw, words) in &parsed {
                // A one-word entry that is itself a common word only gets
                // the exact pass: "Flow" must not pull in "flaw".
                if words.len() == 1 && is_common(&words[0]) {
                    continue;
                }
                out.push(raw.join(" "), words.clone());
            }
            for (raw, words) in &parsed {
                if words.len() < 2 {
                    continue;
                }
                for (text, word) in raw.iter().zip(words) {
                    if word.len() >= MIN_COMPONENT_LETTERS && !is_common(word) {
                        out.push((*text).to_string(), vec![word.clone()]);
                    }
                }
            }
            out
        }

        fn push(&mut self, text: String, words: Vec<Vec<u8>>) {
            let joined: Vec<u8> = words.concat();
            if joined.len() < MIN_LETTERS || joined.len() > MAX_LETTERS {
                return;
            }
            // The same words twice (an entry that is also a word of a longer
            // entry) is one target; the same letters split differently are
            // two.
            let duplicate = self
                .by_joined
                .get(&joined)
                .is_some_and(|list| list.iter().any(|&i| self.terms[i].words == words));
            if duplicate {
                return;
            }
            let index = self.terms.len();
            let key = sound_key(&joined);
            self.by_start.entry(joined[0]).or_default().push(index);
            if let Some(&first) = key.first() {
                if first != joined[0] {
                    self.by_start.entry(first).or_default().push(index);
                }
            }
            if words.len() > 1 {
                for word in &words {
                    let list = self.by_word.entry(word.clone()).or_default();
                    if !list.contains(&index) {
                        list.push(index);
                    }
                }
            }
            self.by_joined
                .entry(joined.clone())
                .or_default()
                .push(index);
            self.longest_words = self.longest_words.max(words.len());
            self.longest_letters = self.longest_letters.max(joined.len());
            self.terms.push(Term {
                text,
                word_keys: words.iter().map(|w| sound_key(w)).collect(),
                words,
                key,
                joined,
            });
        }

        fn classify(&self, token: &Token) -> Word {
            const CODE_MARKS: &str = "`@#/\\<>{}[]_~$%^&*=|+";
            let all_caps = token.core.chars().count() >= 2
                && token.core.chars().all(|c| c.is_ascii_uppercase());
            let code_like = token
                .lead
                .chars()
                .chain(token.trail.chars())
                .any(|c| CODE_MARKS.contains(c));
            match ascii_letters(&token.core) {
                Some(letters) if !all_caps && !code_like => {
                    let known = self.known.contains(&letters);
                    let eligible = !known && letters.len() >= MIN_LETTERS && !is_common(&letters);
                    Word {
                        key: sound_key(&letters),
                        letters,
                        literal: false,
                        known,
                        eligible,
                    }
                }
                _ => Word {
                    letters: Vec::new(),
                    key: Vec::new(),
                    literal: true,
                    known: false,
                    eligible: false,
                },
            }
        }

        /// Adds sound-alike matches to `matches` over the tokens no exact
        /// match covered.
        pub fn fill(
            &self,
            tokens: &[Token],
            covered: &[bool],
            matches: &mut [Option<(usize, String)>],
        ) {
            if self.terms.is_empty() {
                return;
            }
            let words: Vec<Word> = tokens.iter().map(|t| self.classify(t)).collect();
            let max_span = MAX_SPAN.min(self.longest_words + 1);
            let max_letters = self.longest_letters + self.longest_letters / 2 + 2;
            let mut start = 0;
            while start < tokens.len() {
                if covered[start] {
                    start += 1;
                    continue;
                }
                let end = (start..tokens.len())
                    .find(|&i| covered[i])
                    .unwrap_or(tokens.len());
                self.fill_run(tokens, &words, start, end, max_span, max_letters, matches);
                start = end;
            }
        }

        #[allow(clippy::too_many_arguments)]
        fn fill_run(
            &self,
            tokens: &[Token],
            words: &[Word],
            a: usize,
            b: usize,
            max_span: usize,
            max_letters: usize,
            matches: &mut [Option<(usize, String)>],
        ) {
            let len = b - a;
            // proposals[k]: (words covered, cost, term) starting at a + k.
            let mut proposals: Vec<Vec<(usize, f64, usize)>> = vec![Vec::new(); len];
            let mut any = false;
            for start in a..b {
                let mut joined: Vec<u8> = Vec::new();
                for end in start..b.min(start + max_span) {
                    let word = &words[end];
                    if word.literal || (end > start && !run_is_unbroken(&tokens[start..=end])) {
                        break;
                    }
                    joined.extend_from_slice(&word.letters);
                    if joined.len() > max_letters {
                        break;
                    }
                    let span = &words[start..=end];
                    let Some((cost, term)) = self.best(span, &joined) else {
                        continue;
                    };
                    let original: Vec<&str> = tokens[start..=end]
                        .iter()
                        .map(|t| t.core.as_str())
                        .collect();
                    if original.join(" ") == self.terms[term].text {
                        continue;
                    }
                    proposals[start - a].push((span.len(), cost, term));
                    any = true;
                }
            }
            if !any {
                return;
            }
            // Pick the set of non-overlapping proposals that covers the most
            // words, preferring closer matches on a tie.
            let mut gain = vec![0.0f64; len + 1];
            let mut pick: Vec<Option<(usize, usize)>> = vec![None; len];
            for k in (0..len).rev() {
                gain[k] = gain[k + 1];
                for &(n, cost, term) in &proposals[k] {
                    let total = n as f64 - cost + gain[k + n];
                    if total > gain[k] + 1e-9 {
                        gain[k] = total;
                        pick[k] = Some((n, term));
                    }
                }
            }
            let mut k = 0;
            while k < len {
                match pick[k] {
                    Some((n, term)) => {
                        matches[a + k] = Some((n, self.terms[term].text.clone()));
                        k += n;
                    }
                    None => k += 1,
                }
            }
        }

        /// The closest target for a run, or `None` when nothing is close
        /// enough or two targets are about as close.
        fn best(&self, span: &[Word], joined: &[u8]) -> Option<(f64, usize)> {
            let all_eligible = span.iter().all(|w| w.eligible);
            let any_known = span.iter().any(|w| w.known);
            // With neither, only a different split of the same letters can
            // match, so only those targets are candidates.
            let split_only = !all_eligible && !any_known;
            if split_only && (span.len() < 2 || span.iter().any(|w| w.letters.len() < 2)) {
                return None;
            }
            let key = if split_only {
                Vec::new()
            } else {
                sound_key(joined)
            };
            let mut candidates: Vec<usize> = Vec::new();
            if all_eligible {
                for start in [joined.first(), key.first()].into_iter().flatten() {
                    if let Some(list) = self.by_start.get(start) {
                        candidates.extend(list);
                    }
                }
            }
            if any_known {
                for word in span.iter().filter(|w| w.known) {
                    if let Some(list) = self.by_word.get(&word.letters) {
                        candidates.extend(list);
                    }
                }
            }
            if let Some(list) = self.by_joined.get(joined) {
                candidates.extend(list);
            }
            candidates.sort_unstable();
            candidates.dedup();

            let mut best: Option<(f64, usize)> = None;
            let mut runner_up = f64::INFINITY;
            for index in candidates {
                let term = &self.terms[index];
                let words = term.words.len();
                if span.len() > words + 1 || span.len() + 1 < words {
                    continue;
                }
                let Some(cost) = self.cost(span, joined, &key, term) else {
                    continue;
                };
                match best {
                    Some((best_cost, _)) if cost >= best_cost => {
                        runner_up = runner_up.min(cost);
                    }
                    _ => {
                        if let Some((best_cost, _)) = best {
                            runner_up = runner_up.min(best_cost);
                        }
                        best = Some((cost, index));
                    }
                }
            }
            let (cost, index) = best?;
            (runner_up - cost >= NEAR_TIE).then_some((cost, index))
        }

        fn cost(&self, span: &[Word], joined: &[u8], key: &[u8], term: &Term) -> Option<f64> {
            let n = span.len();
            // Same letters, split differently: no guessing involved. The same
            // letters split the same way only differ in case, and casing is
            // the exact pass's job: it covers whole entries, and a word of a
            // longer entry on its own ("install claude" beside "Claude Code")
            // keeps the case it was written in.
            if joined == term.joined.as_slice() {
                let ok =
                    n != term.words.len() && (n == 1 || span.iter().all(|w| w.letters.len() >= 2));
                return ok.then_some(0.0);
            }
            if n == term.words.len() && n >= 2 {
                let mut anchors = 0;
                let mut total = 0.0;
                for (word, (target, target_key)) in
                    span.iter().zip(term.words.iter().zip(&term.word_keys))
                {
                    if word.letters == *target {
                        anchors += 1;
                        continue;
                    }
                    if !word.eligible {
                        return None;
                    }
                    total += anchored_cost(&word.letters, &word.key, target, target_key)?;
                }
                if anchors > 0 {
                    return Some(total / n as f64);
                }
                // No anchor: every word passed the per-word check above; the
                // joined spelling must also pass the conservative one.
            }
            if !span.iter().all(|w| w.eligible) {
                return None;
            }
            lone_cost(joined, key, &term.joined, &term.key)
        }
    }

    fn first_sound_agrees(a: &[u8], a_key: &[u8], b: &[u8], b_key: &[u8]) -> bool {
        a.first() == b.first() || (!a_key.is_empty() && a_key.first() == b_key.first())
    }

    /// Edit distance as a fraction of the longer string, or `None` past
    /// `limit`.
    fn ratio(a: &[u8], b: &[u8], limit: f64) -> Option<f64> {
        let longest = a.len().max(b.len());
        if longest == 0 {
            return Some(0.0);
        }
        let cutoff = (limit * longest as f64).floor() as usize;
        edit_distance(a, b, cutoff).map(|d| d as f64 / longest as f64)
    }

    /// A word beside an exact anchor.
    fn anchored_cost(word: &[u8], key: &[u8], target: &[u8], target_key: &[u8]) -> Option<f64> {
        if !first_sound_agrees(word, key, target, target_key) || word.starts_with(target) {
            return None;
        }
        let spell = ratio(word, target, ANCHORED_SPELL_SAME_SOUND)?;
        let sound = ratio(key, target_key, ANCHORED_SOUND)?;
        let ok = (sound == 0.0 && spell <= ANCHORED_SPELL_SAME_SOUND)
            || (spell <= ANCHORED_SPELL && sound <= ANCHORED_SOUND);
        ok.then_some((spell + sound) / 2.0)
    }

    /// One word, or a merge or split with no anchor.
    fn lone_cost(joined: &[u8], key: &[u8], target: &[u8], target_key: &[u8]) -> Option<f64> {
        if !first_sound_agrees(joined, key, target, target_key)
            // The target plus an ending is another word ("cursors").
            || joined.starts_with(target)
            // A short cut-off of the target is likely its own word ("clip"
            // for "Clipy").
            || (joined.len() < 5 && target.starts_with(joined))
        {
            return None;
        }
        let spell = ratio(joined, target, LONE_SPELL_SAME_SOUND)?;
        let sound = ratio(key, target_key, LONE_SOUND)?;
        let ok = if joined.len() < 5 {
            sound == 0.0 && spell <= LONE_SPELL
        } else {
            (spell <= LONE_SPELL && sound <= LONE_SOUND)
                || (sound == 0.0 && spell <= LONE_SPELL_SAME_SOUND)
        };
        ok.then_some((spell + sound) / 2.0)
    }

    /// Restricted Damerau-Levenshtein distance (insertions, deletions,
    /// substitutions and swaps of two neighbouring letters, each letter
    /// edited at most once), or `None` once it must exceed `cutoff`.
    /// Inputs are at most `MAX_LETTERS` long, so the rows live on the stack.
    pub(super) fn edit_distance(a: &[u8], b: &[u8], cutoff: usize) -> Option<usize> {
        if a.len().abs_diff(b.len()) > cutoff {
            return None;
        }
        if a.len() > MAX_LETTERS || b.len() > MAX_LETTERS {
            return None;
        }
        if a.is_empty() || b.is_empty() {
            let d = a.len().max(b.len());
            return (d <= cutoff).then_some(d);
        }
        let width = b.len() + 1;
        let mut before = [0usize; MAX_LETTERS + 1];
        let mut previous = [0usize; MAX_LETTERS + 1];
        let mut current = [0usize; MAX_LETTERS + 1];
        for (j, cell) in previous.iter_mut().enumerate().take(width) {
            *cell = j;
        }
        for i in 1..=a.len() {
            current[0] = i;
            let mut row_min = i;
            for j in 1..width {
                let substitute = usize::from(a[i - 1] != b[j - 1]);
                let mut value = (previous[j] + 1)
                    .min(current[j - 1] + 1)
                    .min(previous[j - 1] + substitute);
                if i > 1 && j > 1 && a[i - 1] == b[j - 2] && a[i - 2] == b[j - 1] {
                    value = value.min(before[j - 2] + 1);
                }
                current[j] = value;
                row_min = row_min.min(value);
            }
            if row_min > cutoff {
                return None;
            }
            before[..width].copy_from_slice(&previous[..width]);
            previous[..width].copy_from_slice(&current[..width]);
        }
        let d = previous[b.len()];
        (d <= cutoff).then_some(d)
    }

    /// A rough pronunciation key for lowercase ASCII letters: consonant
    /// sounds only, with the letters speech engines confuse folded together.
    ///
    /// - A leading vowel is kept as `A` (so "Eric" and "Arec" both start
    ///   with a vowel sound); every other vowel is dropped.
    /// - Voiced and unvoiced pairs share a code: b/p → `P`, d/t/th → `T`,
    ///   g/k/q/hard c/ck → `K`, v/f/ph → `F`, z/s/soft c → `S`.
    /// - sh, ch, tch, j, soft g, dge and "ti" before a vowel → `X`.
    /// - x → `KS` (an initial x → `S`).
    /// - w, h and y count only where they start a syllable (before a vowel,
    ///   not after one), so "clawed" and "Claude" both give `KLT`; "wh" is
    ///   `W`, and a silent first letter in kn, gn, pn, wr, ps is dropped;
    ///   gh is silent inside a word.
    /// - Doubled letters count once ("clippie" → `KLP`).
    ///
    /// It is deliberately approximate: it is one of two signals, and the
    /// spelling distance has to agree too.
    pub(super) fn sound_key(word: &[u8]) -> Vec<u8> {
        let vowel = |c: u8| matches!(c, b'a' | b'e' | b'i' | b'o' | b'u');
        let soft = |c: Option<u8>| matches!(c, Some(b'e' | b'i' | b'y'));
        let at = |i: usize| word.get(i).copied();
        let mut out: Vec<u8> = Vec::with_capacity(word.len() + 2);
        let first = match (at(0), at(1)) {
            (Some(b'k' | b'g' | b'p'), Some(b'n')) | (Some(b'w'), Some(b'r')) => 1,
            (Some(b'p'), Some(b's')) => 1,
            _ => 0,
        };
        // The code the previous letter ended on, if it made one: the same
        // sound from two touching letters ("pp", "ck") counts once, while a
        // vowel between them keeps both.
        let mut adjacent: Option<u8> = None;
        let mut i = first;
        while i < word.len() {
            let c = word[i];
            let next = at(i + 1);
            let prev = if i > first { Some(word[i - 1]) } else { None };
            let mut skip = 0;
            let code: &[u8] = match c {
                b'a' | b'e' | b'i' | b'o' | b'u' => {
                    if i == first {
                        b"A"
                    } else {
                        b""
                    }
                }
                b'w' if next == Some(b'h') => {
                    skip = 1;
                    b"W"
                }
                b'w' | b'h' | b'y' => {
                    let starts_syllable = next.is_some_and(vowel) && !prev.is_some_and(vowel);
                    match (starts_syllable, c) {
                        (false, _) => b"",
                        (true, b'w') => b"W",
                        (true, b'h') => b"H",
                        (true, _) => b"Y",
                    }
                }
                b'b' => b"P",
                b'p' if next == Some(b'h') => {
                    skip = 1;
                    b"F"
                }
                b'p' => b"P",
                b'd' if next == Some(b'g') && soft(at(i + 2)) => {
                    skip = 1;
                    b"X"
                }
                b'd' => b"T",
                b't' if next == Some(b'h') => {
                    skip = 1;
                    b"T"
                }
                b't' if next == Some(b'c') && at(i + 2) == Some(b'h') => b"",
                b't' if next == Some(b'i') && matches!(at(i + 2), Some(b'a' | b'o')) => b"X",
                b't' => b"T",
                b'c' if next == Some(b'h') => {
                    skip = 1;
                    b"X"
                }
                b'c' if next == Some(b'k') => {
                    skip = 1;
                    b"K"
                }
                b'c' if soft(next) => b"S",
                b'c' => b"K",
                b'g' if next == Some(b'h') => {
                    skip = 1;
                    if i == first {
                        b"K"
                    } else {
                        b""
                    }
                }
                b'g' if soft(next) => b"X",
                b'g' | b'k' | b'q' => b"K",
                b'x' if i == first => b"S",
                b'x' => b"KS",
                b's' if next == Some(b'h') => {
                    skip = 1;
                    b"X"
                }
                b's' | b'z' => b"S",
                b'f' | b'v' => b"F",
                b'j' => b"X",
                b'l' => b"L",
                b'm' => b"M",
                b'n' => b"N",
                b'r' => b"R",
                _ => b"",
            };
            if code.is_empty() {
                adjacent = None;
            } else {
                for (n, &k) in code.iter().enumerate() {
                    if !(n == 0 && adjacent == Some(k)) {
                        out.push(k);
                    }
                }
                adjacent = code.last().copied();
            }
            i += 1 + skip;
        }
        out
    }

    /// Very common English words, plus a few everyday words of screen
    /// recording, that the pass never rewrites (an explicit alias still
    /// can). Kept short on purpose: it guards the words a transcript is
    /// mostly made of.
    #[rustfmt::skip]
    const COMMON_WORDS: &[&str] = &[
        "about", "above", "across", "after", "again", "against", "ago", "agree", "ahead",
        "allow", "almost", "alone", "along", "already", "also", "always", "among", "and",
        "another", "answer", "any", "anyone", "anything", "anyway", "area", "around", "ask",
        "away", "back", "bad", "base", "basic", "because", "become", "been", "before",
        "begin", "behind", "being", "believe", "below", "best", "better", "between", "big",
        "bit", "black", "blue", "board", "body", "book", "both", "bottom", "box", "break",
        "bring", "build", "business", "busy", "but", "button", "buy", "call", "came", "can",
        "cannot", "care", "case", "cause", "certain", "chance", "change", "chat", "check",
        "child", "choose", "city", "class", "clean", "clear", "click", "clip", "close",
        "cloud", "code", "codec", "cold", "color", "come", "common", "company", "compare",
        "complete", "copy", "core", "cost", "could", "country", "course", "cover", "create",
        "cursor", "cut", "dark", "data", "date", "day", "dead", "deal", "dear", "decide",
        "deep", "demo", "design", "detail", "did", "different", "does", "doing", "done",
        "door", "down", "draw", "drive", "drop", "during", "each", "early", "easy", "edit",
        "either", "else", "email", "end", "enough", "error", "even", "ever", "every",
        "everyone", "everything", "example", "except", "face", "fact", "fail", "fair",
        "fall", "far", "fast", "feature", "feel", "few", "field", "file", "fill", "final",
        "find", "fine", "finish", "fire", "first", "five", "fix", "flow", "follow", "food",
        "form", "forward", "found", "four", "free", "friend", "from", "front", "full",
        "game", "gave", "general", "get", "give", "given", "goes", "going", "gone", "gonna",
        "good", "got", "great", "green", "ground", "group", "grow", "guess", "guy", "had",
        "half", "hand", "happen", "happy", "hard", "has", "have", "having", "head", "hear",
        "heard", "help", "her", "here", "high", "him", "his", "hold", "home", "hope", "hour",
        "house", "how", "however", "idea", "important", "inside", "instead", "into",
        "issue", "its", "itself", "job", "just", "keep", "kind", "knew", "know", "known",
        "land", "large", "last", "late", "later", "lead", "learn", "least", "leave", "left",
        "less", "let", "letter", "level", "life", "light", "like", "line", "link", "list",
        "listen", "little", "live", "load", "local", "long", "look", "lose", "lost", "lot",
        "love", "low", "made", "mail", "main", "make", "man", "many", "mark", "may", "maybe",
        "mean", "meet", "meeting", "member", "mind", "minute", "miss", "mode", "model",
        "moment", "money", "month", "more", "most", "mouse", "move", "much", "must", "name",
        "near", "nearly", "need", "never", "new", "next", "nice", "night", "none", "nor",
        "not", "note", "nothing", "now", "number", "off", "often", "okay", "old", "once",
        "one", "only", "onto", "open", "order", "other", "our", "out", "over", "own",
        "page", "paper", "part", "party", "pass", "past", "paste", "pay", "people", "person",
        "pick", "picture", "piece", "place", "plan", "play", "please", "point", "power",
        "pretty", "price", "probably", "problem", "product", "pull", "push", "put",
        "question", "quick", "quite", "rather", "read", "ready", "real", "really", "reason",
        "record", "red", "remember", "report", "rest", "result", "review", "right", "road",
        "room", "round", "rule", "run", "said", "same", "save", "saw", "say", "school",
        "screen", "second", "see", "seem", "seen", "sell", "send", "sense", "set", "seven",
        "several", "shall", "share", "she", "short", "should", "show", "side", "sign",
        "simple", "since", "six", "size", "slow", "small", "some", "someone", "something",
        "sometimes", "soon", "sorry", "sort", "sound", "space", "speak", "special", "spend",
        "stand", "start", "state", "stay", "step", "still", "stop", "story", "street",
        "strong", "stuff", "such", "sure", "system", "table", "take", "talk", "team", "tell",
        "ten", "term", "test", "text", "than", "thank", "thanks", "that", "the", "their",
        "them", "then", "there", "these", "they", "thing", "think", "third", "this",
        "those", "though", "thought", "three", "through", "time", "today", "together",
        "told", "tonight", "too", "took", "tool", "top", "total", "toward", "town", "track",
        "tree", "tried", "true", "try", "turn", "two", "type", "under", "understand",
        "until", "upon", "use", "used", "user", "using", "usually", "very", "video", "view",
        "voice", "wait", "walk", "wall", "want", "was", "watch", "water", "way", "week",
        "well", "went", "were", "what", "whatever", "when", "where", "whether", "which",
        "while", "white", "who", "whole", "why", "will", "window", "with", "within",
        "without", "woman", "word", "work", "world", "worry", "would", "write", "wrong",
        "yeah", "year", "yes", "yet", "you", "young", "your", "yourself", "audio", "bug",
        "app", "tab", "web", "site", "upload", "online", "account", "setting",
    ];

    fn common() -> &'static HashSet<&'static str> {
        static SET: OnceLock<HashSet<&'static str>> = OnceLock::new();
        SET.get_or_init(|| COMMON_WORDS.iter().copied().collect())
    }

    /// Whether a lowercase word is common, counting simple endings: "codes",
    /// "clipping", "making", "closer" all count.
    pub(super) fn is_common(word: &[u8]) -> bool {
        let Ok(word) = std::str::from_utf8(word) else {
            return false;
        };
        let set = common();
        if set.contains(word) {
            return true;
        }
        for suffix in ["s", "es", "d", "ed", "ing", "er", "ers", "est", "ly"] {
            let Some(stem) = word.strip_suffix(suffix) else {
                continue;
            };
            if stem.len() < 2 {
                continue;
            }
            if set.contains(stem) {
                return true;
            }
            let bytes = stem.as_bytes();
            // "clipping" → "clip"
            if bytes.len() >= 3
                && bytes[bytes.len() - 1] == bytes[bytes.len() - 2]
                && set.contains(&stem[..stem.len() - 1])
            {
                return true;
            }
            // "making" → "make"
            if matches!(suffix, "ing" | "ed" | "er" | "ers" | "est")
                && set.contains(format!("{stem}e").as_str())
            {
                return true;
            }
        }
        false
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn entry(word: &str, aliases: &[&str]) -> Entry {
        Entry {
            word: word.into(),
            sounds_like: aliases.iter().map(|a| a.to_string()).collect(),
        }
    }

    fn seg(text: &str) -> &str {
        text
    }

    fn texts(groups: &[Group]) -> Vec<&str> {
        groups.iter().map(|g| g.text.as_str()).collect()
    }

    #[test]
    fn boost_terms_carry_spellings_then_extra_words_bounded() {
        let entries = vec![
            entry("Clipy", &["clippy", "klippy"]),
            entry("Acmesera", &[]),
        ];
        let extra = vec![
            "Clipy".to_string(),
            "clipy".to_string(),
            "Priya Raman".to_string(),
            "  ".to_string(),
        ];
        let terms = boost_terms(&entries, &extra);
        assert_eq!(
            terms,
            vec![
                BoostTerm {
                    text: "Clipy".into(),
                    aliases: vec!["clippy".into(), "klippy".into()]
                },
                BoostTerm {
                    text: "Acmesera".into(),
                    aliases: vec![]
                },
                BoostTerm {
                    text: "Priya Raman".into(),
                    aliases: vec![]
                },
            ]
        );
        let many: Vec<Entry> = (0..150).map(|i| entry(&format!("Word{i}"), &[])).collect();
        let terms = boost_terms(&many, &["Late".to_string()]);
        assert_eq!(terms.len(), MAX_BOOST_TERMS);
        assert_eq!(terms[0].text, "Word0");
        assert!(
            terms.iter().all(|t| t.text != "Late"),
            "saved words come first"
        );
        assert!(boost_terms(&[], &[]).is_empty());
    }

    #[test]
    fn clean_tidies_merges_and_drops_blanks() {
        let cleaned = clean(vec![
            entry("  Clipy ", &["clippy", " clippy ", "Clipy", ""]),
            entry("", &["ignored"]),
            entry("clipy", &["klippy"]),
            entry("Code  Wright", &[]),
        ])
        .unwrap();
        assert_eq!(
            cleaned,
            vec![
                entry("Clipy", &["clippy", "klippy"]),
                entry("Code Wright", &[])
            ]
        );
    }

    #[test]
    fn clean_refuses_one_alias_on_two_words() {
        let err = clean(vec![
            entry("Clipy", &["clippy"]),
            entry("Clippie", &["Clippy"]),
        ])
        .unwrap_err();
        assert!(err.contains("both"), "{err}");
    }

    #[test]
    fn clean_refuses_a_word_that_is_also_an_alias() {
        let err = clean(vec![entry("Clipy", &["clippy"]), entry("Clippy", &[])]).unwrap_err();
        assert!(err.contains("also"), "{err}");
    }

    #[test]
    fn clean_enforces_limits() {
        assert!(clean(vec![entry(&"a".repeat(MAX_CHARS + 1), &[])]).is_err());
        assert!(clean(vec![entry("...", &[])]).is_err());
        assert!(clean(vec![entry("tab\u{7}", &[])]).is_err());
        let aliases: Vec<String> = (0..=MAX_ALIASES).map(|i| format!("alias{i}")).collect();
        let refs: Vec<&str> = aliases.iter().map(String::as_str).collect();
        assert!(clean(vec![entry("Word", &refs)]).is_err());
        let many: Vec<Entry> = (0..=MAX_ENTRIES)
            .map(|i| entry(&format!("word{i}"), &[]))
            .collect();
        assert!(clean(many).is_err());
    }

    #[test]
    fn contextual_strings_are_the_words_capped() {
        let many: Vec<Entry> = (0..150)
            .map(|i| entry(&format!("word{i}"), &["x"]))
            .collect();
        let strings = contextual_strings(&many);
        assert_eq!(strings.len(), MAX_CONTEXT_STRINGS);
        assert_eq!(strings[0], "word0");
    }

    #[test]
    fn nothing_to_do_returns_none() {
        let segments = vec![seg("hello"), seg("world")];
        assert_eq!(correct(&segments, &[]), None);
        assert_eq!(correct(&segments, &[entry("Clipy", &["clippy"])]), None);
        // Already spelled right: untouched.
        assert_eq!(correct(&[seg("Clipy.")], &[entry("Clipy", &[])]), None);
    }

    #[test]
    fn alias_and_case_fixes_keep_punctuation() {
        let entries = [entry("Clipy", &["clippy"])];
        let groups = correct(&[seg("Open clippy's,"), seg("(clipy)")], &entries).unwrap();
        assert_eq!(texts(&groups), vec!["Open Clipy's,", "(Clipy)"]);
        assert!(groups.iter().all(|g| g.changed));
    }

    #[test]
    fn spellings_with_apostrophe_s_match_only_with_it() {
        let entries = clean(vec![
            entry("Let's Encrypt", &[]),
            entry("McDonald's", &["mick donald's", "mac donald"]),
        ])
        .unwrap();
        let fixed = |text: &str| correct(&[seg(text)], &entries).map(|g| g[0].text.clone());
        assert_eq!(
            fixed("renew the let’s encrypt cert").as_deref(),
            Some("renew the Let's Encrypt cert")
        );
        assert_eq!(
            fixed("let's encrypt's limits").as_deref(),
            Some("Let's Encrypt's limits")
        );
        assert_eq!(
            fixed("lunch at mick donald's.").as_deref(),
            Some("lunch at McDonald's.")
        );
        assert_eq!(fixed("mcdonald’s").as_deref(), Some("McDonald's"));
        // The word already ends in 's, so the transcript's is not added again.
        assert_eq!(fixed("mac donald's").as_deref(), Some("McDonald's"));
        // Without the 's it is another word.
        assert_eq!(fixed("old mcdonald had a farm"), None);
        assert_eq!(fixed("lets encrypt"), None);
    }

    #[test]
    fn multi_word_alias_merges_word_segments() {
        let entries = [entry("Codewright", &["code wright"])];
        let segments = vec![seg("ask"), seg("Code"), seg("wright."), seg("now")];
        let groups = correct(&segments, &entries).unwrap();
        assert_eq!(texts(&groups), vec!["ask", "Codewright.", "now"]);
        assert_eq!((groups[1].first, groups[1].last), (1, 2));
        assert!(!groups[0].changed && groups[1].changed && !groups[2].changed);
    }

    #[test]
    fn multi_word_alias_inside_one_segment() {
        let entries = [entry("Claude Code", &["cloud code"])];
        let groups = correct(&[seg("open cloud code now")], &entries).unwrap();
        assert_eq!(texts(&groups), vec!["open Claude Code now"]);
    }

    #[test]
    fn punctuation_inside_a_run_blocks_a_match() {
        let entries = [entry("Codewright", &["code wright"])];
        assert_eq!(correct(&[seg("code, wright")], &entries), None);
    }

    #[test]
    fn longest_spelling_wins() {
        let entries = [entry("Code", &[]), entry("Codewright", &["code wright"])];
        let groups = correct(&[seg("code wright and code")], &entries).unwrap();
        assert_eq!(texts(&groups), vec!["Codewright and Code"]);
    }

    #[test]
    fn whole_words_only() {
        let entries = [entry("Clipy", &["clip"])];
        assert_eq!(correct(&[seg("clipboard clips eclipse")], &entries), None);
    }

    #[test]
    fn edge_punctuated_words_are_not_patterns() {
        // "C++" would otherwise turn every "c" into "C++".
        let entries = [entry("C++", &[])];
        assert_eq!(correct(&[seg("plan c is fine")], &entries), None);
        // Inner punctuation is fine.
        let entries = [entry("Node.js", &[])];
        let groups = correct(&[seg("use node.js here")], &entries).unwrap();
        assert_eq!(texts(&groups), vec!["use Node.js here"]);
    }

    #[test]
    fn unusable_spellings_are_the_ones_correct_skips() {
        let entries = clean(vec![
            entry("C++", &["see plus plus", "(cpp)"]),
            entry("Node.js", &["node js"]),
            entry("Jones'", &[]),
            entry("Clipy", &["clippy"]),
        ])
        .unwrap();
        assert_eq!(unusable_spellings(&entries), vec!["C++", "(cpp)", "Jones'"]);
        // Whatever it lists really does nothing, and the rest still works.
        assert_eq!(
            correct(&[seg("plan c and (cpp) and jones'")], &entries),
            None
        );
        let groups = correct(&[seg("see plus plus")], &entries).unwrap();
        assert_eq!(texts(&groups), vec!["C++"]);
        assert_eq!(unusable_spellings(&[]), Vec::<String>::new());
    }

    #[test]
    fn unicode_words_match_ignoring_case() {
        let entries = [entry("Ångström", &["ongstrom"])];
        let groups = correct(&[seg("ÅNGSTRÖM and ongstrom")], &entries).unwrap();
        assert_eq!(texts(&groups), vec!["Ångström and Ångström"]);
    }

    #[test]
    fn untouched_segments_keep_their_exact_text() {
        let entries = [entry("Clipy", &["clippy"])];
        let groups = correct(&[seg("  spaced   out "), seg("clippy")], &entries).unwrap();
        assert_eq!(groups[0].text, "  spaced   out ");
        assert_eq!(groups[1].text, "Clipy");
    }

    // --- Sound-alike pass ---

    /// The dictionary the real-transcript check used, with the export-safe
    /// stand-in "Codewright" for a company name.
    fn sample_dictionary() -> Vec<Entry> {
        [
            "Clipy",
            "Codewright",
            "Nemotron",
            "Parakeet",
            "Claude Code",
            "Priyanka Venkataraman",
            "Tauri",
            "SpeechAnalyzer",
            "sherpa onnx",
            "AREC",
            "Cursor",
            "Codex",
            "Wispr Flow",
            "Loom",
            "Nemo",
        ]
        .iter()
        .map(|w| entry(w, &[]))
        .collect()
    }

    /// One sentence through the pass; unchanged text comes back as is.
    fn fix(text: &str, entries: &[Entry]) -> String {
        correct(&[text], entries)
            .map(|groups| groups[0].text.clone())
            .unwrap_or_else(|| text.to_string())
    }

    #[test]
    fn sound_alike_fixes_close_misspellings() {
        let d = sample_dictionary();
        assert_eq!(
            fix("wants the Nemedron transcript", &d),
            "wants the Nemotron transcript"
        );
        assert_eq!(fix("the Nemetron model", &d), "the Nemotron model");
        assert_eq!(fix("Kodewright wants it", &d), "Codewright wants it");
        assert_eq!(fix("Open Cliby and record", &d), "Open Clipy and record");
        assert_eq!(fix("ask Venkoteriman today", &d), "ask Venkataraman today");
        assert_eq!(
            fix("ask Priyanka Venkateryman today", &d),
            "ask Priyanka Venkataraman today"
        );
        assert_eq!(
            fix("paste it into clawed code.", &d),
            "paste it into Claude Code."
        );
        assert_eq!(
            fix("paste it into Klyde code", &d),
            "paste it into Claude Code"
        );
        assert_eq!(fix("inside Sherpa Onks now", &d), "inside sherpa onnx now");
        assert_eq!(fix("Whisper flow learns", &d), "Wispr Flow learns");
        assert_eq!(fix("Whispr Flow learns", &d), "Wispr Flow learns");
    }

    #[test]
    fn sound_alike_joins_and_splits_words() {
        let d = sample_dictionary();
        assert_eq!(
            fix("The speech analyzer engine", &d),
            "The SpeechAnalyzer engine"
        );
        assert_eq!(fix("Whisperflow learns", &d), "Wispr Flow learns");
        assert_eq!(
            fix("the Nema tron transcript", &d),
            "the Nemotron transcript"
        );
        assert_eq!(fix("open claudecode", &d), "open Claude Code");
    }

    #[test]
    fn sound_alike_keeps_punctuation_and_possessives() {
        let d = sample_dictionary();
        assert_eq!(fix("(Nemedron's output),", &d), "(Nemotron's output),");
        assert_eq!(fix("is it Nemedron?", &d), "is it Nemotron?");
    }

    #[test]
    fn sound_alike_leaves_common_words_alone() {
        let d = sample_dictionary();
        // "code" is near "Codex" and "near" is near "Nemo", but both are
        // ordinary words.
        for text in [
            "read the code first",
            "the codes are here",
            "a video codec",
            "two codecs",
            "we are near the end",
            "nearly done",
            "the cloud is up",
            "clip the video",
            "the clips are long",
            "clipping the end",
            "it would be their turn because of that",
        ] {
            assert_eq!(fix(text, &d), text, "{text}");
        }
        // Even a listed word that looks like a typo of a common word does
        // not pull the common word in.
        let odd = [
            entry("Thier", &[]),
            entry("Becuase", &[]),
            entry("Woud", &[]),
        ];
        assert_eq!(
            fix("their house because it would rain", &odd),
            "their house because it would rain"
        );
    }

    #[test]
    fn sound_alike_cursor_only_changes_through_casing() {
        // Without "Cursor" listed, "cursor" never turns into another word.
        let d = [entry("Codex", &[]), entry("Curse", &[])];
        assert_eq!(fix("move the cursor left", &d), "move the cursor left");
        // With it listed, the exact pass gives it the user's casing, and
        // that is the only change.
        let d = [entry("Cursor", &[]), entry("Codex", &[])];
        assert_eq!(fix("move the cursor left", &d), "move the Cursor left");
        // Plurals and other words that merely start with it stay.
        assert_eq!(fix("both cursors, cursory", &d), "both cursors, cursory");
    }

    #[test]
    fn sound_alike_refuses_loose_guesses() {
        let d = sample_dictionary();
        for text in [
            // Short words.
            "the Nem model",
            // First letter and first sound differ.
            "the Lemotron model",
            // Too far in spelling even though it sounds alike.
            "the Tory build",
            "send the Eric file",
            "open Clybee",
            // Plain English words with something close in the dictionary.
            "the cortex",
            "a parquet floor",
            "the loon",
            // An ending makes it another word.
            "two Nemotrons",
            "both Codexes",
            // A short word that starts the target is its own word.
            "nemo",
        ] {
            let fixed = fix(text, &d);
            if text == "nemo" {
                // Exact pass: casing only.
                assert_eq!(fixed, "Nemo");
                continue;
            }
            assert_eq!(fixed, text, "{text}");
        }
    }

    #[test]
    fn sound_alike_leaves_literals_alone() {
        let d = sample_dictionary();
        for text in [
            "nemedron.js",
            "NEMEDRON",
            "nemedron2",
            "@nemedron",
            "`nemedron`",
            "#nemedron",
            "path/nemedron",
            "Nemedrón",
        ] {
            assert_eq!(fix(text, &d), text, "{text}");
        }
    }

    #[test]
    fn sound_alike_abstains_between_two_close_words() {
        // "Nemotrin" is as close to one as to the other.
        let d = [entry("Nemotron", &[]), entry("Nemotrun", &[])];
        assert_eq!(fix("the Nemotrin model", &d), "the Nemotrin model");
    }

    #[test]
    fn sound_alike_abstains_between_targets_with_the_same_letters() {
        let bowl = entry("Super Bowl", &[]);
        let owl = entry("Superb Owl", &[]);
        let both = clean(vec![bowl.clone(), owl.clone()]).unwrap();
        let reversed = clean(vec![owl.clone(), bowl.clone()]).unwrap();
        for d in [&both, &reversed] {
            assert_eq!(fix("the Supurbowl party", d), "the Supurbowl party");
            assert_eq!(fix("the superbowl party", d), "the superbowl party");
            // An exact word settles it: "owl" belongs to one of them only.
            assert_eq!(fix("the supurb owl party", d), "the Superb Owl party");
        }
        // Exact matches still work with both listed.
        assert_eq!(fix("the super bowl party", &both), "the Super Bowl party");
        assert_eq!(fix("a superb owl", &reversed), "a Superb Owl");
        // With one of them listed, it matches.
        let one = [bowl];
        assert_eq!(fix("the Supurbowl party", &one), "the Super Bowl party");
        assert_eq!(fix("the superbowl party", &one), "the Super Bowl party");
        let one = [owl];
        assert_eq!(fix("the Supurbowl party", &one), "the Superb Owl party");
    }

    #[test]
    fn sound_alike_never_runs_across_punctuation() {
        let d = sample_dictionary();
        assert_eq!(fix("clawed, code", &d), "clawed, code");
        assert_eq!(fix("speech. Analyzer", &d), "speech. Analyzer");
    }

    #[test]
    fn sound_alike_merges_across_segments() {
        let d = sample_dictionary();
        let segments = vec![
            seg("paste it into"),
            seg("clawed"),
            seg("code."),
            seg("Done."),
        ];
        let groups = correct(&segments, &d).unwrap();
        assert_eq!(
            texts(&groups),
            vec!["paste it into", "Claude Code.", "Done."]
        );
        assert_eq!((groups[1].first, groups[1].last), (1, 2));
        assert!(!groups[0].changed && groups[1].changed && !groups[2].changed);
        // Untouched segments keep their bytes.
        let segments = vec![seg("  two  spaces "), seg("Nemedron")];
        let groups = correct(&segments, &d).unwrap();
        assert_eq!(groups[0].text, "  two  spaces ");
        assert_eq!(groups[1].text, "Nemotron");
    }

    #[test]
    fn exact_matches_win_over_sound_alikes() {
        // "clippy" is listed for Clipy, so it never becomes a nearer word.
        let d = [entry("Clipy", &["clippy"]), entry("Clippo", &[])];
        assert_eq!(fix("open clippy", &d), "open Clipy");
        // A word that is already a dictionary word is never rewritten into
        // another one.
        let d = [entry("Nemotron", &[]), entry("Nemotrun", &[])];
        assert_eq!(fix("Nemotrun and Nemotron", &d), "Nemotrun and Nemotron");
    }

    #[test]
    fn sound_alike_never_recases_a_word_of_a_longer_entry() {
        // Casing is the exact pass's job, and it only covers whole entries.
        let d = sample_dictionary();
        assert_eq!(
            fix("clipy agents install claude", &d),
            "Clipy agents install claude"
        );
        assert_eq!(fix("the Sherpa guided us", &d), "the Sherpa guided us");
        assert_eq!(fix("venkataraman", &d), "venkataraman");
    }

    #[test]
    fn sound_key_folds_confusable_letters() {
        use sound_alike::sound_key;
        let key = |w: &str| String::from_utf8(sound_key(w.as_bytes())).unwrap();
        assert_eq!(key("clipy"), "KLP");
        assert_eq!(key("cliby"), key("clipy"));
        assert_eq!(key("clippie"), key("clipy"));
        assert_eq!(key("clawed"), "KLT");
        assert_eq!(key("claude"), "KLT");
        assert_eq!(key("nemedron"), key("nemotron"));
        assert_eq!(key("whisper"), key("wispr"));
        assert_eq!(key("onks"), key("onnx"));
        assert_eq!(key("knight"), "NT");
        assert_eq!(key("phone"), "FN");
        assert_eq!(key("eric"), "ARK");
        assert_eq!(key(""), "");
    }

    #[test]
    fn edit_distance_counts_swaps_once() {
        use sound_alike::edit_distance;
        assert_eq!(edit_distance(b"nemotron", b"nemotron", 3), Some(0));
        assert_eq!(edit_distance(b"nemotron", b"nemotorn", 3), Some(1));
        assert_eq!(edit_distance(b"kitten", b"sitting", 3), Some(3));
        assert_eq!(edit_distance(b"kitten", b"sitting", 2), None);
        assert_eq!(edit_distance(b"", b"abc", 3), Some(3));
        assert_eq!(edit_distance(b"abcdef", b"a", 2), None);
    }

    #[test]
    fn common_words_include_simple_endings() {
        use sound_alike::is_common;
        for word in [
            "code", "codes", "coded", "coding", "clipping", "closer", "nearly",
        ] {
            assert!(is_common(word.as_bytes()), "{word}");
        }
        for word in ["nemedron", "cliby", "clawed", "whisper", "onks"] {
            assert!(!is_common(word.as_bytes()), "{word}");
        }
    }

    #[test]
    fn sound_alike_is_fast_on_a_long_transcript() {
        // 200 dictionary words: the sample ones plus made-up product names.
        let mut entries = sample_dictionary();
        let syllables = [
            "ka", "lo", "mi", "ter", "vex", "zu", "ran", "pol", "shi", "dor", "fen", "gri",
        ];
        let mut n = 0usize;
        while entries.len() < MAX_ENTRIES {
            let a = syllables[n % syllables.len()];
            let b = syllables[(n / syllables.len()) % syllables.len()];
            let c = syllables[(n / (syllables.len() * syllables.len())) % syllables.len()];
            let word = format!("{}{b}{c}", a[..1].to_uppercase() + &a[1..]);
            if !entries.iter().any(|e| e.word.eq_ignore_ascii_case(&word)) {
                entries.push(entry(&word, &[]));
            }
            n += 1;
        }
        // 10,000 words of everyday speech, misspelled names and made-up
        // words that are not common and so reach the distance checks.
        let pool = [
            "so",
            "we",
            "opened",
            "Cliby",
            "and",
            "recorded",
            "the",
            "bug",
            "then",
            "pasted",
            "it",
            "into",
            "clawed",
            "code",
            "Nemedron",
            "transcript",
            "before",
            "Friday",
            "Venkoteriman",
            "reviewed",
            "Kalomi",
            "Vexzuran",
            "quarterly",
            "dashboard",
            "migration",
            "speech",
            "analyzer",
            "Sherpa",
            "Onks",
            "Whisperflow",
            "learns",
            "frobnicate",
            "gizmotron",
            "Poldorfen",
            "approximately",
            "cursor",
        ];
        let words: Vec<&str> = (0..10_000)
            .map(|i| pool[(i * 31 + i / 7) % pool.len()])
            .collect();
        let segments: Vec<String> = words.chunks(12).map(|c| c.join(" ")).collect();
        let segment_refs: Vec<&str> = segments.iter().map(String::as_str).collect();

        let started = std::time::Instant::now();
        let groups = correct(&segment_refs, &entries);
        let elapsed = started.elapsed();
        assert!(groups.is_some());
        // Release builds must stay well under 100 ms; debug builds are
        // several times slower, so they only get a sanity bound.
        let budget = if cfg!(debug_assertions) { 2_000 } else { 100 };
        assert!(
            elapsed.as_millis() < budget,
            "sound-alike pass took {elapsed:?} for 10,000 words"
        );
        eprintln!("10,000 words, {} entries: {elapsed:?}", entries.len());
    }
}
