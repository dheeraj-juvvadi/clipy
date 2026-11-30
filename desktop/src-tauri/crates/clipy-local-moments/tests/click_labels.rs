use clipy_local_moments::{plan_rules, CaptureGeometry, ClickElement, Input, InteractionEvent};

fn captions(clicks: &[(f64, f64)], labels: &[(f64, &str)]) -> Vec<(u64, String)> {
    let input = Input {
        duration_ms: 2000,
        capture: Some(CaptureGeometry {
            width: 200.0,
            height: 200.0,
            ..Default::default()
        }),
        interactions: clicks
            .iter()
            .map(|&(time_ms, x)| InteractionEvent {
                kind: "down".into(),
                time_ms,
                x: Some(x),
                y: Some(20.0),
                button: Some(1.0),
                ..Default::default()
            })
            .collect(),
        click_elements: labels
            .iter()
            .map(|&(time_ms, label)| ClickElement {
                time_ms,
                label: Some(label.into()),
                ..Default::default()
            })
            .collect(),
        ..Default::default()
    };
    plan_rules(&input)
        .moments
        .into_iter()
        .map(|m| (m.frame_at_ms, m.reason))
        .collect()
}

fn caption(target: &str) -> String {
    format!("Clicks {target} (no narration at this moment)")
}

#[test]
fn labels_rapid_clicks_with_their_own_exact_metadata_in_either_order() {
    let save = (1000.0, "Save");
    let cancel = (1040.0, "Cancel");
    for labels in [[save, cancel], [cancel, save]] {
        assert_eq!(
            captions(&[(1000.0, 20.0), (1040.0, 120.0)], &labels),
            [(1000, caption("'Save'")), (1040, caption("'Cancel'"))]
        );
    }
}

#[test]
fn preserves_input_order_for_ties_and_the_inclusive_50_ms_fallback() {
    let cases: &[(&[(f64, &str)], &str)] = &[
        (&[(1000.0, "A"), (1000.0, "B")], "'A'"),
        (
            &[(950.0, "First"), (999.0, "Closer"), (1000.0, " ")],
            "'First'",
        ),
        (&[(1050.0, "Later")], "'Later'"),
        (&[(949.0, "Early"), (1051.0, "Late")], "here"),
    ];
    for (labels, target) in cases {
        assert_eq!(
            captions(&[(1000.0, 20.0)], labels),
            [(1000, caption(target))]
        );
    }
}
