//! Dictation (the Dictate key in `talk.rs`): the microphone only, no
//! recording. Hold the key, talk, let go, and the words are pasted.
//!
//! Nothing here starts a `RecordingController` take: no ScreenCaptureKit, no
//! encoder, no MP4, no take folder, no AREC, no moment selection and nothing
//! moved to the Trash. The microphone (the one saved in recording settings)
//! is opened with the same `MicSupervisor` a recording uses, and its audio
//! goes two ways while the user talks:
//!
//! - into `live_stt` as a dictation session, so Apple Speech (SpeechAnalyzer,
//!   or SFSpeech before macOS 26) transcribes while the key is held, with the
//!   dictionary's saved words as contextual strings. The session starts only
//!   once the account and Speech checks pass (on the first dictation the
//!   check is the Speech Recognition prompt, and both engines refuse to open
//!   before it is answered); until then the audio is held back (`Backlog`)
//!   and fed in order when it starts;
//! - into a bounded 16 kHz mono copy in memory (`Pcm16k`), which a downloaded
//!   model (Settings → Transcription) transcribes after the key is let go.
//!   Apple's live words are the fallback when the model fails or hears
//!   nothing.
//!
//! The words then get the passes every local transcript gets (junk and, when
//! turned on, English filler removal from `transcript_cleanup`, then the
//! dictionary's saved spellings) before `talk.rs` pastes them. Names from the
//! screen are not read for a dictation: the capture and text recognition can
//! take up to 2.5 s, longer than a short dictation, and the setting's names
//! belong to a recording's take.
//!
//! While it listens, a small pill near the bottom of the display under the
//! pointer shows a live mic level (`pill`), then a working state between the
//! release and the paste. Levels are the only thing sent to it; never audio
//! or words.
//!
//! The pure parts (downmix, the 16 kHz buffer, live batching, the level
//! meter, choosing whose words win) are std-only and tested on every
//! platform; the capture and the pill are macOS only, like Talk.

use serde_json::Value;

/// The rate downloaded models take.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) const PCM_RATE: u32 = 16_000;
/// How much audio a live batch holds before it goes to the recognizer.
/// Batching keeps the live queue (256 messages) about ten times deeper than
/// at the microphone's own buffer size, so a slow SpeechAnalyzer start loses
/// nothing.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const LIVE_BATCH_MS: u64 = 100;
/// How often the pill gets a level, at most (about 30 a second).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const LEVEL_EVERY_MS: u64 = 33;

/// Interleaved PCM to mono, by averaging the channels of each frame.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn downmix(interleaved: &[f32], channels: u16) -> Vec<f32> {
    let channels = usize::from(channels.max(1));
    if channels == 1 {
        return interleaved.to_vec();
    }
    interleaved
        .chunks_exact(channels)
        .map(|frame| frame.iter().sum::<f32>() / channels as f32)
        .collect()
}

/// A bounded 16 kHz mono copy of what the microphone heard, for a
/// downloaded model. Downsampling averages every input sample that falls in
/// an output sample's period (an area average, which filters what would
/// otherwise alias); a microphone below 16 kHz is interpolated linearly. The
/// position is kept as an integer count of input frames, so it never drifts.
/// A rate change (the supervisor switched microphones) starts a fresh count.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) struct Pcm16k {
    out: Vec<f32>,
    cap: usize,
    rate: u32,
    in_frames: u64,
    /// The output sample being filled: its index, the sum and the count.
    current: Option<(u64, f32, u32)>,
    truncated: bool,
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
impl Pcm16k {
    pub(crate) fn new(max_seconds: u64) -> Self {
        let cap = (max_seconds * u64::from(PCM_RATE)) as usize;
        Self {
            out: Vec::with_capacity(cap.min(PCM_RATE as usize * 30)),
            cap,
            rate: 0,
            in_frames: 0,
            current: None,
            truncated: false,
        }
    }

    pub(crate) fn push(&mut self, mono: &[f32], rate: u32) {
        if rate == 0 {
            return;
        }
        if rate != self.rate {
            self.flush();
            self.rate = rate;
            self.in_frames = 0;
        }
        for &x in mono {
            let bin = self.in_frames * u64::from(PCM_RATE) / u64::from(rate);
            self.in_frames += 1;
            self.current = Some(match self.current {
                None => (bin, x, 1),
                Some((at, sum, n)) if at == bin => (at, sum + x, n + 1),
                Some((at, sum, n)) => {
                    let value = sum / n as f32;
                    self.emit(value);
                    // Output samples no input landed in (a microphone below
                    // 16 kHz): a straight line to the next input sample.
                    let gap = bin.saturating_sub(at);
                    for step in 1..gap {
                        self.emit(value + (x - value) * step as f32 / gap as f32);
                    }
                    (bin, x, 1)
                }
            });
        }
    }

    fn emit(&mut self, value: f32) {
        if self.out.len() < self.cap {
            self.out.push(value);
        } else {
            self.truncated = true;
        }
    }

    fn flush(&mut self) {
        if let Some((_, sum, n)) = self.current.take() {
            self.emit(sum / n as f32);
        }
    }

    /// The samples, and whether the cap cut any off.
    pub(crate) fn finish(mut self) -> (Vec<f32>, bool) {
        self.flush();
        (self.out, self.truncated)
    }
}

/// Groups mono microphone audio into `LIVE_BATCH_MS` batches for the live
/// recognizer, each stamped with where it starts on the dictation's clock.
/// The clock counts frames exactly (see `live_stt::FedClock` for why a
/// per-chunk floor would drift) and carries across a rate change.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Default)]
pub(crate) struct LiveBatcher {
    samples: Vec<f32>,
    rate: u32,
    start_ms: u64,
    base_ms: u64,
    frames: u64,
}

/// One batch: mono samples, their rate, and their start in milliseconds.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) type LiveBatch = (Vec<f32>, u32, u64);

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
impl LiveBatcher {
    fn clock_ms(&self) -> u64 {
        if self.rate == 0 {
            self.base_ms
        } else {
            self.base_ms + self.frames * 1000 / u64::from(self.rate)
        }
    }

    pub(crate) fn push(&mut self, mono: &[f32], rate: u32) -> Vec<LiveBatch> {
        let mut ready = Vec::new();
        if rate == 0 || mono.is_empty() {
            return ready;
        }
        if rate != self.rate {
            ready.extend(self.flush());
            self.base_ms = self.clock_ms();
            self.frames = 0;
            self.rate = rate;
            self.start_ms = self.base_ms;
        }
        if self.samples.is_empty() {
            self.start_ms = self.clock_ms();
        }
        self.samples.extend_from_slice(mono);
        self.frames += mono.len() as u64;
        let batch = (u64::from(rate) * LIVE_BATCH_MS / 1000) as usize;
        if self.samples.len() >= batch.max(1) {
            ready.extend(self.flush());
        }
        ready
    }

    pub(crate) fn flush(&mut self) -> Option<LiveBatch> {
        if self.samples.is_empty() {
            return None;
        }
        Some((std::mem::take(&mut self.samples), self.rate, self.start_ms))
    }
}

/// Live batches held back until recognition may start (Speech Recognition
/// still being authorized, the account check still running, or a
/// recording's session still finishing). Bounded below the live queue's
/// depth (256 messages), so handing the whole backlog over at once never
/// overflows it; past the bound the oldest batches go first, and how much
/// went is reported.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Default)]
pub(crate) struct Backlog {
    batches: std::collections::VecDeque<LiveBatch>,
    ms: u64,
    dropped_ms: u64,
}

/// At most this much audio is held back.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const BACKLOG_MAX_MS: u64 = 20_000;
/// And at most this many batches (a rate change can make short ones).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
const BACKLOG_MAX_BATCHES: usize = 200;

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn batch_ms((samples, rate, _): &LiveBatch) -> u64 {
    if *rate == 0 {
        0
    } else {
        samples.len() as u64 * 1000 / u64::from(*rate)
    }
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
impl Backlog {
    pub(crate) fn push(&mut self, batch: LiveBatch) {
        self.ms += batch_ms(&batch);
        self.batches.push_back(batch);
        while self.batches.len() > BACKLOG_MAX_BATCHES || self.ms > BACKLOG_MAX_MS {
            let Some(oldest) = self.batches.pop_front() else {
                break;
            };
            let ms = batch_ms(&oldest);
            self.ms -= ms;
            self.dropped_ms += ms;
        }
    }

    /// Everything held, oldest first, and how many milliseconds were
    /// dropped. Leaves the backlog empty.
    pub(crate) fn take(&mut self) -> (Vec<LiveBatch>, u64) {
        let batches = std::mem::take(&mut self.batches).into_iter().collect();
        let dropped = std::mem::take(&mut self.dropped_ms);
        self.ms = 0;
        (batches, dropped)
    }
}

/// Turns per-chunk levels into at most one level every `LEVEL_EVERY_MS`: the
/// loudest since the last one, so a short syllable still moves the bars.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Default)]
pub(crate) struct LevelMeter {
    peak: f32,
    last_ms: Option<u64>,
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
impl LevelMeter {
    pub(crate) fn observe(&mut self, level: f32, now_ms: u64) -> Option<f32> {
        let level = if level.is_finite() {
            level.clamp(0.0, 1.0)
        } else {
            0.0
        };
        self.peak = self.peak.max(level);
        if self
            .last_ms
            .is_some_and(|last| now_ms.saturating_sub(last) < LEVEL_EVERY_MS)
        {
            return None;
        }
        self.last_ms = Some(now_ms);
        Some(std::mem::take(&mut self.peak))
    }
}

/// What a downloaded model made of the dictation.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Debug)]
pub(crate) enum ModelHeard {
    /// Apple Speech is the chosen engine.
    NotChosen,
    /// The model errored; Apple's words stand.
    Failed,
    /// The model ran and heard nothing.
    Empty,
    /// The model's segments (Apple's kept where the model left a gap).
    Heard {
        segments: Vec<Value>,
        language: Option<String>,
    },
}

/// What Apple's live session made of it.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Debug)]
pub(crate) struct LiveHeard {
    pub segments: Vec<Value>,
    /// The session opened and audio reached it, so no segments means
    /// silence rather than a failure.
    pub usable: bool,
}

/// The segments to paste from, before cleanup and the dictionary.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Debug)]
pub(crate) struct Picked {
    pub segments: Vec<Value>,
    pub language: Option<String>,
    /// `model`, `apple` or `none`, for the log.
    pub source: &'static str,
    /// No engine produced a usable answer, so "nothing heard" would be a lie.
    pub failed: bool,
}

/// The model's words when it heard something, else Apple's. `failed` only
/// when neither engine can vouch that the silence was real.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn pick(
    model: ModelHeard,
    live: Option<LiveHeard>,
    apple_language: Option<String>,
) -> Picked {
    let model_heard_silence = matches!(model, ModelHeard::Empty);
    if let ModelHeard::Heard { segments, language } = model {
        if !segments.is_empty() {
            return Picked {
                segments,
                language,
                source: "model",
                failed: false,
            };
        }
    }
    match live {
        Some(live) => Picked {
            failed: live.segments.is_empty() && !live.usable && !model_heard_silence,
            segments: live.segments,
            language: apple_language,
            source: "apple",
        },
        None => Picked {
            segments: Vec::new(),
            language: apple_language,
            source: "none",
            failed: !model_heard_silence,
        },
    }
}

/// What a finished dictation does.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Debug, PartialEq, Eq)]
pub(crate) enum Outcome {
    Paste(String),
    NothingHeard,
    Failed,
}

#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub(crate) fn outcome(words: Option<String>, failed: bool) -> Outcome {
    match words
        .map(|w| w.trim().to_string())
        .filter(|w| !w.is_empty())
    {
        Some(words) => Outcome::Paste(words),
        None if failed => Outcome::Failed,
        None => Outcome::NothingHeard,
    }
}

#[cfg(target_os = "macos")]
pub(crate) use mac::{start, Capture};

#[cfg(target_os = "macos")]
mod mac {
    use super::*;
    use crate::capture::audio::MicSupervisor;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use std::thread::JoinHandle;
    use std::time::{Duration, Instant};
    use tauri::AppHandle;
    use tokio::sync::mpsc::error::TryRecvError;

    /// Audio kept for a downloaded model: `talk::MAX_TAKE` plus a margin.
    const MAX_PCM_SECONDS: u64 = 310;

    /// A running dictation capture. Dropping it without `stop` or `abort`
    /// leaves the thread to stop the microphone and exit on its own; always
    /// end it.
    pub(crate) struct Capture {
        flags: Arc<Flags>,
        join: Option<JoinHandle<Vec<f32>>>,
    }

    /// What `talk.rs` has decided, read by the capture thread.
    #[derive(Default)]
    struct Flags {
        /// The key was let go (or Esc): stop the microphone now and keep
        /// nothing heard after it.
        released: AtomicBool,
        /// The account and Speech checks passed: live recognition may start.
        recognize: AtomicBool,
        /// Throw the audio away; never start recognition.
        discard: AtomicBool,
        /// Finish and return the 16 kHz copy.
        done: AtomicBool,
    }

    /// Opens the microphone (blocking, up to the supervisor's 5 s) and starts
    /// the capture thread. Live recognition does not start yet: on the first
    /// dictation Speech Recognition may not be authorized, and both engines
    /// refuse to open until it is. The thread holds the batches back
    /// (`Backlog`) until `recognize`, then starts the session and feeds them
    /// in order. The 16 kHz copy for a downloaded model is kept either way.
    pub(crate) fn start(app: &AppHandle, device_id: Option<String>) -> anyhow::Result<Capture> {
        let (mic, rx) = MicSupervisor::start(device_id, Box::new(|_| {})).map_err(|error| {
            // Not interpolated: the cpal error names the device, and this
            // message reaches the notification and the warning log, as
            // recording.rs does for the same failure.
            tracing::debug!(?error, "dictation microphone failure details");
            anyhow::anyhow!(crate::i18n::t("errors.dictationMicUnavailable"))
        })?;
        let flags = Arc::new(Flags::default());
        let thread_flags = flags.clone();
        let thread_app = app.clone();
        let join = std::thread::Builder::new()
            .name("clipy-dictation".into())
            .spawn(move || pump(thread_app, mic, rx, thread_flags))?;
        Ok(Capture {
            flags,
            join: Some(join),
        })
    }

    impl Capture {
        /// The key was let go or Esc pressed, possibly while the account and
        /// Speech checks are still running: the microphone stops now, and
        /// nothing said after this reaches the paste. Never blocks.
        pub(crate) fn release(&self) {
            self.flags.released.store(true, Ordering::SeqCst);
        }

        /// The checks passed: start live recognition and feed it what was
        /// held back. Never blocks.
        pub(crate) fn recognize(&self) {
            self.flags.recognize.store(true, Ordering::SeqCst);
        }

        /// Stops the microphone, hands the last audio to the live session and
        /// returns the 16 kHz copy. Blocking.
        pub(crate) fn stop(mut self) -> Vec<f32> {
            self.flags.released.store(true, Ordering::SeqCst);
            self.flags.done.store(true, Ordering::SeqCst);
            self.join
                .take()
                .and_then(|join| join.join().ok())
                .unwrap_or_default()
        }

        /// Stops everything and keeps nothing (Esc, an accidental tap, a
        /// failed check, a recording that started). Blocking.
        pub(crate) fn abort(self) {
            self.flags.discard.store(true, Ordering::SeqCst);
            drop(self.stop());
            crate::local::live_stt::abort_dictation();
        }
    }

    impl Drop for Capture {
        fn drop(&mut self) {
            if self.join.is_some() {
                self.flags.discard.store(true, Ordering::SeqCst);
                self.flags.released.store(true, Ordering::SeqCst);
                self.flags.done.store(true, Ordering::SeqCst);
            }
        }
    }

    /// How often a live session that could not open is tried again (a
    /// recording's session still finishing, or the engine refusing).
    const RETRY_EVERY: Duration = Duration::from_millis(100);

    struct Pump {
        app: AppHandle,
        flags: Arc<Flags>,
        started: Instant,
        pcm: Pcm16k,
        batcher: LiveBatcher,
        meter: LevelMeter,
        backlog: Backlog,
        live: bool,
        last_try: Option<Instant>,
        chunks: u64,
    }

    impl Pump {
        fn chunk(&mut self, samples: &[f32], rate: u32, channels: u16, levels: bool) {
            self.chunks += 1;
            let mono = downmix(samples, channels);
            self.pcm.push(&mono, rate);
            if levels {
                let now_ms = self.started.elapsed().as_millis() as u64;
                let level = crate::capture::level::samples_level(samples);
                if let Some(level) = self.meter.observe(level, now_ms) {
                    pill::level(&self.app, level);
                }
            }
            for batch in self.batcher.push(&mono, rate) {
                self.batch(batch);
            }
        }

        fn batch(&mut self, batch: LiveBatch) {
            if self.live {
                let (samples, rate, start_ms) = batch;
                crate::local::live_stt::push_dictation(&samples, rate, 1, start_ms);
            } else {
                self.backlog.push(batch);
                self.try_start(false);
            }
        }

        /// Starts the live session once the checks passed and the session is
        /// free, then feeds it everything held back, in order. `now` skips
        /// the retry interval (the last chance before the result is read).
        fn try_start(&mut self, now: bool) {
            if self.live
                || !self.flags.recognize.load(Ordering::SeqCst)
                || self.flags.discard.load(Ordering::SeqCst)
            {
                return;
            }
            if !now && self.last_try.is_some_and(|at| at.elapsed() < RETRY_EVERY) {
                return;
            }
            self.last_try = Some(Instant::now());
            match crate::local::live_stt::begin_dictation() {
                Ok(()) => {
                    self.live = true;
                    let (held, dropped_ms) = self.backlog.take();
                    if dropped_ms > 0 {
                        tracing::info!(
                            dropped_ms,
                            "dictation held more audio than the live queue takes"
                        );
                    }
                    for (samples, rate, start_ms) in held {
                        crate::local::live_stt::push_dictation(&samples, rate, 1, start_ms);
                    }
                }
                Err(error) => {
                    tracing::debug!("dictation live transcription not started yet: {error:#}");
                }
            }
        }
    }

    fn pump(
        app: AppHandle,
        mic: MicSupervisor,
        mut rx: tokio::sync::mpsc::Receiver<crate::capture::audio::AudioPcmF32>,
        flags: Arc<Flags>,
    ) -> Vec<f32> {
        let mut pump = Pump {
            app,
            flags: flags.clone(),
            started: Instant::now(),
            pcm: Pcm16k::new(MAX_PCM_SECONDS),
            batcher: LiveBatcher::default(),
            meter: LevelMeter::default(),
            backlog: Backlog::default(),
            live: false,
            last_try: None,
            chunks: 0,
        };
        let mut mic = Some(mic);
        let mut mic_gone = false;
        loop {
            if mic.is_some() && (mic_gone || flags.released.load(Ordering::SeqCst)) {
                // Stop the microphone first, then take what it already
                // delivered, so the last syllable before the release is kept
                // and nothing after it is.
                if let Some(mic) = mic.take() {
                    if let Err(error) = mic.stop() {
                        tracing::warn!("dictation microphone stop failed: {error:#}");
                    }
                }
                while let Ok(chunk) = rx.try_recv() {
                    pump.chunk(&chunk.samples, chunk.sample_rate, chunk.channels, false);
                }
                if let Some(batch) = pump.batcher.flush() {
                    pump.batch(batch);
                }
            }
            let done = flags.done.load(Ordering::SeqCst);
            pump.try_start(done);
            if done {
                break;
            }
            if mic.is_none() {
                // Released while the checks run: wait for their outcome.
                std::thread::sleep(Duration::from_millis(10));
                continue;
            }
            match rx.try_recv() {
                Ok(chunk) => pump.chunk(&chunk.samples, chunk.sample_rate, chunk.channels, true),
                Err(TryRecvError::Empty) => std::thread::sleep(Duration::from_millis(5)),
                Err(TryRecvError::Disconnected) => mic_gone = true,
            }
        }
        if !pump.live && !flags.discard.load(Ordering::SeqCst) {
            tracing::info!(
                recognize = flags.recognize.load(Ordering::SeqCst),
                "dictation live transcription never started"
            );
        }
        let (pcm, truncated) = std::mem::replace(&mut pump.pcm, Pcm16k::new(0)).finish();
        tracing::info!(
            chunks = pump.chunks,
            audio_ms = pcm.len() as u64 * 1000 / u64::from(PCM_RATE),
            truncated,
            "dictation capture stopped"
        );
        pcm
    }

}

#[cfg(target_os = "windows")]
pub(crate) use win::{start, Capture};

/// Windows: the same microphone-only capture, with no live recognizer
/// (Windows has no on-device engine to stream to). The audio goes into the
/// 16 kHz copy and the pill's level meter; on release the downloaded model
/// transcribes the copy (`talk.rs`). The microphone is the one saved in
/// recording settings, opened with the recorder's WASAPI capturer
/// (`capture::windows::MicCapturer`); when that device is gone, the default
/// microphone is used rather than refusing to dictate.
#[cfg(target_os = "windows")]
mod win {
    use super::*;
    use crate::capture::windows::MicCapturer;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::Arc;
    use std::thread::JoinHandle;
    use std::time::{Duration, Instant};
    use tauri::AppHandle;
    use tokio::sync::mpsc::error::TryRecvError;

    /// Audio kept for the model: `talk::MAX_TAKE` plus a margin.
    const MAX_PCM_SECONDS: u64 = 310;

    /// A running dictation capture. Always end it with `stop` or `abort`;
    /// dropping it tells the thread to stop the microphone and exit.
    pub(crate) struct Capture {
        flags: Arc<Flags>,
        join: Option<JoinHandle<Vec<f32>>>,
    }

    #[derive(Default)]
    struct Flags {
        /// The key was let go (or Esc): stop the microphone now.
        released: AtomicBool,
        /// Throw the audio away.
        discard: AtomicBool,
        /// Finish and return the 16 kHz copy.
        done: AtomicBool,
    }

    /// Opens the microphone and starts the capture thread. Call it off the
    /// async runtime's worker threads (`spawn_blocking`): opening a WASAPI
    /// stream can take a moment, and the capturer needs the runtime's
    /// context for its forwarding task.
    pub(crate) fn start(app: &AppHandle, device_id: Option<String>) -> anyhow::Result<Capture> {
        let opened = MicCapturer::start_with_device(device_id.as_deref()).or_else(|error| {
            if device_id.is_none() {
                return Err(error);
            }
            tracing::info!("saved dictation microphone unavailable, using the default one");
            tracing::debug!(?error, "saved dictation microphone failure details");
            MicCapturer::start_with_device(None)
        });
        let (mic, rx) = opened.map_err(|error| {
            // Not interpolated: the cpal error names the device.
            tracing::debug!(?error, "dictation microphone failure details");
            anyhow::anyhow!(crate::i18n::t("errors.dictationMicUnavailableWindows"))
        })?;
        let flags = Arc::new(Flags::default());
        let thread_flags = flags.clone();
        let thread_app = app.clone();
        let join = std::thread::Builder::new()
            .name("clipy-dictation".into())
            .spawn(move || pump(thread_app, mic, rx, thread_flags))?;
        Ok(Capture {
            flags,
            join: Some(join),
        })
    }

    impl Capture {
        /// The key was let go or Esc pressed: the microphone stops now.
        /// Never blocks.
        pub(crate) fn release(&self) {
            self.flags.released.store(true, Ordering::SeqCst);
        }

        /// Nothing to start on Windows: there is no live recognizer. Kept so
        /// `talk.rs` treats both platforms alike.
        pub(crate) fn recognize(&self) {}

        /// Stops the microphone and returns the 16 kHz copy. Blocking.
        pub(crate) fn stop(mut self) -> Vec<f32> {
            self.flags.released.store(true, Ordering::SeqCst);
            self.flags.done.store(true, Ordering::SeqCst);
            self.join
                .take()
                .and_then(|join| join.join().ok())
                .unwrap_or_default()
        }

        /// Stops everything and keeps nothing. Blocking.
        pub(crate) fn abort(self) {
            self.flags.discard.store(true, Ordering::SeqCst);
            drop(self.stop());
        }
    }

    impl Drop for Capture {
        fn drop(&mut self) {
            if self.join.is_some() {
                self.flags.discard.store(true, Ordering::SeqCst);
                self.flags.released.store(true, Ordering::SeqCst);
                self.flags.done.store(true, Ordering::SeqCst);
            }
        }
    }

    fn pump(
        app: AppHandle,
        mic: MicCapturer,
        mut rx: tokio::sync::mpsc::Receiver<crate::capture::windows::AudioChunk>,
        flags: Arc<Flags>,
    ) -> Vec<f32> {
        let started = Instant::now();
        let mut pcm = Pcm16k::new(MAX_PCM_SECONDS);
        let mut meter = LevelMeter::default();
        let mut chunks = 0u64;
        let mut take = |samples: &[f32], rate: u32, channels: u16, levels: bool| {
            chunks += 1;
            pcm.push(&downmix(samples, channels), rate);
            if levels {
                let now_ms = started.elapsed().as_millis() as u64;
                let level = crate::capture::level::samples_level(samples);
                if let Some(level) = meter.observe(level, now_ms) {
                    pill::level(&app, level);
                }
            }
        };
        let mut mic = Some(mic);
        loop {
            if mic.is_some() && flags.released.load(Ordering::SeqCst) {
                // Stop first, then take what was already delivered, so the
                // last syllable before the release is kept.
                if let Some(mic) = mic.take() {
                    if let Err(error) = mic.stop() {
                        tracing::warn!("dictation microphone stop failed: {error:#}");
                    }
                }
                while let Ok(chunk) = rx.try_recv() {
                    take(&chunk.samples, chunk.sample_rate, chunk.channels, false);
                }
            }
            if flags.done.load(Ordering::SeqCst) {
                break;
            }
            if mic.is_none() {
                std::thread::sleep(Duration::from_millis(10));
                continue;
            }
            match rx.try_recv() {
                Ok(chunk) => take(&chunk.samples, chunk.sample_rate, chunk.channels, true),
                Err(TryRecvError::Empty) => std::thread::sleep(Duration::from_millis(5)),
                // The stream died (device unplugged): keep what was heard.
                Err(TryRecvError::Disconnected) => flags.released.store(true, Ordering::SeqCst),
            }
        }
        drop(take);
        if flags.discard.load(Ordering::SeqCst) {
            return Vec::new();
        }
        let (pcm, truncated) = pcm.finish();
        tracing::info!(
            chunks,
            audio_ms = pcm.len() as u64 * 1000 / u64::from(PCM_RATE),
            truncated,
            "dictation capture stopped"
        );
        pcm
    }
}

/// The listening pill: a small capsule near the bottom of the display
/// under the pointer, made when first needed and kept hidden between
/// dictations. Not focusable and click-through, so the app being
/// dictated into keeps focus and gets the paste; excluded from screen
/// capture (NSWindowSharingNone on macOS, WDA_EXCLUDEFROMCAPTURE on
/// Windows), so a shared screen does not show it. Every window call runs
/// on the main thread.
#[cfg(any(target_os = "macos", target_os = "windows"))]
pub(crate) mod pill {
    use parking_lot::Mutex;
    #[cfg(target_os = "macos")]
    use tauri::{LogicalPosition, LogicalSize};
    use tauri::{AppHandle, Emitter, Manager, WebviewUrl, WebviewWindowBuilder};

    pub(crate) const LABEL: &str = "dictation-pill";
    const EVENT_STATE: &str = "dictation-pill-state";
    const EVENT_LEVEL: &str = "dictation-pill-level";
    const WIDTH: f64 = 172.0;
    const HEIGHT: f64 = 48.0;
    /// Above the bottom edge of the display, clear of the Dock.
    const BOTTOM_MARGIN: f64 = 96.0;

    /// What the pill should be doing; `None` is hidden. A show that
    /// finishes building the window after a hide was asked for checks
    /// this and stays hidden.
    static WANTED: Mutex<Option<&'static str>> = parking_lot::const_mutex(None);

    /// `listening`, `working` or `None` (hidden).
    pub(crate) fn wanted_state() -> Option<&'static str> {
        *WANTED.lock()
    }

    /// Shows the pill listening. Never blocks the caller: the window is
    /// built and placed on a task.
    pub(crate) fn show(app: &AppHandle) {
        *WANTED.lock() = Some("listening");
        let app = app.clone();
        tauri::async_runtime::spawn(async move {
            if let Err(error) = place_and_show(&app) {
                tracing::debug!("dictation pill not shown: {error}");
            }
        });
    }

    /// Between the release and the paste.
    pub(crate) fn working(app: &AppHandle) {
        let mut wanted = WANTED.lock();
        if wanted.is_some() {
            *wanted = Some("working");
            let _ = app.emit_to(LABEL, EVENT_STATE, "working");
        }
    }

    pub(crate) fn hide(app: &AppHandle) {
        if WANTED.lock().take().is_none() {
            return;
        }
        let _ = app.emit_to(LABEL, EVENT_STATE, Option::<&str>::None);
        let handle = app.clone();
        let _ = app.run_on_main_thread(move || {
            if WANTED.lock().is_some() {
                return;
            }
            if let Some(window) = handle.get_webview_window(LABEL) {
                let _ = window.hide();
            }
        });
    }

    /// A level from 0 to 1. Called from the capture thread; an event is
    /// IPC to the page, never a window call.
    pub(crate) fn level(app: &AppHandle, level: f32) {
        if WANTED.lock().is_some() {
            let _ = app.emit_to(LABEL, EVENT_LEVEL, level);
        }
    }

    fn place_and_show(app: &AppHandle) -> Result<(), String> {
        if app.get_webview_window(LABEL).is_none() {
            // Built off the main thread, like the clipboard picker; Tauri
            // hands the work to the event loop.
            WebviewWindowBuilder::new(
                app,
                LABEL,
                WebviewUrl::App("index.html#dictation-pill".into()),
            )
            .title(crate::i18n::t("windowTitles.dictation"))
            .inner_size(WIDTH, HEIGHT)
            .decorations(false)
            .transparent(true)
            .shadow(false)
            .always_on_top(true)
            .skip_taskbar(true)
            .resizable(false)
            .focused(false)
            .focusable(false)
            .visible(false)
            .build()
            .map_err(|e| format!("create dictation pill: {e}"))?;
        }
        #[cfg(target_os = "macos")]
        let cursor = crate::cursor_track::current_cursor_position();
        crate::commands::run_on_main_thread_result(app, "show dictation pill", move |app| {
            let wanted = *WANTED.lock();
            let Some(state) = wanted else {
                return Ok(());
            };
            let window = app
                .get_webview_window(LABEL)
                .ok_or_else(|| "dictation pill missing".to_string())?;
            #[cfg(target_os = "macos")]
            {
                if let Some((x, y)) = place(&window, cursor) {
                    window
                        .set_position(LogicalPosition::new(x, y))
                        .map_err(|e| format!("dictation pill position: {e}"))?;
                }
                window
                    .set_size(LogicalSize::new(WIDTH, HEIGHT))
                    .map_err(|e| format!("dictation pill size: {e}"))?;
            }
            #[cfg(target_os = "windows")]
            place_windows(&app, &window);
            window.set_focusable(false).map_err(|e| e.to_string())?;
            crate::cursor_track::set_ignore_cursor_events(&window, true)
                .map_err(|e| format!("dictation pill cursor events: {e}"))?;
            window
                .set_always_on_top(true)
                .map_err(|e| format!("dictation pill always-on-top: {e}"))?;
            #[cfg(target_os = "macos")]
            if let Ok(ns_window) = window.ns_window() {
                // SAFETY: the live Tauri window owns this NSWindow, and
                // AppKit is called on the main thread.
                unsafe {
                    crate::annotation::join_all_spaces_including_fullscreen(ns_window);
                    crate::commands::set_window_sharing_none(ns_window);
                }
            }
            // Dictated words, and that you are dictating, stay off a shared
            // screen and out of recordings.
            #[cfg(target_os = "windows")]
            crate::commands::exclude_window_from_capture(&window);
            let _ = app.emit_to(LABEL, EVENT_STATE, state);
            window
                .show()
                .map_err(|e| format!("dictation pill show: {e}"))?;
            Ok(())
        })
    }

    /// Windows: bottom centre of the work area (above the taskbar) of the
    /// display under the pointer, in physical pixels, sized for that
    /// display's scale; the primary display when the pointer is unknown.
    /// Move, size, move, as `clipboard_history::place` does, so a window
    /// crossing to a display of another scale lands where it was put.
    #[cfg(target_os = "windows")]
    fn place_windows(app: &AppHandle, window: &tauri::WebviewWindow) {
        const WORK_AREA_MARGIN: f64 = 24.0;
        let monitor = app
            .cursor_position()
            .ok()
            .and_then(|p| app.monitor_from_point(p.x, p.y).ok().flatten())
            .or_else(|| app.primary_monitor().ok().flatten());
        let Some(monitor) = monitor else { return };
        let scale = monitor.scale_factor().max(f64::MIN_POSITIVE);
        let work = monitor.work_area();
        let (width, height) = ((WIDTH * scale).round(), (HEIGHT * scale).round());
        let x = f64::from(work.position.x) + (f64::from(work.size.width) - width) / 2.0;
        let y = f64::from(work.position.y) + f64::from(work.size.height)
            - height
            - WORK_AREA_MARGIN * scale;
        let position = tauri::PhysicalPosition::new(x.round() as i32, y.round() as i32);
        let _ = window.set_position(position);
        let _ = window.set_size(tauri::PhysicalSize::new(width as u32, height as u32));
        let _ = window.set_position(position);
    }

    /// Bottom centre of the display under the pointer, in logical points
    /// (the cursor is read in points on macOS); the primary display when
    /// the pointer is unknown.
    #[cfg(target_os = "macos")]
    fn place(window: &tauri::WebviewWindow, cursor: Option<(i32, i32)>) -> Option<(f64, f64)> {
        let monitors = window.available_monitors().ok()?;
        let rects: Vec<(f64, f64, f64, f64)> = monitors
            .iter()
            .map(|monitor| {
                let scale = monitor.scale_factor().max(f64::MIN_POSITIVE);
                let position = monitor.position();
                let size = monitor.size();
                (
                    position.x as f64 / scale,
                    position.y as f64 / scale,
                    size.width as f64 / scale,
                    size.height as f64 / scale,
                )
            })
            .collect();
        let under = cursor.and_then(|(cx, cy)| {
            let (cx, cy) = (cx as f64, cy as f64);
            rects
                .iter()
                .copied()
                .find(|(x, y, w, h)| cx >= *x && cx < x + w && cy >= *y && cy < y + h)
        });
        let (x, y, w, h) = under.or_else(|| rects.first().copied())?;
        Some((
            (x + (w - WIDTH) / 2.0).round(),
            (y + h - HEIGHT - BOTTOM_MARGIN).round(),
        ))
    }
}


/// The pill's state when its page loads (`listening`, `working`, or `None`
/// when hidden), since the first event can arrive before it listens.
#[tauri::command]
pub fn dictation_pill_state() -> Option<&'static str> {
    #[cfg(any(target_os = "macos", target_os = "windows"))]
    {
        pill::wanted_state()
    }
    #[cfg(not(any(target_os = "macos", target_os = "windows")))]
    {
        None
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn downmix_averages_each_frame() {
        assert_eq!(downmix(&[1.0, 0.0, 0.5, 0.5], 2), vec![0.5, 0.5]);
        assert_eq!(downmix(&[0.25, -0.25], 1), vec![0.25, -0.25]);
        // A trailing partial frame is dropped, never read past the end.
        assert_eq!(downmix(&[1.0, 1.0, 1.0], 2), vec![1.0]);
    }

    #[test]
    fn forty_eight_khz_becomes_one_third_as_many_averaged_samples() {
        let mut pcm = Pcm16k::new(10);
        let input: Vec<f32> = (0..48_000).map(|i| (i % 3) as f32).collect();
        // Chunk boundaries that do not line up with the 3:1 ratio.
        for chunk in input.chunks(511) {
            pcm.push(chunk, 48_000);
        }
        let (out, truncated) = pcm.finish();
        assert!(!truncated);
        assert_eq!(out.len(), 16_000);
        assert!(
            out.iter().all(|v| (*v - 1.0).abs() < 1e-6),
            "0, 1, 2 average to 1"
        );
    }

    #[test]
    fn forty_four_one_khz_keeps_the_duration_without_drift() {
        let mut pcm = Pcm16k::new(60);
        let second = vec![0.5f32; 44_100];
        for _ in 0..30 {
            pcm.push(&second, 44_100);
        }
        let (out, _) = pcm.finish();
        assert_eq!(out.len(), 30 * 16_000);
        assert!(out.iter().all(|v| (*v - 0.5).abs() < 1e-6));
    }

    #[test]
    fn eight_khz_is_interpolated_up() {
        let mut pcm = Pcm16k::new(10);
        pcm.push(&[0.0, 1.0, 0.0], 8_000);
        let (out, _) = pcm.finish();
        assert_eq!(out, vec![0.0, 0.5, 1.0, 0.5, 0.0]);
    }

    #[test]
    fn a_microphone_switch_keeps_both_parts() {
        let mut pcm = Pcm16k::new(10);
        pcm.push(&vec![0.2; 4_800], 48_000);
        pcm.push(&vec![0.4; 2_400], 24_000);
        let (out, _) = pcm.finish();
        assert_eq!(out.len(), 1_600 + 1_600);
        assert!((out[0] - 0.2).abs() < 1e-6);
        assert!((out[out.len() - 1] - 0.4).abs() < 1e-6);
    }

    #[test]
    fn the_buffer_stops_at_its_cap_and_says_so() {
        let mut pcm = Pcm16k::new(1);
        pcm.push(&vec![0.1; 16_000 * 3], 16_000);
        let (out, truncated) = pcm.finish();
        assert_eq!(out.len(), 16_000);
        assert!(truncated);
    }

    #[test]
    fn live_batches_are_a_tenth_of_a_second_on_an_exact_clock() {
        let mut batcher = LiveBatcher::default();
        let mut batches = Vec::new();
        // 512-frame 48 kHz callbacks are 10.667 ms each.
        for _ in 0..94 {
            batches.extend(batcher.push(&[0.0; 512], 48_000));
        }
        batches.extend(batcher.flush());
        let total: usize = batches.iter().map(|b| b.0.len()).sum();
        assert_eq!(total, 94 * 512);
        assert!(batches.iter().all(|b| b.0.len() <= 4_800 + 512));
        assert_eq!(batches[0].2, 0);
        // The second batch starts where the first one's frames end.
        assert_eq!(batches[1].2, batches[0].0.len() as u64 * 1000 / 48_000);
    }

    #[test]
    fn a_rate_change_flushes_and_carries_the_clock() {
        let mut batcher = LiveBatcher::default();
        assert!(batcher.push(&vec![0.0; 2_400], 48_000).is_empty());
        let flushed = batcher.push(&vec![0.0; 800], 16_000);
        assert_eq!(flushed.len(), 1);
        assert_eq!(flushed[0].1, 48_000);
        let rest = batcher.flush().unwrap();
        assert_eq!(rest.1, 16_000);
        assert_eq!(rest.2, 50, "2400 frames at 48 kHz is 50 ms");
    }

    #[test]
    fn the_backlog_hands_everything_over_in_order() {
        let mut backlog = Backlog::default();
        for i in 0..5u64 {
            backlog.push((vec![0.0; 4_800], 48_000, i * 100));
        }
        let (held, dropped) = backlog.take();
        assert_eq!(dropped, 0);
        assert_eq!(
            held.iter().map(|b| b.2).collect::<Vec<_>>(),
            vec![0, 100, 200, 300, 400]
        );
        assert!(backlog.take().0.is_empty(), "taking empties it");
    }

    #[test]
    fn the_backlog_stays_under_the_live_queue_and_drops_the_oldest() {
        let mut backlog = Backlog::default();
        // 30 s of 100 ms batches, while Speech is still being authorized.
        for i in 0..300u64 {
            backlog.push((vec![0.0; 4_800], 48_000, i * 100));
        }
        let (held, dropped) = backlog.take();
        assert_eq!(held.len(), 200);
        assert_eq!(dropped, 10_000);
        assert_eq!(held[0].2, 10_000, "the oldest went first");
        assert_eq!(held.last().unwrap().2, 29_900);
        // Many short batches are bounded by count too.
        let mut short = Backlog::default();
        for i in 0..1_000u64 {
            short.push((vec![0.0; 48], 48_000, i));
        }
        let (held, _) = short.take();
        assert_eq!(held.len(), 200, "fits the 256-message live queue");
        assert_eq!(held[0].2, 800);
    }

    #[test]
    fn the_level_meter_sends_the_loudest_at_most_thirty_times_a_second() {
        let mut meter = LevelMeter::default();
        assert_eq!(meter.observe(0.1, 0), Some(0.1));
        assert_eq!(meter.observe(0.9, 10), None);
        assert_eq!(meter.observe(0.2, 20), None);
        assert_eq!(meter.observe(0.3, 40), Some(0.9));
        assert_eq!(meter.observe(f32::NAN, 80), Some(0.0));
        assert_eq!(meter.observe(3.0, 120), Some(1.0));
    }

    fn seg(text: &str) -> Value {
        json!({"startMs": 0, "endMs": 500, "text": text})
    }

    #[test]
    fn the_model_wins_when_it_heard_something() {
        let picked = pick(
            ModelHeard::Heard {
                segments: vec![seg("model words")],
                language: Some("en".into()),
            },
            Some(LiveHeard {
                segments: vec![seg("apple words")],
                usable: true,
            }),
            Some("en_US".into()),
        );
        assert_eq!(picked.source, "model");
        assert_eq!(picked.segments, vec![seg("model words")]);
        assert_eq!(picked.language.as_deref(), Some("en"));
        assert!(!picked.failed);
    }

    #[test]
    fn apple_stands_when_the_model_fails_or_hears_nothing() {
        for model in [ModelHeard::Failed, ModelHeard::Empty, ModelHeard::NotChosen] {
            let picked = pick(
                model,
                Some(LiveHeard {
                    segments: vec![seg("apple words")],
                    usable: true,
                }),
                Some("en_US".into()),
            );
            assert_eq!(picked.source, "apple");
            assert_eq!(picked.language.as_deref(), Some("en_US"));
            assert!(!picked.failed);
        }
    }

    #[test]
    fn silence_is_only_reported_when_an_engine_vouches_for_it() {
        // Apple ran and heard nothing: silence.
        let heard_nothing = pick(
            ModelHeard::NotChosen,
            Some(LiveHeard {
                segments: vec![],
                usable: true,
            }),
            None,
        );
        assert!(!heard_nothing.failed);
        // Apple never got audio and no model ran: a failure, not silence.
        assert!(pick(ModelHeard::NotChosen, None, None).failed);
        assert!(
            pick(
                ModelHeard::Failed,
                Some(LiveHeard {
                    segments: vec![],
                    usable: false
                }),
                None
            )
            .failed
        );
        // The model ran and heard nothing: silence, even with Apple down.
        assert!(!pick(ModelHeard::Empty, None, None).failed);
    }

    #[test]
    fn the_outcome_pastes_words_and_tells_silence_from_failure() {
        assert_eq!(
            outcome(Some(" hi ".into()), true),
            Outcome::Paste("hi".into())
        );
        assert_eq!(outcome(Some("  ".into()), false), Outcome::NothingHeard);
        assert_eq!(outcome(None, false), Outcome::NothingHeard);
        assert_eq!(outcome(None, true), Outcome::Failed);
    }
}
