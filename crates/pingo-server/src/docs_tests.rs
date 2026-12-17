//! Pages and their content: access through the home room, the tree, co-editing over `/live`, persistence,
//! compaction, search and backlinks.
use super::*;
use crate::docs::{self, COMPACT_EVERY, INLINE_MAX, LiveTicket};
use crate::pages::{self, PageInfo, PageSummary};
use crate::refs::Ref;
use pingo_live::{Hub, HubConfig};
use std::net::SocketAddr;
use tokio_tungstenite::tungstenite::Message as Ws;
use yrs::sync::{Message, SyncMessage};
use yrs::updates::decoder::{Decode, DecoderV1};
use yrs::updates::encoder::Encode;
use yrs::{
    Doc, ReadTxn, Text, Transact, Update, Xml, XmlElementPrelim, XmlFragment, XmlTextPrelim,
};

type PageId = Id<pages::Page>;

async fn page(
    f: &Fixture,
    who: Id<User>,
    parent: Option<PageId>,
    room: Option<Id<Room>>,
    title: &str,
) -> PageId {
    f.t.as_user(who)
        .mutation::<pages::create>((f.space, parent, room, title.into(), None))
        .await
        .unwrap()
}
async fn tree(f: &Fixture, who: Id<User>) -> Vec<String> {
    f.t.as_user(who)
        .query::<pages::tree>((f.space,))
        .await
        .unwrap()
        .into_iter()
        .map(|p| p.title)
        .collect()
}
async fn info(f: &Fixture, who: Id<User>, p: PageId) -> PageInfo {
    f.t.as_user(who).query::<pages::get>((p,)).await.unwrap()
}
async fn private_room(f: &Fixture) -> Id<Room> {
    f.t.as_user(f.ann)
        .mutation::<rooms::create>((f.space, "secret".into(), None, RoomKind::Chat, true))
        .await
        .unwrap()
}
async fn move_to(f: &Fixture, who: Id<User>, p: PageId, parent: Option<PageId>) -> Result<String> {
    f.t.as_user(who)
        .mutation::<pages::moveTo>((p, parent, None, None))
        .await
}

#[tokio::test]
async fn subpages_follow_their_parents_room_and_the_tree_hides_what_you_cannot_open() {
    let f = fixture().await;
    let secret = private_room(&f).await;
    let public = page(&f, f.bob, None, None, "Handbook").await;
    let plans = page(&f, f.ann, None, Some(secret), "Plans").await;
    let child = page(&f, f.ann, Some(plans), Some(f.room), "Q3").await;
    // A subpage takes its parent's room, whatever was asked for.
    assert_eq!(info(&f, f.ann, child).await.page.room, Some(secret));
    assert_eq!(tree(&f, f.ann).await, ["Handbook", "Plans", "Q3"]);
    assert_eq!(tree(&f, f.bob).await, ["Handbook"]);
    let err =
        f.t.as_user(f.bob)
            .query::<pages::get>((child,))
            .await
            .unwrap_err();
    assert_eq!(code(err), "forbidden");
    let err =
        f.t.as_user(f.eve)
            .query::<pages::tree>((f.space,))
            .await
            .unwrap_err();
    assert_eq!(code(err), "forbidden");

    // Moving a public page under a private one makes it (and what's under it) private too…
    let sub = page(&f, f.bob, Some(public), None, "Onboarding").await;
    move_to(&f, f.ann, public, Some(plans)).await.unwrap();
    assert_eq!(info(&f, f.ann, sub).await.page.room, Some(secret));
    assert_eq!(tree(&f, f.bob).await, Vec::<String>::new());
    // …and back at the top level it stays private: moving never widens access by itself.
    move_to(&f, f.ann, public, None).await.unwrap();
    assert_eq!(info(&f, f.ann, public).await.page.room, Some(secret));
    // Re-homing is for top-level pages, and only the creator (or a work manager) may do it.
    let err =
        f.t.as_user(f.ann)
            .mutation::<pages::setRoom>((sub, None))
            .await
            .unwrap_err();
    assert_eq!(code(err), "invalid_move");
    f.t.as_user(f.ann)
        .mutation::<pages::setRoom>((public, None))
        .await
        .unwrap();
    assert_eq!(info(&f, f.bob, sub).await.page.room, None);
    let err =
        f.t.as_user(f.bob)
            .mutation::<pages::setRoom>((plans, None))
            .await
            .unwrap_err();
    assert_eq!(code(err), "forbidden");

    // A page can't go inside itself or its own subpages.
    let err = move_to(&f, f.bob, public, Some(sub)).await.unwrap_err();
    assert_eq!(code(err), "invalid_move");
    let err = move_to(&f, f.bob, public, Some(public)).await.unwrap_err();
    assert_eq!(code(err), "invalid_move");

    // Removing archives the subtree; restoring brings it back.
    f.t.as_user(f.bob)
        .mutation::<pages::remove>((public,))
        .await
        .unwrap();
    assert_eq!(tree(&f, f.bob).await, Vec::<String>::new());
    let err =
        f.t.as_user(f.bob)
            .query::<pages::get>((sub,))
            .await
            .unwrap_err();
    assert_eq!(code(err), "not_found");
    f.t.as_user(f.bob)
        .mutation::<pages::restore>((public,))
        .await
        .unwrap();
    assert_eq!(tree(&f, f.bob).await, ["Handbook", "Onboarding"]);

    // Deleting a private room takes its pages with it.
    f.t.as_user(f.ann)
        .mutation::<rooms::remove>((secret,))
        .await
        .unwrap();
    assert_eq!(tree(&f, f.ann).await, ["Handbook", "Onboarding"]);
}

#[tokio::test]
async fn editing_needs_edit_work_and_removal_needs_the_creator() {
    let f = fixture().await;
    let p = page(&f, f.ann, None, None, "  Spec\u{7}v1 ").await;
    let i = info(&f, f.bob, p).await;
    assert_eq!(i.page.title, "Spec v1");
    // Findable by its title before anyone has typed in it.
    let hits =
        f.t.as_user(f.bob)
            .query::<docs::search>((f.space, "spec".into()))
            .await
            .unwrap();
    assert_eq!(hits.iter().map(|h| h.page.id).collect::<Vec<_>>(), [p]);
    assert!(i.can_edit && !i.can_manage);
    f.t.as_user(f.bob)
        .mutation::<pages::update>((
            p,
            Some("Spec v2".into()),
            Some("📘".into()),
            Some("sky".into()),
        ))
        .await
        .unwrap();
    let i = info(&f, f.bob, p).await;
    assert_eq!(
        (
            i.page.title.as_str(),
            i.page.icon.as_deref(),
            i.page.cover.as_deref()
        ),
        ("Spec v2", Some("📘"), Some("sky"))
    );
    let err =
        f.t.as_user(f.bob)
            .mutation::<pages::update>((p, None, None, Some("url(https://x)".into())))
            .await
            .unwrap_err();
    assert_eq!(code(err), "invalid_cover");
    let err =
        f.t.as_user(f.bob)
            .mutation::<pages::remove>((p,))
            .await
            .unwrap_err();
    assert_eq!(code(err), "forbidden");

    // Without EDIT_WORK, people read but can't create or edit, and their live tickets are read-only.
    let view_send = (Perm::VIEW | Perm::SEND).bits();
    f.t.mutation::<everyone>((f.space, view_send))
        .await
        .unwrap();
    let err =
        f.t.as_user(f.bob)
            .mutation::<pages::create>((f.space, None, None, "Mine".into(), None))
            .await
            .unwrap_err();
    assert_eq!(code(err), "forbidden");
    let ticket: LiveTicket =
        f.t.as_user(f.bob)
            .mutation::<docs::connect>((p,))
            .await
            .unwrap();
    assert!(!ticket.can_write);
    let ticket: LiveTicket =
        f.t.as_user(f.ann)
            .mutation::<docs::connect>((p,))
            .await
            .unwrap();
    assert!(ticket.can_write);
    let secret =
        f.t.app()
            .query::<voice::admission_secret>(())
            .await
            .unwrap();
    let claims = pingo_live::token::verify(&ticket.token, secret.as_bytes(), 0.0).unwrap();
    assert_eq!((claims.doc, claims.name.as_str()), (p.to_string(), "Ann"));

    // The hub's recheck says the same.
    let access = |who: Id<User>| {
        f.t.app()
            .query::<docs::access>((p.to_string(), who.to_string()))
    };
    assert_eq!(access(f.ann).await.unwrap(), "write");
    assert_eq!(access(f.bob).await.unwrap(), "read");
    assert_eq!(access(f.eve).await.unwrap(), "none");
    f.t.as_user(f.ann)
        .mutation::<pages::remove>((p,))
        .await
        .unwrap();
    assert_eq!(access(f.ann).await.unwrap(), "gone");
}

async fn serve(t: &TestApp, flush_every: Duration) -> (Hub, SocketAddr) {
    let (backend, hub, routes) = docs::live(HubConfig {
        flush_every,
        ..Default::default()
    });
    backend.start(t.app(), hub.clone());
    let router = rxferrix::ops::web::router(
        t.app().clone(),
        &rxferrix::ops::WebOptions {
            routes: Some(routes),
            ..Default::default()
        },
    );
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move {
        axum::serve(
            listener,
            router.into_make_service_with_connect_info::<SocketAddr>(),
        )
        .await
        .unwrap()
    });
    (hub, addr)
}

type Socket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

/// A y-websocket client editing a ProseMirror-shaped document, as TipTap would.
struct Editor {
    doc: Doc,
    ws: Socket,
}

impl Editor {
    async fn open(addr: SocketAddr, page: PageId, token: &str) -> Editor {
        let url = format!("ws://{addr}/live/{page}?token={token}");
        let (ws, _) = tokio_tungstenite::connect_async(url).await.unwrap();
        let mut e = Editor {
            doc: Doc::new(),
            ws,
        };
        let sv = e.doc.transact().state_vector();
        e.send(Message::Sync(SyncMessage::SyncStep1(sv))).await;
        e.pump().await;
        e
    }
    async fn send(&mut self, m: Message) {
        self.ws
            .send(Ws::Binary(m.encode_v1().into()))
            .await
            .unwrap();
    }
    async fn pump(&mut self) {
        while let Ok(Some(Ok(frame))) =
            tokio::time::timeout(Duration::from_millis(150), self.ws.next()).await
        {
            let Ws::Binary(data) = frame else { continue };
            let mut decoder = DecoderV1::from(data.as_ref());
            let messages: Vec<Message> = yrs::sync::MessageReader::new(&mut decoder)
                .collect::<std::result::Result<_, _>>()
                .unwrap();
            for m in messages {
                match m {
                    Message::Sync(SyncMessage::SyncStep1(sv)) => {
                        let u = self.doc.transact().encode_state_as_update_v1(&sv);
                        self.send(Message::Sync(SyncMessage::SyncStep2(u))).await;
                    }
                    Message::Sync(SyncMessage::SyncStep2(u) | SyncMessage::Update(u)) => {
                        self.doc
                            .transact_mut()
                            .apply_update(Update::decode_v1(&u).unwrap())
                            .unwrap();
                    }
                    _ => {}
                }
            }
        }
    }
    /// Appends a block (a paragraph with `text`, or an inline chip `tag` with `id`) and sends it.
    async fn block(&mut self, text: &str, chip: Option<(&str, String)>) {
        let root = self.doc.get_or_insert_xml_fragment(pingo_live::text::FIELD);
        let before = self.doc.transact().state_vector();
        {
            let mut txn = self.doc.transact_mut();
            let at = root.len(&txn);
            let p = root.insert(&mut txn, at, XmlElementPrelim::empty("paragraph"));
            let t = p.insert(&mut txn, 0, XmlTextPrelim::new(""));
            t.push(&mut txn, text);
            if let Some((tag, id)) = chip {
                let c = p.insert(&mut txn, 1, XmlElementPrelim::empty(tag));
                c.insert_attribute(&mut txn, "id", id);
                c.insert_attribute(&mut txn, "label", "chip");
            }
        }
        let update = self.doc.transact().encode_diff_v1(&before);
        self.send(Message::Sync(SyncMessage::Update(update))).await;
    }
    async fn paragraph(&mut self, text: &str) {
        self.block(text, None).await;
    }
    fn text(&self) -> String {
        pingo_live::text::plain_text(&self.doc.transact(), usize::MAX)
    }
}

async fn wait_closed(hub: &Hub) {
    for _ in 0..200 {
        if hub.open_docs() == 0 {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("doc stayed open");
}

#[internal_query]
async fn refs_from(ctx: &QueryCtx, source: String) -> Result<Vec<String>> {
    Ok(ctx
        .db
        .query::<Ref>()
        .with_index(Ref::by_source, |q| q.eq(Ref::source, source))
        .take(100)
        .await?
        .into_iter()
        .map(|r| r.target.clone())
        .collect())
}

async fn ticket(f: &Fixture, who: Id<User>, p: PageId) -> String {
    f.t.as_user(who)
        .mutation::<docs::connect>((p,))
        .await
        .unwrap()
        .token
}

#[tokio::test]
async fn live_pages_persist_compact_index_and_survive_a_restart() {
    let f = fixture().await;
    let spec = page(&f, f.ann, None, None, "Launch spec").await;
    let other = page(&f, f.ann, None, None, "Glossary").await;
    let b =
        f.t.as_user(f.ann)
            .mutation::<crate::boards::create>((f.space, "Design".into(), None, None))
            .await
            .unwrap();
    let task =
        f.t.as_user(f.ann)
            .mutation::<crate::tasks::create>((
                b,
                "Ship it".into(),
                None,
                None,
                None,
                None,
                None,
                None,
                None,
            ))
            .await
            .unwrap();

    let (hub, addr) = serve(&f.t, Duration::from_millis(100)).await;
    let mut a = Editor::open(addr, spec, &ticket(&f, f.ann, spec).await).await;
    let mut b2 = Editor::open(addr, spec, &ticket(&f, f.bob, spec).await).await;

    // 120 paragraphs typed in bursts: many updates, a bounded number of writes, and compaction kicks in.
    let mut sent = 0u32;
    for burst in 0..12 {
        for i in 0..10 {
            a.paragraph(&format!("line {burst}-{i} zebrafish")).await;
            sent += 1;
        }
        tokio::time::sleep(Duration::from_millis(120)).await;
    }
    a.block("see ", Some(("taskRef", task.id.to_string())))
        .await;
    b2.block("and ", Some(("pageRef", other.to_string()))).await;
    // A chip pointing at nothing real is never indexed.
    b2.block("bogus ", Some(("taskRef", "nope".into()))).await;
    a.pump().await;
    b2.pump().await;
    assert_eq!(a.text(), b2.text());
    tokio::time::sleep(Duration::from_millis(250)).await;
    let persists = hub
        .stats()
        .persists
        .load(std::sync::atomic::Ordering::Relaxed) as u32;
    assert!(persists < sent / 5, "{persists} writes for {sent} updates");
    f.t.run_due_jobs().await.unwrap();

    let s = f.t.app().query::<docs::stored>((spec,)).await.unwrap();
    assert!(s.through > 0, "compaction folded updates into a snapshot");
    assert!(s.parts[0].inline.is_some() && s.parts[0].file.is_none());
    assert!(
        (s.parts.len() as u32) <= COMPACT_EVERY,
        "folded rows were deleted"
    );

    // Search sees the title and the flushed text.
    let hits =
        f.t.as_user(f.bob)
            .query::<docs::search>((f.space, "zebrafish".into()))
            .await
            .unwrap();
    assert_eq!(hits.len(), 1);
    // Concurrent blocks from the second editor may sort first, so only containment is stable.
    assert!(
        hits[0].snippet.contains("line 0-0 zebrafish"),
        "{:?}",
        hits[0].snippet
    );
    let hits =
        f.t.as_user(f.bob)
            .query::<docs::search>((f.space, "launch sp".into()))
            .await
            .unwrap();
    assert_eq!(hits.iter().map(|h| h.page.id).collect::<Vec<_>>(), [spec]);
    // Renaming updates search without touching the body.
    f.t.as_user(f.bob)
        .mutation::<pages::update>((spec, Some("Rollout plan".into()), None, None))
        .await
        .unwrap();
    let hits =
        f.t.as_user(f.bob)
            .query::<docs::search>((f.space, "rollout zebrafish".into()))
            .await
            .unwrap();
    assert_eq!(hits.len(), 1);

    // Refs: the task and the other page, and the bogus chip ignored. The other page lists a backlink.
    let mut refs =
        f.t.app()
            .query::<refs_from>((format!("p:{spec}"),))
            .await
            .unwrap();
    refs.sort();
    let mut want = [format!("t:{}", task.id), format!("p:{other}")];
    want.sort();
    assert_eq!(refs, want);
    let back: Vec<PageSummary> =
        f.t.as_user(f.bob)
            .query::<docs::backlinks>((other,))
            .await
            .unwrap();
    assert_eq!(back.iter().map(|p| p.id).collect::<Vec<_>>(), [spec]);

    // A big page compacts into file storage instead of an oversized document.
    let big = "x".repeat(1000);
    for _ in 0..70 {
        a.paragraph(&big).await;
    }
    tokio::time::sleep(Duration::from_millis(250)).await;
    f.t.app().action::<docs::compact>((spec,)).await.unwrap();
    let s = f.t.app().query::<docs::stored>((spec,)).await.unwrap();
    assert!(
        s.parts[0].file.is_some() && s.parts[0].inline.is_none(),
        "big snapshot lives in storage"
    );

    let expected = a.text();
    drop(a);
    drop(b2);
    wait_closed(&hub).await;
    hub.shutdown().await;

    // Restart the database; a fresh hub rebuilds the page from snapshot file + updates.
    let Fixture { t, ann, .. } = f;
    let t = t.restart().await.unwrap();
    let (_hub, addr) = serve(&t, Duration::from_secs(60)).await;
    let token = t
        .as_user(ann)
        .mutation::<docs::connect>((spec,))
        .await
        .unwrap()
        .token;
    let c = Editor::open(addr, spec, &token).await;
    assert_eq!(c.text(), expected);
}

#[tokio::test]
async fn a_single_huge_flush_goes_to_file_storage() {
    let f = fixture().await;
    let spec = page(&f, f.ann, None, None, "Paste").await;
    let (hub, addr) = serve(&f.t, Duration::from_millis(100)).await;
    let mut a = Editor::open(addr, spec, &ticket(&f, f.ann, spec).await).await;
    // One paste far past the inline limit, in a single update.
    a.paragraph(&"y".repeat(INLINE_MAX + 10_000)).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(
        hub.stats()
            .persists
            .load(std::sync::atomic::Ordering::Relaxed),
        1
    );
    let s = f.t.app().query::<docs::stored>((spec,)).await.unwrap();
    assert_eq!(s.parts.len(), 1);
    assert!(s.parts[0].file.is_some() && s.parts[0].inline.is_none());
    let parts: Vec<Vec<u8>> =
        f.t.app()
            .action::<docs::load>((spec.to_string(),))
            .await
            .unwrap()
            .into_iter()
            .map(|b| b.to_vec())
            .collect();
    assert_eq!(pingo_live::text_of(&parts, usize::MAX).unwrap(), a.text());
}

#[tokio::test]
async fn removing_an_open_page_closes_its_sockets() {
    let f = fixture().await;
    let spec = page(&f, f.ann, None, None, "Doomed").await;
    let (hub, addr) = serve(&f.t, Duration::from_millis(100)).await;
    let mut a = Editor::open(addr, spec, &ticket(&f, f.ann, spec).await).await;
    a.paragraph("draft").await;
    tokio::time::sleep(Duration::from_millis(250)).await;
    f.t.as_user(f.ann)
        .mutation::<pages::remove>((spec,))
        .await
        .unwrap();
    a.paragraph("more").await;
    let close = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            match a.ws.next().await {
                Some(Ok(Ws::Close(frame))) => return frame.map(|f| u16::from(f.code)),
                Some(Ok(_)) => continue,
                _ => return None,
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(close, Some(pingo_live::ws::CLOSE_GONE));
    wait_closed(&hub).await;
}

#[tokio::test]
async fn search_and_backlinks_never_show_pages_you_cannot_open() {
    let f = fixture().await;
    let secret = private_room(&f).await;
    let public = page(&f, f.bob, None, None, "Roadmap").await;
    let hidden = page(&f, f.ann, None, Some(secret), "Acquisition").await;
    // Persist content directly, as the hub would.
    for (p, body, refs) in [
        (hidden, "codename heron", vec![format!("p:{public}")]),
        (public, "heron is a bird", vec![]),
    ] {
        f.t.app()
            .mutation::<docs::append>((
                p.to_string(),
                Some(Bytes::from(vec![0u8, 0])),
                None,
                body.to_string(),
                refs,
                vec![],
            ))
            .await
            .unwrap();
    }
    let titles =
        |hits: Vec<docs::PageHit>| hits.into_iter().map(|h| h.page.title).collect::<Vec<_>>();
    let mine =
        f.t.as_user(f.ann)
            .query::<docs::search>((f.space, "heron".into()))
            .await
            .unwrap();
    assert_eq!(titles(mine).len(), 2);
    let bobs =
        f.t.as_user(f.bob)
            .query::<docs::search>((f.space, "heron".into()))
            .await
            .unwrap();
    assert_eq!(titles(bobs), ["Roadmap"]);
    let back =
        f.t.as_user(f.ann)
            .query::<docs::backlinks>((public,))
            .await
            .unwrap();
    assert_eq!(back.len(), 1);
    let back =
        f.t.as_user(f.bob)
            .query::<docs::backlinks>((public,))
            .await
            .unwrap();
    assert!(back.is_empty());
    let err =
        f.t.as_user(f.eve)
            .query::<docs::search>((f.space, "heron".into()))
            .await
            .unwrap_err();
    assert_eq!(code(err), "forbidden");
}

#[test]
fn inline_limit_stays_under_the_document_warning_after_base64() {
    assert!(INLINE_MAX.div_ceil(3) * 4 < 64 * 1024);
}

/// An update persisted after compaction read the page must stay as a row and still load.
#[tokio::test]
async fn compaction_keeps_updates_that_landed_after_its_read() {
    let f = fixture().await;
    let spec = page(&f, f.ann, None, None, "Spec").await;
    let doc = Doc::new();
    let root = doc.get_or_insert_xml_fragment(pingo_live::text::FIELD);
    let mut updates = Vec::new();
    for word in ["one", "two", "three"] {
        let before = doc.transact().state_vector();
        {
            let mut txn = doc.transact_mut();
            let at = root.len(&txn);
            let p = root.insert(&mut txn, at, XmlElementPrelim::empty("paragraph"));
            p.insert(&mut txn, 0, XmlTextPrelim::new(word));
        }
        let u = doc.transact().encode_diff_v1(&before);
        updates.push(u.clone());
        f.t.app()
            .mutation::<docs::append>((
                spec.to_string(),
                Some(Bytes::from(u)),
                None,
                word.to_owned(),
                vec![],
                vec![],
            ))
            .await
            .unwrap();
    }
    // Compaction that read only the first two updates finishes after the third landed.
    let merged = pingo_live::merge(&updates[..2]).unwrap();
    f.t.app()
        .mutation::<docs::swap_snapshot>((spec, 2, Some(Bytes::from(merged)), None))
        .await
        .unwrap();
    let s = f.t.app().query::<docs::stored>((spec,)).await.unwrap();
    assert_eq!((s.through, s.parts.len()), (2, 2));
    let parts: Vec<Vec<u8>> =
        f.t.app()
            .action::<docs::load>((spec.to_string(),))
            .await
            .unwrap()
            .into_iter()
            .map(|b| b.to_vec())
            .collect();
    assert_eq!(
        pingo_live::text_of(&parts, 1000).unwrap(),
        "one\ntwo\nthree"
    );
}

#[tokio::test]
async fn moving_a_page_where_other_people_see_it_needs_its_creator() {
    let f = fixture().await;
    let annes = page(&f, f.ann, None, None, "Anne's notes").await;
    let homed = page(&f, f.bob, None, Some(f.room), "Room page").await;
    let loose = page(&f, f.bob, None, None, "Loose").await;
    // Into a room page changes who can read Anne's page: Bob may not.
    let err = move_to(&f, f.bob, annes, Some(homed)).await.unwrap_err();
    assert_eq!(code(err), "forbidden");
    // His own page, yes.
    let bobs = page(&f, f.bob, None, None, "Bob's notes").await;
    move_to(&f, f.bob, bobs, Some(homed)).await.unwrap();
    assert_eq!(info(&f, f.bob, bobs).await.page.room, Some(f.room));
    // Nesting or reordering where access stays the same only needs EDIT_WORK.
    move_to(&f, f.bob, annes, Some(loose)).await.unwrap();
    assert_eq!(info(&f, f.bob, annes).await.page.parent, Some(loose));
}

async fn new_task(
    f: &Fixture,
    board: Id<crate::boards::Board>,
    title: &str,
) -> crate::tasks::Created {
    f.t.as_user(f.ann)
        .mutation::<crate::tasks::create>((
            board,
            title.to_string(),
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

#[tokio::test]
async fn task_chips_hydrate_in_one_query_without_leaking_private_tasks() {
    let f = fixture().await;
    let secret = private_room(&f).await;
    let open =
        f.t.as_user(f.ann)
            .mutation::<crate::boards::create>((f.space, "Open".into(), None, None))
            .await
            .unwrap();
    let closed =
        f.t.as_user(f.ann)
            .mutation::<crate::boards::create>((f.space, "Closed".into(), None, Some(secret)))
            .await
            .unwrap();
    let a = new_task(&f, open, "Visible").await;
    let b = new_task(&f, closed, "Hush").await;
    let chips =
        f.t.as_user(f.bob)
            .query::<crate::tasks::chips>((vec![a.id, b.id, a.id],))
            .await
            .unwrap();
    assert_eq!(chips.len(), 2);
    assert_eq!(chips[0].title.as_deref(), Some("Visible"));
    assert_eq!(chips[0].key.as_deref(), Some(a.key.as_str()));
    assert!(chips[1].private && chips[1].title.is_none() && chips[1].key.is_none());
    let mine =
        f.t.as_user(f.ann)
            .query::<crate::tasks::chips>((vec![b.id],))
            .await
            .unwrap();
    assert_eq!(mine[0].title.as_deref(), Some("Hush"));
}

#[tokio::test]
async fn a_task_lists_the_pages_that_mention_it_as_the_reader_may_see_them() {
    let f = fixture().await;
    let secret = private_room(&f).await;
    let board =
        f.t.as_user(f.ann)
            .mutation::<crate::boards::create>((f.space, "Open".into(), None, None))
            .await
            .unwrap();
    let task = new_task(&f, board, "Ship it").await;
    let plan = page(&f, f.bob, None, None, "Plan").await;
    let hidden = page(&f, f.ann, None, Some(secret), "Secret plan").await;
    for p in [plan, hidden] {
        // Twice, as two flushes would: the page shows once.
        for _ in 0..2 {
            f.t.app()
                .mutation::<docs::append>((
                    p.to_string(),
                    Some(Bytes::from(vec![0u8, 0])),
                    None,
                    "ship it".to_string(),
                    vec![format!("t:{}", task.id)],
                    vec![],
                ))
                .await
                .unwrap();
        }
    }
    let mut anns = task_page_titles(&f, f.ann, task.id).await;
    anns.sort();
    assert_eq!(anns, ["Plan", "Secret plan"]);
    assert_eq!(task_page_titles(&f, f.bob, task.id).await, ["Plan"]);
    let err =
        f.t.as_user(f.eve)
            .query::<docs::taskPages>((task.id,))
            .await
            .unwrap_err();
    assert_eq!(code(err), "forbidden");
}

async fn task_page_titles(f: &Fixture, who: Id<User>, task: Id<crate::tasks::Task>) -> Vec<String> {
    f.t.as_user(who)
        .query::<docs::taskPages>((task,))
        .await
        .unwrap()
        .into_iter()
        .map(|p| p.title)
        .collect()
}

async fn meeting(
    f: &Fixture,
    who: Id<User>,
    room: Id<Room>,
    date: &str,
) -> Result<pages::MeetingNotesPage> {
    f.t.as_user(who)
        .mutation::<pages::meetingNotes>((
            room,
            date.to_string(),
            format!("Meeting notes · {date}"),
        ))
        .await
}
async fn room_messages(
    f: &Fixture,
    who: Id<User>,
    room: Id<Room>,
) -> Vec<crate::messages::MessageView> {
    f.t.as_user(who)
        .query::<crate::messages::list>((room, PaginationOpts::first(20)))
        .await
        .unwrap()
        .page
}

#[tokio::test]
async fn meeting_notes_are_one_page_per_room_and_day_with_one_link_in_the_room() {
    let f = fixture().await;
    let first = meeting(&f, f.ann, f.room, "2026-12-15").await.unwrap();
    assert!(first.created);
    // Bob clicking too, a moment later, gets the same page and doesn't seed it.
    let again = meeting(&f, f.bob, f.room, "2026-12-15").await.unwrap();
    assert_eq!((again.page, again.created), (first.page, false));
    let page = info(&f, f.bob, first.page).await.page;
    assert_eq!(page.room, Some(f.room));
    assert_eq!(page.icon.as_deref(), Some("📝"));
    // One link in the room, which shows a page chip.
    let posted: Vec<_> = room_messages(&f, f.bob, f.room)
        .await
        .into_iter()
        .filter(|m| m.body.starts_with("Started meeting notes"))
        .collect();
    assert_eq!(posted.len(), 1);
    let chips = posted[0].pages.clone().unwrap();
    assert_eq!(chips.len(), 1);
    assert_eq!(chips[0].page, first.page);
    assert_eq!(
        chips[0].title.as_deref(),
        Some("Meeting notes · 2026-12-15")
    );
    // Another day is another page; a removed day's page is replaced.
    let next = meeting(&f, f.ann, f.room, "2026-12-16").await.unwrap();
    assert!(next.created && next.page != first.page);
    f.t.as_user(f.ann)
        .mutation::<pages::remove>((first.page,))
        .await
        .unwrap();
    let fresh = meeting(&f, f.bob, f.room, "2026-12-15").await.unwrap();
    assert!(fresh.created && fresh.page != first.page);
    // Bad dates, DMs and rooms the caller can't open are refused.
    let err = meeting(&f, f.ann, f.room, "15/12/2026").await.unwrap_err();
    assert_eq!(code(err), "invalid_date");
    let dm =
        f.t.as_user(f.ann)
            .mutation::<crate::dms::open>((f.bob,))
            .await
            .unwrap();
    assert_eq!(
        code(meeting(&f, f.ann, dm, "2026-12-15").await.unwrap_err()),
        "not_found"
    );
    let secret = private_room(&f).await;
    assert!(meeting(&f, f.bob, secret, "2026-12-15").await.is_err());
}

#[tokio::test]
async fn page_links_in_messages_become_chips_that_hide_private_pages() {
    let f = fixture().await;
    let open = page(&f, f.ann, None, None, "Roadmap").await;
    let secret = private_room(&f).await;
    let hidden = page(&f, f.ann, None, Some(secret), "Acquisition").await;
    let id = send(
        &f,
        f.ann,
        &format!(
            "See [Roadmap](/s/{}/p/{open}) and /s/x/p/{hidden}, twice /s/{}/p/{open}",
            f.space, f.space
        ),
    )
    .await;
    let mine = room_messages(&f, f.ann, f.room).await;
    let chips = mine
        .iter()
        .find(|m| m.id == id)
        .unwrap()
        .pages
        .clone()
        .unwrap();
    assert_eq!(chips.len(), 2);
    assert!(chips.iter().all(|c| !c.private));
    let bobs = room_messages(&f, f.bob, f.room).await;
    let chips = bobs
        .iter()
        .find(|m| m.id == id)
        .unwrap()
        .pages
        .clone()
        .unwrap();
    let hidden_chip = chips.iter().find(|c| c.page == hidden).unwrap();
    assert!(hidden_chip.private && hidden_chip.title.is_none());
    // Editing the link away drops the chip.
    f.t.as_user(f.ann)
        .mutation::<crate::messages::edit>((id, "never mind".into()))
        .await
        .unwrap();
    let after = room_messages(&f, f.ann, f.room).await;
    assert!(after.iter().find(|m| m.id == id).unwrap().pages.is_none());
}

#[tokio::test]
async fn a_task_description_is_a_hidden_page_readable_as_the_task_is() {
    let f = fixture().await;
    let secret = private_room(&f).await;
    let open =
        f.t.as_user(f.ann)
            .mutation::<crate::boards::create>((f.space, "Open".into(), None, None))
            .await
            .unwrap();
    let closed =
        f.t.as_user(f.ann)
            .mutation::<crate::boards::create>((f.space, "Closed".into(), None, Some(secret)))
            .await
            .unwrap();
    let task = new_task(&f, open, "Ship it").await;
    page(&f, f.bob, None, None, "Handbook").await;
    let fr = &f;
    let describe = move |who: Id<User>| async move {
        fr.t.as_user(who)
            .mutation::<crate::tasks::description>((task.id,))
            .await
    };
    let desc = describe(f.bob).await.unwrap();
    // Made once: a second call (or a second person) gets the same page.
    assert_eq!(describe(f.ann).await.unwrap(), desc);
    let detail =
        f.t.as_user(f.bob)
            .query::<crate::tasks::get>((task.id,))
            .await
            .unwrap();
    assert_eq!(detail.page, Some(desc));
    // It carries the task's title and never shows in the tree.
    let got = info(&f, f.bob, desc).await;
    assert_eq!(got.page.task, Some(task.id));
    assert_eq!(got.page.title, "Ship it");
    assert_eq!(tree(&f, f.bob).await, ["Handbook"]);
    // A rename follows the task.
    f.t.as_user(f.ann)
        .mutation::<crate::tasks::update>((
            task.id,
            Some("Ship it now".into()),
            None,
            None,
            None,
            None,
        ))
        .await
        .unwrap();
    assert_eq!(info(&f, f.bob, desc).await.page.title, "Ship it now");

    // Tree operations don't apply to it.
    let err = move_to(&f, f.bob, desc, None).await.unwrap_err();
    assert_eq!(code(err), "task_description");
    let err =
        f.t.as_user(f.ann)
            .mutation::<pages::remove>((desc,))
            .await
            .unwrap_err();
    assert_eq!(code(err), "task_description");
    let err =
        f.t.as_user(f.bob)
            .mutation::<pages::create>((f.space, Some(desc), None, "Sub".into(), None))
            .await
            .unwrap_err();
    assert_eq!(code(err), "task_description");

    // Its access is the task's: once the task moves to a board in a private room, Bob loses the page,
    // its live ticket, and search hits in it.
    f.t.app()
        .mutation::<docs::append>((
            desc.to_string(),
            Some(Bytes::from(vec![0u8, 0])),
            None,
            "codename heron".to_string(),
            vec![],
            vec![],
        ))
        .await
        .unwrap();
    let hits = move |who: Id<User>| async move {
        fr.t.as_user(who)
            .query::<docs::search>((fr.space, "heron".into()))
            .await
    };
    assert_eq!(hits(f.bob).await.unwrap()[0].page.task, Some(task.id));
    let access = move |who: Id<User>| async move {
        fr.t.app()
            .query::<docs::access>((desc.to_string(), who.to_string()))
            .await
    };
    assert_eq!(access(f.bob).await.unwrap(), "write");
    f.t.as_user(f.ann)
        .mutation::<crate::tasks::moveToBoard>((task.id, closed))
        .await
        .unwrap();
    assert_eq!(access(f.bob).await.unwrap(), "none");
    assert_eq!(access(f.ann).await.unwrap(), "write");
    assert!(hits(f.bob).await.unwrap().is_empty());
    assert_eq!(hits(f.ann).await.unwrap().len(), 1);
    let err =
        f.t.as_user(f.bob)
            .query::<pages::get>((desc,))
            .await
            .unwrap_err();
    assert_eq!(code(err), "forbidden");
    let err =
        f.t.as_user(f.bob)
            .mutation::<docs::connect>((desc,))
            .await
            .unwrap_err();
    assert_eq!(code(err), "forbidden");
}

#[tokio::test]
async fn discussion_and_revisions_follow_page_access() {
    let f = fixture().await;
    let private = page(&f, f.ann, None, Some(private_room(&f).await), "Plans").await;
    let public = page(&f, f.ann, None, None, "Public").await;
    let ann = f.t.as_user(f.ann);
    let bob = f.t.as_user(f.bob);
    let root = ann
        .mutation::<docs::comment>((private, None, String::new(), "Review".into(), vec![]))
        .await
        .unwrap();
    assert!(bob.query::<docs::comments>((private,)).await.is_err());
    assert!(bob.mutation::<docs::resolve>((root, true)).await.is_err());
    assert!(
        bob.mutation::<docs::comment>((public, Some(root), String::new(), "Reply".into(), vec![]))
            .await
            .is_err()
    );
    ann.mutation::<docs::resolve>((root, true)).await.unwrap();
    assert!(ann.query::<docs::comments>((private,)).await.unwrap()[0].resolved);
    for _ in 0..2 {
        ann.mutation::<docs::checkpoint>((private, "Plans".into(), "data".into()))
            .await
            .unwrap();
    }
    let history = ann.query::<docs::versions>((private,)).await.unwrap();
    assert_eq!(history.len(), 1);
    assert!(bob.query::<docs::version>((history[0].id,)).await.is_err());
    assert_eq!(
        ann.query::<docs::version>((history[0].id,)).await.unwrap(),
        "data"
    );
}
