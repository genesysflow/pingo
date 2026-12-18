//! A room has one voice session, so its reservations cannot overlap.
use crate::model::*;
use rxferrix::auth::User;
use rxferrix::prelude::*;

#[table(name = "scheduled_calls")]
#[search_index(search_title, search = title)]
#[index(by_room_start = [room, start])]
pub struct ScheduledCall {
    pub room: Id<Room>,
    pub organizer: Id<User>,
    pub title: String,
    pub start: f64,
    pub minutes: u32,
}

#[object]
#[derive(Clone, Debug)]
pub struct CallInfo {
    #[serde(rename = "_id")]
    pub id: Id<ScheduledCall>,
    pub title: String,
    pub organizer: String,
    pub start: f64,
    pub minutes: u32,
    pub can_edit: bool,
}

const MINUTE: f64 = 60_000.0;
const MAX_MINUTES: u32 = 480;

async fn overlapping(
    db: &rxferrix::QueryDb,
    room: Id<Room>,
    from: f64,
    until: f64,
) -> Result<Vec<Doc<ScheduledCall>>> {
    let calls = db
        .query::<ScheduledCall>()
        .with_index(ScheduledCall::by_room_start, |q| {
            q.eq(ScheduledCall::room, room)
                .gt(ScheduledCall::start, from - MAX_MINUTES as f64 * MINUTE)
                .lt(ScheduledCall::start, until)
        })
        .collect()
        .await?;
    Ok(calls
        .into_iter()
        .filter(|c| c.start + c.minutes as f64 * MINUTE > from)
        .collect())
}

#[query]
pub async fn list(ctx: &QueryCtx, room: Id<Room>, from: f64, until: f64) -> Result<Vec<CallInfo>> {
    let user = ctx.auth.require_user()?;
    let (_, perms) = require_room(&ctx.db, room, user, Perm::VIEW).await?;
    if !from.is_finite()
        || !until.is_finite()
        || until <= from
        || until - from > 43.0 * 1440.0 * MINUTE
    {
        return Err(user_error("invalid_range", "Choose up to six weeks"));
    }
    let mut names = std::collections::HashMap::new();
    let mut result = Vec::new();
    for c in overlapping(&ctx.db, room, from, until).await? {
        let name = match names.entry(c.organizer) {
            std::collections::hash_map::Entry::Occupied(e) => e.into_mut(),
            std::collections::hash_map::Entry::Vacant(e) => {
                e.insert(crate::profiles::identity(&ctx.db, c.organizer).await?.0)
            }
        };
        result.push(CallInfo {
            id: c.id,
            title: c.title.clone(),
            organizer: name.clone(),
            start: c.start,
            minutes: c.minutes,
            can_edit: perms.contains(Perm::MANAGE_ROOMS)
                || (c.organizer == user && perms.contains(Perm::SEND)),
        });
    }
    Ok(result)
}

async fn editable(ctx: &MutationCtx, call: Id<ScheduledCall>) -> Result<Doc<ScheduledCall>> {
    let user = ctx.auth.require_user()?;
    let c = ctx
        .db
        .get(call)
        .await?
        .ok_or_else(|| user_error("not_found", "Call no longer exists"))?;
    let (_, perms) = require_room(&ctx.db, c.room, user, Perm::VIEW).await?;
    if !perms.contains(Perm::MANAGE_ROOMS) && !(c.organizer == user && perms.contains(Perm::SEND)) {
        return Err(user_error(
            "forbidden",
            "Only the organizer or a room manager can change this call",
        ));
    }
    Ok(c)
}

#[mutation]
pub async fn save(
    ctx: &MutationCtx,
    room: Id<Room>,
    call: Option<Id<ScheduledCall>>,
    title: String,
    start: f64,
    minutes: u32,
) -> Result<Id<ScheduledCall>> {
    let user = ctx.auth.require_user()?;
    let (r, _) = require_room(
        &ctx.db,
        room,
        user,
        if call.is_some() {
            Perm::VIEW
        } else {
            Perm::SEND
        },
    )
    .await?;
    if !matches!(r.kind, RoomKind::Chat | RoomKind::Stage) {
        return Err(user_error(
            "invalid_room",
            "Schedule calls in chat or stage rooms",
        ));
    }
    let title = title.trim().to_owned();
    if title.is_empty() || title.chars().count() > 120 || !(5..=MAX_MINUTES).contains(&minutes) {
        return Err(user_error(
            "invalid_call",
            "Use a title of 1–120 characters and a duration of 5–480 minutes",
        ));
    }
    if !start.is_finite() || start <= ctx.now() || start > 253402300799999.0 {
        return Err(user_error("invalid_time", "Choose a future start time"));
    }
    let organizer = if let Some(id) = call {
        let old = editable(ctx, id).await?;
        if old.room != room || old.start <= ctx.now() {
            return Err(user_error(
                "invalid_call",
                "Only upcoming calls in this room can be edited",
            ));
        }
        if old.title == title && old.start == start && old.minutes == minutes {
            return Ok(id);
        }
        old.organizer
    } else {
        user
    };
    if overlapping(&ctx.db, room, start, start + minutes as f64 * MINUTE)
        .await?
        .iter()
        .any(|c| Some(c.id) != call)
    {
        return Err(user_error(
            "conflict",
            "Another call is scheduled in this room at that time",
        ));
    }
    let fields = ScheduledCall {
        room,
        organizer,
        title,
        start,
        minutes,
    };
    if let Some(id) = call {
        ctx.db.replace(id, fields).await?;
        Ok(id)
    } else {
        Ok(ctx.db.insert(fields).await?)
    }
}

#[mutation]
pub async fn cancel(ctx: &MutationCtx, call: Id<ScheduledCall>) -> Result<()> {
    let c = editable(ctx, call).await?;
    if c.start <= ctx.now() {
        return Err(user_error("invalid_call", "This call has already started"));
    }
    ctx.db.delete(call).await?;
    Ok(())
}
