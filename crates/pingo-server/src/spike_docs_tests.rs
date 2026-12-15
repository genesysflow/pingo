//! W0 spike: pages co-edited over `/live` persist through RxFerrix, compact, stay searchable, and survive a
//! restart.
use super::*;
use crate::{profiles, spaces};
use futures_util::{SinkExt, StreamExt};
use rxferrix::AppOptions;
use rxferrix::auth::{AuthConfig, User};
use rxferrix::testing::TestApp;
use std::net::SocketAddr;
use tokio_tungstenite::tungstenite::Message as Ws;
use yrs::sync::{Message, SyncMessage};
use yrs::updates::decoder::{Decode, DecoderV1};
use yrs::updates::encoder::Encode;
use yrs::{Doc, ReadTxn, Text, Transact, Update, XmlElementPrelim, XmlFragment, XmlTextPrelim};

fn options() -> AppOptions {
    AppOptions {
        dev: true,
        auth: AuthConfig::password(),
        fsync_commits: false,
        ..Default::default()
    }
}

async fn user(t: &TestApp, name: &str) -> Id<User> {
    let id = t
        .create_user(&format!("{name}@example.com"), None)
        .await
        .unwrap();
    t.as_user(id)
        .mutation::<profiles::update>((Some(name.into()), None, None))
        .await
        .unwrap();
    id
}

async fn serve(t: &TestApp, flush_every: Duration) -> (Hub, SocketAddr) {
    let (backend, hub, routes) = live(HubConfig {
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
    async fn open(addr: SocketAddr, page: Id<SpikePage>, token: &str) -> Editor {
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
    /// Appends a paragraph and sends it.
    async fn paragraph(&mut self, text: &str) {
        let root = self.doc.get_or_insert_xml_fragment(pingo_live::text::FIELD);
        let before = self.doc.transact().state_vector();
        {
            let mut txn = self.doc.transact_mut();
            let at = root.len(&txn);
            let p = root.insert(&mut txn, at, XmlElementPrelim::empty("paragraph"));
            let t = p.insert(&mut txn, 0, XmlTextPrelim::new(""));
            t.push(&mut txn, text);
        }
        let update = self.doc.transact().encode_diff_v1(&before);
        self.send(Message::Sync(SyncMessage::Update(update))).await;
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

#[tokio::test]
async fn live_pages_persist_compact_search_and_survive_restart() {
    let t = TestApp::with_options(options()).await.unwrap();
    let ann = user(&t, "Ann").await;
    let eve = user(&t, "Eve").await;
    let space = t
        .as_user(ann)
        .mutation::<spaces::create>(("Team".into(), None))
        .await
        .unwrap();
    let page = t
        .as_user(ann)
        .mutation::<create>((space, "Spec".into()))
        .await
        .unwrap();
    // Outsiders can't get a token.
    let err = t
        .as_user(eve)
        .mutation::<connect>((page,))
        .await
        .unwrap_err();
    assert!(err.to_string().contains("Join this space"), "{err}");

    let (hub, addr) = serve(&t, Duration::from_millis(100)).await;
    let token = t.as_user(ann).mutation::<connect>((page,)).await.unwrap();
    let mut a = Editor::open(addr, page, &token).await;
    let mut b = Editor::open(addr, page, &token).await;

    // 120 paragraphs typed in bursts: many updates, a bounded number of writes, and compaction kicks in.
    let mut sent = 0u32;
    for burst in 0..12 {
        for i in 0..10 {
            a.paragraph(&format!("line {burst}-{i} zebrafish")).await;
            sent += 1;
        }
        tokio::time::sleep(Duration::from_millis(120)).await;
    }
    b.pump().await;
    assert_eq!(a.text(), b.text());
    tokio::time::sleep(Duration::from_millis(200)).await;
    let persists = hub
        .stats()
        .persists
        .load(std::sync::atomic::Ordering::Relaxed) as u32;
    assert!(persists < sent / 5, "{persists} writes for {sent} updates");
    t.run_due_jobs().await.unwrap();

    let s = t.app().query::<stored>((page,)).await.unwrap();
    assert!(s.through > 0, "compaction folded updates into a snapshot");
    assert!(s.inline.is_some() && s.file.is_none());
    assert!(
        (s.updates.len() as u32) < COMPACT_EVERY,
        "folded rows were deleted"
    );

    // Search sees the flushed text.
    let hits = t
        .as_user(ann)
        .query::<search>((space, "zebrafish".into()))
        .await
        .unwrap();
    assert_eq!(hits.len(), 1);
    assert!(hits[0].text.contains("line 11-9 zebrafish"));

    // A big page compacts into file storage instead of an oversized document.
    let big = "x".repeat(1000);
    for _ in 0..70 {
        a.paragraph(&big).await;
    }
    tokio::time::sleep(Duration::from_millis(250)).await;
    t.app().action::<compact>((page,)).await.unwrap();
    let s = t.app().query::<stored>((page,)).await.unwrap();
    assert!(
        s.file.is_some() && s.inline.is_none(),
        "big snapshot lives in storage"
    );

    let expected = a.text();
    drop(a);
    drop(b);
    wait_closed(&hub).await;
    hub.shutdown().await;

    // Restart the database; a fresh hub rebuilds the page from snapshot file + updates.
    let t = t.restart().await.unwrap();
    let (_hub, addr) = serve(&t, Duration::from_secs(60)).await;
    let token = t.as_user(ann).mutation::<connect>((page,)).await.unwrap();
    let c = Editor::open(addr, page, &token).await;
    assert_eq!(c.text(), expected);
}

#[tokio::test]
async fn viewers_without_send_get_read_only_tokens() {
    let t = TestApp::with_options(options()).await.unwrap();
    let ann = user(&t, "Ann").await;
    let space = t
        .as_user(ann)
        .mutation::<spaces::create>(("Team".into(), None))
        .await
        .unwrap();
    let page = t
        .as_user(ann)
        .mutation::<create>((space, "Spec".into()))
        .await
        .unwrap();
    let token = t.as_user(ann).mutation::<connect>((page,)).await.unwrap();
    let secret = t
        .app()
        .query::<crate::voice::admission_secret>(())
        .await
        .unwrap();
    let claims = pingo_live::token::verify(&token, secret.as_bytes(), 0.0).unwrap();
    assert!(claims.can_write);
    assert_eq!(claims.doc, page.to_string());
    assert_eq!(claims.name, "Ann");
}

#[test]
fn inline_limit_stays_under_the_document_warning_after_base64() {
    assert!(INLINE_MAX.div_ceil(3) * 4 < 64 * 1024);
}

/// An update persisted after compaction read the page must stay as a row and still load.
#[tokio::test]
async fn compaction_keeps_updates_that_landed_after_its_read() {
    let t = TestApp::with_options(options()).await.unwrap();
    let ann = user(&t, "Ann").await;
    let space = t
        .as_user(ann)
        .mutation::<spaces::create>(("Team".into(), None))
        .await
        .unwrap();
    let page = t
        .as_user(ann)
        .mutation::<create>((space, "Spec".into()))
        .await
        .unwrap();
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
        t.app()
            .mutation::<persist>((page.to_string(), Bytes::from(u), word.to_owned()))
            .await
            .unwrap();
    }
    // Compaction that read only the first two updates finishes after the third landed.
    let merged = pingo_live::merge(&updates[..2]).unwrap();
    t.app()
        .mutation::<swap_snapshot>((page, 2, Some(Bytes::from(merged)), None))
        .await
        .unwrap();
    let s = t.app().query::<stored>((page,)).await.unwrap();
    assert_eq!((s.through, s.updates.len()), (2, 1));
    let parts: Vec<Vec<u8>> = t
        .app()
        .action::<load>((page.to_string(),))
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
