//! Collapses a dictionary word repeated three or more times in a row into
//! one ("Zoom Zoom Zoom" becomes "Zoom"). Pure std, so it is tested
//! anywhere: `rustc --edition 2021 --test term_runs.rs`.
//!
//! Why: an engine that is pushed towards the dictionary's words while it
//! decodes (sherpa-onnx hotwords on `english-words`, FluidAudio vocabulary
//! boosting on Parakeet English) can write a listed word over and over where
//! nothing was said. The 2026-11-29 benchmark (9 English recordings) caught
//! "Claude" written 14 times over keyboard noise, and "Zoom Zoom Zoom" with
//! a careless list. People rarely say the same name three times running, so
//! a run of three or more becomes one; two in a row is left alone.
//!
//! It runs on a transcript only when the engine was given the words, before
//! the spelling pass, so it sees the engine's own output. Matching is whole
//! words, ignoring case and the punctuation around a word; a word with
//! punctuation at its edges ("C++") is never matched. A run can cross
//! segment boundaries. Segments that lose nothing keep their text byte for
//! byte; a segment left with no text is the caller's to drop.

/// A run this long or longer becomes one occurrence.
pub const MIN_RUN: usize = 3;

/// A word with the punctuation around it removed, lowercased; empty for a
/// token that is only punctuation ("-", "...").
fn core(token: &str) -> String {
    token
        .trim_matches(|c: char| !c.is_alphanumeric())
        .to_lowercase()
}

/// The punctuation after a token's last letter or digit.
fn trailing(token: &str) -> &str {
    let end = token
        .char_indices()
        .rev()
        .find(|(_, c)| c.is_alphanumeric())
        .map_or(0, |(i, c)| i + c.len_utf8());
    &token[end..]
}

/// A term as lowercase words, or `None` when it is empty or a word has
/// punctuation at its edges.
fn term_words(term: &str) -> Option<Vec<String>> {
    let words: Vec<String> = term
        .split_whitespace()
        .map(|w| {
            let c = core(w);
            (!c.is_empty() && c == w.to_lowercase()).then_some(c)
        })
        .collect::<Option<Vec<_>>>()?;
    (!words.is_empty()).then_some(words)
}

struct Token {
    segment: usize,
    text: String,
    core: String,
}

/// Where `term` matches `tokens` at `at`, skipping punctuation-only tokens
/// between its words: the index after the match.
fn match_at(tokens: &[Token], at: usize, term: &[String]) -> Option<usize> {
    let mut i = at;
    for (n, word) in term.iter().enumerate() {
        if n > 0 {
            while tokens.get(i).is_some_and(|t| t.core.is_empty()) {
                i += 1;
            }
        }
        if tokens.get(i)?.core != *word {
            return None;
        }
        i += 1;
    }
    Some(i)
}

/// Collapses runs of [`MIN_RUN`] or more consecutive occurrences of the same
/// term in `texts` (a transcript's segment texts, in order) into the first
/// occurrence, which keeps the punctuation that ended the run. Returns how
/// many occurrences were removed.
pub fn collapse_term_runs(texts: &mut [String], terms: &[String]) -> usize {
    let mut terms: Vec<Vec<String>> = terms.iter().filter_map(|t| term_words(t)).collect();
    if terms.is_empty() {
        return 0;
    }
    // Longest first, so "Claude Code" wins over "Claude" where both match
    // (then alphabetical, which puts repeats side by side for `dedup`).
    terms.sort_by(|a, b| b.len().cmp(&a.len()).then_with(|| a.cmp(b)));
    terms.dedup();

    let tokens: Vec<Token> = texts
        .iter()
        .enumerate()
        .flat_map(|(segment, text)| {
            text.split_whitespace().map(move |t| Token {
                segment,
                text: t.to_string(),
                core: core(t),
            })
        })
        .collect();

    let mut remove = vec![false; tokens.len()];
    let mut replace: Vec<Option<String>> = vec![None; tokens.len()];
    let mut removed = 0;
    let mut i = 0;
    while i < tokens.len() {
        if tokens[i].core.is_empty() {
            i += 1;
            continue;
        }
        let Some((term, first_end)) = terms
            .iter()
            .find_map(|term| match_at(&tokens, i, term).map(|end| (term, end)))
        else {
            i += 1;
            continue;
        };
        // Further occurrences of the same term, with only punctuation-only
        // tokens between them.
        let mut ends = vec![first_end];
        loop {
            let mut next = *ends.last().unwrap();
            while tokens.get(next).is_some_and(|t| t.core.is_empty()) {
                next += 1;
            }
            match match_at(&tokens, next, term) {
                Some(end) => ends.push(end),
                None => break,
            }
        }
        let run_end = *ends.last().unwrap();
        if ends.len() >= MIN_RUN {
            for flag in &mut remove[first_end..run_end] {
                *flag = true;
            }
            let kept = first_end - 1;
            let mut text = tokens[kept].text.clone();
            text.truncate(text.len() - trailing(&text).len());
            text.push_str(trailing(&tokens[run_end - 1].text));
            replace[kept] = Some(text);
            removed += ends.len() - 1;
        }
        i = run_end;
    }
    if removed == 0 {
        return 0;
    }

    let mut changed = vec![false; texts.len()];
    let mut rebuilt: Vec<Vec<String>> = vec![Vec::new(); texts.len()];
    for (n, token) in tokens.into_iter().enumerate() {
        if remove[n] {
            changed[token.segment] = true;
            continue;
        }
        match replace[n].take() {
            Some(text) => {
                changed[token.segment] |= text != token.text;
                rebuilt[token.segment].push(text);
            }
            None => rebuilt[token.segment].push(token.text),
        }
    }
    for (segment, text) in texts.iter_mut().enumerate() {
        if changed[segment] {
            *text = rebuilt[segment].join(" ");
        }
    }
    removed
}

#[cfg(test)]
mod tests {
    use super::*;

    fn run(texts: &[&str], terms: &[&str]) -> (Vec<String>, usize) {
        let mut texts: Vec<String> = texts.iter().map(|t| t.to_string()).collect();
        let terms: Vec<String> = terms.iter().map(|t| t.to_string()).collect();
        let removed = collapse_term_runs(&mut texts, &terms);
        (texts, removed)
    }

    #[test]
    fn three_or_more_in_a_row_become_one() {
        assert_eq!(
            run(&["We met on Zoom Zoom Zoom yesterday."], &["Zoom"]),
            (vec!["We met on Zoom yesterday.".to_string()], 2)
        );
        let fourteen = vec!["Claude"; 14].join(" ");
        assert_eq!(
            run(&[&fourteen], &["Claude"]),
            (vec!["Claude".to_string()], 13)
        );
    }

    #[test]
    fn two_in_a_row_and_other_words_are_left_alone() {
        let (texts, removed) = run(&["Zoom Zoom, then Zoom again."], &["Zoom"]);
        assert_eq!(removed, 0);
        assert_eq!(texts, ["Zoom Zoom, then Zoom again."]);
        let (texts, removed) = run(&["no no no, not that."], &["Zoom"]);
        assert_eq!(removed, 0);
        assert_eq!(texts, ["no no no, not that."]);
    }

    #[test]
    fn case_and_punctuation_around_words_are_ignored() {
        assert_eq!(
            run(&["Ask claude, Claude, CLAUDE. Then stop."], &["Claude"]),
            (vec!["Ask claude. Then stop.".to_string()], 2)
        );
        assert_eq!(
            run(&["Zoom - Zoom - Zoom!"], &["Zoom"]),
            (vec!["Zoom!".to_string()], 2)
        );
    }

    #[test]
    fn multi_word_terms_and_the_longest_match() {
        assert_eq!(
            run(
                &["Open Claude Code Claude Code Claude Code now"],
                &["Claude", "Claude Code"]
            ),
            (vec!["Open Claude Code now".to_string()], 2)
        );
        // "Claude Claude Claude Code": the run of "Claude" collapses and the
        // "Code" after it stays.
        assert_eq!(
            run(
                &["Claude Claude Claude Code works"],
                &["Claude", "Claude Code"]
            ),
            (vec!["Claude Code works".to_string()], 2)
        );
    }

    #[test]
    fn a_run_across_segments_collapses_and_empties_later_ones() {
        let (texts, removed) = run(&["Open Clipy", "Clipy Clipy.", "and record."], &["Clipy"]);
        assert_eq!(removed, 2);
        assert_eq!(texts, ["Open Clipy.", "", "and record."]);
    }

    #[test]
    fn untouched_segments_keep_their_text_byte_for_byte() {
        let (texts, removed) = run(&["  odd   spacing  stays ", "Zoom Zoom Zoom"], &["Zoom"]);
        assert_eq!(removed, 2);
        assert_eq!(texts, ["  odd   spacing  stays ", "Zoom"]);
    }

    #[test]
    fn words_with_punctuation_at_the_edges_and_empty_lists_are_ignored() {
        let (texts, removed) = run(&["C C C++ C++ C++"], &["C++", "", "  "]);
        assert_eq!(removed, 0);
        assert_eq!(texts, ["C C C++ C++ C++"]);
        let (_, removed) = run(&["Zoom Zoom Zoom"], &[]);
        assert_eq!(removed, 0);
    }

    #[test]
    fn inner_punctuation_terms_match() {
        assert_eq!(
            run(&["Use Node.js Node.js Node.js, please"], &["Node.js"]),
            (vec!["Use Node.js, please".to_string()], 2)
        );
    }

    #[test]
    fn separate_runs_collapse_separately() {
        assert_eq!(
            run(
                &["Zoom Zoom Zoom and Bing Bing Bing Bing ok"],
                &["Zoom", "Bing"]
            ),
            (vec!["Zoom and Bing ok".to_string()], 5)
        );
    }
}
