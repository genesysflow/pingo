//! GitHub: signatures, keys in branches, connecting as the person who started it, PR links and moves, and
//! environments, against signed fixture payloads and a small fake of GitHub's API on a local port.
use super::*;
use crate::boards::{self, BoardInfo, StatusCategory};
use crate::github::{self, EnvRule, PrState};
use crate::tasks;
use aws_lc_rs::encoding::AsDer;
use aws_lc_rs::signature::{KeyPair, RSA_PKCS1_2048_8192_SHA256, RsaKeyPair, UnparsedPublicKey};
use axum::body::Body;
use axum::extract::{Path, State};
use axum::http::{HeaderMap, Request, StatusCode};
use axum::routing::{get, post};
use axum::{Json, Router};
use base64::Engine;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use hmac::{Hmac, Mac};
use serde_json::{Value, json};
use sha2::Sha256;
use std::sync::{Arc, Mutex};
use tower::ServiceExt;

const SECRET: &str = "webhook-secret";
const CLIENT_ID: &str = "Iv1.test";

// ── A fake GitHub ──────────────────────────────────────────────────────────────────────────────────────────

/// A linear history on main (`c1`, `c2`, ...), enough for ahead/behind/identical and rollbacks.
struct Fake {
    public_key: Vec<u8>,
    commits: Vec<String>,
    compares: usize,
}
type Shared = Arc<Mutex<Fake>>;

fn bearer(h: &HeaderMap) -> String {
    h.get("authorization")
        .and_then(|v| v.to_str().ok())
        .and_then(|v| v.strip_prefix("Bearer "))
        .unwrap_or("")
        .to_string()
}

async fn access_token(
    State(s): State<Shared>,
    Path(id): Path<i64>,
    h: HeaderMap,
) -> (StatusCode, Json<Value>) {
    let jwt = bearer(&h);
    let parts: Vec<&str> = jwt.split('.').collect();
    let key = s.lock().unwrap().public_key.clone();
    let ok = parts.len() == 3 && {
        let sig = URL_SAFE_NO_PAD.decode(parts[2]).unwrap_or_default();
        let message = format!("{}.{}", parts[0], parts[1]);
        let claims: Value =
            serde_json::from_slice(&URL_SAFE_NO_PAD.decode(parts[1]).unwrap_or_default())
                .unwrap_or(Value::Null);
        UnparsedPublicKey::new(&RSA_PKCS1_2048_8192_SHA256, &key)
            .verify(message.as_bytes(), &sig)
            .is_ok()
            && claims["iss"] == CLIENT_ID
            && claims["exp"].as_u64() > claims["iat"].as_u64()
    };
    if !ok {
        return (
            StatusCode::UNAUTHORIZED,
            Json(json!({ "message": "bad jwt" })),
        );
    }
    (
        StatusCode::CREATED,
        Json(json!({ "token": format!("inst-{id}") })),
    )
}

async fn compare(
    State(s): State<Shared>,
    Path((_owner, _repo, spec)): Path<(String, String, String)>,
    h: HeaderMap,
) -> (StatusCode, Json<Value>) {
    assert!(bearer(&h).starts_with("inst-"));
    let mut f = s.lock().unwrap();
    f.compares += 1;
    let (base, head) = spec.split_once("...").unwrap();
    let pos = |sha: &str| f.commits.iter().position(|c| c == sha);
    let (Some(b), Some(hd)) = (pos(base), pos(head)) else {
        return (StatusCode::NOT_FOUND, Json(json!({})));
    };
    let (status, commits): (&str, Vec<Value>) = match b.cmp(&hd) {
        std::cmp::Ordering::Less => (
            "ahead",
            f.commits[b + 1..=hd]
                .iter()
                .map(|c| json!({ "sha": c }))
                .collect(),
        ),
        std::cmp::Ordering::Equal => ("identical", vec![]),
        std::cmp::Ordering::Greater => ("behind", vec![]),
    };
    let total = commits.len();
    (
        StatusCode::OK,
        Json(json!({ "status": status, "commits": commits, "total_commits": total })),
    )
}

async fn oauth_token(body: String) -> Json<Value> {
    if body.contains("code=good") && body.contains("client_secret=client-secret") {
        Json(json!({ "access_token": "user-token" }))
    } else {
        Json(json!({ "error": "bad_verification_code" }))
    }
}

async fn user_installations(h: HeaderMap) -> (StatusCode, Json<Value>) {
    if bearer(&h) != "user-token" {
        return (StatusCode::UNAUTHORIZED, Json(json!({})));
    }
    (
        StatusCode::OK,
        Json(json!({ "total_count": 2, "installations": [
            { "id": 7, "account": { "login": "acme" } },
            { "id": 9, "account": { "login": "other" } },
        ]})),
    )
}

/// PKCS#1 inside a PKCS#8 key: GitHub hands out PKCS#1 (`BEGIN RSA PRIVATE KEY`).
fn pkcs1_of(pkcs8: &[u8]) -> Vec<u8> {
    fn header(d: &[u8], at: usize) -> (usize, usize) {
        let first = d[at + 1] as usize;
        if first < 0x80 {
            return (at + 2, first);
        }
        let n = first & 0x7f;
        let len = d[at + 2..at + 2 + n]
            .iter()
            .fold(0, |a, b| (a << 8) | *b as usize);
        (at + 2 + n, len)
    }
    let (body, _) = header(pkcs8, 0); // SEQUENCE
    let (v, vlen) = header(pkcs8, body); // INTEGER version
    let (alg, alen) = header(pkcs8, v + vlen); // AlgorithmIdentifier
    let at = alg + alen;
    assert_eq!(pkcs8[at], 0x04, "an OCTET STRING");
    let (inner, ilen) = header(pkcs8, at);
    pkcs8[inner..inner + ilen].to_vec()
}

fn pem(label: &str, der: &[u8]) -> String {
    let b64 = STANDARD.encode(der);
    let lines: Vec<&str> = b64
        .as_bytes()
        .chunks(64)
        .map(|c| std::str::from_utf8(c).unwrap())
        .collect();
    format!(
        "-----BEGIN {label}-----\n{}\n-----END {label}-----\n",
        lines.join("\n")
    )
}

/// Starts the fake and points the app's GitHub settings at it.
async fn configure(f: &Fixture) -> Shared {
    let key = RsaKeyPair::generate(aws_lc_rs::rsa::KeySize::Rsa2048).unwrap();
    let pkcs8 = key.as_der().unwrap();
    let shared: Shared = Arc::new(Mutex::new(Fake {
        public_key: key.public_key().as_ref().to_vec(),
        commits: (1..=9).map(|i| format!("c{i}")).collect(),
        compares: 0,
    }));
    let router = Router::new()
        .route("/app/installations/{id}/access_tokens", post(access_token))
        .route("/repos/{owner}/{repo}/compare/{spec}", get(compare))
        .route("/login/oauth/access_token", post(oauth_token))
        .route("/user/installations", get(user_installations))
        .with_state(shared.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, router).await.unwrap() });
    for (k, v) in [
        ("PINGO_GITHUB_APP_SLUG", "pingo-test".to_string()),
        ("PINGO_GITHUB_CLIENT_ID", CLIENT_ID.into()),
        ("PINGO_GITHUB_CLIENT_SECRET", "client-secret".into()),
        (
            "PINGO_GITHUB_PRIVATE_KEY",
            pem("RSA PRIVATE KEY", &pkcs1_of(pkcs8.as_ref())),
        ),
        ("PINGO_GITHUB_WEBHOOK_SECRET", SECRET.into()),
        ("PINGO_GITHUB_API_URL", url.clone()),
        ("PINGO_GITHUB_URL", url),
    ] {
        f.t.mutation::<rxferrix::env::put>((k.into(), Some(v)))
            .await
            .unwrap();
    }
    shared
}

fn sign(body: &[u8]) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(SECRET.as_bytes()).unwrap();
    mac.update(body);
    let hex: String = mac
        .finalize()
        .into_bytes()
        .iter()
        .map(|b| format!("{b:02x}"))
        .collect();
    format!("sha256={hex}")
}

async fn deliver(f: &Fixture, event: &str, payload: Value) -> StatusCode {
    let body = serde_json::to_vec(&payload).unwrap();
    deliver_raw(f, event, &sign(&body), body).await
}

async fn deliver_raw(f: &Fixture, event: &str, signature: &str, body: Vec<u8>) -> StatusCode {
    github::router()
        .with_state(f.t.app().clone())
        .oneshot(
            Request::post(github::WEBHOOK_PATH)
                .header("x-github-event", event)
                .header("x-hub-signature-256", signature)
                .header("content-type", "application/json")
                .body(Body::from(body))
                .unwrap(),
        )
        .await
        .unwrap()
        .status()
}

struct Pr<'a> {
    /// The repository the head branch is in: `acme/app`, or a fork.
    from: &'a str,
    number: u32,
    branch: &'a str,
    title: &'a str,
    state: &'a str,
    merged: Option<&'a str>,
    draft: bool,
}
fn pr(p: Pr, installation: i64) -> Value {
    json!({
        "action": "opened",
        "installation": { "id": installation },
        "repository": { "full_name": "acme/app" },
        "pull_request": {
            "number": p.number, "title": p.title, "body": "", "state": p.state, "draft": p.draft,
            "html_url": format!("https://github.com/acme/app/pull/{}", p.number),
            "merged": p.merged.is_some(), "merged_at": p.merged.map(|_| "2026-12-16T10:00:00Z"),
            "merge_commit_sha": p.merged,
            "head": { "ref": p.branch, "repo": { "full_name": p.from } }, "base": { "ref": "main" }, "user": { "login": "octo" },
        }
    })
}
fn open_pr<'a>(number: u32, branch: &'a str, title: &'a str) -> Pr<'a> {
    Pr {
        from: "acme/app",
        number,
        branch,
        title,
        state: "open",
        merged: None,
        draft: false,
    }
}

fn push(sha: &str, branch: &str) -> Value {
    json!({
        "ref": format!("refs/heads/{branch}"), "before": "x", "after": sha, "deleted": false,
        "installation": { "id": 7 }, "repository": { "full_name": "acme/app" },
    })
}
fn deployed(env: &str, sha: &str, state: &str) -> Value {
    json!({
        "action": "created",
        "deployment_status": { "state": state },
        "deployment": { "environment": env, "sha": sha },
        "installation": { "id": 7 }, "repository": { "full_name": "acme/app" },
    })
}

/// "Connect GitHub" as Ann, and connect installation 7.
async fn connect(f: &Fixture) {
    let url =
        f.t.as_user(f.ann)
            .mutation::<github::authorize>((f.space,))
            .await
            .unwrap();
    let state = url::Url::parse(&url)
        .unwrap()
        .query_pairs()
        .find(|(k, _)| k == "state")
        .unwrap()
        .1
        .to_string();
    f.t.as_user(f.ann)
        .action::<github::connect>(("good".into(), state))
        .await
        .unwrap();
    f.t.as_user(f.ann)
        .mutation::<github::link>((f.space, 7))
        .await
        .unwrap();
}

/// A board with To do, In progress, In review, Done; and tasks TEA-1, TEA-2.
async fn board_with_review(f: &Fixture) -> (BoardInfo, Vec<Id<tasks::Task>>) {
    let id =
        f.t.as_user(f.ann)
            .mutation::<boards::create>((f.space, "Dev".into(), None, None))
            .await
            .unwrap();
    // New columns go before Done.
    f.t.as_user(f.ann)
        .mutation::<boards::addColumn>((id, "In review".into(), Some(StatusCategory::Doing)))
        .await
        .unwrap();
    let info =
        f.t.as_user(f.ann)
            .query::<boards::get>((id,))
            .await
            .unwrap();
    let mut ids = Vec::new();
    for title in ["Login page", "Signup page"] {
        let c = f
            .t
            .as_user(f.ann)
            .mutation::<tasks::create>((id, title.into(), None, None, None, None, None, None, None))
            .await
            .unwrap();
        ids.push(c.id);
    }
    (info, ids)
}

async fn detail(f: &Fixture, task: Id<tasks::Task>) -> tasks::TaskDetail {
    f.t.as_user(f.ann)
        .query::<tasks::get>((task,))
        .await
        .unwrap()
}
async fn prs(f: &Fixture, task: Id<tasks::Task>) -> Vec<github::PrView> {
    f.t.as_user(f.ann)
        .query::<github::taskPrs>((task,))
        .await
        .unwrap()
}

// ── Pure pieces ────────────────────────────────────────────────────────────────────────────────────────────

#[test]
fn signatures_match_githubs_documented_example() {
    let header = "sha256=757107ea0eb2509fc211221cce984b8a37570b6d7586c22c46f4379c8b043e17";
    assert!(github::signature_ok(
        "It's a Secret to Everybody",
        b"Hello, World!",
        header
    ));
    assert!(!github::signature_ok(
        "It's a Secret to Everybody",
        b"Hello, World?",
        header
    ));
    assert!(!github::signature_ok("other", b"Hello, World!", header));
    assert!(!github::signature_ok(
        "It's a Secret to Everybody",
        b"Hello, World!",
        "sha1=abc"
    ));
}

#[test]
fn task_keys_are_found_in_any_case_on_word_boundaries() {
    let n = |texts: &[&str]| github::task_numbers("TEA", texts);
    assert_eq!(n(&["feature/tea-12-login"]), [12]);
    assert_eq!(n(&["Fix TEA-3 and tea-4", "TEA-3 again"]), [3, 4]);
    // Inside another word, followed by letters, zero, or no digits at all: not a key.
    assert!(n(&["steak-1", "TEA-12a", "TEA-0", "TEA-", "TEA-x"]).is_empty());
    assert_eq!(n(&["(TEA-7)", "tea-8."]), [7, 8]);
}

// ── Connecting ─────────────────────────────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn connecting_needs_the_person_who_started_it_and_offers_only_their_installations() {
    let f = fixture().await;
    let before =
        f.t.as_user(f.ann)
            .query::<github::status>((f.space,))
            .await
            .unwrap();
    assert!(!before.configured && before.install_url.is_none());
    assert_eq!(
        code(
            f.t.as_user(f.ann)
                .mutation::<github::authorize>((f.space,))
                .await
                .unwrap_err()
        ),
        "not_configured"
    );
    configure(&f).await;
    // Members without Manage space can't start it.
    assert_eq!(
        code(
            f.t.as_user(f.bob)
                .mutation::<github::authorize>((f.space,))
                .await
                .unwrap_err()
        ),
        "forbidden"
    );
    let url =
        f.t.as_user(f.ann)
            .mutation::<github::authorize>((f.space,))
            .await
            .unwrap();
    assert!(url.contains("/login/oauth/authorize?client_id=Iv1.test&state="));
    let state = url::Url::parse(&url)
        .unwrap()
        .query_pairs()
        .find(|(k, _)| k == "state")
        .unwrap()
        .1
        .to_string();
    let waiting =
        f.t.as_user(f.ann)
            .query::<github::status>((f.space,))
            .await
            .unwrap();
    assert!(!waiting.returned && waiting.choices.is_empty());
    // Someone else's browser coming back with Ann's state gets nothing.
    assert_eq!(
        code(
            f.t.as_user(f.bob)
                .action::<github::connect>(("good".into(), state.clone()))
                .await
                .unwrap_err()
        ),
        "forbidden"
    );
    // A forged state too.
    assert_eq!(
        code(
            f.t.as_user(f.ann)
                .action::<github::connect>(("good".into(), format!("{state}x")))
                .await
                .unwrap_err()
        ),
        "forbidden"
    );
    let space =
        f.t.as_user(f.ann)
            .action::<github::connect>(("good".into(), state))
            .await
            .unwrap();
    assert_eq!(space, f.space);
    let back =
        f.t.as_user(f.ann)
            .query::<github::status>((f.space,))
            .await
            .unwrap();
    assert!(back.returned && back.configured && back.can_manage);
    assert_eq!(
        back.install_url.as_deref(),
        Some(
            format!(
                "{}/apps/pingo-test/installations/new",
                url.split("/login").next().unwrap()
            )
            .as_str()
        )
    );
    let accounts: Vec<_> = back.choices.iter().map(|c| c.account.as_str()).collect();
    assert_eq!(accounts, ["acme", "other"]);
    // Only an installation GitHub listed for Ann.
    assert_eq!(
        code(
            f.t.as_user(f.ann)
                .mutation::<github::link>((f.space, 42))
                .await
                .unwrap_err()
        ),
        "forbidden"
    );
    f.t.as_user(f.ann)
        .mutation::<github::link>((f.space, 7))
        .await
        .unwrap();
    let linked =
        f.t.as_user(f.bob)
            .query::<github::status>((f.space,))
            .await
            .unwrap();
    assert_eq!(linked.installs.len(), 1);
    assert_eq!(linked.installs[0].account, "acme");
    assert!(!linked.can_manage && linked.choices.is_empty());
    let ann_view =
        f.t.as_user(f.ann)
            .query::<github::status>((f.space,))
            .await
            .unwrap();
    assert_eq!(ann_view.choices.len(), 1, "acme is connected now");
    // Outsiders see nothing.
    assert!(
        f.t.as_user(f.eve)
            .query::<github::status>((f.space,))
            .await
            .is_err()
    );
}

#[tokio::test]
async fn the_callback_hands_the_code_to_the_app_in_the_fragment() {
    let f = fixture().await;
    let res = github::router()
        .with_state(f.t.app().clone())
        .oneshot(
            Request::get(format!("{}?code=abc&state=s.1", github::CALLBACK_PATH))
                .body(Body::empty())
                .unwrap(),
        )
        .await
        .unwrap();
    assert!(res.status().is_redirection());
    let to = res.headers()["location"].to_str().unwrap();
    assert!(to.ends_with("/#githubCode=abc&githubState=s.1"), "{to}");
}

// ── Webhooks ───────────────────────────────────────────────────────────────────────────────────────────────

#[tokio::test]
async fn deliveries_must_be_signed() {
    let f = fixture().await;
    let body = serde_json::to_vec(&json!({ "zen": "hi" })).unwrap();
    assert_eq!(
        deliver_raw(&f, "ping", "sha256=00", body.clone()).await,
        StatusCode::SERVICE_UNAVAILABLE,
        "not set up yet"
    );
    configure(&f).await;
    assert_eq!(
        deliver_raw(&f, "ping", "sha256=00", body.clone()).await,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        deliver_raw(&f, "ping", "", body.clone()).await,
        StatusCode::UNAUTHORIZED
    );
    assert_eq!(
        deliver(&f, "ping", json!({ "zen": "hi" })).await,
        StatusCode::OK
    );
}

#[tokio::test]
async fn prs_link_tasks_by_key_and_move_them_forward() {
    let f = fixture().await;
    configure(&f).await;
    let (b, ids) = board_with_review(&f).await;
    let names: Vec<_> = b.columns.iter().map(|c| c.name.as_str()).collect();
    assert_eq!(names, ["To do", "In progress", "In review", "Done"]);
    // Not connected yet: nothing links.
    deliver(
        &f,
        "pull_request",
        pr(open_pr(5, "tea-1-login", "Login"), 7),
    )
    .await;
    assert!(prs(&f, ids[0]).await.is_empty());
    connect(&f).await;

    // The branch names TEA-1, the title TEA-2.
    assert_eq!(
        deliver(
            &f,
            "pull_request",
            pr(open_pr(5, "feature/tea-1-login", "Login, see TEA-2"), 7)
        )
        .await,
        StatusCode::OK
    );
    for id in &ids {
        let d = detail(&f, *id).await;
        assert_eq!(d.status_name, "In review");
        let g = d.card.github.clone().unwrap();
        assert_eq!((g.prs, g.state), (1, PrState::Open));
        let e = &d.events[0];
        assert_eq!((e.kind.as_str(), e.actor), ("status", None));
        assert!(
            d.events
                .iter()
                .any(|e| e.kind == "pr" && e.detail == "acme/app#5")
        );
    }
    let p = &prs(&f, ids[0]).await[0];
    assert_eq!(
        (p.number, p.head.as_str(), p.author.as_str()),
        (5, "feature/tea-1-login", "octo")
    );

    // The title stops naming TEA-2: unlinked, badge gone (the task stays where it is).
    deliver(
        &f,
        "pull_request",
        pr(open_pr(5, "feature/tea-1-login", "Login"), 7),
    )
    .await;
    assert!(prs(&f, ids[1]).await.is_empty());
    assert!(detail(&f, ids[1]).await.card.github.is_none());

    // A second, draft PR for TEA-1; then #5 merges. A draft still pending keeps the task out of Done.
    deliver(
        &f,
        "pull_request",
        pr(
            Pr {
                draft: true,
                ..open_pr(6, "tea-1-tests", "Tests")
            },
            7,
        ),
    )
    .await;
    deliver(
        &f,
        "pull_request",
        pr(
            Pr {
                state: "closed",
                merged: Some("c2"),
                ..open_pr(5, "feature/tea-1-login", "Login")
            },
            7,
        ),
    )
    .await;
    let d = detail(&f, ids[0]).await;
    assert_eq!(d.status_name, "In review");
    assert_eq!(d.card.github.as_ref().unwrap().state, PrState::Draft);
    assert!(
        d.events
            .iter()
            .any(|e| e.kind == "prMerged" && e.actor.is_none())
    );
    // The draft is closed without merging: everything left is merged, so Done.
    deliver(
        &f,
        "pull_request",
        pr(
            Pr {
                state: "closed",
                draft: true,
                ..open_pr(6, "tea-1-tests", "Tests")
            },
            7,
        ),
    )
    .await;
    let d = detail(&f, ids[0]).await;
    assert_eq!(d.status_name, "Done");
    assert_eq!(d.card.github.as_ref().unwrap().state, PrState::Merged);

    // Someone moves it back by hand; a later edit to the merged PR doesn't fight them.
    f.t.as_user(f.ann)
        .mutation::<tasks::moveTask>((ids[0], b.columns[1].id, None, None))
        .await
        .unwrap();
    deliver(
        &f,
        "pull_request",
        pr(
            Pr {
                state: "closed",
                merged: Some("c2"),
                ..open_pr(5, "feature/tea-1-login", "Login (edited)")
            },
            7,
        ),
    )
    .await;
    assert_eq!(detail(&f, ids[0]).await.status_name, "In progress");

    // A PR from a fork links TEA-2 but doesn't move it: anyone can open one on a public repo.
    f.t.as_user(f.ann)
        .mutation::<tasks::moveTask>((ids[1], b.columns[0].id, None, None))
        .await
        .unwrap();
    let from_fork = Pr {
        from: "stranger/app",
        ..open_pr(9, "tea-2", "Drive-by")
    };
    deliver(&f, "pull_request", pr(from_fork, 7)).await;
    assert_eq!(prs(&f, ids[1]).await.len(), 1);
    assert_eq!(detail(&f, ids[1]).await.status_name, "To do");
}

#[tokio::test]
async fn boards_can_turn_moves_off_or_pick_their_columns() {
    let f = fixture().await;
    configure(&f).await;
    connect(&f).await;
    let (b, ids) = board_with_review(&f).await;
    let view =
        f.t.as_user(f.ann)
            .query::<github::boardSettings>((b.board.id,))
            .await
            .unwrap();
    assert!(view.auto && view.connected && view.can_manage);
    assert_eq!(view.review, Some(b.columns[2].id));
    assert_eq!(view.done, Some(b.columns[3].id));
    // Bob (a member, not the board's creator) can't change it.
    assert_eq!(
        code(
            f.t.as_user(f.bob)
                .mutation::<github::setBoard>((b.board.id, false, None, None))
                .await
                .unwrap_err()
        ),
        "forbidden"
    );
    f.t.as_user(f.ann)
        .mutation::<github::setBoard>((b.board.id, false, None, None))
        .await
        .unwrap();
    deliver(&f, "pull_request", pr(open_pr(1, "tea-1", "x"), 7)).await;
    let d = detail(&f, ids[0]).await;
    assert_eq!(d.status_name, "To do", "off: shown, not moved");
    assert!(d.card.github.is_some());
    // On, with "In progress" as the review column.
    f.t.as_user(f.ann)
        .mutation::<github::setBoard>((b.board.id, true, Some(b.columns[1].id), None))
        .await
        .unwrap();
    deliver(&f, "pull_request", pr(open_pr(2, "tea-2", "y"), 7)).await;
    assert_eq!(detail(&f, ids[1]).await.status_name, "In progress");
    deliver(
        &f,
        "pull_request",
        pr(
            Pr {
                state: "closed",
                merged: Some("c3"),
                ..open_pr(2, "tea-2", "y")
            },
            7,
        ),
    )
    .await;
    assert_eq!(
        detail(&f, ids[1]).await.status_name,
        "In progress",
        "no Done column picked"
    );
}

#[tokio::test]
async fn keys_only_match_in_spaces_the_installation_is_connected_to() {
    let f = fixture().await;
    configure(&f).await;
    connect(&f).await;
    let (_, ids) = board_with_review(&f).await;
    // Eve's own space, also "Team", so also TEA-1: installation 7 isn't connected there.
    let other =
        f.t.as_user(f.eve)
            .mutation::<spaces::create>(("Team".into(), None))
            .await
            .unwrap();
    let ob =
        f.t.as_user(f.eve)
            .mutation::<boards::create>((other, "Dev".into(), None, None))
            .await
            .unwrap();
    let theirs =
        f.t.as_user(f.eve)
            .mutation::<tasks::create>((
                ob,
                "Theirs".into(),
                None,
                None,
                None,
                None,
                None,
                None,
                None,
            ))
            .await
            .unwrap();
    assert_eq!(theirs.key, "TEA-1");
    deliver(&f, "pull_request", pr(open_pr(1, "tea-1", "x"), 7)).await;
    deliver(&f, "pull_request", pr(open_pr(2, "tea-2", "x"), 99)).await;
    assert_eq!(prs(&f, ids[0]).await.len(), 1);
    assert!(
        prs(&f, ids[1]).await.is_empty(),
        "installation 99 isn't connected"
    );
    let t =
        f.t.as_user(f.eve)
            .query::<tasks::get>((theirs.id,))
            .await
            .unwrap();
    assert!(t.card.github.is_none());
    // Outsiders can't read the links.
    assert!(
        f.t.as_user(f.eve)
            .query::<github::taskPrs>((ids[0],))
            .await
            .is_err()
    );

    // Disconnecting removes the links and the badges.
    f.t.as_user(f.ann)
        .mutation::<github::unlink>((f.space, 7))
        .await
        .unwrap();
    f.t.run_due_jobs().await.unwrap();
    assert!(prs(&f, ids[0]).await.is_empty());
    assert!(detail(&f, ids[0]).await.card.github.is_none());
}

// ── Environments ───────────────────────────────────────────────────────────────────────────────────────────

async fn envs(f: &Fixture, task: Id<tasks::Task>) -> Vec<String> {
    prs(f, task).await[0].envs.clone()
}
async fn merge(f: &Fixture, number: u32, branch: &str, sha: &str) {
    deliver(
        f,
        "pull_request",
        pr(
            Pr {
                state: "closed",
                merged: Some(sha),
                ..open_pr(number, branch, "x")
            },
            7,
        ),
    )
    .await;
}

#[tokio::test]
async fn a_merge_unblocks_what_waited_for_it() {
    let f = fixture().await;
    configure(&f).await;
    let (_, ids) = board_with_review(&f).await;
    connect(&f).await;
    let ann = f.t.as_user(f.ann);
    ann.mutation::<tasks::depend>((ids[1], ids[0], true))
        .await
        .unwrap();
    // A pull request moves a blocked task all the same: the block is shown, not enforced.
    deliver(&f, "pull_request", pr(open_pr(2, "tea-2", "y"), 7)).await;
    let d = detail(&f, ids[1]).await;
    assert_eq!(
        (d.status_name.as_str(), d.card.blockers),
        ("In review", Some(1))
    );
    merge(&f, 1, "tea-1", "c1").await;
    assert_eq!(detail(&f, ids[1]).await.card.blockers, None);
}

#[tokio::test]
async fn merged_prs_follow_branches_and_deployments_into_environments() {
    let f = fixture().await;
    let fake = configure(&f).await;
    connect(&f).await;
    let (_, ids) = board_with_review(&f).await;
    f.t.as_user(f.ann)
        .mutation::<github::setEnvs>((
            f.space,
            vec![
                EnvRule {
                    name: "Staging".into(),
                    branch: Some("refs/heads/main".into()),
                },
                EnvRule {
                    name: "Production".into(),
                    branch: None,
                },
            ],
        ))
        .await
        .unwrap();
    let status =
        f.t.as_user(f.ann)
            .query::<github::status>((f.space,))
            .await
            .unwrap();
    assert_eq!(status.envs[0].branch.as_deref(), Some("main"));

    merge(&f, 1, "tea-1", "c2").await;
    f.t.run_due_jobs().await.unwrap();
    assert!(envs(&f, ids[0]).await.is_empty(), "nothing deployed yet");

    deliver(&f, "push", push("c3", "main")).await;
    f.t.run_due_jobs().await.unwrap();
    assert_eq!(envs(&f, ids[0]).await, ["Staging"]);
    let d = detail(&f, ids[0]).await;
    assert_eq!(d.card.github.unwrap().env.as_deref(), Some("Staging"));
    assert!(
        d.events
            .iter()
            .any(|e| e.kind == "env" && e.detail == "Staging" && e.actor.is_none())
    );

    // Other branches, failed deployments and environments the space doesn't list are ignored.
    deliver(&f, "push", push("c9", "experiment")).await;
    deliver(
        &f,
        "deployment_status",
        deployed("production", "c3", "failure"),
    )
    .await;
    deliver(
        &f,
        "deployment_status",
        deployed("pr-12-preview", "c3", "success"),
    )
    .await;
    let before = fake.lock().unwrap().compares;
    f.t.run_due_jobs().await.unwrap();
    assert_eq!(fake.lock().unwrap().compares, before);
    assert_eq!(envs(&f, ids[0]).await, ["Staging"]);

    // A deployment names the environment in any case.
    deliver(
        &f,
        "deployment_status",
        deployed("production", "c3", "success"),
    )
    .await;
    f.t.run_due_jobs().await.unwrap();
    assert_eq!(envs(&f, ids[0]).await, ["Staging", "Production"]);
    assert_eq!(
        detail(&f, ids[0]).await.card.github.unwrap().env.as_deref(),
        Some("Production")
    );

    // Staging follows main only: a late deployment of an older sha to "staging" doesn't move it.
    deliver(
        &f,
        "deployment_status",
        deployed("staging", "c1", "success"),
    )
    .await;
    f.t.run_due_jobs().await.unwrap();
    assert_eq!(envs(&f, ids[0]).await, ["Staging", "Production"]);

    // A rollback to before the merge takes it out again.
    deliver(
        &f,
        "deployment_status",
        deployed("Production", "c1", "success"),
    )
    .await;
    f.t.run_due_jobs().await.unwrap();
    assert_eq!(envs(&f, ids[0]).await, ["Staging"]);
    let d = detail(&f, ids[0]).await;
    assert_eq!(d.card.github.unwrap().env.as_deref(), Some("Staging"));
    assert!(
        d.events
            .iter()
            .any(|e| e.kind == "envGone" && e.detail == "Production")
    );

    // Renaming Staging drops it from the card and the peek until something reaches the new name.
    f.t.as_user(f.ann)
        .mutation::<github::setEnvs>((
            f.space,
            vec![EnvRule {
                name: "QA".into(),
                branch: Some("main".into()),
            }],
        ))
        .await
        .unwrap();
    assert!(envs(&f, ids[0]).await.is_empty());
    assert_eq!(detail(&f, ids[0]).await.card.github.unwrap().env, None);
}

#[tokio::test]
async fn big_deliveries_are_accepted() {
    let f = fixture().await;
    configure(&f).await;
    connect(&f).await;
    // A push with many commits: about 2 MB of JSON.
    let commits: Vec<Value> = (0..4000)
        .map(|i| json!({ "id": format!("{i:040}"), "message": "x".repeat(400) }))
        .collect();
    let mut payload = push("c3", "experiment");
    payload["commits"] = json!(commits);
    assert!(serde_json::to_vec(&payload).unwrap().len() > 1_800_000);
    assert_eq!(deliver(&f, "push", payload).await, StatusCode::OK);
}

#[tokio::test]
async fn a_merge_and_its_push_arriving_together_end_up_in_the_environment() {
    for push_first in [true, false] {
        let f = fixture().await;
        configure(&f).await;
        connect(&f).await;
        let (_, ids) = board_with_review(&f).await;
        f.t.as_user(f.ann)
            .mutation::<github::setEnvs>((
                f.space,
                vec![EnvRule {
                    name: "Staging".into(),
                    branch: Some("main".into()),
                }],
            ))
            .await
            .unwrap();
        // Staging runs c3, and TEA-1's PR merged in c2 is in it.
        merge(&f, 1, "tea-1", "c2").await;
        deliver(&f, "push", push("c3", "main")).await;
        f.t.run_due_jobs().await.unwrap();
        assert_eq!(envs(&f, ids[0]).await, ["Staging"]);

        // TEA-2's PR merges as c4: GitHub sends the push and the PR event together, in either order, and the
        // jobs they schedule run after both.
        if push_first {
            deliver(&f, "push", push("c4", "main")).await;
            merge(&f, 2, "tea-2", "c4").await;
        } else {
            merge(&f, 2, "tea-2", "c4").await;
            deliver(&f, "push", push("c4", "main")).await;
        }
        f.t.run_due_jobs().await.unwrap();
        assert_eq!(
            envs(&f, ids[1]).await,
            ["Staging"],
            "push first: {push_first}"
        );
        assert_eq!(
            envs(&f, ids[0]).await,
            ["Staging"],
            "push first: {push_first}"
        );

        // A late recheck against an old head doesn't move the head back or take anything out.
        f.t.mutation::<github::reached>((
            f.space,
            7i64,
            "acme/app".to_string(),
            "Staging".to_string(),
            "c3".to_string(),
            Vec::<String>::new(),
            vec!["c4".to_string()],
            Some(0.0),
        ))
        .await
        .unwrap();
        f.t.run_due_jobs().await.unwrap();
        assert_eq!(envs(&f, ids[1]).await, ["Staging"], "stale move ignored");
    }
}
