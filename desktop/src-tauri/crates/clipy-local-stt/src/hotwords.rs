//! Turns a word list into sherpa-onnx hotword lines for a NeMo transducer.
//!
//! sherpa-onnx boosts hotwords as token sequences. With its default
//! `modeling_unit`, every space-separated item on a line must already be a
//! token from `tokens.txt`, so each word is split here into the model's own
//! SentencePiece pieces. No `.model` file ships with the export, so this is a
//! greedy longest match over the vocabulary; it reproduces the model's own
//! split for ordinary words, and a slightly different split still boosts the
//! right sounds.

/// Hotword strength. Measured on synthetic speech with the 110M transducer
/// (2026-11-28): 2.0 fixed 20 of 30 listed words with no loss, 2.5 the same
/// with nothing dropped on an 11-minute take, 3.0 dropped about 7% of words
/// on that take, 4.0 inserted listed words where none were said. On 9 real
/// English recordings (2026-11-29) 2.5 took dictionary recall from 76% (the
/// spelling pass alone) to 94%, but boosting can repeat a listed word over
/// non-speech ("Zoom Zoom Zoom"), so the Mac app collapses such runs
/// (`transcription_dictionary::term_runs`) before its spelling pass.
pub const HOTWORDS_SCORE: f32 = 2.5;

/// One hotword line per word, in the model's pieces (`▁Cl ip y`). Words the
/// vocabulary cannot spell are skipped, never sent half-tokenized.
pub fn hotword_lines(words: &[String], tokens_txt: &str) -> Vec<String> {
    let vocab: std::collections::HashSet<&str> = tokens_txt
        .lines()
        .filter_map(|line| line.rsplit_once(' ').map(|(piece, _)| piece))
        .filter(|piece| !piece.is_empty())
        .collect();
    words
        .iter()
        .filter_map(|word| tokenize(word, &vocab))
        .collect()
}

fn tokenize(phrase: &str, vocab: &std::collections::HashSet<&str>) -> Option<String> {
    let mut out: Vec<String> = Vec::new();
    for word in phrase.split_whitespace() {
        let mut rest = word;
        let mut first = true;
        while !rest.is_empty() {
            let boundaries: Vec<usize> = rest
                .char_indices()
                .map(|(i, _)| i)
                .skip(1)
                .chain(std::iter::once(rest.len()))
                .collect();
            let piece = boundaries.iter().rev().find_map(|&end| {
                let candidate = if first {
                    format!("▁{}", &rest[..end])
                } else {
                    rest[..end].to_string()
                };
                vocab
                    .contains(candidate.as_str())
                    .then_some((candidate, end))
            });
            match piece {
                Some((candidate, end)) => {
                    out.push(candidate);
                    rest = &rest[end..];
                }
                // No piece starts with the word marker and these letters:
                // the model can still spell it as a bare "▁" then pieces.
                None if first && vocab.contains("▁") => out.push("▁".to_string()),
                None => return None,
            }
            first = false;
        }
    }
    (!out.is_empty()).then(|| out.join(" "))
}

#[cfg(test)]
mod tests {
    use super::*;

    const TOKENS: &str = "<unk> 0\n▁Cl 1\nip 2\ny 3\n▁C 4\nl 5\n▁code 6\n▁Code 7\n▁s 8\nera 9\n▁ 10\nde 11\nrs 12\no 13\n";

    fn lines(words: &[&str]) -> Vec<String> {
        let words: Vec<String> = words.iter().map(|w| w.to_string()).collect();
        hotword_lines(&words, TOKENS)
    }

    #[test]
    fn splits_into_the_longest_known_pieces() {
        assert_eq!(lines(&["Clipy"]), vec!["▁Cl ip y"]);
        assert_eq!(lines(&["Code sera"]), vec!["▁Code ▁s era"]);
    }

    #[test]
    fn words_the_vocabulary_cannot_spell_are_skipped() {
        assert_eq!(lines(&["Clipy", "Zed", ""]), vec!["▁Cl ip y"]);
    }

    #[test]
    fn falls_back_to_the_bare_word_marker() {
        // "▁Cl" exists but "▁Clo" does not: the rest goes without the marker.
        assert_eq!(lines(&["Clo"]), vec!["▁Cl o"]);
    }

    #[test]
    fn uses_the_standalone_word_marker() {
        // No "▁o" or "▁de": spelled as "▁" then the bare pieces.
        assert_eq!(lines(&["o", "ders"]), vec!["▁ o", "▁ de rs"]);
    }
}
