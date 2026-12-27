//! Notices: assignment and due-soon items, their access recheck, and the feed badge.
use super::*;
use crate::boards;
use crate::notices::{self, DUE_SOON_MS, NoticeKind};
use crate::tasks;
use std::time::Duration;

const HOUR: f64 = 3_600_000.0;

#[internal_query]
async fn clock(ctx: &QueryCtx) -> Result<f64> {
    Ok(ctx.now())
}
async fn now(f: &Fixture) -> f64 {
    f.t.app().query::<clock>(()).await.unwrap()
}
async fn board(f: &Fixture, room: Option<Id<Room>>) -> Id<boards::Board> {
    f.t.as_user(f.ann)
        .mutation::<boards::create>((f.space, "Work".into(), None, room))
        .await
        .unwrap()
}
async fn create(
    f: &Fixture,
    board: Id<boards::Board>,
    title: &str,
    assignees: Vec<Id<User>>,
    due: Option<f64>,
) -> tasks::Created {
    f.t.as_user(f.ann)
        .mutation::<tasks::create>((
            board,
            title.to_string(),
            None,
            Some(assignees),
            None,
            due,
            None,
            None,
            None,
        ))
        .await
        .unwrap()
}
async fn feed(f: &Fixture, who: Id<User>) -> Vec<(NoticeKind, String)> {
    f.t.as_user(who)
        .query::<notices::list>((None, Some(true)))
        .await
        .unwrap()
        .into_iter()
        .map(|n| (n.kind, n.task.map(|t| t.title).unwrap_or_default()))
        .collect()
}
async fn assign(f: &Fixture, task: Id<tasks::Task>, who: Id<User>, on: bool) {
    f.t.as_user(f.ann)
        .mutation::<tasks::assign>((task, who, on))
        .await
        .unwrap();
}
async fn badge(f: &Fixture, who: Id<User>) -> u64 {
    f.t.as_user(who)
        .query::<inbox::feedCount>((Some(true),))
        .await
        .unwrap()
}

#[tokio::test]
async fn assignments_notify_once_skip_yourself_and_withdraw_when_undone() {
    let f = fixture().await;
    let b = board(&f, None).await;
    let t = create(&f, b, "Write the brief", vec![f.bob, f.ann], None).await;
    // Bob hears about it from Ann; Ann assigned herself, so she doesn't.
    let items =
        f.t.as_user(f.bob)
            .query::<notices::list>((None, Some(true)))
            .await
            .unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].kind, NoticeKind::Assigned);
    assert_eq!(
        items[0].actor.as_ref().map(|a| a.name.as_str()),
        Some("Ann")
    );
    assert_eq!(
        items[0].task.as_ref().map(|t| t.key.as_str()),
        Some(t.key.as_str())
    );
    assert!(feed(&f, f.ann).await.is_empty());
    assert_eq!(badge(&f, f.bob).await, 1);

    // Unassigning before Bob looked withdraws it; assigning again brings back one item, not two.
    assign(&f, t.id, f.bob, false).await;
    assert!(feed(&f, f.bob).await.is_empty());
    assign(&f, t.id, f.bob, true).await;
    assign(&f, t.id, f.bob, false).await;
    assign(&f, t.id, f.bob, true).await;
    assert_eq!(feed(&f, f.bob).await.len(), 1);

    // Done clears the badge and the default list; `includeDone` still shows it, and undo brings it back.
    let id =
        f.t.as_user(f.bob)
            .query::<notices::list>((None, Some(true)))
            .await
            .unwrap()[0]
            .id;
    f.t.as_user(f.bob)
        .mutation::<notices::done>((id, None))
        .await
        .unwrap();
    assert_eq!(badge(&f, f.bob).await, 0);
    assert!(feed(&f, f.bob).await.is_empty());
    let all =
        f.t.as_user(f.bob)
            .query::<notices::list>((Some(true), Some(true)))
            .await
            .unwrap();
    assert!(all.len() == 1 && all[0].done);
    f.t.as_user(f.bob)
        .mutation::<notices::done>((id, Some(false)))
        .await
        .unwrap();
    assert_eq!(badge(&f, f.bob).await, 1);
    // Nobody else can touch it.
    let err =
        f.t.as_user(f.ann)
            .mutation::<notices::done>((id, None))
            .await
            .unwrap_err();
    assert_eq!(code(err), "not_found");
    f.t.as_user(f.bob)
        .mutation::<notices::doneAll>(())
        .await
        .unwrap();
    assert_eq!(badge(&f, f.bob).await, 0);
}

#[tokio::test]
async fn notices_hide_tasks_the_reader_cannot_open() {
    let f = fixture().await;
    let secret =
        f.t.as_user(f.ann)
            .mutation::<rooms::create>((f.space, "secret".into(), None, RoomKind::Chat, true))
            .await
            .unwrap();
    let b = board(&f, Some(secret)).await;
    // Bob is a space member, so he can be assigned, but the board lives in a room he isn't in.
    create(&f, b, "Acquisition", vec![f.bob], None).await;
    assert!(feed(&f, f.bob).await.is_empty());
    // A mention in a room he can read still counts next to it.
    send(&f, f.ann, "@Bob hello").await;
    assert!(badge(&f, f.bob).await >= 1);
}

#[tokio::test]
async fn due_soon_fires_a_day_before_for_current_assignees_and_follows_date_changes() {
    let f = fixture().await;
    let b = board(&f, None).await;
    let start = now(&f).await;
    let t = create(&f, b, "Ship it", vec![f.bob], Some(start + 48.0 * HOUR)).await;
    // The assignment notice only; nothing due yet.
    f.t.run_due_jobs().await.unwrap();
    assert_eq!(
        feed(&f, f.bob).await,
        [(NoticeKind::Assigned, "Ship it".into())]
    );
    f.t.as_user(f.bob)
        .mutation::<notices::doneAll>(())
        .await
        .unwrap();

    // Moving the date out a day: the old job finds a different date and does nothing.
    f.t.as_user(f.ann)
        .mutation::<tasks::update>((t.id, None, None, Some(start + 72.0 * HOUR), None, None))
        .await
        .unwrap();
    f.t.advance_time(Duration::from_secs(25 * 3600))
        .await
        .unwrap();
    assert!(feed(&f, f.bob).await.is_empty());
    // A day before the new date it fires, for whoever is assigned then.
    assign(&f, t.id, f.ann, true).await;
    f.t.advance_time(Duration::from_secs(24 * 3600))
        .await
        .unwrap();
    assert_eq!(
        feed(&f, f.bob).await,
        [(NoticeKind::DueSoon, "Ship it".into())]
    );
    assert_eq!(
        feed(&f, f.ann).await,
        [(NoticeKind::DueSoon, "Ship it".into())]
    );
    let item =
        f.t.as_user(f.bob)
            .query::<notices::list>((None, Some(true)))
            .await
            .unwrap()
            .remove(0);
    assert_eq!(item.due, Some(start + 72.0 * HOUR));
}

#[tokio::test]
async fn a_date_less_than_a_day_away_notifies_at_once_and_closed_or_cleared_tasks_never_do() {
    let f = fixture().await;
    let b = board(&f, None).await;
    let start = now(&f).await;
    create(&f, b, "Tonight", vec![f.bob], Some(start + 3.0 * HOUR)).await;
    let cleared = create(&f, b, "Cleared", vec![f.bob], Some(start + 2.0 * HOUR)).await;
    f.t.as_user(f.ann)
        .mutation::<tasks::update>((cleared.id, None, None, None, Some(true), None))
        .await
        .unwrap();
    // Already past: not "soon".
    create(&f, b, "Yesterday", vec![f.bob], Some(start - 24.0 * HOUR)).await;
    // Created straight into a closed column.
    let info = f.t.as_user(f.ann).query::<boards::get>((b,)).await.unwrap();
    let done = info
        .columns
        .iter()
        .find(|c| c.category.closed())
        .unwrap()
        .id;
    f.t.as_user(f.ann)
        .mutation::<tasks::create>((
            b,
            "Finished".to_string(),
            Some(done),
            Some(vec![f.bob]),
            None,
            Some(start + 3.0 * HOUR),
            None,
            None,
            None,
        ))
        .await
        .unwrap();
    f.t.run_due_jobs().await.unwrap();
    let due: Vec<_> = feed(&f, f.bob)
        .await
        .into_iter()
        .filter(|(k, _)| *k == NoticeKind::DueSoon)
        .map(|(_, t)| t)
        .collect();
    assert_eq!(due, ["Tonight"]);
    const { assert!(DUE_SOON_MS > 3.0 * HOUR) };
}

async fn flush(f: &Fixture, page: Id<crate::pages::Page>, refs: Vec<String>, author: Id<User>) {
    f.t.app()
        .mutation::<crate::docs::append>((
            page.to_string(),
            Some(Bytes::from(vec![0u8, 0])),
            None,
            "notes".to_string(),
            refs,
            vec![author.to_string()],
        ))
        .await
        .unwrap();
}
async fn new_page(f: &Fixture, room: Option<Id<Room>>, title: &str) -> Id<crate::pages::Page> {
    f.t.as_user(f.ann)
        .mutation::<crate::pages::create>((f.space, None, room, title.into(), None))
        .await
        .unwrap()
}

#[tokio::test]
async fn a_new_mention_in_a_page_notifies_readers_once() {
    let f = fixture().await;
    let plan = new_page(&f, None, "Plan").await;
    let bob = format!("u:{}", f.bob);
    flush(&f, plan, vec![bob.clone(), format!("u:{}", f.ann)], f.ann).await;
    let items =
        f.t.as_user(f.bob)
            .query::<notices::list>((None, Some(true)))
            .await
            .unwrap();
    assert_eq!(items.len(), 1);
    assert_eq!(items[0].kind, NoticeKind::MentionedInPage);
    assert_eq!(
        items[0].page.as_ref().map(|p| p.title.as_str()),
        Some("Plan")
    );
    assert_eq!(
        items[0].actor.as_ref().map(|a| a.name.as_str()),
        Some("Ann")
    );
    // Ann mentioned herself: nothing.
    assert!(feed(&f, f.ann).await.is_empty());
    // Later flushes that still contain the mention don't notify again, even after Bob dealt with it.
    f.t.as_user(f.bob)
        .mutation::<notices::doneAll>(())
        .await
        .unwrap();
    flush(&f, plan, vec![bob.clone()], f.ann).await;
    assert_eq!(badge(&f, f.bob).await, 0);

    // A private page never notifies someone who can't open it, and outsiders aren't indexed at all.
    let secret =
        f.t.as_user(f.ann)
            .mutation::<rooms::create>((f.space, "secret".into(), None, RoomKind::Chat, true))
            .await
            .unwrap();
    let hidden = new_page(&f, Some(secret), "Hidden").await;
    flush(&f, hidden, vec![bob, format!("u:{}", f.eve)], f.ann).await;
    assert_eq!(badge(&f, f.bob).await, 0);
    assert_eq!(badge(&f, f.eve).await, 0);
}
