//! Any OpenAI-compatible `/audio/transcriptions` endpoint: OpenAI
//! (`whisper-1`, `gpt-4o-transcribe`, `gpt-4o-mini-transcribe`), Groq
//! (`whisper-large-v3-turbo`), or a self-hosted server speaking the same API.
//! Models that offer it request `response_format=verbose_json` with segment
//! timestamps; `gpt-4o-*-transcribe` and `gpt-transcribe` only accept
//! `response_format=json` and come back as one segment per piece, trimmed
//! to its speech.

use reqwest::blocking::multipart::Form;
use serde::Deserialize;

use super::http::{client, file_part, request_json};
use super::{
    engine_name, max_sec_for_bytes, run_in_pieces, whole_piece_segment, AudioInput, PieceOutput,
};
use crate::audio::{SAMPLE_RATE, SILENCE_MIN_SEC, SILENCE_NOISE_DB};
use crate::chunking::{trim_to_speech, RelativeSegment, SilenceSpan};
use crate::error::{ProviderError, Result};
use crate::util::join_url;
use crate::Transcript;

pub const OPENAI_BASE_URL: &str = "https://api.openai.com/v1";
pub const OPENAI_DEFAULT_MODEL: &str = "whisper-1";
pub const GROQ_BASE_URL: &str = "https://api.groq.com/openai/v1";
pub const GROQ_DEFAULT_MODEL: &str = "whisper-large-v3-turbo";
/// OpenAI rejects uploads over 25 MB; stay under it with room for the form.
pub const OPENAI_MAX_UPLOAD_BYTES: u64 = 24 * 1024 * 1024;

const PROVIDER: &str = "openai-compatible";

#[derive(Deserialize)]
struct VerboseJson {
    text: Option<String>,
    language: Option<String>,
    segments: Option<Vec<Seg>>,
}

#[derive(Deserialize)]
struct Seg {
    start: f64,
    end: f64,
    text: String,
}

/// OpenAI's `gpt-4o-*-transcribe` and `gpt-transcribe` models reject
/// `verbose_json` and `timestamp_granularities[]`; they only accept `json`
/// and return `{ "text": "..." }` with no `segments` array.
fn supports_verbose_json(model: &str) -> bool {
    let base = model.trim().rsplit('/').next().unwrap_or("");
    let name = base.to_ascii_lowercase();
    let gpt4o_transcribe = name.starts_with("gpt-4o-") && name.contains("-transcribe");
    let gpt_transcribe = name == "gpt-transcribe" || name.starts_with("gpt-transcribe-");
    !(gpt4o_transcribe || gpt_transcribe)
}

/// Leading and trailing silence spans for one 16 kHz 16-bit mono WAV built by
/// `wav_from_pcm`, matching `detect_silences` without allocating a second
/// decoded sample buffer.
fn edge_silences_from_wav(wav: &[u8]) -> Vec<SilenceSpan> {
    const WAV_HEADER: usize = 44;
    if wav.len() <= WAV_HEADER
        || &wav[..4] != b"RIFF"
        || &wav[8..12] != b"WAVE"
        || &wav[36..40] != b"data"
    {
        return Vec::new();
    }
    let pcm = &wav[WAV_HEADER..];
    let total_samples = pcm.len() / 2;
    if total_samples == 0 {
        return Vec::new();
    }
    let threshold = 10f64.powf(SILENCE_NOISE_DB / 20.0) as f32;
    let min_samples = (SILENCE_MIN_SEC * SAMPLE_RATE as f64).ceil().max(1.0) as usize;
    let is_quiet = |idx: usize| -> bool {
        let off = idx * 2;
        let sample = i16::from_le_bytes([pcm[off], pcm[off + 1]]) as f32 / 32768.0;
        sample.abs() < threshold
    };
    let rate = SAMPLE_RATE as f64;
    let mut spans = Vec::new();
    let lead_end = (0..total_samples)
        .find(|&i| !is_quiet(i))
        .unwrap_or(total_samples);
    if lead_end >= min_samples {
        spans.push(SilenceSpan {
            start_sec: 0.0,
            end_sec: lead_end as f64 / rate,
        });
    }
    if lead_end < total_samples {
        let tail_len = (0..total_samples)
            .rev()
            .take_while(|&i| is_quiet(i))
            .count();
        if tail_len >= min_samples {
            let tail_start = total_samples - tail_len;
            spans.push(SilenceSpan {
                start_sec: tail_start as f64 / rate,
                end_sec: total_samples as f64 / rate,
            });
        }
    }
    spans
}

fn trim_whole_piece(text: &str, dur_sec: f64, silences: &[SilenceSpan]) -> Vec<RelativeSegment> {
    let mut segments = whole_piece_segment(text, dur_sec);
    if let Some(seg) = segments.first_mut() {
        let (start, end) = trim_to_speech(silences, seg.start, seg.end);
        seg.start = start;
        seg.end = end.max(start);
    }
    segments
}

pub(crate) fn transcribe(
    input: &AudioInput,
    base_url: &str,
    api_key: &str,
    model: &str,
    max_upload_bytes: Option<u64>,
) -> Result<Transcript> {
    let max_sec = max_sec_for_bytes(max_upload_bytes.unwrap_or(OPENAI_MAX_UPLOAD_BYTES));
    let target_sec = 600f64.min((max_sec * 0.8).floor());
    let url = join_url(base_url, "audio/transcriptions");
    let http = client()?;
    let verbose = supports_verbose_json(model);
    let response_format = if verbose { "verbose_json" } else { "json" };
    let (segments, language, gaps) = run_in_pieces(input, target_sec, max_sec, |wav, dur_sec| {
        let silences = edge_silences_from_wav(&wav);
        let mut form = Form::new()
            .part(
                "file",
                file_part(wav, "audio.wav", "audio/wav", input.cancel)?,
            )
            .text("model", model.to_string())
            .text("response_format", response_format);
        if verbose {
            form = form.text("timestamp_granularities[]", "segment");
        }
        let mut req = http.post(&url).multipart(form);
        if !api_key.is_empty() {
            req = req.bearer_auth(api_key);
        }
        let raw = request_json(PROVIDER, req, input.cancel)?;
        let parsed: VerboseJson = serde_json::from_value(raw).map_err(|_| {
            ProviderError::new(PROVIDER, Some(200), Some("unexpected answer shape"))
        })?;
        let segments = match parsed.segments {
            Some(segs) if !segs.is_empty() => segs
                .into_iter()
                .map(|s| RelativeSegment {
                    start: s.start,
                    end: s.end,
                    text: s.text,
                })
                .collect(),
            _ => trim_whole_piece(parsed.text.as_deref().unwrap_or(""), dur_sec, &silences),
        };
        Ok(PieceOutput {
            segments,
            language: parsed.language,
        })
    })?;
    Ok(Transcript {
        segments,
        engine: engine_name(PROVIDER, Some(model)),
        language,
        gaps,
    })
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;
    use crate::audio::{detect_silences, duration_sec, wav_from_pcm};
    use crate::test_server::{Reply, TestServer};
    use crate::{transcribe_with_provider, CancelToken, ProviderConfig, Segment};

    fn tone(total_sec: f64, quiet: &[(f64, f64)]) -> Vec<f32> {
        let n = (total_sec * SAMPLE_RATE as f64) as usize;
        (0..n)
            .map(|i| {
                let t = i as f64 / SAMPLE_RATE as f64;
                if quiet.iter().any(|(a, b)| t >= *a && t < *b) {
                    0.0
                } else if i % 2 == 0 {
                    0.4
                } else {
                    -0.4
                }
            })
            .collect()
    }

    #[test]
    fn gpt4o_transcribe_models_skip_verbose_json_while_whisper_keeps_it() {
        for json_only in [
            "gpt-4o-transcribe",
            "gpt-4o-mini-transcribe",
            "gpt-4o-transcribe-2025-03-20",
            "gpt-4o-mini-transcribe-2025-12-15",
            "gpt-transcribe",
            "openai/gpt-4o-transcribe",
        ] {
            assert!(!supports_verbose_json(json_only), "{json_only}");
        }
        for verbose in [
            "whisper-1",
            "whisper-large-v3-turbo",
            "whisper-large-v3",
            "distil-whisper-large-v3-en",
        ] {
            assert!(supports_verbose_json(verbose), "{verbose}");
        }
    }

    #[test]
    fn gpt4o_transcribe_sends_json_without_granularity_and_trims_to_speech() {
        let server = TestServer::start(|req| {
            let body = req.body_text();
            if body.contains("gpt-4o-")
                && (body.contains("verbose_json") || body.contains("timestamp_granularities[]"))
            {
                return Reply::json(400, json!({ "error": { "message": "unsupported format" } }));
            }
            Reply::json(200, json!({ "text": "  spoken inside silences  " }))
        });
        let pcm = tone(4.0, &[(0.0, 0.8), (2.6, 4.0)]);
        for model in ["gpt-4o-transcribe", "gpt-4o-mini-transcribe"] {
            let transcript = transcribe_with_provider(
                &pcm,
                &ProviderConfig::OpenAiCompatible {
                    base_url: server.base(),
                    api_key: "sk-test".into(),
                    model: model.into(),
                },
                &CancelToken::new(),
            )
            .unwrap();
            assert_eq!(
                transcript.segments,
                vec![Segment {
                    start_ms: 800,
                    end_ms: 2600,
                    text: "spoken inside silences".into(),
                }]
            );
            assert_eq!(transcript.language, None);
        }
        let reqs = server.requests();
        assert_eq!(reqs.len(), 2);
        for req in &reqs {
            let body = req.body_text();
            assert!(body.contains("name=\"response_format\"\r\n\r\njson\r\n"));
            assert!(!body.contains("verbose_json"));
            assert!(!body.contains("timestamp_granularities[]"));
        }
    }

    #[test]
    fn edge_silences_trim_matches_detect_silences_across_shapes() {
        for pcm in [
            tone(3.0, &[(0.0, 0.6), (2.2, 3.0)]),
            tone(2.0, &[(0.0, 2.0)]),
            tone(1.5, &[]),
            tone(0.2, &[(0.0, 0.2)]),
        ] {
            let wav = wav_from_pcm(&pcm, SAMPLE_RATE);
            let dur = duration_sec(&pcm);
            let expected = trim_to_speech(
                &detect_silences(&pcm, SILENCE_NOISE_DB, SILENCE_MIN_SEC),
                0.0,
                dur,
            );
            let actual = trim_to_speech(&edge_silences_from_wav(&wav), 0.0, dur);
            assert_eq!(actual, expected);
        }
    }
}
