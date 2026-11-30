/**
 * @clipy/capture: record the screen with ffmpeg on macOS, Windows and Linux,
 * with a pointer and click sidecar where the OS allows it.
 *
 * - Linux: ffmpeg x11grab (a display, or one window by id), microphone via
 *   PulseAudio or ALSA, pointer via python3 + libX11. startVirtualDisplay
 *   gives an agent a private Xvfb display to record.
 * - macOS: ffmpeg avfoundation (displays), microphone as the avfoundation
 *   audio device, pointer via osascript JXA. Needs Screen Recording
 *   permission for the terminal.
 * - Windows: ffmpeg ddagrab (Desktop Duplication), falling back to gdigrab,
 *   microphone via dshow, pointer via PowerShell.
 *
 * Output is H.264 yuv420p in a fragmented MP4, so a crash still leaves a
 * playable file.
 */
import { checkCapture as check } from "./check.js";
import { defaultSinkMonitor as getDefaultSinkMonitor, listMicrophones as listMics, listSources as list, listSystemAudioSources as listMonitors } from "./sources.js";
import type { CaptureCheck, CaptureSource, Platform } from "./types.js";

export type {
  CaptureCheck,
  CaptureGeometry,
  CaptureOptions,
  CaptureResult,
  CaptureSession,
  CaptureSource,
  InteractionEvent,
  Platform,
} from "./types.js";
export { startCapture } from "./capture.js";
export { startVirtualDisplay, type VirtualDisplay } from "./virtualDisplay.js";
// Child processes (ffmpeg, the pointer helper, Xvfb) are signalled when the
// process exits. An application with its own SIGINT/SIGTERM handler can call
// this before exiting; calling process.exit does it too.
export { stopAllChildren } from "./children.js";

export function checkCapture(platform?: Platform, opts?: { systemAudio?: boolean }): Promise<CaptureCheck> {
  return check(platform, opts);
}

/** Linux: pass `{ xDisplay }` to list a display other than $DISPLAY. */
export function listSources(platform?: Platform, opts?: { xDisplay?: string }): Promise<CaptureSource[]> {
  return list(platform, opts);
}

/**
 * Microphone names that `startCapture({ microphone })` accepts:
 * avfoundation audio devices on macOS, dshow audio devices on Windows,
 * PulseAudio sources (or ALSA's "default") on Linux.
 */
export function listMicrophones(platform?: Platform): Promise<string[]> {
  return listMics(platform);
}

/** Linux: list PulseAudio / PipeWire `.monitor` sources for `systemAudio`. */
export function listSystemAudioSources(): Promise<string[]> {
  return listMonitors();
}

/** Linux: the default sink's `.monitor` source name, or null if `pactl` or a sink is unavailable. */
export function defaultSinkMonitor(): Promise<string | null> {
  return getDefaultSinkMonitor();
}

// Lower-level pieces, for tools that build their own command lines.
export {
  audioMixFilter,
  buildFfmpegArgs,
  checkGain,
  pickH264Encoder,
  supportsAmixNormalize,
  videoFilter,
  type CapturePlan,
  type VideoInput,
  type AudioInput,
} from "./ffmpegArgs.js";
export { parsePactlMonitors } from "./sources.js";
export { samplesToEvents, parseSampleLine, type PointerSample } from "./sidecar.js";
