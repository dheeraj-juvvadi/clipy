//! When the default transcription model downloads by itself. Pure std, no
//! Tauri, so it is tested anywhere:
//! `rustc --edition 2021 --test model_auto_download.rs`.
//!
//! The default model
//! (`transcription_choice::recommended`) downloads in the background with a
//! visible notice the user can cancel, and becomes the engine when it
//! finishes. New users start it from the Transcription step of setup;
//! existing users get it once, a while after launch, when idle. A Cancel or
//! a "Use Apple's built-in instead" is remembered for good; Settings still
//! offers Download. Only the default model ever downloads by itself.
//!
//! Guards: never while a recording or a Talk take runs (a running download
//! is stopped and picked up again afterwards), never on an expensive or
//! constrained network (Personal Hotspot, Low Data Mode) or offline, and
//! never with less free disk than three times the download.

use std::time::Duration;

/// Free disk space needed, as a multiple of the download size: the
/// archives, the unpacked files and Core ML's compiled copy, with room left.
pub const DISK_MULTIPLE: u64 = 3;
/// Failed automatic attempts, counted across launches, before it stops
/// trying by itself. Settings still offers Download.
pub const MAX_FAILURES: u32 = 5;
/// How long after launch an existing user's download may start, so it does
/// not compete with the app starting up or with a recording made right away.
pub const LAUNCH_IDLE: Duration = Duration::from_secs(90);
/// How often a waiting download looks again (recording over, back on Wi-Fi,
/// space freed).
pub const RECHECK: Duration = Duration::from_secs(60);

/// The platforms (`std::env::consts::OS`) where the default model downloads
/// by itself in the official app: macOS since 2026-11-30, and Windows the
/// same day (Parakeet English 0.6B on an English PC, Whisper base otherwise;
/// `recommended_model` in `transcription_models.rs`). Windows has no network
/// cost reading yet, and an unknown network counts as normal.
pub const PLATFORMS: &[&str] = &["macos", "windows"];

/// Whether the default model downloads by itself on `os`: the official app
/// (not Clipy Local, whose settings and export stay as they are) on a
/// platform in [`PLATFORMS`].
pub fn supported_on(os: &str, official_app: bool) -> bool {
    official_app && PLATFORMS.contains(&os)
}

/// What macOS says about the network path (`NWPathMonitor`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Network {
    /// No answer yet. Treated as fine: a download over a bad path fails and
    /// is retried.
    Unknown,
    Normal,
    /// Cellular or Personal Hotspot.
    Expensive,
    /// Low Data Mode.
    Constrained,
    Offline,
}

/// Everything the decision looks at.
#[derive(Clone, Debug)]
pub struct Facts<'a> {
    /// The default model, `None` when only Apple Speech runs here.
    pub model: Option<&'a str>,
    /// The whole download, in bytes.
    pub download_bytes: u64,
    pub installed: bool,
    /// A download of the model is already running (one the user started
    /// from Settings, or this one).
    pub downloading: bool,
    /// The user started a download themselves (Settings, or setup's
    /// Download now), of any model. That is a choice still being made: the
    /// automatic one does not start meanwhile, so it cannot finish first and
    /// take the engine from the model they asked for.
    pub user_download: bool,
    /// The user picked an engine themselves at some point (the stored
    /// engine, Apple included). They are not second-guessed. The default
    /// model stored by this automatic download itself does not count
    /// ([`engine_chosen_by_user`]), so a helper it could not fetch is still
    /// retried.
    pub engine_chosen: bool,
    /// They cancelled an automatic download, chose Apple instead, or
    /// removed the model.
    pub declined: bool,
    pub failures: u32,
    /// A recording or a Talk take is running.
    pub busy: bool,
    pub free_bytes: Option<u64>,
    pub network: Network,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Wait {
    /// A recording or a Talk take is running.
    Busy,
    /// Expensive, constrained or no network.
    Network,
    /// Less than three times the download is free.
    Disk,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Skip {
    NoModel,
    Installed,
    Downloading,
    /// A download the user started is running.
    UserDownload,
    EngineChosen,
    Declined,
    GaveUp,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Decision {
    Start,
    Wait(Wait),
    Skip(Skip),
}

/// Whether to start the automatic download now. A `Skip` holds until
/// something changes for good (it never asks again after a decline); a
/// `Wait` is looked at again every [`RECHECK`].
pub fn decide(facts: &Facts) -> Decision {
    if facts.model.is_none() {
        return Decision::Skip(Skip::NoModel);
    }
    if facts.installed {
        return Decision::Skip(Skip::Installed);
    }
    if facts.downloading {
        return Decision::Skip(Skip::Downloading);
    }
    if facts.user_download {
        return Decision::Skip(Skip::UserDownload);
    }
    if facts.declined {
        return Decision::Skip(Skip::Declined);
    }
    if facts.engine_chosen {
        return Decision::Skip(Skip::EngineChosen);
    }
    if facts.failures >= MAX_FAILURES {
        return Decision::Skip(Skip::GaveUp);
    }
    if facts.busy {
        return Decision::Wait(Wait::Busy);
    }
    if let Some(wait) = network_wait(facts.network) {
        return Decision::Wait(wait);
    }
    if !enough_disk(facts.free_bytes, facts.download_bytes) {
        return Decision::Wait(Wait::Disk);
    }
    Decision::Start
}

/// Whether the network rules out a background download right now.
pub fn network_wait(network: Network) -> Option<Wait> {
    match network {
        Network::Unknown | Network::Normal => None,
        Network::Expensive | Network::Constrained | Network::Offline => Some(Wait::Network),
    }
}

/// At least three times the download is free. An unreadable free space
/// counts as enough: the download itself reports a full disk.
pub fn enough_disk(free_bytes: Option<u64>, download_bytes: u64) -> bool {
    free_bytes.is_none_or(|free| free >= download_bytes.saturating_mul(DISK_MULTIPLE))
}

/// Why a running automatic download should stop for now and start again
/// later: a recording or Talk take began, or the network became expensive,
/// constrained or went away. `None` keeps it going.
pub fn pause_running(busy: bool, network: Network) -> Option<Wait> {
    if busy {
        Some(Wait::Busy)
    } else {
        network_wait(network)
    }
}

/// How an automatic download ended.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Ended {
    Finished,
    /// The user pressed Cancel (in the notice, setup or Settings).
    Cancelled,
    /// Stopped by [`pause_running`]; not the user's doing.
    Paused(Wait),
    /// Did not start: a download the user asked for began between the
    /// decision and the start. Not a failure; looked at again later.
    Superseded,
    Failed,
}

/// What to remember and do after an automatic download ends.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct After {
    /// Never start it by itself again.
    pub decline: bool,
    /// Add one to the failure count.
    pub count_failure: bool,
    /// When to look again; `None` means not by itself.
    pub retry_in: Option<Duration>,
}

/// `failures` is the count before this ending.
pub fn after(ended: Ended, failures: u32) -> After {
    match ended {
        Ended::Finished => After {
            decline: false,
            count_failure: false,
            retry_in: None,
        },
        Ended::Cancelled => After {
            decline: true,
            count_failure: false,
            retry_in: None,
        },
        Ended::Paused(_) | Ended::Superseded => After {
            decline: false,
            count_failure: false,
            retry_in: Some(RECHECK),
        },
        Ended::Failed => After {
            decline: false,
            count_failure: true,
            retry_in: retry_delay(failures + 1),
        },
    }
}

/// Back-off after the `failures`th failed attempt: 1, 5, 15 and 60 minutes,
/// then no more automatic attempts.
pub fn retry_delay(failures: u32) -> Option<Duration> {
    let minutes = match failures {
        0 | 1 => 1,
        2 => 5,
        3 => 15,
        4 => 60,
        _ => return None,
    };
    (failures < MAX_FAILURES).then(|| Duration::from_secs(minutes * 60))
}

/// Whether the default model counts as installed for the automatic
/// download: the model and, for one that has it (Parakeet English's keyword
/// spotter), its dictionary helper. The automatic download fetches both, so
/// a run stopped after the model but before the helper (a take started, the
/// network turned costly) is picked up again instead of read as finished.
pub fn complete_install(model_installed: bool, needs_helper: bool, helper_installed: bool) -> bool {
    model_installed && (!needs_helper || helper_installed)
}

/// What a finished download compares against to decide whether it may
/// switch the engine (`transcription_choice::select_after_download`'s
/// `was_installed`). An automatic run asks whether the complete install was
/// there, so resuming one stopped between the model and its helper still
/// selects the model at the end. A download from Settings asks about the
/// model alone, so adding the helper to a model someone already had (the
/// "Add its dictionary helper" row) never switches their engine.
pub fn installed_before_download(automatic: bool, model_installed: bool, complete: bool) -> bool {
    if automatic {
        complete
    } else {
        model_installed
    }
}

/// Whether the stored engine is the user's own choice, which the automatic
/// download never second-guesses. Any stored engine counts (Apple
/// included), except the default model when the automatic download stored
/// it itself (`auto_selected`) and the user has not picked an engine since:
/// that is this flow's own selection, and an install it left without its
/// helper is retried rather than abandoned.
pub fn engine_chosen_by_user(
    stored_engine: Option<&str>,
    default_model: Option<&str>,
    auto_selected: bool,
) -> bool {
    match stored_engine {
        None => false,
        Some(engine) => !(auto_selected && Some(engine) == default_model),
    }
}

/// What a finished automatic download reports. `Complete` when the model
/// and its helper (if it has one) are in place. `Incomplete` when the model
/// downloaded but the helper did not (the native download can return
/// success without the optional helper): the model is usable, so it may
/// still be selected, but the run counts as a failure so the back-off
/// retries the helper. A download from Settings keeps the helper optional
/// and never reports this.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Finish {
    Complete,
    Incomplete,
}

pub fn finish(automatic: bool, model_installed: bool, complete: bool) -> Finish {
    if automatic && model_installed && !complete {
        Finish::Incomplete
    } else {
        Finish::Complete
    }
}

/// What Remove model does besides deleting the files.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Removal {
    /// The removed model was the engine: transcripts go back to Apple.
    pub use_apple: bool,
    /// The removed model is the default: it never downloads by itself again.
    pub decline: bool,
}

pub fn after_remove(removed: &str, in_use: Option<&str>, default_model: Option<&str>) -> Removal {
    Removal {
        use_apple: in_use == Some(removed),
        decline: default_model == Some(removed),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn downloads_by_itself_only_in_the_official_app_on_listed_platforms() {
        assert!(supported_on("macos", true));
        assert!(!supported_on("macos", false), "Clipy Local");
        assert!(supported_on("windows", true));
        assert!(!supported_on("windows", false), "Clipy Local");
        assert!(!supported_on("linux", true));
    }

    const GB: u64 = 1_000_000_000;

    fn fresh() -> Facts<'static> {
        Facts {
            model: Some("parakeet-ane-en"),
            download_bytes: 568_000_000,
            installed: false,
            downloading: false,
            user_download: false,
            engine_chosen: false,
            declined: false,
            failures: 0,
            busy: false,
            free_bytes: Some(100 * GB),
            network: Network::Normal,
        }
    }

    #[test]
    fn a_new_mac_with_nothing_chosen_starts() {
        assert_eq!(decide(&fresh()), Decision::Start);
        let unknown = Facts {
            network: Network::Unknown,
            free_bytes: None,
            ..fresh()
        };
        assert_eq!(decide(&unknown), Decision::Start);
    }

    #[test]
    fn nothing_to_download_or_already_there() {
        assert_eq!(
            decide(&Facts {
                model: None,
                ..fresh()
            }),
            Decision::Skip(Skip::NoModel)
        );
        assert_eq!(
            decide(&Facts {
                installed: true,
                ..fresh()
            }),
            Decision::Skip(Skip::Installed)
        );
        assert_eq!(
            decide(&Facts {
                downloading: true,
                ..fresh()
            }),
            Decision::Skip(Skip::Downloading)
        );
    }

    #[test]
    fn only_the_users_own_engine_choice_counts() {
        let en = Some("parakeet-ane-en");
        // Nothing stored: not chosen.
        assert!(!engine_chosen_by_user(None, en, false));
        assert!(!engine_chosen_by_user(None, en, true));
        // Stored by the user: chosen, whatever it is.
        assert!(engine_chosen_by_user(Some("apple"), en, false));
        assert!(engine_chosen_by_user(Some("parakeet-ane-en"), en, false));
        assert!(engine_chosen_by_user(Some("whisper-small"), en, false));
        // Stored by the automatic download itself: not the user's choice.
        assert!(!engine_chosen_by_user(Some("parakeet-ane-en"), en, true));
        // A stale flag never hides another engine the user picked.
        assert!(engine_chosen_by_user(Some("apple"), en, true));
        assert!(engine_chosen_by_user(Some("whisper-small"), en, true));
        // The default changed (another Mac, another build): not this
        // flow's selection any more.
        assert!(engine_chosen_by_user(
            Some("parakeet-ane-en"),
            Some("english-words"),
            true
        ));
    }

    #[test]
    fn an_automatic_install_without_its_helper_is_retried() {
        // The model came down, the spotter did not.
        assert_eq!(finish(true, true, false), Finish::Incomplete);
        assert_eq!(finish(true, true, true), Finish::Complete);
        // From Settings the helper stays optional.
        assert_eq!(finish(false, true, false), Finish::Complete);
        // An incomplete run counts as a failure with the usual back-off...
        let first = after(Ended::Failed, 0);
        assert!(first.count_failure && !first.decline);
        assert_eq!(first.retry_in, retry_delay(1));
        // ...and the next look starts again even though the automatic
        // download stored the model as the engine.
        let next = Facts {
            installed: complete_install(true, true, false),
            engine_chosen: engine_chosen_by_user(
                Some("parakeet-ane-en"),
                Some("parakeet-ane-en"),
                true,
            ),
            failures: 1,
            ..fresh()
        };
        assert_eq!(decide(&next), Decision::Start);
        // Once the helper is there it is installed and left alone.
        let done = Facts {
            installed: complete_install(true, true, true),
            ..next
        };
        assert_eq!(decide(&done), Decision::Skip(Skip::Installed));
        // Still bounded by the failure cap.
        let capped = Facts {
            failures: MAX_FAILURES,
            ..next
        };
        assert_eq!(decide(&capped), Decision::Skip(Skip::GaveUp));
    }

    #[test]
    fn a_download_the_user_started_holds_the_automatic_one() {
        // Whisper small from Settings before the launch delay ran out.
        assert_eq!(
            decide(&Facts {
                user_download: true,
                ..fresh()
            }),
            Decision::Skip(Skip::UserDownload)
        );
        // Not remembered: once it ends (installed and chosen, or cancelled)
        // the next look decides afresh.
        assert_eq!(decide(&fresh()), Decision::Start);
        // A start that lost the race to one is neither a failure nor a
        // decline.
        let after = after(Ended::Superseded, 2);
        assert!(!after.decline && !after.count_failure);
        assert_eq!(after.retry_in, Some(RECHECK));
    }

    #[test]
    fn the_default_model_downloading_at_the_users_request_is_not_started_twice() {
        assert_eq!(
            decide(&Facts {
                downloading: true,
                user_download: true,
                ..fresh()
            }),
            Decision::Skip(Skip::Downloading)
        );
    }

    #[test]
    fn a_decline_or_an_earlier_choice_is_never_overridden() {
        assert_eq!(
            decide(&Facts {
                declined: true,
                ..fresh()
            }),
            Decision::Skip(Skip::Declined)
        );
        assert_eq!(
            decide(&Facts {
                engine_chosen: true,
                ..fresh()
            }),
            Decision::Skip(Skip::EngineChosen)
        );
        // Even while waiting conditions would also apply.
        assert_eq!(
            decide(&Facts {
                declined: true,
                busy: true,
                ..fresh()
            }),
            Decision::Skip(Skip::Declined)
        );
    }

    #[test]
    fn it_gives_up_after_repeated_failures() {
        assert_eq!(
            decide(&Facts {
                failures: MAX_FAILURES - 1,
                ..fresh()
            }),
            Decision::Start
        );
        assert_eq!(
            decide(&Facts {
                failures: MAX_FAILURES,
                ..fresh()
            }),
            Decision::Skip(Skip::GaveUp)
        );
    }

    #[test]
    fn it_waits_for_a_recording_or_talk_take_to_end() {
        assert_eq!(
            decide(&Facts {
                busy: true,
                ..fresh()
            }),
            Decision::Wait(Wait::Busy)
        );
    }

    #[test]
    fn it_waits_off_expensive_constrained_or_missing_networks() {
        for network in [Network::Expensive, Network::Constrained, Network::Offline] {
            assert_eq!(
                decide(&Facts { network, ..fresh() }),
                Decision::Wait(Wait::Network),
                "{network:?}"
            );
        }
    }

    #[test]
    fn it_needs_three_times_the_download_free() {
        let need = 568_000_000 * 3;
        assert_eq!(
            decide(&Facts {
                free_bytes: Some(need - 1),
                ..fresh()
            }),
            Decision::Wait(Wait::Disk)
        );
        assert_eq!(
            decide(&Facts {
                free_bytes: Some(need),
                ..fresh()
            }),
            Decision::Start
        );
        assert!(enough_disk(None, u64::MAX), "unreadable counts as enough");
        assert!(!enough_disk(Some(GB), u64::MAX), "no overflow");
    }

    #[test]
    fn a_running_download_pauses_for_a_take_or_a_costly_network() {
        assert_eq!(pause_running(false, Network::Normal), None);
        assert_eq!(pause_running(false, Network::Unknown), None);
        assert_eq!(pause_running(true, Network::Normal), Some(Wait::Busy));
        assert_eq!(
            pause_running(false, Network::Constrained),
            Some(Wait::Network)
        );
    }

    #[test]
    fn a_finished_download_is_not_retried_and_not_declined() {
        let finished = after(Ended::Finished, 2);
        assert!(!finished.decline && !finished.count_failure);
        assert_eq!(finished.retry_in, None);
    }

    #[test]
    fn a_cancel_is_remembered_for_good() {
        let cancelled = after(Ended::Cancelled, 0);
        assert!(cancelled.decline);
        assert_eq!(cancelled.retry_in, None);
        assert_eq!(
            decide(&Facts {
                declined: cancelled.decline,
                ..fresh()
            }),
            Decision::Skip(Skip::Declined)
        );
    }

    #[test]
    fn a_pause_starts_again_later_without_counting_as_a_failure() {
        let paused = after(Ended::Paused(Wait::Busy), 1);
        assert!(!paused.decline && !paused.count_failure);
        assert_eq!(paused.retry_in, Some(RECHECK));
    }

    #[test]
    fn failures_back_off_then_stop() {
        assert_eq!(
            after(Ended::Failed, 0).retry_in,
            Some(Duration::from_secs(60))
        );
        assert!(after(Ended::Failed, 0).count_failure);
        assert_eq!(retry_delay(2), Some(Duration::from_secs(300)));
        assert_eq!(retry_delay(3), Some(Duration::from_secs(900)));
        assert_eq!(retry_delay(4), Some(Duration::from_secs(3600)));
        assert_eq!(retry_delay(MAX_FAILURES), None);
        assert_eq!(after(Ended::Failed, MAX_FAILURES - 1).retry_in, None);
    }

    #[test]
    fn a_run_stopped_between_the_model_and_its_helper_resumes_and_selects() {
        // The model finished, the helper did not (a take started).
        let installed = complete_install(true, true, false);
        assert!(!installed);
        assert_eq!(
            decide(&Facts {
                installed,
                ..fresh()
            }),
            Decision::Start
        );
        // The resumed automatic run treats the install as new, so it may
        // switch the engine when it finishes.
        let was = installed_before_download(true, true, installed);
        assert!(!was);
        // Once both are there it is complete and never starts again.
        assert!(complete_install(true, true, true));
        assert_eq!(
            decide(&Facts {
                installed: complete_install(true, true, true),
                ..fresh()
            }),
            Decision::Skip(Skip::Installed)
        );
    }

    #[test]
    fn a_model_without_a_helper_is_complete_on_its_own() {
        assert!(complete_install(true, false, false));
        assert!(!complete_install(false, false, true));
        assert!(!complete_install(false, true, true));
    }

    #[test]
    fn someone_who_already_had_the_model_without_its_helper_is_left_alone() {
        // They chose the model before (stored engine), so nothing starts by
        // itself even though the helper is missing.
        assert_eq!(
            decide(&Facts {
                installed: complete_install(true, true, false),
                engine_chosen: true,
                ..fresh()
            }),
            Decision::Skip(Skip::EngineChosen)
        );
        // And adding the helper from Settings never switches their engine.
        assert!(installed_before_download(false, true, false));
    }

    #[test]
    fn removing_the_model_in_use_goes_back_to_apple_and_declines_the_default() {
        let removal = after_remove(
            "parakeet-ane-en",
            Some("parakeet-ane-en"),
            Some("parakeet-ane-en"),
        );
        assert_eq!(
            removal,
            Removal {
                use_apple: true,
                decline: true
            }
        );
    }

    #[test]
    fn removing_another_model_keeps_the_engine_and_the_default() {
        assert_eq!(
            after_remove(
                "whisper-small",
                Some("parakeet-ane-en"),
                Some("parakeet-ane-en")
            ),
            Removal {
                use_apple: false,
                decline: false
            }
        );
        assert_eq!(
            after_remove(
                "whisper-small",
                Some("whisper-small"),
                Some("parakeet-ane-en")
            ),
            Removal {
                use_apple: true,
                decline: false
            }
        );
        // The default, installed but not in use (Apple chosen).
        assert_eq!(
            after_remove("english-words", None, Some("english-words")),
            Removal {
                use_apple: false,
                decline: true
            }
        );
    }
}
