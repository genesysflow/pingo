//! One search box over a space: messages, tasks and pages, each filtered for what the caller may read by
//! the search it reuses.
use crate::docs::PageHit;
use crate::messages::MessageView;
use crate::model::*;
use crate::tasks::TaskHit;
use rxferrix::prelude::*;

#[object]
#[derive(Clone, Debug)]
pub struct SearchResults {
    pub messages: Vec<MessageView>,
    pub tasks: Vec<TaskHit>,
    pub pages: Vec<PageHit>,
}

/// `messages.search`, `tasks.search` and `docs.search` in one round trip, for the palette.
#[query]
pub async fn all(ctx: &QueryCtx, space: Id<Space>, text: String) -> Result<SearchResults> {
    Ok(SearchResults {
        messages: crate::messages::search(ctx, space, text.clone()).await?,
        tasks: crate::tasks::search(ctx, space, text.clone()).await?,
        pages: crate::docs::search(ctx, space, text).await?,
    })
}
