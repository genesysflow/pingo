//! Saved views of a board: a layout (board or list), a grouping, and a filter. The client filters the
//! board's column feeds it already has, so a view adds no query of its own and no new read path.
//!
//! A view is personal (only its owner sees it; `EDIT_WORK` is enough) or shared with everyone who can read
//! the board (the board's creator or `MANAGE_WORK`, like the board's own settings).
// `by_board_owner_rank` covers an `Option` column, and the generated index type trips this lint.
#![allow(clippy::type_complexity)]
use crate::boards::{Board, require_board, require_manage};
use crate::model::*;
use crate::rank::between;
use crate::tasks::Priority;
use rxferrix::auth::User;
use rxferrix::prelude::*;

#[object]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ViewLayout {
    Board,
    List,
}

#[object]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ViewGroup {
    Status,
    Assignee,
    Priority,
}

#[table(name = "task_views")]
#[index(by_board_owner_rank = [board, owner, rank])]
pub struct TaskView {
    pub board: Id<Board>,
    /// `None`: shared with everyone who can read the board.
    pub owner: Option<Id<User>>,
    pub name: String,
    pub layout: ViewLayout,
    pub group: ViewGroup,
    /// Only tasks assigned to whoever is looking ("My tasks" works as a shared view).
    pub mine: bool,
    pub assignee: Option<Id<User>>,
    /// Any of these; empty = any priority.
    pub priorities: Vec<Priority>,
    pub label: Option<String>,
    pub rank: String,
    pub created_by: Id<User>,
}

#[object]
#[derive(Clone, Debug)]
pub struct ViewInfo {
    #[serde(rename = "_id")]
    pub id: Id<TaskView>,
    pub board: Id<Board>,
    pub name: String,
    pub shared: bool,
    pub layout: ViewLayout,
    pub group: ViewGroup,
    pub mine: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub assignee: Option<Id<User>>,
    pub priorities: Vec<Priority>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub label: Option<String>,
    /// May rename, change or remove it: its owner, or for a shared view, whoever manages the board.
    pub can_edit: bool,
}

/// Shared views per board, and personal views per board and person: plenty for tabs.
const MAX_VIEWS: usize = 50;

fn info(v: &Doc<TaskView>, can_edit: bool) -> ViewInfo {
    ViewInfo {
        id: v.id,
        board: v.board,
        name: v.name.clone(),
        shared: v.owner.is_none(),
        layout: v.layout,
        group: v.group,
        mine: v.mine,
        assignee: v.assignee,
        priorities: v.priorities.clone(),
        label: v.label.clone(),
        can_edit,
    }
}

/// Shared views, then the caller's own: two narrow reads, so someone else saving a personal view doesn't
/// rerun this list.
async fn visible(
    db: &rxferrix::QueryDb,
    board: Id<Board>,
    user: Id<User>,
) -> Result<Vec<Doc<TaskView>>> {
    let mut out = Vec::new();
    for owner in [None, Some(user)] {
        out.extend(
            db.query::<TaskView>()
                .with_index(TaskView::by_board_owner_rank, |q| {
                    q.eq(TaskView::board, board).eq(TaskView::owner, owner)
                })
                .take(MAX_VIEWS)
                .await?,
        );
    }
    Ok(out)
}

/// Views of a board in tab order: the shared ones, then the caller's own.
#[query]
pub async fn list(ctx: &QueryCtx, board: Id<Board>) -> Result<Vec<ViewInfo>> {
    let user = ctx.auth.require_user()?;
    let (b, perms) = require_board(&ctx.db, board, user, Perm::VIEW).await?;
    let manages = perms.contains(Perm::EDIT_WORK)
        && (b.created_by == user || perms.contains(Perm::MANAGE_WORK));
    Ok(visible(&ctx.db, board, user)
        .await?
        .iter()
        .map(|v| info(v, v.owner.map_or(manages, |o| o == user)))
        .collect())
}

/// Creates a view (`view` empty) or replaces one. `shared` needs the board's creator or `MANAGE_WORK`.
#[allow(clippy::too_many_arguments)]
#[mutation]
pub async fn save(
    ctx: &MutationCtx,
    board: Id<Board>,
    view: Option<Id<TaskView>>,
    name: String,
    shared: bool,
    layout: ViewLayout,
    group: ViewGroup,
    mine: bool,
    assignee: Option<Id<User>>,
    priorities: Vec<Priority>,
    label: Option<String>,
) -> Result<Id<TaskView>> {
    let user = ctx.auth.require_user()?;
    let (b, _) = require_board(&ctx.db, board, user, Perm::EDIT_WORK).await?;
    let name = name.split_whitespace().collect::<Vec<_>>().join(" ");
    if name.is_empty() || name.chars().count() > 40 {
        return Err(user_error(
            "invalid_name",
            "View names have 1–40 characters",
        ));
    }
    let label = label
        .map(|l| l.trim().trim_start_matches('#').to_lowercase())
        .filter(|l| !l.is_empty());
    if label.as_ref().is_some_and(|l| l.chars().count() > 40) {
        return Err(user_error("too_large", "Labels have up to 40 characters"));
    }
    let mut unique: Vec<Priority> = Vec::new();
    for p in priorities {
        if !unique.contains(&p) {
            unique.push(p);
        }
    }
    let priorities = unique;
    if let Some(a) = assignee {
        require_perm(&ctx.db, b.space, a, Perm::VIEW)
            .await
            .map_err(|_| user_error("invalid_assignee", "Pick someone in this space"))?;
    }
    let owner = if shared { None } else { Some(user) };
    if shared {
        require_manage(&ctx.db, board, user).await?;
    }
    let fields = |rank: String| TaskView {
        board,
        owner,
        name: name.clone(),
        layout,
        group,
        mine,
        assignee,
        priorities: priorities.clone(),
        label: label.clone(),
        rank,
        created_by: user,
    };
    match view {
        Some(id) => {
            let old = ctx
                .db
                .get(id)
                .await?
                .filter(|v| v.board == board)
                .ok_or_else(|| user_error("not_found", "That view no longer exists"))?;
            can_change(&ctx.db, &old, user).await?;
            ctx.db.replace(id, fields(old.rank.clone())).await?;
            Ok(id)
        }
        None => {
            let all = visible(&ctx.db, board, user).await?;
            if all.iter().filter(|v| v.owner == owner).count() >= MAX_VIEWS {
                return Err(user_error("too_large", "A board has at most 50 views"));
            }
            let last = all
                .iter()
                .filter(|v| v.owner == owner)
                .map(|v| v.rank.as_str())
                .max();
            let rank = between(last, None).ok_or_else(|| user_error("stale_rank", "Try again"))?;
            Ok(ctx.db.insert(fields(rank)).await?)
        }
    }
}

#[mutation]
pub async fn remove(ctx: &MutationCtx, view: Id<TaskView>) -> Result<()> {
    let user = ctx.auth.require_user()?;
    let Some(v) = ctx.db.get(view).await? else {
        return Ok(());
    };
    require_board(&ctx.db, v.board, user, Perm::EDIT_WORK).await?;
    can_change(&ctx.db, &v, user).await?;
    ctx.db.delete(view).await?;
    Ok(())
}

async fn can_change(db: &rxferrix::QueryDb, v: &Doc<TaskView>, user: Id<User>) -> Result<()> {
    match v.owner {
        Some(o) if o == user => Ok(()),
        Some(_) => Err(user_error("not_found", "That view no longer exists")),
        None => require_manage(db, v.board, user).await.map(|_| ()),
    }
}
