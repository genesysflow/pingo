//! W0 board spike: move semantics, and what one move costs live subscribers on a 500-card board.
use super::*;
use crate::{profiles, spaces};
use futures_util::{SinkExt, StreamExt};
use rxferrix::AppOptions;
use rxferrix::auth::AuthConfig;
use rxferrix::testing::TestApp;
use serde_json::Value;
use std::time::{Duration, Instant};
use tokio_tungstenite::tungstenite::Message as Ws;

fn options() -> AppOptions {
    AppOptions {
        dev: true,
        auth: AuthConfig::password(),
        fsync_commits: false,
        ..Default::default()
    }
}

async fn user(t: &TestApp, name: &str) -> Id<User> {
    let id = t
        .create_user(&format!("{name}@example.com"), None)
        .await
        .unwrap();
    t.as_user(id)
        .mutation::<profiles::update>((Some(name.into()), None, None))
        .await
        .unwrap();
    id
}

async fn board_fixture(n: u32) -> (TestApp, Id<User>, Id<Space>) {
    let t = TestApp::with_options(options()).await.unwrap();
    let ann = user(&t, "Ann").await;
    let space = t
        .as_user(ann)
        .mutation::<spaces::create>(("Team".into(), None))
        .await
        .unwrap();
    t.as_user(ann).mutation::<seed>((space, n)).await.unwrap();
    (t, ann, space)
}

#[tokio::test]
async fn moves_reorder_between_neighbours_and_reject_stale_views() {
    let (t, ann, space) = board_fixture(10).await;
    let cols = t.as_user(ann).query::<board>((space,)).await.unwrap();
    assert_eq!(cols.iter().map(|c| c.count).sum::<u32>(), 10);
    let c0 = &cols[0].cards;
    let c1 = &cols[1].cards;
    // Move column 0's first card between column 1's two cards.
    let rank = t
        .as_user(ann)
        .mutation::<move_task>((
            c0[0].id,
            1,
            Some(c1[0].rank.clone()),
            Some(c1[1].rank.clone()),
        ))
        .await
        .unwrap();
    let col1 = t.as_user(ann).query::<column>((space, 1)).await.unwrap();
    assert_eq!(col1.count, 3);
    assert_eq!(
        col1.cards.iter().map(|c| c.id).collect::<Vec<_>>(),
        vec![c1[0].id, c0[0].id, c1[1].id]
    );
    assert_eq!(col1.cards[1].rank, rank);
    // Neighbours given in the wrong order mean the client's view is stale.
    let err = t
        .as_user(ann)
        .mutation::<move_task>((
            c0[1].id,
            1,
            Some(c1[1].rank.clone()),
            Some(c1[0].rank.clone()),
        ))
        .await
        .unwrap_err();
    assert!(err.to_string().contains("changed"), "{err}");
    // Outsiders can't move cards.
    let eve = user(&t, "Eve").await;
    assert!(
        t.as_user(eve)
            .mutation::<move_task>((c0[1].id, 2, None, None))
            .await
            .is_err()
    );
}

type Socket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

async fn sync_socket(
    t: &TestApp,
    addr: std::net::SocketAddr,
    user: Id<User>,
    queries: Vec<(&str, Value)>,
) -> Socket {
    let token = t
        .app()
        .auth()
        .sign_in_as(t.app(), user)
        .await
        .unwrap()
        .access_token;
    let (mut ws, _) = tokio_tungstenite::connect_async(format!("ws://{addr}/api/sync"))
        .await
        .unwrap();
    for m in [
        json!({"type": "Connect", "sessionId": format!("spike-{}", queries.len()), "connectionCount": 0, "lastCloseReason": null, "clientVersion": "0.7.0"}),
        json!({"type": "Authenticate", "baseVersion": 0, "token": token}),
    ] {
        ws.send(Ws::text(m.to_string())).await.unwrap();
    }
    loop {
        let (v, _) = next_transition(&mut ws).await;
        if v["endVersion"]["identity"] == 1 {
            break;
        }
    }
    let mods: Vec<Value> = queries
        .iter()
        .enumerate()
        .map(
            |(i, (path, args))| json!({"type": "Add", "queryId": i, "udfPath": path, "args": args}),
        )
        .collect();
    ws.send(Ws::text(
        json!({"type": "ModifyQuerySet", "baseVersion": 0, "newVersion": 1, "modifications": mods})
            .to_string(),
    ))
    .await
    .unwrap();
    // Initial results for every query.
    let mut seen = 0;
    while seen < queries.len() {
        let (v, _) = next_transition(&mut ws).await;
        seen += v["modifications"].as_array().map_or(0, Vec::len);
    }
    ws
}

/// Next Transition and its size on the wire.
async fn next_transition(ws: &mut Socket) -> (Value, usize) {
    tokio::time::timeout(Duration::from_secs(10), async {
        loop {
            if let Ws::Text(text) = ws.next().await.expect("socket closed").unwrap() {
                let v: Value = serde_json::from_str(&text).unwrap();
                if v["type"] == "Transition" {
                    return (v, text.len());
                }
            }
        }
    })
    .await
    .expect("no transition")
}

#[derive(Default)]
struct Cost {
    bytes: Vec<usize>,
    millis: Vec<f64>,
    queries_rerun: Vec<usize>,
}

impl Cost {
    fn median(xs: &[f64]) -> f64 {
        let mut v = xs.to_vec();
        v.sort_by(f64::total_cmp);
        v[v.len() / 2]
    }
    fn report(&self, name: &str) -> (f64, f64) {
        let bytes: Vec<f64> = self.bytes.iter().map(|b| *b as f64).collect();
        let reruns: Vec<f64> = self.queries_rerun.iter().map(|b| *b as f64).collect();
        let (b, ms) = (Self::median(&bytes), Self::median(&self.millis));
        println!(
            "{name}: median {b:.0} bytes/move, {ms:.1} ms move→update, {:.0} queries resent/move",
            Self::median(&reruns)
        );
        (b, ms)
    }
}

/// Run with `--nocapture` to see the numbers; asserts only the shape of the result.
#[tokio::test]
async fn per_column_subscriptions_resend_less_than_one_board_query() {
    let (t, ann, space) = board_fixture(500).await;
    let bob = user(&t, "Bob").await;
    let invite = t
        .as_user(ann)
        .mutation::<crate::invites::create>((space, None, None))
        .await
        .unwrap();
    t.as_user(bob)
        .mutation::<crate::invites::accept>((invite,))
        .await
        .unwrap();
    let addr = t.serve().await.unwrap();
    let mut whole = sync_socket(
        &t,
        addr,
        bob,
        vec![("spike_board:board", json!({"space": space}))],
    )
    .await;
    let mut cols = sync_socket(
        &t,
        addr,
        bob,
        (0..COLUMNS)
            .map(|s| ("spike_board:column", json!({"space": space, "status": s})))
            .collect(),
    )
    .await;

    // Query execution time, outside subscriptions.
    let started = Instant::now();
    for _ in 0..20 {
        t.as_user(bob).query::<board>((space,)).await.unwrap();
    }
    let board_ms = started.elapsed().as_secs_f64() * 1000.0 / 20.0;
    let started = Instant::now();
    for _ in 0..20 {
        t.as_user(bob).query::<column>((space, 2)).await.unwrap();
    }
    let column_ms = started.elapsed().as_secs_f64() * 1000.0 / 20.0;
    println!(
        "query time: board {board_ms:.2} ms, one column {column_ms:.2} ms (500 cards, 100/column)"
    );

    let mut board_cost = Cost::default();
    let mut column_cost = Cost::default();
    for i in 0..40u32 {
        let state = t.as_user(ann).query::<board>((space,)).await.unwrap();
        let from = (i % COLUMNS) as usize;
        let to = ((i + 2) % COLUMNS) as usize;
        let card = state[from].cards[(i as usize * 7) % state[from].cards.len()].id;
        let dest = &state[to].cards;
        let at = (i as usize * 13) % dest.len();
        let before = at.checked_sub(1).map(|j| dest[j].rank.clone());
        let after = dest.get(at).map(|c| c.rank.clone());
        let t0 = Instant::now();
        t.as_user(ann)
            .mutation::<move_task>((card, to as u32, before, after))
            .await
            .unwrap();
        let (v, n) = next_transition(&mut whole).await;
        board_cost.millis.push(t0.elapsed().as_secs_f64() * 1000.0);
        board_cost.bytes.push(n);
        board_cost
            .queries_rerun
            .push(v["modifications"].as_array().unwrap().len());
        // The two touched columns may arrive in one transition or two.
        let mut got = 0;
        let mut bytes = 0;
        while got < 2 {
            let (v, n) = next_transition(&mut cols).await;
            got += v["modifications"].as_array().unwrap().len();
            bytes += n;
        }
        column_cost.millis.push(t0.elapsed().as_secs_f64() * 1000.0);
        column_cost.bytes.push(bytes);
        column_cost.queries_rerun.push(got);
    }
    let (board_bytes, _) = board_cost.report("one board query");
    let (column_bytes, _) = column_cost.report("five column queries");
    assert!(
        column_bytes < board_bytes * 0.6,
        "{column_bytes} vs {board_bytes}"
    );
    assert!(
        column_cost.queries_rerun.iter().all(|n| *n == 2),
        "only the two touched columns rerun"
    );
}

/// Two people drop different cards into the same gap at once: both moves carry the same neighbour ranks,
/// and the cards must still end up with distinct ranks between those neighbours.
#[tokio::test]
async fn concurrent_drops_into_one_gap_get_distinct_ranks() {
    let (t, ann, space) = board_fixture(10).await;
    let cols = t.as_user(ann).query::<board>((space,)).await.unwrap();
    let dest = cols[2].cards.clone();
    let (before, after) = (Some(dest[0].rank.clone()), Some(dest[1].rank.clone()));
    let r1 = t
        .as_user(ann)
        .mutation::<move_task>((cols[0].cards[0].id, 2, before.clone(), after.clone()))
        .await
        .unwrap();
    let r2 = t
        .as_user(ann)
        .mutation::<move_task>((cols[1].cards[0].id, 2, before.clone(), after.clone()))
        .await
        .unwrap();
    assert_ne!(r1, r2, "same gap must not produce the same rank");
    let col = t.as_user(ann).query::<column>((space, 2)).await.unwrap();
    let ranks: Vec<_> = col.cards.iter().map(|c| c.rank.clone()).collect();
    assert!(ranks.windows(2).all(|w| w[0] < w[1]), "{ranks:?}");
    // And the gap stays usable: a third card still fits between the two dropped ones.
    let (lo, hi) = if r1 < r2 { (r1, r2) } else { (r2, r1) };
    assert!(between(Some(&lo), Some(&hi)).is_some());
}
