import { useCallback, useEffect, useState, type FormEvent } from "react";
import { useTranslations } from "use-intl";
import {
  acceptTranscriptionSuggestion,
  dismissTranscriptionSuggestion,
  getTranscriptionDictionary,
  getTranscriptionSettings,
  onTranscriptionDictionaryChanged,
  onTranscriptionModelProgress,
  setTranscriptionDictionary,
  setTranscriptionScreenNames,
  setTranscriptionDictionaryLearning,
  type DictionaryEntryDto,
  type DictionarySuggestionDto,
  type TranscriptionDictionaryDto,
  type TranscriptionModelDto,
} from "../../lib/bridge";
import { isWindows } from "../../lib/platform";
import { SettingRow, Switch } from "./ui";

const FIELD =
  "w-full rounded-xl bg-row px-3 py-2 text-[14px] text-ink-text placeholder:text-ink-muted focus:outline-none focus:ring-2 focus:ring-flash-500/50";
const LINK = "text-[13px] font-medium text-sheet-link hover:underline disabled:opacity-50";

/** "clippy, klippy" → ["clippy", "klippy"]. */
function splitSpellings(value: string): string[] {
  return value
    .split(",")
    .map((part) => part.trim())
    .filter(Boolean);
}

/** The entry's word and spellings the spelling pass cannot use. */
function unusableIn(entry: DictionaryEntryDto, unusable: string[]): string[] {
  return [entry.word, ...entry.soundsLike].filter((spelling) => unusable.includes(spelling));
}

/**
 * Settings → Transcription → Dictionary: words local
 * transcripts should spell right. Apple Speech listens for them, and every
 * local transcript gets them spelled as typed. Collapsed until opened, since
 * most people never need it. Rendered where a local engine reads it (macOS).
 *
 * "Learn from my edits" (on by default in the official app) adds words
 * corrected after a Talk paste at once, with Undo in a corner pop-up.
 * Suggestions saved before that change still wait here for Add or Dismiss.
 *
 * With a downloaded model chosen, a line says whether it hears the words
 * while it transcribes (Parakeet English with its dictionary helper, the
 * Parakeet 110M fallback that takes them as hotwords) or only gets the
 * spelling pass afterwards (Parakeet 25 languages, Whisper), where Sounds
 * like spellings do the work.
 */
export function TranscriptionDictionary() {
  const t = useTranslations("desktop.settings.transcription.dictionary");
  const [dictionary, setDictionary] = useState<TranscriptionDictionaryDto | null>(null);
  const [open, setOpen] = useState(false);
  const [word, setWord] = useState("");
  const [soundsLike, setSoundsLike] = useState("");
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [model, setModel] = useState<TranscriptionModelDto | null>(null);

  // The engine in use, read again when the editor opens and after a model
  // download, since Settings → Transcription can change it meanwhile.
  const loadModel = useCallback(() => {
    getTranscriptionSettings()
      .then((settings) => setModel(settings.models.find((m) => m.id === settings.engine) ?? null))
      .catch(() => setModel(null));
  }, []);
  useEffect(() => {
    if (open) loadModel();
  }, [loadModel, open]);
  useEffect(() => {
    const unlisten = onTranscriptionModelProgress((event) => {
      if (event.state !== "downloading") loadModel();
    });
    return () => {
      void unlisten.then((stop) => stop());
    };
  }, [loadModel]);

  useEffect(() => {
    const load = () =>
      getTranscriptionDictionary()
        .then(setDictionary)
        .catch((err) => setError(String(err)));
    void load();
    // A Talk paste can leave new suggestions while Settings is open.
    const unlisten = onTranscriptionDictionaryChanged(() => void load());
    // Also shown in the Settings window: read again on focus.
    const onFocus = () => {
      void load();
      loadModel();
    };
    window.addEventListener("focus", onFocus);
    return () => {
      void unlisten.then((stop) => stop());
      window.removeEventListener("focus", onFocus);
    };
  }, [loadModel]);

  /** Runs one dictionary change and shows its result or its error. */
  const run = useCallback(async (change: () => Promise<TranscriptionDictionaryDto>) => {
    setSaving(true);
    setError(null);
    try {
      setDictionary(await change());
      return true;
    } catch (err) {
      setError(String(err));
      return false;
    } finally {
      setSaving(false);
    }
  }, []);

  const save = useCallback(
    (entries: DictionaryEntryDto[]) => run(() => setTranscriptionDictionary(entries)),
    [run],
  );

  const accept = useCallback(
    (suggestion: DictionarySuggestionDto) => void run(() => acceptTranscriptionSuggestion(suggestion)),
    [run],
  );

  const dismiss = useCallback(
    (suggestion: DictionarySuggestionDto) => void run(() => dismissTranscriptionSuggestion(suggestion)),
    [run],
  );

  const setLearning = useCallback(
    (enabled: boolean) => void run(() => setTranscriptionDictionaryLearning(enabled)),
    [run],
  );

  const add = useCallback(
    async (event: FormEvent) => {
      event.preventDefault();
      if (!dictionary || !word.trim()) return;
      const entry = { word: word.trim(), soundsLike: splitSpellings(soundsLike) };
      // A word already listed gets the new spellings added to it (the Rust
      // side merges words that differ only in case).
      if (await save([...dictionary.entries, entry])) {
        setWord("");
        setSoundsLike("");
      }
    },
    [dictionary, save, soundsLike, word],
  );

  const toggleScreenNames = useCallback(async (enabled: boolean) => {
    setSaving(true);
    setError(null);
    try {
      setDictionary(await setTranscriptionScreenNames(enabled));
    } catch (err) {
      setError(String(err));
    } finally {
      setSaving(false);
    }
  }, []);

  const remove = useCallback(
    (index: number) => {
      if (!dictionary) return;
      void save(dictionary.entries.filter((_, i) => i !== index));
    },
    [dictionary, save],
  );

  if (!dictionary?.supported) return null;
  const { entries, appleLimit, maxEntries, unusable, learnFromEdits, suggestions } = dictionary;
  const full = entries.length >= maxEntries;

  // Waiting suggestions show even with the editor closed: they are why
  // someone opens Settings after turning learning on.
  const suggestionList = suggestions.length > 0 && (
    <div className="space-y-2">
      <div className="text-[12px] font-medium text-ink-secondary">
        {t("suggestionsTitle", { count: suggestions.length })}
      </div>
      <ul className="divide-y divide-subtle rounded-xl bg-row">
        {suggestions.map((suggestion) => (
          <li
            key={`${suggestion.word}\u001f${suggestion.soundsLike ?? ""}`}
            className="flex items-center gap-3 px-3 py-2"
          >
            <div className="min-w-0 flex-1">
              <div className="break-words text-[14px] leading-snug text-ink-text">
                {suggestion.soundsLike
                  ? t("suggestionReplaces", { word: suggestion.word, soundsLike: suggestion.soundsLike })
                  : t("suggestionWord", { word: suggestion.word })}
              </div>
              {suggestion.seen > 1 && (
                <div className="text-[12px] text-ink-secondary">{t("suggestionSeen", { count: suggestion.seen })}</div>
              )}
            </div>
            <button
              type="button"
              onClick={() => dismiss(suggestion)}
              disabled={saving}
              className={LINK}
              aria-label={t("dismissLabel", { word: suggestion.word })}
            >
              {t("dismiss")}
            </button>
            <button
              type="button"
              onClick={() => accept(suggestion)}
              disabled={saving}
              className={LINK}
              aria-label={t("addSuggestionLabel", { word: suggestion.word })}
            >
              {t("add")}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );

  return (
    <SettingRow
      title={t("title")}
      subtitle={entries.length === 0 ? t("empty") : t("count", { count: entries.length })}
      trailing={
        <button type="button" onClick={() => setOpen((value) => !value)} className={LINK} aria-expanded={open}>
          {open ? t("hide") : t("edit")}
        </button>
      }
    >
      {!open && suggestionList}
      {open && (
        <div className="space-y-3">
          <p className="text-[12px] leading-snug text-ink-secondary">{isWindows ? t("introWindows") : t("intro")}</p>
          {model && (
            <p className="text-[12px] leading-snug text-ink-secondary" data-testid="dictionary-model-hint">
              {model.hearsDictionary
                ? t("modelListens", { model: model.label })
                : t("modelSpellingOnly", { model: model.label })}
            </p>
          )}
          {suggestionList}
          <form onSubmit={(event) => void add(event)} className="space-y-2">
            <input
              type="text"
              value={word}
              onChange={(event) => setWord(event.target.value)}
              placeholder={t("wordPlaceholder")}
              aria-label={t("wordLabel")}
              maxLength={64}
              spellCheck={false}
              autoCorrect="off"
              autoCapitalize="off"
              className={FIELD}
            />
            <input
              type="text"
              value={soundsLike}
              onChange={(event) => setSoundsLike(event.target.value)}
              placeholder={t("soundsLikePlaceholder")}
              aria-label={t("soundsLikeLabel")}
              spellCheck={false}
              autoCorrect="off"
              autoCapitalize="off"
              className={FIELD}
            />
            <div className="flex items-center justify-between gap-3">
              <span className="text-[12px] leading-snug text-ink-muted">{t("soundsLikeHint")}</span>
              <button type="submit" disabled={saving || full || !word.trim()} className={LINK}>
                {t("add")}
              </button>
            </div>
          </form>
          {entries.length > 0 && (
            <ul className="divide-y divide-subtle rounded-xl bg-row">
              {entries.map((entry, index) => (
                <li key={entry.word} className="flex items-center gap-3 px-3 py-2">
                  <div className="min-w-0 flex-1">
                    <div className="truncate text-[14px] font-medium text-ink-text">{entry.word}</div>
                    {entry.soundsLike.length > 0 && (
                      <div className="truncate text-[12px] text-ink-secondary">
                        {t("soundsLikeList", { spellings: entry.soundsLike.join(", ") })}
                      </div>
                    )}
                    {unusableIn(entry, unusable).length > 0 && (
                      <div className="text-[12px] leading-snug text-ink-secondary">
                        {t("unusable", { spellings: unusableIn(entry, unusable).join(", ") })}
                      </div>
                    )}
                  </div>
                  <button
                    type="button"
                    onClick={() => remove(index)}
                    disabled={saving}
                    className={LINK}
                    aria-label={t("removeLabel", { word: entry.word })}
                  >
                    {t("remove")}
                  </button>
                </li>
              ))}
            </ul>
          )}
          {/* Windows has no Apple Speech, so no listening limit; names from
              the screen are read with macOS text recognition. */}
          {!isWindows && entries.length > appleLimit && (
            <p className="text-[12px] leading-snug text-ink-secondary">{t("overAppleLimit", { limit: appleLimit })}</p>
          )}
          {full && <p className="text-[12px] leading-snug text-ink-secondary">{t("full", { max: maxEntries })}</p>}
          {!isWindows && <div className="flex items-start gap-3 rounded-xl bg-row px-3 py-2">
            <div className="min-w-0 flex-1">
              <div className="text-[14px] font-medium text-ink-text">{t("screenNames.title")}</div>
              <div className="text-[12px] leading-snug text-ink-secondary">{t("screenNames.hint")}</div>
            </div>
            <Switch
              checked={dictionary.screenNames}
              onChange={(enabled) => void toggleScreenNames(enabled)}
              disabled={saving}
              label={t("screenNames.title")}
            />
          </div>}
        </div>
      )}
      {/* Outside the editor on purpose: hidden behind Edit, people could not
          find it. */}
      {/* Learn from my edits re-reads the field through macOS Accessibility;
          Windows has no reader yet. */}
      {!isWindows && <div className={`flex items-start gap-3 rounded-xl bg-row px-3 py-2 ${open || suggestions.length > 0 ? "mt-3" : ""}`}>
        <div className="min-w-0 flex-1">
          <div className="text-[14px] font-medium text-ink-text">{t("learnTitle")}</div>
          <div className="text-[12px] leading-snug text-ink-secondary">{t("learnHint")}</div>
        </div>
        <Switch checked={learnFromEdits} onChange={setLearning} disabled={saving} label={t("learnTitle")} />
      </div>}
      {error && <p className="mt-2 text-[12px] text-flash-600">{error}</p>}
    </SettingRow>
  );
}
