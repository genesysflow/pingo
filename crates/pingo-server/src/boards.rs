//! Boards and their columns. A space has any number of boards; each may show up in one room's Board tab.
//!
//! Access is decided per board, not per task: a board homed in a private room is readable only by people
//! who can open that room, and every task on it follows. So columns and counts never need per-card checks.
use crate::model::*;
use crate::rank::between;
use crate::tasks::Task;
use rxferrix::QueryDb;
use rxferrix::auth::User;
use rxferrix::prelude::*;
use serde_json::Value;
use std::collections::HashMap;

/// Drives "done" semantics, moves between boards, and My work.
#[object]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum StatusCategory {
    Todo,
    Doing,
    Done,
    Canceled,
}
impl StatusCategory {
    pub fn closed(self) -> bool {
        matches!(self, Self::Done | Self::Canceled)
    }
}

#[table(name = "boards")]
#[index(by_space_rank = [space, archived, rank])]
#[index(by_room = [room])]
pub struct Board {
    pub space: Id<Space>,
    pub name: String,
    pub icon: String,
    /// Shows in this room's Board tab, and takes its access when the room is private.
    pub room: Option<Id<Room>>,
    /// Where new tasks land when the creator doesn't pick a column.
    pub intake: Option<Id<TaskStatus>>,
    pub rank: String,
    pub created_by: Id<User>,
    pub archived: bool,
}

/// A board column.
#[table(name = "task_statuses")]
#[index(by_board_rank = [board, rank])]
pub struct TaskStatus {
    pub board: Id<Board>,
    pub name: String,
    pub category: StatusCategory,
    pub rank: String,
}

#[object]
#[derive(Clone, Debug)]
pub struct ColumnInfo {
    #[serde(rename = "_id")]
    pub id: Id<TaskStatus>,
    pub name: String,
    pub category: StatusCategory,
    pub rank: String,
}

#[object]
#[derive(Clone, Debug)]
pub struct BoardSummary {
    #[serde(rename = "_id")]
    pub id: Id<Board>,
    pub space: Id<Space>,
    pub name: String,
    pub icon: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub room: Option<Id<Room>>,
    pub rank: String,
}

#[object]
#[derive(Clone, Debug)]
pub struct BoardInfo {
    #[serde(flatten)]
    pub board: BoardSummary,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub intake: Option<Id<TaskStatus>>,
    pub columns: Vec<ColumnInfo>,
    /// The board's creator, or `MANAGE_WORK`: may rename it, change its columns, or remove it.
    pub can_manage: bool,
    pub can_edit: bool,
}

const MAX_BOARDS: usize = 200;
const MAX_COLUMNS: usize = 20;

fn summary(b: &Doc<Board>) -> BoardSummary {
    BoardSummary {
        id: b.id,
        space: b.space,
        name: b.name.clone(),
        icon: b.icon.clone(),
        room: b.room,
        rank: b.rank.clone(),
    }
}

pub fn valid_board_name(name: &str) -> Result<String> {
    let name = name.trim();
    if name.chars().count() > 60 || name.chars().any(char::is_control) {
        return Err(user_error(
            "invalid_name",
            "Board names have up to 60 characters",
        ));
    }
    Ok(if name.is_empty() {
        "Untitled board".into()
    } else {
        name.into()
    })
}
fn valid_icon(icon: &str) -> Result<String> {
    let icon = icon.trim();
    if icon.is_empty() || icon.chars().count() > 8 || icon.chars().any(char::is_control) {
        return Err(user_error("invalid_name", "Pick one emoji as the icon"));
    }
    Ok(icon.into())
}

/// Whether `user` may read a board homed in `room`. Fails closed if the room is gone: deleting a room
/// unhomes or archives its boards in the same mutation, so a dangling home means that was missed.
pub async fn room_allows(db: &QueryDb, room: Option<Id<Room>>, user: Id<User>) -> Result<bool> {
    let Some(room) = room else { return Ok(true) };
    match db.get(room).await? {
        Some(r) if r.private => Ok(require_room(db, room, user, Perm::VIEW).await.is_ok()),
        Some(_) => Ok(true),
        None => Ok(false),
    }
}

/// The board and the user's space permissions, if they may read it with `needed`.
pub async fn require_board(
    db: &QueryDb,
    board: Id<Board>,
    user: Id<User>,
    needed: Perm,
) -> Result<(Doc<Board>, Perm)> {
    let b = db
        .get(board)
        .await?
        .filter(|b| !b.archived)
        .ok_or_else(|| user_error("not_found", "Board no longer exists"))?;
    let perms = require_perm(db, b.space, user, needed | Perm::VIEW).await?;
    if !room_allows(db, b.room, user).await? {
        return Err(user_error("forbidden", "This board is private"));
    }
    Ok((b, perms))
}

/// Renaming, re-homing, columns and removal: the creator or `MANAGE_WORK`.
pub async fn require_manage(db: &QueryDb, board: Id<Board>, user: Id<User>) -> Result<Doc<Board>> {
    let (b, perms) = require_board(db, board, user, Perm::EDIT_WORK).await?;
    if b.created_by != user && !perms.contains(Perm::MANAGE_WORK) {
        return Err(user_error(
            "forbidden",
            "Only the board's creator or a work manager can change it",
        ));
    }
    Ok(b)
}

/// Read access per board, remembered across a list of tasks from many boards.
#[derive(Default)]
pub struct Readable(HashMap<Id<Board>, Option<Doc<Board>>>);
impl Readable {
    pub async fn board(
        &mut self,
        db: &QueryDb,
        board: Id<Board>,
        user: Id<User>,
    ) -> Result<Option<Doc<Board>>> {
        if let Some(b) = self.0.get(&board) {
            return Ok(b.clone());
        }
        let b = require_board(db, board, user, Perm::VIEW)
            .await
            .ok()
            .map(|(b, _)| b);
        self.0.insert(board, b.clone());
        Ok(b)
    }
}

pub async fn columns(db: &QueryDb, board: Id<Board>) -> Result<Vec<Doc<TaskStatus>>> {
    db.query::<TaskStatus>()
        .with_index(TaskStatus::by_board_rank, |q| {
            q.eq(TaskStatus::board, board)
        })
        .take(MAX_COLUMNS)
        .await
}
pub async fn column(db: &QueryDb, status: Id<TaskStatus>) -> Result<Doc<TaskStatus>> {
    db.get(status)
        .await?
        .ok_or_else(|| user_error("not_found", "Column no longer exists"))
}

fn column_info(c: &Doc<TaskStatus>) -> ColumnInfo {
    ColumnInfo {
        id: c.id,
        name: c.name.clone(),
        category: c.category,
        rank: c.rank.clone(),
    }
}

/// Boards the user can read, in sidebar order.
#[query]
pub async fn list(ctx: &QueryCtx, space: Id<Space>) -> Result<Vec<BoardSummary>> {
    let user = ctx.auth.require_user()?;
    require_perm(&ctx.db, space, user, Perm::VIEW).await?;
    let rows = ctx
        .db
        .query::<Board>()
        .with_index(Board::by_space_rank, |q| {
            q.eq(Board::space, space).eq(Board::archived, false)
        })
        .take(MAX_BOARDS)
        .await?;
    let mut rooms: HashMap<Id<Room>, bool> = HashMap::new();
    let mut out = Vec::new();
    for b in rows {
        let ok = match b.room {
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
            out.push(summary(&b));
        }
    }
    Ok(out)
}

#[query]
pub async fn get(ctx: &QueryCtx, board: Id<Board>) -> Result<BoardInfo> {
    let user = ctx.auth.require_user()?;
    let (b, perms) = require_board(&ctx.db, board, user, Perm::VIEW).await?;
    Ok(BoardInfo {
        board: summary(&b),
        intake: b.intake,
        columns: columns(&ctx.db, board)
            .await?
            .iter()
            .map(column_info)
            .collect(),
        can_manage: b.created_by == user || perms.contains(Perm::MANAGE_WORK),
        can_edit: perms.contains(Perm::EDIT_WORK),
    })
}

/// New boards get To do · In progress · Done, with To do as the intake.
#[mutation]
pub async fn create(
    ctx: &MutationCtx,
    space: Id<Space>,
    name: String,
    icon: Option<String>,
    room: Option<Id<Room>>,
) -> Result<Id<Board>> {
    let user = ctx.auth.require_user()?;
    require_perm(&ctx.db, space, user, Perm::EDIT_WORK).await?;
    if let Some(room) = room {
        check_home(&ctx.db, space, room, user).await?;
    }
    rate_limit(ctx, user, "board", 20).await?;
    let last = ctx
        .db
        .query::<Board>()
        .with_index(Board::by_space_rank, |q| {
            q.eq(Board::space, space).eq(Board::archived, false)
        })
        .order(Order::Desc)
        .first()
        .await?;
    let id = ctx
        .db
        .insert(Board {
            space,
            name: valid_board_name(&name)?,
            icon: valid_icon(icon.as_deref().unwrap_or("📋"))?,
            room,
            intake: None,
            rank: between(last.as_ref().map(|b| b.rank.as_str()), None)
                .ok_or_else(|| user_error("stale_rank", "Try again"))?,
            created_by: user,
            archived: false,
        })
        .await?;
    let mut rank = None::<String>;
    let mut intake = None;
    for (name, category) in [
        ("To do", StatusCategory::Todo),
        ("In progress", StatusCategory::Doing),
        ("Done", StatusCategory::Done),
    ] {
        let r = between(rank.as_deref(), None).expect("append");
        let status = ctx
            .db
            .insert(TaskStatus {
                board: id,
                name: name.into(),
                category,
                rank: r.clone(),
            })
            .await?;
        intake.get_or_insert(status);
        rank = Some(r);
    }
    ctx.db.patch(id, json!({ "intake": intake })).await?;
    Ok(id)
}

/// A home room must be a readable room of the same space.
pub async fn check_home(
    db: &QueryDb,
    space: Id<Space>,
    room: Id<Room>,
    user: Id<User>,
) -> Result<()> {
    let (r, _) = require_room(db, room, user, Perm::VIEW).await?;
    if r.space != Some(space) {
        return Err(user_error("not_found", "That room isn't in this space"));
    }
    Ok(())
}

#[mutation]
pub async fn update(
    ctx: &MutationCtx,
    board: Id<Board>,
    name: Option<String>,
    icon: Option<String>,
    intake: Option<Id<TaskStatus>>,
) -> Result<()> {
    let user = ctx.auth.require_user()?;
    let b = require_manage(&ctx.db, board, user).await?;
    let mut patch = serde_json::Map::new();
    if let Some(name) = name {
        let name = valid_board_name(&name)?;
        if name != b.name {
            patch.insert("name".into(), json!(name));
        }
    }
    if let Some(icon) = icon {
        let icon = valid_icon(&icon)?;
        if icon != b.icon {
            patch.insert("icon".into(), json!(icon));
        }
    }
    if let Some(intake) = intake {
        if column(&ctx.db, intake).await?.board != board {
            return Err(user_error("not_found", "That column isn't on this board"));
        }
        if b.intake != Some(intake) {
            patch.insert("intake".into(), json!(intake));
        }
    }
    if !patch.is_empty() {
        ctx.db.patch(board, Value::Object(patch)).await?;
    }
    Ok(())
}

/// Shows the board in `room`'s Board tab, or nowhere (`None`). The board then takes the room's access.
#[mutation]
#[allow(non_snake_case)]
pub async fn setRoom(ctx: &MutationCtx, board: Id<Board>, room: Option<Id<Room>>) -> Result<()> {
    let user = ctx.auth.require_user()?;
    let b = require_manage(&ctx.db, board, user).await?;
    if let Some(room) = room {
        check_home(&ctx.db, b.space, room, user).await?;
    }
    if b.room != room {
        ctx.db.patch(board, json!({ "room": room })).await?;
    }
    Ok(())
}

/// Moves a board in the sidebar, between its new neighbours' ranks.
#[mutation]
pub async fn reorder(
    ctx: &MutationCtx,
    board: Id<Board>,
    before: Option<String>,
    after: Option<String>,
) -> Result<String> {
    let user = ctx.auth.require_user()?;
    require_board(&ctx.db, board, user, Perm::EDIT_WORK).await?;
    let rank = between(before.as_deref(), after.as_deref())
        .ok_or_else(|| user_error("stale_rank", "The list changed; try again"))?;
    ctx.db.patch(board, json!({ "rank": rank })).await?;
    Ok(rank)
}

/// Archives the board. Its tasks keep their keys, and links to them say the board is gone.
#[mutation]
pub async fn remove(ctx: &MutationCtx, board: Id<Board>) -> Result<()> {
    let user = ctx.auth.require_user()?;
    require_manage(&ctx.db, board, user).await?;
    ctx.db.patch(board, json!({ "archived": true })).await?;
    Ok(())
}

fn valid_column_name(name: &str) -> Result<String> {
    let name = name.trim();
    if name.is_empty() || name.chars().count() > 32 || name.chars().any(char::is_control) {
        return Err(user_error(
            "invalid_name",
            "Column names have 1–32 characters",
        ));
    }
    Ok(name.into())
}

/// Adds a column at the end, or between `before` and `after` ranks.
#[mutation]
#[allow(non_snake_case)]
pub async fn addColumn(
    ctx: &MutationCtx,
    board: Id<Board>,
    name: String,
    category: Option<StatusCategory>,
) -> Result<Id<TaskStatus>> {
    let user = ctx.auth.require_user()?;
    require_manage(&ctx.db, board, user).await?;
    let existing = columns(&ctx.db, board).await?;
    if existing.len() >= MAX_COLUMNS {
        return Err(user_error("too_large", "A board has at most 20 columns"));
    }
    // New columns go before the first closed one, so Done stays last.
    let at = existing
        .iter()
        .position(|c| c.category.closed())
        .unwrap_or(existing.len());
    let rank = between(
        at.checked_sub(1).map(|i| existing[i].rank.as_str()),
        existing.get(at).map(|c| c.rank.as_str()),
    )
    .ok_or_else(|| user_error("stale_rank", "Try again"))?;
    ctx.db
        .insert(TaskStatus {
            board,
            name: valid_column_name(&name)?,
            category: category.unwrap_or(StatusCategory::Doing),
            rank,
        })
        .await
}

#[mutation]
#[allow(non_snake_case)]
pub async fn updateColumn(
    ctx: &MutationCtx,
    status: Id<TaskStatus>,
    name: Option<String>,
    category: Option<StatusCategory>,
    before: Option<String>,
    after: Option<String>,
) -> Result<()> {
    let user = ctx.auth.require_user()?;
    let c = column(&ctx.db, status).await?;
    require_manage(&ctx.db, c.board, user).await?;
    let mut patch = serde_json::Map::new();
    if let Some(name) = name {
        let name = valid_column_name(&name)?;
        if name != c.name {
            patch.insert("name".into(), json!(name));
        }
    }
    if let Some(category) = category
        && category != c.category
    {
        if category.closed() != c.category.closed() {
            return Err(user_error(
                "invalid_name",
                "Move the tasks out first: a column can't switch between open and closed",
            ));
        }
        patch.insert("category".into(), json!(category));
    }
    if before.is_some() || after.is_some() {
        let rank = between(before.as_deref(), after.as_deref())
            .ok_or_else(|| user_error("stale_rank", "The board changed; try again"))?;
        patch.insert("rank".into(), json!(rank));
    }
    if !patch.is_empty() {
        ctx.db.patch(status, Value::Object(patch)).await?;
    }
    Ok(())
}

/// Removes an empty column. Archived tasks that still point at it move to the board's intake.
#[mutation]
#[allow(non_snake_case)]
pub async fn removeColumn(ctx: &MutationCtx, status: Id<TaskStatus>) -> Result<()> {
    let user = ctx.auth.require_user()?;
    let c = column(&ctx.db, status).await?;
    let b = require_manage(&ctx.db, c.board, user).await?;
    if crate::tasks::count(&ctx.db, c.board, status, false).await? > 0 {
        return Err(user_error(
            "not_empty",
            "Move the tasks out of this column first",
        ));
    }
    let rest: Vec<_> = columns(&ctx.db, c.board)
        .await?
        .into_iter()
        .filter(|x| x.id != status)
        .collect();
    let Some(fallback) = rest
        .iter()
        .find(|x| Some(x.id) == b.intake)
        .or_else(|| rest.iter().find(|x| x.category == StatusCategory::Todo))
        .or(rest.first())
    else {
        return Err(user_error("not_empty", "A board needs at least one column"));
    };
    let archived = ctx
        .db
        .query::<Task>()
        .with_index(Task::by_board_status_rank, |q| {
            q.eq(Task::board, c.board)
                .eq(Task::archived, true)
                .eq(Task::status, status)
        })
        .take(500)
        .await?;
    if archived.len() == 500 {
        return Err(user_error(
            "too_large",
            "This column has too many archived tasks to remove",
        ));
    }
    for t in archived {
        // `doneAt` follows the column, or a task restored later would sit in an open one and count as done.
        let done_at = fallback
            .category
            .closed()
            .then(|| t.done_at.unwrap_or_else(|| ctx.now()));
        ctx.db
            .patch(t.id, json!({ "status": fallback.id, "doneAt": done_at }))
            .await?;
    }
    if b.intake == Some(status) {
        let intake = rest
            .iter()
            .find(|x| x.category == StatusCategory::Todo)
            .unwrap_or(fallback);
        ctx.db.patch(b.id, json!({ "intake": intake.id })).await?;
    }
    ctx.db.delete(status).await?;
    Ok(())
}

/// When a room is deleted, its boards stay in the space, homed nowhere. Boards of a private room are
/// archived instead: unhoming them would show them to the whole space.
pub async fn unhome(ctx: &MutationCtx, room: &Doc<Room>) -> Result<()> {
    let homed = ctx
        .db
        .query::<Board>()
        .with_index(Board::by_room, |q| q.eq(Board::room, Some(room.id)))
        .take(MAX_BOARDS)
        .await?;
    for b in homed {
        let patch = if room.private {
            json!({ "archived": true })
        } else {
            json!({ "room": None::<Id<Room>> })
        };
        ctx.db.patch(b.id, patch).await?;
    }
    Ok(())
}
