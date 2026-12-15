//! W0 spike (feature `work-spike`): co-edited pages stored through RxFerrix. Not part of the shipped API.
//!
//! Proves the storage half of docs/WORK_PLAN.md §5.4: `/live` keeps documents in memory, and this module
//! persists their Yjs updates (at most one write per document per flush interval), compacts them into
//! snapshots (inline while small, file storage beyond), and keeps a plain-text copy for search.
use crate::model::*;
use pingo_live::token::{LiveClaims, sign};
use pingo_live::{Flush, Hub, HubConfig, Store, StoreError};
use rxferrix::App;
use rxferrix::RxFerrix;
use rxferrix::prelude::*;
use rxferrix::storage::StoredFile;
use std::sync::{Arc, OnceLock};
use std::time::Duration;

/// Inline snapshots stay under RxFerrix's 64 KiB document warning once base64-encoded.
pub const INLINE_MAX: usize = 46 * 1024;
/// Compact after this many appended flushes (about 100 s of continuous editing at the 10 s flush interval).
pub const COMPACT_EVERY: u32 = 10;

#[table(name = "spike_pages")]
#[index(by_space = [space])]
pub struct SpikePage {
    pub space: Id<Space>,
    pub title: String,
}
#[table(name = "spike_page_updates")]
#[index(by_page_seq = [page, seq])]
pub struct SpikePageUpdate {
    pub page: Id<SpikePage>,
    pub seq: u32,
    pub update: Bytes,
}
#[table(name = "spike_page_snapshots")]
#[index(by_page = [page])]
pub struct SpikePageSnapshot {
    pub page: Id<SpikePage>,
    /// Updates with `seq <= through` are folded into this snapshot.
    pub through: u32,
    pub inline: Option<Bytes>,
    pub file: Option<Id<StoredFile>>,
}
#[table(name = "spike_page_text")]
#[index(by_page = [page])]
#[search_index(search_text, search = text, filter = [space])]
pub struct SpikePageText {
    pub page: Id<SpikePage>,
    pub space: Id<Space>,
    pub text: String,
}

fn parse(page: &str) -> Result<Id<SpikePage>> {
    page.parse()
        .map_err(|_| user_error("not_found", "Page no longer exists"))
}

#[mutation]
pub async fn create(ctx: &MutationCtx, space: Id<Space>, title: String) -> Result<Id<SpikePage>> {
    let user = ctx.auth.require_user()?;
    require_perm(&ctx.db, space, user, Perm::SEND).await?;
    ctx.db.insert(SpikePage { space, title }).await
}

/// Checks access and mints a 60 s live token, like `voice.join` does for media.
#[mutation]
pub async fn connect(ctx: &MutationCtx, page: Id<SpikePage>) -> Result<String> {
    let user = ctx.auth.require_user()?;
    let p = ctx
        .db
        .get(page)
        .await?
        .ok_or_else(|| user_error("not_found", "Page no longer exists"))?;
    let perms = require_perm(&ctx.db, p.space, user, Perm::VIEW).await?;
    let secret = crate::voice::media_secret(&ctx.env, ctx.is_dev()).await?;
    let (name, color, _) = crate::profiles::identity(&ctx.db, user).await?;
    Ok(sign(
        &LiveClaims {
            doc: page.to_string(),
            user: user.to_string(),
            name,
            color,
            can_write: perms.contains(Perm::SEND),
            exp: ctx.now() + 60_000.0,
        },
        secret.as_bytes(),
    ))
}

#[object]
#[derive(Clone, Debug)]
pub struct Stored {
    pub through: u32,
    pub inline: Option<Bytes>,
    pub file: Option<Id<StoredFile>>,
    pub updates: Vec<Bytes>,
    pub last_seq: u32,
}

#[internal_query]
pub async fn stored(ctx: &QueryCtx, page: Id<SpikePage>) -> Result<Stored> {
    let snap = ctx
        .db
        .query::<SpikePageSnapshot>()
        .with_index(SpikePageSnapshot::by_page, |q| {
            q.eq(SpikePageSnapshot::page, page)
        })
        .first()
        .await?;
    let through = snap.as_ref().map_or(0, |s| s.through);
    let rows = ctx
        .db
        .query::<SpikePageUpdate>()
        .with_index(SpikePageUpdate::by_page_seq, |q| {
            q.eq(SpikePageUpdate::page, page)
                .gt(SpikePageUpdate::seq, through)
        })
        .take(10_000)
        .await?;
    Ok(Stored {
        through,
        inline: snap.as_ref().and_then(|s| s.inline.clone()),
        file: snap.as_ref().and_then(|s| s.file),
        last_seq: rows.last().map_or(through, |r| r.seq),
        updates: rows.into_iter().map(|r| r.update.clone()).collect(),
    })
}

/// Snapshot (inline or file) followed by the updates after it, all from one `stored` read.
async fn assemble(ctx: &ActionCtx, s: Stored) -> Result<Vec<Bytes>> {
    let mut out = Vec::with_capacity(s.updates.len() + 1);
    if let Some(inline) = s.inline {
        out.push(inline);
    }
    if let Some(file) = s.file {
        let bytes = ctx
            .storage
            .get(file)
            .await?
            .ok_or_else(|| user_error("not_found", "Snapshot file is missing"))?;
        out.push(Bytes::from(bytes.to_vec()));
    }
    out.extend(s.updates);
    Ok(out)
}

/// File contents are only readable from actions, so loading is one.
#[internal_action]
pub async fn load(ctx: &ActionCtx, page: String) -> Result<Vec<Bytes>> {
    let s = ctx.run_query::<stored>((parse(&page)?,)).await?;
    assemble(ctx, s).await
}

#[internal_mutation]
pub async fn persist(ctx: &MutationCtx, page: String, update: Bytes, text: String) -> Result<()> {
    let page = parse(&page)?;
    let p = ctx
        .db
        .get(page)
        .await?
        .ok_or_else(|| user_error("not_found", "Page no longer exists"))?;
    let last = ctx
        .db
        .query::<SpikePageUpdate>()
        .with_index(SpikePageUpdate::by_page_seq, |q| {
            q.eq(SpikePageUpdate::page, page)
        })
        .order(Order::Desc)
        .first()
        .await?;
    let through = ctx
        .db
        .query::<SpikePageSnapshot>()
        .with_index(SpikePageSnapshot::by_page, |q| {
            q.eq(SpikePageSnapshot::page, page)
        })
        .first()
        .await?
        .map_or(0, |s| s.through);
    let seq = last.map_or(through, |r| r.seq.max(through)) + 1;
    ctx.db.insert(SpikePageUpdate { page, seq, update }).await?;
    let row = ctx
        .db
        .query::<SpikePageText>()
        .with_index(SpikePageText::by_page, |q| q.eq(SpikePageText::page, page))
        .first()
        .await?;
    match row {
        Some(r) if r.text == text => {}
        Some(r) => ctx.db.patch(r.id, json!({ "text": text })).await?,
        None => {
            ctx.db
                .insert(SpikePageText {
                    page,
                    space: p.space,
                    text,
                })
                .await?;
        }
    }
    if seq - through >= COMPACT_EVERY {
        ctx.scheduler
            .run_after::<compact>(Duration::ZERO, (page,))
            .await?;
    }
    Ok(())
}

/// Folds updates into one snapshot. CRDT merging and file writes happen here, outside the single writer.
#[internal_action]
pub async fn compact(ctx: &ActionCtx, page: Id<SpikePage>) -> Result<()> {
    // One read for both what gets folded and how far: a flush landing meanwhile stays as an update row.
    let s = ctx.run_query::<stored>((page,)).await?;
    let through = s.last_seq;
    let parts = assemble(ctx, s).await?;
    let raw: Vec<Vec<u8>> = parts.iter().map(|b| b.to_vec()).collect();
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
    page: Id<SpikePage>,
    through: u32,
    inline: Option<Bytes>,
    file: Option<Id<StoredFile>>,
) -> Result<()> {
    let old = ctx
        .db
        .query::<SpikePageSnapshot>()
        .with_index(SpikePageSnapshot::by_page, |q| {
            q.eq(SpikePageSnapshot::page, page)
        })
        .first()
        .await?;
    if old.as_ref().is_some_and(|o| o.through >= through) {
        // A newer compaction already won; drop this one's file.
        if let Some(f) = file {
            ctx.storage.delete(f).await?;
        }
        return Ok(());
    }
    let folded = ctx
        .db
        .query::<SpikePageUpdate>()
        .with_index(SpikePageUpdate::by_page_seq, |q| {
            q.eq(SpikePageUpdate::page, page)
                .lte(SpikePageUpdate::seq, through)
        })
        .take(10_000)
        .await?;
    for row in folded {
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
                .insert(SpikePageSnapshot {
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
    pub page: Id<SpikePage>,
    pub title: String,
    pub text: String,
}

#[query]
pub async fn search(ctx: &QueryCtx, space: Id<Space>, text: String) -> Result<Vec<PageHit>> {
    let user = ctx.auth.require_user()?;
    require_perm(&ctx.db, space, user, Perm::VIEW).await?;
    let rows = ctx
        .db
        .query::<SpikePageText>()
        .with_search_index(SpikePageText::search_text, |q| {
            q.search(SpikePageText::text, &text)
                .eq(SpikePageText::space, space)
        })
        .take(20)
        .await?;
    let mut out = Vec::new();
    for r in rows {
        if let Some(p) = ctx.db.get(r.page).await? {
            out.push(PageHit {
                page: r.page,
                title: p.title.clone(),
                text: r.text.clone(),
            });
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
            .ok_or_else(|| StoreError("app not started".into()))
    }
}

#[async_trait::async_trait]
impl Store for LiveBackend {
    async fn load(&self, doc: &str) -> std::result::Result<Vec<Vec<u8>>, StoreError> {
        let parts = self
            .app()?
            .action::<load>((doc.to_owned(),))
            .await
            .map_err(|e| StoreError(e.to_string()))?;
        Ok(parts.into_iter().map(|b| b.to_vec()).collect())
    }
    async fn persist(&self, doc: &str, flush: Flush) -> std::result::Result<(), StoreError> {
        self.app()?
            .mutation::<persist>((doc.to_owned(), Bytes::from(flush.update), flush.text))
            .await
            .map_err(|e| StoreError(e.to_string()))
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

pub fn mount(app: RxFerrix, routes: axum::Router<App>) -> RxFerrix {
    // Spike only: durability tests shorten the flush interval.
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

#[cfg(test)]
#[path = "spike_docs_tests.rs"]
mod tests;
