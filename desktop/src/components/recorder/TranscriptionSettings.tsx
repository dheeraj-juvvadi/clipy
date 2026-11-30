import { useCallback, useEffect, useState, type ReactNode } from "react";
import { useTranslations } from "use-intl";
import {
  cancelTranscriptionModelDownload,
  deleteTranscriptionModel,
  downloadTranscriptionModel,
  getTranscriptionSettings,
  onModelAutoDownload,
  onTranscriptionModelProgress,
  removeTranscriptionModel,
  setTranscriptionEngine,
  type TranscriptionModelDto,
  type TranscriptionSettingsDto,
} from "../../lib/bridge";
import { isWindows } from "../../lib/platform";
import { InlineSelect, SectionTitle, SettingRow } from "./ui";

const APPLE = "apple";
const LINK = "text-[13px] font-medium text-sheet-link hover:underline disabled:opacity-50";
const DANGER = "text-[13px] font-semibold text-flash-600 hover:underline disabled:opacity-50";

function megabytes(bytes: number): string {
  return `${Math.round(bytes / 1_000_000)} MB`;
}

function Badge({ children, tone }: { children: ReactNode; tone: "flash" | "ok" }) {
  const look = tone === "flash" ? "bg-flash-50 text-flash-600" : "bg-emerald-50 text-emerald-700";
  return <span className={`rounded-full px-2 py-0.5 text-[11px] font-semibold ${look}`}>{children}</span>;
}

/**
 * Settings → Transcription.
 *
 * Mac: the default model for this Mac on top, marked Recommended (Parakeet
 * English on the Neural Engine on Apple silicon, the Parakeet 110M word-list
 * model anywhere else), then "Other models": the other models this Mac can
 * run and Apple's built-in speech recognition. Each model has Download, Use
 * and Remove. The default model also downloads by itself in the background
 * (the Rust side, `model_auto_download`); this page shows that download's
 * progress and Cancel like any other. A finished download becomes the
 * engine unless one was chosen meanwhile, so the page never selects a model
 * itself. Removing the model in use goes back to Apple, and the default
 * model never downloads by itself again once removed.
 *
 * Windows: the built-in engine (stored as `apple` too) is Clipy's online
 * transcript of a Local recording; a downloaded model transcribes on the PC
 * instead, and Dictate needs one. It lists the model recommended for the
 * PC's language (and the model in use when it is another one), each with
 * Download and Delete; nothing downloads by itself there.
 */
export function TranscriptionSettings({ heading }: { heading?: string } = {}) {
  const t = useTranslations("desktop.settings.transcription");
  const [settings, setSettings] = useState<TranscriptionSettingsDto | null>(null);
  const [progress, setProgress] = useState<Record<string, number>>({});
  const [error, setError] = useState<string | null>(null);
  const [confirming, setConfirming] = useState<string | null>(null);
  const [busy, setBusy] = useState<string | null>(null);

  const refresh = useCallback(() => {
    getTranscriptionSettings()
      .then(setSettings)
      .catch((err) => setError(String(err)));
  }, []);
  useEffect(() => {
    refresh();
    // The popover and the Settings window can both show this: read again on
    // focus so a model chosen in one is the one shown in the other.
    window.addEventListener("focus", refresh);
    return () => window.removeEventListener("focus", refresh);
  }, [refresh]);

  useEffect(() => {
    const unlisten = onTranscriptionModelProgress((event) => {
      if (event.state === "downloading") {
        setProgress((current) => ({ ...current, [event.model]: event.fraction }));
        return;
      }
      setProgress(({ [event.model]: _done, ...rest }) => rest);
      refresh();
    });
    // The automatic download starting, pausing or switching the engine.
    const unlistenAuto = onModelAutoDownload(() => refresh());
    return () => {
      void unlisten.then((stop) => stop());
      void unlistenAuto.then((stop) => stop());
    };
  }, [refresh]);

  const choose = useCallback(async (engine: string) => {
    setError(null);
    try {
      setSettings(await setTranscriptionEngine(engine));
    } catch (err) {
      setError(String(err));
    }
  }, []);

  const download = useCallback(
    async (model: string) => {
      setError(null);
      setProgress((current) => ({ ...current, [model]: 0 }));
      refresh();
      try {
        await downloadTranscriptionModel(model);
      } catch (err) {
        const message = String(err);
        if (!message.includes("cancelled")) setError(message);
      } finally {
        setProgress(({ [model]: _done, ...rest }) => rest);
        refresh();
      }
    },
    [refresh],
  );

  const remove = useCallback(async (model: string) => {
    setError(null);
    if (isWindows) {
      try {
        setSettings(await deleteTranscriptionModel(model));
      } catch (err) {
        setError(String(err));
      }
      return;
    }
    setBusy(model);
    try {
      setSettings(await removeTranscriptionModel(model));
    } catch (err) {
      setError(String(err));
    } finally {
      setBusy(null);
      setConfirming(null);
    }
  }, []);

  if (!settings?.supported) return null;
  const installed = settings.models.filter((model) => model.installed);
  const engines = [
    { value: APPLE, label: isWindows ? t("engine.builtInWindows") : t("engine.apple") },
    ...installed.map((model) => ({ value: model.id, label: model.label })),
  ];
  const recommended = settings.models.filter((model) => model.recommended);
  const others = settings.models.filter((model) => !model.recommended);

  const title = (label: string, badges: ReactNode) => (
    <span className="inline-flex flex-wrap items-center gap-2">
      <span>{label}</span>
      {badges}
    </span>
  );

  const modelRow = (model: TranscriptionModelDto) => {
    const fraction = progress[model.id];
    const downloading = model.downloading || fraction !== undefined;
    const extra = model.installed ? model.extraBytes : undefined;
    const active = settings.engine === model.id;
    const scope = model.scope ? t(`scope.${model.scope}`) : null;
    const status = downloading
      ? t("model.downloading", { percent: Math.round((fraction ?? 0) * 100) })
      : extra
        ? t("model.needsDictionary", { size: megabytes(extra) })
        : model.installed
          ? t("model.installed", {
              size: megabytes(isWindows ? model.sizeBytes : (model.diskBytes ?? model.sizeBytes)),
            })
          : t("model.size", { size: megabytes(model.sizeBytes) });
    // Windows keeps one-click Delete and the engine menu, and shows each
    // model's languages like the Mac now that it lists several.
    const subtitle = scope && !downloading && !extra ? `${scope} · ${status}` : status;
    let trailing: ReactNode = null;
    if (downloading) {
      trailing = (
        <button type="button" onClick={() => void cancelTranscriptionModelDownload(model.id)} className={LINK}>
          {t("model.cancel")}
        </button>
      );
    } else if (!model.installed) {
      trailing = (
        <button type="button" onClick={() => void download(model.id)} className={LINK}>
          {t("model.download")}
        </button>
      );
    } else if (isWindows) {
      // One click deletes; the engine menu above chooses.
      trailing = (
        <button type="button" onClick={() => void remove(model.id)} className={LINK}>
          {t("model.delete")}
        </button>
      );
    } else if (confirming === model.id) {
      trailing = (
        <span className="inline-flex items-center gap-3">
          <button
            type="button"
            onClick={() => void remove(model.id)}
            disabled={busy === model.id}
            className={DANGER}
          >
            {t("model.confirmRemove")}
          </button>
          <button type="button" onClick={() => setConfirming(null)} className={LINK}>
            {t("model.keep")}
          </button>
        </span>
      );
    } else {
      trailing = (
        <span className="inline-flex items-center gap-3">
          {extra ? (
            <button type="button" onClick={() => void download(model.id)} className={LINK}>
              {t("model.addDictionary")}
            </button>
          ) : (
            !active && (
              <button type="button" onClick={() => void choose(model.id)} className={LINK}>
                {t("model.use")}
              </button>
            )
          )}
          {model.removable && (
            <button type="button" onClick={() => setConfirming(model.id)} className={LINK}>
              {t("model.remove")}
            </button>
          )}
        </span>
      );
    }
    return (
      <SettingRow
        key={model.id}
        title={title(
          model.label,
          <>
            {model.recommended && <Badge tone="flash">{t("recommended")}</Badge>}
            {active && !isWindows && <Badge tone="ok">{t("inUse")}</Badge>}
          </>,
        )}
        subtitle={subtitle}
        trailing={trailing}
      />
    );
  };

  const appleActive = settings.engine === APPLE;
  const appleRow = (
    <SettingRow
      key={APPLE}
      title={title(t("engine.apple"), appleActive && <Badge tone="ok">{t("inUse")}</Badge>)}
      subtitle={t("apple.subtitle")}
      trailing={
        appleActive ? null : (
          <button type="button" onClick={() => void choose(APPLE)} className={LINK}>
            {t("model.use")}
          </button>
        )
      }
    />
  );

  return (
    <>
      <SectionTitle>{heading ?? t("title")}</SectionTitle>
      <p className="px-5 pb-1 text-[12px] leading-snug text-ink-secondary">
        {isWindows ? t("introWindows") : t("intro")}
      </p>
      <SettingRow
        title={t("engine.title")}
        subtitle={
          settings.engine === APPLE
            ? isWindows
              ? t("engine.builtInWindowsHint")
              : t("engine.appleHint")
            : t("engine.modelHint")
        }
        trailing={
          <InlineSelect<string>
            value={settings.engine}
            ariaLabel={t("engine.title")}
            items={engines}
            onChange={(engine) => void choose(engine)}
          />
        }
      />
      {isWindows ? (
        settings.models.map(modelRow)
      ) : (
        <>
          {recommended.map(modelRow)}
          {settings.models.length > 0 && (
            <>
              <p className="px-5 pb-1 pt-4 text-[11px] font-semibold uppercase tracking-[0.08em] text-ink-muted">
                {t("otherModels")}
              </p>
              {others.map(modelRow)}
              {appleRow}
            </>
          )}
        </>
      )}
      {error && <p className="px-5 pt-2 text-[12px] text-flash-600">{error}</p>}
    </>
  );
}
