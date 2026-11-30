use clipy_local_moments::{
    plan_rules, CaptureGeometry, Input, InteractionEvent, Moment, MomentSource,
};

fn down(time_ms: u64, x: f64, y: f64) -> InteractionEvent {
    InteractionEvent {
        kind: "down".into(),
        time_ms: time_ms as f64,
        x: Some(x),
        y: Some(y),
        button: Some(1.0),
        ..Default::default()
    }
}

fn plan_clicks(x: f64, y: f64, interactions: Vec<InteractionEvent>) -> Vec<Moment> {
    let input = Input {
        duration_ms: 21_000,
        capture: Some(CaptureGeometry {
            x,
            y,
            width: 200.0,
            height: 200.0,
            ..Default::default()
        }),
        interactions,
        ..Default::default()
    };
    plan_rules(&input)
        .moments
        .into_iter()
        .filter(|m| m.source == MomentSource::Click)
        .collect()
}

#[test]
fn keeps_the_visible_frame_after_eight_off_window_clicks() {
    let visible = down(18_000, 40.0, 40.0);
    let control = plan_clicks(0.0, 0.0, vec![visible.clone()]);
    assert_eq!(control.len(), 1);
    assert_eq!(control[0].frame_at_ms, 18_000);
    assert_eq!((control[0].x, control[0].y), (Some(0.2), Some(0.2)));

    let mut clicks: Vec<_> = (1..=8).map(|i| down(i * 2000, 800.0, 40.0)).collect();
    clicks.push(visible);
    assert_eq!(plan_clicks(0.0, 0.0, clicks), control);
}

#[test]
fn ranks_in_window_clusters_by_count_then_time() {
    let mut clicks = vec![
        down(2000, 301.0, 250.0),
        down(2100, 301.0, 250.0),
        down(2200, 301.0, 250.0),
    ];
    clicks.extend((0..8).map(|i| down(4000 + i * 2000, 100.0, 50.0)));
    clicks.extend([down(20_000, 300.0, 250.0), down(20_100, 300.0, 250.0)]);

    let kept = plan_clicks(100.0, 50.0, clicks);
    assert_eq!(
        kept.iter().map(|m| m.frame_at_ms).collect::<Vec<_>>(),
        [4000, 6000, 8000, 10_000, 12_000, 14_000, 16_000, 20_000]
    );
    assert_eq!((kept[0].x, kept[0].y), (Some(0.0), Some(0.0)));
    assert_eq!((kept[7].x, kept[7].y), (Some(1.0), Some(1.0)));
}
