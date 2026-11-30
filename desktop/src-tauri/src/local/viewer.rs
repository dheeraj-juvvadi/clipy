//! The AREC viewer: a document-sized window that shows a local recording
//! (video, moments, transcript) straight from its folder. Opened from the
//! panel, from a `clipy://local/<id>` link, or by opening the `.arec` file.

use anyhow::{bail, Context, Result};
use clipy_local_edition::transcript::NO_SPEECH_GAP;
use serde::Serialize;
use serde_json::Value;
use std::path::{Path, PathBuf};
use tauri::{AppHandle, Manager, Runtime, WebviewUrl, WebviewWindowBuilder};

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptSegmentDto {
    start_ms: u64,
    end_ms: u64,
    text: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct FrameDto {
    timestamp_ms: u64,
    frame_time_ms: u64,
    reason: String,
    path: PathBuf,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LocalRecordingDto {
    id: String,
    directory: PathBuf,
    video_path: PathBuf,
    arec_path: PathBuf,
    duration_ms: u64,
    recorded_at_ms: u64,
    stage: String,
    message: String,
    title: Option<String>,
    segments: Vec<TranscriptSegmentDto>,
    transcript_gaps: Vec<String>,
    frames: Vec<FrameDto>,
    click_count: usize,
}

pub(super) fn read_json(path: &Path) -> Value {
    std::fs::read(path)
        .ok()
        .and_then(|bytes| serde_json::from_slice(&bytes).ok())
        .unwrap_or(Value::Null)
}

/// When a recording was made: `createdAtMs` from its `metadata.json`, set
/// once when the capture stops. `updated_at_ms` changes with every
/// processing stage, so it is only the fallback for a recording without one.
pub(super) fn recorded_at_ms(metadata: &Value, updated_at_ms: u64) -> u64 {
    metadata["createdAtMs"]
        .as_u64()
        .filter(|&ms| ms > 0)
        .unwrap_or(updated_at_ms)
}

pub fn read<R: Runtime>(app: &AppHandle<R>, id: &str) -> Result<LocalRecordingDto> {
    let dir = super::directory(app, id)?;
    read_in_dir(&dir, id)
}

pub(crate) fn read_in_dir(dir: &Path, id: &str) -> Result<LocalRecordingDto> {
    let status = read_json(&dir.join("status.json"));
    if status.is_null() {
        bail!("Recording not found");
    }
    let metadata = read_json(&dir.join("metadata.json"));
    let transcript = read_json(&dir.join("transcript.json"));
    let interactions = read_json(&dir.join("recording.cursor.json"));
    let segments = transcript["segments"]
        .as_array()
        .into_iter()
        .flatten()
        .map(|s| TranscriptSegmentDto {
            start_ms: s["startMs"].as_u64().unwrap_or(0),
            end_ms: s["endMs"].as_u64().unwrap_or(0),
            text: s["text"].as_str().unwrap_or("").to_string(),
        })
        .collect();
    let transcript_gaps = transcript["gaps"]
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(Value::as_str)
        // Keep the localized empty state when the recognizer found no speech.
        .filter(|gap| !gap.trim().is_empty() && *gap != NO_SPEECH_GAP)
        .map(|gap| gap.replace(super::LEGACY_NO_SPEECH_GAP, super::NO_SPEECH_GAP))
        .collect();
    let frames = read_json(&dir.join("frames.json"))
        .as_array()
        .into_iter()
        .flatten()
        .filter_map(|f| {
            let requested = f["timestampMs"].as_u64()?;
            Some(FrameDto {
                timestamp_ms: requested,
                frame_time_ms: f["frameTimeMs"].as_f64().unwrap_or(requested as f64).round() as u64,
                reason: f["reason"].as_str().unwrap_or("").to_string(),
                path: dir.join(f["frame"].as_str()?),
            })
        })
        .collect();
    let click_count = interactions["events"]
        .as_array()
        .map(|events| events.iter().filter(|e| e["kind"] == "down").count())
        .unwrap_or(0);
    let title = super::normalized_title(dir);
    Ok(LocalRecordingDto {
        id: id.to_string(),
        video_path: dir.join("recording.mp4"),
        arec_path: dir.join("recording.arec"),
        directory: dir.to_path_buf(),
        duration_ms: metadata["duration_ms"].as_u64().unwrap_or(0),
        recorded_at_ms: recorded_at_ms(&metadata, status["updated_at_ms"].as_u64().unwrap_or(0)),
        stage: status["stage"].as_str().unwrap_or("").to_string(),
        message: status["message"].as_str().unwrap_or("").to_string(),
        title,
        segments,
        transcript_gaps,
        frames,
        click_count,
    })
}

pub fn show<R: Runtime>(app: &AppHandle<R>, id: &str) -> Result<()> {
    open_window(app, id, false)
}

/// Opened by the app itself when processing finished, rather than by the
/// user. The viewer offers to stop doing that only on this path — the same
/// strip on a window the user asked for would be offering to turn off
/// something they did not experience.
pub fn show_automatically<R: Runtime>(app: &AppHandle<R>, id: &str) -> Result<()> {
    open_window(app, id, true)
}

fn open_window<R: Runtime>(app: &AppHandle<R>, id: &str, automatic: bool) -> Result<()> {
    // Validates the id and confirms the folder exists before a window opens.
    read(app, id)?;
    let label = format!("viewer-{id}");
    if let Some(window) = app.get_webview_window(&label) {
        window.show()?;
        window.unminimize().ok();
        window.set_focus()?;
        return Ok(());
    }
    let auto = if automatic { "&auto=1" } else { "" };
    let window = WebviewWindowBuilder::new(
        app,
        &label,
        WebviewUrl::App(format!("index.html#viewer?id={id}{auto}").into()),
    )
    .title(crate::i18n::t("windowTitles.localRecording"))
    .inner_size(1200.0, 780.0)
    .min_inner_size(900.0, 600.0)
    .center()
    .build()
    .context("open viewer window")?;
    window.set_focus().ok();
    Ok(())
}

/// A path handed over by Finder: the `.arec` itself, any file in the
/// recording folder, or the folder. Anything outside the recordings root is
/// refused, so an arbitrary dropped file can never open a window.
pub fn show_path<R: Runtime>(app: &AppHandle<R>, path: &Path) -> Result<()> {
    let root = super::root(app)?.canonicalize().context("recordings folder")?;
    let path = path.canonicalize().context("recording path")?;
    let dir = if path.is_dir() { path.clone() } else { path.parent().context("recording folder")?.to_path_buf() };
    if dir.parent() != Some(root.as_path()) {
        bail!("Not a Clipy recording: {}", path.display());
    }
    let id = dir
        .file_name()
        .and_then(|name| name.to_str())
        .context("recording id")?;
    show(app, id)
}

#[tauri::command]
pub fn read_local_recording(app: AppHandle, id: String) -> Result<LocalRecordingDto, String> {
    read(&app, &id).map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub fn show_local_viewer(app: AppHandle, id: String) -> Result<(), String> {
    show(&app, &id).map_err(|e| format!("{e:#}"))
}

#[tauri::command]
pub fn reveal_local_recording_file(path: PathBuf) -> Result<(), String> {
    #[cfg(target_os = "macos")]
    {
        std::process::Command::new("/usr/bin/open")
            .arg("-R")
            .arg(&path)
            .spawn()
            .map_err(|e| e.to_string())?;
        Ok(())
    }
    #[cfg(target_os = "windows")]
    {
        // Explorer reports its own exit code inconsistently, so only the
        // spawn is checked.
        std::process::Command::new("explorer.exe")
            .arg(format!("/select,{}", path.display()))
            .spawn()
            .map_err(|e| e.to_string())?;
        Ok(())
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        let _ = path;
        Err(crate::unsupported_on_this_platform(
            "Revealing a recording file",
        ))
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn write(dir: &Path, name: &str, value: Value) {
        std::fs::write(dir.join(name), serde_json::to_vec(&value).unwrap()).unwrap();
    }

    #[test]
    fn reads_a_recording_folder() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().to_path_buf();
        write(&dir, "status.json", json!({"updated_at_ms": 9_000, "stage": "ready", "message": "Local AREC is ready"}));
        write(&dir, "metadata.json", json!({"duration_ms": 61_000, "createdAtMs": 5_000}));
        write(&dir, "transcript.json", json!({"segments": [
            {"startMs": 0, "endMs": 1_200, "text": "Open settings"},
            {"startMs": 1_200, "endMs": 2_500, "text": "then save"},
        ]}));
        write(&dir, "frames.json", json!([
            {"timestampMs": 1_000, "frameTimeMs": 1_033.4, "reason": "click", "frame": "frames/a.jpg"},
            {"timestampMs": 2_000, "reason": "rest", "frame": "frames/b.jpg"},
            // Without a time or a file it cannot be shown, so it is left out.
            {"reason": "click", "frame": "frames/c.jpg"},
            {"timestampMs": 3_000, "reason": "click"},
        ]));
        write(&dir, "recording.cursor.json", json!({"events": [
            {"kind": "down"}, {"kind": "up"}, {"kind": "move"}, {"kind": "down"},
        ]}));

        let recording = read_in_dir(&dir, "rec").unwrap();
        assert_eq!(recording.id, "rec");
        assert_eq!(recording.video_path, dir.join("recording.mp4"));
        assert_eq!(recording.duration_ms, 61_000);
        assert_eq!(recording.stage, "ready");
        let texts: Vec<_> = recording
            .segments
            .iter()
            .map(|s| (s.start_ms, s.end_ms, s.text.as_str()))
            .collect();
        assert_eq!(texts, [(0, 1_200, "Open settings"), (1_200, 2_500, "then save")]);
        assert_eq!(recording.frames.len(), 2);
        assert_eq!(recording.frames[0].frame_time_ms, 1_033);
        assert_eq!(recording.frames[0].path, dir.join("frames/a.jpg"));
        // No frame time: the requested time stands in.
        assert_eq!(recording.frames[1].frame_time_ms, 2_000);
        assert_eq!(recording.click_count, 2);
        // When it was made, not when it was last processed.
        assert_eq!(recording.recorded_at_ms, 5_000);
    }

    #[test]
    fn recorded_date_falls_back_to_the_last_update() {
        let root = tempfile::tempdir().unwrap();
        let dir = root.path().to_path_buf();
        write(&dir, "status.json", json!({"updated_at_ms": 9_000, "stage": "failed", "message": "x"}));
        // No metadata.json yet (capture still stopping), then one without the field.
        assert_eq!(read_in_dir(&dir, "rec").unwrap().recorded_at_ms, 9_000);
        write(&dir, "metadata.json", json!({"duration_ms": 1_000}));
        let recording = read_in_dir(&dir, "rec").unwrap();
        assert_eq!(recording.recorded_at_ms, 9_000);
        assert!(recording.segments.is_empty() && recording.frames.is_empty());
        assert_eq!(recording.click_count, 0);
    }

    #[test]
    fn a_folder_without_status_is_not_a_recording() {
        let root = tempfile::tempdir().unwrap();
        assert!(read_in_dir(root.path(), "rec").is_err());
    }

    #[test]
    fn viewer_reads_normalized_title_and_reflects_rename_and_clear() {
        let dir = tempfile::tempdir().unwrap();
        let id = "11111111-1111-4111-8111-111111111111";
        std::fs::write(
            dir.path().join("status.json"),
            serde_json::to_vec(&json!({
                "id": id,
                "stage": "ready",
                "message": "Ready",
                "directory": dir.path(),
                "updated_at_ms": 1700000000000_u64
            }))
            .unwrap(),
        )
        .unwrap();
        std::fs::write(dir.path().join("recording.arec"), "# Local recording\n").unwrap();

        let untitled = read_in_dir(dir.path(), id).unwrap();
        assert_eq!(untitled.title, None);
        assert_eq!(untitled.recorded_at_ms, 1700000000000);

        super::super::rename_in_dir(dir.path(), false, "  Viewer\n  sync  ").unwrap();
        let renamed = read_in_dir(dir.path(), id).unwrap();
        assert_eq!(renamed.title.as_deref(), Some("Viewer sync"));
        assert_eq!(
            std::fs::read_to_string(dir.path().join("recording.arec")).unwrap(),
            "# Viewer sync\n"
        );

        super::super::rename_in_dir(dir.path(), false, "   ").unwrap();
        let cleared = read_in_dir(dir.path(), id).unwrap();
        assert_eq!(cleared.title, None);
        assert_eq!(
            std::fs::read_to_string(dir.path().join("recording.arec")).unwrap(),
            "# Local recording\n"
        );
    }
}

#[cfg(test)]
mod transcript_gap_tests {
    use super::*;
    use clipy_local_edition::transcript::NOT_SET_UP_GAP;
    use serde_json::json;

    #[test]
    fn empty_transcript_reasons_reach_the_viewer() {
        let dir = tempfile::tempdir().unwrap();
        std::fs::write(dir.path().join("status.json"), r#"{"stage":"ready"}"#).unwrap();

        for (transcript, expected) in [
            (
                json!({"segments": [], "gaps": [NOT_SET_UP_GAP]}),
                json!([NOT_SET_UP_GAP]),
            ),
            (json!({"segments": [], "gaps": [NO_SPEECH_GAP]}), json!([])),
            (json!({"segments": []}), json!([])),
            (
                json!({"gaps": ["1000 ms: Apple detected no speech in this audio range; audio retained locally."]}),
                json!(["1000 ms: Apple detected no speech in this audio range; the recorded audio is unchanged."]),
            ),
        ] {
            std::fs::write(dir.path().join("transcript.json"), transcript.to_string()).unwrap();
            let recording = read_in_dir(dir.path(), "example").unwrap();
            assert_eq!(json!(recording)["transcriptGaps"], expected);
        }
    }
}
