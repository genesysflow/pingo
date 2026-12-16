//! GitHub: a GitHub App the server's operator registers, connected to spaces by their admins. Its webhooks link
//! pull requests to tasks by key (`FW-12` in the branch, title or body), move tasks as PRs open and merge, and
//! track which environments a merged PR has reached (docs/WORK_PLAN.md, "GitHub").
//!
//! - Credentials live in the Environment (dashboard or `env set`), with the process environment as a fallback
//!   for Docker, like `PINGO_MEDIA_SECRET`. Code can't write them, so there's no one-click app manifest flow.
//! - Connecting proves access: GitHub doesn't vouch for the `installation_id` it appends to a setup redirect, so
//!   a space admin signs in with GitHub (OAuth, with a signed `state`) and picks from the installations that
//!   their GitHub account can reach (`GET /user/installations`).
//! - Keys only match in spaces the installation is connected to, so a repo can't touch another space's tasks.
//! - Webhooks are verified (HMAC over the raw body, constant time) in an action before anything is parsed;
//!   mutations never touch the network, and every GitHub API call happens in an action.
//! - "In staging" means the PR's merge commit is contained in what staging runs: the head of the branch mapped
//!   to it, or the sha a successful deployment to it reported. Containment is checked with the compare API.
use crate::boards::{self, Board, TaskStatus};
use crate::model::*;
use crate::tasks::{self, Task};
use axum::Router;
use axum::extract::{DefaultBodyLimit, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Redirect, Response};
use axum::routing::{get, post};
use base64::Engine;
use base64::engine::general_purpose::{STANDARD, URL_SAFE_NO_PAD};
use hmac::{Hmac, Mac};
use rxferrix::App;
use rxferrix::QueryDb;
use rxferrix::auth::User;
use rxferrix::prelude::*;
use serde_json::Value;
use sha2::Sha256;
use std::collections::{HashMap, HashSet};
use std::time::Duration;

pub const WEBHOOK_PATH: &str = "/github/webhook";
pub const CALLBACK_PATH: &str = "/github/callback";
/// How long a "Connect GitHub" round trip may take.
const PENDING_MS: f64 = 15.0 * 60.0 * 1000.0;
/// Task keys linked from one PR.
const MAX_KEYS: usize = 20;
/// Merged PRs checked per environment update: the newest, so an old repo doesn't cost hundreds of API calls.
const MAX_CANDIDATES: usize = 50;
const MAX_ENVS: usize = 10;
const MAX_BODY_SCAN: usize = 20_000;

// ── Tables ─────────────────────────────────────────────────────────────────────────────────────────────────

/// A GitHub App installation (an org or user account) connected to a space.
#[table(name = "github_installs")]
#[index(by_installation = [installation])]
#[index(by_space = [space])]
pub struct GithubInstall {
    pub space: Id<Space>,
    pub installation: i64,
    pub account: String,
    pub created_by: Id<User>,
}

/// One "Connect GitHub" round trip: who started it for which space, and what their GitHub account can reach.
#[table(name = "github_pending")]
#[index(by_user = [user])]
pub struct GithubPending {
    pub user: Id<User>,
    pub space: Id<Space>,
    pub choices: Vec<InstallChoice>,
    pub expires: f64,
}

#[object]
#[derive(Clone, Debug, PartialEq)]
pub struct InstallChoice {
    pub installation: i64,
    pub account: String,
}

/// The space's environments, in promotion order. A branch maps pushes to that branch onto the environment;
/// without one, only deployments name it.
#[table(name = "github_settings")]
#[index(by_space = [space])]
pub struct GithubSettings {
    pub space: Id<Space>,
    pub envs: Vec<EnvRule>,
}

#[object]
#[derive(Clone, Debug, PartialEq)]
pub struct EnvRule {
    pub name: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub branch: Option<String>,
}

#[object]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum PrState {
    Open,
    Draft,
    Merged,
    Closed,
}

/// A PR linked to a task. One row per task the PR names, so the peek reads them by task.
#[table(name = "task_prs")]
#[index(by_task = [task])]
#[index(by_pr = [repo, number])]
#[index(by_space_repo_merged = [space, repo, merged])]
#[index(by_space_installation = [space, installation])]
pub struct TaskPr {
    pub task: Id<Task>,
    pub space: Id<Space>,
    /// The connection that linked it: disconnecting removes its links.
    pub installation: i64,
    pub repo: String,
    pub number: u32,
    pub title: String,
    pub url: String,
    pub state: PrState,
    pub merged: bool,
    pub head: String,
    pub base: String,
    pub merge_sha: Option<String>,
    pub author: String,
    /// Environments its merge commit is in, in the order it reached them.
    pub envs: Vec<String>,
}

/// What an environment runs now, per repo: the last head we checked containment against.
#[table(name = "github_heads")]
#[index(by_space_repo_env = [space, repo, env])]
pub struct GithubHead {
    pub space: Id<Space>,
    pub repo: String,
    pub env: String,
    pub sha: String,
    /// When the delivery that moved it arrived, so an older one finishing late can't move it back.
    pub at: f64,
}

/// Per-board automation. No row: on, with the first column named like "review" and the first Done column.
#[table(name = "board_github")]
#[index(by_board = [board])]
pub struct BoardGithub {
    pub board: Id<Board>,
    pub auto: bool,
    pub review: Option<Id<TaskStatus>>,
    pub done: Option<Id<TaskStatus>>,
}

/// What a card shows, kept on the task row so board columns read no PR rows.
#[object]
#[derive(Clone, Debug, PartialEq)]
pub struct TaskGithub {
    pub prs: u32,
    pub state: PrState,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub env: Option<String>,
}

// ── Views ──────────────────────────────────────────────────────────────────────────────────────────────────

#[object]
#[derive(Clone, Debug)]
pub struct GithubStatus {
    /// The server's operator registered the GitHub App.
    pub configured: bool,
    /// Where to install the app on an org or account.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub install_url: Option<String>,
    pub installs: Vec<InstallChoice>,
    /// After "Connect GitHub": the caller's installations not connected yet.
    pub choices: Vec<InstallChoice>,
    /// A "Connect GitHub" round trip came back for this caller (choices may be empty).
    pub returned: bool,
    pub envs: Vec<EnvRule>,
    pub can_manage: bool,
}

#[object]
#[derive(Clone, Debug)]
pub struct PrView {
    pub repo: String,
    pub number: u32,
    pub title: String,
    pub url: String,
    pub state: PrState,
    pub head: String,
    pub base: String,
    pub author: String,
    pub envs: Vec<String>,
}

#[object]
#[derive(Clone, Debug)]
pub struct BoardGithubView {
    pub auto: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub review: Option<Id<TaskStatus>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub done: Option<Id<TaskStatus>>,
    /// The space has a GitHub connection, so the settings matter.
    pub connected: bool,
    pub can_manage: bool,
}

/// A pull request as a webhook describes it.
#[object]
#[derive(Clone, Debug)]
pub struct PrInfo {
    pub repo: String,
    pub number: u32,
    pub title: String,
    pub body: String,
    pub url: String,
    pub state: PrState,
    pub head: String,
    pub base: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub merge_sha: Option<String>,
    pub author: String,
    /// Opened from another repository (or one since deleted): anyone can do that on a public repo, so it links
    /// but doesn't move tasks.
    pub fork: bool,
}

// ── Configuration ──────────────────────────────────────────────────────────────────────────────────────────

pub struct Config {
    pub slug: String,
    pub client_id: String,
    pub client_secret: String,
    pub private_key: String,
    pub webhook_secret: String,
    pub api: String,
    pub web: String,
}

async fn setting(env: &rxferrix::env::Env, name: &str) -> Result<Option<String>> {
    let value = env.get(name).await?.filter(|v| !v.trim().is_empty());
    Ok(value.or_else(|| std::env::var(name).ok().filter(|v| !v.trim().is_empty())))
}

/// `None` until the operator set every credential.
pub async fn config(env: &rxferrix::env::Env) -> Result<Option<Config>> {
    let (Some(slug), Some(client_id), Some(client_secret), Some(private_key), Some(webhook_secret)) = (
        setting(env, "PINGO_GITHUB_APP_SLUG").await?,
        setting(env, "PINGO_GITHUB_CLIENT_ID").await?,
        setting(env, "PINGO_GITHUB_CLIENT_SECRET").await?,
        setting(env, "PINGO_GITHUB_PRIVATE_KEY").await?,
        setting(env, "PINGO_GITHUB_WEBHOOK_SECRET").await?,
    ) else {
        return Ok(None);
    };
    let trim = |s: String| s.trim().trim_end_matches('/').to_string();
    Ok(Some(Config {
        slug: slug.trim().into(),
        client_id: client_id.trim().into(),
        client_secret: client_secret.trim().into(),
        // Pasted keys often lose their line breaks; `\n` escapes are put back.
        private_key: private_key.replace("\\n", "\n"),
        webhook_secret,
        api: trim(
            setting(env, "PINGO_GITHUB_API_URL")
                .await?
                .unwrap_or_else(|| "https://api.github.com".into()),
        ),
        web: trim(
            setting(env, "PINGO_GITHUB_URL")
                .await?
                .unwrap_or_else(|| "https://github.com".into()),
        ),
    }))
}

// ── Pure helpers ───────────────────────────────────────────────────────────────────────────────────────────

/// Task numbers named as `PREFIX-<n>` in any of the texts, case-insensitively (branches are usually lower
/// case), in order of appearance, at most [`MAX_KEYS`].
pub fn task_numbers(prefix: &str, texts: &[&str]) -> Vec<u32> {
    let needle = format!("{}-", prefix.to_lowercase());
    let mut out = Vec::new();
    for text in texts {
        let lower = text.to_lowercase();
        let bytes = lower.as_bytes();
        let mut from = 0;
        while let Some(at) = lower[from..].find(&needle) {
            let start = from + at;
            from = start + needle.len();
            if start > 0 && bytes[start - 1].is_ascii_alphanumeric() {
                continue;
            }
            let digits: String = lower[from..]
                .chars()
                .take_while(|c| c.is_ascii_digit())
                .collect();
            let after = lower[from + digits.len()..].chars().next();
            if digits.is_empty() || digits.len() > 9 || after.is_some_and(|c| c.is_alphanumeric()) {
                continue;
            }
            if let Ok(n) = digits.parse::<u32>()
                && n > 0
                && !out.contains(&n)
            {
                out.push(n);
                if out.len() >= MAX_KEYS {
                    return out;
                }
            }
        }
    }
    out
}

/// Checks `X-Hub-Signature-256` (`sha256=<hex>`) over the raw body, in constant time.
pub fn signature_ok(secret: &str, body: &[u8], header: &str) -> bool {
    let Some(hex) = header.strip_prefix("sha256=") else {
        return false;
    };
    let Some(expected) = decode_hex(hex) else {
        return false;
    };
    let Ok(mut mac) = Hmac::<Sha256>::new_from_slice(secret.as_bytes()) else {
        return false;
    };
    mac.update(body);
    mac.verify_slice(&expected).is_ok()
}

fn decode_hex(s: &str) -> Option<Vec<u8>> {
    if !s.len().is_multiple_of(2) {
        return None;
    }
    (0..s.len())
        .step_by(2)
        .map(|i| u8::from_str_radix(s.get(i..i + 2)?, 16).ok())
        .collect()
}

/// A PR from a `pull_request` payload.
pub fn pr_info(payload: &Value) -> Option<PrInfo> {
    let pr = payload.get("pull_request")?;
    let s = |v: &Value, k: &str| v.get(k).and_then(Value::as_str).unwrap_or("").to_string();
    let merged = pr.get("merged").and_then(Value::as_bool).unwrap_or(false)
        || pr.get("merged_at").is_some_and(|m| !m.is_null());
    let state = if merged {
        PrState::Merged
    } else if s(pr, "state") == "closed" {
        PrState::Closed
    } else if pr.get("draft").and_then(Value::as_bool).unwrap_or(false) {
        PrState::Draft
    } else {
        PrState::Open
    };
    let body: String = s(pr, "body").chars().take(MAX_BODY_SCAN).collect();
    Some(PrInfo {
        repo: s(payload.get("repository")?, "full_name"),
        number: pr.get("number").and_then(Value::as_u64)? as u32,
        title: s(pr, "title").chars().take(300).collect(),
        body,
        url: s(pr, "html_url"),
        state,
        head: s(pr.get("head")?, "ref"),
        base: s(pr.get("base")?, "ref"),
        merge_sha: merged
            .then(|| s(pr, "merge_commit_sha"))
            .filter(|m| !m.is_empty()),
        author: pr.get("user").map(|u| s(u, "login")).unwrap_or_default(),
        fork: pr
            .get("head")
            .and_then(|h| h.get("repo"))
            .and_then(|r| r.get("full_name"))
            .and_then(Value::as_str)
            != payload
                .get("repository")
                .and_then(|r| r.get("full_name"))
                .and_then(Value::as_str),
    })
}

/// The furthest environment among the merged PRs, by the space's order.
fn furthest_env(order: &[EnvRule], rows: &[&TaskPr]) -> Option<String> {
    // Environments since removed from the space's list don't count.
    rows.iter()
        .filter(|r| r.merged)
        .flat_map(|r| &r.envs)
        .filter_map(|e| order.iter().position(|o| o.name.eq_ignore_ascii_case(e)))
        .max()
        .map(|i| order[i].name.clone())
}

/// The card's summary: any open PR shows as open (a draft only if nothing is open), else merged, else closed.
pub fn summary(order: &[EnvRule], rows: &[&TaskPr]) -> Option<TaskGithub> {
    if rows.is_empty() {
        return None;
    }
    let has = |s: PrState| rows.iter().any(|r| r.state == s);
    let state = [PrState::Open, PrState::Draft, PrState::Merged]
        .into_iter()
        .find(|s| has(*s))
        .unwrap_or(PrState::Closed);
    Some(TaskGithub {
        prs: rows.len() as u32,
        state,
        env: furthest_env(order, rows),
    })
}

// ── Reads shared by queries and mutations ──────────────────────────────────────────────────────────────────

async fn installs(db: &QueryDb, space: Id<Space>) -> Result<Vec<Doc<GithubInstall>>> {
    db.query::<GithubInstall>()
        .with_index(GithubInstall::by_space, |q| {
            q.eq(GithubInstall::space, space)
        })
        .take(50)
        .await
}

async fn installs_of(db: &QueryDb, installation: i64) -> Result<Vec<Doc<GithubInstall>>> {
    db.query::<GithubInstall>()
        .with_index(GithubInstall::by_installation, |q| {
            q.eq(GithubInstall::installation, installation)
        })
        .take(50)
        .await
}

async fn settings(db: &QueryDb, space: Id<Space>) -> Result<Option<Doc<GithubSettings>>> {
    db.query::<GithubSettings>()
        .with_index(GithubSettings::by_space, |q| {
            q.eq(GithubSettings::space, space)
        })
        .first()
        .await
}

async fn env_order(db: &QueryDb, space: Id<Space>) -> Result<Vec<EnvRule>> {
    Ok(settings(db, space)
        .await?
        .map(|s| s.envs.clone())
        .unwrap_or_default())
}

async fn rows_of_task(db: &QueryDb, task: Id<Task>) -> Result<Vec<Doc<TaskPr>>> {
    db.query::<TaskPr>()
        .with_index(TaskPr::by_task, |q| q.eq(TaskPr::task, task))
        .take(100)
        .await
}

async fn pending_of(db: &QueryDb, user: Id<User>) -> Result<Option<Doc<GithubPending>>> {
    db.query::<GithubPending>()
        .with_index(GithubPending::by_user, |q| q.eq(GithubPending::user, user))
        .first()
        .await
}

/// The board's automation as it applies: its row, else the defaults.
async fn board_config(
    db: &QueryDb,
    board: Id<Board>,
) -> Result<(bool, Option<Id<TaskStatus>>, Option<Id<TaskStatus>>)> {
    let row = db
        .query::<BoardGithub>()
        .with_index(BoardGithub::by_board, |q| q.eq(BoardGithub::board, board))
        .first()
        .await?;
    if let Some(r) = row {
        return Ok((r.auto, r.review, r.done));
    }
    let cols = boards::columns(db, board).await?;
    let review = cols
        .iter()
        .find(|c| c.name.to_lowercase().contains("review"))
        .map(|c| c.id);
    let done = cols
        .iter()
        .find(|c| c.category == boards::StatusCategory::Done)
        .map(|c| c.id);
    Ok((true, review, done))
}

async fn require_manage_space(db: &QueryDb, space: Id<Space>, user: Id<User>) -> Result<()> {
    let perms = require_perm(db, space, user, Perm::VIEW).await?;
    if !perms.contains(Perm::MANAGE_SPACE) {
        return Err(user_error(
            "forbidden",
            "Only people who can manage the space can change its GitHub connection",
        ));
    }
    Ok(())
}

// ── Public functions ───────────────────────────────────────────────────────────────────────────────────────

#[query]
pub async fn status(ctx: &QueryCtx, space: Id<Space>) -> Result<GithubStatus> {
    let user = ctx.auth.require_user()?;
    let perms = require_perm(&ctx.db, space, user, Perm::VIEW).await?;
    let cfg = config(&ctx.env).await?;
    let connected: Vec<InstallChoice> = installs(&ctx.db, space)
        .await?
        .iter()
        .map(|i| InstallChoice {
            installation: i.installation,
            account: i.account.clone(),
        })
        .collect();
    let pending = pending_of(&ctx.db, user)
        .await?
        .filter(|p| p.space == space && p.expires > ctx.now());
    // Until GitHub sends the admin back, the row holds only the sentinel.
    let returned = pending.as_ref().is_some_and(|p| !is_sentinel(&p.choices));
    let choices = pending
        .map(|p| {
            p.choices
                .iter()
                .filter(|c| {
                    c.installation >= 0
                        && !connected.iter().any(|i| i.installation == c.installation)
                })
                .cloned()
                .collect()
        })
        .unwrap_or_default();
    Ok(GithubStatus {
        install_url: cfg
            .as_ref()
            .map(|c| format!("{}/apps/{}/installations/new", c.web, c.slug)),
        configured: cfg.is_some(),
        installs: connected,
        choices,
        returned,
        envs: env_order(&ctx.db, space).await?,
        can_manage: perms.contains(Perm::MANAGE_SPACE),
    })
}

/// Starts "Connect GitHub": the URL of GitHub's sign-in, carrying a `state` only this server can make.
#[mutation]
pub async fn authorize(ctx: &MutationCtx, space: Id<Space>) -> Result<String> {
    let user = ctx.auth.require_user()?;
    require_manage_space(&ctx.db, space, user).await?;
    let cfg = config(&ctx.env)
        .await?
        .ok_or_else(|| user_error("not_configured", "The server's GitHub App isn't set up yet"))?;
    rate_limit(ctx, user, "github", 20).await?;
    if let Some(old) = pending_of(&ctx.db, user).await? {
        ctx.db.delete(old.id).await?;
    }
    // A sentinel choice marks "not back from GitHub yet".
    let id = ctx
        .db
        .insert(GithubPending {
            user,
            space,
            choices: vec![InstallChoice {
                installation: -1,
                account: String::new(),
            }],
            expires: ctx.now() + PENDING_MS,
        })
        .await?;
    let state = sign_state(&cfg.client_secret, &id.to_string());
    Ok(format!(
        "{}/login/oauth/authorize?client_id={}&state={}",
        cfg.web,
        url::form_urlencoded::byte_serialize(cfg.client_id.as_bytes()).collect::<String>(),
        url::form_urlencoded::byte_serialize(state.as_bytes()).collect::<String>(),
    ))
}

fn is_sentinel(choices: &[InstallChoice]) -> bool {
    matches!(choices, [c] if c.installation < 0)
}

/// `<pending id>.<hmac>`: the callback can trust which round trip it belongs to.
fn sign_state(secret: &str, id: &str) -> String {
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).expect("any key length");
    mac.update(id.as_bytes());
    format!(
        "{id}.{}",
        URL_SAFE_NO_PAD.encode(mac.finalize().into_bytes())
    )
}
fn verify_state(secret: &str, state: &str) -> Option<String> {
    let (id, sig) = state.split_once('.')?;
    let sig = URL_SAFE_NO_PAD.decode(sig).ok()?;
    let mut mac = Hmac::<Sha256>::new_from_slice(secret.as_bytes()).ok()?;
    mac.update(id.as_bytes());
    mac.verify_slice(&sig).ok()?;
    Some(id.to_string())
}

/// Connects one of the installations the caller's GitHub account showed it can reach.
#[mutation]
pub async fn link(ctx: &MutationCtx, space: Id<Space>, installation: i64) -> Result<()> {
    let user = ctx.auth.require_user()?;
    require_manage_space(&ctx.db, space, user).await?;
    let pending = pending_of(&ctx.db, user)
        .await?
        .filter(|p| p.space == space && p.expires > ctx.now())
        .ok_or_else(|| user_error("expired", "Connect GitHub again; that took too long"))?;
    let choice = pending
        .choices
        .iter()
        .find(|c| c.installation == installation && installation >= 0)
        .ok_or_else(|| {
            user_error(
                "forbidden",
                "Your GitHub account can't reach that installation",
            )
        })?;
    if installs(&ctx.db, space)
        .await?
        .iter()
        .any(|i| i.installation == installation)
    {
        return Ok(());
    }
    ctx.db
        .insert(GithubInstall {
            space,
            installation,
            account: choice.account.clone(),
            created_by: user,
        })
        .await?;
    Ok(())
}

#[mutation]
pub async fn unlink(ctx: &MutationCtx, space: Id<Space>, installation: i64) -> Result<()> {
    let user = ctx.auth.require_user()?;
    require_manage_space(&ctx.db, space, user).await?;
    for i in installs(&ctx.db, space).await? {
        if i.installation == installation {
            ctx.db.delete(i.id).await?;
            ctx.scheduler
                .run_after::<purge>(Duration::ZERO, (space, installation))
                .await?;
        }
    }
    Ok(())
}

#[mutation]
#[allow(non_snake_case)]
pub async fn setEnvs(ctx: &MutationCtx, space: Id<Space>, envs: Vec<EnvRule>) -> Result<()> {
    let user = ctx.auth.require_user()?;
    require_manage_space(&ctx.db, space, user).await?;
    if envs.len() > MAX_ENVS {
        return Err(user_error("too_many", "Up to 10 environments"));
    }
    let mut clean: Vec<EnvRule> = Vec::new();
    for e in envs {
        let name = e.name.trim().to_string();
        let branch = e
            .branch
            .map(|b| b.trim().trim_start_matches("refs/heads/").to_string())
            .filter(|b| !b.is_empty());
        if name.is_empty() {
            continue;
        }
        if name.chars().count() > 40 || branch.as_ref().is_some_and(|b| b.len() > 200) {
            return Err(user_error(
                "invalid_name",
                "Environment names have up to 40 characters",
            ));
        }
        if clean.iter().any(|c| c.name.eq_ignore_ascii_case(&name)) {
            return Err(user_error(
                "duplicate",
                "Each environment needs its own name",
            ));
        }
        clean.push(EnvRule { name, branch });
    }
    match settings(&ctx.db, space).await? {
        Some(s) if s.envs == clean => {}
        Some(s) => {
            ctx.db.patch(s.id, json!({ "envs": clean })).await?;
            resummarize(ctx, space, &clean).await?;
        }
        None => {
            ctx.db
                .insert(GithubSettings {
                    space,
                    envs: clean.clone(),
                })
                .await?;
            resummarize(ctx, space, &clean).await?;
        }
    }
    Ok(())
}

/// Card summaries follow a changed environment list (renamed or removed ones drop off). Bounded: the PR rows of
/// a space are few compared with its tasks, and a write only happens where the summary changed.
async fn resummarize(ctx: &MutationCtx, space: Id<Space>, order: &[EnvRule]) -> Result<()> {
    let rows = ctx
        .db
        .query::<TaskPr>()
        .with_index(TaskPr::by_space_installation, |q| {
            q.eq(TaskPr::space, space)
        })
        .take(2000)
        .await?;
    let tasks: HashSet<Id<Task>> = rows.iter().map(|r| r.task).collect();
    for t in tasks {
        refresh_task(ctx, t, order).await?;
    }
    Ok(())
}

/// The task's PRs, newest number first per repo.
#[query]
#[allow(non_snake_case)]
pub async fn taskPrs(ctx: &QueryCtx, task: Id<Task>) -> Result<Vec<PrView>> {
    let user = ctx.auth.require_user()?;
    tasks::require_task(&ctx.db, task, user, Perm::VIEW).await?;
    let mut rows = rows_of_task(&ctx.db, task).await?;
    rows.sort_by(|a, b| a.repo.cmp(&b.repo).then(b.number.cmp(&a.number)));
    let order = env_order(&ctx.db, tasks::get_task(&ctx.db, task).await?.space).await?;
    let listed = |e: &String| order.iter().any(|o| o.name.eq_ignore_ascii_case(e));
    Ok(rows
        .iter()
        .map(|r| PrView {
            repo: r.repo.clone(),
            number: r.number,
            title: r.title.clone(),
            url: r.url.clone(),
            state: r.state,
            head: r.head.clone(),
            base: r.base.clone(),
            author: r.author.clone(),
            envs: r.envs.iter().filter(|e| listed(e)).cloned().collect(),
        })
        .collect())
}

#[query]
#[allow(non_snake_case)]
pub async fn boardSettings(ctx: &QueryCtx, board: Id<Board>) -> Result<BoardGithubView> {
    let user = ctx.auth.require_user()?;
    let (b, perms) = boards::require_board(&ctx.db, board, user, Perm::VIEW).await?;
    let (auto, review, done) = board_config(&ctx.db, board).await?;
    Ok(BoardGithubView {
        auto,
        review,
        done,
        connected: !installs(&ctx.db, b.space).await?.is_empty(),
        can_manage: b.created_by == user || perms.contains(Perm::MANAGE_WORK),
    })
}

/// Turns the board's automation on or off and picks its columns (`None`: don't move there).
#[mutation]
#[allow(non_snake_case)]
pub async fn setBoard(
    ctx: &MutationCtx,
    board: Id<Board>,
    auto: bool,
    review: Option<Id<TaskStatus>>,
    done: Option<Id<TaskStatus>>,
) -> Result<()> {
    let user = ctx.auth.require_user()?;
    boards::require_manage(&ctx.db, board, user).await?;
    for col in [review, done].into_iter().flatten() {
        if boards::column(&ctx.db, col).await?.board != board {
            return Err(user_error("not_found", "That column isn't on this board"));
        }
    }
    let row = ctx
        .db
        .query::<BoardGithub>()
        .with_index(BoardGithub::by_board, |q| q.eq(BoardGithub::board, board))
        .first()
        .await?;
    match row {
        Some(r) if r.auto == auto && r.review == review && r.done == done => {}
        Some(r) => {
            ctx.db
                .patch(
                    r.id,
                    json!({ "auto": auto, "review": review, "done": done }),
                )
                .await?
        }
        None => {
            ctx.db
                .insert(BoardGithub {
                    board,
                    auto,
                    review,
                    done,
                })
                .await?;
        }
    }
    Ok(())
}

// ── Webhooks ───────────────────────────────────────────────────────────────────────────────────────────────

/// What the webhook route answers.
#[object]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Delivery {
    Handled,
    Ignored,
    Unauthorized,
    Unconfigured,
    Invalid,
}

/// Verifies a delivery, then hands what it says to mutations. No GitHub calls here; tracking is scheduled.
#[internal_action]
pub async fn webhook(
    ctx: &ActionCtx,
    event: String,
    signature: String,
    body: Bytes,
) -> Result<Delivery> {
    let Some(cfg) = config(&ctx.env).await? else {
        return Ok(Delivery::Unconfigured);
    };
    if !signature_ok(&cfg.webhook_secret, &body, &signature) {
        return Ok(Delivery::Unauthorized);
    }
    let Ok(payload) = serde_json::from_slice::<Value>(&body) else {
        return Ok(Delivery::Invalid);
    };
    let Some(installation) = payload
        .get("installation")
        .and_then(|i| i.get("id"))
        .and_then(Value::as_i64)
    else {
        return Ok(Delivery::Ignored);
    };
    let action = payload.get("action").and_then(Value::as_str).unwrap_or("");
    let repo = payload
        .get("repository")
        .and_then(|r| r.get("full_name"))
        .and_then(Value::as_str)
        .unwrap_or("")
        .to_string();
    match event.as_str() {
        "pull_request" => {
            let Some(pr) = pr_info(&payload) else {
                return Ok(Delivery::Invalid);
            };
            ctx.run_mutation::<pull_request>((installation, pr)).await?;
        }
        "push" => {
            let deleted = payload
                .get("deleted")
                .and_then(Value::as_bool)
                .unwrap_or(false);
            let branch = payload
                .get("ref")
                .and_then(Value::as_str)
                .and_then(|r| r.strip_prefix("refs/heads/"));
            let after = payload.get("after").and_then(Value::as_str);
            match (deleted, branch, after) {
                (false, Some(branch), Some(after)) => {
                    ctx.run_mutation::<moved>((
                        installation,
                        repo,
                        Some(branch.to_string()),
                        None,
                        after.to_string(),
                    ))
                    .await?;
                }
                _ => return Ok(Delivery::Ignored),
            }
        }
        "deployment_status" => {
            let state = payload
                .get("deployment_status")
                .and_then(|d| d.get("state"))
                .and_then(Value::as_str);
            let deployment = payload.get("deployment");
            let env = deployment
                .and_then(|d| d.get("environment"))
                .and_then(Value::as_str);
            let sha = deployment
                .and_then(|d| d.get("sha"))
                .and_then(Value::as_str);
            match (state, env, sha) {
                (Some("success"), Some(env), Some(sha)) => {
                    ctx.run_mutation::<moved>((
                        installation,
                        repo,
                        None,
                        Some(env.to_string()),
                        sha.to_string(),
                    ))
                    .await?;
                }
                _ => return Ok(Delivery::Ignored),
            }
        }
        "installation" if action == "deleted" => {
            ctx.run_mutation::<uninstalled>((installation,)).await?;
        }
        _ => return Ok(Delivery::Ignored),
    }
    Ok(Delivery::Handled)
}

/// A PR opened, changed or closed: link it to the tasks it names in each connected space, unlink the ones it
/// no longer names, and move tasks on state changes.
#[internal_mutation]
pub async fn pull_request(ctx: &MutationCtx, installation: i64, pr: PrInfo) -> Result<()> {
    for install in installs_of(&ctx.db, installation).await? {
        let space = install.space;
        let prefix = tasks::prefix(&ctx.db, space).await?;
        let numbers = task_numbers(&prefix, &[&pr.head, &pr.title, &pr.body]);
        let mut wanted: Vec<Doc<Task>> = Vec::new();
        for n in numbers {
            if let Some(t) = tasks::by_number(&ctx.db, space, n).await? {
                wanted.push(t);
            }
        }
        let existing: Vec<Doc<TaskPr>> = ctx
            .db
            .query::<TaskPr>()
            .with_index(TaskPr::by_pr, |q| {
                q.eq(TaskPr::repo, pr.repo.clone())
                    .eq(TaskPr::number, pr.number)
            })
            .take(MAX_KEYS * 4)
            .await?
            .into_iter()
            .filter(|r| r.space == space)
            .collect();
        let order = env_order(&ctx.db, space).await?;
        // Unlinked: the PR stopped naming the task.
        for r in existing
            .iter()
            .filter(|r| !wanted.iter().any(|t| t.id == r.task))
        {
            ctx.db.delete(r.id).await?;
            refresh_task(ctx, r.task, &order).await?;
        }
        for t in &wanted {
            let old = existing.iter().find(|r| r.task == t.id);
            let fields = json!({
                "title": pr.title, "url": pr.url, "state": pr.state, "merged": pr.state == PrState::Merged,
                "head": pr.head, "base": pr.base, "mergeSha": pr.merge_sha, "author": pr.author,
            });
            let was = old.map(|o| o.state);
            match old {
                Some(o) => {
                    let same = o.title == pr.title
                        && o.url == pr.url
                        && o.state == pr.state
                        && o.head == pr.head
                        && o.base == pr.base
                        && o.merge_sha == pr.merge_sha
                        && o.author == pr.author;
                    if !same {
                        ctx.db.patch(o.id, fields).await?;
                    }
                }
                None => {
                    ctx.db
                        .insert(TaskPr {
                            task: t.id,
                            space,
                            installation,
                            repo: pr.repo.clone(),
                            number: pr.number,
                            title: pr.title.clone(),
                            url: pr.url.clone(),
                            state: pr.state,
                            merged: pr.state == PrState::Merged,
                            head: pr.head.clone(),
                            base: pr.base.clone(),
                            merge_sha: pr.merge_sha.clone(),
                            author: pr.author.clone(),
                            envs: Vec::new(),
                        })
                        .await?;
                    tasks::log_as(ctx, t.id, None, "pr", format!("{}#{}", pr.repo, pr.number))
                        .await?;
                }
            }
            if was != Some(pr.state) && pr.state == PrState::Merged {
                tasks::log_as(
                    ctx,
                    t.id,
                    None,
                    "prMerged",
                    format!("{}#{}", pr.repo, pr.number),
                )
                .await?;
            }
            refresh_task(ctx, t.id, &order).await?;
            // Only on a change of state, so edits to a merged PR don't undo someone's manual move.
            if was != Some(pr.state) && !pr.fork {
                automate(ctx, t.id).await?;
            }
        }
        // A merge: check it against what each environment runs now (read when the check runs, not now).
        if pr.state == PrState::Merged && !wanted.is_empty() {
            let heads = ctx
                .db
                .query::<GithubHead>()
                .with_index(GithubHead::by_space_repo_env, |q| {
                    q.eq(GithubHead::space, space)
                        .eq(GithubHead::repo, pr.repo.clone())
                })
                .take(MAX_ENVS * 2)
                .await?;
            for h in heads {
                ctx.scheduler
                    .run_after::<track>(
                        Duration::ZERO,
                        (
                            space,
                            installation,
                            pr.repo.clone(),
                            h.env.clone(),
                            None::<String>,
                            0.0,
                        ),
                    )
                    .await?;
            }
        }
    }
    Ok(())
}

/// Rewrites the card summary from the task's PR rows; skips the write when nothing changed.
async fn refresh_task(ctx: &MutationCtx, task: Id<Task>, order: &[EnvRule]) -> Result<()> {
    let Some(t) = ctx.db.get(task).await? else {
        return Ok(());
    };
    let docs = rows_of_task(&ctx.db, task).await?;
    let rows: Vec<&TaskPr> = docs.iter().map(|d| &**d).collect();
    let next = summary(order, &rows);
    if t.github != next {
        ctx.db.patch(task, json!({ "github": next })).await?;
    }
    Ok(())
}

/// Moves the task forward when its PRs say so: an open PR to the review column, everything merged (or closed,
/// with at least one merged) to Done. Never backwards, never out of a closed column, never an archived task.
async fn automate(ctx: &MutationCtx, task: Id<Task>) -> Result<()> {
    let Some(t) = ctx.db.get(task).await? else {
        return Ok(());
    };
    if t.archived {
        return Ok(());
    }
    let (auto, review, done) = board_config(&ctx.db, t.board).await?;
    if !auto {
        return Ok(());
    }
    let rows = rows_of_task(&ctx.db, task).await?;
    let open = rows.iter().any(|r| r.state == PrState::Open);
    let pending = rows
        .iter()
        .any(|r| matches!(r.state, PrState::Open | PrState::Draft));
    let any_merged = rows.iter().any(|r| r.state == PrState::Merged);
    let target = if !pending && any_merged {
        done
    } else if open {
        review
    } else {
        None
    };
    let Some(target) = target else {
        return Ok(());
    };
    let cols = boards::columns(&ctx.db, t.board).await?;
    let (Some(at), Some(to)) = (
        cols.iter().position(|c| c.id == t.status),
        cols.iter().position(|c| c.id == target),
    ) else {
        return Ok(());
    };
    if cols[at].category.closed() || to <= at {
        return Ok(());
    }
    tasks::move_as_integration(ctx, &t, &cols[to]).await
}

/// A branch moved or a deployment succeeded: check containment for each connected space that names it. Only
/// environments in the space's list count, so preview deployments (one per PR) cost nothing.
#[internal_mutation]
pub async fn moved(
    ctx: &MutationCtx,
    installation: i64,
    repo: String,
    branch: Option<String>,
    env: Option<String>,
    sha: String,
) -> Result<()> {
    for install in installs_of(&ctx.db, installation).await? {
        let envs: Vec<String> = env_order(&ctx.db, install.space)
            .await?
            .into_iter()
            .filter(|e| match (&branch, &env) {
                (Some(b), _) => e.branch.as_deref() == Some(b.as_str()),
                // A branch-mapped environment follows its branch only: a late deployment of an older sha
                // would move it back.
                (None, Some(name)) => e.branch.is_none() && e.name.eq_ignore_ascii_case(name),
                _ => false,
            })
            .map(|e| e.name)
            .collect();
        for env in envs {
            // Receipt time orders deliveries: an older one finishing late can't move the head back.
            ctx.scheduler
                .run_after::<track>(
                    Duration::ZERO,
                    (
                        install.space,
                        installation,
                        repo.clone(),
                        env,
                        Some(sha.clone()),
                        ctx.now(),
                    ),
                )
                .await?;
        }
    }
    Ok(())
}

#[internal_mutation]
pub async fn uninstalled(ctx: &MutationCtx, installation: i64) -> Result<()> {
    for i in installs_of(&ctx.db, installation).await? {
        ctx.db.delete(i.id).await?;
        ctx.scheduler
            .run_after::<purge>(Duration::ZERO, (i.space, installation))
            .await?;
    }
    Ok(())
}

const PURGE_BATCH: usize = 100;

/// Drops the PR links an installation made in a space, a batch at a time, and clears the cards' badges.
#[internal_mutation]
pub async fn purge(ctx: &MutationCtx, space: Id<Space>, installation: i64) -> Result<()> {
    // Reconnected meanwhile: its links are live again.
    if installs(&ctx.db, space)
        .await?
        .iter()
        .any(|i| i.installation == installation)
    {
        return Ok(());
    }
    let rows = ctx
        .db
        .query::<TaskPr>()
        .with_index(TaskPr::by_space_installation, |q| {
            q.eq(TaskPr::space, space)
                .eq(TaskPr::installation, installation)
        })
        .take(PURGE_BATCH)
        .await?;
    let order = env_order(&ctx.db, space).await?;
    let mut touched: HashSet<Id<Task>> = HashSet::new();
    for r in &rows {
        ctx.db.delete(r.id).await?;
        touched.insert(r.task);
    }
    for t in touched {
        refresh_task(ctx, t, &order).await?;
    }
    if rows.len() == PURGE_BATCH {
        ctx.scheduler
            .run_after::<purge>(Duration::ZERO, (space, installation))
            .await?;
    }
    Ok(())
}

// ── Environment tracking ───────────────────────────────────────────────────────────────────────────────────

#[object]
#[derive(Clone, Debug)]
pub struct Candidate {
    pub sha: String,
    pub in_env: bool,
}

#[object]
#[derive(Clone, Debug)]
pub struct TrackState {
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub head: Option<String>,
    pub candidates: Vec<Candidate>,
}

async fn merged_rows(
    db: &QueryDb,
    space: Id<Space>,
    repo: &str,
    n: usize,
) -> Result<Vec<Doc<TaskPr>>> {
    db.query::<TaskPr>()
        .with_index(TaskPr::by_space_repo_merged, |q| {
            q.eq(TaskPr::space, space)
                .eq(TaskPr::repo, repo.to_string())
                .eq(TaskPr::merged, true)
        })
        .order(Order::Desc)
        .take(n)
        .await
}

async fn head_of(
    db: &QueryDb,
    space: Id<Space>,
    repo: &str,
    env: &str,
) -> Result<Option<Doc<GithubHead>>> {
    db.query::<GithubHead>()
        .with_index(GithubHead::by_space_repo_env, |q| {
            q.eq(GithubHead::space, space)
                .eq(GithubHead::repo, repo.to_string())
                .eq(GithubHead::env, env.to_string())
        })
        .first()
        .await
}

/// The newest merged PRs of the repo in the space, deduplicated by merge commit, and the env's last head.
#[internal_query]
pub async fn track_state(
    ctx: &QueryCtx,
    space: Id<Space>,
    repo: String,
    env: String,
) -> Result<TrackState> {
    let mut candidates: Vec<Candidate> = Vec::new();
    for r in merged_rows(&ctx.db, space, &repo, MAX_CANDIDATES * 3).await? {
        let Some(sha) = r.merge_sha.clone() else {
            continue;
        };
        if candidates.iter().any(|c| c.sha == sha) {
            continue;
        }
        candidates.push(Candidate {
            sha,
            in_env: r.envs.contains(&env),
        });
        if candidates.len() >= MAX_CANDIDATES {
            break;
        }
    }
    let head = head_of(&ctx.db, space, &repo, &env)
        .await?
        .map(|h| h.sha.clone());
    Ok(TrackState { head, candidates })
}

/// Which merged PRs an environment contains.
///
/// - `sha: Some`: the environment moved there (a push or a deployment). From the last head, one comparison
///   covers every new commit when it moved forward; otherwise (first time, a rollback, a force push, a big
///   jump) each candidate is checked on its own, and PRs can leave the environment.
/// - `sha: None`: a PR merged; check newcomers against the head the environment has now. Only adds, and
///   leaves the head alone, so it can't undo a newer push.
#[internal_action]
pub async fn track(
    ctx: &ActionCtx,
    space: Id<Space>,
    installation: i64,
    repo: String,
    env: String,
    sha: Option<String>,
    at: f64,
) -> Result<()> {
    let Some(cfg) = config(&ctx.env).await? else {
        return Ok(());
    };
    let state = ctx
        .run_query::<track_state>((space, repo.clone(), env.clone()))
        .await?;
    let recheck = sha.is_none();
    let Some(target) = sha.or_else(|| state.head.clone()) else {
        return Ok(());
    };
    let todo: Vec<&Candidate> = state
        .candidates
        .iter()
        .filter(|c| !(recheck && c.in_env))
        .collect();
    let mut add: Vec<String> = Vec::new();
    let mut remove: Vec<String> = Vec::new();
    if !todo.is_empty() {
        let api = match Api::new(&cfg, installation).await {
            Ok(api) => api,
            Err(e) => {
                tracing::warn!(error = %e, "github: no installation token");
                return Ok(());
            }
        };
        let result = async {
            let forward = match &state.head {
                Some(prev) if !recheck && prev != &target => {
                    let c = api.compare(&repo, prev, &target).await?;
                    (c.status == "ahead" && c.complete).then_some(c.shas)
                }
                _ => None,
            };
            if let Some(shas) = forward {
                // Forward from the last head: what was in stays in; new merge commits came in.
                add = todo
                    .iter()
                    .filter(|c| !c.in_env && shas.contains(&c.sha))
                    .map(|c| c.sha.clone())
                    .collect();
                return Ok(());
            }
            let same_head = state.head.as_deref() == Some(target.as_str());
            for c in &todo {
                // At the same head, what's in is still in; only newcomers need a look.
                if same_head && c.in_env {
                    continue;
                }
                let contained = c.sha == target || {
                    let cmp = api.compare(&repo, &c.sha, &target).await?;
                    matches!(cmp.status.as_str(), "ahead" | "identical")
                };
                if contained && !c.in_env {
                    add.push(c.sha.clone());
                } else if !contained && c.in_env {
                    remove.push(c.sha.clone());
                }
            }
            Ok::<(), ApiError>(())
        }
        .await;
        if let Err(e) = result {
            tracing::warn!(error = %e, repo, env, "github: couldn't compare commits");
            return Ok(());
        }
    }
    ctx.run_mutation::<reached>((
        space,
        installation,
        repo,
        env,
        target,
        add,
        remove,
        if recheck { None } else { Some(at) },
    ))
    .await?;
    Ok(())
}

/// Records what an environment now contains and, for a move (`at: Some`), its head; updates the cards.
#[internal_mutation]
#[allow(clippy::too_many_arguments)]
pub async fn reached(
    ctx: &MutationCtx,
    space: Id<Space>,
    installation: i64,
    repo: String,
    env: String,
    sha: String,
    add: Vec<String>,
    remove: Vec<String>,
    at: Option<f64>,
) -> Result<()> {
    let head = head_of(&ctx.db, space, &repo, &env).await?;
    match (at, &head) {
        // A recheck against a head that has moved since: check again against the new one.
        (None, Some(h)) if h.sha != sha => {
            ctx.scheduler
                .run_after::<track>(
                    Duration::ZERO,
                    (space, installation, repo, env, None::<String>, 0.0),
                )
                .await?;
            return Ok(());
        }
        (None, None) => return Ok(()),
        // A newer move already landed.
        (Some(at), Some(h)) if h.at > at => return Ok(()),
        _ => {}
    }
    let order = env_order(&ctx.db, space).await?;
    let mut touched: HashSet<Id<Task>> = HashSet::new();
    if !add.is_empty() || !remove.is_empty() {
        for r in merged_rows(&ctx.db, space, &repo, MAX_CANDIDATES * 6).await? {
            let Some(m) = r.merge_sha.as_ref() else {
                continue;
            };
            let has = r.envs.contains(&env);
            if add.contains(m) && !has {
                let mut envs = r.envs.clone();
                envs.push(env.clone());
                ctx.db.patch(r.id, json!({ "envs": envs })).await?;
                tasks::log_as(ctx, r.task, None, "env", env.clone()).await?;
                touched.insert(r.task);
            } else if remove.contains(m) && has {
                let envs: Vec<String> = r.envs.iter().filter(|e| **e != env).cloned().collect();
                ctx.db.patch(r.id, json!({ "envs": envs })).await?;
                tasks::log_as(ctx, r.task, None, "envGone", env.clone()).await?;
                touched.insert(r.task);
            }
        }
    }
    for t in touched {
        refresh_task(ctx, t, &order).await?;
    }
    let Some(at) = at else {
        return Ok(());
    };
    match head {
        Some(h) if h.sha == sha && h.at == at => {}
        Some(h) => ctx.db.patch(h.id, json!({ "sha": sha, "at": at })).await?,
        None => {
            ctx.db
                .insert(GithubHead {
                    space,
                    repo,
                    env,
                    sha,
                    at,
                })
                .await?;
        }
    }
    Ok(())
}

// ── Connecting: back from GitHub ───────────────────────────────────────────────────────────────────────────

#[object]
#[derive(Clone, Debug)]
pub struct PendingRef {
    pub space: Id<Space>,
    pub user: Id<User>,
}

#[internal_query]
pub async fn pending_ref(ctx: &QueryCtx, id: String) -> Result<Option<PendingRef>> {
    let Ok(id) = id.parse::<Id<GithubPending>>() else {
        return Ok(None);
    };
    Ok(ctx
        .db
        .get(id)
        .await?
        .filter(|p| p.expires > ctx.now())
        .map(|p| PendingRef {
            space: p.space,
            user: p.user,
        }))
}

#[internal_mutation]
pub async fn offer(ctx: &MutationCtx, id: String, choices: Vec<InstallChoice>) -> Result<()> {
    let id = id
        .parse::<Id<GithubPending>>()
        .map_err(|_| user_error("expired", "Connect GitHub again"))?;
    if ctx.db.get(id).await?.is_some() {
        ctx.db
            .patch(
                id,
                json!({ "choices": choices, "expires": ctx.now() + PENDING_MS }),
            )
            .await?;
    }
    Ok(())
}

/// Finishes "Connect GitHub" in the app, as the person who started it: GitHub's redirect only proves a browser
/// came back with a `state`, so the web app hands `code` and `state` over with its session. Trades the code for
/// a GitHub user token, lists the installations that account can reach and offers them in the space's settings.
/// Returns the space.
#[action]
pub async fn connect(ctx: &ActionCtx, code: String, state: String) -> Result<Id<Space>> {
    let user = ctx.auth.require_user()?;
    let cfg = config(&ctx.env)
        .await?
        .ok_or_else(|| user_error("not_configured", "The server's GitHub App isn't set up"))?;
    let id = verify_state(&cfg.client_secret, &state)
        .ok_or_else(|| user_error("forbidden", "That GitHub sign-in didn't start here"))?;
    let pending = ctx
        .run_query::<pending_ref>((id.clone(),))
        .await?
        .ok_or_else(|| user_error("expired", "Connect GitHub again; that took too long"))?;
    if pending.user != user {
        return Err(user_error(
            "forbidden",
            "Someone else started that GitHub sign-in",
        ));
    }
    let choices = user_installations(&cfg, &code)
        .await
        .map_err(|e| user_error("github", format!("GitHub said no: {e}")))?;
    ctx.run_mutation::<offer>((id, choices)).await?;
    Ok(pending.space)
}

// ── The GitHub API ─────────────────────────────────────────────────────────────────────────────────────────

#[derive(Debug)]
pub struct ApiError(String);
impl std::fmt::Display for ApiError {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}
impl From<reqwest::Error> for ApiError {
    fn from(e: reqwest::Error) -> Self {
        ApiError(e.to_string())
    }
}

fn client() -> reqwest::Client {
    reqwest::Client::builder()
        .user_agent("pingo")
        .timeout(Duration::from_secs(15))
        .build()
        .expect("a default client")
}

fn now_secs() -> u64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map_or(0, |d| d.as_secs())
}

/// The app's JWT (RS256, `iss` = client ID), valid for nine minutes from a minute ago, as GitHub advises.
pub fn app_jwt(client_id: &str, pem: &str, now: u64) -> std::result::Result<String, ApiError> {
    use aws_lc_rs::rand::SystemRandom;
    use aws_lc_rs::signature::{RSA_PKCS1_SHA256, RsaKeyPair};
    let (label, der) = pem_der(pem).ok_or_else(|| ApiError("the private key isn't PEM".into()))?;
    let key = if label == "RSA PRIVATE KEY" {
        RsaKeyPair::from_der(&der)
    } else {
        RsaKeyPair::from_pkcs8(&der)
    }
    .map_err(|e| ApiError(format!("the private key doesn't load: {e}")))?;
    let header = URL_SAFE_NO_PAD.encode(br#"{"alg":"RS256","typ":"JWT"}"#);
    let claims = URL_SAFE_NO_PAD.encode(
        json!({ "iat": now.saturating_sub(60), "exp": now + 540, "iss": client_id }).to_string(),
    );
    let message = format!("{header}.{claims}");
    let mut sig = vec![0; key.public_modulus_len()];
    key.sign(
        &RSA_PKCS1_SHA256,
        &SystemRandom::new(),
        message.as_bytes(),
        &mut sig,
    )
    .map_err(|_| ApiError("couldn't sign the app token".into()))?;
    Ok(format!("{message}.{}", URL_SAFE_NO_PAD.encode(sig)))
}

fn pem_der(pem: &str) -> Option<(String, Vec<u8>)> {
    let start = pem.find("-----BEGIN ")?;
    let rest = &pem[start + 11..];
    let label_end = rest.find("-----")?;
    let label = rest[..label_end].to_string();
    let body_start = label_end + 5;
    let end = rest.find("-----END ")?;
    let b64: String = rest[body_start..end]
        .chars()
        .filter(|c| !c.is_whitespace())
        .collect();
    Some((label, STANDARD.decode(b64).ok()?))
}

struct Compared {
    status: String,
    /// The response listed every commit (at most 250 come without paging).
    complete: bool,
    shas: HashSet<String>,
}

/// Calls made as one installation.
struct Api {
    http: reqwest::Client,
    base: String,
    token: String,
}

impl Api {
    async fn new(cfg: &Config, installation: i64) -> std::result::Result<Api, ApiError> {
        let http = client();
        let jwt = app_jwt(&cfg.client_id, &cfg.private_key, now_secs())?;
        let res = http
            .post(format!(
                "{}/app/installations/{installation}/access_tokens",
                cfg.api
            ))
            .header("Accept", "application/vnd.github+json")
            .header("X-GitHub-Api-Version", API_VERSION)
            .bearer_auth(jwt)
            .send()
            .await?;
        let status = res.status();
        let body: Value = res.json().await.unwrap_or(Value::Null);
        let token = body
            .get("token")
            .and_then(Value::as_str)
            .ok_or_else(|| ApiError(format!("installation token: HTTP {status}")))?;
        Ok(Api {
            http,
            base: cfg.api.clone(),
            token: token.into(),
        })
    }

    async fn compare(
        &self,
        repo: &str,
        base: &str,
        head: &str,
    ) -> std::result::Result<Compared, ApiError> {
        let res = self
            .http
            .get(format!(
                "{}/repos/{repo}/compare/{base}...{head}",
                self.base
            ))
            .header("Accept", "application/vnd.github+json")
            .header("X-GitHub-Api-Version", API_VERSION)
            .bearer_auth(&self.token)
            .send()
            .await?;
        let status = res.status();
        if status == reqwest::StatusCode::NOT_FOUND {
            // An unknown commit (force-pushed away): not contained.
            return Ok(Compared {
                status: "diverged".into(),
                complete: false,
                shas: HashSet::new(),
            });
        }
        if !status.is_success() {
            return Err(ApiError(format!("compare: HTTP {status}")));
        }
        let body: Value = res.json().await?;
        let shas: HashSet<String> = body
            .get("commits")
            .and_then(Value::as_array)
            .map(|cs| {
                cs.iter()
                    .filter_map(|c| c.get("sha").and_then(Value::as_str).map(String::from))
                    .collect()
            })
            .unwrap_or_default();
        let total = body
            .get("total_commits")
            .and_then(Value::as_u64)
            .unwrap_or(u64::MAX);
        Ok(Compared {
            status: body
                .get("status")
                .and_then(Value::as_str)
                .unwrap_or("")
                .into(),
            complete: shas.len() as u64 >= total,
            shas,
        })
    }
}

const API_VERSION: &str = "2022-11-28";

/// The installations of this app the signed-in GitHub account can reach.
async fn user_installations(
    cfg: &Config,
    code: &str,
) -> std::result::Result<Vec<InstallChoice>, ApiError> {
    let http = client();
    let res = http
        .post(format!("{}/login/oauth/access_token", cfg.web))
        .header("Accept", "application/json")
        .form(&[
            ("client_id", cfg.client_id.as_str()),
            ("client_secret", cfg.client_secret.as_str()),
            ("code", code),
        ])
        .send()
        .await?;
    let body: Value = res.json().await?;
    let token = body
        .get("access_token")
        .and_then(Value::as_str)
        .ok_or_else(|| {
            ApiError(
                body.get("error_description")
                    .or(body.get("error"))
                    .and_then(Value::as_str)
                    .unwrap_or("no access token")
                    .into(),
            )
        })?;
    let res = http
        .get(format!("{}/user/installations?per_page=100", cfg.api))
        .header("Accept", "application/vnd.github+json")
        .header("X-GitHub-Api-Version", API_VERSION)
        .bearer_auth(token)
        .send()
        .await?;
    let status = res.status();
    let body: Value = res.json().await?;
    let list = body
        .get("installations")
        .and_then(Value::as_array)
        .ok_or_else(|| ApiError(format!("installations: HTTP {status}")))?;
    Ok(list
        .iter()
        .filter_map(|i| {
            let account = i.get("account")?;
            Some(InstallChoice {
                installation: i.get("id")?.as_i64()?,
                account: account
                    .get("login")
                    .or(account.get("slug"))
                    .and_then(Value::as_str)
                    .unwrap_or("?")
                    .into(),
            })
        })
        .collect())
}

// ── Routes ─────────────────────────────────────────────────────────────────────────────────────────────────

pub fn router() -> Router<App> {
    Router::new()
        .route(
            WEBHOOK_PATH,
            // GitHub caps payloads at 25 MB; a PR's is far smaller, and nothing else is handled.
            post(webhook_route).layer(DefaultBodyLimit::max(8 << 20)),
        )
        .route(CALLBACK_PATH, get(callback_route))
}

async fn webhook_route(
    State(app): State<App>,
    headers: HeaderMap,
    body: axum::body::Bytes,
) -> StatusCode {
    let header = |name: &str| {
        headers
            .get(name)
            .and_then(|v| v.to_str().ok())
            .unwrap_or("")
            .to_string()
    };
    let event = header("x-github-event");
    let signature = header("x-hub-signature-256");
    match app
        .action::<webhook>((event, signature, Bytes::from(body.to_vec())))
        .await
    {
        Ok(Delivery::Handled | Delivery::Ignored) => StatusCode::OK,
        Ok(Delivery::Unauthorized) => StatusCode::UNAUTHORIZED,
        Ok(Delivery::Unconfigured) => StatusCode::SERVICE_UNAVAILABLE,
        Ok(Delivery::Invalid) => StatusCode::BAD_REQUEST,
        Err(e) => {
            tracing::warn!(error = %e, "github: webhook failed");
            StatusCode::INTERNAL_SERVER_ERROR
        }
    }
}

/// Where the web app lives, for sending people back after GitHub.
fn app_url() -> String {
    ["PINGO_APP_URL", "RXFERRIX_PUBLIC_URL"]
        .into_iter()
        .find_map(|name| std::env::var(name).ok().filter(|v| !v.is_empty()))
        .map(|u| u.trim_end_matches('/').to_string())
        .unwrap_or_default()
}

/// GitHub's redirect after "Connect GitHub". The app finishes it with its session (`github.connect`); the code
/// travels in the fragment, which browsers don't send to servers.
async fn callback_route(Query(q): Query<HashMap<String, String>>) -> Response {
    let base = app_url();
    let (Some(code), Some(state)) = (q.get("code"), q.get("state")) else {
        return Redirect::to(&format!("{base}/#github=cancelled")).into_response();
    };
    let enc = |v: &str| url::form_urlencoded::byte_serialize(v.as_bytes()).collect::<String>();
    Redirect::to(&format!(
        "{base}/#githubCode={}&githubState={}",
        enc(code),
        enc(state)
    ))
    .into_response()
}
