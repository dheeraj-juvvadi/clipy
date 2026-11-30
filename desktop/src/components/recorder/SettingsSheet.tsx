import { useCallback, useEffect, useId, useLayoutEffect, useRef, useState, type ReactNode } from "react";
import { open } from "@tauri-apps/plugin-shell";
import { useTranslations } from "use-intl";
import {
  getClipboardHistoryEnabled,
  getClipboardKeyClash,
  getLoginItemStatus,
  getRecorderShortcuts,
  setClipboardHistoryEnabled,
  setLaunchAtLogin,
  setLocalRetentionDays,
  type AudioDeviceDto,
  type AudioOptionsDto,
  type CameraLookDto,
  type DesktopUser,
  type LoginItemStatus,
  type RecorderShortcutDto,
  type VideoOptionsDto,
  type WebcamDeviceDto,
  type WebcamLayoutDto,
  type WebcamShapeDto,
  type WebcamSizeDto,
  type WindowCaptureModeDto,
} from "../../lib/bridge";
import { formatHotkey } from "../../lib/hotkey";
import { showWhatsNewWindow } from "../../lib/whatsNew";
import { deviceName, isMacOS, isWindows } from "../../lib/platform";
import { LOCALES, LOCALE_INFO, useLanguageChoice, type LanguageChoice } from "../../lib/i18n";
import LocalModePanel from "../LocalModePanel";
import { PlanRow } from "../UpgradePrompt";
import { LOCAL_EDITION } from "../../lib/edition";
import { LocalPreferences } from "../../edition-local/LocalPreferences";
import { CameraLookRows } from "./CameraLookRows";
import { CameraViewRows } from "./CameraViewRows";
import { ShortcutsEditor } from "./ShortcutsEditor";
import { TranscriptionDictionary } from "./TranscriptionDictionary";
import { TranscriptCleanup } from "./TranscriptCleanup";
import { TranscriptionSettings } from "./TranscriptionSettings";
import { WindowCaptureChoice } from "./WindowCaptureChoice";
import { Icon, InlineSelect, PrimaryButton, ScreenHeader, SectionTitle, SettingRow, Switch, Tabs, tabKeyTarget, type IconName } from "./ui";

export type SettingsTab = "enhance" | "video" | "transcription" | "preferences" | "shortcuts";

/**
 * Transcription has its own tab in the official app, Mac and Windows (the
 * Windows app transcribes on the PC with a downloaded model too). Clipy
 * Local keeps its own AI and transcription section under Preferences.
 */
export const HAS_TRANSCRIPTION_TAB = !LOCAL_EDITION;

/** The tabs this build shows, in order. */
export const SETTINGS_TABS: SettingsTab[] = [
  "enhance",
  "video",
  ...(HAS_TRANSCRIPTION_TAB ? (["transcription"] as const) : []),
  "preferences",
  "shortcuts",
];

const TAB_ICONS: Record<SettingsTab, IconName> = {
  enhance: "sparkle",
  video: "video",
  transcription: "waveform",
  preferences: "settings",
  shortcuts: "keyboard",
};

/** The last "Check for updates" run from Settings, shown under that row. */
export interface UpdateCheckView {
  phase: "checking" | "upToDate" | "available" | "error";
  currentVersion?: string;
  latestVersion?: string | null;
  message?: string;
}

/** An action's error, without the "Error: " a rejection carries. */
function errorText(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  return text.replace(/^(Error:\s*)+/, "");
}

/** A tab this build shows; anything else (an old link, Windows) is Enhance. */
export function settingsTabOrDefault(tab: string | null | undefined): SettingsTab {
  return SETTINGS_TABS.find((value) => value === tab) ?? "enhance";
}

export interface SettingsSheetProps {
  onBack: () => void;
  initialTab?: SettingsTab;
  /** "sheet" is the popover's compact Settings; "window" is the full
   *  Settings window: a sidebar of the same tabs and a roomier pane. */
  layout?: "sheet" | "window";
  /** Controlled tab, for the window (Rust can ask it to show a tab). */
  tab?: SettingsTab;
  onTabChange?: (tab: SettingsTab) => void;
  /** The sheet's "Open full settings" control, given the tab on screen. */
  onOpenWindow?: (tab: SettingsTab) => void;
  user: DesktopUser | null;
  version: string | null;
  // Enhance
  cameraLook: CameraLookDto;
  onCameraLook: (look: CameraLookDto) => void;
  // Video & audio
  resolution: number;
  resolutionOptions: Array<{ value: number; label: string; pro: boolean }>;
  isPro: boolean;
  onResolution: (maxHeight: number | null) => void;
  onUpgrade: () => void;
  /** The account's real plan; `isPro` above is the resolution gate, which
   *  local recordings also lift. */
  accountIsPro: boolean;
  onUpgradePlan: () => void;
  countdownSeconds: number;
  onCountdown: (seconds: number) => void;
  webcamMirrored: boolean;
  onMirror: (mirrored: boolean) => void;
  webcamLayout: WebcamLayoutDto;
  webcamShape: WebcamShapeDto;
  webcamSize: WebcamSizeDto;
  onWebcamLayout: (layout: WebcamLayoutDto) => void;
  onWebcamShape: (shape: WebcamShapeDto) => void;
  onWebcamSize: (size: WebcamSizeDto) => void;
  persistWebcamPosition: boolean;
  onPersistWebcamPosition: (enabled: boolean) => Promise<void>;
  audioOptions: AudioOptionsDto;
  onAudioOptions: (next: AudioOptionsDto) => void;
  audioDevices: AudioDeviceDto[];
  webcamDevices: WebcamDeviceDto[];
  webcamDeviceId: string | null;
  onWebcamDevice: (id: string | null) => void;
  onRefreshDevices: () => void;
  devicesRefreshing: boolean;
  videoOptions: VideoOptionsDto;
  onWindowCapture: (mode: WindowCaptureModeDto) => void;
  cameraOnly: boolean;
  // Preferences
  showRecordingControls: boolean;
  onShowRecordingControls: (enabled: boolean) => Promise<void>;
  hotkey: string;
  onHotkeyChange: (hotkey: string) => Promise<void>;
  showInDock: boolean;
  onShowInDock: (enabled: boolean) => Promise<void>;
  openLocalArec: boolean;
  onOpenLocalArec: (enabled: boolean) => Promise<void>;
  screenshotEditor: boolean;
  onScreenshotEditor: (enabled: boolean) => Promise<void>;
  onOpenRecordings: () => void;
  onSetupGuide: () => void;
  onCheckForUpdates: () => void;
  /** The last update check, so its result shows in Settings itself (the
   *  Settings window cannot see the popover's dialog or toast). */
  updateCheck?: UpdateCheckView | null;
  updateInstalling?: boolean;
  onInstallUpdate?: () => Promise<void> | void;
  onSignOut: () => void;
  onSignIn: () => void;
  busy: boolean;
}

/**
 * Settings in five tabs (four in Clipy Local): Enhance,
 * Video & audio, Transcription, Preferences and Shortcuts. The popover shows
 * them as a sheet; the full Settings window (`routes/SettingsWindow.tsx`)
 * renders this same component with `layout="window"`, so both show the same
 * controls wired to the same handlers.
 */
export function SettingsSheet(p: SettingsSheetProps) {
  const t = useTranslations("desktop.settings");
  const language = useLanguageChoice();
  const panelId = useId();
  const dialogRef = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    // Only the sheet is a dialog; the Settings window lays the tabs out itself.
    const dialog = dialogRef.current;
    if (!dialog) return;
    // The official edition can open an in-window update dialog above Settings.
    if (LOCAL_EDITION) dialog.showModal();
    else dialog.show();
    return () => dialog.close();
  }, []);
  const [ownTab, setOwnTab] = useState<SettingsTab>(settingsTabOrDefault(p.initialTab));
  const tab = p.tab ? settingsTabOrDefault(p.tab) : ownTab;
  const setTab = (next: SettingsTab) => {
    setOwnTab(next);
    p.onTabChange?.(next);
  };
  const [loginItem, setLoginItem] = useState<LoginItemStatus | null>(null);
  const [loginItemError, setLoginItemError] = useState<string | null>(null);
  const [saving, setSaving] = useState<string | null>(null);
  const [clipboardHistory, setClipboardHistory] = useState<boolean | null>(null);
  const [clipboardError, setClipboardError] = useState<string | null>(null);
  // Rust owns the retention period: null until the first listing reports it.
  const [retentionDays, setRetentionDays] = useState<number | null>(null);
  const [retentionError, setRetentionError] = useState<string | null>(null);
  // An action that failed (opening a page, the camera look, a switch). Shown
  // at the top of the pane, where it is seen from anywhere in a tab and in
  // the Settings window, which cannot see the popover's error line.
  const [actionError, setActionError] = useState<string | null>(null);
  /** Runs a Settings action and shows its error here if it fails. */
  const act = (action: () => unknown) => {
    setActionError(null);
    Promise.resolve()
      .then(action)
      .catch((err: unknown) => setActionError(errorText(err)));
  };

  // The subtitle names the key that actually opens the picker right now.
  const [clipboardKey, setClipboardKey] = useState<RecorderShortcutDto | null>(null);
  const [clipboardClash, setClipboardClash] = useState<string | null>(null);
  const onShortcutsChange = useCallback((rows: RecorderShortcutDto[]) => {
    setClipboardKey(rows.find((row) => row.action === "clipboard_history") ?? null);
    getClipboardKeyClash().then(setClipboardClash).catch(() => setClipboardClash(null));
  }, []);
  const refreshClipboardKey = useCallback(() => {
    getRecorderShortcuts().then(onShortcutsChange).catch(() => {});
  }, [onShortcutsChange]);

  useEffect(() => {
    const refresh = () => {
      getClipboardHistoryEnabled().then(setClipboardHistory).catch((err) => setClipboardError(String(err)));
      refreshClipboardKey();
    };
    refresh();
    // The popover and the Settings window can both be open: read again on
    // focus so a change made in one shows in the other.
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [refreshClipboardKey]);

  const toggleClipboardHistory = async (enabled: boolean) => {
    setSaving("clipboard");
    setClipboardError(null);
    try {
      await setClipboardHistoryEnabled(enabled);
      setClipboardHistory(enabled);
    } catch (err) {
      setClipboardError(String(err));
      // A partial failure (off, but the file could not be deleted) still
      // changed the state, so show what it is now.
      getClipboardHistoryEnabled().then(setClipboardHistory).catch(() => {});
    } finally {
      setSaving(null);
      refreshClipboardKey();
    }
  };

  const clipboardSubtitle = !clipboardHistory
    ? t("clipboardSubtitle.off", { device: deviceName })
    : clipboardKey?.registered
      ? t("clipboardSubtitle.registered", { hotkey: formatHotkey(clipboardKey.hotkey), device: deviceName })
      : clipboardKey?.hotkey
        ? t("clipboardSubtitle.unavailable", { hotkey: formatHotkey(clipboardKey.hotkey) })
        : t("clipboardSubtitle.noKey");

  useEffect(() => {
    if (isWindows) return;
    let active = true;
    const refresh = () => {
      getLoginItemStatus()
        .then((status) => {
          if (active) setLoginItem(status);
        })
        .catch((err) => {
          if (active) setLoginItemError(String(err));
        });
    };
    refresh();
    window.addEventListener("focus", refresh);
    return () => {
      active = false;
      window.removeEventListener("focus", refresh);
    };
  }, []);

  const chooseRetention = async (days: number) => {
    setSaving("retention");
    setRetentionError(null);
    try {
      await setLocalRetentionDays(days);
      setRetentionDays(days);
    } catch (err) {
      setRetentionError(String(err));
    } finally {
      setSaving(null);
    }
  };

  const guarded = async (key: string, action: () => Promise<void>) => {
    setSaving(key);
    setActionError(null);
    try {
      await action();
    } catch (err) {
      setActionError(errorText(err));
    } finally {
      setSaving(null);
    }
  };

  const initials = (p.user?.name ?? p.user?.email ?? "").split(/[\s._-]+/).filter(Boolean).slice(0, 2).map((s) => s[0]?.toUpperCase() ?? "").join("") || "·";

  const tabs = SETTINGS_TABS.map((value) => ({ value, label: t(`tabs.${value}`) }));

  const body = (
    <>
        {actionError && (
          <div role="alert" className="sticky top-0 z-10 mx-5 mt-3 flex items-start gap-2 rounded-xl bg-flash-50 px-3 py-2 text-[12px] leading-snug text-flash-600 shadow-sm">
            <span className="min-w-0 flex-1 [overflow-wrap:anywhere]">{actionError}</span>
            <button type="button" onClick={() => setActionError(null)} aria-label={t("dismissError")} className="shrink-0 font-semibold hover:underline">
              <Icon name="close" size={14} />
            </button>
          </div>
        )}
        {tab === "enhance" && (
          <div key="enhance" className="clipy-fade-in">
            {/* This switch was decorative: permanently on, disabled, wired to
                nothing, under the claim that noise suppression "runs on every
                recording". None ran — the Mac recorder had no noise processing
                at all — so the app was showing a filter as on that did not
                exist. It is now the real control, and like every filter here it
                is off until the user turns it on. */}
            <SettingRow
              icon="noise"
              title={t("reduceNoise.title")}
              subtitle={
                p.audioOptions.includeMic
                  ? t("reduceNoise.subtitle")
                  : t("reduceNoise.needsMic")
              }
              trailing={
                <Switch
                  checked={p.audioOptions.includeMic && p.audioOptions.reduceNoise}
                  disabled={!p.audioOptions.includeMic}
                  onChange={(v) => p.onAudioOptions({ ...p.audioOptions, reduceNoise: v })}
                  label={t("reduceNoise.title")}
                />
              }
            />
            <CameraLookRows look={p.cameraLook} onChange={(look) => act(() => p.onCameraLook(look))} />
            <SettingRow
              icon="effects"
              title={t("cameraEffects.title")}
              subtitle={t("cameraEffects.subtitle")}
            />
          </div>
        )}

        {tab === "video" && (
          <div key="video" className="clipy-fade-in">
            <SettingRow
              title={t("resolution.title")}
              subtitle={p.isPro ? t("resolution.pro") : t("resolution.free")}
              trailing={
                <InlineSelect<string>
                  ariaLabel={t("resolution.title")}
                  value={String(p.resolution)}
                  onChange={(v) => {
                    const option = p.resolutionOptions.find((o) => String(o.value) === v);
                    if (!option) return;
                    if (option.pro && !p.isPro) {
                      act(p.onUpgrade);
                      return;
                    }
                    p.onResolution(option.value === 0 ? null : option.value);
                  }}
                  items={p.resolutionOptions.map((o) => ({ value: String(o.value), label: o.pro && !p.isPro ? t("resolution.proSuffix", { label: o.label }) : o.label }))}
                />
              }
            />
            {/* The Windows app always records a window as a fixed area. */}
            {!isWindows && (
              <SettingRow
                title={t("windowRecording.title")}
                subtitle={t("windowRecording.subtitle")}
              >
                <WindowCaptureChoice value={p.videoOptions.windowCapture} onChange={p.onWindowCapture} />
              </SettingRow>
            )}
            <SettingRow
              title={t("countdown.title")}
              subtitle={t("countdown.subtitle")}
              trailing={
                <InlineSelect<string>
                  ariaLabel={t("countdown.label")}
                  value={String(p.countdownSeconds)}
                  onChange={(v) => p.onCountdown(Number(v))}
                  items={[
                    { value: "0", label: t("countdown.off") },
                    ...[3, 5, 10].map((seconds) => ({ value: String(seconds), label: t("countdown.seconds", { seconds }) })),
                  ]}
                />
              }
            />
            <CameraViewRows
              layout={p.webcamLayout}
              shape={p.webcamShape}
              size={p.webcamSize}
              onLayout={p.onWebcamLayout}
              onShape={p.onWebcamShape}
              onSize={p.onWebcamSize}
            />
            <SettingRow
              title={t("flip.title")}
              subtitle={t("flip.subtitle")}
              trailing={<Switch checked={p.webcamMirrored} onChange={(v) => act(() => p.onMirror(v))} label={t("flip.title")} />}
            />
            <SettingRow
              title={t("persistBubble.title")}
              subtitle={t("persistBubble.subtitle")}
              trailing={
                <Switch
                  checked={p.persistWebcamPosition}
                  busy={saving === "bubble-position"}
                  onChange={(v) => void guarded("bubble-position", () => p.onPersistWebcamPosition(v))}
                  label={t("persistBubble.title")}
                />
              }
            />
            <SettingRow
              title={t("systemAudio.title")}
              subtitle={p.cameraOnly ? t("systemAudio.cameraOnly") : t("systemAudio.subtitle")}
              trailing={
                <Switch
                  checked={!p.cameraOnly && p.audioOptions.includeSystemAudio}
                  disabled={p.cameraOnly}
                  onChange={(v) => p.onAudioOptions({ ...p.audioOptions, includeSystemAudio: v })}
                  label={t("systemAudio.title")}
                />
              }
            />
            <SettingRow
              title={t("camera.title")}
              subtitle={p.webcamDevices.length === 0 ? t("camera.none") : t("camera.found", { count: p.webcamDevices.length })}
              trailing={
                <InlineSelect<string>
                  ariaLabel={t("camera.title")}
                  value={p.webcamDeviceId ?? ""}
                  onChange={(v) => p.onWebcamDevice(v || null)}
                  items={[{ value: "", label: t("systemDefault") }, ...p.webcamDevices.map((d) => ({ value: d.id, label: d.name }))]}
                />
              }
            />
            <SettingRow
              title={t("microphone.title")}
              trailing={
                <InlineSelect<string>
                  ariaLabel={t("microphone.title")}
                  value={p.audioOptions.includeMic ? p.audioOptions.micDeviceId ?? "" : "off"}
                  onChange={(v) =>
                    p.onAudioOptions(
                      v === "off"
                        ? { ...p.audioOptions, includeMic: false, micDeviceId: null }
                        : { ...p.audioOptions, includeMic: true, micDeviceId: v || null },
                    )
                  }
                  items={[
                    { value: "", label: t("systemDefault") },
                    ...p.audioDevices.map((d) => ({ value: d.id, label: d.name })),
                    { value: "off", label: t("microphone.none") },
                  ]}
                />
              }
            >
              <button type="button" onClick={() => act(p.onRefreshDevices)} disabled={p.devicesRefreshing} className="text-[12px] font-medium text-sheet-link hover:underline disabled:opacity-50">
                {p.devicesRefreshing ? t("refreshing") : t("refreshDevices")}
              </button>
            </SettingRow>
            <SettingRow
              title={t("setup.title")}
              subtitle={t("setup.subtitle", { os: isWindows ? "Windows" : "macOS" })}
            >
              <button type="button" onClick={() => act(p.onSetupGuide)} className="rounded-lg bg-row px-2.5 py-1 text-[12px] font-medium text-ink-text hover:bg-row-hover">
                {t("setup.open")}
              </button>
            </SettingRow>
          </div>
        )}

        {tab === "transcription" && HAS_TRANSCRIPTION_TAB && (
          <div key="transcription" className="clipy-fade-in pb-4">
            <TranscriptionSettings heading={t("transcriptionTab.modelTitle")} />
            <SectionTitle>{t("transcriptionTab.wordsTitle")}</SectionTitle>
            <TranscriptCleanup />
            <TranscriptionDictionary />
          </div>
        )}

        {tab === "shortcuts" && (
          <div key="shortcuts" className="clipy-fade-in pb-4">
            <p className="px-5 pb-1 pt-4 text-[12px] leading-snug text-ink-secondary">{t("shortcutsHint")}</p>
            <ShortcutsEditor
              stopHotkey={p.hotkey}
              onStopHotkeyChange={p.onHotkeyChange}
              onChange={onShortcutsChange}
              clipboardHistoryEnabled={clipboardHistory}
            />
          </div>
        )}

        {tab === "preferences" && (
          <div key="preferences" className="clipy-fade-in pb-4">
            {!LOCAL_EDITION && <div className="flex items-center gap-4 px-5 pt-5">
              {/* Pro looks like the website's avatar: a brand-gradient ring and a
                  crown dot (components/ProfileAvatar.tsx). */}
              <span className="relative inline-flex shrink-0" title={p.user && p.accountIsPro ? "Clipy Pro" : undefined /* product name */}>
                {p.user && p.accountIsPro && <span aria-hidden className="absolute -inset-1 rounded-full bg-gradient-flash" />}
                {p.user?.avatar_url ? (
                  <img src={p.user.avatar_url} alt="" className={`h-[64px] w-[64px] shrink-0 rounded-full object-cover ${p.user && p.accountIsPro ? "relative ring-2 ring-sheet-bg" : ""}`} />
                ) : (
                  <span className={`flex h-[64px] w-[64px] shrink-0 items-center justify-center rounded-full bg-flash-500 text-[22px] font-bold text-white ${p.user && p.accountIsPro ? "relative ring-2 ring-sheet-bg" : ""}`}>{initials}</span>
                )}
                {p.user && p.accountIsPro && (
                  <span className="absolute -bottom-0.5 -right-0.5 flex h-6 w-6 items-center justify-center rounded-full bg-spark-500 text-ink-text ring-2 ring-sheet-bg">
                    <Icon name="crown" size={13} />
                  </span>
                )}
              </span>
              <div className="min-w-0 flex-1">
                <div className="truncate text-[16px] font-semibold text-ink-text">{p.user?.name ?? p.user?.email ?? t("notSignedIn")}</div>
                <div className="truncate text-[14px] text-ink-secondary">{p.user ? p.user.email : t("signInToCloud")}</div>
              </div>
              {/* Sign out sits beside the account it signs out of, not only at
                  the foot of this long tab where QA teams could not find it. */}
              {p.user && (
                <button
                  type="button"
                  onClick={() => act(p.onSignOut)}
                  disabled={p.busy}
                  className="shrink-0 rounded-full border border-strong px-3.5 py-1.5 text-[13px] font-semibold text-ink-text transition-colors hover:border-flash-500/50 hover:bg-flash-500/10 hover:text-flash-600 disabled:opacity-50"
                >
                  {t("signOut")}
                </button>
              )}
            </div>}
            {!LOCAL_EDITION && p.user && !p.accountIsPro && <PlanRow onUpgrade={() => act(p.onUpgradePlan)} />}

            <SectionTitle>{t("sections.language")}</SectionTitle>
            <SettingRow
              title={t("language.title")}
              subtitle={t("language.subtitle", { os: isWindows ? "Windows" : "macOS" })}
              trailing={
                <InlineSelect<string>
                  ariaLabel={t("language.label")}
                  value={language.choice}
                  onChange={(v) => language.setChoice(v as LanguageChoice)}
                  items={[
                    { value: "system", label: t("systemDefault") },
                    // Each language in its own name, so anyone can find theirs.
                    ...LOCALES.map((locale) => ({ value: locale, label: LOCALE_INFO[locale].nativeName })),
                  ]}
                />
              }
            />

            <SectionTitle>{t("sections.system")}</SectionTitle>
            {!isWindows && (
              <SettingRow
                title={t("launchAtLogin.title")}
                subtitle={
                  loginItem === "requiresApproval"
                    ? t("launchAtLogin.approval")
                    : loginItem === "unavailable"
                      ? t("launchAtLogin.unavailable")
                      : t("launchAtLogin.subtitle")
                }
                trailing={
                  <Switch
                    checked={loginItem === "enabled" || loginItem === "requiresApproval"}
                    disabled={loginItem === null || loginItem === "unavailable"}
                    busy={saving === "login"}
                    onChange={(v) => void guarded("login", async () => setLoginItem(await setLaunchAtLogin(v)))}
                    label={t("launchAtLogin.title")}
                  />
                }
              />
            )}
            <SettingRow
              title={t("showInDock.title")}
              subtitle={t("showInDock.subtitle")}
              trailing={<Switch checked={p.showInDock} busy={saving === "dock"} onChange={(v) => void guarded("dock", () => p.onShowInDock(v))} label={t("showInDock.title")} />}
            />
            {loginItemError && <p role="alert" className="px-5 pt-2 text-[12px] text-flash-600">{loginItemError}</p>}

            <SectionTitle>{t("sections.recording")}</SectionTitle>
            <SettingRow
              title={t("recordingControls.title")}
              subtitle={t("recordingControls.subtitle")}
              trailing={
                <Switch
                  checked={p.showRecordingControls}
                  busy={saving === "controls"}
                  onChange={(v) => void guarded("controls", () => p.onShowRecordingControls(v))}
                  label={t("recordingControls.title")}
                />
              }
            />

            <SectionTitle>{t("sections.screenshots")}</SectionTitle>
            <SettingRow
              title={t("annotate.title")}
              subtitle={t("annotate.subtitle")}
              trailing={
                <Switch
                  checked={p.screenshotEditor}
                  busy={saving === "screenshot-editor"}
                  onChange={(v) => void guarded("screenshot-editor", () => p.onScreenshotEditor(v))}
                  label={t("annotate.title")}
                />
              }
            />

            <SectionTitle>{t("sections.clipboard")}</SectionTitle>
            <SettingRow
              title={t("clipboardHistory")}
              subtitle={clipboardSubtitle}
              trailing={
                <Switch
                  checked={clipboardHistory ?? false}
                  disabled={clipboardHistory === null}
                  busy={saving === "clipboard"}
                  onChange={(v) => void toggleClipboardHistory(v)}
                  label={t("clipboardHistory")}
                />
              }
            />
            {clipboardHistory && clipboardKey?.hotkey && clipboardClash && (
              <p className="px-5 pt-2 text-[12px] leading-snug text-flash-600">
                {t("clipboardClash", { app: clipboardClash, hotkey: formatHotkey(clipboardKey.hotkey) })}
              </p>
            )}
            {clipboardError && <p role="alert" className="px-5 pt-2 text-[12px] text-flash-600">{clipboardError}</p>}


            <SectionTitle>{t("sections.recordingsOnDevice", { device: deviceName })}</SectionTitle>
            <div className="flex gap-3 px-5 pb-2">
              <span className="mt-0.5 shrink-0 text-ink-secondary">
                <Icon name="info" size={18} />
              </span>
              <p className="text-[12px] leading-snug text-ink-secondary">
                {retentionDays !== null && (retentionDays === 0
                  ? t(LOCAL_EDITION ? "localEditionInfoNever" : "localInfoNever", { device: deviceName })
                  : t(LOCAL_EDITION ? "localEditionInfo" : "localInfo", { device: deviceName, days: retentionDays }))}
                {!LOCAL_EDITION && isWindows && ` ${t("localInfoWindows")}`}
              </p>
            </div>
            {retentionDays !== null && (
              <SettingRow
                title={t("retention.title")}
                subtitle={t("retention.subtitle")}
                trailing={
                  <InlineSelect<string>
                    ariaLabel={t("retention.title")}
                    value={String(retentionDays)}
                    onChange={(v) => {
                      if (saving !== "retention") void chooseRetention(Number(v));
                    }}
                    items={[
                      ...[7, 14, 30].map((days) => ({ value: String(days), label: t("retention.days", { days }) })),
                      { value: "0", label: t("retention.never") },
                    ]}
                  />
                }
              />
            )}
            {retentionError && <p role="alert" className="px-5 pt-2 text-[12px] text-flash-600">{retentionError}</p>}
            <SettingRow
              title={t("openArec.title")}
              subtitle={t("openArec.subtitle")}
              trailing={
                <Switch
                  checked={p.openLocalArec}
                  busy={saving === "arec"}
                  onChange={(v) => void guarded("arec", () => p.onOpenLocalArec(v))}
                  label={t("openArec.title")}
                />
              }
            />
            <div className="[&>section]:mx-5 [&>section]:mt-0">
              <LocalModePanel signedIn={LOCAL_EDITION || Boolean(p.user)} onRetentionDays={setRetentionDays} />
            </div>

            {LOCAL_EDITION ? <LocalPreferences version={p.version} onWhatsNew={() => void showWhatsNewWindow().catch(() => {})} /> : <SectionTitle>{t("sections.clipy")}</SectionTitle>}
            {!LOCAL_EDITION && <LinkRow label={t("links.recordings")} hint={t("links.recordingsHint")} onClick={() => act(p.onOpenRecordings)} />}
            {!LOCAL_EDITION && <LinkRow label={t("links.whatsNew")} hint={t("links.whatsNewHint")} onClick={() => void showWhatsNewWindow().catch(() => {})} />}
            {!LOCAL_EDITION && <LinkRow label={t("links.updates")} hint={p.version ? t("links.version", { version: p.version }) : t("links.latest")} onClick={() => act(p.onCheckForUpdates)} />}
            {!LOCAL_EDITION && p.updateCheck && (
              <UpdateCheckStatus
                check={p.updateCheck}
                installing={Boolean(p.updateInstalling)}
                onInstall={() => act(() => p.onInstallUpdate?.())}
              />
            )}
            {!LOCAL_EDITION && <LinkRow label={t("links.privacy")} hint={t("links.privacyHint")} onClick={() => void open("https://clipy.online/privacy").catch(() => {})} />}

            {!LOCAL_EDITION && <div className="flex gap-3 px-5 pt-5">
              {p.user ? (
                <>
                  <button type="button" onClick={() => act(p.onSignOut)} disabled={p.busy} className="flex-1 rounded-full border border-strong py-2.5 text-[15px] font-semibold text-ink-text hover:bg-row disabled:opacity-50">
                    {t("signOut")}
                  </button>
                  <button type="button" onClick={() => void open("https://clipy.online/profile").catch(() => {})} className="flex-1 rounded-full bg-flash-500 py-2.5 text-[15px] font-semibold text-white hover:bg-flash-600">
                    {t("editAccount")}
                  </button>
                </>
              ) : (
                <div className="flex-1">
                  <PrimaryButton onClick={() => act(p.onSignIn)} disabled={p.busy}>{t("signIn")}</PrimaryButton>
                </div>
              )}
            </div>}
          </div>
        )}
    </>
  );

  if (p.layout === "window") {
    return <SettingsWindowLayout title={t("title")} tabs={tabs} tab={tab} onTab={setTab} body={body} panelId={panelId} />;
  }

  return (
    <dialog
      ref={dialogRef}
      aria-label={t("title")}
      className="clipy-sheet clipy-settings m-0 h-full max-h-none w-full max-w-none border-0 p-0 text-inherit backdrop:bg-transparent"
      onCancel={(event) => { event.preventDefault(); p.onBack(); }}
      onKeyDown={(event) => {
        if (!LOCAL_EDITION || event.key !== "Tab" || event.defaultPrevented || event.ctrlKey || event.altKey || event.metaKey) return;
        // WKWebView otherwise visits the web area and the dialog itself
        // between the last and first controls of a modal sheet.
        const controls = Array.from(event.currentTarget.querySelectorAll<HTMLElement>(
          ":is(button, input, textarea, select, a[href], [tabindex]):not(:disabled)",
        )).filter((element) => element.tabIndex >= 0 && element.getClientRects().length > 0);
        const first = controls[0];
        const last = controls[controls.length - 1];
        if (event.target !== (event.shiftKey ? first : last)) return;
        event.preventDefault();
        (event.shiftKey ? last : first).focus();
      }}
    >
      <ScreenHeader
        title={t("title")}
        onBack={p.onBack}
        trailing={
          p.onOpenWindow && (
            <button
              type="button"
              onClick={() => p.onOpenWindow?.(tab)}
              title={t("openWindowHint")}
              className="flex shrink-0 items-center gap-1.5 rounded-full px-2.5 py-1.5 text-[12px] font-semibold text-sheet-link hover:bg-row"
            >
              <Icon name="expand" size={14} />
              {t("openWindow")}
            </button>
          )
        }
      />
      <Tabs panelId={panelId} label={t("title")} tabs={tabs} value={tab} onChange={setTab} />
      <div id={panelId} role="tabpanel" aria-labelledby={`${panelId}-${tab}`} className="clipy-scroll">
        {body}
      </div>
    </dialog>
  );
}

/**
 * The full Settings window: the tabs as a sidebar (same order and labels as
 * the sheet) and the selected tab in a wide, scrolling pane, after Cap's
 * settings window. On macOS the title bar is hidden and the sidebar and
 * heading are drag regions, like the setup and What's new windows.
 */
function SettingsWindowLayout({
  title,
  tabs,
  tab,
  onTab,
  body,
  panelId,
}: {
  title: string;
  tabs: Array<{ value: SettingsTab; label: string }>;
  tab: SettingsTab;
  onTab: (tab: SettingsTab) => void;
  body: ReactNode;
  panelId: string;
}) {
  const buttons = useRef<Array<HTMLButtonElement | null>>([]);
  const current = tabs.find((item) => item.value === tab)?.label ?? title;
  return (
    <main className="clipy-settings flex h-screen w-screen overflow-hidden bg-surface text-ink-text">
      <nav
        data-tauri-drag-region
        aria-label={title}
        className={`flex w-[220px] shrink-0 select-none flex-col border-r border-subtle bg-canvas px-3 pb-5 ${isMacOS ? "pt-12" : "pt-6"}`}
      >
        <p data-tauri-drag-region className="mb-3 px-2.5 text-[11px] font-semibold uppercase tracking-[0.12em] text-ink-muted">
          {title}
        </p>
        <div className="flex flex-col gap-0.5" role="tablist" aria-label={title} aria-orientation="vertical">
          {tabs.map((item, i) => {
            const active = item.value === tab;
            return (
              <button
                key={item.value}
                ref={(el) => {
                  buttons.current[i] = el;
                }}
                type="button"
                role="tab"
                id={`${panelId}-${item.value}`}
                aria-controls={panelId}
                tabIndex={active ? 0 : -1}
                onKeyDown={(event) => {
                  const next = tabKeyTarget(event.key, i, tabs.length, "vertical");
                  if (next === null) return;
                  event.preventDefault();
                  buttons.current[next]?.focus();
                  onTab(tabs[next].value);
                }}
                aria-selected={active}
                onClick={() => onTab(item.value)}
                className={`flex w-full items-center gap-2.5 rounded-lg px-2.5 py-2 text-left text-[13.5px] transition-colors focus:outline-none focus-visible:ring-2 focus-visible:ring-flash-500/50 ${
                  active
                    ? "bg-surface font-semibold text-ink-text shadow-[0_1px_2px_rgba(10,13,22,0.08)]"
                    : "text-ink-secondary hover:bg-surface/60 hover:text-ink-text"
                }`}
              >
                <Icon name={TAB_ICONS[item.value]} size={17} className={active ? "text-flash-600" : undefined} />
                <span className="min-w-0 flex-1 truncate">{item.label}</span>
              </button>
            );
          })}
        </div>
      </nav>
      <section className="flex min-w-0 flex-1 flex-col">
        <header data-tauri-drag-region className={`shrink-0 select-none border-b border-subtle px-8 pb-3 ${isMacOS ? "pt-9" : "pt-6"}`}>
          <h1 data-tauri-drag-region className="text-[22px] font-bold tracking-tight text-ink-text">
            {current}
          </h1>
        </header>
        <div id={panelId} role="tabpanel" aria-labelledby={`${panelId}-${tab}`} className="clipy-scroll">
          <div className="mx-auto w-full max-w-[680px] px-3 pb-8">{body}</div>
        </div>
      </section>
    </main>
  );
}

/** The result of "Check for updates", under that row. */
function UpdateCheckStatus({ check, installing, onInstall }: { check: UpdateCheckView; installing: boolean; onInstall: () => void }) {
  const t = useTranslations("desktop.settings.updateCheck");
  const text =
    check.phase === "checking"
      ? t("checking")
      : check.phase === "upToDate"
        ? t("upToDate", { version: check.currentVersion ?? "" })
        : check.phase === "available"
          ? t("available", { version: check.latestVersion ?? "" })
          : check.message ?? t("failed");
  return (
    <div role="status" className="flex items-center gap-3 border-b border-subtle px-5 py-3">
      <span className={`min-w-0 flex-1 text-[12px] leading-snug [overflow-wrap:anywhere] ${check.phase === "error" ? "text-flash-600" : "text-ink-secondary"}`}>{text}</span>
      {check.phase === "available" && (
        <button
          type="button"
          onClick={onInstall}
          disabled={installing}
          className="shrink-0 rounded-full bg-flash-500 px-3 py-1.5 text-[12px] font-semibold text-white hover:bg-flash-600 disabled:opacity-50"
        >
          {installing ? t("installing") : t("install")}
        </button>
      )}
    </div>
  );
}

function LinkRow({ label, hint, onClick }: { label: string; hint: string; onClick: () => void }) {
  return (
    <button type="button" onClick={onClick} className="flex w-full items-center gap-3 border-b border-subtle px-5 py-3 text-left hover:bg-row">
      <span className="min-w-0 flex-1">
        <span className="block text-[15px] font-semibold text-ink-text">{label}</span>
        <span className="block text-[12px] text-ink-secondary">{hint}</span>
      </span>
      <Icon name="external" size={18} className="text-ink-secondary" />
    </button>
  );
}
