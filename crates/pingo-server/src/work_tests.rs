//! Boards and tasks: access through boards, the key counter, moves, and the work-permission migration.
use super::*;
use crate::boards::{self, BoardInfo, StatusCategory};
use crate::migrations;
use crate::tasks::{self, Priority};
use crate::views::{self, ViewGroup, ViewLayout};
use rxferrix::migrations::RunOptions;

async fn board(f: &Fixture, who: Id<User>, name: &str, room: Option<Id<Room>>) -> BoardInfo {
    let id =
        f.t.as_user(who)
            .mutation::<boards::create>((f.space, name.into(), None, room))
            .await
            .unwrap();
    f.t.as_user(who).query::<boards::get>((id,)).await.unwrap()
}
async fn task(f: &Fixture, who: Id<User>, b: &BoardInfo, title: &str) -> tasks::Created {
    f.t.as_user(who)
        .mutation::<tasks::create>((
            b.board.id,
            title.into(),
            None,
            None,
            None,
            None,
            None,
            None,
            None,
        ))
        .await
        .unwrap()
}
async fn column(f: &Fixture, who: Id<User>, b: &BoardInfo, i: usize) -> tasks::ColumnCards {
    f.t.as_user(who)
        .query::<tasks::column>((b.board.id, b.columns[i].id, None))
        .await
        .unwrap()
}
fn titles(c: &tasks::ColumnCards) -> Vec<&str> {
    c.cards.iter().map(|c| c.title.as_str()).collect()
}
async fn private_room(f: &Fixture) -> Id<Room> {
    f.t.as_user(f.ann)
        .mutation::<rooms::create>((f.space, "secret".into(), None, RoomKind::Chat, true))
        .await
        .unwrap()
}

#[tokio::test]
async fn boards_start_with_three_columns_and_keys_count_per_space() {
    let f = fixture().await;
    let b = board(&f, f.bob, "Design", Some(f.room)).await;
    let names: Vec<_> = b.columns.iter().map(|c| c.name.as_str()).collect();
    assert_eq!(names, ["To do", "In progress", "Done"]);
    assert_eq!(b.intake, Some(b.columns[0].id));
    assert!(b.can_manage && b.can_edit);
    let other = board(&f, f.ann, "Releases", None).await;
    // Space "Team" → prefix "TEA". Keys keep counting across boards.
    assert_eq!(
        task(&f, f.bob, &b, "  Sketch   the empty state ").await.key,
        "TEA-1"
    );
    assert_eq!(task(&f, f.ann, &other, "Ship 0.2").await.key, "TEA-2");
    assert_eq!(task(&f, f.bob, &b, "Pick colors").await.key, "TEA-3");
    let todo = column(&f, f.bob, &b, 0).await;
    assert_eq!(titles(&todo), ["Sketch the empty state", "Pick colors"]);
    assert_eq!(todo.count, 2);
    let listed =
        f.t.as_user(f.bob)
            .query::<boards::list>((f.space,))
            .await
            .unwrap();
    assert_eq!(
        listed.iter().map(|b| b.name.as_str()).collect::<Vec<_>>(),
        ["Design", "Releases"]
    );
    let id =
        f.t.as_user(f.bob)
            .query::<tasks::find>((f.space, 3))
            .await
            .unwrap();
    assert_eq!(id, Some(todo.cards[1].id));
    // Eve isn't in the space.
    let err =
        f.t.as_user(f.eve)
            .query::<tasks::column>((b.board.id, b.columns[0].id, None))
            .await;
    assert_eq!(code(err.unwrap_err()), "forbidden");
    let err =
        f.t.as_user(f.bob)
            .mutation::<tasks::create>((
                b.board.id,
                " ".into(),
                None,
                None,
                None,
                None,
                None,
                None,
                None,
            ))
            .await;
    assert_eq!(code(err.unwrap_err()), "invalid_title");
}

#[tokio::test]
async fn moves_reorder_close_and_reopen() {
    let f = fixture().await;
    let b = board(&f, f.ann, "Design", None).await;
    let a = task(&f, f.ann, &b, "A").await;
    let c = task(&f, f.ann, &b, "C").await;
    f.t.as_user(f.ann)
        .mutation::<tasks::assign>((a.id, f.bob, true))
        .await
        .unwrap();
    let todo = column(&f, f.ann, &b, 0).await;
    // Drop A after C.
    f.t.as_user(f.ann)
        .mutation::<tasks::moveTask>((
            a.id,
            b.columns[0].id,
            Some(todo.cards[1].rank.clone()),
            None,
        ))
        .await
        .unwrap();
    assert_eq!(titles(&column(&f, f.ann, &b, 0).await), ["C", "A"]);
    // A stale view (neighbours out of order) is refused.
    let err = f
        .t
        .as_user(f.ann)
        .mutation::<tasks::moveTask>((c.id, b.columns[0].id, Some("b".into()), Some("a".into())))
        .await;
    assert_eq!(code(err.unwrap_err()), "stale_rank");
    // Two people dropping into the same gap both land, in some order.
    let done = b.columns[2].id;
    for id in [a.id, c.id] {
        f.t.as_user(f.ann)
            .mutation::<tasks::moveTask>((id, done, None, None))
            .await
            .unwrap();
    }
    let closed = column(&f, f.ann, &b, 2).await;
    assert_eq!(closed.count, 2);
    assert!(closed.cards[0].rank != closed.cards[1].rank);
    assert!(closed.cards.iter().all(|c| c.done_at.is_some()));
    // Closed tasks leave My work; reopening brings them back.
    assert!(
        f.t.as_user(f.bob)
            .query::<tasks::mine>(())
            .await
            .unwrap()
            .is_empty()
    );
    f.t.as_user(f.ann)
        .mutation::<tasks::moveTask>((a.id, b.columns[1].id, None, None))
        .await
        .unwrap();
    let mine = f.t.as_user(f.bob).query::<tasks::mine>(()).await.unwrap();
    assert_eq!(mine.len(), 1);
    assert_eq!(
        (mine[0].status_name.as_str(), mine[0].category),
        ("In progress", StatusCategory::Doing)
    );
    assert_eq!(mine[0].card.done_at, None);
    let detail =
        f.t.as_user(f.bob)
            .query::<tasks::get>((a.id,))
            .await
            .unwrap();
    let kinds: Vec<_> = detail.events.iter().map(|e| e.kind.as_str()).collect();
    assert_eq!(kinds, ["status", "status", "assigned", "created"]);
    // Archive and restore.
    f.t.as_user(f.ann)
        .mutation::<tasks::archive>((a.id,))
        .await
        .unwrap();
    assert!(
        f.t.as_user(f.bob)
            .query::<tasks::mine>(())
            .await
            .unwrap()
            .is_empty()
    );
    assert_eq!(column(&f, f.ann, &b, 1).await.count, 0);
    f.t.as_user(f.ann)
        .mutation::<tasks::restore>((a.id,))
        .await
        .unwrap();
    assert_eq!(
        f.t.as_user(f.bob)
            .query::<tasks::mine>(())
            .await
            .unwrap()
            .len(),
        1
    );
}

#[tokio::test]
async fn moving_between_boards_keeps_the_key_and_finds_a_column() {
    let f = fixture().await;
    let from = board(&f, f.ann, "Design", None).await;
    let to = board(&f, f.ann, "Releases", None).await;
    let testing =
        f.t.as_user(f.ann)
            .mutation::<boards::addColumn>((to.board.id, "Testing".into(), None))
            .await
            .unwrap();
    // A same-named column wins; the new column sits before Done.
    let renamed =
        f.t.as_user(f.ann)
            .query::<boards::get>((to.board.id,))
            .await
            .unwrap();
    let names: Vec<_> = renamed.columns.iter().map(|c| c.name.as_str()).collect();
    assert_eq!(names, ["To do", "In progress", "Testing", "Done"]);
    let t = task(&f, f.ann, &from, "Polish").await;
    f.t.as_user(f.ann)
        .mutation::<boards::addColumn>((from.board.id, "Testing".into(), None))
        .await
        .unwrap();
    let from =
        f.t.as_user(f.ann)
            .query::<boards::get>((from.board.id,))
            .await
            .unwrap();
    f.t.as_user(f.ann)
        .mutation::<tasks::moveTask>((t.id, from.columns[2].id, None, None))
        .await
        .unwrap();
    f.t.as_user(f.ann)
        .mutation::<tasks::moveToBoard>((t.id, to.board.id))
        .await
        .unwrap();
    let detail =
        f.t.as_user(f.ann)
            .query::<tasks::get>((t.id,))
            .await
            .unwrap();
    assert_eq!(
        (detail.card.board, detail.card.status),
        (to.board.id, testing)
    );
    assert_eq!(detail.card.key, t.key);
    // Columns: only empty ones can go, and a board keeps at least one.
    let err =
        f.t.as_user(f.ann)
            .mutation::<boards::removeColumn>((testing,))
            .await;
    assert_eq!(code(err.unwrap_err()), "not_empty");
    f.t.as_user(f.ann)
        .mutation::<boards::removeColumn>((from.columns[0].id,))
        .await
        .unwrap();
    let from =
        f.t.as_user(f.ann)
            .query::<boards::get>((from.board.id,))
            .await
            .unwrap();
    assert_eq!(from.columns.len(), 3);
    // The intake moved off the removed column.
    assert!(
        from.intake
            .is_some_and(|i| from.columns.iter().any(|c| c.id == i))
    );
}

#[tokio::test]
async fn boards_in_private_rooms_are_private() {
    let f = fixture().await;
    let secret = private_room(&f).await;
    let b = board(&f, f.ann, "Secret plans", Some(secret)).await;
    task(&f, f.ann, &b, "Surprise party").await;
    let listed =
        f.t.as_user(f.bob)
            .query::<boards::list>((f.space,))
            .await
            .unwrap();
    assert!(listed.is_empty());
    for err in [
        f.t.as_user(f.bob)
            .query::<boards::get>((b.board.id,))
            .await
            .map(|_| ()),
        f.t.as_user(f.bob)
            .query::<tasks::column>((b.board.id, b.columns[0].id, None))
            .await
            .map(|_| ()),
    ] {
        assert_eq!(code(err.unwrap_err()), "forbidden");
    }
    assert_eq!(
        f.t.as_user(f.bob)
            .query::<tasks::find>((f.space, 1))
            .await
            .unwrap(),
        None
    );
    let hits =
        f.t.as_user(f.bob)
            .query::<tasks::search>((f.space, "surprise".into()))
            .await
            .unwrap();
    assert!(hits.is_empty());
    let hits =
        f.t.as_user(f.ann)
            .query::<tasks::search>((f.space, "surprise".into()))
            .await
            .unwrap();
    assert_eq!(hits.len(), 1);
    // Bob can't home a board in a room he can't open.
    let err =
        f.t.as_user(f.bob)
            .mutation::<boards::create>((f.space, "Mine".into(), None, Some(secret)))
            .await;
    assert_eq!(code(err.unwrap_err()), "forbidden");
    // Deleting a private room archives its boards rather than showing them to everyone.
    f.t.as_user(f.ann)
        .mutation::<rooms::remove>((secret,))
        .await
        .unwrap();
    let err = f.t.as_user(f.ann).query::<boards::get>((b.board.id,)).await;
    assert_eq!(code(err.unwrap_err()), "not_found");
    // A public room's boards just lose their home.
    let open = board(&f, f.ann, "Open", Some(f.room)).await;
    f.t.as_user(f.ann)
        .mutation::<rooms::remove>((f.room,))
        .await
        .unwrap();
    let open =
        f.t.as_user(f.bob)
            .query::<boards::get>((open.board.id,))
            .await
            .unwrap();
    assert_eq!(open.board.room, None);
}

#[tokio::test]
async fn only_creators_and_work_managers_change_a_board() {
    let f = fixture().await;
    let b = board(&f, f.ann, "Design", None).await;
    let bob =
        f.t.as_user(f.bob)
            .query::<boards::get>((b.board.id,))
            .await
            .unwrap();
    assert!(!bob.can_manage && bob.can_edit);
    let err =
        f.t.as_user(f.bob)
            .mutation::<boards::update>((b.board.id, Some("Mine".into()), None, None))
            .await;
    assert_eq!(code(err.unwrap_err()), "forbidden");
    // Anyone with EDIT_WORK works on the cards, though.
    let t = task(&f, f.bob, &b, "Bob's task").await;
    f.t.as_user(f.bob)
        .mutation::<tasks::update>((
            t.id,
            None,
            Some(Priority::High),
            None,
            None,
            Some(vec!["#Bug".into(), "bug".into()]),
        ))
        .await
        .unwrap();
    let detail =
        f.t.as_user(f.ann)
            .query::<tasks::get>((t.id,))
            .await
            .unwrap();
    assert_eq!(
        (detail.card.priority, detail.card.labels),
        (Priority::High, vec!["bug".to_string()])
    );
    // A space that locked @everyone down to reading also locks out task edits.
    f.t.mutation::<everyone>((f.space, Perm::VIEW.bits()))
        .await
        .unwrap();
    let err =
        f.t.as_user(f.bob)
            .mutation::<tasks::update>((t.id, Some("x".into()), None, None, None, None))
            .await;
    assert_eq!(code(err.unwrap_err()), "forbidden");
    // Assignees must be members.
    let err =
        f.t.as_user(f.ann)
            .mutation::<tasks::assign>((t.id, f.eve, true))
            .await;
    assert_eq!(code(err.unwrap_err()), "not_found");
}

#[tokio::test]
async fn the_migration_grants_edit_work_where_everyone_can_send() {
    let f = fixture().await;
    let quiet =
        f.t.as_user(f.ann)
            .mutation::<spaces::create>(("Quiet".into(), None))
            .await
            .unwrap();
    // As stored by v0.1.7: no EDIT_WORK. One space lets everyone send, the other is read-only.
    f.t.mutation::<everyone>((f.space, (Perm::VIEW | Perm::SEND).bits()))
        .await
        .unwrap();
    f.t.mutation::<everyone>((quiet, Perm::VIEW.bits()))
        .await
        .unwrap();
    let report =
        f.t.app()
            .run_migration::<migrations::work_perms>(RunOptions {
                restart: true,
                ..Default::default()
            })
            .await
            .unwrap();
    assert_eq!(report.changed, 1, "{report:?}");
    let team =
        f.t.as_user(f.ann)
            .query::<spaces::get>((f.space,))
            .await
            .unwrap();
    assert_eq!(
        team.roles[0].perms,
        (Perm::VIEW | Perm::SEND | Perm::EDIT_WORK).bits()
    );
    let quiet =
        f.t.as_user(f.ann)
            .query::<spaces::get>((quiet,))
            .await
            .unwrap();
    assert_eq!(quiet.roles[0].perms, Perm::VIEW.bits());
}

#[tokio::test]
async fn nothing_crosses_spaces_or_boards() {
    let f = fixture().await;
    let b = board(&f, f.ann, "Design", None).await;
    let other = board(&f, f.ann, "Releases", None).await;
    let elsewhere =
        f.t.as_user(f.ann)
            .mutation::<spaces::create>(("Elsewhere".into(), None))
            .await
            .unwrap();
    let far =
        f.t.as_user(f.ann)
            .mutation::<boards::create>((elsewhere, "Far".into(), None, None))
            .await
            .unwrap();
    let far_room =
        f.t.as_user(f.ann)
            .query::<rooms::list>((elsewhere,))
            .await
            .unwrap()[0]
            .id;
    let far_msg =
        f.t.as_user(f.ann)
            .mutation::<messages::send>((far_room, "elsewhere".into(), None, None))
            .await
            .unwrap();
    let far_task = {
        let info =
            f.t.as_user(f.ann)
                .query::<boards::get>((far,))
                .await
                .unwrap();
        task(&f, f.ann, &info, "Far away").await
    };
    let t = task(&f, f.ann, &b, "Here").await;
    let ann = f.t.as_user(f.ann);
    let create = |status, parent, source| {
        ann.mutation::<tasks::create>((
            b.board.id,
            "x".into(),
            status,
            None,
            None,
            None,
            None,
            parent,
            source,
        ))
    };
    // Another board's column, a parent in another space, a message from another space.
    for err in [
        create(Some(other.columns[0].id), None, None).await,
        create(None, Some(far_task.id), None).await,
        create(None, None, Some(far_msg)).await,
    ] {
        assert_eq!(code(err.unwrap_err()), "not_found");
    }
    let errors = [
        f.t.as_user(f.ann)
            .mutation::<tasks::moveToBoard>((t.id, far))
            .await,
        f.t.as_user(f.ann)
            .mutation::<tasks::moveTask>((t.id, other.columns[1].id, None, None))
            .await
            .map(|_| ()),
        f.t.as_user(f.ann)
            .mutation::<boards::update>((b.board.id, None, None, Some(other.columns[0].id)))
            .await,
        f.t.as_user(f.ann)
            .mutation::<boards::setRoom>((b.board.id, Some(far_room)))
            .await,
    ];
    for err in errors {
        assert_eq!(code(err.unwrap_err()), "not_found");
    }
    // Bob, who isn't in Elsewhere, can't find its tasks by number.
    let err =
        f.t.as_user(f.bob)
            .query::<tasks::find>((elsewhere, 1))
            .await;
    assert_eq!(code(err.unwrap_err()), "forbidden");
}

#[tokio::test]
async fn rehoming_into_a_private_room_hides_the_board_and_its_tasks() {
    let f = fixture().await;
    let secret = private_room(&f).await;
    let b = board(&f, f.ann, "Plans", None).await;
    let open = board(&f, f.ann, "Open", None).await;
    let t = task(&f, f.ann, &b, "Plan the offsite").await;
    let mover = task(&f, f.bob, &open, "Bob's card").await;
    f.t.as_user(f.ann)
        .mutation::<tasks::assign>((t.id, f.bob, true))
        .await
        .unwrap();
    assert_eq!(
        f.t.as_user(f.bob)
            .query::<tasks::mine>(())
            .await
            .unwrap()
            .len(),
        1
    );
    f.t.as_user(f.ann)
        .mutation::<boards::setRoom>((b.board.id, Some(secret)))
        .await
        .unwrap();
    // Bob is still assigned, but the board is out of his reach now.
    assert!(
        f.t.as_user(f.bob)
            .query::<tasks::mine>(())
            .await
            .unwrap()
            .is_empty()
    );
    let err = f.t.as_user(f.bob).query::<tasks::get>((t.id,)).await;
    assert_eq!(code(err.unwrap_err()), "forbidden");
    let err =
        f.t.as_user(f.bob)
            .mutation::<tasks::moveToBoard>((mover.id, b.board.id))
            .await;
    assert_eq!(code(err.unwrap_err()), "forbidden");
    let listed =
        f.t.as_user(f.bob)
            .query::<boards::list>((f.space,))
            .await
            .unwrap();
    assert_eq!(
        listed.iter().map(|b| b.name.as_str()).collect::<Vec<_>>(),
        ["Open"]
    );
    // Back to no home room: visible again.
    f.t.as_user(f.ann)
        .mutation::<boards::setRoom>((b.board.id, None))
        .await
        .unwrap();
    assert_eq!(
        f.t.as_user(f.bob)
            .query::<tasks::mine>(())
            .await
            .unwrap()
            .len(),
        1
    );
}

#[tokio::test]
async fn task_comments_live_in_a_hidden_discussion_room() {
    let f = fixture().await;
    let b = board(&f, f.ann, "Design", None).await;
    let t = task(&f, f.ann, &b, "Pick colors").await;
    f.t.as_user(f.ann)
        .mutation::<tasks::assign>((t.id, f.bob, true))
        .await
        .unwrap();
    let room =
        f.t.as_user(f.bob)
            .mutation::<tasks::discussion>((t.id,))
            .await
            .unwrap();
    // Same room on every call, and no sidebar lists it.
    assert_eq!(
        f.t.as_user(f.ann)
            .mutation::<tasks::discussion>((t.id,))
            .await
            .unwrap(),
        room
    );
    let rooms =
        f.t.as_user(f.ann)
            .query::<rooms::list>((f.space,))
            .await
            .unwrap();
    assert!(rooms.iter().all(|r| r.id != room));
    let info =
        f.t.as_user(f.bob)
            .query::<rooms::get>((room,))
            .await
            .unwrap();
    assert_eq!(
        (info.room.kind, info.room.name.as_str()),
        (RoomKind::Discussion, "TEA-1")
    );
    f.t.as_user(f.bob)
        .mutation::<messages::send>((room, "Can we try warmer greys?".into(), None, None))
        .await
        .unwrap();
    let detail =
        f.t.as_user(f.ann)
            .query::<tasks::get>((t.id,))
            .await
            .unwrap();
    assert_eq!((detail.discussion, detail.card.comments), (Some(room), 1));
    // The board card shows the count too.
    assert_eq!(column(&f, f.bob, &b, 0).await.cards[0].comments, 1);
    // Ann created the task, so the comment reaches her inbox, with the task attached.
    let inbox =
        f.t.as_user(f.ann)
            .query::<inbox::list>((None, Some(true)))
            .await
            .unwrap();
    assert_eq!(inbox.len(), 1);
    let item = &inbox[0];
    assert_eq!(item.task.as_ref().map(|t| t.key.as_str()), Some("TEA-1"));
    assert_eq!(item.space.as_ref().map(|s| s.id), Some(f.space));
    // Older apps don't ask for work items and couldn't open the room, so they don't get them.
    assert!(
        f.t.as_user(f.ann)
            .query::<inbox::list>((None, None))
            .await
            .unwrap()
            .is_empty()
    );
    // An @mention in a comment works like anywhere else, once per person.
    f.t.as_user(f.ann)
        .mutation::<messages::send>((room, "@Bob sure, go ahead".into(), None, None))
        .await
        .unwrap();
    let bob =
        f.t.as_user(f.bob)
            .query::<inbox::list>((None, Some(true)))
            .await
            .unwrap();
    assert_eq!(bob.len(), 1);
    // Outsiders can't read or post.
    let err =
        f.t.as_user(f.eve)
            .query::<messages::list>((room, PaginationOpts::first(10)))
            .await;
    assert_eq!(code(err.unwrap_err()), "forbidden");
    // When the board moves into a private room, so do its comments.
    let secret = private_room(&f).await;
    f.t.as_user(f.ann)
        .mutation::<boards::setRoom>((b.board.id, Some(secret)))
        .await
        .unwrap();
    let err =
        f.t.as_user(f.bob)
            .mutation::<messages::send>((room, "still here?".into(), None, None))
            .await;
    assert_eq!(code(err.unwrap_err()), "forbidden");
    assert!(
        f.t.as_user(f.bob)
            .query::<inbox::list>((None, Some(true)))
            .await
            .unwrap()
            .is_empty()
    );
}

#[tokio::test]
async fn messages_show_chips_for_linked_and_created_tasks() {
    let f = fixture().await;
    let slug =
        f.t.as_user(f.ann)
            .query::<spaces::get>((f.space,))
            .await
            .unwrap()
            .space
            .slug
            .clone();
    let b = board(&f, f.ann, "Design", None).await;
    let t = task(&f, f.ann, &b, "Pick colors").await;
    let body = format!("Done with [{}](/s/{}/t/{})?", t.key, f.space, t.key);
    let m = send(&f, f.bob, &body).await;
    let page =
        f.t.as_user(f.ann)
            .query::<messages::list>((f.room, PaginationOpts::first(10)))
            .await
            .unwrap();
    let links = page.page[0].links.clone().unwrap();
    assert_eq!(links.len(), 1);
    assert_eq!(
        (
            links[0].key.as_deref(),
            links[0].title.as_deref(),
            links[0].status_name.as_deref()
        ),
        (Some("TEA-1"), Some("Pick colors"), Some("To do"))
    );
    assert!(!links[0].created && !links[0].private);
    // Turning a message into a task links them both ways.
    // Links typed by hand with the slug work too.
    let by_slug = send(&f, f.ann, &format!("/s/{slug}/t/{}", t.key)).await;
    let ask = send(&f, f.bob, "Someone should fix the login bug. Soon.").await;
    let made =
        f.t.as_user(f.ann)
            .mutation::<tasks::create>((
                b.board.id,
                "Fix the login bug".into(),
                None,
                None,
                None,
                None,
                None,
                None,
                Some(ask),
            ))
            .await
            .unwrap();
    let refs =
        f.t.as_user(f.bob)
            .query::<tasks::references>((made.id,))
            .await
            .unwrap();
    assert_eq!(refs.len(), 1);
    assert!(refs[0].created);
    assert_eq!(refs[0].message.id, ask);
    let refs =
        f.t.as_user(f.bob)
            .query::<tasks::references>((t.id,))
            .await
            .unwrap();
    let ids: Vec<_> = refs.iter().map(|r| r.message.id).collect();
    assert_eq!(ids, [by_slug, m]);
    // Editing the link away drops the chip; the "created" link stays.
    f.t.as_user(f.bob)
        .mutation::<messages::edit>((m, "never mind".into()))
        .await
        .unwrap();
    let refs =
        f.t.as_user(f.bob)
            .query::<tasks::references>((t.id,))
            .await
            .unwrap();
    assert_eq!(
        refs.iter().map(|r| r.message.id).collect::<Vec<_>>(),
        [by_slug]
    );
    // A task on a board the reader can't see shows as private, without its title.
    let secret = private_room(&f).await;
    f.t.as_user(f.ann)
        .mutation::<boards::setRoom>((b.board.id, Some(secret)))
        .await
        .unwrap();
    let page =
        f.t.as_user(f.bob)
            .query::<messages::list>((f.room, PaginationOpts::first(10)))
            .await
            .unwrap();
    let chip = &page.page[0].links.clone().unwrap()[0];
    assert!(chip.private && chip.created && chip.title.is_none());
    let err =
        f.t.as_user(f.bob)
            .query::<tasks::references>((made.id,))
            .await;
    assert_eq!(code(err.unwrap_err()), "forbidden");
}

#[tokio::test]
async fn bulk_edits_keep_order_and_stay_on_one_board() {
    let f = fixture().await;
    let b = board(&f, f.ann, "Design", None).await;
    let mut ids = Vec::new();
    for title in ["One", "Two", "Three", "Four"] {
        ids.push(task(&f, f.ann, &b, title).await.id);
    }
    let (todo, doing, done) = (b.columns[0].id, b.columns[1].id, b.columns[2].id);
    let ann = f.t.as_user(f.ann);
    let bulk = |tasks: Vec<Id<tasks::Task>>,
                status: Option<Id<boards::TaskStatus>>,
                priority: Option<Priority>,
                assignee: Option<Id<User>>,
                archived: Option<bool>| {
        ann.mutation::<tasks::moveMany>((tasks, status, priority, assignee, archived))
    };
    // Picked out of order, they land in board order at the end of an open column.
    task(&f, f.ann, &b, "Already doing").await;
    let already = column(&f, f.ann, &b, 0).await.cards[4].id;
    f.t.as_user(f.ann)
        .mutation::<tasks::moveTask>((already, doing, None, None))
        .await
        .unwrap();
    bulk(vec![ids[2], ids[0], ids[0]], Some(doing), None, None, None)
        .await
        .unwrap();
    assert_eq!(
        titles(&column(&f, f.ann, &b, 1).await),
        ["Already doing", "One", "Three"]
    );
    // A closed column puts the batch on top, still in order.
    f.t.as_user(f.ann)
        .mutation::<tasks::moveTask>((ids[3], done, None, None))
        .await
        .unwrap();
    bulk(vec![ids[2], ids[1]], Some(done), None, None, None)
        .await
        .unwrap();
    assert_eq!(
        titles(&column(&f, f.ann, &b, 2).await),
        ["Two", "Three", "Four"]
    );
    assert_eq!(titles(&column(&f, f.ann, &b, 0).await), Vec::<&str>::new());
    // Priority, an assignee and archive in one call.
    bulk(
        vec![ids[0], ids[1]],
        None,
        Some(Priority::High),
        Some(f.bob),
        None,
    )
    .await
    .unwrap();
    let one =
        f.t.as_user(f.ann)
            .query::<tasks::get>((ids[0],))
            .await
            .unwrap();
    assert_eq!(
        (one.card.priority, one.card.assignees),
        (Priority::High, vec![f.bob])
    );
    // Bob's My work has the open one only: "Two" is done.
    let mine = f.t.as_user(f.bob).query::<tasks::mine>(()).await.unwrap();
    assert_eq!(mine.iter().map(|h| h.card.id).collect::<Vec<_>>(), [ids[0]]);
    bulk(vec![ids[0], ids[1]], None, None, None, Some(true))
        .await
        .unwrap();
    assert_eq!(titles(&column(&f, f.ann, &b, 1).await), ["Already doing"]);
    assert_eq!(titles(&column(&f, f.ann, &b, 2).await), ["Three", "Four"]);
    assert!(
        f.t.as_user(f.bob)
            .query::<tasks::mine>(())
            .await
            .unwrap()
            .is_empty()
    );
    // Moving to a closed column and assigning in one call: the new assignee row starts closed.
    let mine_ids = || {
        let bob = f.t.as_user(f.bob);
        async move {
            bob.query::<tasks::mine>(())
                .await
                .unwrap()
                .into_iter()
                .map(|h| h.card.id)
                .collect::<Vec<_>>()
        }
    };
    bulk(vec![ids[2]], Some(todo), None, None, None)
        .await
        .unwrap();
    bulk(vec![ids[2]], Some(done), None, Some(f.bob), None)
        .await
        .unwrap();
    assert!(mine_ids().await.is_empty());
    bulk(vec![ids[2]], Some(todo), None, None, None)
        .await
        .unwrap();
    assert_eq!(mine_ids().await, [ids[2]]);
    bulk(vec![ids[2]], Some(done), None, None, None)
        .await
        .unwrap();
    // One board per call, a column of that board, at most 100 tasks.
    let other = board(&f, f.ann, "Releases", None).await;
    let far = task(&f, f.ann, &other, "Elsewhere").await.id;
    let err = bulk(vec![ids[2], far], None, Some(Priority::Low), None, None).await;
    assert_eq!(code(err.unwrap_err()), "not_found");
    let err = bulk(vec![ids[2]], Some(other.columns[0].id), None, None, None).await;
    assert_eq!(code(err.unwrap_err()), "not_found");
    // (Two creators: task creation is rate-limited per person.)
    let mut many = Vec::new();
    for i in 0..101 {
        let who = if i < 50 { f.ann } else { f.bob };
        many.push(task(&f, who, &b, &format!("Card {i}")).await.id);
    }
    let err = bulk(many, Some(todo), None, None, None).await;
    assert_eq!(code(err.unwrap_err()), "too_large");
    // Without EDIT_WORK, nothing changes.
    f.t.mutation::<everyone>((f.space, (Perm::VIEW | Perm::SEND).bits()))
        .await
        .unwrap();
    let err =
        f.t.as_user(f.bob)
            .mutation::<tasks::moveMany>((vec![ids[2]], Some(todo), None, None, None))
            .await;
    assert_eq!(code(err.unwrap_err()), "forbidden");
}

async fn save_view(
    f: &Fixture,
    b: &BoardInfo,
    who: Id<User>,
    view: Option<Id<views::TaskView>>,
    name: &str,
    shared: bool,
) -> rxferrix::Result<Id<views::TaskView>> {
    f.t.as_user(who)
        .mutation::<views::save>((
            b.board.id,
            view,
            name.into(),
            shared,
            ViewLayout::List,
            ViewGroup::Assignee,
            true,
            None,
            vec![Priority::High, Priority::High, Priority::Urgent],
            Some("#Bug".into()),
        ))
        .await
}
async fn view_names(f: &Fixture, b: &BoardInfo, who: Id<User>) -> Vec<(String, bool, bool)> {
    f.t.as_user(who)
        .query::<views::list>((b.board.id,))
        .await
        .unwrap()
        .into_iter()
        .map(|v| (v.name, v.shared, v.can_edit))
        .collect()
}

#[tokio::test]
async fn views_are_personal_or_shared_by_board_managers() {
    let f = fixture().await;
    let b = board(&f, f.ann, "Design", None).await;
    let mine = save_view(&f, &b, f.ann, None, "  Ann's   bugs ", false)
        .await
        .unwrap();
    let team = save_view(&f, &b, f.ann, None, "Team", true).await.unwrap();
    let bobs = save_view(&f, &b, f.bob, None, "Bob's", false)
        .await
        .unwrap();
    assert_eq!(
        view_names(&f, &b, f.ann).await,
        [
            ("Team".into(), true, true),
            ("Ann's bugs".into(), false, true)
        ]
    );
    assert_eq!(
        view_names(&f, &b, f.bob).await,
        [("Team".into(), true, false), ("Bob's".into(), false, true)]
    );
    let v =
        f.t.as_user(f.ann)
            .query::<views::list>((b.board.id,))
            .await
            .unwrap();
    assert_eq!(
        (v[1].priorities.clone(), v[1].label.as_deref(), v[1].mine),
        (vec![Priority::High, Priority::Urgent], Some("bug"), true)
    );
    // Bob has EDIT_WORK but doesn't manage Ann's board: no shared views, and Ann's own are out of reach.
    let err = save_view(&f, &b, f.bob, None, "Ours", true).await;
    assert_eq!(code(err.unwrap_err()), "forbidden");
    let err = save_view(&f, &b, f.bob, Some(team), "Ours", false).await;
    assert_eq!(code(err.unwrap_err()), "forbidden");
    let err = save_view(&f, &b, f.bob, Some(mine), "Mine now", false).await;
    assert_eq!(code(err.unwrap_err()), "not_found");
    let err = f.t.as_user(f.bob).mutation::<views::remove>((team,)).await;
    assert_eq!(code(err.unwrap_err()), "forbidden");
    // Owners and managers change theirs.
    save_view(&f, &b, f.ann, Some(team), "Everyone", true)
        .await
        .unwrap();
    f.t.as_user(f.bob)
        .mutation::<views::remove>((bobs,))
        .await
        .unwrap();
    assert_eq!(
        view_names(&f, &b, f.bob).await,
        [("Everyone".into(), true, false)]
    );
    // Eve isn't in the space at all.
    let err = f.t.as_user(f.eve).query::<views::list>((b.board.id,)).await;
    assert_eq!(code(err.unwrap_err()), "forbidden");
}

#[tokio::test]
async fn tasks_from_messages_never_leak_the_message() {
    let f = fixture().await;
    let b = board(&f, f.ann, "Design", None).await;
    // Eve joins the space too, but not Ann and Bob's DM or Ann's private room.
    let invite =
        f.t.as_user(f.ann)
            .mutation::<invites::create>((f.space, None, None))
            .await
            .unwrap();
    f.t.as_user(f.eve)
        .mutation::<invites::accept>((invite,))
        .await
        .unwrap();
    let dm =
        f.t.as_user(f.bob)
            .mutation::<dms::open>((f.ann,))
            .await
            .unwrap();
    let ask =
        f.t.as_user(f.bob)
            .mutation::<messages::send>((dm, "Could you redo the invite email?".into(), None, None))
            .await
            .unwrap();
    let create = |who: Id<User>, source: Id<Message>| {
        let user = f.t.as_user(who);
        async move {
            user.mutation::<tasks::create>((
                b.board.id,
                "Redo the invite email".into(),
                None,
                None,
                None,
                None,
                None,
                None,
                Some(source),
            ))
            .await
        }
    };
    // From a DM: fine for its members; the reference shows only to them.
    let made = create(f.ann, ask).await.unwrap();
    let refs = |who: Id<User>| {
        let user = f.t.as_user(who);
        async move {
            user.query::<tasks::references>((made.id,))
                .await
                .unwrap()
                .len()
        }
    };
    assert_eq!(
        (refs(f.ann).await, refs(f.bob).await, refs(f.eve).await),
        (1, 1, 0)
    );
    // Eve can't turn a message she can't read into a task.
    assert_eq!(code(create(f.eve, ask).await.unwrap_err()), "forbidden");
    let secret = private_room(&f).await;
    let hidden =
        f.t.as_user(f.ann)
            .mutation::<messages::send>((secret, "Budget numbers".into(), None, None))
            .await
            .unwrap();
    assert_eq!(code(create(f.bob, hidden).await.unwrap_err()), "forbidden");
    // A message from another space doesn't feed this board.
    let elsewhere =
        f.t.as_user(f.ann)
            .mutation::<spaces::create>(("Elsewhere".into(), None))
            .await
            .unwrap();
    let far_room =
        f.t.as_user(f.ann)
            .query::<rooms::list>((elsewhere,))
            .await
            .unwrap()[0]
            .id;
    let far =
        f.t.as_user(f.ann)
            .mutation::<messages::send>((far_room, "Over here".into(), None, None))
            .await
            .unwrap();
    assert_eq!(code(create(f.ann, far).await.unwrap_err()), "not_found");
}

async fn start(f: &Fixture, b: &BoardInfo, t: &tasks::Created, who: Id<User>) {
    let doing = b
        .columns
        .iter()
        .find(|c| c.category == StatusCategory::Doing)
        .unwrap()
        .id;
    f.t.as_user(f.ann)
        .mutation::<tasks::assign>((t.id, who, true))
        .await
        .unwrap();
    f.t.as_user(f.ann)
        .mutation::<tasks::moveTask>((t.id, doing, None, None))
        .await
        .unwrap();
}

#[tokio::test]
async fn working_on_shows_doing_tasks_the_viewer_may_read() {
    let f = fixture().await;
    let open = board(&f, f.ann, "Open", None).await;
    let secret = private_room(&f).await;
    let closed = board(&f, f.ann, "Closed", Some(secret)).await;
    let shipping = task(&f, f.ann, &open, "Shipping the beta").await;
    start(&f, &open, &shipping, f.ann).await;
    let hush = task(&f, f.ann, &closed, "Acquisition").await;
    start(&f, &closed, &hush, f.ann).await;
    // Assigned but still to do: not "working on".
    let later = task(&f, f.ann, &open, "Later").await;
    f.t.as_user(f.ann)
        .mutation::<tasks::assign>((later.id, f.ann, true))
        .await
        .unwrap();
    let titles =
        |hits: Vec<tasks::TaskHit>| hits.into_iter().map(|h| h.card.title).collect::<Vec<_>>();
    let mut own = titles(
        f.t.as_user(f.ann)
            .query::<tasks::workingOn>((f.space, f.ann))
            .await
            .unwrap(),
    );
    own.sort();
    assert_eq!(own, ["Acquisition", "Shipping the beta"]);
    let seen_by_bob = titles(
        f.t.as_user(f.bob)
            .query::<tasks::workingOn>((f.space, f.ann))
            .await
            .unwrap(),
    );
    assert_eq!(seen_by_bob, ["Shipping the beta"]);
    let err =
        f.t.as_user(f.eve)
            .query::<tasks::workingOn>((f.space, f.ann))
            .await
            .unwrap_err();
    assert_eq!(code(err), "forbidden");
}

#[tokio::test]
async fn search_all_finds_messages_tasks_and_pages_the_reader_may_see() {
    let f = fixture().await;
    let open = board(&f, f.ann, "Open", None).await;
    let secret = private_room(&f).await;
    let closed = board(&f, f.ann, "Closed", Some(secret)).await;
    task(&f, f.ann, &open, "Zebra crossing copy").await;
    task(&f, f.ann, &closed, "Zebra acquisition").await;
    send(&f, f.ann, "zebra stripes in the hero").await;
    for room in [f.room, secret] {
        f.t.as_user(f.ann)
            .mutation::<crate::calendar::save>((
                room,
                None,
                "Zebra sync".into(),
                4_102_444_800_000.0,
                30,
            ))
            .await
            .unwrap();
    }
    f.t.as_user(f.ann)
        .mutation::<crate::pages::create>((f.space, None, None, "Zebra guide".into(), None))
        .await
        .unwrap();
    f.t.as_user(f.ann)
        .mutation::<crate::pages::create>((
            f.space,
            None,
            Some(secret),
            "Zebra secrets".into(),
            None,
        ))
        .await
        .unwrap();
    let bob =
        f.t.as_user(f.bob)
            .query::<crate::search::all>((f.space, "zebra".into()))
            .await
            .unwrap();
    assert_eq!(bob.messages.len(), 1);
    assert_eq!(bob.calls.len(), 1);
    assert_eq!(bob.calls[0].room, f.room);
    assert_eq!(
        bob.tasks
            .iter()
            .map(|t| t.card.title.as_str())
            .collect::<Vec<_>>(),
        ["Zebra crossing copy"]
    );
    assert_eq!(
        bob.pages
            .iter()
            .map(|p| p.page.title.as_str())
            .collect::<Vec<_>>(),
        ["Zebra guide"]
    );
    let ann =
        f.t.as_user(f.ann)
            .query::<crate::search::all>((f.space, "zebra".into()))
            .await
            .unwrap();
    assert_eq!(
        (ann.tasks.len(), ann.pages.len(), ann.calls.len()),
        (2, 2, 2)
    );
    assert!(
        f.t.as_user(f.eve)
            .query::<crate::search::all>((f.space, "zebra".into()))
            .await
            .is_err()
    );
}
