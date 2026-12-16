//! Pages: the Docs tree. This table holds only what the tree shows; the content is a Yjs document stored
//! by `docs.rs`, so listing a space's pages never reads it.
//!
//! Access follows the home room, as boards do: a page homed in a private room is readable only by people
//! who can open that room. A subpage copies its parent's room when it's created or moved, so a page is never
//! more visible than the page it sits under, and the tree needs no walk up the ancestors to decide.
//!
//! A task's description is a page too (`task` set), so it gets the editor, `/live`, search and refs for free.
//! It never shows in the tree, and its access is the task's: it follows the task's board, wherever that moves.
// `by_space_tree` covers an `Option` column, and the generated index type trips this lint.
#![allow(clippy::type_complexity)]
use crate::boards::{check_home, room_allows};
use crate::model::*;
use crate::rank::between;
use crate::tasks::{Task, require_task};
use rxferrix::QueryDb;
use rxferrix::auth::User;
use rxferrix::prelude::*;
use serde_json::Value;
use std::collections::HashMap;

#[table(name = "pages")]
#[index(by_space_tree = [space, archived, task, parent, rank])]
#[index(by_parent = [parent])]
#[index(by_room = [room])]
pub struct Page {
    pub space: Id<Space>,
    pub parent: Option<Id<Page>>,
    pub rank: String,
    /// Shows in this room's Docs tab, and takes its access when the room is private.
    pub room: Option<Id<Room>>,
    pub title: String,
    pub icon: Option<String>,
    /// One of [`COVERS`]: presets, so a page can't point anyone's browser at an arbitrary URL.
    pub cover: Option<String>,
    pub created_by: Id<User>,
    pub archived: bool,
    /// Set when this page is the task's description: hidden from the tree, readable as the task is.
    pub task: Option<Id<Task>>,
}

pub const COVERS: [&str; 5] = ["sunset", "sky", "mint", "rose", "ocean"];
/// The tree reads at most this many pages of a space, and a subtree change touches at most this many.
pub const MAX_PAGES: usize = 1000;
/// Deeper nesting is refused, which also bounds the walk that stops a page moving under itself.
pub(crate) const MAX_DEPTH: usize = 32;

#[object]
#[derive(Clone, Debug)]
pub struct PageSummary {
    #[serde(rename = "_id")]
    pub id: Id<Page>,
    pub space: Id<Space>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub parent: Option<Id<Page>>,
    pub rank: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub icon: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub cover: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub room: Option<Id<Room>>,
    /// The task this page describes: links to it open the task instead.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub task: Option<Id<Task>>,
}

#[object]
#[derive(Clone, Debug)]
pub struct PageInfo {
    #[serde(flatten)]
    pub page: PageSummary,
    pub created_by: Id<User>,
    /// `EDIT_WORK`: may edit the title and the content.
    pub can_edit: bool,
    /// The page's creator, or `MANAGE_WORK`: may also re-home or remove it.
    pub can_manage: bool,
}

pub fn summary(p: &Doc<Page>) -> PageSummary {
    PageSummary {
        id: p.id,
        space: p.space,
        parent: p.parent,
        rank: p.rank.clone(),
        title: p.title.clone(),
        icon: p.icon.clone(),
        cover: p.cover.clone(),
        room: p.room,
        task: p.task,
    }
}

pub(crate) fn valid_title(title: &str) -> Result<String> {
    let title: String = title
        .chars()
        .map(|c| if c.is_control() { ' ' } else { c })
        .collect();
    let title = title.trim();
    if title.chars().count() > 120 {
        return Err(user_error(
            "invalid_name",
            "Page titles have up to 120 characters",
        ));
    }
    Ok(title.into())
}
/// `""` clears the icon.
pub(crate) fn valid_icon(icon: &str) -> Result<Option<String>> {
    let icon = icon.trim();
    if icon.is_empty() {
        return Ok(None);
    }
    if icon.chars().count() > 8 || icon.chars().any(char::is_control) {
        return Err(user_error("invalid_name", "Pick one emoji as the icon"));
    }
    Ok(Some(icon.into()))
}
/// `""` clears the cover.
fn valid_cover(cover: &str) -> Result<Option<String>> {
    if cover.is_empty() {
        return Ok(None);
    }
    if !COVERS.contains(&cover) {
        return Err(user_error("invalid_cover", "Pick one of the covers"));
    }
    Ok(Some(cover.into()))
}

/// The page and the user's space permissions, if they may read it with `needed`.
pub async fn require_page(
    db: &QueryDb,
    page: Id<Page>,
    user: Id<User>,
    needed: Perm,
) -> Result<(Doc<Page>, Perm)> {
    let p = db
        .get(page)
        .await?
        .filter(|p| !p.archived)
        .ok_or_else(|| user_error("not_found", "Page no longer exists"))?;
    let perms = readable(db, &p, user, needed).await?;
    Ok((p, perms))
}

async fn readable(db: &QueryDb, p: &Doc<Page>, user: Id<User>, needed: Perm) -> Result<Perm> {
    if let Some(task) = p.task {
        return Ok(require_task(db, task, user, needed).await?.2);
    }
    let perms = require_perm(db, p.space, user, needed | Perm::VIEW).await?;
    if !room_allows(db, p.room, user).await? {
        return Err(user_error("forbidden", "This page is private"));
    }
    Ok(perms)
}

/// A task's description lives and dies with the task: it can't be moved, re-homed, removed or nested under.
fn not_description(p: &Doc<Page>) -> Result<()> {
    match p.task {
        Some(_) => Err(user_error(
            "task_description",
            "That's a task's description; change the task instead",
        )),
        None => Ok(()),
    }
}

fn may_manage(p: &Doc<Page>, user: Id<User>, perms: Perm) -> bool {
    p.created_by == user || perms.contains(Perm::MANAGE_WORK)
}

/// Re-homing and removal: the creator or `MANAGE_WORK`.
async fn require_manage(db: &QueryDb, page: Id<Page>, user: Id<User>) -> Result<Doc<Page>> {
    let (p, perms) = require_page(db, page, user, Perm::EDIT_WORK).await?;
    not_description(&p)?;
    if !may_manage(&p, user, perms) {
        return Err(user_error(
            "forbidden",
            "Only the page's creator or a work manager can do that",
        ));
    }
    Ok(p)
}

/// Read access per page, remembered per home room across a list (search, backlinks).
#[derive(Default)]
pub struct Readable(HashMap<Option<Id<Room>>, bool>);
impl Readable {
    /// The page if `user` may read it.
    pub async fn page(
        &mut self,
        db: &QueryDb,
        page: Id<Page>,
        user: Id<User>,
    ) -> Result<Option<Doc<Page>>> {
        let Some(p) = db.get(page).await?.filter(|p| !p.archived) else {
            return Ok(None);
        };
        if let Some(task) = p.task {
            let ok = require_task(db, task, user, Perm::VIEW).await.is_ok();
            return Ok(ok.then_some(p));
        }
        if require_perm(db, p.space, user, Perm::VIEW).await.is_err() {
            return Ok(None);
        }
        let ok = match self.0.get(&p.room) {
            Some(ok) => *ok,
            None => {
                let ok = room_allows(db, p.room, user).await?;
                self.0.insert(p.room, ok);
                ok
            }
        };
        Ok(ok.then_some(p))
    }
}

/// Every page under `root` (not `root` itself), archived or not, breadth first.
async fn descendants(db: &QueryDb, root: Id<Page>) -> Result<Vec<Doc<Page>>> {
    let mut out: Vec<Doc<Page>> = Vec::new();
    let mut next = 0;
    let mut parent = Some(root);
    while let Some(p) = parent {
        let kids = db
            .query::<Page>()
            .with_index(Page::by_parent, |q| q.eq(Page::parent, Some(p)))
            .take(MAX_PAGES + 1 - out.len())
            .await?;
        out.extend(kids);
        if out.len() > MAX_PAGES {
            return Err(user_error(
                "too_many",
                "That page has too many subpages to change at once",
            ));
        }
        parent = out.get(next).map(|d| d.id);
        next += 1;
    }
    Ok(out)
}

/// How deep `page` sits (a top-level page is 1), and whether `needle` is among its ancestors (or itself).
pub(crate) async fn ancestry(
    db: &QueryDb,
    page: Id<Page>,
    needle: Id<Page>,
) -> Result<(usize, bool)> {
    let mut depth = 0;
    let mut at = Some(page);
    while let Some(id) = at {
        if id == needle {
            return Ok((depth + 1, true));
        }
        depth += 1;
        if depth > MAX_DEPTH {
            break;
        }
        at = db.get(id).await?.and_then(|p| p.parent);
    }
    Ok((depth, false))
}

pub(crate) async fn last_sibling(
    db: &QueryDb,
    space: Id<Space>,
    parent: Option<Id<Page>>,
) -> Result<Option<Doc<Page>>> {
    db.query::<Page>()
        .with_index(Page::by_space_tree, |q| {
            q.eq(Page::space, space)
                .eq(Page::archived, false)
                .eq(Page::task, None)
                .eq(Page::parent, parent)
        })
        .order(Order::Desc)
        .first()
        .await
}

/// The space's pages the user can read, ordered by parent then rank: the client builds the tree.
#[query]
pub async fn tree(ctx: &QueryCtx, space: Id<Space>) -> Result<Vec<PageSummary>> {
    let user = ctx.auth.require_user()?;
    require_perm(&ctx.db, space, user, Perm::VIEW).await?;
    let rows = ctx
        .db
        .query::<Page>()
        .with_index(Page::by_space_tree, |q| {
            q.eq(Page::space, space)
                .eq(Page::archived, false)
                .eq(Page::task, None)
        })
        .take(MAX_PAGES)
        .await?;
    let mut rooms: HashMap<Id<Room>, bool> = HashMap::new();
    let mut out = Vec::new();
    for p in rows {
        let ok = match p.room {
            None => true,
            Some(room) => match rooms.get(&room) {
                Some(ok) => *ok,
                None => {
                    let ok = room_allows(&ctx.db, Some(room), user).await?;
                    rooms.insert(room, ok);
                    ok
                }
            },
        };
        if ok {
            out.push(summary(&p));
        }
    }
    Ok(out)
}

#[query]
pub async fn get(ctx: &QueryCtx, page: Id<Page>) -> Result<PageInfo> {
    let user = ctx.auth.require_user()?;
    let (p, perms) = require_page(&ctx.db, page, user, Perm::VIEW).await?;
    Ok(PageInfo {
        page: summary(&p),
        created_by: p.created_by,
        can_edit: perms.contains(Perm::EDIT_WORK),
        can_manage: perms.contains(Perm::EDIT_WORK) && may_manage(&p, user, perms),
    })
}

/// A new page at the end of its siblings. A subpage takes its parent's room; `room` only applies at the top.
#[mutation]
pub async fn create(
    ctx: &MutationCtx,
    space: Id<Space>,
    parent: Option<Id<Page>>,
    room: Option<Id<Room>>,
    title: String,
    icon: Option<String>,
) -> Result<Id<Page>> {
    let user = ctx.auth.require_user()?;
    require_perm(&ctx.db, space, user, Perm::EDIT_WORK).await?;
    let room = match parent {
        Some(parent) => {
            let (pp, _) = require_page(&ctx.db, parent, user, Perm::EDIT_WORK).await?;
            if pp.space != space {
                return Err(user_error("not_found", "That page isn't in this space"));
            }
            not_description(&pp)?;
            if ancestry(&ctx.db, parent, parent).await?.0 >= MAX_DEPTH {
                return Err(user_error("too_deep", "Pages nest up to 32 levels"));
            }
            pp.room
        }
        None => {
            if let Some(room) = room {
                check_home(&ctx.db, space, room, user).await?;
            }
            room
        }
    };
    rate_limit(ctx, user, "page", 60).await?;
    let last = last_sibling(&ctx.db, space, parent).await?;
    let title = valid_title(&title)?;
    let id = ctx
        .db
        .insert(Page {
            space,
            parent,
            rank: between(last.as_ref().map(|p| p.rank.as_str()), None)
                .ok_or_else(|| user_error("stale_rank", "Try again"))?,
            room,
            title: title.clone(),
            icon: valid_icon(icon.as_deref().unwrap_or(""))?,
            cover: None,
            created_by: user,
            archived: false,
            task: None,
        })
        .await?;
    // Searchable by its title before anyone types in it.
    if !title.is_empty() {
        crate::docs::retitle(ctx, id, space, &title).await?;
    }
    Ok(id)
}

/// Title, icon and cover. An empty icon or cover removes it. Unchanged fields aren't written.
#[mutation]
pub async fn update(
    ctx: &MutationCtx,
    page: Id<Page>,
    title: Option<String>,
    icon: Option<String>,
    cover: Option<String>,
) -> Result<()> {
    let user = ctx.auth.require_user()?;
    let (p, _) = require_page(&ctx.db, page, user, Perm::EDIT_WORK).await?;
    not_description(&p)?;
    let mut patch = serde_json::Map::new();
    if let Some(title) = title {
        let title = valid_title(&title)?;
        if title != p.title {
            crate::docs::retitle(ctx, page, p.space, &title).await?;
            patch.insert("title".into(), json!(title));
        }
    }
    if let Some(icon) = icon {
        let icon = valid_icon(&icon)?;
        if icon != p.icon {
            patch.insert("icon".into(), json!(icon));
        }
    }
    if let Some(cover) = cover {
        let cover = valid_cover(&cover)?;
        if cover != p.cover {
            patch.insert("cover".into(), json!(cover));
        }
    }
    if !patch.is_empty() {
        ctx.db.patch(page, Value::Object(patch)).await?;
    }
    Ok(())
}

/// Sets `room` on the page and every page under it, skipping pages that already have it.
async fn rehome(ctx: &MutationCtx, p: &Doc<Page>, room: Option<Id<Room>>) -> Result<()> {
    let below = descendants(&ctx.db, p.id).await?;
    for d in below.iter().chain(std::iter::once(p)) {
        if d.room != room {
            ctx.db.patch(d.id, json!({ "room": room })).await?;
        }
    }
    Ok(())
}

/// Moves a page under `parent` (`None`: the top level), between its new neighbours' ranks. Under a new
/// parent the page and its subpages take that parent's room; when that changes who can read them, only the
/// creator or `MANAGE_WORK` may do it.
#[mutation]
#[allow(non_snake_case)]
pub async fn moveTo(
    ctx: &MutationCtx,
    page: Id<Page>,
    parent: Option<Id<Page>>,
    before: Option<String>,
    after: Option<String>,
) -> Result<String> {
    let user = ctx.auth.require_user()?;
    let (p, perms) = require_page(&ctx.db, page, user, Perm::EDIT_WORK).await?;
    not_description(&p)?;
    let room = match parent {
        Some(parent) => {
            let (pp, _) = require_page(&ctx.db, parent, user, Perm::EDIT_WORK).await?;
            if pp.space != p.space {
                return Err(user_error("not_found", "That page isn't in this space"));
            }
            not_description(&pp)?;
            let (depth, cycle) = ancestry(&ctx.db, parent, page).await?;
            if cycle {
                return Err(user_error(
                    "invalid_move",
                    "A page can't go inside one of its own subpages",
                ));
            }
            if depth >= MAX_DEPTH {
                return Err(user_error("too_deep", "Pages nest up to 32 levels"));
            }
            pp.room
        }
        // Back at the top level a page keeps its room: moving never makes anything more visible by itself.
        None => p.room,
    };
    let rank = between(before.as_deref(), after.as_deref())
        .ok_or_else(|| user_error("stale_rank", "The list changed; try again"))?;
    if room != p.room {
        // Changing who can read the page is re-homing, whichever way it goes.
        if !may_manage(&p, user, perms) {
            return Err(user_error(
                "forbidden",
                "Only the page's creator or a work manager can move it to where other people see it",
            ));
        }
        rehome(ctx, &p, room).await?;
    }
    ctx.db
        .patch(page, json!({ "parent": parent, "rank": rank }))
        .await?;
    Ok(rank)
}

/// Shows a top-level page and its subpages in `room`'s Docs tab, or nowhere. They take the room's access.
#[mutation]
#[allow(non_snake_case)]
pub async fn setRoom(ctx: &MutationCtx, page: Id<Page>, room: Option<Id<Room>>) -> Result<()> {
    let user = ctx.auth.require_user()?;
    let p = require_manage(&ctx.db, page, user).await?;
    if p.parent.is_some() {
        return Err(user_error(
            "invalid_move",
            "Subpages follow their parent's room",
        ));
    }
    if let Some(room) = room {
        check_home(&ctx.db, p.space, room, user).await?;
    }
    if p.room != room {
        rehome(ctx, &p, room).await?;
    }
    Ok(())
}

/// Archives the page and everything under it. Links to them say the page is gone; `restore` brings them back.
#[mutation]
pub async fn remove(ctx: &MutationCtx, page: Id<Page>) -> Result<()> {
    let user = ctx.auth.require_user()?;
    let p = require_manage(&ctx.db, page, user).await?;
    for d in descendants(&ctx.db, page).await? {
        if !d.archived {
            ctx.db.patch(d.id, json!({ "archived": true })).await?;
        }
    }
    ctx.db.patch(p.id, json!({ "archived": true })).await?;
    Ok(())
}

/// Brings back an archived page and every archived page under it. If its parent is still archived, it
/// returns at the top level.
#[mutation]
pub async fn restore(ctx: &MutationCtx, page: Id<Page>) -> Result<()> {
    let user = ctx.auth.require_user()?;
    let p = ctx
        .db
        .get(page)
        .await?
        .ok_or_else(|| user_error("not_found", "Page no longer exists"))?;
    not_description(&p)?;
    let perms = readable(&ctx.db, &p, user, Perm::EDIT_WORK).await?;
    if !may_manage(&p, user, perms) {
        return Err(user_error(
            "forbidden",
            "Only the page's creator or a work manager can do that",
        ));
    }
    if !p.archived {
        return Ok(());
    }
    let parent_alive = match p.parent {
        Some(parent) => ctx.db.get(parent).await?.is_some_and(|pp| !pp.archived),
        None => true,
    };
    for d in descendants(&ctx.db, page).await? {
        if d.archived {
            ctx.db.patch(d.id, json!({ "archived": false })).await?;
        }
    }
    let mut patch = json!({ "archived": false });
    if !parent_alive {
        let last = last_sibling(&ctx.db, p.space, None).await?;
        patch["parent"] = json!(None::<Id<Page>>);
        patch["rank"] = json!(
            between(last.as_ref().map(|l| l.rank.as_str()), None)
                .ok_or_else(|| user_error("stale_rank", "Try again"))?
        );
    }
    ctx.db.patch(page, patch).await?;
    Ok(())
}

/// A room is being deleted: its pages go with it if it was private, or stay in the space without a home.
pub async fn unhome(ctx: &MutationCtx, room: &Doc<Room>) -> Result<()> {
    let homed = ctx
        .db
        .query::<Page>()
        .with_index(Page::by_room, |q| q.eq(Page::room, Some(room.id)))
        .take(MAX_PAGES)
        .await?;
    for p in homed {
        let patch = if room.private {
            json!({ "archived": true })
        } else {
            json!({ "room": None::<Id<Room>> })
        };
        ctx.db.patch(p.id, patch).await?;
    }
    Ok(())
}

/// Which page holds a room's meeting notes for a day. A small table of its own so `pages` keeps no
/// meeting-specific fields.
#[table(name = "meeting_notes")]
#[index(by_room_date = [room, date])]
pub struct MeetingNotes {
    pub room: Id<Room>,
    /// The caller's local date, `YYYY-MM-DD`: "today" is the user's day, which the server can't know.
    pub date: String,
    pub page: Id<Page>,
}

#[object]
#[derive(Clone, Debug)]
pub struct MeetingNotesPage {
    pub page: Id<Page>,
    /// Only the caller that created the page fills in its template.
    pub created: bool,
}

/// The room's meeting notes for `date`: the existing page, or a new one homed in the room (titled `title`)
/// with a link posted in the room. Mutations run one at a time, so two people clicking together share
/// one page.
#[mutation]
#[allow(non_snake_case)]
pub async fn meetingNotes(
    ctx: &MutationCtx,
    room: Id<Room>,
    date: String,
    title: String,
) -> Result<MeetingNotesPage> {
    let user = ctx.auth.require_user()?;
    let valid = date.len() == 10
        && date.char_indices().all(|(i, c)| {
            if i == 4 || i == 7 {
                c == '-'
            } else {
                c.is_ascii_digit()
            }
        });
    if !valid {
        return Err(user_error("invalid_date", "Dates look like 2026-12-15"));
    }
    let (r, _) = require_room(&ctx.db, room, user, Perm::VIEW).await?;
    let space = room_space(&r)
        .filter(|_| r.kind != RoomKind::Discussion)
        .ok_or_else(|| user_error("not_found", "Meeting notes live in a space's rooms"))?;
    let row = ctx
        .db
        .query::<MeetingNotes>()
        .with_index(MeetingNotes::by_room_date, |q| {
            q.eq(MeetingNotes::room, room)
                .eq(MeetingNotes::date, date.clone())
        })
        .first()
        .await?;
    if let Some(row) = &row
        && Readable::default()
            .page(&ctx.db, row.page, user)
            .await?
            .is_some()
    {
        return Ok(MeetingNotesPage {
            page: row.page,
            created: false,
        });
    }
    // None yet, or that day's page was removed: start a fresh one.
    let page = create(
        ctx,
        space,
        None,
        Some(room),
        title.clone(),
        Some("📝".into()),
    )
    .await?;
    match row {
        Some(row) => ctx.db.patch(row.id, json!({ "page": page })).await?,
        None => {
            ctx.db.insert(MeetingNotes { room, date, page }).await?;
        }
    }
    if require_room(&ctx.db, room, user, Perm::SEND).await.is_ok() {
        let title = title.replace(['[', ']'], "");
        crate::messages::send(
            ctx,
            room,
            format!("Started meeting notes: [{title}](/s/{space}/p/{page})"),
            None,
            None,
        )
        .await?;
    }
    Ok(MeetingNotesPage {
        page,
        created: true,
    })
}

/// The task's description page, made on first use. It carries the task's title so search and mentions
/// name it; `retitle_description` keeps that in step.
pub async fn description(ctx: &MutationCtx, t: &Doc<Task>, user: Id<User>) -> Result<Id<Page>> {
    if let Some(page) = t.page
        && ctx.db.get(page).await?.is_some()
    {
        return Ok(page);
    }
    let title = valid_title(&t.title.chars().take(120).collect::<String>())?;
    let page = ctx
        .db
        .insert(Page {
            space: t.space,
            parent: None,
            // Ranks order tree siblings, and this page has none.
            rank: between(None, None).ok_or_else(|| user_error("stale_rank", "Try again"))?,
            room: None,
            title: title.clone(),
            icon: None,
            cover: None,
            created_by: user,
            archived: false,
            task: Some(t.id),
        })
        .await?;
    if !title.is_empty() {
        crate::docs::retitle(ctx, page, t.space, &title).await?;
    }
    ctx.db.patch(t.id, json!({ "page": page })).await?;
    Ok(page)
}

/// A task was renamed: its description page follows.
pub async fn retitle_description(ctx: &MutationCtx, t: &Doc<Task>, title: &str) -> Result<()> {
    let Some(p) = t.page else { return Ok(()) };
    let Some(p) = ctx.db.get(p).await? else {
        return Ok(());
    };
    let title = valid_title(&title.chars().take(120).collect::<String>())?;
    if title != p.title {
        crate::docs::retitle(ctx, p.id, p.space, &title).await?;
        ctx.db.patch(p.id, json!({ "title": title })).await?;
    }
    Ok(())
}
