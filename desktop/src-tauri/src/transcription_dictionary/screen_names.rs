//! Names from your screen: the rules, with no Tauri, serde or platform code
//! in them so they can be tested anywhere.
//!
//! When the setting is on, a Local take starts by reading the frontmost
//! window that is not Clipy's (one still, Vision text recognition, then
//! NaturalLanguage's name tagger; see `screen_names.m`). What comes back is a
//! raw list of people, organisations and places, repeats included. These
//! rules decide which of them are worth using, and how they join the saved
//! dictionary for that one take:
//! - `pick` drops what is not a plausible name (single letters, anything
//!   with a digit, very common words, UI shouting) and ranks the rest by how
//!   often they appeared.
//! - `contextual_strings` puts them after the saved words for Apple Speech,
//!   capped at Apple's 100.
//! - `spelling_entries` turns them into casing-only entries for the second
//!   spelling pass, minus anything that would fight a saved word.
//!
//! Saved words always win: a screen name that matches a saved word, one of
//! its "sounds like" spellings, or any word inside either, is dropped.
//! Nothing here is stored; the caller keeps the result in memory for the
//! take and forgets it when processing ends.

use std::collections::HashMap;

use super::rules::{self, Entry};

/// Most names one take adds, after ranking. Enough for a busy chat or a
/// document's people and companies, small enough that a wrong one is rare.
pub const MAX_SCREEN_NAMES: usize = 40;
/// A "name" longer than this is a run of tagged words, not a name.
pub const MAX_NAME_WORDS: usize = 4;
/// Shortest name kept, in characters. Drops stray letters.
pub const MIN_CHARS: usize = 2;
/// An all-capitals word longer than this is a heading or a button ("SETTINGS",
/// "DOWNLOAD"), not an acronym; recasing speech to it would shout.
pub const MAX_ACRONYM_LETTERS: usize = 5;

/// Lowercase words too common to teach a casing for: when one of these is
/// tagged on its own, recasing every spoken "apple" or "notes" to the
/// screen's capital would be wrong far more often than right. Everyday
/// English, words that are also brands or places often enough to be tagged,
/// the menu and toolbar words every window shows, and days and months
/// (tagged as names in headers, spoken in lowercase).
const COMMON_WORDS: &str = "\
    a about after again all also an and any are as at back \
    be because been before best big but by can come could day \
    do even every first for from get give go good great has \
    have he her here him his how i if in into is it its \
    just know last like little long look make man many me \
    more most my new no not now of old on one only or \
    other our out over people please right say see she so \
    some take than thanks that the their them then there these \
    they thing think this time to two up us use very want \
    way we well what when which who will with work would \
    year yes you your \
    amazon apple bank bing chrome city code east face finder \
    gap go home mail maps messages music news north notes \
    office orange photos safari shell south square state street \
    target west word \
    about account add all archive bookmarks cancel chat close \
    copy cut delete done download edit file files find format \
    help history inbox insert library login menu more open paste \
    preferences profile redo reply save search send settings share \
    sign tab tools undo untitled view window \
    monday tuesday wednesday thursday friday saturday sunday today \
    yesterday tomorrow january february march april may june july \
    august september october november december
";

fn is_common(word_lower: &str) -> bool {
    COMMON_WORDS.split_whitespace().any(|w| w == word_lower)
}

/// Strips what OCR and the tagger leave around a name: surrounding
/// punctuation, a trailing possessive, extra whitespace. Inner punctuation
/// stays ("O'Brien", "Node.js").
fn tidy(raw: &str) -> String {
    let words: Vec<&str> = raw.split_whitespace().collect();
    let joined = words.join(" ");
    let trimmed = joined.trim_matches(|c: char| !c.is_alphanumeric());
    let mut out = trimmed.to_string();
    for suffix in ["'s", "’s", "'S", "’S"] {
        if out.chars().count() > suffix.chars().count() + 1 && out.ends_with(suffix) {
            out.truncate(out.len() - suffix.len());
            break;
        }
    }
    out
}

/// The tidied name when it is worth using for a take, otherwise `None`.
pub fn accept(raw: &str) -> Option<String> {
    let name = tidy(raw);
    let chars = name.chars().count();
    if !(MIN_CHARS..=rules::MAX_CHARS).contains(&chars) {
        return None;
    }
    if name.chars().any(|c| c.is_control() || c.is_numeric()) {
        return None;
    }
    let words: Vec<&str> = name.split(' ').collect();
    if words.len() > MAX_NAME_WORDS {
        return None;
    }
    // Every word carries a letter: "Jane - Doe" is two names glued by OCR.
    if !words.iter().all(|w| w.chars().any(char::is_alphabetic)) {
        return None;
    }
    // A cased name starts with a capital; a tagged lowercase word is far
    // more likely a false positive. Scripts without case pass.
    if let Some(first) = name.chars().find(|c| c.is_alphabetic()) {
        if first.is_lowercase() {
            return None;
        }
    }
    let letters: Vec<char> = name.chars().filter(|c| c.is_alphabetic()).collect();
    let cased = letters.iter().any(|c| c.is_uppercase() || c.is_lowercase());
    if cased && letters.len() > MAX_ACRONYM_LETTERS && letters.iter().all(|c| !c.is_lowercase()) {
        return None;
    }
    let lower = name.to_lowercase();
    if lower.split(' ').all(is_common) {
        return None;
    }
    Some(name)
}

/// The names worth using from one capture: accepted, merged ignoring case
/// (the first spelling seen wins), most frequent first, then reading order,
/// at most `MAX_SCREEN_NAMES`.
pub fn pick(raw: &[String]) -> Vec<String> {
    // key → (first spelling, count, first position)
    let mut seen: HashMap<String, (String, usize, usize)> = HashMap::new();
    for (position, value) in raw.iter().enumerate() {
        let Some(name) = accept(value) else { continue };
        seen.entry(name.to_lowercase())
            .and_modify(|entry| entry.1 += 1)
            .or_insert((name, 1, position));
    }
    let mut ranked: Vec<(String, usize, usize)> = seen.into_values().collect();
    ranked.sort_by(|a, b| b.1.cmp(&a.1).then(a.2.cmp(&b.2)));
    ranked
        .into_iter()
        .take(MAX_SCREEN_NAMES)
        .map(|(name, _, _)| name)
        .collect()
}

/// Every lowercase word in the saved dictionary, words and spellings alike.
fn saved_words(saved: &[Entry]) -> Vec<String> {
    saved
        .iter()
        .flat_map(|entry| std::iter::once(&entry.word).chain(entry.sounds_like.iter()))
        .flat_map(|value| value.split_whitespace())
        .map(|word| {
            word.trim_matches(|c: char| !c.is_alphanumeric())
                .to_lowercase()
        })
        .filter(|word| !word.is_empty())
        .collect()
}

/// The screen names that do not touch the saved dictionary: none of their
/// words may appear in a saved word or spelling, so a saved word's casing or
/// replacement can never be undone or split by a name from the screen.
fn clear_of_saved<'a>(saved: &[Entry], screen: &'a [String]) -> Vec<&'a String> {
    let taken = saved_words(saved);
    screen
        .iter()
        .filter(|name| {
            !name
                .split_whitespace()
                .map(|w| {
                    w.trim_matches(|c: char| !c.is_alphanumeric())
                        .to_lowercase()
                })
                .any(|w| taken.contains(&w))
        })
        .collect()
}

/// What Apple Speech gets for this take: the saved words first, exactly as
/// `rules::contextual_strings` gives them, then the screen names that do not
/// touch them, at most `rules::MAX_CONTEXT_STRINGS` in all.
pub fn contextual_strings(saved: &[Entry], screen: &[String]) -> Vec<String> {
    let mut out = rules::contextual_strings(saved);
    for name in clear_of_saved(saved, screen) {
        if out.len() >= rules::MAX_CONTEXT_STRINGS {
            break;
        }
        if !out.iter().any(|w| w.to_lowercase() == name.to_lowercase()) {
            out.push(name.clone());
        }
    }
    out
}

/// Casing-only entries for this take's second spelling pass: a screen name
/// spoken in another case is written the way the screen showed it. No
/// "sounds like" spellings: the screen says how a name is written, not how
/// it is misheard.
pub fn spelling_entries(saved: &[Entry], screen: &[String]) -> Vec<Entry> {
    let mut out: Vec<Entry> = Vec::new();
    for name in clear_of_saved(saved, screen) {
        if out
            .iter()
            .any(|e| e.word.to_lowercase() == name.to_lowercase())
        {
            continue;
        }
        out.push(Entry {
            word: name.clone(),
            sounds_like: Vec::new(),
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn s(values: &[&str]) -> Vec<String> {
        values.iter().map(|v| v.to_string()).collect()
    }

    fn entry(word: &str, aliases: &[&str]) -> Entry {
        Entry {
            word: word.into(),
            sounds_like: aliases.iter().map(|a| a.to_string()).collect(),
        }
    }

    #[test]
    fn plausible_names_are_kept_and_tidied() {
        assert_eq!(accept("Priya Raman").as_deref(), Some("Priya Raman"));
        assert_eq!(accept("  “Acmesera”, ").as_deref(), Some("Acmesera"));
        assert_eq!(accept("Priya's").as_deref(), Some("Priya"));
        assert_eq!(accept("O'Brien").as_deref(), Some("O'Brien"));
        assert_eq!(accept("San\n Francisco").as_deref(), Some("San Francisco"));
        assert_eq!(accept("NASA").as_deref(), Some("NASA"));
        assert_eq!(accept("Ångström").as_deref(), Some("Ångström"));
        // Scripts without case pass the capital check.
        assert_eq!(accept("東京").as_deref(), Some("東京"));
    }

    #[test]
    fn letters_numbers_and_long_runs_are_dropped() {
        assert_eq!(accept("J"), None);
        assert_eq!(accept("J."), None);
        assert_eq!(accept(""), None);
        assert_eq!(accept("Area 51"), None);
        assert_eq!(accept("R2D2"), None);
        assert_eq!(accept("Jane - Doe"), None);
        assert_eq!(accept("Alpha Beta Gamma Delta Epsilon"), None);
        assert_eq!(accept(&format!("A{}", "b".repeat(rules::MAX_CHARS))), None);
        assert_eq!(accept("tab\u{7}name"), None);
    }

    #[test]
    fn common_words_lowercase_tags_and_shouting_are_dropped() {
        assert_eq!(accept("Apple"), None);
        assert_eq!(accept("Settings"), None);
        assert_eq!(accept("Monday"), None);
        assert_eq!(accept("New Window"), None);
        // One uncommon word is enough.
        assert_eq!(accept("New York").as_deref(), Some("New York"));
        assert_eq!(accept("jane"), None);
        assert_eq!(accept("DOWNLOADS"), None);
    }

    #[test]
    fn pick_merges_case_ranks_by_count_and_caps() {
        let raw = s(&[
            "Priya",
            "Acme Corp",
            "Settings",
            "Acme corp",
            "Lagos",
            "ACME CORP",
            "Priya",
            "Lagos",
            "Lagos",
        ]);
        // Lagos three times; Acme Corp and Priya twice each (the all-caps
        // spelling is dropped as shouting), so reading order breaks that tie.
        assert_eq!(pick(&raw), s(&["Lagos", "Priya", "Acme Corp"]));

        let many: Vec<String> = (b'a'..=b'z')
            .flat_map(|a| (b'a'..=b'c').map(move |b| format!("Name{}{}", a as char, b as char)))
            .collect();
        assert!(many.len() > MAX_SCREEN_NAMES);
        assert_eq!(pick(&many).len(), MAX_SCREEN_NAMES);
        assert_eq!(pick(&many)[0], "Nameaa");
    }

    #[test]
    fn saved_words_come_first_and_win() {
        let saved = vec![
            entry("Acmesera", &["acme sera"]),
            entry("Claude Code", &[]),
        ];
        let screen = s(&["Priya", "ACMESERA", "Sera Labs", "Claude", "Lagos"]);
        // ACMESERA is a saved word, "Sera Labs" shares a word with a saved
        // spelling, "Claude" with a saved word.
        assert_eq!(
            contextual_strings(&saved, &screen),
            s(&["Acmesera", "Claude Code", "Priya", "Lagos"])
        );
        let entries = spelling_entries(&saved, &screen);
        assert_eq!(entries, vec![entry("Priya", &[]), entry("Lagos", &[])]);
    }

    #[test]
    fn apple_gets_at_most_one_hundred() {
        let saved: Vec<Entry> = (0..95).map(|i| entry(&format!("Saved{i}"), &[])).collect();
        let screen: Vec<String> = (0..20).map(|i| format!("Screen{i}")).collect();
        let strings = contextual_strings(&saved, &screen);
        assert_eq!(strings.len(), rules::MAX_CONTEXT_STRINGS);
        assert_eq!(strings[0], "Saved0");
        assert_eq!(strings[94], "Saved94");
        assert_eq!(strings[95], "Screen0");
        // A full saved list leaves no room at all.
        let full: Vec<Entry> = (0..150).map(|i| entry(&format!("Saved{i}"), &[])).collect();
        assert!(contextual_strings(&full, &screen)
            .iter()
            .all(|w| w.starts_with("Saved")));
        // The spelling pass still gets every screen name.
        assert_eq!(spelling_entries(&full, &screen).len(), 20);
    }

    #[test]
    fn no_screen_names_changes_nothing() {
        let saved = vec![entry("Clipy", &["clippy"])];
        assert_eq!(
            contextual_strings(&saved, &[]),
            rules::contextual_strings(&saved)
        );
        assert!(spelling_entries(&saved, &[]).is_empty());
    }

    #[test]
    fn spelling_entries_recase_spoken_names() {
        let entries = spelling_entries(&[], &s(&["Priya Raman", "Lagos"]));
        let groups =
            rules::correct(&["ask priya raman about", "the lagos office"], &entries).unwrap();
        let texts: Vec<&str> = groups.iter().map(|g| g.text.as_str()).collect();
        assert_eq!(texts, vec!["ask Priya Raman about", "the Lagos office"]);
        // And they pass the dictionary's own validation.
        assert!(rules::clean(entries).is_ok());
    }
}
