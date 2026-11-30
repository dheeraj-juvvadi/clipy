//! Which downloadable transcription model is the default on this Mac (or
//! on a Windows PC), which others Settings → Transcription lists, and when
//! a finished download becomes the engine. Pure std, no Tauri, so it is tested anywhere:
//! `rustc --edition 2021 --test transcription_choice.rs`.
//!
//! The default model follows the hardware, and on Apple silicon the Mac's
//! language too: the most accurate model for that language is the default.
//!
//! - Apple silicon with the Neural Engine library (macOS 14+, a build that
//!   bundles `libClipyParakeet.dylib`): Parakeet TDT 0.6B v2, "Parakeet
//!   English (Neural Engine)", on an English Mac and on a Mac in a language
//!   Parakeet does not transcribe. On a Mac in one of the other 24 languages
//!   Parakeet v3 transcribes ([`PARAKEET_V3_LANGUAGES`]), Parakeet Ultra,
//!   where the library knows it, else v2 as before.
//! - Anything else (Intel, macOS before 14, a build without the library):
//!   the Parakeet 110M transducer `english-words`, which listens for the
//!   dictionary words as hotwords.
//!
//! The default is the one model that downloads by itself
//! (`model_auto_download`). Settings lists it first, marked Recommended,
//! then the other models this Mac can run, each with its own Download, Use
//! and Remove (since 2026-11-30): Parakeet English and Parakeet in 25
//! languages (v2 and v3, Neural Engine only), Parakeet Ultra (Moondream's
//! post-training of v3, Neural Engine only, where the library knows it),
//! Whisper small (about 99 languages) and the Parakeet 110M word-list model
//! `english-words`. Apple Speech has its own row and stays in the engine
//! menu. A hidden model someone already uses (`english-fast`, Whisper base)
//! stays listed until they pick something else.
//!
//! Benchmark, 2026-11-29 (9 English recordings, hand-checked references, 92
//! dictionary words): v2 had the lowest word error rate (7.1%, 5.5% with the
//! dictionary's spelling pass). Of the two 110M English models, the
//! transducer (`english-words`) got 76% of the dictionary words right with
//! the spelling pass against 64% for `english-fast`, at the same size and
//! word error rate, so it is the default where the Neural Engine cannot run.
//!
//! Benchmark, 2026-11-30 (LibriSpeech test-clean, two 5-minute and three
//! 30 s clips, CPU int8 builds, 15 s windows started at quiet points the
//! way FluidAudio does): v2 2.3 to 3.2% word error rate, Ultra 0 to 4.2%
//! with no dropped sentences, v3 up to 12.5% (it dropped a stretch of one
//! 5-minute clip). FluidAudio's own numbers for the Core ML builds agree:
//! Ultra 2.13% against v3's 2.27% on test-clean, and 11.7% against 14.8%
//! across 24 FLEURS languages, at the same speed. So English keeps v2, and
//! Ultra replaces v2 for v3's other languages, which v2 cannot transcribe.
//!
//! Windows ([`recommended_windows`], [`listed_windows`]) follows the PC's
//! language, and has no Neural Engine and no whisper.cpp, so it runs the
//! sherpa-onnx models on the CPU. Since 2026-11-30 (owner) the default on an
//! English PC is Parakeet TDT 0.6B v2 (`parakeet-en`, 482 MB), the model with
//! the lowest word error rate in the benchmark below, and it downloads by
//! itself like the Mac's. A PC in another language keeps Whisper base
//! (`multilingual`, about 161 MB): v2 is English only, and switching such a
//! PC from Clipy's multilingual server transcript to an English model would
//! garble every take. Settings lists the default first, marked Recommended,
//! then the other CPU models: Parakeet English, the Parakeet 110M transducer
//! `english-words` (the light option, about five times less compute) and
//! Whisper base. Parakeet v3 and Ultra are not offered on Windows: v3's
//! sherpa-onnx int8 export dropped sentences on long audio, and Ultra exists
//! only as a Core ML build. Whisper small needs whisper.cpp, which the
//! Windows build does not carry.
//!
//! Speed on the CPU, measured 2026-11-30 on a 4-core x86 box: v2 int8 runs at
//! about 0.13 times real time on 2 threads (a 10 s dictation in about 1.3 s)
//! and 0.09 on 4; the 110M models are 25 to 50 times faster than real time on
//! one desktop core. On a slow two-core laptop v2 can make a dictation wait a
//! few seconds, which is what `english-words` in the picker is for.

pub const PARAKEET_ANE_EN: &str = "parakeet-ane-en";
pub const PARAKEET_ANE_MULTILINGUAL: &str = "parakeet-ane-multilingual";
pub const PARAKEET_ANE_ULTRA: &str = "parakeet-ane-ultra";
pub const ENGLISH_FAST: &str = "english-fast";
pub const ENGLISH_WORDS: &str = "english-words";
pub const MULTILINGUAL: &str = "multilingual";
pub const WHISPER_SMALL: &str = "whisper-small";
/// Parakeet TDT 0.6B v2 on the CPU (sherpa-onnx), the Windows default.
pub const PARAKEET_EN: &str = "parakeet-en";

/// What this build, on this Mac, can run.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Engines {
    /// Parakeet on the Neural Engine: Apple silicon, macOS 14+, and the
    /// library bundled with the expected contract.
    pub neural_engine: bool,
    /// Parakeet Ultra on the Neural Engine: `neural_engine`, and a library
    /// that knows the Ultra model.
    pub ultra: bool,
    /// The sherpa-onnx models (Parakeet 110M, Whisper base) on the CPU.
    pub sherpa: bool,
    /// Whisper small through whisper.cpp on Metal.
    pub whisper_small: bool,
}

/// The languages Parakeet TDT 0.6B v3, and so Parakeet Ultra, transcribes,
/// as ISO 639-1 codes: Bulgarian, Croatian, Czech, Danish, Dutch, English,
/// Estonian, Finnish, French, German, Greek, Hungarian, Italian, Latvian,
/// Lithuanian, Maltese, Polish, Portuguese, Romanian, Slovak, Slovenian,
/// Spanish, Swedish, Russian and Ukrainian. From NVIDIA's model card
/// (https://huggingface.co/nvidia/parakeet-tdt-0.6b-v3, checked 2026-11-29).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub const PARAKEET_V3_LANGUAGES: [&str; 25] = [
    "bg", "hr", "cs", "da", "nl", "en", "et", "fi", "fr", "de", "el", "hu", "it", "lv", "lt", "mt",
    "pl", "pt", "ro", "sk", "sl", "es", "sv", "ru", "uk",
];

/// Whether the Mac's language (`None` when unreadable) is one Parakeet v3
/// and Ultra transcribe other than English, where Ultra beats v2.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
fn ultra_language(language: Option<&str>) -> bool {
    primary_subtag(language)
        .is_some_and(|primary| primary != "en" && PARAKEET_V3_LANGUAGES.contains(&primary.as_str()))
}

/// The default model for this Mac, the one that downloads by itself, or
/// `None` when only Apple Speech can run here. `language` is the Mac's
/// first preferred language (`None` when unreadable, read as English).
/// Parakeet on the Neural Engine where it runs (Ultra for v3's languages
/// other than English, where the library knows it, else English v2), else
/// the Parakeet 110M transducer, else Whisper small (a build with neither,
/// which no release ships).
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn recommended(engines: Engines, language: Option<&str>) -> Option<&'static str> {
    if engines.neural_engine {
        if engines.ultra && ultra_language(language) {
            Some(PARAKEET_ANE_ULTRA)
        } else {
            Some(PARAKEET_ANE_EN)
        }
    } else if engines.sherpa {
        Some(ENGLISH_WORDS)
    } else if engines.whisper_small {
        Some(WHISPER_SMALL)
    } else {
        None
    }
}

/// The primary subtag of a system language tag (`en` for `en-US`, `zh` for
/// `zh-Hans-CN`), lowercase, or `None` when the tag is missing or blank.
#[cfg_attr(not(any(target_os = "macos", target_os = "windows")), allow(dead_code))]
fn primary_subtag(language: Option<&str>) -> Option<String> {
    let language = language.map(str::trim).filter(|l| !l.is_empty())?;
    Some(
        language
            .split(['-', '_'])
            .next()
            .unwrap_or("")
            .to_ascii_lowercase(),
    )
}

/// Whether a system language tag (`en`, `en-US`, `en_GB`) is English. An
/// unknown language counts as English, the language most takes are in.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub fn is_english(language: Option<&str>) -> bool {
    primary_subtag(language).is_none_or(|primary| primary == "en")
}

/// The model Windows Settings recommends for the PC's locale (`None` when
/// unreadable, read as English), the one that downloads by itself there:
/// Parakeet English (0.6B v2) on an English PC, Whisper base otherwise.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub fn recommended_windows(language: Option<&str>) -> &'static str {
    if is_english(language) {
        PARAKEET_EN
    } else {
        MULTILINGUAL
    }
}

/// The CPU models Windows Settings offers, in order, the default included
/// (`list` drops the repeat).
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
const WINDOWS_MODELS: [&str; 3] = [PARAKEET_EN, ENGLISH_WORDS, MULTILINGUAL];

/// The models Settings offers besides the default, in order: Parakeet
/// English, Parakeet in 25 languages and Parakeet Ultra where the Neural
/// Engine runs (Ultra only where the library knows it), Whisper small where
/// the build has it, and the Parakeet 110M word-list model where the
/// sherpa-onnx models run. The default for `language` is left out here.
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn others(engines: Engines, language: Option<&str>) -> Vec<&'static str> {
    let mut out = Vec::new();
    if engines.neural_engine {
        out.push(PARAKEET_ANE_EN);
        out.push(PARAKEET_ANE_MULTILINGUAL);
        if engines.ultra {
            out.push(PARAKEET_ANE_ULTRA);
        }
    }
    if engines.whisper_small {
        out.push(WHISPER_SMALL);
    }
    if engines.sherpa {
        out.push(ENGLISH_WORDS);
    }
    let default_model = recommended(engines, language);
    out.retain(|model| Some(*model) != default_model);
    out
}

/// The model rows Settings lists, in order: the default model, the other
/// models this Mac can run, then the model in use when it is none of those
/// (an earlier choice, now hidden), so it keeps working and can be switched
/// away from. `in_use` is the model transcripts are written with right now
/// (installed and chosen), `None` for Apple Speech. `language` is the
/// Mac's, as for [`recommended`].
#[cfg_attr(not(target_os = "macos"), allow(dead_code))]
pub fn listed(engines: Engines, language: Option<&str>, in_use: Option<&str>) -> Vec<String> {
    list(
        recommended(engines, language),
        &others(engines, language),
        in_use,
    )
}

/// Windows Settings' rows: the model recommended for the PC's language,
/// then the other CPU models (Parakeet English, the 110M word-list model,
/// Whisper base), then the model in use when it is none of those.
#[cfg_attr(not(target_os = "windows"), allow(dead_code))]
pub fn listed_windows(language: Option<&str>, in_use: Option<&str>) -> Vec<String> {
    list(Some(recommended_windows(language)), &WINDOWS_MODELS, in_use)
}

fn list(default_model: Option<&str>, others: &[&str], in_use: Option<&str>) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut push = |model: &str| {
        if !out.iter().any(|listed| listed == model) {
            out.push(model.to_string());
        }
    };
    if let Some(model) = default_model {
        push(model);
    }
    for model in others {
        push(model);
    }
    if let Some(model) = in_use {
        push(model);
    }
    out
}

/// What a model transcribes, for its one-line description in Settings:
/// `english`, `languages25` or `languages99`.
pub fn scope(model: &str) -> &'static str {
    match model {
        PARAKEET_ANE_MULTILINGUAL | PARAKEET_ANE_ULTRA => "languages25",
        WHISPER_SMALL | MULTILINGUAL => "languages99",
        _ => "english",
    }
}

/// Whether a download that just finished makes its model the engine: when
/// the model was not installed already (a second download that adds files
/// to an installed model, such as Parakeet English's dictionary helper,
/// never switches engines) and nobody chose an engine while it downloaded
/// (choosing Apple meanwhile means Apple). That covers the default model's
/// automatic download and a model the user downloads from Settings, which
/// they asked for. Starting a download from Settings counts as a choice, so
/// an automatic download still running then never takes over.
pub fn select_after_download(was_installed: bool, engine_chosen_meanwhile: bool) -> bool {
    !was_installed && !engine_chosen_meanwhile
}

#[cfg(test)]
mod tests {
    use super::*;

    /// An English Mac.
    const EN: Option<&str> = Some("en-US");

    /// An Apple silicon release build on macOS 14 or later.
    const APPLE_SILICON: Engines = Engines {
        neural_engine: true,
        ultra: true,
        sherpa: true,
        whisper_small: true,
    };
    /// An Intel Mac, macOS before 14, or a build without the library.
    const INTEL: Engines = Engines {
        neural_engine: false,
        ultra: false,
        sherpa: true,
        whisper_small: true,
    };

    #[test]
    fn apple_silicon_defaults_to_parakeet_english_on_the_neural_engine() {
        assert_eq!(recommended(APPLE_SILICON, EN), Some(PARAKEET_ANE_EN));
    }

    #[test]
    fn ultra_is_the_default_for_v3s_other_languages() {
        for language in ["de-DE", "fr-FR", "es_ES", "pt-BR", "pl", "UK-ua"] {
            assert_eq!(
                recommended(APPLE_SILICON, Some(language)),
                Some(PARAKEET_ANE_ULTRA),
                "{language}"
            );
        }
        // English, an unknown language and languages Parakeet does not
        // transcribe keep v2.
        for language in [
            Some("en-GB"),
            None,
            Some(" "),
            Some("hi-IN"),
            Some("ja-JP"),
            Some("zh-Hans-CN"),
        ] {
            assert_eq!(
                recommended(APPLE_SILICON, language),
                Some(PARAKEET_ANE_EN),
                "{language:?}"
            );
        }
        // Without the Neural Engine nothing changes by language.
        assert_eq!(recommended(INTEL, Some("de-DE")), Some(ENGLISH_WORDS));
    }

    #[test]
    fn a_library_without_ultra_keeps_v2_for_every_language() {
        let older_library = Engines {
            ultra: false,
            ..APPLE_SILICON
        };
        assert_eq!(
            recommended(older_library, Some("de-DE")),
            Some(PARAKEET_ANE_EN)
        );
        assert!(!listed(older_library, Some("de-DE"), None)
            .iter()
            .any(|m| m == PARAKEET_ANE_ULTRA));
    }

    #[test]
    fn a_german_mac_lists_ultra_first_then_the_rest_once() {
        assert_eq!(
            listed(APPLE_SILICON, Some("de-DE"), None),
            [
                PARAKEET_ANE_ULTRA,
                PARAKEET_ANE_EN,
                PARAKEET_ANE_MULTILINGUAL,
                WHISPER_SMALL,
                ENGLISH_WORDS
            ]
        );
    }

    #[test]
    fn without_the_neural_engine_the_default_is_the_word_list_model() {
        assert_eq!(recommended(INTEL, EN), Some(ENGLISH_WORDS));
        let no_whisper_small = Engines {
            whisper_small: false,
            ..INTEL
        };
        assert_eq!(recommended(no_whisper_small, EN), Some(ENGLISH_WORDS));
    }

    #[test]
    fn a_build_with_only_apple_speech_has_no_default() {
        assert_eq!(recommended(Engines::default(), EN), None);
        assert!(listed(Engines::default(), EN, None).is_empty());
        let whisper_only = Engines {
            whisper_small: true,
            ..Engines::default()
        };
        assert_eq!(recommended(whisper_only, EN), Some(WHISPER_SMALL));
        assert_eq!(listed(whisper_only, EN, None), [WHISPER_SMALL]);
    }

    #[test]
    fn apple_silicon_lists_the_default_then_every_other_model() {
        assert_eq!(
            listed(APPLE_SILICON, EN, None),
            [
                PARAKEET_ANE_EN,
                PARAKEET_ANE_MULTILINGUAL,
                PARAKEET_ANE_ULTRA,
                WHISPER_SMALL,
                ENGLISH_WORDS
            ]
        );
    }

    #[test]
    fn ultra_is_listed_only_where_the_library_knows_it() {
        let older_library = Engines {
            ultra: false,
            ..APPLE_SILICON
        };
        assert!(!listed(older_library, EN, None)
            .iter()
            .any(|m| m == PARAKEET_ANE_ULTRA));
        assert_eq!(recommended(older_library, EN), Some(PARAKEET_ANE_EN));
    }

    #[test]
    fn the_default_is_never_listed_twice() {
        for engines in [APPLE_SILICON, INTEL] {
            for language in [EN, Some("de-DE"), Some("ja-JP")] {
                let models = listed(engines, language, None);
                let default_model = recommended(engines, language).unwrap();
                assert_eq!(models[0], default_model);
                assert_eq!(models.iter().filter(|m| *m == default_model).count(), 1);
            }
        }
    }

    #[test]
    fn windows_recommends_parakeet_english_on_an_english_pc() {
        assert_eq!(recommended_windows(Some("en-US")), PARAKEET_EN);
        assert_eq!(recommended_windows(None), PARAKEET_EN);
        // v2 is English only: other languages keep Whisper base.
        assert_eq!(recommended_windows(Some("de-DE")), MULTILINGUAL);
        assert_eq!(recommended_windows(Some("hi-IN")), MULTILINGUAL);
    }

    #[test]
    fn english_is_read_from_the_primary_subtag() {
        assert!(is_english(Some("en")));
        assert!(is_english(Some("en-US")));
        assert!(is_english(Some("en_GB")));
        assert!(is_english(Some("EN-au")));
        assert!(!is_english(Some("de-DE")));
        assert!(!is_english(Some("pt-BR")));
        assert!(!is_english(Some("zh-Hans-CN")));
        assert!(is_english(None), "unknown counts as English");
        assert!(is_english(Some("  ")), "blank counts as English");
    }

    #[test]
    fn windows_lists_its_recommendation_then_the_other_cpu_models() {
        assert_eq!(
            listed_windows(Some("en-US"), None),
            [PARAKEET_EN, ENGLISH_WORDS, MULTILINGUAL]
        );
        assert_eq!(
            listed_windows(Some("fr-FR"), None),
            [MULTILINGUAL, PARAKEET_EN, ENGLISH_WORDS]
        );
        // A model already in use is never listed twice.
        assert_eq!(
            listed_windows(Some("en-US"), Some(ENGLISH_WORDS)),
            [PARAKEET_EN, ENGLISH_WORDS, MULTILINGUAL]
        );
        // An earlier choice no longer offered stays listed, last.
        assert_eq!(
            listed_windows(Some("en-US"), Some(ENGLISH_FAST)),
            [PARAKEET_EN, ENGLISH_WORDS, MULTILINGUAL, ENGLISH_FAST]
        );
        // Never v3, Ultra or Whisper small on Windows.
        for model in listed_windows(Some("en-US"), None) {
            assert!(
                ![PARAKEET_ANE_MULTILINGUAL, PARAKEET_ANE_ULTRA, WHISPER_SMALL]
                    .contains(&model.as_str())
            );
        }
    }

    #[test]
    fn intel_lists_the_word_list_model_then_whisper_small() {
        assert_eq!(listed(INTEL, EN, None), [ENGLISH_WORDS, WHISPER_SMALL]);
        assert!(!listed(INTEL, EN, None)
            .iter()
            .any(|m| m == PARAKEET_ANE_MULTILINGUAL));
    }

    #[test]
    fn english_fast_is_never_offered_but_an_earlier_choice_stays_listed() {
        for engines in [APPLE_SILICON, INTEL] {
            assert_ne!(recommended(engines, EN), Some(ENGLISH_FAST));
            assert!(!others(engines, EN).contains(&ENGLISH_FAST));
        }
        assert_eq!(
            listed(INTEL, EN, Some(ENGLISH_FAST)),
            [ENGLISH_WORDS, WHISPER_SMALL, ENGLISH_FAST]
        );
        assert_eq!(
            listed(APPLE_SILICON, EN, Some(MULTILINGUAL)),
            [
                PARAKEET_ANE_EN,
                PARAKEET_ANE_MULTILINGUAL,
                PARAKEET_ANE_ULTRA,
                WHISPER_SMALL,
                ENGLISH_WORDS,
                MULTILINGUAL
            ]
        );
    }

    #[test]
    fn a_model_in_use_that_is_already_listed_is_listed_once() {
        let all = [
            PARAKEET_ANE_EN,
            PARAKEET_ANE_MULTILINGUAL,
            PARAKEET_ANE_ULTRA,
            WHISPER_SMALL,
            ENGLISH_WORDS,
        ];
        assert_eq!(listed(APPLE_SILICON, EN, Some(WHISPER_SMALL)), all);
        assert_eq!(listed(APPLE_SILICON, EN, Some(PARAKEET_ANE_EN)), all);
        assert_eq!(listed(APPLE_SILICON, EN, Some(PARAKEET_ANE_ULTRA)), all);
    }

    #[test]
    fn each_model_says_what_it_transcribes() {
        assert_eq!(scope(PARAKEET_ANE_EN), "english");
        assert_eq!(scope(ENGLISH_WORDS), "english");
        assert_eq!(scope(ENGLISH_FAST), "english");
        assert_eq!(scope(PARAKEET_EN), "english");
        assert_eq!(scope(PARAKEET_ANE_MULTILINGUAL), "languages25");
        assert_eq!(scope(PARAKEET_ANE_ULTRA), "languages25");
        assert_eq!(scope(WHISPER_SMALL), "languages99");
        assert_eq!(scope(MULTILINGUAL), "languages99");
    }

    #[test]
    fn a_finished_download_becomes_the_engine() {
        assert!(select_after_download(false, false));
    }

    #[test]
    fn choosing_an_engine_during_the_download_wins() {
        assert!(!select_after_download(false, true));
    }

    #[test]
    fn adding_files_to_an_installed_model_never_switches_engines() {
        assert!(!select_after_download(true, false));
    }
}
