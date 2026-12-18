//! Messages and calls share the same room visibility check before limiting search results.
use crate::calendar::ScheduledCall;
use crate::docs::PageHit;
use crate::messages::MessageView;
use crate::model::*;
use crate::tasks::TaskHit;
use rxferrix::prelude::*;

#[object]
#[derive(Clone, Debug)]
pub struct CallHit {
    pub id: Id<ScheduledCall>,
    pub room: Id<Room>,
    pub title: String,
    pub start: f64,
}

#[object]
#[derive(Clone, Debug)]
pub struct SearchResults {
    pub calls: Vec<CallHit>,
    pub messages: Vec<MessageView>,
    pub tasks: Vec<TaskHit>,
    pub pages: Vec<PageHit>,
}

#[query]
pub async fn all(ctx: &QueryCtx, space: Id<Space>, text: String) -> Result<SearchResults> {
    let user = ctx.auth.require_user()?;
    require_perm(&ctx.db, space, user, Perm::VIEW).await?;
    let text = text.trim().to_owned();
    if text.is_empty() {
        return Ok(SearchResults {
            calls: vec![],
            messages: vec![],
            tasks: vec![],
            pages: vec![],
        });
    }
    let rooms = crate::messages::searchable_rooms(ctx, space, user).await?;
    let messages = crate::messages::search_in(ctx, user, text.clone(), rooms.clone()).await?;
    let calls = ctx
        .db
        .query::<ScheduledCall>()
        .with_search_index(ScheduledCall::search_title, |q| {
            q.search(ScheduledCall::title, text.clone())
        })
        .filter(move |c| rooms.contains(&c.room))
        .take(30)
        .await?
        .into_iter()
        .map(|c| CallHit {
            id: c.id,
            room: c.room,
            title: c.title.clone(),
            start: c.start,
        })
        .collect();
    Ok(SearchResults {
        calls,
        messages,
        tasks: crate::tasks::search(ctx, space, text.clone()).await?,
        pages: crate::docs::search(ctx, space, text).await?,
    })
}
