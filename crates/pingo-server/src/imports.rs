//! Imports from other tools (Outline first). The browser reads the export and converts each document with the
//! editor's own schema, so the server never has to know Outline's or TipTap's node names. The server does two
//! things: it creates the page tree in batches (`pages.create` is rate limited for people, not importers), and it
//! stores a converted document as the first update of an empty page, reading search text and refs from the bytes
//! itself rather than trusting the client's account of them.
use crate::docs::{self, PageUpdate};
use crate::model::*;
use crate::pages::{self as tree, Page};
use crate::rank::between;
use rxferrix::prelude::*;
use rxferrix::storage::StoredFile;
use std::collections::HashMap;

/// Pages per `imports.pages` call: well inside one mutation's comfortable write budget.
pub const MAX_BATCH: usize = 100;
/// The largest document an import may store. Bigger than anything typed by hand; a bound, not a target.
pub const MAX_UPDATE: usize = 16 * 1024 * 1024;

#[object]
#[derive(Clone, Debug)]
pub struct NewPage {
    pub title: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub icon: Option<String>,
    /// An existing page to nest under.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub parent: Option<Id<Page>>,
    /// Or an earlier page of the same batch, by its index.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub within: Option<u32>,
}

/// Creates pages in order, each after its last sibling, and returns their ids in the same order. Titles longer
/// than a page title allows are cut, and an icon that isn't one emoji is dropped: an import shouldn't stop
/// over either. The space's tree must stay within what `pages.tree` reads.
#[mutation]
pub async fn pages(
    ctx: &MutationCtx,
    space: Id<Space>,
    items: Vec<NewPage>,
) -> Result<Vec<Id<Page>>> {
    let user = ctx.auth.require_user()?;
    require_perm(&ctx.db, space, user, Perm::EDIT_WORK).await?;
    if items.is_empty() {
        return Ok(Vec::new());
    }
    if items.len() > MAX_BATCH {
        return Err(user_error("too_many", "Import at most 100 pages per call"));
    }
    let existing = ctx
        .db
        .query::<Page>()
        .with_index(Page::by_space_tree, |q| {
            q.eq(Page::space, space)
                .eq(Page::archived, false)
                .eq(Page::task, None)
        })
        .take(tree::MAX_PAGES + 1)
        .await?
        .len();
    if existing + items.len() > tree::MAX_PAGES {
        return Err(user_error(
            "too_many_pages",
            "A space holds up to 1000 pages; this import would go over",
        ));
    }
    rate_limit(ctx, user, "import", 30).await?;
    // Per new page: its depth and home room, so children inherit both without reading it back.
    let mut made: Vec<(Id<Page>, usize, Option<Id<Room>>)> = Vec::with_capacity(items.len());
    // The last rank handed out under each parent in this batch.
    let mut last_rank: HashMap<Option<Id<Page>>, String> = HashMap::new();
    for (i, item) in items.into_iter().enumerate() {
        let (parent, depth, room) = match (item.parent, item.within) {
            (Some(_), Some(_)) => {
                return Err(user_error(
                    "invalid_parent",
                    "A page has one parent: an existing page or one from this batch",
                ));
            }
            (None, Some(w)) => {
                let &(id, depth, room) = made
                    .get(w as usize)
                    .filter(|_| (w as usize) < i)
                    .ok_or_else(|| {
                        user_error(
                            "invalid_parent",
                            "A page can only nest under an earlier one",
                        )
                    })?;
                (Some(id), depth + 1, room)
            }
            (Some(p), None) => {
                let (pp, _) = tree::require_page(&ctx.db, p, user, Perm::EDIT_WORK).await?;
                if pp.space != space {
                    return Err(user_error("not_found", "That page isn't in this space"));
                }
                (Some(p), tree::ancestry(&ctx.db, p, p).await?.0 + 1, pp.room)
            }
            (None, None) => (None, 1, None),
        };
        if depth > tree::MAX_DEPTH {
            return Err(user_error("too_deep", "Pages nest up to 32 levels"));
        }
        let after = match last_rank.get(&parent) {
            Some(r) => Some(r.clone()),
            None => tree::last_sibling(&ctx.db, space, parent)
                .await?
                .map(|p| p.rank.clone()),
        };
        let rank =
            between(after.as_deref(), None).ok_or_else(|| user_error("stale_rank", "Try again"))?;
        let title = tree::valid_title(&clamp(&item.title, 120))?;
        let icon = tree::valid_icon(item.icon.as_deref().unwrap_or("")).unwrap_or(None);
        let id = ctx
            .db
            .insert(Page {
                space,
                parent,
                rank: rank.clone(),
                room,
                title: title.clone(),
                icon,
                cover: None,
                created_by: user,
                archived: false,
                task: None,
            })
            .await?;
        if !title.is_empty() {
            docs::retitle(ctx, id, space, &title).await?;
        }
        last_rank.insert(parent, rank);
        made.push((id, depth, room));
    }
    Ok(made.into_iter().map(|(id, _, _)| id).collect())
}

/// Upload URLs per `imports.uploadUrls` call.
pub const MAX_UPLOADS: u32 = 50;

/// Upload URLs for an import's images and attachments. `files.generateUploadUrl` gives one per call at a pace
/// meant for people attaching files; an export can hold hundreds. Each URL works once, for an hour.
#[mutation]
#[allow(non_snake_case)]
pub async fn uploadUrls(ctx: &MutationCtx, space: Id<Space>, count: u32) -> Result<Vec<String>> {
    let user = ctx.auth.require_user()?;
    require_perm(&ctx.db, space, user, Perm::EDIT_WORK).await?;
    if count == 0 || count > MAX_UPLOADS {
        return Err(user_error(
            "too_many",
            "Ask for 1 to 50 upload URLs at a time",
        ));
    }
    rate_limit(ctx, user, "import-upload", 20).await?;
    let mut urls = Vec::with_capacity(count as usize);
    for _ in 0..count {
        urls.push(ctx.storage.generate_upload_url().await?);
    }
    Ok(urls)
}

fn clamp(s: &str, max: usize) -> String {
    s.chars().take(max).collect()
}

/// Stores a converted document (one Yjs update, field `default`) as the content of an empty page. Small
/// documents come inline; one too big for a request body is uploaded first and passed as `file`. An action,
/// because only actions read file storage; the page checks happen again in the mutation that writes.
#[action]
pub async fn content(
    ctx: &ActionCtx,
    page: Id<Page>,
    update: Option<Bytes>,
    file: Option<Id<StoredFile>>,
) -> Result<()> {
    let user = ctx.auth.require_user()?;
    // Before reading or decoding anything: only someone who could type into the page may fill it.
    match ctx
        .run_query::<docs::access>((page.to_string(), user.to_string()))
        .await?
        .as_str()
    {
        "write" => {}
        "gone" => return Err(user_error("not_found", "Page no longer exists")),
        _ => return Err(user_error("forbidden", "You can't edit that page")),
    }
    let bytes: Vec<u8> = match (update, file) {
        (Some(u), None) => u.to_vec(),
        (None, Some(f)) => {
            let meta = ctx
                .storage
                .get_metadata(f)
                .await?
                .ok_or_else(|| user_error("not_found", "Uploaded file no longer exists"))?;
            if meta.created_by.as_deref() != Some(&format!("user:{user}")) {
                return Err(user_error(
                    "forbidden",
                    "You can only import your own uploads",
                ));
            }
            if meta.size as usize > MAX_UPDATE {
                return Err(user_error(
                    "too_large",
                    "That document is too big to import",
                ));
            }
            ctx.storage
                .get(f)
                .await?
                .ok_or_else(|| user_error("not_found", "Uploaded file no longer exists"))?
                .to_vec()
        }
        _ => {
            return Err(user_error(
                "invalid_update",
                "Send the document inline or as an upload",
            ));
        }
    };
    if bytes.len() > MAX_UPDATE {
        return Err(user_error(
            "too_large",
            "That document is too big to import",
        ));
    }
    let (text, refs) = pingo_live::digest(std::slice::from_ref(&bytes), docs::MAX_TEXT)
        .map_err(|_| user_error("invalid_update", "That isn't a document this app can read"))?;
    // Small documents live in the row; big ones stay in (or move to) file storage.
    let (inline, stored, fresh) = if bytes.len() <= docs::INLINE_MAX {
        (Some(Bytes::from(bytes)), None, false)
    } else if let Some(f) = file {
        (None, Some(f), false)
    } else {
        let f = ctx
            .storage
            .store(bytes, Some("application/x-yjs-update"))
            .await?;
        (None, Some(f), true)
    };
    let res = ctx
        .run_mutation::<seed>((page, inline.clone(), stored, text, refs))
        .await;
    match (&res, file) {
        // The upload was only a carrier: its bytes now live in the row.
        (Ok(()), Some(f)) if inline.is_some() => {
            let _ = ctx.run_mutation::<docs::drop_file>((f,)).await;
        }
        (Err(_), _) if fresh => {
            if let Some(f) = stored {
                let _ = ctx.run_mutation::<docs::drop_file>((f,)).await;
            }
        }
        _ => {}
    }
    res
}

/// The write half of `content`: the caller must be able to edit the page, and the page must have no content
/// yet, so an import can't overwrite what people wrote.
#[internal_mutation]
pub async fn seed(
    ctx: &MutationCtx,
    page: Id<Page>,
    update: Option<Bytes>,
    file: Option<Id<StoredFile>>,
    text: String,
    refs: Vec<String>,
) -> Result<()> {
    let user = ctx.auth.require_user()?;
    let (p, _) = tree::require_page(&ctx.db, page, user, Perm::EDIT_WORK).await?;
    if p.task.is_some() {
        return Err(user_error(
            "task_description",
            "Import into a page, not a task's description",
        ));
    }
    let written = ctx
        .db
        .query::<PageUpdate>()
        .with_index(PageUpdate::by_page_seq, |q| q.eq(PageUpdate::page, page))
        .first()
        .await?
        .is_some();
    if written || docs::snapshot(&ctx.db, page).await?.is_some() {
        return Err(user_error("not_empty", "That page already has content"));
    }
    ctx.db
        .insert(PageUpdate {
            page,
            seq: 1,
            update,
            file,
            authors: vec![user],
        })
        .await?;
    docs::write_text(ctx, page, p.space, &p.title, &text).await?;
    docs::index_refs(ctx, &p, &refs, Some(user)).await?;
    Ok(())
}
