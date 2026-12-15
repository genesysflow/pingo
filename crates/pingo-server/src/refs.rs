//! References between things (docs/WORK_PLAN.md §3.3): a message linking a task, a task created from a
//! message. Written when the source is written, read for chips under messages and "Referenced in".
//!
//! Keys are short strings (`m:<id>`, `t:<id>`, `p:<id>` for pages, `b:<id>` for boards, `u:<id>` for people
//! mentioned in a page), so one pair of indexes serves every kind of source and target.
use crate::boards::Readable;
use crate::boards::StatusCategory;
use crate::model::*;
use crate::tasks::{self, Task};
use rxferrix::QueryDb;
use rxferrix::auth::User;
use rxferrix::prelude::*;

#[table(name = "refs")]
#[index(by_source = [source, kind])]
#[index(by_target = [target])]
pub struct Ref {
    pub space: Option<Id<Space>>,
    pub source: String,
    pub target: String,
    /// `link` (written in the text, replaced on edit) or `created` (a task made from the message).
    pub kind: String,
}

/// A task chip under a message. Tasks the reader can't see show as "Private task".
#[object]
#[derive(Clone, Debug)]
pub struct TaskLink {
    pub task: Id<Task>,
    pub created: bool,
    pub private: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub key: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub status_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub category: Option<StatusCategory>,
    pub assignees: Vec<Id<User>>,
}

const MAX_LINKS: usize = 10;

/// A page chip under a message. Pages the reader can't open show as "Private page".
#[object]
#[derive(Clone, Debug)]
pub struct PageLink {
    pub page: Id<crate::pages::Page>,
    pub private: bool,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub title: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub icon: Option<String>,
}

pub fn message_key(m: Id<Message>) -> String {
    format!("m:{m}")
}
pub fn task_key(t: Id<Task>) -> String {
    format!("t:{t}")
}
pub fn page_key(p: Id<crate::pages::Page>) -> String {
    format!("p:{p}")
}

/// `(space id or slug, task number)` for every `/s/<slug>/t/<PREFIX>-<n>` in the text, in order, deduplicated.
pub fn task_links(body: &str) -> Vec<(String, u32)> {
    let mut out: Vec<(String, u32)> = Vec::new();
    let mut rest = body;
    while let Some(at) = rest.find("/s/") {
        rest = &rest[at + 3..];
        let Some((slug, tail)) = rest.split_once('/') else {
            break;
        };
        let Some(tail) = tail.strip_prefix("t/") else {
            continue;
        };
        let key: String = tail
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric() || *c == '-')
            .collect();
        let valid_slug = !slug.is_empty()
            && slug.len() <= 64
            && slug
                .chars()
                .all(|c| c.is_ascii_alphanumeric() || c == '-' || c == '_');
        if let (true, Some((_, n))) = (valid_slug, key.rsplit_once('-'))
            && let Ok(n) = n.parse::<u32>()
            && !out.iter().any(|(s, m)| s == slug && *m == n)
        {
            out.push((slug.to_owned(), n));
        }
        if out.len() >= MAX_LINKS {
            break;
        }
    }
    out
}

/// Page ids from every `/s/<space>/p/<id>` in the text, in order, deduplicated. Page links carry the id,
/// so the space segment isn't needed to find them.
pub fn page_links(body: &str) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    let mut rest = body;
    while let Some(at) = rest.find("/s/") {
        rest = &rest[at + 3..];
        let Some((_, tail)) = rest.split_once('/') else {
            break;
        };
        let Some(tail) = tail.strip_prefix("p/") else {
            continue;
        };
        let id: String = tail
            .chars()
            .take_while(|c| c.is_ascii_alphanumeric())
            .take(64)
            .collect();
        if !id.is_empty() && !out.contains(&id) {
            out.push(id);
        }
        if out.len() >= MAX_LINKS {
            break;
        }
    }
    out
}

/// The app's routes carry the space id; links typed by hand may use the slug. Either works.
async fn resolve(db: &QueryDb, segment: &str, number: u32) -> Result<Option<Doc<Task>>> {
    let by_id = match segment.parse::<Id<Space>>() {
        Ok(id) => db.get(id).await.ok().flatten(),
        Err(_) => None,
    };
    let space = match by_id {
        Some(s) => Some(s),
        None => {
            db.query::<Space>()
                .with_index(Space::by_slug, |q| q.eq(Space::slug, segment.to_owned()))
                .first()
                .await?
        }
    };
    let Some(space) = space else {
        return Ok(None);
    };
    db.query::<Task>()
        .with_index(Task::by_space_number, |q| {
            q.eq(Task::space, space.id).eq(Task::number, number)
        })
        .first()
        .await
}

/// Replaces the message's `link` refs with the tasks its text links to now. Skips no-op writes.
pub async fn index_message(ctx: &MutationCtx, message: Id<Message>, body: &str) -> Result<()> {
    let source = message_key(message);
    let mut want = Vec::new();
    for (slug, n) in task_links(body) {
        if let Some(t) = resolve(&ctx.db, &slug, n).await? {
            want.push((task_key(t.id), t.space));
        }
    }
    for id in page_links(body) {
        if let Ok(id) = id.parse::<Id<crate::pages::Page>>()
            && let Some(p) = ctx.db.get(id).await?
        {
            want.push((page_key(p.id), p.space));
        }
    }
    let have = ctx
        .db
        .query::<Ref>()
        .with_index(Ref::by_source, |q| {
            q.eq(Ref::source, source.clone())
                .eq(Ref::kind, "link".to_owned())
        })
        .take(MAX_LINKS * 2)
        .await?;
    for r in &have {
        if !want.iter().any(|(t, _)| *t == r.target) {
            ctx.db.delete(r.id).await?;
        }
    }
    for (target, space) in want {
        if !have.iter().any(|r| r.target == target) {
            ctx.db
                .insert(Ref {
                    space: Some(space),
                    source: source.clone(),
                    target,
                    kind: "link".into(),
                })
                .await?;
        }
    }
    Ok(())
}

/// Records that `task` was created from `message`, so the message shows its chip.
pub async fn created_from(
    ctx: &MutationCtx,
    message: Id<Message>,
    task: Id<Task>,
    space: Id<Space>,
) -> Result<()> {
    ctx.db
        .insert(Ref {
            space: Some(space),
            source: message_key(message),
            target: task_key(task),
            kind: "created".into(),
        })
        .await?;
    Ok(())
}

fn parse_task(target: &str) -> Option<Id<Task>> {
    target.strip_prefix("t:")?.parse().ok()
}

/// Task and page chips for a message, as `me` may see them, from one read of its refs.
pub async fn chips(
    db: &QueryDb,
    me: Id<User>,
    message: Id<Message>,
) -> Result<(Vec<TaskLink>, Vec<PageLink>)> {
    let rows = db
        .query::<Ref>()
        .with_index(Ref::by_source, |q| q.eq(Ref::source, message_key(message)))
        .take(MAX_LINKS * 3)
        .await?;
    let mut boards = Readable::default();
    let mut pages = crate::pages::Readable::default();
    let (mut tasks_out, mut pages_out): (Vec<TaskLink>, Vec<PageLink>) = (Vec::new(), Vec::new());
    for r in rows {
        if let Some(id) = parse_task(&r.target) {
            if let Some(existing) = tasks_out.iter_mut().find(|l| l.task == id) {
                existing.created |= r.kind == "created";
                continue;
            }
            let Some(t) = db.get(id).await? else { continue };
            tasks_out.push(task_link(db, me, &mut boards, &t, r.kind == "created").await?);
        } else if let Some(id) = r.target.strip_prefix("p:").and_then(|p| p.parse().ok()) {
            pages_out.push(match pages.page(db, id, me).await? {
                Some(p) => PageLink {
                    page: id,
                    private: false,
                    title: Some(p.title.clone()),
                    icon: p.icon.clone(),
                },
                None => PageLink {
                    page: id,
                    private: true,
                    title: None,
                    icon: None,
                },
            });
        }
    }
    Ok((tasks_out, pages_out))
}

/// A task chip as `me` may see it: everything, or just "Private task" when its board is closed to them.
pub async fn task_link(
    db: &QueryDb,
    me: Id<User>,
    readable: &mut Readable,
    t: &Doc<Task>,
    created: bool,
) -> Result<TaskLink> {
    let visible = match readable.board(db, t.board, me).await? {
        Some(_) => db.get(t.status).await?,
        None => None,
    };
    Ok(match visible {
        Some(s) if !t.archived => TaskLink {
            task: t.id,
            created,
            private: false,
            key: Some(format!(
                "{}-{}",
                tasks::prefix(db, t.space).await?,
                t.number
            )),
            title: Some(t.title.clone()),
            status_name: Some(s.name.clone()),
            category: Some(s.category),
            assignees: t.assignees.clone(),
        },
        _ => TaskLink {
            task: t.id,
            created,
            private: true,
            key: None,
            title: None,
            status_name: None,
            category: None,
            assignees: Vec::new(),
        },
    })
}

/// Messages that reference a task, newest first.
pub async fn sources(db: &QueryDb, task: Id<Task>) -> Result<Vec<Doc<Ref>>> {
    let mut rows = db
        .query::<Ref>()
        .with_index(Ref::by_target, |q| q.eq(Ref::target, task_key(task)))
        .take(100)
        .await?;
    rows.reverse();
    Ok(rows)
}

#[cfg(test)]
mod tests {
    use super::task_links;

    #[test]
    fn finds_task_links_in_markdown() {
        let body = "See [FW-12](/s/fieldwork/t/FW-12) and https://pingo.app/s/fieldwork/t/FW-3, \
                    again /s/fieldwork/t/FW-12, not /s/fieldwork/r/abc or /s/x/t/nope or /s//t/A-1";
        assert_eq!(
            task_links(body),
            [("fieldwork".to_string(), 12), ("fieldwork".to_string(), 3)]
        );
    }
}
