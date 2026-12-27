//! Tasks: small rows on a board, ordered by fractional rank within a column.
//!
//! The board reads one subscription per column, so a move reruns only the two columns it touches.
use crate::boards::{self, Board, Readable, StatusCategory, TaskStatus, require_board};
use crate::model::*;
use crate::notices::{self, NoticeKind, Subject};
use crate::rank::between;
use crate::refs::{TaskLink, task_link};
use rxferrix::QueryDb;
use rxferrix::auth::User;
use rxferrix::prelude::*;
use serde_json::Value;

#[object]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Priority {
    None,
    Low,
    Medium,
    High,
    Urgent,
}

/// Per-space key prefix. Every card read depends on it, so it changes only when someone renames the
/// prefix, never per task.
#[table(name = "task_settings")]
#[index(by_space = [space])]
pub struct TaskSettings {
    pub space: Id<Space>,
    pub prefix: String,
}

/// Per-space task number counter, written on every creation. Its own table, read only by `create`,
/// so a new task doesn't rerun every open column in the space.
#[table(name = "task_counters")]
#[index(by_space = [space])]
pub struct TaskCounter {
    pub space: Id<Space>,
    pub next_number: u32,
}

#[table(name = "tasks")]
#[index(by_space_number = [space, number])]
#[index(by_board_status_rank = [board, archived, status, rank])]
#[index(by_parent = [parent])]
#[index(by_source_message = [source_message])]
#[search_index(search_title, search = title, filter = [space])]
#[aggregate(tasks_per_status, group = [board, archived, status])]
pub struct Task {
    pub space: Id<Space>,
    pub board: Id<Board>,
    pub number: u32,
    pub title: String,
    pub status: Id<TaskStatus>,
    pub rank: String,
    /// Set on entering a closed (Done or Canceled) column.
    pub done_at: Option<f64>,
    pub parent: Option<Id<Task>>,
    pub priority: Priority,
    pub due: Option<f64>,
    pub labels: Vec<String>,
    pub assignees: Vec<Id<User>>,
    pub created_by: Id<User>,
    pub source_message: Option<Id<Message>>,
    /// Comments: a hidden discussion room, created on the first `tasks.discussion` call.
    pub discussion: Option<Id<Room>>,
    pub archived: bool,
    /// The description: a page kept out of the tree, created on the first `tasks.description` call.
    pub page: Option<Id<crate::pages::Page>>,
    /// Linked pull requests, summed up for the card (`github.rs` keeps it current).
    pub github: Option<crate::github::TaskGithub>,
    /// Open tasks this one waits for; `None` = none. Kept here (`sync_blockers`) so a column doesn't read
    /// every card's dependencies.
    pub blockers: Option<u32>,
    /// Its subtasks, summed up for the card (`sync_progress`); `None` = no subtasks.
    pub progress: Option<TaskProgress>,
}

/// How many of a task's subtasks are closed. Archived ones don't count.
#[object]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct TaskProgress {
    pub done: u32,
    pub total: u32,
}

/// `task` can't start until `blocker` closes. Shown, not enforced: people know when a rule doesn't fit, and
/// GitHub moves tasks on its own.
#[table(name = "task_deps")]
#[index(by_task = [task, blocker])]
#[index(by_blocker = [blocker])]
pub struct TaskDep {
    pub task: Id<Task>,
    pub blocker: Id<Task>,
}

/// Join table: `Vec` fields can't be indexed. Powers My work.
#[table(name = "task_assignees")]
#[index(by_user_open = [user, open])]
#[index(by_task = [task])]
pub struct TaskAssignee {
    pub task: Id<Task>,
    pub user: Id<User>,
    pub space: Id<Space>,
    /// Not archived and not in a closed column.
    pub open: bool,
}

/// History for the activity log. Append-only; the board never reads it.
#[table(name = "task_events")]
#[index(by_task = [task])]
pub struct TaskEvent {
    pub task: Id<Task>,
    /// `None` for what an integration did (GitHub moving a task), not a person.
    pub actor: Option<Id<User>>,
    pub kind: String,
    pub detail: String,
}

/// Flat, so an optimistic update can move it between columns locally.
#[object]
#[derive(Clone, Debug)]
pub struct TaskCard {
    #[serde(rename = "_id")]
    pub id: Id<Task>,
    pub key: String,
    pub number: u32,
    pub board: Id<Board>,
    pub status: Id<TaskStatus>,
    pub rank: String,
    pub title: String,
    pub priority: Priority,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub due: Option<f64>,
    pub labels: Vec<String>,
    pub assignees: Vec<Id<User>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub done_at: Option<f64>,
    /// Messages in the task's discussion; board columns and `tasks.get` fill it (0 elsewhere).
    pub comments: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub github: Option<crate::github::TaskGithub>,
    /// Open tasks it waits for; absent when nothing holds it up.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub blockers: Option<u32>,
    /// Absent without subtasks.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub progress: Option<TaskProgress>,
    /// The task this one is a subtask of.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub parent: Option<Id<Task>>,
}

#[object]
#[derive(Clone, Debug)]
pub struct ColumnCards {
    pub status: Id<TaskStatus>,
    pub cards: Vec<TaskCard>,
    /// Every card in the column, including the ones past `cards`.
    pub count: u32,
}

#[object]
#[derive(Clone, Debug)]
pub struct TaskEventView {
    /// Absent when an integration did it (GitHub).
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub actor: Option<Id<User>>,
    pub kind: String,
    pub detail: String,
    pub at: f64,
}

#[object]
#[derive(Clone, Debug)]
pub struct TaskDetail {
    #[serde(flatten)]
    pub card: TaskCard,
    pub space: Id<Space>,
    pub board_name: String,
    pub board_icon: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub board_room: Option<Id<Room>>,
    pub status_name: String,
    pub category: StatusCategory,
    pub created_by: Id<User>,
    pub created_at: f64,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub source_message: Option<Id<Message>>,
    pub archived: bool,
    pub can_edit: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub discussion: Option<Id<Room>>,
    /// The description page, once someone started one.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub page: Option<Id<crate::pages::Page>>,
    /// Newest first, at most 20.
    pub events: Vec<TaskEventView>,
    /// Tasks this one waits for, closed ones included; archived ones are left out of all three lists, and
    /// ones on boards the reader can't open come back `private`. Optional because a desktop app may meet a
    /// server from before them, and hides the sections then.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub blocked_by: Option<Vec<TaskLink>>,
    /// Tasks waiting for this one.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub blocks: Option<Vec<TaskLink>>,
    /// Oldest first.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub subtasks: Option<Vec<TaskLink>>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub parent_task: Option<TaskLink>,
}

/// A task in My work or search results: the card plus where it lives.
#[object]
#[derive(Clone, Debug)]
pub struct TaskHit {
    #[serde(flatten)]
    pub card: TaskCard,
    pub space: Id<Space>,
    pub board_name: String,
    pub board_icon: String,
    pub status_name: String,
    pub category: StatusCategory,
}

#[object]
#[derive(Clone, Debug)]
pub struct Created {
    pub id: Id<Task>,
    pub key: String,
}

/// Cards a column query returns unless asked for more, and the most it ever does: the board asks for more as
/// someone scrolls, so an update normally resends a short column.
const COLUMN_TAKE: u32 = 200;
const COLUMN_MAX: u32 = 1000;
const MAX_LABELS: usize = 10;
const MAX_ASSIGNEES: usize = 10;
/// Tasks one task may wait for, and tasks that may wait for it: closing a task updates each of the latter.
const MAX_DEPS: usize = 30;
const MAX_SUBTASKS: usize = 100;
/// Tasks the loop check visits before giving up.
const MAX_CHAIN: usize = 1000;

pub async fn prefix(db: &QueryDb, space: Id<Space>) -> Result<String> {
    Ok(settings(db, space)
        .await?
        .map_or_else(|| "T".into(), |s| s.prefix.clone()))
}
async fn settings(db: &QueryDb, space: Id<Space>) -> Result<Option<Doc<TaskSettings>>> {
    db.query::<TaskSettings>()
        .with_index(TaskSettings::by_space, |q| q.eq(TaskSettings::space, space))
        .first()
        .await
}
/// "Fieldwork" → "FW", "Open garden" → "OG", "pingo" → "PIN".
fn default_prefix(space_name: &str) -> String {
    let words: Vec<&str> = space_name
        .split(|c: char| !c.is_alphanumeric())
        .filter(|w| !w.is_empty())
        .collect();
    let p: String = if words.len() > 1 {
        words
            .iter()
            .filter_map(|w| w.chars().next())
            .take(4)
            .collect()
    } else {
        let w = words.first().copied().unwrap_or("T");
        // A camel-cased single word keeps its capitals: "FieldWork" → "FW".
        let caps: String = w.chars().filter(|c| c.is_uppercase()).collect();
        if caps.chars().count() > 1 {
            caps
        } else {
            w.chars().take(3).collect()
        }
    };
    let p: String = p
        .to_uppercase()
        .chars()
        .filter(char::is_ascii_alphanumeric)
        .take(4)
        .collect();
    if p.is_empty() { "T".into() } else { p }
}

fn card(t: &Doc<Task>, prefix: &str) -> TaskCard {
    TaskCard {
        id: t.id,
        key: format!("{prefix}-{}", t.number),
        number: t.number,
        board: t.board,
        status: t.status,
        rank: t.rank.clone(),
        title: t.title.clone(),
        priority: t.priority,
        due: t.due,
        labels: t.labels.clone(),
        assignees: t.assignees.clone(),
        done_at: t.done_at,
        comments: 0,
        github: t.github.clone(),
        blockers: t.blockers,
        progress: t.progress,
        parent: t.parent,
    }
}

/// One O(1) aggregate read per card that has a discussion, so a comment only reruns its card's column.
async fn comment_count(db: &QueryDb, discussion: Option<Id<Room>>) -> Result<u64> {
    Ok(match discussion {
        Some(room) => {
            db.aggregate(Message::messages_per_room)
                .get(|q| q.eq(Message::room, room))
                .await?
                .count
        }
        None => 0,
    })
}

fn valid_title(title: &str) -> Result<String> {
    let title = title.split_whitespace().collect::<Vec<_>>().join(" ");
    if title.is_empty() || title.chars().count() > 200 {
        return Err(user_error(
            "invalid_title",
            "Task titles have 1–200 characters",
        ));
    }
    Ok(title)
}
fn valid_labels(labels: Vec<String>) -> Result<Vec<String>> {
    let mut out: Vec<String> = Vec::new();
    for l in labels {
        let l = l.trim().trim_start_matches('#').to_lowercase();
        if l.is_empty() || out.contains(&l) {
            continue;
        }
        if l.chars().count() > 24 || l.chars().any(char::is_control) {
            return Err(user_error(
                "invalid_name",
                "Labels have up to 24 characters",
            ));
        }
        out.push(l);
    }
    if out.len() > MAX_LABELS {
        return Err(user_error("too_large", "A task has at most 10 labels"));
    }
    Ok(out)
}

/// The space's task with that number (`FW-12` is 12), archived or not.
pub async fn by_number(db: &QueryDb, space: Id<Space>, number: u32) -> Result<Option<Doc<Task>>> {
    db.query::<Task>()
        .with_index(Task::by_space_number, |q| {
            q.eq(Task::space, space).eq(Task::number, number)
        })
        .first()
        .await
}

pub async fn get_task(db: &QueryDb, task: Id<Task>) -> Result<Doc<Task>> {
    db.get(task)
        .await?
        .ok_or_else(|| user_error("not_found", "Task no longer exists"))
}

/// The task, its board and the user's permissions, if they may read it with `needed`.
pub async fn require_task(
    db: &QueryDb,
    task: Id<Task>,
    user: Id<User>,
    needed: Perm,
) -> Result<(Doc<Task>, Doc<Board>, Perm)> {
    let t = get_task(db, task).await?;
    let (b, perms) = require_board(db, t.board, user, needed).await?;
    Ok((t, b, perms))
}

/// Cards in a column, open or archived.
pub async fn count(
    db: &QueryDb,
    board: Id<Board>,
    status: Id<TaskStatus>,
    archived: bool,
) -> Result<u32> {
    Ok(db
        .aggregate(Task::tasks_per_status)
        .get(|g| {
            g.eq(Task::board, board)
                .eq(Task::archived, archived)
                .eq(Task::status, status)
        })
        .await?
        .count as u32)
}

async fn last_rank(
    db: &QueryDb,
    board: Id<Board>,
    status: Id<TaskStatus>,
) -> Result<Option<String>> {
    Ok(db
        .query::<Task>()
        .with_index(Task::by_board_status_rank, |q| {
            q.eq(Task::board, board)
                .eq(Task::archived, false)
                .eq(Task::status, status)
        })
        .order(Order::Desc)
        .first()
        .await?
        .map(|t| t.rank.clone()))
}
async fn first_rank(
    db: &QueryDb,
    board: Id<Board>,
    status: Id<TaskStatus>,
) -> Result<Option<String>> {
    Ok(db
        .query::<Task>()
        .with_index(Task::by_board_status_rank, |q| {
            q.eq(Task::board, board)
                .eq(Task::archived, false)
                .eq(Task::status, status)
        })
        .first()
        .await?
        .map(|t| t.rank.clone()))
}

/// Where a card lands at the edge of a column: closed columns put the newest first, so the column reads
/// as "recently finished" without a second index; open columns append.
async fn edge_rank(db: &QueryDb, board: Id<Board>, status: &Doc<TaskStatus>) -> Result<String> {
    let rank = if status.category.closed() {
        between(None, first_rank(db, board, status.id).await?.as_deref())
    } else {
        between(last_rank(db, board, status.id).await?.as_deref(), None)
    };
    rank.ok_or_else(|| user_error("stale_rank", "The board changed; try again"))
}

async fn log(
    ctx: &MutationCtx,
    task: Id<Task>,
    actor: Id<User>,
    kind: &str,
    detail: String,
) -> Result<()> {
    log_as(ctx, task, Some(actor), kind, detail).await
}

/// History with no person behind it when `actor` is `None` (GitHub).
pub(crate) async fn log_as(
    ctx: &MutationCtx,
    task: Id<Task>,
    actor: Option<Id<User>>,
    kind: &str,
    detail: String,
) -> Result<()> {
    ctx.db
        .insert(TaskEvent {
            task,
            actor,
            kind: kind.into(),
            detail,
        })
        .await?;
    Ok(())
}

/// Keeps `task_assignees.open` in step with the task's column and archive state.
async fn sync_open(ctx: &MutationCtx, task: Id<Task>, open: bool) -> Result<()> {
    let rows = ctx
        .db
        .query::<TaskAssignee>()
        .with_index(TaskAssignee::by_task, |q| q.eq(TaskAssignee::task, task))
        .take(MAX_ASSIGNEES + 1)
        .await?;
    for r in rows {
        if r.open != open {
            ctx.db.patch(r.id, json!({ "open": open })).await?;
        }
    }
    Ok(())
}

/// Neither closed nor archived: it still holds up whatever waits for it.
fn is_open(t: &Task) -> bool {
    !t.archived && t.done_at.is_none()
}

async fn blockers_of(db: &QueryDb, task: Id<Task>) -> Result<Vec<Doc<TaskDep>>> {
    db.query::<TaskDep>()
        .with_index(TaskDep::by_task, |q| q.eq(TaskDep::task, task))
        .take(MAX_DEPS)
        .await
}
async fn waiting_for(db: &QueryDb, blocker: Id<Task>) -> Result<Vec<Doc<TaskDep>>> {
    db.query::<TaskDep>()
        .with_index(TaskDep::by_blocker, |q| q.eq(TaskDep::blocker, blocker))
        .take(MAX_DEPS)
        .await
}
/// A task's subtasks, archived ones left out, oldest first.
async fn children(db: &QueryDb, parent: Id<Task>) -> Result<Vec<Doc<Task>>> {
    db.query::<Task>()
        .with_index(Task::by_parent, |q| q.eq(Task::parent, Some(parent)))
        .filter(|t| !t.archived)
        .take(MAX_SUBTASKS)
        .await
}

/// Chips for related tasks, as `user` may see them.
async fn links(
    db: &QueryDb,
    user: Id<User>,
    readable: &mut Readable,
    ids: Vec<Id<Task>>,
) -> Result<Vec<TaskLink>> {
    let mut out = Vec::new();
    for id in ids {
        if let Some(t) = db.get(id).await?.filter(|t| !t.archived) {
            out.push(task_link(db, user, readable, &t, false).await?);
        }
    }
    Ok(out)
}

/// Call after `t` opened, closed, was archived or came back: updates the cards of the tasks that wait for it
/// and of its parent. `actor` did it (`None`: an integration).
async fn sync_related(ctx: &MutationCtx, t: &Doc<Task>, actor: Option<Id<User>>) -> Result<()> {
    for d in waiting_for(&ctx.db, t.id).await? {
        let was = ctx.db.get(d.task).await?;
        let left = sync_blockers(ctx, d.task).await?;
        if left == 0
            && let Some(w) = was.filter(|w| is_open(w) && w.blockers.is_some())
        {
            for user in &w.assignees {
                notices::notify(
                    ctx,
                    *user,
                    NoticeKind::Unblocked,
                    actor,
                    w.space,
                    Subject::Task(w.id),
                )
                .await?;
            }
        }
    }
    if let Some(parent) = t.parent {
        sync_progress(ctx, parent).await?;
    }
    // Finished or put away, it no longer matters that it can start. This also covers a bulk move that closes
    // a task right after its last blocker.
    if let Some(now) = ctx.db.get(t.id).await?.filter(|t| !is_open(t)) {
        for user in &now.assignees {
            notices::withdraw(ctx, *user, NoticeKind::Unblocked, Subject::Task(t.id)).await?;
        }
    }
    Ok(())
}

/// Recounts what `task` waits for and returns the count. Being blocked again withdraws an unseen "unblocked".
async fn sync_blockers(ctx: &MutationCtx, task: Id<Task>) -> Result<u32> {
    let mut open = 0;
    for d in blockers_of(&ctx.db, task).await? {
        if ctx.db.get(d.blocker).await?.is_some_and(|b| is_open(&b)) {
            open += 1;
        }
    }
    let blockers = (open > 0).then_some(open);
    if let Some(t) = ctx.db.get(task).await?
        && t.blockers != blockers
    {
        ctx.db.patch(task, json!({ "blockers": blockers })).await?;
        if t.blockers.is_none() {
            for user in &t.assignees {
                notices::withdraw(ctx, *user, NoticeKind::Unblocked, Subject::Task(task)).await?;
            }
        }
    }
    Ok(open)
}

pub(crate) async fn count_progress(db: &QueryDb, parent: Id<Task>) -> Result<Option<TaskProgress>> {
    let all = children(db, parent).await?;
    Ok((!all.is_empty()).then(|| TaskProgress {
        done: all.iter().filter(|t| !is_open(t)).count() as u32,
        total: all.len() as u32,
    }))
}

async fn sync_progress(ctx: &MutationCtx, parent: Id<Task>) -> Result<()> {
    let progress = count_progress(&ctx.db, parent).await?;
    if let Some(t) = ctx.db.get(parent).await?
        && t.progress != progress
    {
        ctx.db
            .patch(parent, json!({ "progress": progress }))
            .await?;
    }
    Ok(())
}

/// Whether one more fits next to `rows`, the dependencies on one side of a task. When they're at the limit, ones
/// with an archived task give way: the panel doesn't list them, so nobody could remove them by hand.
async fn make_room(ctx: &MutationCtx, rows: Vec<Doc<TaskDep>>, user: Id<User>) -> Result<bool> {
    let mut left = rows.len();
    if left < MAX_DEPS {
        return Ok(true);
    }
    for d in rows {
        let mut archived = false;
        for id in [d.task, d.blocker] {
            archived |= ctx.db.get(id).await?.is_none_or(|t| t.archived);
        }
        if archived {
            ctx.db.delete(d.id).await?;
            log(ctx, d.task, user, "unblockedBy", d.blocker.to_string()).await?;
            sync_blockers(ctx, d.task).await?;
            left -= 1;
        }
    }
    Ok(left < MAX_DEPS)
}

/// Makes `task` wait for `blocker` (`on`), or not any more. Both are in one space, and no chain of
/// dependencies may lead back to where it started. Needs `EDIT_WORK` on `task`; adding also needs to read
/// `blocker`, while removing doesn't, so a task never stays stuck on something its editors can't open.
#[mutation]
pub async fn depend(ctx: &MutationCtx, task: Id<Task>, blocker: Id<Task>, on: bool) -> Result<()> {
    let user = ctx.auth.require_user()?;
    let (t, _, _) = require_task(&ctx.db, task, user, Perm::EDIT_WORK).await?;
    let row = ctx
        .db
        .query::<TaskDep>()
        .with_index(TaskDep::by_task, |q| {
            q.eq(TaskDep::task, task).eq(TaskDep::blocker, blocker)
        })
        .first()
        .await?;
    match (on, row) {
        (true, None) => {
            let (b, _, _) = require_task(&ctx.db, blocker, user, Perm::VIEW).await?;
            if b.space != t.space {
                return Err(user_error("not_found", "That task isn't in this space"));
            }
            if t.archived || b.archived {
                return Err(user_error("archived", "Restore the task first"));
            }
            let full = !make_room(ctx, blockers_of(&ctx.db, task).await?, user).await?
                || !make_room(ctx, waiting_for(&ctx.db, blocker).await?, user).await?;
            if full {
                return Err(user_error(
                    "too_large",
                    "A task can wait for, or hold up, at most 30 others",
                ));
            }
            if waits_for(&ctx.db, blocker, task).await? {
                return Err(user_error(
                    "loop",
                    "Those tasks would end up waiting for each other",
                ));
            }
            ctx.db.insert(TaskDep { task, blocker }).await?;
            log(ctx, task, user, "blockedBy", blocker.to_string()).await?;
        }
        (false, Some(r)) => {
            ctx.db.delete(r.id).await?;
            log(ctx, task, user, "unblockedBy", blocker.to_string()).await?;
        }
        _ => return Ok(()),
    }
    sync_blockers(ctx, task).await?;
    Ok(())
}

/// Whether `from` is `to`, or waits for it through any chain of dependencies.
async fn waits_for(db: &QueryDb, from: Id<Task>, to: Id<Task>) -> Result<bool> {
    let mut seen = std::collections::HashSet::from([from]);
    let mut queue = vec![from];
    while let Some(at) = queue.pop() {
        if at == to {
            return Ok(true);
        }
        if seen.len() > MAX_CHAIN {
            return Err(user_error(
                "too_large",
                "Too many tasks depend on each other here",
            ));
        }
        for d in blockers_of(db, at).await? {
            if seen.insert(d.blocker) {
                queue.push(d.blocker);
            }
        }
    }
    Ok(false)
}

/// The board's column for one open subscription: up to `limit` cards (200, at most 1000) in rank order, plus the
/// full count.
#[query]
pub async fn column(
    ctx: &QueryCtx,
    board: Id<Board>,
    status: Id<TaskStatus>,
    limit: Option<u32>,
) -> Result<ColumnCards> {
    let limit = limit.unwrap_or(COLUMN_TAKE).clamp(1, COLUMN_MAX);
    let user = ctx.auth.require_user()?;
    let (b, _) = require_board(&ctx.db, board, user, Perm::VIEW).await?;
    let prefix = prefix(&ctx.db, b.space).await?;
    let rows = ctx
        .db
        .query::<Task>()
        .with_index(Task::by_board_status_rank, |q| {
            q.eq(Task::board, board)
                .eq(Task::archived, false)
                .eq(Task::status, status)
        })
        .take(limit as usize)
        .await?;
    let mut cards = Vec::with_capacity(rows.len());
    for t in &rows {
        let mut c = card(t, &prefix);
        c.comments = comment_count(&ctx.db, t.discussion).await?;
        cards.push(c);
    }
    Ok(ColumnCards {
        status,
        count: count(&ctx.db, board, status, false).await?,
        cards,
    })
}

#[query]
pub async fn get(ctx: &QueryCtx, task: Id<Task>) -> Result<TaskDetail> {
    let user = ctx.auth.require_user()?;
    let (t, b, perms) = require_task(&ctx.db, task, user, Perm::VIEW).await?;
    let s = boards::column(&ctx.db, t.status).await?;
    let prefix = prefix(&ctx.db, t.space).await?;
    let events = ctx
        .db
        .query::<TaskEvent>()
        .with_index(TaskEvent::by_task, |q| q.eq(TaskEvent::task, task))
        .order(Order::Desc)
        .take(20)
        .await?;
    let db = &ctx.db;
    let mut readable = Readable::default();
    let blockers = blockers_of(db, task).await?;
    let ids = blockers.iter().map(|d| d.blocker).collect();
    let blocked_by = links(db, user, &mut readable, ids).await?;
    let waiting = waiting_for(db, task).await?;
    let ids = waiting.iter().map(|d| d.task).collect();
    let blocks = links(db, user, &mut readable, ids).await?;
    let mut subtasks = Vec::new();
    for c in children(db, task).await? {
        subtasks.push(task_link(db, user, &mut readable, &c, false).await?);
    }
    let parent_task = links(db, user, &mut readable, t.parent.into_iter().collect())
        .await?
        .pop();
    Ok(TaskDetail {
        card: TaskCard {
            comments: comment_count(&ctx.db, t.discussion).await?,
            ..card(&t, &prefix)
        },
        space: t.space,
        board_name: b.name.clone(),
        board_icon: b.icon.clone(),
        board_room: b.room,
        status_name: s.name.clone(),
        category: s.category,
        created_by: t.created_by,
        created_at: t.creation_time,
        source_message: t.source_message,
        archived: t.archived,
        can_edit: perms.contains(Perm::EDIT_WORK),
        discussion: t.discussion,
        page: t.page,
        events: events
            .iter()
            .map(|e| TaskEventView {
                actor: e.actor,
                kind: e.kind.clone(),
                detail: e.detail.clone(),
                at: e.creation_time,
            })
            .collect(),
        blocked_by: Some(blocked_by),
        blocks: Some(blocks),
        subtasks: Some(subtasks),
        parent_task,
    })
}

/// Chips for the tasks a page shows, in one subscription: unreadable ones come back as "Private task", and
/// ids that don't exist are left out. At most 200.
#[query]
pub async fn chips(ctx: &QueryCtx, tasks: Vec<Id<Task>>) -> Result<Vec<TaskLink>> {
    let user = ctx.auth.require_user()?;
    let mut readable = crate::boards::Readable::default();
    let mut out: Vec<TaskLink> = Vec::new();
    for id in tasks.into_iter().take(200) {
        if out.iter().any(|l| l.task == id) {
            continue;
        }
        if let Some(t) = ctx.db.get(id).await? {
            out.push(task_link(&ctx.db, user, &mut readable, &t, false).await?);
        }
    }
    Ok(out)
}

/// Resolves a key's number (`FW-12` → 12) in a space, for links and routes.
#[query]
pub async fn find(ctx: &QueryCtx, space: Id<Space>, number: u32) -> Result<Option<Id<Task>>> {
    let user = ctx.auth.require_user()?;
    require_perm(&ctx.db, space, user, Perm::VIEW).await?;
    let Some(t) = ctx
        .db
        .query::<Task>()
        .with_index(Task::by_space_number, |q| {
            q.eq(Task::space, space).eq(Task::number, number)
        })
        .first()
        .await?
    else {
        return Ok(None);
    };
    Ok(require_board(&ctx.db, t.board, user, Perm::VIEW)
        .await
        .ok()
        .map(|_| t.id))
}

#[allow(clippy::too_many_arguments)]
#[mutation]
pub async fn create(
    ctx: &MutationCtx,
    board: Id<Board>,
    title: String,
    status: Option<Id<TaskStatus>>,
    assignees: Option<Vec<Id<User>>>,
    priority: Option<Priority>,
    due: Option<f64>,
    labels: Option<Vec<String>>,
    parent: Option<Id<Task>>,
    source_message: Option<Id<Message>>,
) -> Result<Created> {
    let user = ctx.auth.require_user()?;
    let (b, _) = require_board(&ctx.db, board, user, Perm::EDIT_WORK).await?;
    let title = valid_title(&title)?;
    let labels = valid_labels(labels.unwrap_or_default())?;
    rate_limit(ctx, user, "task", 60).await?;
    let status = match status.or(b.intake) {
        Some(s) => boards::column(&ctx.db, s).await?,
        None => boards::columns(&ctx.db, board)
            .await?
            .into_iter()
            .next()
            .ok_or_else(|| user_error("not_found", "This board has no columns"))?,
    };
    if status.board != board {
        return Err(user_error("not_found", "That column isn't on this board"));
    }
    if let Some(parent) = parent {
        let (p, _, _) = require_task(&ctx.db, parent, user, Perm::VIEW).await?;
        if p.space != b.space {
            return Err(user_error(
                "not_found",
                "The parent task isn't in this space",
            ));
        }
        if p.archived {
            return Err(user_error("archived", "Restore the task first"));
        }
        if children(&ctx.db, parent).await?.len() >= MAX_SUBTASKS {
            return Err(user_error("too_large", "A task has at most 100 subtasks"));
        }
    }
    if let Some(m) = source_message {
        // Only a message the creator can read; a DM may feed any board, a room or comment only its own space.
        // Whoever can't read the source never sees it in "Referenced in" (`references` checks each message).
        let m = get_message(&ctx.db, m, user).await?;
        let room = ctx.db.get(m.room).await?;
        if !room.is_some_and(|r| r.kind == RoomKind::Dm || room_space(&r) == Some(b.space)) {
            return Err(user_error("not_found", "That message isn't in this space"));
        }
    }
    let assignees = check_assignees(&ctx.db, b.space, assignees.unwrap_or_default()).await?;
    // The single writer makes the counter race-free.
    let counter = ctx
        .db
        .query::<TaskCounter>()
        .with_index(TaskCounter::by_space, |q| q.eq(TaskCounter::space, b.space))
        .first()
        .await?;
    let number = match counter {
        Some(c) => {
            ctx.db
                .patch(c.id, json!({ "nextNumber": c.next_number + 1 }))
                .await?;
            c.next_number
        }
        None => {
            ctx.db
                .insert(TaskCounter {
                    space: b.space,
                    next_number: 2,
                })
                .await?;
            1
        }
    };
    let prefix = match settings(&ctx.db, b.space).await? {
        Some(s) => s.prefix.clone(),
        None => {
            let space = ctx
                .db
                .get(b.space)
                .await?
                .ok_or_else(|| user_error("not_found", "Space no longer exists"))?;
            let prefix = default_prefix(&space.name);
            ctx.db
                .insert(TaskSettings {
                    space: b.space,
                    prefix: prefix.clone(),
                })
                .await?;
            prefix
        }
    };
    let closed = status.category.closed();
    let id = ctx
        .db
        .insert(Task {
            space: b.space,
            board,
            number,
            title,
            status: status.id,
            rank: edge_rank(&ctx.db, board, &status).await?,
            done_at: closed.then(|| ctx.now()),
            parent,
            priority: priority.unwrap_or(Priority::None),
            due,
            labels,
            assignees: assignees.clone(),
            created_by: user,
            source_message,
            discussion: None,
            archived: false,
            page: None,
            github: None,
            blockers: None,
            progress: None,
        })
        .await?;
    if let Some(parent) = parent {
        sync_progress(ctx, parent).await?;
    }
    for a in assignees {
        ctx.db
            .insert(TaskAssignee {
                task: id,
                user: a,
                space: b.space,
                open: !closed,
            })
            .await?;
        notices::notify(
            ctx,
            a,
            NoticeKind::Assigned,
            Some(user),
            b.space,
            Subject::Task(id),
        )
        .await?;
    }
    notices::schedule_due(ctx, id, due).await?;
    if let Some(m) = source_message {
        crate::refs::created_from(ctx, m, id, b.space).await?;
    }
    log(ctx, id, user, "created", String::new()).await?;
    Ok(Created {
        id,
        key: format!("{prefix}-{number}"),
    })
}

/// Assignees must be members of the task's space.
async fn check_assignees(
    db: &QueryDb,
    space: Id<Space>,
    users: Vec<Id<User>>,
) -> Result<Vec<Id<User>>> {
    let mut out = Vec::new();
    for u in users {
        if out.contains(&u) {
            continue;
        }
        let owner = db.get(space).await?.is_some_and(|s| s.owner == u);
        if !owner && member(db, space, u).await?.is_none() {
            return Err(user_error(
                "not_found",
                "Assignees must be members of this space",
            ));
        }
        out.push(u);
    }
    if out.len() > MAX_ASSIGNEES {
        return Err(user_error("too_large", "A task has at most 10 assignees"));
    }
    Ok(out)
}

/// Patches scalar fields; unchanged values write nothing.
#[allow(clippy::too_many_arguments)]
#[mutation]
pub async fn update(
    ctx: &MutationCtx,
    task: Id<Task>,
    title: Option<String>,
    priority: Option<Priority>,
    due: Option<f64>,
    clear_due: Option<bool>,
    labels: Option<Vec<String>>,
) -> Result<()> {
    let user = ctx.auth.require_user()?;
    let (t, _, _) = require_task(&ctx.db, task, user, Perm::EDIT_WORK).await?;
    let mut patch = serde_json::Map::new();
    if let Some(title) = title {
        let title = valid_title(&title)?;
        if title != t.title {
            log(ctx, task, user, "title", title.clone()).await?;
            crate::pages::retitle_description(ctx, &t, &title).await?;
            patch.insert("title".into(), json!(title));
        }
    }
    if let Some(p) = priority
        && p != t.priority
    {
        log(ctx, task, user, "priority", format!("{p:?}").to_lowercase()).await?;
        patch.insert("priority".into(), json!(p));
    }
    let due = if clear_due == Some(true) {
        Some(None)
    } else {
        due.map(Some)
    };
    if let Some(due) = due
        && due != t.due
    {
        patch.insert("due".into(), json!(due));
        notices::schedule_due(ctx, task, due).await?;
    }
    if let Some(labels) = labels {
        let labels = valid_labels(labels)?;
        if labels != t.labels {
            patch.insert("labels".into(), json!(labels));
        }
    }
    if !patch.is_empty() {
        ctx.db.patch(task, Value::Object(patch)).await?;
    }
    Ok(())
}

/// Moves a task into `status`, between its new neighbours' ranks as the mover's view shows them
/// (one `None` = that end of the column; both = the column's edge). Returns the new rank.
#[mutation]
#[allow(non_snake_case)]
pub async fn moveTask(
    ctx: &MutationCtx,
    task: Id<Task>,
    status: Id<TaskStatus>,
    before: Option<String>,
    after: Option<String>,
) -> Result<String> {
    let user = ctx.auth.require_user()?;
    let (t, _, _) = require_task(&ctx.db, task, user, Perm::EDIT_WORK).await?;
    let to = boards::column(&ctx.db, status).await?;
    if to.board != t.board {
        return Err(user_error("not_found", "That column isn't on this board"));
    }
    // No neighbours: the column's edge (the end of an open column, the top of a closed one), as when the
    // status is picked from a menu rather than dropped between cards.
    if before.is_none() && after.is_none() {
        if t.status == status {
            return Ok(t.rank.clone());
        }
        let rank = edge_rank(&ctx.db, t.board, &to).await?;
        place(ctx, &t, user, &to, rank.clone()).await?;
        return Ok(rank);
    }
    let mut rank = between(before.as_deref(), after.as_deref())
        .ok_or_else(|| user_error("stale_rank", "The board changed; try again"))?;
    // Two people dropping into the same gap send the same neighbours, so the bisection lands on the same
    // key. The single writer serializes moves: if the key is taken, bisect again towards the next card.
    for _ in 0..8 {
        let taken = ctx
            .db
            .query::<Task>()
            .with_index(Task::by_board_status_rank, |q| {
                q.eq(Task::board, t.board)
                    .eq(Task::archived, false)
                    .eq(Task::status, status)
                    .eq(Task::rank, rank.clone())
            })
            .first()
            .await?;
        if taken.is_none_or(|other| other.id == task) {
            break;
        }
        let next = ctx
            .db
            .query::<Task>()
            .with_index(Task::by_board_status_rank, |q| {
                q.eq(Task::board, t.board)
                    .eq(Task::archived, false)
                    .eq(Task::status, status)
                    .gt(Task::rank, rank.clone())
            })
            .first()
            .await?;
        rank = between(Some(&rank), next.as_ref().map(|n| n.rank.as_str()))
            .ok_or_else(|| user_error("stale_rank", "The board changed; try again"))?;
    }
    place(ctx, &t, user, &to, rank.clone()).await?;
    Ok(rank)
}

/// Writes a new column and rank, keeping `done_at`, assignee rows and history in step.
async fn place(
    ctx: &MutationCtx,
    t: &Doc<Task>,
    user: Id<User>,
    to: &Doc<TaskStatus>,
    rank: String,
) -> Result<()> {
    place_as(ctx, t, Some(user), to, rank).await
}

/// An integration's move (GitHub): to the column's edge, as a person's move to another column lands.
pub(crate) async fn move_as_integration(
    ctx: &MutationCtx,
    t: &Doc<Task>,
    to: &Doc<TaskStatus>,
) -> Result<()> {
    let rank = edge_rank(&ctx.db, t.board, to).await?;
    place_as(ctx, t, None, to, rank).await
}

async fn place_as(
    ctx: &MutationCtx,
    t: &Doc<Task>,
    user: Option<Id<User>>,
    to: &Doc<TaskStatus>,
    rank: String,
) -> Result<()> {
    if t.status == to.id && t.rank == rank {
        return Ok(());
    }
    let mut patch = json!({ "status": to.id, "rank": rank });
    let mut turned = false;
    if t.status != to.id {
        let from = boards::column(&ctx.db, t.status).await.ok();
        let was_closed = from.as_ref().is_some_and(|f| f.category.closed());
        let closed = to.category.closed();
        turned = closed != was_closed;
        if turned {
            patch["doneAt"] = json!(closed.then(|| ctx.now()));
            if !t.archived {
                sync_open(ctx, t.id, !closed).await?;
            }
        }
        log_as(ctx, t.id, user, "status", to.name.clone()).await?;
    }
    ctx.db.patch(t.id, patch).await?;
    if turned {
        sync_related(ctx, t, user).await?;
    }
    Ok(())
}

/// Moves a task to another board in the same space. The key stays. It lands in a column of the same
/// name, else the intake for open work, else the first column of the same category.
#[mutation]
#[allow(non_snake_case)]
pub async fn moveToBoard(ctx: &MutationCtx, task: Id<Task>, board: Id<Board>) -> Result<()> {
    let user = ctx.auth.require_user()?;
    let (t, _, _) = require_task(&ctx.db, task, user, Perm::EDIT_WORK).await?;
    if t.board == board {
        return Ok(());
    }
    let (b, _) = require_board(&ctx.db, board, user, Perm::EDIT_WORK).await?;
    if b.space != t.space {
        return Err(user_error("not_found", "That board isn't in this space"));
    }
    let from = boards::column(&ctx.db, t.status).await?;
    let cols = boards::columns(&ctx.db, board).await?;
    let to = cols
        .iter()
        .find(|c| c.name.to_lowercase() == from.name.to_lowercase())
        .or_else(|| match from.category {
            StatusCategory::Todo => cols.iter().find(|c| Some(c.id) == b.intake),
            _ => None,
        })
        .or_else(|| cols.iter().find(|c| c.category == from.category))
        .or(cols.first())
        .ok_or_else(|| user_error("not_found", "That board has no columns"))?;
    let rank = edge_rank(&ctx.db, board, to).await?;
    let closed = to.category.closed();
    let mut patch = json!({ "board": board, "status": to.id, "rank": rank });
    let turned = closed != from.category.closed();
    if turned {
        patch["doneAt"] = json!(closed.then(|| ctx.now()));
        if !t.archived {
            sync_open(ctx, task, !closed).await?;
        }
    }
    ctx.db.patch(task, patch).await?;
    if turned {
        sync_related(ctx, &t, Some(user)).await?;
    }
    log(ctx, task, user, "board", b.name.clone()).await?;
    Ok(())
}

/// The task's discussion room, created on first use. Commenting needs `SEND` in the space.
#[mutation]
pub async fn discussion(ctx: &MutationCtx, task: Id<Task>) -> Result<Id<Room>> {
    let user = ctx.auth.require_user()?;
    let (t, _, _) = require_task(&ctx.db, task, user, Perm::SEND).await?;
    if let Some(room) = t.discussion
        && ctx.db.get(room).await?.is_some()
    {
        return Ok(room);
    }
    let key = format!("{}-{}", prefix(&ctx.db, t.space).await?, t.number);
    let room = ctx
        .db
        .insert(Room {
            space: None,
            name: key,
            topic: String::new(),
            kind: RoomKind::Discussion,
            private: false,
            position: 0,
            audio_profile: AudioProfile::Voice,
            participants: Vec::new(),
            dm_key: None,
            subject_task: Some(task),
            subject_space: Some(t.space),
        })
        .await?;
    ctx.db.patch(task, json!({ "discussion": room })).await?;
    Ok(room)
}

/// The task's description page, created on first use, for the editor to open over `/live`. Writing a
/// description needs `EDIT_WORK`; reading one goes through the page, with the task's access.
#[mutation]
pub async fn description(ctx: &MutationCtx, task: Id<Task>) -> Result<Id<crate::pages::Page>> {
    let user = ctx.auth.require_user()?;
    let (t, _, _) = require_task(&ctx.db, task, user, Perm::EDIT_WORK).await?;
    if t.archived {
        return Err(user_error("archived", "Restore the task to edit it"));
    }
    crate::pages::description(ctx, &t, user).await
}

/// Adds (`on`) or removes an assignee.
#[mutation]
pub async fn assign(ctx: &MutationCtx, task: Id<Task>, user: Id<User>, on: bool) -> Result<()> {
    let me = ctx.auth.require_user()?;
    let (t, _, _) = require_task(&ctx.db, task, me, Perm::EDIT_WORK).await?;
    set_assignee(ctx, me, &t, user, on).await
}

async fn set_assignee(
    ctx: &MutationCtx,
    me: Id<User>,
    t: &Doc<Task>,
    user: Id<User>,
    on: bool,
) -> Result<()> {
    let task = t.id;
    let row = ctx
        .db
        .query::<TaskAssignee>()
        .with_index(TaskAssignee::by_task, |q| q.eq(TaskAssignee::task, task))
        .filter(move |r| r.user == user)
        .first()
        .await?;
    match (on, row) {
        (true, None) => {
            check_assignees(&ctx.db, t.space, vec![user]).await?;
            if t.assignees.len() >= MAX_ASSIGNEES {
                return Err(user_error("too_large", "A task has at most 10 assignees"));
            }
            let closed = boards::column(&ctx.db, t.status).await?.category.closed();
            ctx.db
                .insert(TaskAssignee {
                    task,
                    user,
                    space: t.space,
                    open: !closed && !t.archived,
                })
                .await?;
            let mut all = t.assignees.clone();
            all.push(user);
            ctx.db.patch(task, json!({ "assignees": all })).await?;
            log(ctx, task, me, "assigned", user.to_string()).await?;
            notices::notify(
                ctx,
                user,
                NoticeKind::Assigned,
                Some(me),
                t.space,
                Subject::Task(task),
            )
            .await?;
        }
        (false, Some(r)) => {
            ctx.db.delete(r.id).await?;
            let rest: Vec<_> = t.assignees.iter().copied().filter(|u| *u != user).collect();
            ctx.db.patch(task, json!({ "assignees": rest })).await?;
            log(ctx, task, me, "unassigned", user.to_string()).await?;
            for kind in [NoticeKind::Assigned, NoticeKind::Unblocked] {
                notices::withdraw(ctx, user, kind, Subject::Task(task)).await?;
            }
        }
        _ => {}
    }
    Ok(())
}

/// Most tasks one bulk edit touches: a multi-select, not an import.
const BULK_MAX: usize = 100;

/// Bulk edit for multi-select: up to 100 tasks on one board. Moving to a column puts them at its edge in
/// their current order (the end of an open column, the top of a closed one); tasks already there stay put.
/// `assignee` adds that person. Each field is optional; unchanged values write nothing.
#[mutation]
#[allow(non_snake_case)]
pub async fn moveMany(
    ctx: &MutationCtx,
    tasks: Vec<Id<Task>>,
    status: Option<Id<TaskStatus>>,
    priority: Option<Priority>,
    assignee: Option<Id<User>>,
    archived: Option<bool>,
) -> Result<()> {
    let user = ctx.auth.require_user()?;
    let mut ids = tasks;
    let mut seen = std::collections::HashSet::new();
    ids.retain(|id| seen.insert(*id));
    if ids.len() > BULK_MAX {
        return Err(user_error("too_large", "Edit at most 100 tasks at once"));
    }
    let mut all = Vec::with_capacity(ids.len());
    for id in &ids {
        all.push(require_task(&ctx.db, *id, user, Perm::EDIT_WORK).await?.0);
    }
    let Some(first) = all.first() else {
        return Ok(());
    };
    let board = first.board;
    if all.iter().any(|t| t.board != board) {
        return Err(user_error("not_found", "Pick tasks from one board"));
    }
    if let Some(status) = status {
        let to = boards::column(&ctx.db, status).await?;
        if to.board != board {
            return Err(user_error("not_found", "That column isn't on this board"));
        }
        // Their order on the board: by column, then by rank within it.
        let mut order = Vec::new();
        for t in all.iter().filter(|t| t.status != status) {
            order.push((boards::column(&ctx.db, t.status).await?.rank.clone(), t));
        }
        order.sort_by(|a, b| (&a.0, &a.1.rank).cmp(&(&b.0, &b.1.rank)));
        let stale = || user_error("stale_rank", "The board changed; try again");
        if to.category.closed() {
            let mut next = first_rank(&ctx.db, board, status).await?;
            for (_, t) in order.iter().rev() {
                let rank = between(None, next.as_deref()).ok_or_else(stale)?;
                place(ctx, t, user, &to, rank.clone()).await?;
                next = Some(rank);
            }
        } else {
            let mut prev = last_rank(&ctx.db, board, status).await?;
            for (_, t) in &order {
                let rank = between(prev.as_deref(), None).ok_or_else(stale)?;
                place(ctx, t, user, &to, rank.clone()).await?;
                prev = Some(rank);
            }
        }
    }
    for t in &all {
        // Read again: the move above changed its column, which decides whether a new assignee row is open.
        let Some(t) = ctx.db.get(t.id).await? else {
            continue;
        };
        let t = &t;
        if let Some(p) = priority
            && p != t.priority
        {
            log(ctx, t.id, user, "priority", format!("{p:?}").to_lowercase()).await?;
            ctx.db.patch(t.id, json!({ "priority": p })).await?;
        }
        if let Some(who) = assignee {
            set_assignee(ctx, user, t, who, true).await?;
        }
        if let Some(archived) = archived {
            set_archived(ctx, t.id, archived).await?;
        }
    }
    Ok(())
}

/// Soft delete, so it can be undone. The card leaves the board and My work.
#[mutation]
pub async fn archive(ctx: &MutationCtx, task: Id<Task>) -> Result<()> {
    set_archived(ctx, task, true).await
}
#[mutation]
pub async fn restore(ctx: &MutationCtx, task: Id<Task>) -> Result<()> {
    set_archived(ctx, task, false).await
}
async fn set_archived(ctx: &MutationCtx, task: Id<Task>, archived: bool) -> Result<()> {
    let user = ctx.auth.require_user()?;
    let (t, _, _) = require_task(&ctx.db, task, user, Perm::EDIT_WORK).await?;
    if t.archived == archived {
        return Ok(());
    }
    if !archived
        && let Some(parent) = t.parent
        && children(&ctx.db, parent).await?.len() >= MAX_SUBTASKS
    {
        return Err(user_error(
            "too_large",
            "Its parent already has 100 subtasks",
        ));
    }
    let status = boards::column(&ctx.db, t.status).await?;
    // Back at the edge of its column, so it doesn't collide with a rank taken meanwhile.
    let rank = if archived {
        t.rank.clone()
    } else {
        edge_rank(&ctx.db, t.board, &status).await?
    };
    ctx.db
        .patch(task, json!({ "archived": archived, "rank": rank }))
        .await?;
    sync_open(ctx, task, !archived && !status.category.closed()).await?;
    sync_related(ctx, &t, Some(user)).await?;
    log(
        ctx,
        task,
        user,
        if archived { "archived" } else { "restored" },
        String::new(),
    )
    .await?;
    Ok(())
}

async fn hit(db: &QueryDb, t: &Doc<Task>, b: &Doc<Board>) -> Result<Option<TaskHit>> {
    let Some(s) = db.get(t.status).await? else {
        return Ok(None);
    };
    Ok(Some(TaskHit {
        card: card(t, &prefix(db, t.space).await?),
        space: t.space,
        board_name: b.name.clone(),
        board_icon: b.icon.clone(),
        status_name: s.name.clone(),
        category: s.category,
    }))
}

/// A message that links to a task, or that the task was created from.
#[object]
#[derive(Clone, Debug)]
pub struct Reference {
    pub message: crate::messages::MessageView,
    pub room: crate::inbox::InboxRoom,
    pub created: bool,
}

/// "Referenced in": messages the reader can see that link to the task, newest first (≤ 20).
#[query]
pub async fn references(ctx: &QueryCtx, task: Id<Task>) -> Result<Vec<Reference>> {
    let user = ctx.auth.require_user()?;
    require_task(&ctx.db, task, user, Perm::VIEW).await?;
    let mut out: Vec<Reference> = Vec::new();
    for r in crate::refs::sources(&ctx.db, task).await? {
        let Some(id) = r.source.strip_prefix("m:").and_then(|s| s.parse().ok()) else {
            continue;
        };
        if let Some(existing) = out.iter_mut().find(|x| x.message.id == id) {
            existing.created |= r.kind == "created";
            continue;
        }
        let Ok(m) = get_message(&ctx.db, id, user).await else {
            continue;
        };
        if m.deleted {
            continue;
        }
        let Some(room) = ctx.db.get(m.room).await? else {
            continue;
        };
        out.push(Reference {
            room: crate::inbox::InboxRoom {
                id: room.id,
                name: room.name.clone(),
                kind: room.kind,
            },
            message: crate::messages::view(ctx, user, m).await?,
            created: r.kind == "created",
        });
        if out.len() >= 20 {
            break;
        }
    }
    Ok(out)
}

/// Open tasks assigned to me, across spaces.
#[query]
pub async fn mine(ctx: &QueryCtx) -> Result<Vec<TaskHit>> {
    let user = ctx.auth.require_user()?;
    let rows = ctx
        .db
        .query::<TaskAssignee>()
        .with_index(TaskAssignee::by_user_open, |q| {
            q.eq(TaskAssignee::user, user).eq(TaskAssignee::open, true)
        })
        .take(200)
        .await?;
    let mut readable = Readable::default();
    let mut out = Vec::new();
    for r in rows {
        let Some(t) = ctx.db.get(r.task).await? else {
            continue;
        };
        let Some(b) = readable.board(&ctx.db, t.board, user).await? else {
            continue;
        };
        if let Some(h) = hit(&ctx.db, &t, &b).await? {
            out.push(h);
        }
    }
    Ok(out)
}

/// Title search plus an exact key match (`FW-12`, or just `12`), over boards the user can read.
#[query]
pub async fn search(ctx: &QueryCtx, space: Id<Space>, text: String) -> Result<Vec<TaskHit>> {
    let user = ctx.auth.require_user()?;
    require_perm(&ctx.db, space, user, Perm::VIEW).await?;
    let text = text.trim().to_owned();
    if text.is_empty() {
        return Ok(Vec::new());
    }
    let mut readable = Readable::default();
    let mut out = Vec::new();
    let number = text
        .rsplit_once('-')
        .map_or(text.as_str(), |(_, n)| n)
        .parse::<u32>()
        .ok();
    if let Some(number) = number
        && let Some(t) = ctx
            .db
            .query::<Task>()
            .with_index(Task::by_space_number, |q| {
                q.eq(Task::space, space).eq(Task::number, number)
            })
            .first()
            .await?
        && !t.archived
        && let Some(b) = readable.board(&ctx.db, t.board, user).await?
        && let Some(h) = hit(&ctx.db, &t, &b).await?
    {
        out.push(h);
    }
    let hits = ctx
        .db
        .query::<Task>()
        .with_search_index(Task::search_title, |q| {
            q.search(Task::title, text).eq(Task::space, space)
        })
        .filter(|t| !t.archived)
        .take(50)
        .await?;
    for t in hits {
        if out.iter().any(|h| h.card.id == t.id) {
            continue;
        }
        let Some(b) = readable.board(&ctx.db, t.board, user).await? else {
            continue;
        };
        if let Some(h) = hit(&ctx.db, &t, &b).await? {
            out.push(h);
        }
        if out.len() >= 20 {
            break;
        }
    }
    Ok(out)
}

#[cfg(test)]
mod prefix_tests {
    use super::default_prefix;

    #[test]
    fn prefixes_from_space_names() {
        assert_eq!(default_prefix("Fieldwork"), "FIE");
        assert_eq!(default_prefix("FieldWork"), "FW");
        assert_eq!(default_prefix("Open garden"), "OG");
        assert_eq!(default_prefix("After hours club crew extra"), "AHCC");
        assert_eq!(default_prefix("🎉"), "T");
        assert_eq!(default_prefix("pingo"), "PIN");
    }
}

/// What someone is working on: their tasks in a "doing" column of this space, as the caller may read them.
/// For the member card.
#[query]
#[allow(non_snake_case)]
pub async fn workingOn(ctx: &QueryCtx, space: Id<Space>, user: Id<User>) -> Result<Vec<TaskHit>> {
    let me = ctx.auth.require_user()?;
    require_perm(&ctx.db, space, me, Perm::VIEW).await?;
    let rows = ctx
        .db
        .query::<TaskAssignee>()
        .with_index(TaskAssignee::by_user_open, |q| {
            q.eq(TaskAssignee::user, user).eq(TaskAssignee::open, true)
        })
        .filter(move |r| r.space == space)
        .take(200)
        .await?;
    let mut readable = Readable::default();
    let mut out = Vec::new();
    for r in rows {
        let Some(t) = ctx.db.get(r.task).await? else {
            continue;
        };
        let Some(b) = readable.board(&ctx.db, t.board, me).await? else {
            continue;
        };
        if let Some(h) = hit(&ctx.db, &t, &b).await?
            && h.category == StatusCategory::Doing
        {
            out.push(h);
        }
        if out.len() >= 10 {
            break;
        }
    }
    Ok(out)
}
