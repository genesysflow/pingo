//! W0 spike (feature `work-spike`): a 500-card board, to compare one subscription per board with one per
//! column (docs/WORK_PLAN.md §4.1) and to try optimistic moves. Not part of the shipped API.
use crate::model::*;
use crate::spike_rank::between;
use rxferrix::auth::User;
use rxferrix::prelude::*;

pub const COLUMNS: u32 = 5;
const COLUMN_TAKE: usize = 200;

#[table(name = "spike_tasks")]
#[index(by_column = [space, archived, status, rank])]
#[aggregate(spike_per_column, group = [space, archived, status])]
pub struct SpikeTask {
    pub space: Id<Space>,
    pub status: u32,
    pub rank: String,
    pub title: String,
    pub assignee: Option<Id<User>>,
    pub priority: u32,
    pub archived: bool,
}

#[object]
#[derive(Clone, Debug)]
pub struct Card {
    #[serde(rename = "_id")]
    pub id: Id<SpikeTask>,
    pub status: u32,
    pub rank: String,
    pub title: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    #[ts(optional)]
    pub assignee: Option<Id<User>>,
    pub priority: u32,
}

#[object]
#[derive(Clone, Debug)]
pub struct Column {
    pub status: u32,
    pub cards: Vec<Card>,
    pub count: u32,
}

#[mutation]
pub async fn seed(ctx: &MutationCtx, space: Id<Space>, n: u32) -> Result<()> {
    let user = ctx.auth.require_user()?;
    require_perm(&ctx.db, space, user, Perm::MANAGE_SPACE).await?;
    let mut last: Vec<Option<String>> = vec![None; COLUMNS as usize];
    for i in 0..n.min(2000) {
        let status = i % COLUMNS;
        let rank = between(last[status as usize].as_deref(), None).expect("append");
        last[status as usize] = Some(rank.clone());
        ctx.db
            .insert(SpikeTask {
                space,
                status,
                rank,
                title: format!(
                    "Task {i}: tidy the {} module",
                    ["auth", "chat", "voice", "docs"][i as usize % 4]
                ),
                assignee: (i % 3 == 0).then_some(user),
                priority: i % 4,
                archived: false,
            })
            .await?;
    }
    Ok(())
}

async fn read_column(ctx: &QueryCtx, space: Id<Space>, status: u32) -> Result<Column> {
    let rows = ctx
        .db
        .query::<SpikeTask>()
        .with_index(SpikeTask::by_column, |q| {
            q.eq(SpikeTask::space, space)
                .eq(SpikeTask::archived, false)
                .eq(SpikeTask::status, status)
        })
        .take(COLUMN_TAKE)
        .await?;
    let count = ctx
        .db
        .aggregate(SpikeTask::spike_per_column)
        .get(|g| {
            g.eq(SpikeTask::space, space)
                .eq(SpikeTask::archived, false)
                .eq(SpikeTask::status, status)
        })
        .await?
        .count as u32;
    Ok(Column {
        status,
        count,
        cards: rows
            .into_iter()
            .map(|t| Card {
                id: t.id,
                status: t.status,
                rank: t.rank.clone(),
                title: t.title.clone(),
                assignee: t.assignee,
                priority: t.priority,
            })
            .collect(),
    })
}

/// One subscription for the whole board: any move reruns and resends every column.
#[query]
pub async fn board(ctx: &QueryCtx, space: Id<Space>) -> Result<Vec<Column>> {
    let user = ctx.auth.require_user()?;
    require_perm(&ctx.db, space, user, Perm::VIEW).await?;
    let mut out = Vec::new();
    for status in 0..COLUMNS {
        out.push(read_column(ctx, space, status).await?);
    }
    Ok(out)
}

/// One subscription per column: a move reruns only the columns it left and entered.
#[query]
pub async fn column(ctx: &QueryCtx, space: Id<Space>, status: u32) -> Result<Column> {
    let user = ctx.auth.require_user()?;
    require_perm(&ctx.db, space, user, Perm::VIEW).await?;
    read_column(ctx, space, status).await
}

/// Moves a card between its new neighbours' ranks (as the mover's view shows them).
#[mutation]
pub async fn move_task(
    ctx: &MutationCtx,
    task: Id<SpikeTask>,
    status: u32,
    before: Option<String>,
    after: Option<String>,
) -> Result<String> {
    let user = ctx.auth.require_user()?;
    let t = ctx
        .db
        .get(task)
        .await?
        .ok_or_else(|| user_error("not_found", "Task no longer exists"))?;
    require_perm(&ctx.db, t.space, user, Perm::SEND).await?;
    if status >= COLUMNS {
        return Err(user_error("not_found", "No such column"));
    }
    let mut rank = between(before.as_deref(), after.as_deref())
        .ok_or_else(|| user_error("stale_rank", "The board changed; try again"))?;
    // Two people dropping into the same gap send the same neighbours, so the bisection lands on the same
    // key. The single writer serializes moves: if the key is taken, bisect again towards the next card.
    for _ in 0..8 {
        let taken = ctx
            .db
            .query::<SpikeTask>()
            .with_index(SpikeTask::by_column, |q| {
                q.eq(SpikeTask::space, t.space)
                    .eq(SpikeTask::archived, false)
                    .eq(SpikeTask::status, status)
                    .eq(SpikeTask::rank, rank.clone())
            })
            .first()
            .await?;
        if taken.is_none_or(|other| other.id == task) {
            break;
        }
        let next = ctx
            .db
            .query::<SpikeTask>()
            .with_index(SpikeTask::by_column, |q| {
                q.eq(SpikeTask::space, t.space)
                    .eq(SpikeTask::archived, false)
                    .eq(SpikeTask::status, status)
                    .gt(SpikeTask::rank, rank.clone())
            })
            .first()
            .await?;
        rank = between(Some(&rank), next.as_ref().map(|n| n.rank.as_str()))
            .ok_or_else(|| user_error("stale_rank", "The board changed; try again"))?;
    }
    if t.status != status || t.rank != rank {
        ctx.db
            .patch(task, json!({ "status": status, "rank": rank }))
            .await?;
    }
    Ok(rank)
}

#[cfg(test)]
#[path = "spike_board_tests.rs"]
mod tests;
