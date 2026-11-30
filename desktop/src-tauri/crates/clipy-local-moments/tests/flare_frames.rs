//! Regression tests for matching Flare pointer coordinates and capture geometry
//! to the screenshot frame instant (`frame_at_ms`), rather than post-frame moves.

mod common;

use clipy_local_moments::{
    plan_rules, plan_with_provider, CaptureGeometry, CaptureSample, Input, InteractionEvent,
    MomentSource, ProviderConfig, TranscriptSegment,
};
use common::{serve, Reply};

fn mv(time_ms: f64, x: f64, y: f64) -> InteractionEvent {
    InteractionEvent {
        kind: "move".into(),
        time_ms,
        x: Some(x),
        y: Some(y),
        ..InteractionEvent::default()
    }
}

fn ctrl(kind: &str, time_ms: f64) -> InteractionEvent {
    InteractionEvent {
        kind: kind.into(),
        time_ms,
        key_code: Some(59.0),
        ..InteractionEvent::default()
    }
}

fn base_input(interactions: Vec<InteractionEvent>) -> Input {
    Input {
        duration_ms: 4_000,
        interactions,
        capture: Some(CaptureGeometry {
            x: 0.0,
            y: 0.0,
            width: 200.0,
            height: 200.0,
            output_width: None,
            output_height: None,
        }),
        ..Input::default()
    }
}

fn assert_approx(actual: Option<f64>, expected: f64) {
    let val = actual.expect("expected coordinate");
    assert!((val - expected).abs() <= 1e-6, "got {val}, want {expected}");
}

#[test]
fn late_move_after_frame_does_not_override_pre_frame_pointer_position() {
    for late_x in [40.0, 180.0, 240.0] {
        let input = base_input(vec![
            mv(0.0, 40.0, 40.0),
            ctrl("key_down", 500.0),
            mv(2_990.0, late_x, 40.0),
            ctrl("key_up", 3_000.0),
        ]);
        let plan = plan_rules(&input);
        let flare = plan
            .moments
            .iter()
            .find(|m| m.source == MomentSource::Flare)
            .expect("flare moment should be preserved");
        assert_eq!(flare.timestamp_ms, 620);
        assert_eq!(flare.frame_at_ms, 2_880);
        assert_approx(flare.x, 0.2);
        assert_approx(flare.y, 0.2);
    }
}

#[test]
fn closer_post_frame_move_never_beats_earlier_pre_frame_move() {
    let input = base_input(vec![
        mv(2_000.0, 40.0, 40.0),
        ctrl("key_down", 500.0),
        mv(2_990.0, 180.0, 40.0),
        ctrl("key_up", 3_000.0),
    ]);
    let plan = plan_rules(&input);
    let flare = plan
        .moments
        .iter()
        .find(|m| m.source == MomentSource::Flare)
        .expect("flare moment");
    assert_eq!(flare.frame_at_ms, 2_880);
    assert_approx(flare.x, 0.2);
    assert_approx(flare.y, 0.2);
}

#[test]
fn omits_flare_when_only_post_frame_move_is_inside_capture() {
    let out_then_in = base_input(vec![
        mv(0.0, 240.0, 40.0),
        ctrl("key_down", 500.0),
        mv(2_990.0, 40.0, 40.0),
        ctrl("key_up", 3_000.0),
    ]);
    assert!(plan_rules(&out_then_in)
        .moments
        .iter()
        .all(|m| m.source != MomentSource::Flare));

    let only_late = base_input(vec![
        ctrl("key_down", 500.0),
        mv(2_990.0, 40.0, 40.0),
        ctrl("key_up", 3_000.0),
    ]);
    assert!(plan_rules(&only_late)
        .moments
        .iter()
        .all(|m| m.source != MomentSource::Flare));
}

#[test]
fn fractional_release_uses_rounded_frame_for_pointer_and_capture_timeline() {
    let mut input = base_input(vec![
        mv(0.0, 150.0, 100.0),
        ctrl("key_down", 500.0),
        mv(2_881.0, 320.0, 160.0),
        mv(2_882.0, 480.0, 220.0),
        ctrl("key_up", 3_000.6),
    ]);
    input.capture = Some(CaptureGeometry {
        x: 0.0,
        y: 0.0,
        width: 400.0,
        height: 400.0,
        output_width: Some(800.0),
        output_height: Some(800.0),
    });
    input.capture_timeline = vec![
        CaptureSample {
            time_ms: 0.0,
            x: 0.0,
            y: 0.0,
            width: 400.0,
            height: 400.0,
        },
        CaptureSample {
            time_ms: 2_881.0,
            x: 200.0,
            y: 100.0,
            width: 400.0,
            height: 400.0,
        },
    ];
    let plan = plan_rules(&input);
    let flare = plan
        .moments
        .iter()
        .find(|m| m.source == MomentSource::Flare)
        .expect("flare moment");
    assert_eq!(flare.frame_at_ms, 2_881);
    // At 2881 ms: pointer (320, 160) in capture (200, 100, 400x400) => (0.3, 0.15).
    assert_approx(flare.x, 0.3);
    assert_approx(flare.y, 0.15);
}

#[tokio::test]
async fn narrated_flare_keeps_pre_frame_position_when_late_move_follows() {
    for late_x in [180.0, 240.0] {
        let server = serve(|_| {
            Reply::completion(
                r#"{"moments":[{"timestamp_ms":1400,"reason":"The speaker highlights this button."}]}"#,
            )
        })
        .await;
        let mut input = base_input(vec![
            mv(0.0, 40.0, 40.0),
            ctrl("key_down", 500.0),
            mv(2_990.0, late_x, 40.0),
            ctrl("key_up", 3_000.0),
        ]);
        input.transcript = vec![TranscriptSegment {
            start_ms: 1_400.0,
            end_ms: 2_200.0,
            text: "this button".into(),
        }];
        let config = ProviderConfig::new(server.base_url.clone(), "test/model");
        let plan = plan_with_provider(&input, &config).await.unwrap();
        let flare = plan
            .moments
            .iter()
            .find(|m| m.source == MomentSource::Flare)
            .expect("narrated flare moment");
        assert_eq!(flare.timestamp_ms, 1_400);
        assert_eq!(flare.frame_at_ms, 2_880);
        assert_approx(flare.x, 0.2);
        assert_approx(flare.y, 0.2);
    }
}
