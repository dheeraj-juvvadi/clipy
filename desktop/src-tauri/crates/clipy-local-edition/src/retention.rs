//! Keeping a local recording, and when one that is not kept expires.
//!
//! The age is normally counted from the recording's last status update. A
//! recording that was kept can be far older than the retention period, so
//! when someone stops keeping it, the period starts again from that moment.
//! Without this, the next listing would move it to the Trash.

use std::io;
use std::path::Path;

/// Present in a recording's folder while it is kept.
const KEEP_MARKER: &str = "keep";
/// When the recording last stopped being kept, in Unix milliseconds.
const UNKEPT_AT: &str = "unkept-at";

/// Keep a recording, or stop keeping it as of `now_ms`.
pub fn set_kept(dir: &Path, kept: bool, now_ms: u64) -> io::Result<()> {
    let marker = dir.join(KEEP_MARKER);
    if kept {
        return std::fs::write(marker, b"keep");
    }
    // Not kept, so there is nothing to stop and no reason to restart the period.
    if !marker.try_exists()? {
        return Ok(());
    }
    // The new start is saved before the marker goes: a listing, or a crash,
    // between the two steps must not see an unkept recording with its old age.
    let temp = dir.join("unkept-at.tmp");
    std::fs::write(&temp, now_ms.to_string())?;
    std::fs::rename(temp, dir.join(UNKEPT_AT))?;
    match std::fs::remove_file(marker) {
        Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
        _ => Ok(()),
    }
}

/// When an unkept recording expires.
pub fn expires_at_ms(dir: &Path, updated_at_ms: u64, retention_ms: u64) -> u64 {
    let unkept_at_ms = std::fs::read_to_string(dir.join(UNKEPT_AT))
        .ok()
        .and_then(|text| text.trim().parse::<u64>().ok())
        .unwrap_or(0);
    updated_at_ms.max(unkept_at_ms).saturating_add(retention_ms)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::path::PathBuf;

    const PERIOD: u64 = 1_000;

    /// An empty recording folder, removed when dropped.
    struct Folder(PathBuf);

    impl Folder {
        fn new(name: &str) -> Self {
            let path =
                std::env::temp_dir().join(format!("clipy-retention-{name}-{}", std::process::id()));
            let _ = std::fs::remove_dir_all(&path);
            std::fs::create_dir_all(&path).unwrap();
            Self(path)
        }
    }

    impl Drop for Folder {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.0);
        }
    }

    #[test]
    fn a_recording_never_kept_ages_from_its_last_update() {
        let dir = Folder::new("never-kept");
        assert_eq!(expires_at_ms(&dir.0, 500, PERIOD), 1_500);
    }

    #[test]
    fn stopping_keeping_an_old_recording_restarts_the_period() {
        let dir = Folder::new("restart");
        set_kept(&dir.0, true, 0).unwrap();
        set_kept(&dir.0, false, 50_000).unwrap();
        assert!(!dir.0.join(KEEP_MARKER).exists());
        assert_eq!(expires_at_ms(&dir.0, 500, PERIOD), 51_000);
    }

    #[test]
    fn stopping_again_does_not_postpone_expiry() {
        let dir = Folder::new("repeat");
        set_kept(&dir.0, true, 0).unwrap();
        set_kept(&dir.0, false, 50_000).unwrap();
        set_kept(&dir.0, false, 90_000).unwrap();
        assert_eq!(expires_at_ms(&dir.0, 500, PERIOD), 51_000);
    }

    #[test]
    fn unkeeping_a_recording_never_kept_changes_nothing() {
        let dir = Folder::new("noop");
        set_kept(&dir.0, false, 50_000).unwrap();
        assert_eq!(expires_at_ms(&dir.0, 500, PERIOD), 1_500);
    }

    #[test]
    fn keeping_and_stopping_again_counts_from_the_latest_stop() {
        let dir = Folder::new("latest");
        for (kept, at) in [(true, 0), (false, 10_000), (true, 20_000), (false, 30_000)] {
            set_kept(&dir.0, kept, at).unwrap();
        }
        assert_eq!(expires_at_ms(&dir.0, 500, PERIOD), 31_000);
    }

    #[test]
    fn a_later_update_wins_and_an_unreadable_time_is_ignored() {
        let dir = Folder::new("fallback");
        std::fs::write(dir.0.join(UNKEPT_AT), "2000").unwrap();
        assert_eq!(expires_at_ms(&dir.0, 9_000, PERIOD), 10_000);
        std::fs::write(dir.0.join(UNKEPT_AT), "not a time").unwrap();
        assert_eq!(expires_at_ms(&dir.0, 500, PERIOD), 1_500);
    }

    #[test]
    fn a_failed_save_leaves_the_recording_kept() {
        let dir = Folder::new("failed-save");
        set_kept(&dir.0, true, 0).unwrap();
        // A folder in the way makes the final rename fail.
        std::fs::create_dir_all(dir.0.join(UNKEPT_AT).join("occupied")).unwrap();
        assert!(set_kept(&dir.0, false, 50_000).is_err());
        assert!(dir.0.join(KEEP_MARKER).exists());
    }
}
