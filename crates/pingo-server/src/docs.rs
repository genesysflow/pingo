//! Page content: Yjs documents co-edited over `/live` (`crates/pingo-live`) and stored here.
//!
//! The hub keeps open documents in memory and calls `persist` at most once per document per flush interval,
//! so typing never turns into a write per keystroke. Updates pile up as rows and get folded into a snapshot
//! (inline while small, file storage beyond) by `compact`, an action, because only actions touch file storage.
//! Nothing here is read by a subscription except `page_text` (search) and `refs` (backlinks), and those are
//! written only when they change.
use crate::model::*;
use crate::pages::{self, Page, PageSummary};
use crate::refs::{self, Ref};
use crate::tasks::Task;
use pingo_live::token::{LiveClaims, sign};
use pingo_live::{Access, Flush, Hub, HubConfig, Store, StoreError};
use rxferrix::App;
use rxferrix::RxFerrix;
use rxferrix::auth::User;
use rxferrix::prelude::*;
use rxferrix::storage::StoredFile;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

/// Inline bytes stay under RxFerrix's 64 KiB document warning once base64-encoded.
pub const INLINE_MAX: usize = 46 * 1024;
/// Compact after this many appended flushes (about 100 s of continuous editing at the 10 s flush interval).
pub const COMPACT_EVERY: u32 = 10;
/// Search keeps this much of a page's text.
pub const MAX_TEXT: usize = 32 * 1024;
/// Live tokens only open a socket, so they can be short: reconnects ask for a new one.
const TOKEN_MS: f64 = 60_000.0;
/// One flush lists every ref of the document; more than this are ignored.
const MAX_REFS: usize = 200;
/// Compaction and loading read at most this many update rows; compaction keeps that far from reachable.
const MAX_UPDATES: usize = 10_000;

/// The state folded so far. Updates with `seq <= through` are in it.
#[table(name = "page_snapshots")]
#[index(by_page = [page])]
pub struct PageSnapshot {
    pub page: Id<Page>,
    pub through: u32,
    pub inline: Option<Bytes>,
    pub file: Option<Id<StoredFile>>,
}

/// One flush: a Yjs update, inline when small and in file storage when not.
#[table(name = "page_updates")]
#[index(by_page_seq = [page, seq])]
pub struct PageUpdate {
    pub page: Id<Page>,
    pub seq: u32,
    pub update: Option<Bytes>,
    pub file: Option<Id<StoredFile>>,
    pub authors: Vec<Id<User>>,
}

/// Plain text for search: the title on the first line, then the body.
#[table(name = "page_text")]
#[index(by_page = [page])]
#[search_index(search_text, search = text, filter = [space])]
pub struct PageText {
    pub page: Id<Page>,
    pub space: Id<Space>,
    pub text: String,
}

#[object]
#[derive(Clone, Debug)]
pub struct LiveTicket {
    /// For `/live/<page>?token=…`; valid for a minute, so ask again before each reconnect.
    pub token: String,
    /// Read-only sockets still see others' edits; the server drops their own.
    pub can_write: bool,
}

/// Checks access and mints a short live token, like `voice.join` does for media.
#[mutation]
pub async fn connect(ctx: &MutationCtx, page: Id<Page>) -> Result<LiveTicket> {
    let user = ctx.auth.require_user()?;
    let (_, perms) = pages::require_page(&ctx.db, page, user, Perm::VIEW).await?;
    let secret = crate::voice::media_secret(&ctx.env, ctx.is_dev()).await?;
    let (name, color, _) = crate::profiles::identity(&ctx.db, user).await?;
    let can_write = perms.contains(Perm::EDIT_WORK);
    Ok(LiveTicket {
        token: sign(
            &LiveClaims {
                doc: page.to_string(),
                user: user.to_string(),
                name,
                color,
                can_write,
                exp: ctx.now() + TOKEN_MS,
            },
            secret.as_bytes(),
        ),
        can_write,
    })
}

fn parse_page(page: &str) -> Result<Id<Page>> {
    page.parse().map_err(|_| gone())
}
fn gone() -> Error {
    user_error("not_found", "Page no longer exists")
}
pub(crate) async fn live_page(db: &rxferrix::QueryDb, page: Id<Page>) -> Result<Doc<Page>> {
    db.get(page).await?.filter(|p| !p.archived).ok_or_else(gone)
}

/// What `user` may do with the page now: `gone`, `none`, `read` or `write`. The hub asks on every flush.
#[internal_query]
pub async fn access(ctx: &QueryCtx, page: String, user: String) -> Result<String> {
    let (Ok(page), Ok(user)) = (page.parse::<Id<Page>>(), user.parse::<Id<User>>()) else {
        return Ok("gone".into());
    };
    if live_page(&ctx.db, page).await.is_err() {
        return Ok("gone".into());
    }
    Ok(
        match pages::require_page(&ctx.db, page, user, Perm::VIEW).await {
            Ok((_, perms)) if perms.contains(Perm::EDIT_WORK) => "write",
            Ok(_) => "read",
            Err(_) => "none",
        }
        .into(),
    )
}

#[object]
#[derive(Clone, Debug)]
pub struct StoredPart {
    pub inline: Option<Bytes>,
    pub file: Option<Id<StoredFile>>,
}

#[object]
#[derive(Clone, Debug)]
pub struct Stored {
    pub through: u32,
    /// The snapshot first (if any), then each update after it, oldest first.
    pub parts: Vec<StoredPart>,
    pub last_seq: u32,
}

#[internal_query]
pub async fn stored(ctx: &QueryCtx, page: Id<Page>) -> Result<Stored> {
    let snap = snapshot(&ctx.db, page).await?;
    let through = snap.as_ref().map_or(0, |s| s.through);
    let rows = ctx
        .db
        .query::<PageUpdate>()
        .with_index(PageUpdate::by_page_seq, |q| {
            q.eq(PageUpdate::page, page).gt(PageUpdate::seq, through)
        })
        .take(MAX_UPDATES)
        .await?;
    let mut parts = Vec::with_capacity(rows.len() + 1);
    if let Some(s) = &snap {
        parts.push(StoredPart {
            inline: s.inline.clone(),
            file: s.file,
        });
    }
    let last_seq = rows.last().map_or(through, |r| r.seq);
    parts.extend(rows.into_iter().map(|r| StoredPart {
        inline: r.update.clone(),
        file: r.file,
    }));
    Ok(Stored {
        through,
        parts,
        last_seq,
    })
}

pub(crate) async fn snapshot(
    db: &rxferrix::QueryDb,
    page: Id<Page>,
) -> Result<Option<Doc<PageSnapshot>>> {
    db.query::<PageSnapshot>()
        .with_index(PageSnapshot::by_page, |q| q.eq(PageSnapshot::page, page))
        .first()
        .await
}

/// The bytes of every part, reading files from storage.
async fn assemble(ctx: &ActionCtx, parts: Vec<StoredPart>) -> Result<Vec<Vec<u8>>> {
    let mut out = Vec::with_capacity(parts.len());
    for p in parts {
        if let Some(inline) = p.inline {
            out.push(inline.to_vec());
        }
        if let Some(file) = p.file {
            let bytes = ctx
                .storage
                .get(file)
                .await?
                .ok_or_else(|| Error::msg("a stored page update is missing its file"))?;
            out.push(bytes.to_vec());
        }
    }
    Ok(out)
}

/// File contents are only readable from actions, so loading is one.
#[internal_action]
pub async fn load(ctx: &ActionCtx, page: String) -> Result<Vec<Bytes>> {
    let page = parse_page(&page)?;
    if ctx.run_query::<exists>((page,)).await?.is_none() {
        return Err(gone());
    }
    let s = ctx.run_query::<stored>((page,)).await?;
    Ok(assemble(ctx, s.parts)
        .await?
        .into_iter()
        .map(Bytes::from)
        .collect())
}

#[internal_query]
pub async fn exists(ctx: &QueryCtx, page: Id<Page>) -> Result<Option<Id<Space>>> {
    Ok(live_page(&ctx.db, page).await.ok().map(|p| p.space))
}

/// A flush too big to store inline: the bytes go to file storage first, then the row points at them.
#[internal_action]
pub async fn persist_large(
    ctx: &ActionCtx,
    page: String,
    update: Bytes,
    text: String,
    refs: Vec<String>,
    authors: Vec<String>,
) -> Result<()> {
    let file = ctx
        .storage
        .store(update.to_vec(), Some("application/x-yjs-update"))
        .await?;
    let res = ctx
        .run_mutation::<append>((page, None, Some(file), text, refs, authors))
        .await;
    if res.is_err() {
        // Nothing points at it; don't leave it behind.
        let _ = ctx.run_mutation::<drop_file>((file,)).await;
    }
    res
}

#[internal_mutation]
pub async fn drop_file(ctx: &MutationCtx, file: Id<StoredFile>) -> Result<()> {
    ctx.storage.delete(file).await?;
    Ok(())
}

/// One flush: append the update, then bring search text and refs in line with the document.
#[internal_mutation]
pub async fn append(
    ctx: &MutationCtx,
    page: String,
    update: Option<Bytes>,
    file: Option<Id<StoredFile>>,
    text: String,
    refs: Vec<String>,
    authors: Vec<String>,
) -> Result<()> {
    let page = parse_page(&page)?;
    let p = live_page(&ctx.db, page).await?;
    let last = ctx
        .db
        .query::<PageUpdate>()
        .with_index(PageUpdate::by_page_seq, |q| q.eq(PageUpdate::page, page))
        .order(Order::Desc)
        .first()
        .await?;
    let through = snapshot(&ctx.db, page).await?.map_or(0, |s| s.through);
    let seq = last.map_or(through, |r| r.seq.max(through)) + 1;
    ctx.db
        .insert(PageUpdate {
            page,
            seq,
            update,
            file,
            authors: authors.iter().filter_map(|a| a.parse().ok()).collect(),
        })
        .await?;
    write_text(ctx, page, p.space, &p.title, &text).await?;
    // Whoever wrote this flush mentioned anyone new in it; with several authors, the first is named.
    let actor = authors.iter().find_map(|a| a.parse::<Id<User>>().ok());
    index_refs(ctx, &p, &refs, actor).await?;
    if seq - through >= COMPACT_EVERY {
        ctx.scheduler
            .run_after::<compact>(Duration::ZERO, (page,))
            .await?;
    }
    Ok(())
}

fn search_text(title: &str, body: &str) -> String {
    let mut text = format!("{title}\n{body}");
    if text.len() > MAX_TEXT {
        let mut end = MAX_TEXT;
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        text.truncate(end);
    }
    text
}

pub(crate) async fn write_text(
    ctx: &MutationCtx,
    page: Id<Page>,
    space: Id<Space>,
    title: &str,
    body: &str,
) -> Result<()> {
    let text = search_text(title, body);
    let row = ctx
        .db
        .query::<PageText>()
        .with_index(PageText::by_page, |q| q.eq(PageText::page, page))
        .first()
        .await?;
    match row {
        Some(r) if r.text == text => {}
        Some(r) => ctx.db.patch(r.id, json!({ "text": text })).await?,
        None => {
            ctx.db.insert(PageText { page, space, text }).await?;
        }
    }
    Ok(())
}

/// Keeps search in step with a renamed page: only the first line changes.
pub async fn retitle(
    ctx: &MutationCtx,
    page: Id<Page>,
    space: Id<Space>,
    title: &str,
) -> Result<()> {
    let row = ctx
        .db
        .query::<PageText>()
        .with_index(PageText::by_page, |q| q.eq(PageText::page, page))
        .first()
        .await?;
    let body = row
        .as_ref()
        .and_then(|r| r.text.split_once('\n').map(|(_, b)| b.to_owned()))
        .unwrap_or_default();
    write_text(ctx, page, space, title, &body).await
}

/// Replaces the page's `link` refs with what the document points at now: tasks, pages and boards of the
/// same space that exist. Skips no-op writes.
pub(crate) async fn index_refs(
    ctx: &MutationCtx,
    p: &Doc<Page>,
    keys: &[String],
    actor: Option<Id<User>>,
) -> Result<()> {
    let source = refs::page_key(p.id);
    let mut want: Vec<String> = Vec::new();
    for key in keys.iter().take(MAX_REFS) {
        let Some((kind, id)) = key.split_once(':') else {
            continue;
        };
        let same_space = match kind {
            "t" => match id.parse::<Id<Task>>() {
                Ok(t) => ctx.db.get(t).await?.is_some_and(|t| t.space == p.space),
                Err(_) => false,
            },
            "p" => match id.parse::<Id<Page>>() {
                Ok(other) if other != p.id => {
                    ctx.db.get(other).await?.is_some_and(|o| o.space == p.space)
                }
                _ => false,
            },
            "b" => match id.parse::<Id<crate::boards::Board>>() {
                Ok(b) => ctx.db.get(b).await?.is_some_and(|b| b.space == p.space),
                Err(_) => false,
            },
            "u" => match id.parse::<Id<User>>() {
                Ok(u) => require_perm(&ctx.db, p.space, u, Perm::VIEW).await.is_ok(),
                Err(_) => false,
            },
            _ => false,
        };
        if same_space && !want.contains(key) {
            want.push(key.clone());
        }
    }
    let have = ctx
        .db
        .query::<Ref>()
        .with_index(Ref::by_source, |q| {
            q.eq(Ref::source, source.clone())
                .eq(Ref::kind, "link".to_owned())
        })
        .take(MAX_REFS * 2)
        .await?;
    for r in &have {
        if !want.contains(&r.target) {
            ctx.db.delete(r.id).await?;
        }
    }
    let mut readable = pages::Readable::default();
    for target in want {
        if have.iter().any(|r| r.target == target) {
            continue;
        }
        // Only a mention added now notifies, and only someone who can open the page.
        if let Some(user) = target.strip_prefix("u:").and_then(|u| u.parse().ok())
            && readable.page(&ctx.db, p.id, user).await?.is_some()
        {
            crate::notices::notify(
                ctx,
                user,
                crate::notices::NoticeKind::MentionedInPage,
                actor,
                p.space,
                crate::notices::Subject::Page(p.id),
            )
            .await?;
        }
        ctx.db
            .insert(Ref {
                space: Some(p.space),
                source: source.clone(),
                target,
                kind: "link".into(),
            })
            .await?;
    }
    Ok(())
}

/// Folds updates into one snapshot. CRDT merging and file writes happen here, outside the single writer.
#[internal_action]
pub async fn compact(ctx: &ActionCtx, page: Id<Page>) -> Result<()> {
    // One read for both what gets folded and how far: a flush landing meanwhile stays as an update row.
    let s = ctx.run_query::<stored>((page,)).await?;
    let through = s.last_seq;
    if through == s.through {
        return Ok(());
    }
    let raw = assemble(ctx, s.parts).await?;
    let merged = pingo_live::merge(&raw).map_err(|e| Error::msg(e.to_string()))?;
    let (inline, file) = if merged.len() <= INLINE_MAX {
        (Some(Bytes::from(merged)), None)
    } else {
        let id = ctx
            .storage
            .store(merged, Some("application/x-yjs-update"))
            .await?;
        (None, Some(id))
    };
    ctx.run_mutation::<swap_snapshot>((page, through, inline, file))
        .await
}

#[internal_mutation]
pub async fn swap_snapshot(
    ctx: &MutationCtx,
    page: Id<Page>,
    through: u32,
    inline: Option<Bytes>,
    file: Option<Id<StoredFile>>,
) -> Result<()> {
    let old = snapshot(&ctx.db, page).await?;
    if old.as_ref().is_some_and(|o| o.through >= through) {
        // A newer compaction already won; drop this one's file.
        if let Some(f) = file {
            ctx.storage.delete(f).await?;
        }
        return Ok(());
    }
    let folded = ctx
        .db
        .query::<PageUpdate>()
        .with_index(PageUpdate::by_page_seq, |q| {
            q.eq(PageUpdate::page, page).lte(PageUpdate::seq, through)
        })
        .take(MAX_UPDATES)
        .await?;
    for row in folded {
        if let Some(f) = row.file {
            ctx.storage.delete(f).await?;
        }
        ctx.db.delete(row.id).await?;
    }
    match old {
        Some(o) => {
            if let Some(f) = o.file {
                ctx.storage.delete(f).await?;
            }
            ctx.db
                .patch(
                    o.id,
                    json!({ "through": through, "inline": inline, "file": file }),
                )
                .await?;
        }
        None => {
            ctx.db
                .insert(PageSnapshot {
                    page,
                    through,
                    inline,
                    file,
                })
                .await?;
        }
    }
    Ok(())
}

#[object]
#[derive(Clone, Debug)]
pub struct PageHit {
    pub page: PageSummary,
    /// The start of the matching text, after the title.
    pub snippet: String,
}

/// Pages whose title or text match (every word, the last as a prefix), as the caller may read them.
#[query]
pub async fn search(ctx: &QueryCtx, space: Id<Space>, text: String) -> Result<Vec<PageHit>> {
    let user = ctx.auth.require_user()?;
    require_perm(&ctx.db, space, user, Perm::VIEW).await?;
    if text.trim().is_empty() {
        return Ok(Vec::new());
    }
    let rows = ctx
        .db
        .query::<PageText>()
        .with_search_index(PageText::search_text, |q| {
            q.search(PageText::text, &text).eq(PageText::space, space)
        })
        .take(50)
        .await?;
    let mut readable = pages::Readable::default();
    let mut out = Vec::new();
    for r in rows {
        if let Some(p) = readable.page(&ctx.db, r.page, user).await? {
            let body = r.text.split_once('\n').map_or("", |(_, b)| b);
            out.push(PageHit {
                page: pages::summary(&p),
                snippet: body.chars().take(160).collect(),
            });
        }
        if out.len() >= 20 {
            break;
        }
    }
    Ok(out)
}

/// Pages that link to this one, as the caller may read them.
#[query]
pub async fn backlinks(ctx: &QueryCtx, page: Id<Page>) -> Result<Vec<PageSummary>> {
    let user = ctx.auth.require_user()?;
    pages::require_page(&ctx.db, page, user, Perm::VIEW).await?;
    let rows = ctx
        .db
        .query::<Ref>()
        .with_index(Ref::by_target, |q| q.eq(Ref::target, refs::page_key(page)))
        .take(100)
        .await?;
    let mut readable = pages::Readable::default();
    let mut out = Vec::new();
    for r in rows {
        let Some(source) = r.source.strip_prefix("p:").and_then(|s| s.parse().ok()) else {
            continue;
        };
        if let Some(p) = readable.page(&ctx.db, source, user).await? {
            out.push(pages::summary(&p));
        }
    }
    Ok(out)
}

/// Pages with a chip for a task, as the caller may read them: the page side of the task's
/// "Referenced in".
#[query]
#[allow(non_snake_case)]
pub async fn taskPages(ctx: &QueryCtx, task: Id<Task>) -> Result<Vec<PageSummary>> {
    let user = ctx.auth.require_user()?;
    let (t, _, _) = crate::tasks::require_task(&ctx.db, task, user, Perm::VIEW).await?;
    let mut readable = pages::Readable::default();
    let mut out: Vec<PageSummary> = Vec::new();
    for r in refs::sources(&ctx.db, task).await? {
        let Some(source) = r.source.strip_prefix("p:").and_then(|s| s.parse().ok()) else {
            continue;
        };
        // The task's own description mentioning it isn't a reference from elsewhere.
        if t.page == Some(source) || out.iter().any(|p| p.id == source) {
            continue;
        }
        if let Some(p) = readable.page(&ctx.db, source, user).await? {
            out.push(pages::summary(&p));
        }
    }
    Ok(out)
}

/// Bridges the hub to RxFerrix. The app only exists once `serve` opens it, hence the cell.
#[derive(Clone, Default)]
pub struct LiveBackend(Arc<OnceLock<App>>);

impl LiveBackend {
    fn app(&self) -> std::result::Result<&App, StoreError> {
        self.0
            .get()
            .ok_or_else(|| StoreError::Failed("app not started".into()))
    }
}

/// `not_found` from a page check means the page is gone for good; anything else is worth retrying.
fn store_error(e: Error) -> StoreError {
    match e.downcast_ref::<UserError>() {
        Some(u) if u.code == "not_found" => StoreError::Gone,
        _ => StoreError::Failed(format!("{e:#}")),
    }
}

#[async_trait::async_trait]
impl Store for LiveBackend {
    async fn load(&self, doc: &str) -> std::result::Result<Vec<Vec<u8>>, StoreError> {
        let parts = self
            .app()?
            .action::<load>((doc.to_owned(),))
            .await
            .map_err(store_error)?;
        Ok(parts.into_iter().map(|b| b.to_vec()).collect())
    }
    async fn persist(&self, doc: &str, flush: Flush) -> std::result::Result<(), StoreError> {
        let app = self.app()?;
        let Flush {
            update,
            text,
            refs,
            authors,
        } = flush;
        let res = if update.len() > INLINE_MAX {
            app.action::<persist_large>((doc.to_owned(), Bytes::from(update), text, refs, authors))
                .await
        } else {
            app.mutation::<append>((
                doc.to_owned(),
                Some(Bytes::from(update)),
                None,
                text,
                refs,
                authors,
            ))
            .await
        };
        res.map_err(store_error)
    }
    async fn access(&self, doc: &str, user: &str) -> std::result::Result<Access, StoreError> {
        let verdict = self
            .app()?
            .query::<access>((doc.to_owned(), user.to_owned()))
            .await
            .map_err(store_error)?;
        Ok(match verdict.as_str() {
            "write" => Access::Write,
            "read" => Access::Read,
            "gone" => return Err(StoreError::Gone),
            _ => Access::None,
        })
    }
}

#[async_trait::async_trait]
impl pingo_live::SecretSource for LiveBackend {
    async fn secret(&self) -> Option<Vec<u8>> {
        let app = self.0.get()?;
        app.query::<crate::voice::admission_secret>(())
            .await
            .ok()
            .map(String::into_bytes)
    }
}

/// The `/live` router plus the hub it serves, for tests and for `mount`.
pub fn live(config: HubConfig) -> (LiveBackend, Hub, axum::Router<App>) {
    let backend = LiveBackend::default();
    let hub = Hub::new(Arc::new(backend.clone()), config);
    let router = pingo_live::router(hub.clone(), Arc::new(backend.clone()));
    (backend, hub, router)
}

impl LiveBackend {
    /// Binds the backend to the running app and flushes documents on shutdown or takeover.
    pub fn start(&self, app: &App, hub: Hub) {
        let _ = self.0.set(app.clone());
        let closed = app.clone();
        app.spawn(async move {
            closed.closed().await;
            hub.shutdown().await;
        });
    }
}

/// Mounts `/live` next to the other custom routes.
pub fn mount(app: RxFerrix, routes: axum::Router<App>) -> RxFerrix {
    // Tests shorten the flush interval to see persistence without waiting 10 s.
    let flush_every = std::env::var("PINGO_LIVE_FLUSH_MS")
        .ok()
        .and_then(|v| v.parse().ok())
        .map_or(Duration::from_secs(10), Duration::from_millis);
    let (backend, hub, live) = live(HubConfig {
        flush_every,
        ..Default::default()
    });
    app.app_routes(routes.merge(live)).on_start(move |app| {
        let backend = backend.clone();
        let hub = hub.clone();
        async move {
            backend.start(&app, hub);
            Ok(())
        }
    })
}

// Discussion and revisions are separate from the editable CRDT. Authors come from the session,
// and restoring an older document cannot erase its discussion or rewrite history.
#[table(name = "page_comments")]
#[index(by_page_at = [page, at])]
#[aggregate(comment_count, group = [page])]
pub struct PageComment {
    pub page: Id<Page>,
    pub author: Id<User>,
    pub at: f64,
    pub parent: Option<Id<PageComment>>,
    pub anchor: String,
    pub body: String,
    pub resolved: bool,
}

#[object]
pub struct CommentView {
    pub id: Id<PageComment>,
    pub author: Id<User>,
    pub at: f64,
    pub parent: Option<Id<PageComment>>,
    pub anchor: String,
    pub body: String,
    pub resolved: bool,
}

#[query]
pub async fn comments(ctx: &QueryCtx, page: Id<Page>) -> Result<Vec<CommentView>> {
    pages::require_page(&ctx.db, page, ctx.auth.require_user()?, Perm::VIEW).await?;
    let rows = ctx
        .db
        .query::<PageComment>()
        .with_index(PageComment::by_page_at, |q| q.eq(PageComment::page, page))
        .take(500)
        .await?;
    Ok(rows
        .into_iter()
        .map(|r| CommentView {
            id: r.id,
            author: r.author,
            at: r.at,
            parent: r.parent,
            anchor: r.anchor.clone(),
            body: r.body.clone(),
            resolved: r.resolved,
        })
        .collect())
}

#[mutation]
pub async fn comment(
    ctx: &MutationCtx,
    page: Id<Page>,
    parent: Option<Id<PageComment>>,
    anchor: String,
    body: String,
    mentions: Vec<Id<User>>,
) -> Result<Id<PageComment>> {
    let user = ctx.auth.require_user()?;
    let (p, _) = pages::require_page(&ctx.db, page, user, Perm::EDIT_WORK).await?;
    let body = body.trim();
    if body.is_empty() || body.len() > 4000 || anchor.len() > 4096 || mentions.len() > 12 {
        return Err(user_error(
            "invalid_comment",
            "Check the comment length and mentions",
        ));
    }
    if let Some(id) = parent {
        ctx.db
            .get(id)
            .await?
            .filter(|r| r.page == page && r.parent.is_none() && !r.resolved)
            .ok_or_else(|| user_error("not_found", "Thread is closed or unavailable"))?;
    }
    rate_limit(ctx, user, "page_comment", 40).await?;
    if ctx
        .db
        .aggregate(PageComment::comment_count)
        .get(|q| q.eq(PageComment::page, page))
        .await?
        .count
        >= 500
    {
        return Err(user_error("too_many", "This page has reached 500 comments"));
    }
    for who in mentions
        .into_iter()
        .collect::<std::collections::BTreeSet<_>>()
    {
        if pages::require_page(&ctx.db, page, who, Perm::VIEW)
            .await
            .is_ok()
        {
            crate::notices::notify(
                ctx,
                who,
                crate::notices::NoticeKind::MentionedInPage,
                Some(user),
                p.space,
                crate::notices::Subject::Page(page),
            )
            .await?;
        }
    }
    ctx.db
        .insert(PageComment {
            page,
            author: user,
            at: ctx.now(),
            parent,
            anchor,
            body: body.into(),
            resolved: false,
        })
        .await
}

#[mutation]
pub async fn resolve(ctx: &MutationCtx, thread: Id<PageComment>, resolved: bool) -> Result<()> {
    let user = ctx.auth.require_user()?;
    let row = ctx
        .db
        .get(thread)
        .await?
        .filter(|r| r.parent.is_none())
        .ok_or_else(|| user_error("not_found", "Thread unavailable"))?;
    pages::require_page(&ctx.db, row.page, user, Perm::EDIT_WORK).await?;
    if row.resolved != resolved {
        ctx.db.patch(thread, json!({"resolved":resolved})).await?;
    }
    Ok(())
}

// Keep the list subscription small. Only a selected revision loads its compressed editor JSON.
#[table(name = "page_versions")]
#[index(by_page_at=[page,at])]
pub struct PageVersion {
    pub page: Id<Page>,
    pub author: Id<User>,
    pub at: f64,
    pub title: String,
    pub body: Id<VersionBody>,
}
#[table(name = "page_version_bodies")]
pub struct VersionBody {
    pub data: String,
}

#[object]
pub struct VersionView {
    pub id: Id<PageVersion>,
    pub author: Id<User>,
    pub at: f64,
    pub title: String,
}
#[query]
pub async fn versions(ctx: &QueryCtx, page: Id<Page>) -> Result<Vec<VersionView>> {
    pages::require_page(&ctx.db, page, ctx.auth.require_user()?, Perm::VIEW).await?;
    let rows = ctx
        .db
        .query::<PageVersion>()
        .with_index(PageVersion::by_page_at, |q| q.eq(PageVersion::page, page))
        .order(Order::Desc)
        .take(30)
        .await?;
    Ok(rows
        .into_iter()
        .map(|r| VersionView {
            id: r.id,
            author: r.author,
            at: r.at,
            title: r.title.clone(),
        })
        .collect())
}
#[query]
pub async fn version(ctx: &QueryCtx, version: Id<PageVersion>) -> Result<String> {
    let user = ctx.auth.require_user()?;
    let missing = || user_error("not_found", "Revision unavailable");
    let row = ctx.db.get(version).await?.ok_or_else(missing)?;
    pages::require_page(&ctx.db, row.page, user, Perm::VIEW).await?;
    Ok(ctx
        .db
        .get(row.body)
        .await?
        .ok_or_else(missing)?
        .data
        .clone())
}
#[mutation]
pub async fn checkpoint(
    ctx: &MutationCtx,
    page: Id<Page>,
    title: String,
    data: String,
) -> Result<()> {
    let user = ctx.auth.require_user()?;
    pages::require_page(&ctx.db, page, user, Perm::EDIT_WORK).await?;
    if data.is_empty() || data.len() > 512 * 1024 || title.chars().count() > 120 {
        return Err(user_error("too_large", "Revision too large to save"));
    }
    let rows = ctx
        .db
        .query::<PageVersion>()
        .with_index(PageVersion::by_page_at, |q| q.eq(PageVersion::page, page))
        .order(Order::Desc)
        .take(30)
        .await?;
    if let Some(latest) = rows.first()
        && latest.title == title
        && ctx
            .db
            .get(latest.body)
            .await?
            .is_some_and(|b| b.data == data)
    {
        return Ok(());
    }
    rate_limit(ctx, user, "page_version", 60).await?;
    for old in rows.iter().skip(29) {
        ctx.db.delete(old.body).await?;
        ctx.db.delete(old.id).await?;
    }
    let body = ctx.db.insert(VersionBody { data }).await?;
    ctx.db
        .insert(PageVersion {
            page,
            author: user,
            at: ctx.now(),
            title,
            body,
        })
        .await?;
    Ok(())
}
