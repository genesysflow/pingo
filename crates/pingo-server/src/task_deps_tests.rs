//! Dependencies between tasks and subtasks: the counts on cards, loops, access, and "unblocked" notices.
use super::*;
use crate::boards::{self, BoardInfo};
use crate::notices::{self, NoticeKind};
use crate::refs::TaskLink;
use crate::tasks::{self, Task, TaskDetail, TaskProgress};

struct Work {
    f: Fixture,
    b: BoardInfo,
}
impl Work {
    async fn new() -> Self {
        let f = fixture().await;
        let b = Self::board(&f, None).await;
        Self { f, b }
    }
    async fn board(f: &Fixture, room: Option<Id<Room>>) -> BoardInfo {
        let ann = f.t.as_user(f.ann);
        let id = ann
            .mutation::<boards::create>((f.space, "Work".into(), None, room))
            .await
            .unwrap();
        ann.query::<boards::get>((id,)).await.unwrap()
    }
    async fn add(&self, b: &BoardInfo, title: &str, parent: Option<Id<Task>>) -> Id<Task> {
        self.f
            .t
            .as_user(self.f.ann)
            .mutation::<tasks::create>((
                b.board.id,
                title.into(),
                None,
                None,
                None,
                None,
                None,
                parent,
                None,
            ))
            .await
            .unwrap()
            .id
    }
    async fn task(&self, title: &str) -> Id<Task> {
        self.add(&self.b, title, None).await
    }
    async fn depend(&self, task: Id<Task>, blocker: Id<Task>, on: bool) -> Result<()> {
        self.f
            .t
            .as_user(self.f.ann)
            .mutation::<tasks::depend>((task, blocker, on))
            .await
    }
    async fn move_to(&self, task: Id<Task>, column: usize) {
        self.f
            .t
            .as_user(self.f.ann)
            .mutation::<tasks::moveTask>((task, self.b.columns[column].id, None, None))
            .await
            .unwrap();
    }
    async fn get(&self, who: Id<User>, task: Id<Task>) -> TaskDetail {
        self.f
            .t
            .as_user(who)
            .query::<tasks::get>((task,))
            .await
            .unwrap()
    }
    async fn blockers(&self, task: Id<Task>) -> Option<u32> {
        self.get(self.f.ann, task).await.card.blockers
    }
    async fn progress(&self, task: Id<Task>) -> Option<(u32, u32)> {
        let p = self.get(self.f.ann, task).await.card.progress;
        p.map(|TaskProgress { done, total }| (done, total))
    }
    /// Bob's "unblocked" items.
    async fn unblocked(&self) -> usize {
        self.f
            .t
            .as_user(self.f.bob)
            .query::<notices::list>((None, Some(true)))
            .await
            .unwrap()
            .iter()
            .filter(|n| n.kind == NoticeKind::Unblocked)
            .count()
    }
}
const TODO: usize = 0;
const DONE: usize = 2;

#[tokio::test]
async fn a_task_is_blocked_until_everything_it_waits_for_closes() {
    let w = Work::new().await;
    let (ship, build, review) = (
        w.task("Ship").await,
        w.task("Build").await,
        w.task("Review").await,
    );
    w.depend(ship, build, true).await.unwrap();
    w.depend(ship, review, true).await.unwrap();
    // Adding it again changes nothing.
    w.depend(ship, review, true).await.unwrap();
    assert_eq!(w.blockers(ship).await, Some(2));
    let d = w.get(w.f.bob, ship).await;
    let titles = |l: &Option<Vec<TaskLink>>| -> Vec<String> {
        l.as_ref()
            .unwrap()
            .iter()
            .map(|l| l.title.clone().unwrap())
            .collect()
    };
    assert_eq!(titles(&d.blocked_by), ["Build", "Review"]);
    assert_eq!(titles(&w.get(w.f.bob, build).await.blocks), ["Ship"]);
    // The board's cards carry the count too.
    let column =
        w.f.t
            .as_user(w.f.bob)
            .query::<tasks::column>((w.b.board.id, w.b.columns[TODO].id, None))
            .await
            .unwrap();
    assert_eq!(column.cards[0].blockers, Some(2));
    assert_eq!(column.cards[1].blockers, None);

    w.move_to(build, DONE).await;
    assert_eq!(w.blockers(ship).await, Some(1));
    // Reopening, archiving and restoring count as well.
    w.move_to(build, TODO).await;
    assert_eq!(w.blockers(ship).await, Some(2));
    let ann = w.f.t.as_user(w.f.ann);
    ann.mutation::<tasks::archive>((build,)).await.unwrap();
    assert_eq!(w.blockers(ship).await, Some(1));
    assert_eq!(titles(&w.get(w.f.ann, ship).await.blocked_by), ["Review"]);
    ann.mutation::<tasks::restore>((build,)).await.unwrap();
    assert_eq!(w.blockers(ship).await, Some(2));
    // So does a bulk move.
    ann.mutation::<tasks::moveMany>((
        vec![build, review],
        Some(w.b.columns[DONE].id),
        None,
        None,
        None,
    ))
    .await
    .unwrap();
    assert_eq!(w.blockers(ship).await, None);
    // Closed blockers stay listed; removing one from a task that isn't blocked is fine.
    w.depend(ship, build, false).await.unwrap();
    assert_eq!(titles(&w.get(w.f.ann, ship).await.blocked_by), ["Review"]);
    // A blocked task can still be moved: the block is shown, not enforced.
    w.move_to(review, TODO).await;
    assert_eq!(w.blockers(ship).await, Some(1));
    w.move_to(ship, DONE).await;
}

#[tokio::test]
async fn moving_a_blocker_to_a_board_that_closes_or_reopens_it_counts() {
    let w = Work::new().await;
    let (ship, build) = (w.task("Ship").await, w.task("Build").await);
    w.depend(ship, build, true).await.unwrap();
    let ann = w.f.t.as_user(w.f.ann);
    // A board whose only "To do" is a closed column: moving there by name closes the task.
    let other = Work::board(&w.f, None).await;
    ann.mutation::<boards::updateColumn>((
        other.columns[TODO].id,
        Some("Later".into()),
        None,
        None,
        None,
    ))
    .await
    .unwrap();
    ann.mutation::<boards::updateColumn>((
        other.columns[DONE].id,
        Some("To do".into()),
        None,
        None,
        None,
    ))
    .await
    .unwrap();
    ann.mutation::<tasks::moveToBoard>((build, other.board.id))
        .await
        .unwrap();
    assert_eq!(w.blockers(ship).await, None);
    ann.mutation::<tasks::moveToBoard>((build, w.b.board.id))
        .await
        .unwrap();
    assert_eq!(w.blockers(ship).await, Some(1));
}

#[tokio::test]
async fn dependencies_never_loop_or_leave_the_space() {
    let w = Work::new().await;
    let (a, b, c) = (w.task("A").await, w.task("B").await, w.task("C").await);
    assert_eq!(code(w.depend(a, a, true).await.unwrap_err()), "loop");
    w.depend(a, b, true).await.unwrap();
    assert_eq!(code(w.depend(b, a, true).await.unwrap_err()), "loop");
    w.depend(b, c, true).await.unwrap();
    assert_eq!(code(w.depend(c, a, true).await.unwrap_err()), "loop");
    // A diamond isn't a loop.
    w.depend(a, c, true).await.unwrap();
    // Once the chain is cut, the other direction works.
    w.depend(a, b, false).await.unwrap();
    w.depend(a, c, false).await.unwrap();
    w.depend(c, a, true).await.unwrap();

    let ann = w.f.t.as_user(w.f.ann);
    let space = ann
        .mutation::<spaces::create>(("Elsewhere".into(), None))
        .await
        .unwrap();
    let board = ann
        .mutation::<boards::create>((space, "Other".into(), None, None))
        .await
        .unwrap();
    let there = ann.query::<boards::get>((board,)).await.unwrap();
    let far = w.add(&there, "Far", None).await;
    assert_eq!(code(w.depend(a, far, true).await.unwrap_err()), "not_found");
    // Eve isn't in the space.
    let err =
        w.f.t
            .as_user(w.f.eve)
            .mutation::<tasks::depend>((b, a, true))
            .await
            .unwrap_err();
    assert_eq!(code(err), "forbidden");
}

#[tokio::test]
async fn a_blocker_on_a_private_board_shows_no_details_but_can_be_removed() {
    let w = Work::new().await;
    let secret_room =
        w.f.t
            .as_user(w.f.ann)
            .mutation::<rooms::create>((w.f.space, "secret".into(), None, RoomKind::Chat, true))
            .await
            .unwrap();
    let secret = Work::board(&w.f, Some(secret_room)).await;
    let hidden = w.add(&secret, "Hush", None).await;
    let ship = w.task("Ship").await;
    let bob = w.f.t.as_user(w.f.bob);
    // Bob can't point at what he can't read.
    let err = bob
        .mutation::<tasks::depend>((ship, hidden, true))
        .await
        .unwrap_err();
    assert_eq!(code(err), "forbidden");
    w.depend(ship, hidden, true).await.unwrap();
    let d = w.get(w.f.bob, ship).await;
    let link = &d.blocked_by.as_ref().unwrap()[0];
    assert!(link.private && link.title.is_none() && link.key.is_none());
    assert_eq!(d.card.blockers, Some(1));
    // Neither does the history name it.
    assert!(!serde_json::to_string(&d).unwrap().contains("Hush"));
    bob.mutation::<tasks::depend>((ship, hidden, false))
        .await
        .unwrap();
    assert_eq!(w.blockers(ship).await, None);
}

#[tokio::test]
async fn assignees_hear_when_the_last_blocker_closes() {
    let w = Work::new().await;
    let (ship, build, review) = (
        w.task("Ship").await,
        w.task("Build").await,
        w.task("Review").await,
    );
    let ann = w.f.t.as_user(w.f.ann);
    ann.mutation::<tasks::assign>((ship, w.f.bob, true))
        .await
        .unwrap();
    w.depend(ship, build, true).await.unwrap();
    w.depend(ship, review, true).await.unwrap();
    w.move_to(build, DONE).await;
    assert_eq!(w.unblocked().await, 0, "one is still open");
    w.move_to(review, DONE).await;
    assert_eq!(w.unblocked().await, 1);
    // Apps that don't know the kind don't get it.
    let old =
        w.f.t
            .as_user(w.f.bob)
            .query::<notices::list>((None, None))
            .await
            .unwrap();
    assert!(old.iter().all(|n| n.kind != NoticeKind::Unblocked));
    // Nor does their badge count it: it always matches their list.
    let bob = w.f.t.as_user(w.f.bob);
    let badge = bob.query::<inbox::feedCount>((None,)).await.unwrap();
    assert_eq!(badge, old.len() as u64);
    let badge = bob.query::<inbox::feedCount>((Some(true),)).await.unwrap();
    assert_eq!(badge, old.len() as u64 + 1);
    // Blocked again before Bob looked: the news no longer holds.
    w.move_to(review, TODO).await;
    assert_eq!(w.unblocked().await, 0);
    // Dropping the dependency is an edit, not news; closing your own blocker isn't either.
    w.depend(ship, review, false).await.unwrap();
    assert_eq!(w.unblocked().await, 0);
    w.depend(ship, review, true).await.unwrap();
    w.f.t
        .as_user(w.f.bob)
        .mutation::<tasks::moveTask>((review, w.b.columns[DONE].id, None, None))
        .await
        .unwrap();
    assert_eq!(w.unblocked().await, 0);
    // Nor is a closed task coming unblocked.
    w.move_to(review, TODO).await;
    w.move_to(ship, DONE).await;
    w.move_to(review, DONE).await;
    assert_eq!(w.unblocked().await, 0);
}

#[tokio::test]
async fn parents_count_their_subtasks() {
    let w = Work::new().await;
    let launch = w.task("Launch").await;
    assert_eq!(w.progress(launch).await, None);
    let post = w.add(&w.b, "Post", Some(launch)).await;
    let video = w.add(&w.b, "Video", Some(launch)).await;
    assert_eq!(w.progress(launch).await, Some((0, 2)));
    w.move_to(post, DONE).await;
    assert_eq!(w.progress(launch).await, Some((1, 2)));
    let d = w.get(w.f.bob, launch).await;
    let titles: Vec<_> = d
        .subtasks
        .unwrap()
        .into_iter()
        .map(|l| l.title.unwrap())
        .collect();
    assert_eq!(titles, ["Post", "Video"]);
    let d = w.get(w.f.bob, post).await;
    assert_eq!(d.card.parent, Some(launch));
    assert_eq!(d.parent_task.unwrap().title.as_deref(), Some("Launch"));
    let ann = w.f.t.as_user(w.f.ann);
    ann.mutation::<tasks::archive>((video,)).await.unwrap();
    assert_eq!(w.progress(launch).await, Some((1, 1)));
    ann.mutation::<tasks::archive>((post,)).await.unwrap();
    assert_eq!(w.progress(launch).await, None);
    ann.mutation::<tasks::restore>((video,)).await.unwrap();
    assert_eq!(w.progress(launch).await, Some((0, 1)));
}

#[tokio::test]
async fn a_task_restored_after_its_done_column_went_blocks_again() {
    let w = Work::new().await;
    let (ship, build) = (w.task("Ship").await, w.task("Build").await);
    w.depend(ship, build, true).await.unwrap();
    let ann = w.f.t.as_user(w.f.ann);
    w.move_to(build, DONE).await;
    ann.mutation::<tasks::archive>((build,)).await.unwrap();
    // Its column goes, so it comes back to the intake: open work again.
    ann.mutation::<boards::removeColumn>((w.b.columns[DONE].id,))
        .await
        .unwrap();
    ann.mutation::<tasks::restore>((build,)).await.unwrap();
    assert_eq!(w.get(w.f.ann, build).await.card.done_at, None);
    assert_eq!(w.blockers(ship).await, Some(1));
}

/// Tasks stored before dependencies have neither key; the server refuses to start on a row it can't read.
#[tokio::test]
async fn tasks_from_before_dependencies_still_load() {
    let w = Work::new().await;
    let id = w.task("Old").await;
    let mut old = json!({
        "space": w.f.space, "board": w.b.board.id, "number": 1, "title": "Old",
        "status": w.b.columns[TODO].id, "rank": "a0", "doneAt": null, "parent": null, "priority": "none",
        "due": null, "labels": [], "assignees": [], "createdBy": w.f.ann, "sourceMessage": null,
        "discussion": null, "archived": false, "page": null, "github": null
    });
    let t: Task = serde_json::from_value(old.clone()).unwrap();
    assert!(t.blockers.is_none() && t.progress.is_none());
    old["parent"] = json!(id);
    assert_eq!(
        serde_json::from_value::<Task>(old).unwrap().parent,
        Some(id)
    );
}

#[tokio::test]
async fn a_long_column_gives_more_cards_when_asked() {
    let w = Work::new().await;
    for i in 0..5 {
        w.task(&format!("T{i}")).await;
    }
    let ann = w.f.t.as_user(w.f.ann);
    let column = async |limit| {
        let c = ann
            .query::<tasks::column>((w.b.board.id, w.b.columns[TODO].id, limit))
            .await
            .unwrap();
        (c.cards.len(), c.count)
    };
    assert_eq!(column(Some(2)).await, (2, 5));
    assert_eq!(column(Some(4)).await, (4, 5));
    assert_eq!(column(None).await, (5, 5));
    assert_eq!(column(Some(0)).await, (1, 5));
}

/// Creates `n` tasks, letting the rate limit's window pass as often as needed.
async fn many(w: &Work, n: usize, parent: Option<Id<Task>>) -> Vec<Id<Task>> {
    let mut out = Vec::new();
    for i in 0..n {
        if i % 50 == 0 {
            w.f.t
                .advance_time(std::time::Duration::from_secs(120))
                .await
                .unwrap();
        }
        out.push(w.add(&w.b, &format!("T{i}"), parent).await);
    }
    out
}

#[tokio::test]
async fn unblocked_notices_never_push_out_what_an_older_app_can_show() {
    let w = Work::new().await;
    let ann = w.f.t.as_user(w.f.ann);
    let bob = w.f.t.as_user(w.f.bob);
    // More than one list's worth of tasks for Bob, 30 behind each blocker.
    let tasks = many(&w, 105, None).await;
    let blockers = many(&w, 4, None).await;
    for (i, t) in tasks.iter().enumerate() {
        ann.mutation::<tasks::assign>((*t, w.f.bob, true))
            .await
            .unwrap();
        w.depend(*t, blockers[i / 30], true).await.unwrap();
    }
    while bob.query::<inbox::feedCount>((None,)).await.unwrap() > 0 {
        bob.mutation::<notices::doneAll>(()).await.unwrap();
    }
    ann.mutation::<tasks::assign>((blockers[0], w.f.bob, true))
        .await
        .unwrap();
    for b in blockers {
        w.move_to(b, DONE).await;
    }
    let badge = async |unblocked| bob.query::<inbox::feedCount>((unblocked,)).await.unwrap();
    assert_eq!((badge(Some(true)).await, badge(None).await), (106, 1));
    let old = bob.query::<notices::list>((None, None)).await.unwrap();
    assert_eq!(
        old.iter().map(|n| n.kind).collect::<Vec<_>>(),
        [NoticeKind::Assigned]
    );
}

#[tokio::test]
async fn unblocked_news_goes_when_it_no_longer_concerns_someone() {
    let w = Work::new().await;
    let ann = w.f.t.as_user(w.f.ann);
    let (ship, build) = (w.task("Ship").await, w.task("Build").await);
    let assign = async |on| {
        ann.mutation::<tasks::assign>((ship, w.f.bob, on))
            .await
            .unwrap()
    };
    assign(true).await;
    w.depend(ship, build, true).await.unwrap();
    w.move_to(build, DONE).await;
    assert_eq!(w.unblocked().await, 1);
    assign(false).await;
    assert_eq!(w.unblocked().await, 0, "not Bob's any more");

    assign(true).await;
    // Closed together, in either order: there's nothing left to start.
    for both in [vec![build, ship], vec![ship, build]] {
        let to = |column: usize| (both.clone(), Some(w.b.columns[column].id), None, None, None);
        ann.mutation::<tasks::moveMany>(to(TODO)).await.unwrap();
        ann.mutation::<tasks::moveMany>(to(DONE)).await.unwrap();
        assert_eq!(w.unblocked().await, 0);
    }
}

#[tokio::test]
async fn restoring_a_subtask_keeps_to_the_limit() {
    let w = Work::new().await;
    let ann = w.f.t.as_user(w.f.ann);
    let parent = w.task("Parent").await;
    let subtasks = many(&w, 100, Some(parent)).await;
    ann.mutation::<tasks::archive>((subtasks[0],))
        .await
        .unwrap();
    let extra = w.add(&w.b, "Extra", Some(parent)).await;
    assert!(
        ann.mutation::<tasks::restore>((subtasks[0],))
            .await
            .is_err()
    );
    assert_eq!(w.progress(parent).await, Some((0, 100)));
    ann.mutation::<tasks::archive>((extra,)).await.unwrap();
    ann.mutation::<tasks::restore>((subtasks[0],))
        .await
        .unwrap();
    assert_eq!(w.progress(parent).await, Some((0, 100)));
}

/// As a parent was stored before cards counted subtasks.
#[internal_mutation]
async fn forget_progress(ctx: &MutationCtx, task: Id<Task>) -> Result<()> {
    ctx.db.patch(task, json!({ "progress": null })).await
}

#[tokio::test]
async fn the_migration_counts_subtasks_made_before_there_was_a_count() {
    let w = Work::new().await;
    let parent = w.task("Parent").await;
    let done = w.add(&w.b, "Done", Some(parent)).await;
    w.add(&w.b, "Open", Some(parent)).await;
    w.move_to(done, DONE).await;
    w.f.t.mutation::<forget_progress>((parent,)).await.unwrap();
    assert_eq!(w.progress(parent).await, None);
    let report =
        w.f.t
            .app()
            .run_migration::<crate::migrations::task_progress>(rxferrix::migrations::RunOptions {
                restart: true,
                ..Default::default()
            })
            .await
            .unwrap();
    assert_eq!(report.changed, 1, "{report:?}");
    assert_eq!(w.progress(parent).await, Some((1, 2)));
}

#[tokio::test]
async fn archived_tasks_make_room_for_new_dependencies() {
    let w = Work::new().await;
    let ann = w.f.t.as_user(w.f.ann);
    let ship = w.task("Ship").await;
    let others = many(&w, 31, None).await;
    for b in &others[..30] {
        w.depend(ship, *b, true).await.unwrap();
    }
    assert_eq!(
        code(w.depend(ship, others[30], true).await.unwrap_err()),
        "too_large"
    );
    for b in &others[..2] {
        ann.mutation::<tasks::archive>((*b,)).await.unwrap();
    }
    w.depend(ship, others[30], true).await.unwrap();
    assert_eq!(w.blockers(ship).await, Some(29));
    // The other way round: a task holding up 30, one of them archived.
    let held = many(&w, 31, None).await;
    for t in &held[..30] {
        w.depend(*t, ship, true).await.unwrap();
    }
    ann.mutation::<tasks::archive>((held[0],)).await.unwrap();
    w.depend(held[30], ship, true).await.unwrap();
    ann.mutation::<tasks::restore>((held[0],)).await.unwrap();
    assert_eq!(w.blockers(held[0]).await, None);
    assert_eq!(w.blockers(held[30]).await, Some(1));
}
