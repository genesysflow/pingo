//! End-to-end over a loopback socket with Rust Yjs clients speaking the y-websocket protocol.
use std::collections::HashMap;
use std::net::SocketAddr;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use async_trait::async_trait;
use futures_util::{SinkExt, StreamExt};
use pingo_live::token::{LiveClaims, sign};
use pingo_live::{Access, Flush, Hub, HubConfig, Store, StoreError};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::Message as Ws;
use yrs::sync::{Awareness, Message, SyncMessage};
use yrs::updates::decoder::{Decode, DecoderV1};
use yrs::updates::encoder::Encode;
use yrs::{Doc, GetString, ReadTxn, Text, Transact, Update};

const SECRET: &[u8] = b"live-test-secret";

#[derive(Default)]
struct MemStore {
    docs: Mutex<HashMap<String, Vec<Vec<u8>>>>,
    texts: Mutex<HashMap<String, String>>,
    persists: Mutex<Vec<(String, usize, Vec<String>)>>,
    /// While set, every persist fails: models a process that dies before its writes land.
    down: AtomicBool,
    /// Deleted documents: loads and persists say they're gone.
    gone: Mutex<std::collections::HashSet<String>>,
    /// Per (doc, user) access; anyone not listed may write.
    access: Mutex<HashMap<(String, String), Access>>,
}

#[async_trait]
impl Store for MemStore {
    async fn load(&self, doc: &str) -> Result<Vec<Vec<u8>>, StoreError> {
        if self.gone.lock().unwrap().contains(doc) {
            return Err(StoreError::Gone);
        }
        Ok(self
            .docs
            .lock()
            .unwrap()
            .get(doc)
            .cloned()
            .unwrap_or_default())
    }
    async fn persist(&self, doc: &str, flush: Flush) -> Result<(), StoreError> {
        if self.gone.lock().unwrap().contains(doc) {
            return Err(StoreError::Gone);
        }
        if self.down.load(Ordering::SeqCst) {
            return Err(StoreError::Failed("down".into()));
        }
        self.persists
            .lock()
            .unwrap()
            .push((doc.into(), flush.update.len(), flush.authors.clone()));
        self.texts.lock().unwrap().insert(doc.into(), flush.text);
        self.docs
            .lock()
            .unwrap()
            .entry(doc.into())
            .or_default()
            .push(flush.update);
        Ok(())
    }
    async fn access(&self, doc: &str, user: &str) -> Result<Access, StoreError> {
        Ok(self
            .access
            .lock()
            .unwrap()
            .get(&(doc.to_owned(), user.to_owned()))
            .copied()
            .unwrap_or(Access::Write))
    }
}

async fn serve(hub: Hub) -> SocketAddr {
    let app: axum::Router = pingo_live::router(hub, Arc::new(SECRET.to_vec()));
    let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
    let addr = listener.local_addr().unwrap();
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    addr
}

fn token(doc: &str, user: &str, can_write: bool) -> String {
    sign(
        &LiveClaims {
            doc: doc.into(),
            user: user.into(),
            name: user.into(),
            color: "#888".into(),
            can_write,
            exp: f64::MAX,
        },
        SECRET,
    )
}

type Socket =
    tokio_tungstenite::WebSocketStream<tokio_tungstenite::MaybeTlsStream<tokio::net::TcpStream>>;

/// A minimal y-websocket client: a Yjs doc plus the sync handshake.
struct Client {
    awareness: Awareness,
    ws: Socket,
    /// Awareness states seen from others: client id → JSON (None = removed).
    peers: HashMap<yrs::ClientID, Option<String>>,
}

impl Client {
    async fn connect(addr: SocketAddr, doc: &str, user: &str, can_write: bool) -> Client {
        Self::connect_with(addr, doc, user, can_write, Doc::new()).await
    }

    /// Reconnecting keeps the local doc, as y-websocket does, so offline edits sync back.
    async fn connect_with(
        addr: SocketAddr,
        doc: &str,
        user: &str,
        can_write: bool,
        ydoc: Doc,
    ) -> Client {
        let url = format!(
            "ws://{addr}/live/{doc}?token={}",
            token(doc, user, can_write)
        );
        let (ws, _) = tokio_tungstenite::connect_async(url).await.unwrap();
        let mut c = Client {
            awareness: Awareness::new(ydoc),
            ws,
            peers: HashMap::new(),
        };
        let sv = c.awareness.doc().transact().state_vector();
        c.send(Message::Sync(SyncMessage::SyncStep1(sv))).await;
        c.pump(Duration::from_millis(150)).await;
        c
    }

    async fn send(&mut self, m: Message) {
        self.ws
            .send(Ws::Binary(m.encode_v1().into()))
            .await
            .unwrap();
    }

    fn text(&self) -> String {
        let doc = self.awareness.doc();
        let t = doc.get_or_insert_text("t");
        t.get_string(&doc.transact())
    }

    /// Appends locally and sends the resulting update.
    async fn type_text(&mut self, s: &str) {
        let doc = self.awareness.doc();
        let t = doc.get_or_insert_text("t");
        let before = doc.transact().state_vector();
        {
            let mut txn = doc.transact_mut();
            let len = t.len(&txn);
            t.insert(&mut txn, len, s);
        }
        let update = doc.transact().encode_diff_v1(&before);
        self.send(Message::Sync(SyncMessage::Update(update))).await;
    }

    /// Edits without a connection (offline), returning nothing to send yet.
    fn type_offline(&self, s: &str) {
        let doc = self.awareness.doc();
        let t = doc.get_or_insert_text("t");
        let mut txn = doc.transact_mut();
        let len = t.len(&txn);
        t.insert(&mut txn, len, s);
    }

    /// Reads and handles frames until the socket is quiet for `quiet`.
    async fn pump(&mut self, quiet: Duration) {
        while let Ok(Some(Ok(frame))) = tokio::time::timeout(quiet, self.ws.next()).await {
            let Ws::Binary(data) = frame else { continue };
            let mut decoder = DecoderV1::from(data.as_ref());
            let messages: Vec<Message> = yrs::sync::MessageReader::new(&mut decoder)
                .collect::<Result<_, _>>()
                .unwrap();
            for m in messages {
                match m {
                    Message::Sync(SyncMessage::SyncStep1(sv)) => {
                        let update = self
                            .awareness
                            .doc()
                            .transact()
                            .encode_state_as_update_v1(&sv);
                        self.send(Message::Sync(SyncMessage::SyncStep2(update)))
                            .await;
                    }
                    Message::Sync(SyncMessage::SyncStep2(u) | SyncMessage::Update(u)) => {
                        self.awareness
                            .doc()
                            .transact_mut()
                            .apply_update(Update::decode_v1(&u).unwrap())
                            .unwrap();
                    }
                    Message::Awareness(update) => {
                        for (id, entry) in &update.clients {
                            let json = entry.json.to_string();
                            self.peers.insert(*id, (json != "null").then_some(json));
                        }
                    }
                    _ => {}
                }
            }
        }
    }

    /// Waits for the server to close the socket and returns the close code.
    async fn closed_with(&mut self) -> Option<u16> {
        tokio::time::timeout(Duration::from_secs(2), async {
            loop {
                match self.ws.next().await {
                    Some(Ok(Ws::Close(frame))) => return frame.map(|f| u16::from(f.code)),
                    Some(Ok(_)) => continue,
                    _ => return None,
                }
            }
        })
        .await
        .expect("socket stayed open")
    }

    async fn close(mut self) -> Doc {
        let _ = self.ws.close(None).await;
        self.awareness.doc().clone()
    }
}

fn hub(store: &Arc<MemStore>, flush_every: Duration) -> Hub {
    Hub::new(
        store.clone(),
        HubConfig {
            flush_every,
            ..Default::default()
        },
    )
}

async fn wait_until(mut done: impl FnMut() -> bool) {
    for _ in 0..100 {
        if done() {
            return;
        }
        tokio::time::sleep(Duration::from_millis(20)).await;
    }
    panic!("condition not reached");
}

#[tokio::test]
async fn edits_converge_and_flushes_are_debounced() {
    let store = Arc::new(MemStore::default());
    let h = hub(&store, Duration::from_millis(300));
    let addr = serve(h.clone()).await;
    let mut ann = Client::connect(addr, "p1", "ann", true).await;
    let mut bob = Client::connect(addr, "p1", "bob", true).await;
    for i in 0..60 {
        ann.type_text(&format!("{}", i % 10)).await;
        if i % 3 == 0 {
            bob.type_text("b").await;
        }
    }
    bob.pump(Duration::from_millis(200)).await;
    ann.pump(Duration::from_millis(200)).await;
    assert_eq!(ann.text(), bob.text());
    assert_eq!(ann.text().len(), 80);
    // 80 updates, far fewer writes: one per 300 ms window at most.
    tokio::time::sleep(Duration::from_millis(400)).await;
    let persists = store.persists.lock().unwrap().len();
    assert!(
        (1..=3).contains(&persists),
        "{persists} persists for 80 updates"
    );
    let expected = ann.text();
    ann.close().await;
    bob.close().await;
    wait_until(|| h.open_docs() == 0).await;
    let authors: std::collections::BTreeSet<_> = store
        .persists
        .lock()
        .unwrap()
        .iter()
        .flat_map(|p| p.2.clone())
        .collect();
    assert_eq!(authors, ["ann".to_string(), "bob".to_string()].into());

    // A fresh hub rebuilds the doc from storage alone.
    let addr2 = serve(hub(&store, Duration::from_secs(60))).await;
    let eve = Client::connect(addr2, "p1", "eve", true).await;
    assert_eq!(eve.text(), expected);
    let stored = store.docs.lock().unwrap().get("p1").cloned().unwrap();
    let merged = pingo_live::merge(&stored).unwrap();
    let doc = Doc::new();
    doc.transact_mut()
        .apply_update(Update::decode_v1(&merged).unwrap())
        .unwrap();
    assert_eq!(
        doc.get_or_insert_text("t").get_string(&doc.transact()),
        expected
    );
}

#[tokio::test]
async fn read_only_sockets_receive_but_cannot_write() {
    let store = Arc::new(MemStore::default());
    let addr = serve(hub(&store, Duration::from_millis(100))).await;
    let mut ann = Client::connect(addr, "p2", "ann", true).await;
    let mut viewer = Client::connect(addr, "p2", "vic", false).await;
    ann.type_text("hello").await;
    viewer.pump(Duration::from_millis(150)).await;
    assert_eq!(viewer.text(), "hello");
    viewer.type_text(" vandal").await;
    ann.pump(Duration::from_millis(150)).await;
    assert_eq!(ann.text(), "hello");
}

#[tokio::test]
async fn cursors_are_relayed_and_removed_when_a_socket_leaves() {
    let store = Arc::new(MemStore::default());
    let addr = serve(hub(&store, Duration::from_secs(60))).await;
    let mut ann = Client::connect(addr, "p3", "ann", true).await;
    let mut bob = Client::connect(addr, "p3", "bob", true).await;
    ann.awareness
        .set_local_state(serde_json::json!({"user": {"name": "Ann"}, "cursor": 3}))
        .unwrap();
    let update = ann.awareness.update().unwrap();
    ann.send(Message::Awareness(update)).await;
    bob.pump(Duration::from_millis(150)).await;
    let ann_id = ann.awareness.client_id();
    assert!(bob.peers[&ann_id].as_deref().unwrap().contains("Ann"));
    // A late joiner gets current cursors in the opening messages.
    let carl = Client::connect(addr, "p3", "carl", true).await;
    assert!(carl.peers.get(&ann_id).is_some_and(|s| s.is_some()));
    ann.close().await;
    bob.pump(Duration::from_millis(200)).await;
    assert_eq!(bob.peers[&ann_id], None, "cursor removed on leave");
}

#[tokio::test]
async fn bad_or_mismatched_tokens_are_refused() {
    let store = Arc::new(MemStore::default());
    let addr = serve(hub(&store, Duration::from_secs(60))).await;
    let wrong_doc = format!("ws://{addr}/live/p9?token={}", token("other", "ann", true));
    assert!(tokio_tungstenite::connect_async(wrong_doc).await.is_err());
    let forged = format!(
        "ws://{addr}/live/p9?token={}",
        token("p9", "ann", true).replace('.', ".x")
    );
    assert!(tokio_tungstenite::connect_async(forged).await.is_err());
}

/// The server dies before persisting anything; clients keep their docs and edit offline, then reconnect to a
/// new server. Every edit from every client must survive and reach storage.
#[tokio::test]
async fn unflushed_edits_survive_a_server_crash_through_client_resync() {
    let store = Arc::new(MemStore::default());
    let addr = serve(hub(&store, Duration::from_secs(3600))).await;
    let mut ann = Client::connect(addr, "p4", "ann", true).await;
    let mut bob = Client::connect(addr, "p4", "bob", true).await;
    ann.type_text("ann-1 ").await;
    bob.type_text("bob-1 ").await;
    ann.pump(Duration::from_millis(150)).await;
    bob.pump(Duration::from_millis(150)).await;
    // Crash: nothing written, and the server's memory is gone with the old hub.
    store.down.store(true, Ordering::SeqCst);
    let ann_doc = ann.close().await;
    let bob_doc = bob.close().await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(store.docs.lock().unwrap().get("p4").is_none());

    // Offline edits while the server restarts.
    let ann_offline = Client {
        awareness: Awareness::new(ann_doc),
        ws: tokio_tungstenite::connect_async(format!(
            "ws://{addr}/live/p4?token={}",
            token("p4", "ann", true)
        ))
        .await
        .unwrap()
        .0,
        peers: HashMap::new(),
    };
    ann_offline.type_offline("ann-offline ");
    let ann_doc = ann_offline.close().await;

    store.down.store(false, Ordering::SeqCst);
    let h2 = hub(&store, Duration::from_millis(100));
    let addr2 = serve(h2.clone()).await;
    let mut ann = Client::connect_with(addr2, "p4", "ann", true, ann_doc).await;
    let mut bob = Client::connect_with(addr2, "p4", "bob", true, bob_doc).await;
    ann.pump(Duration::from_millis(200)).await;
    bob.pump(Duration::from_millis(200)).await;
    assert_eq!(ann.text(), bob.text());
    for part in ["ann-1", "bob-1", "ann-offline"] {
        assert!(
            ann.text().contains(part),
            "{part} missing from {:?}",
            ann.text()
        );
    }
    let expected = ann.text();
    ann.close().await;
    bob.close().await;
    wait_until(|| h2.open_docs() == 0).await;
    let eve = Client::connect(
        serve(hub(&store, Duration::from_secs(60))).await,
        "p4",
        "eve",
        true,
    )
    .await;
    assert_eq!(eve.text(), expected);
}

#[tokio::test]
async fn shutdown_closes_sockets_with_1012_and_flushes() {
    let store = Arc::new(MemStore::default());
    let h = hub(&store, Duration::from_secs(3600));
    let addr = serve(h.clone()).await;
    let mut ann = Client::connect(addr, "p5", "ann", true).await;
    ann.type_text("keep me").await;
    tokio::time::sleep(Duration::from_millis(100)).await;
    assert!(store.persists.lock().unwrap().is_empty());
    h.shutdown().await;
    assert_eq!(store.persists.lock().unwrap().len(), 1);
    assert_eq!(store.texts.lock().unwrap()["p5"], "");
    let close = tokio::time::timeout(Duration::from_secs(2), async {
        loop {
            match ann.ws.next().await {
                Some(Ok(Ws::Close(frame))) => return frame.map(|f| u16::from(f.code)),
                Some(Ok(_)) => continue,
                _ => return None,
            }
        }
    })
    .await
    .unwrap();
    assert_eq!(close, Some(1012));
}

#[tokio::test]
async fn lost_access_closes_the_socket_so_the_client_fetches_a_new_token() {
    let store = Arc::new(MemStore::default());
    let h = hub(&store, Duration::from_millis(100));
    let addr = serve(h.clone()).await;
    let mut ann = Client::connect(addr, "p6", "ann", true).await;
    let mut vic = Client::connect(addr, "p6", "vic", true).await;
    let mut reader = Client::connect(addr, "p6", "rae", false).await;
    // Vic drops to read-only: the next flush rechecks and closes Vic's writable socket. Rae's read-only
    // socket is still within what Rae may do, so it stays.
    store
        .access
        .lock()
        .unwrap()
        .insert(("p6".into(), "vic".into()), Access::Read);
    store
        .access
        .lock()
        .unwrap()
        .insert(("p6".into(), "rae".into()), Access::Read);
    ann.type_text("hi").await;
    assert_eq!(vic.closed_with().await, Some(4403));
    reader.pump(Duration::from_millis(250)).await;
    assert_eq!(reader.text(), "hi");
    // Promoted again, Vic reconnects with a writable ticket at once: the room's last check (read-only) is
    // older than the ticket, so it doesn't close the new socket.
    store
        .access
        .lock()
        .unwrap()
        .remove(&("p6".into(), "vic".into()));
    let mut vic = Client::connect(addr, "p6", "vic", true).await;
    vic.type_text("+").await;
    ann.pump(Duration::from_millis(250)).await;
    assert_eq!(ann.text(), "hi+");

    // Without any edit, an explicit recheck (e.g. after a permission change) closes Rae once Rae loses access.
    store
        .access
        .lock()
        .unwrap()
        .insert(("p6".into(), "rae".into()), Access::None);
    h.recheck_doc("p6").await;
    assert_eq!(reader.closed_with().await, Some(4403));
    ann.type_text("!").await;
    ann.pump(Duration::from_millis(250)).await;
    assert_eq!(ann.text(), "hi+!", "Ann keeps editing");
    vic.pump(Duration::from_millis(100)).await;
    assert_eq!(vic.text(), "hi+!");
}

#[tokio::test]
async fn a_deleted_doc_closes_its_sockets_and_is_not_retried() {
    let store = Arc::new(MemStore::default());
    let h = hub(&store, Duration::from_millis(100));
    let addr = serve(h.clone()).await;
    let mut ann = Client::connect(addr, "p7", "ann", true).await;
    ann.type_text("draft").await;
    wait_until(|| store.persists.lock().unwrap().len() == 1).await;
    store.gone.lock().unwrap().insert("p7".into());
    ann.type_text(" more").await;
    assert_eq!(ann.closed_with().await, Some(4404));
    wait_until(|| h.open_docs() == 0).await;
    tokio::time::sleep(Duration::from_millis(300)).await;
    assert_eq!(h.stats().failed_persists.load(Ordering::Relaxed), 0);
    // Opening it again is refused the same way.
    let url = format!("ws://{addr}/live/p7?token={}", token("p7", "ann", true));
    let (ws, _) = tokio_tungstenite::connect_async(url).await.unwrap();
    let mut again = Client {
        awareness: Awareness::new(Doc::new()),
        ws,
        peers: HashMap::new(),
    };
    assert_eq!(again.closed_with().await, Some(4404));
}

#[tokio::test]
async fn a_failed_flush_keeps_its_authors_for_the_retry() {
    let store = Arc::new(MemStore::default());
    let h = hub(&store, Duration::from_millis(100));
    let addr = serve(h.clone()).await;
    let mut ann = Client::connect(addr, "p8", "ann", true).await;
    let mut bob = Client::connect(addr, "p8", "bob", true).await;
    store.down.store(true, Ordering::SeqCst);
    ann.type_text("a").await;
    wait_until(|| h.stats().failed_persists.load(Ordering::Relaxed) > 0).await;
    store.down.store(false, Ordering::SeqCst);
    bob.type_text("b").await;
    wait_until(|| !store.persists.lock().unwrap().is_empty()).await;
    let persists = store.persists.lock().unwrap();
    assert_eq!(persists[0].2, ["ann".to_string(), "bob".to_string()]);
}
