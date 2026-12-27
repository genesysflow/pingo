//! Inbox items that aren't messages: being assigned a task, a task falling due or no longer blocked, being
//! mentioned in a page. `mentions` stays message-only (old apps read it through `inbox.list`), so these live
//! in their own small table. At most one pending notice per (user, kind, subject): a repeat refreshes the
//! row instead of adding one. Items are rechecked for access when listed, so losing access hides them
//! without a write.
use crate::inbox::{InboxSpace, InboxTask};
use crate::messages::Author;
use crate::model::*;
use crate::pages::{self, Page};
use crate::tasks::{self, Task};
use rxferrix::QueryDb;
use rxferrix::auth::User;
use rxferrix::prelude::*;

/// A task due within this long gets its notice at once; later ones get it this long before.
pub const DUE_SOON_MS: f64 = 24.0 * 3600.0 * 1000.0;
/// `notices.list` returns at most this many, newest first.
const LIST_MAX: usize = 100;

#[object]
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum NoticeKind {
    Assigned,
    DueSoon,
    MentionedInPage,
    /// The last open task it waited for closed.
    Unblocked,
}

#[table(name = "notices")]
#[index(by_user_done = [user, done])]
#[index(by_user_task = [user, task])]
#[index(by_user_page = [user, page])]
#[aggregate(pending_notices, group = [user, done])]
#[aggregate(pending_notices_of_kind, group = [user, done, kind])]
pub struct Notice {
    pub user: Id<User>,
    pub kind: NoticeKind,
    pub actor: Option<Id<User>>,
    pub space: Id<Space>,
    pub task: Option<Id<Task>>,
    pub page: Option<Id<Page>>,
    /// When it last happened; a repeat moves the notice back to the top.
    pub at: f64,
    pub done: bool,
}

#[derive(Clone, Copy, Debug)]
pub enum Subject {
    Task(Id<Task>),
    Page(Id<Page>),
}

async fn pending(
    db: &QueryDb,
    user: Id<User>,
    kind: NoticeKind,
    subject: Subject,
) -> Result<Option<Doc<Notice>>> {
    let q = db.query::<Notice>();
    let q = match subject {
        Subject::Task(t) => q.with_index(Notice::by_user_task, move |q| {
            q.eq(Notice::user, user).eq(Notice::task, Some(t))
        }),
        Subject::Page(p) => q.with_index(Notice::by_user_page, move |q| {
            q.eq(Notice::user, user).eq(Notice::page, Some(p))
        }),
    };
    q.filter(move |n| !n.done && n.kind == kind).first().await
}

/// Tells `user` about `subject`, unless they did it themselves.
pub async fn notify(
    ctx: &MutationCtx,
    user: Id<User>,
    kind: NoticeKind,
    actor: Option<Id<User>>,
    space: Id<Space>,
    subject: Subject,
) -> Result<()> {
    if actor == Some(user) {
        return Ok(());
    }
    let now = ctx.now();
    if let Some(n) = pending(&ctx.db, user, kind, subject).await? {
        return ctx
            .db
            .patch(n.id, json!({ "actor": actor, "at": now }))
            .await;
    }
    let (task, page) = match subject {
        Subject::Task(t) => (Some(t), None),
        Subject::Page(p) => (None, Some(p)),
    };
    ctx.db
        .insert(Notice {
            user,
            kind,
            actor,
            space,
            task,
            page,
            at: now,
            done: false,
        })
        .await?;
    Ok(())
}

/// Withdraws a pending notice that no longer holds, such as an assignment undone before it was seen.
pub async fn withdraw(
    ctx: &MutationCtx,
    user: Id<User>,
    kind: NoticeKind,
    subject: Subject,
) -> Result<()> {
    if let Some(n) = pending(&ctx.db, user, kind, subject).await? {
        ctx.db.delete(n.id).await?;
    }
    Ok(())
}

/// Schedules the due-soon check for a task's new due date. Jobs aren't canceled when the date changes:
/// each one carries the date it was scheduled for and does nothing if the task's date has moved since.
pub async fn schedule_due(ctx: &MutationCtx, task: Id<Task>, due: Option<f64>) -> Result<()> {
    if let Some(due) = due
        && due > ctx.now()
    {
        // In the past means "as soon as possible", which is right for a date less than a day away.
        ctx.scheduler
            .run_at::<due_soon>(due - DUE_SOON_MS, (task, due))
            .await?;
    }
    Ok(())
}

/// Tells the task's assignees, as they are when it fires, that it's due within a day.
#[internal_mutation]
pub async fn due_soon(ctx: &MutationCtx, task: Id<Task>, due: f64) -> Result<()> {
    let Some(t) = ctx.db.get(task).await? else {
        return Ok(());
    };
    // A changed or cleared date has its own job (or none); a past date isn't "soon" any more.
    if t.archived || t.due != Some(due) || due <= ctx.now() {
        return Ok(());
    }
    if crate::boards::column(&ctx.db, t.status)
        .await?
        .category
        .closed()
    {
        return Ok(());
    }
    for user in t.assignees.clone() {
        notify(
            ctx,
            user,
            NoticeKind::DueSoon,
            None,
            t.space,
            Subject::Task(task),
        )
        .await?;
    }
    Ok(())
}

#[object]
#[derive(Clone, Debug)]
pub struct NoticePage {
    #[serde(rename = "_id")]
    pub id: Id<Page>,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub icon: Option<String>,
    /// Set when the page is a task's description: the notice opens the task.
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub task: Option<Id<Task>>,
}

#[object]
#[derive(Clone, Debug)]
pub struct NoticeView {
    #[serde(rename = "_id")]
    pub id: Id<Notice>,
    pub kind: NoticeKind,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub actor: Option<Author>,
    pub space: InboxSpace,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub task: Option<InboxTask>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub due: Option<f64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub page: Option<NoticePage>,
    pub at: f64,
    pub done: bool,
}

/// The caller's notices, newest first, leaving out any whose task or page they can no longer read.
/// `includeUnblocked`: also "unblocked" ones. Older apps don't pass it, and would show them as page mentions.
#[query]
pub async fn list(
    ctx: &QueryCtx,
    include_done: Option<bool>,
    include_unblocked: Option<bool>,
) -> Result<Vec<NoticeView>> {
    let user = ctx.auth.require_user()?;
    let unblocked = include_unblocked.unwrap_or(false);
    let mut rows = Vec::new();
    for done in [false, true] {
        if done && !include_done.unwrap_or(false) {
            continue;
        }
        rows.extend(
            ctx.db
                .query::<Notice>()
                .with_index(Notice::by_user_done, |q| {
                    q.eq(Notice::user, user).eq(Notice::done, done)
                })
                .order(Order::Desc)
                // Before `take`, so items an older app can't show don't push out ones it can.
                .filter(move |n| unblocked || n.kind != NoticeKind::Unblocked)
                .take(LIST_MAX)
                .await?,
        );
    }
    rows.sort_by(|a, b| b.at.total_cmp(&a.at));
    rows.truncate(LIST_MAX);
    let mut readable = pages::Readable::default();
    let mut out = Vec::new();
    for n in rows {
        let Some(space) = ctx.db.get(n.space).await? else {
            continue;
        };
        let (mut task, mut due, mut page) = (None, None, None);
        if let Some(id) = n.task {
            let Ok((t, _, _)) = tasks::require_task(&ctx.db, id, user, Perm::VIEW).await else {
                continue;
            };
            if t.archived {
                continue;
            }
            due = t.due;
            task = Some(InboxTask {
                id,
                key: format!("{}-{}", tasks::prefix(&ctx.db, t.space).await?, t.number),
                title: t.title.clone(),
            });
        }
        if let Some(id) = n.page {
            let Some(p) = readable.page(&ctx.db, id, user).await? else {
                continue;
            };
            page = Some(NoticePage {
                id,
                title: p.title.clone(),
                icon: p.icon.clone(),
                task: p.task,
            });
        }
        let actor = match n.actor {
            Some(a) => {
                let p = crate::profiles::view(ctx, a).await?;
                Some(Author {
                    user: p.user,
                    name: p.name,
                    color: p.color,
                    avatar_url: p.avatar_url,
                })
            }
            None => None,
        };
        out.push(NoticeView {
            id: n.id,
            kind: n.kind,
            actor,
            space: InboxSpace {
                id: space.id,
                name: space.name.clone(),
            },
            task,
            due,
            page,
            at: n.at,
            done: n.done,
        });
    }
    Ok(out)
}

/// Pending notices, for the badge. Counts rows, so one the caller can no longer read still counts until
/// it's marked done; the list hides it. Without `unblocked`, as an older app asks, those are left out.
pub async fn pending_count(db: &QueryDb, user: Id<User>, unblocked: bool) -> Result<u64> {
    let all = db
        .aggregate(Notice::pending_notices)
        .get(|q| q.eq(Notice::user, user).eq(Notice::done, false))
        .await?
        .count;
    if unblocked {
        return Ok(all);
    }
    let hidden = db
        .aggregate(Notice::pending_notices_of_kind)
        .get(|q| {
            q.eq(Notice::user, user)
                .eq(Notice::done, false)
                .eq(Notice::kind, NoticeKind::Unblocked)
        })
        .await?
        .count;
    Ok(all.saturating_sub(hidden))
}

/// Marks one of the caller's notices done (or not done again, for undo).
#[mutation]
pub async fn done(ctx: &MutationCtx, notice: Id<Notice>, done: Option<bool>) -> Result<()> {
    let user = ctx.auth.require_user()?;
    let n = ctx
        .db
        .get(notice)
        .await?
        .filter(|n| n.user == user)
        .ok_or_else(|| user_error("not_found", "That item is gone"))?;
    let done = done.unwrap_or(true);
    if n.done != done {
        ctx.db.patch(n.id, json!({ "done": done })).await?;
    }
    Ok(())
}

/// Marks all of the caller's pending notices done, a bounded batch at a time.
#[mutation]
#[allow(non_snake_case)]
pub async fn doneAll(ctx: &MutationCtx) -> Result<()> {
    let user = ctx.auth.require_user()?;
    let rows = ctx
        .db
        .query::<Notice>()
        .with_index(Notice::by_user_done, |q| {
            q.eq(Notice::user, user).eq(Notice::done, false)
        })
        .take(500)
        .await?;
    for n in rows {
        ctx.db.patch(n.id, json!({ "done": true })).await?;
    }
    Ok(())
}
