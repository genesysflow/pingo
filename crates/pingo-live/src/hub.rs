//! In-memory documents shared by every socket editing them, with debounced persistence.
//!
//! Keystrokes and cursors only touch memory and the broadcast channel. The database sees at most one write
//! per document every `flush_every` (plus one when the last editor leaves), which keeps co-editing inside
//! RxFerrix's single-writer budget however fast people type.

use std::collections::{BTreeSet, HashMap};
use std::sync::atomic::{AtomicBool, AtomicU64, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex as StdMutex};
use std::time::Duration;

use async_trait::async_trait;
use tokio::sync::{Mutex, Notify, OnceCell, broadcast, watch};
use tokio::time::Instant;
use yrs::sync::{Awareness, AwarenessUpdate, Message, SyncMessage};
use yrs::updates::decoder::Decode;
use yrs::updates::encoder::{Encode, Encoder, EncoderV1};
use yrs::{ClientID, Doc, Origin, ReadTxn, StateVector, Transact, Update};

/// What the hub hands to storage on each flush.
#[derive(Clone, Debug)]
pub struct Flush {
    /// Yjs v1 update holding everything since the previous successful flush.
    pub update: Vec<u8>,
    /// Plain text of the whole document after this update (see [`crate::text`]).
    pub text: String,
    /// What the whole document points at after this update (see [`crate::text::refs`]).
    pub refs: Vec<String>,
    /// Users whose edits are in `update`.
    pub authors: Vec<String>,
}

#[derive(Clone, Debug, thiserror::Error)]
pub enum StoreError {
    /// Worth retrying: the next flush tries again.
    #[error("{0}")]
    Failed(String),
    /// The document no longer exists (deleted or archived): the hub drops it and closes its sockets.
    #[error("document is gone")]
    Gone,
}

/// What a user may do with a document right now. Ordered: a drop below what a token granted closes the socket.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub enum Access {
    None,
    Read,
    Write,
}

/// Durable storage and access checks for documents. The server implements it over RxFerrix; tests use memory.
#[async_trait]
pub trait Store: Send + Sync + 'static {
    /// Every stored update of `doc`, oldest first. A compacted snapshot is just the first update.
    async fn load(&self, doc: &str) -> Result<Vec<Vec<u8>>, StoreError>;
    async fn persist(&self, doc: &str, flush: Flush) -> Result<(), StoreError>;
    /// Rechecked for everyone connected on each flush and every `recheck_every`, so revoked access doesn't
    /// last as long as the socket does.
    async fn access(&self, _doc: &str, _user: &str) -> Result<Access, StoreError> {
        Ok(Access::Write)
    }
}

#[derive(Clone, Debug)]
pub struct HubConfig {
    /// Minimum time between two flushes of one document while people keep editing.
    pub flush_every: Duration,
    /// How often access is rechecked for an open document that nobody edits.
    pub recheck_every: Duration,
    /// Text projection limit handed to search.
    pub max_text_bytes: usize,
}

impl Default for HubConfig {
    fn default() -> Self {
        Self {
            flush_every: Duration::from_secs(10),
            recheck_every: Duration::from_secs(60),
            max_text_bytes: 32 * 1024,
        }
    }
}

/// Counters for tests and metrics.
#[derive(Debug, Default)]
pub struct Stats {
    pub persists: AtomicU64,
    pub persisted_bytes: AtomicU64,
    pub failed_persists: AtomicU64,
    pub updates_applied: AtomicU64,
}

#[derive(Clone)]
pub(crate) struct Frame {
    pub origin: Origin,
    pub data: Arc<[u8]>,
}

/// The latest access decisions for a room's users, watched by its sockets.
#[derive(Clone, Default)]
pub(crate) struct Verdict {
    pub gone: bool,
    pub access: Arc<HashMap<String, Access>>,
}

struct RoomState {
    awareness: Awareness,
    /// What storage already has; flushes send the diff from here.
    persisted: StateVector,
    authors: BTreeSet<String>,
}

pub(crate) struct Room {
    name: String,
    state: Mutex<RoomState>,
    ready: OnceCell<()>,
    tx: broadcast::Sender<Frame>,
    dirty: Arc<AtomicBool>,
    conns: AtomicUsize,
    /// Connected users and how many sockets each has open.
    users: StdMutex<HashMap<String, usize>>,
    verdict: watch::Sender<Verdict>,
    gone: AtomicBool,
    idle: Notify,
    flushing: Mutex<()>,
}

struct HubInner {
    store: Arc<dyn Store>,
    config: HubConfig,
    rooms: StdMutex<HashMap<String, Arc<Room>>>,
    stats: Stats,
    next_conn: AtomicU64,
    closing: watch::Sender<bool>,
}

/// Cheap to clone; one per server.
#[derive(Clone)]
pub struct Hub(Arc<HubInner>);

impl Hub {
    pub fn new(store: Arc<dyn Store>, config: HubConfig) -> Self {
        Self(Arc::new(HubInner {
            store,
            config,
            rooms: StdMutex::new(HashMap::new()),
            stats: Stats::default(),
            next_conn: AtomicU64::new(1),
            closing: watch::channel(false).0,
        }))
    }

    pub fn stats(&self) -> &Stats {
        &self.0.stats
    }

    /// Documents currently held in memory.
    pub fn open_docs(&self) -> usize {
        self.0.rooms.lock().unwrap().len()
    }

    /// Server shutdown or takeover: close every socket (clients reconnect to the next process and resync),
    /// then flush what's dirty.
    pub async fn shutdown(&self) {
        self.0.closing.send_replace(true);
        self.flush_all().await;
    }

    pub(crate) fn closing(&self) -> watch::Receiver<bool> {
        self.0.closing.subscribe()
    }

    /// Flushes every dirty document.
    pub async fn flush_all(&self) {
        let rooms: Vec<_> = self.0.rooms.lock().unwrap().values().cloned().collect();
        for room in rooms {
            if room.dirty.load(Ordering::SeqCst) {
                self.flush(&room).await;
            }
        }
    }

    /// Rechecks access for everyone connected to `doc` now, e.g. right after a permission change.
    pub async fn recheck_doc(&self, doc: &str) {
        let room = self.0.rooms.lock().unwrap().get(doc).cloned();
        if let Some(room) = room {
            self.recheck(&room).await;
        }
    }

    /// Joins a document, loading it from storage if no one has it open. Pair with [`Hub::leave`].
    pub(crate) async fn join(
        &self,
        doc: &str,
        user: &str,
    ) -> Result<(Arc<Room>, Origin), StoreError> {
        let room = {
            let mut rooms = self.0.rooms.lock().unwrap();
            let room = rooms
                .entry(doc.to_owned())
                .or_insert_with(|| self.spawn_room(doc))
                .clone();
            // Counted under the map lock, so the flusher can't unload a room someone is joining.
            room.conns.fetch_add(1, Ordering::SeqCst);
            *room
                .users
                .lock()
                .unwrap()
                .entry(user.to_owned())
                .or_default() += 1;
            room
        };
        if let Err(e) = room.ready.get_or_try_init(|| self.load(&room)).await {
            if matches!(e, StoreError::Gone) {
                self.drop_room(&room);
            }
            self.leave(&room, user, &[]).await;
            return Err(e);
        }
        let origin = Origin::from(self.0.next_conn.fetch_add(1, Ordering::Relaxed));
        Ok((room, origin))
    }

    /// Leaves a document: removes the socket's cursors and, for the last socket, flushes now.
    pub(crate) async fn leave(&self, room: &Arc<Room>, user: &str, clients: &[ClientID]) {
        if !clients.is_empty() {
            let mut st = room.state.lock().await;
            for id in clients {
                st.awareness.remove_state(*id);
            }
            if let Ok(update) = st.awareness.update_with_clients(clients.iter().copied()) {
                let _ = room.tx.send(Frame {
                    origin: Origin::from(0u64),
                    data: Message::Awareness(update).encode_v1().into(),
                });
            }
        }
        {
            let mut users = room.users.lock().unwrap();
            if let Some(n) = users.get_mut(user) {
                *n -= 1;
                if *n == 0 {
                    users.remove(user);
                }
            }
        }
        if room.conns.fetch_sub(1, Ordering::SeqCst) == 1 {
            room.idle.notify_one();
        }
    }

    fn spawn_room(&self, doc: &str) -> Arc<Room> {
        let (tx, _) = broadcast::channel(1024);
        let mut awareness = Awareness::new(Doc::new());
        awareness.clean_local_state();
        let room = Arc::new(Room {
            name: doc.to_owned(),
            state: Mutex::new(RoomState {
                awareness,
                persisted: StateVector::default(),
                authors: BTreeSet::new(),
            }),
            ready: OnceCell::new(),
            tx,
            dirty: Arc::new(AtomicBool::new(false)),
            conns: AtomicUsize::new(0),
            users: StdMutex::new(HashMap::new()),
            verdict: watch::channel(Verdict::default()).0,
            gone: AtomicBool::new(false),
            idle: Notify::new(),
            flushing: Mutex::new(()),
        });
        let hub = self.clone();
        let flusher = room.clone();
        tokio::spawn(async move { hub.run_flusher(flusher).await });
        room
    }

    /// The document no longer exists: forget it, so later joins load again (and fail), and close its sockets.
    fn drop_room(&self, room: &Arc<Room>) {
        room.gone.store(true, Ordering::SeqCst);
        room.dirty.store(false, Ordering::SeqCst);
        {
            let mut rooms = self.0.rooms.lock().unwrap();
            if rooms.get(&room.name).is_some_and(|r| Arc::ptr_eq(r, room)) {
                rooms.remove(&room.name);
            }
        }
        room.verdict.send_modify(|v| v.gone = true);
        room.idle.notify_one();
    }

    async fn load(&self, room: &Arc<Room>) -> Result<(), StoreError> {
        let updates = self.0.store.load(&room.name).await?;
        let bad = |e: &dyn std::fmt::Display| StoreError::Failed(format!("stored update: {e}"));
        let mut st = room.state.lock().await;
        {
            let mut txn = st.awareness.doc().transact_mut();
            for bytes in updates {
                let update = Update::decode_v1(&bytes).map_err(|e| bad(&e))?;
                txn.apply_update(update).map_err(|e| bad(&e))?;
            }
        }
        let loaded = st.awareness.doc().transact().state_vector();
        st.persisted = loaded;
        // Subscribed after loading, so stored history neither marks the room dirty nor gets rebroadcast.
        let tx = room.tx.clone();
        let dirty = room.dirty.clone();
        st.awareness
            .doc()
            .observe_update_v1(
                "live",
                move |txn: &yrs::TransactionMut, e: &yrs::UpdateEvent| {
                    dirty.store(true, Ordering::SeqCst);
                    let _ = tx.send(Frame {
                        origin: txn.origin().cloned().unwrap_or_else(|| Origin::from(0u64)),
                        data: Message::Sync(SyncMessage::Update(e.update.clone()))
                            .encode_v1()
                            .into(),
                    });
                },
            )
            .map_err(|e| bad(&e))?;
        Ok(())
    }

    async fn run_flusher(&self, room: Arc<Room>) {
        let every = self.0.config.flush_every;
        let mut checked = Instant::now();
        loop {
            tokio::select! {
                _ = tokio::time::sleep(every) => {}
                _ = room.idle.notified() => {}
            }
            if room.gone.load(Ordering::SeqCst) {
                return;
            }
            if room.dirty.load(Ordering::SeqCst) {
                // A flush rechecks access itself.
                if self.flush(&room).await {
                    checked = Instant::now();
                }
            } else if room.conns.load(Ordering::SeqCst) > 0
                && checked.elapsed() >= self.0.config.recheck_every
            {
                self.recheck(&room).await;
                checked = Instant::now();
            }
            if room.gone.load(Ordering::SeqCst) {
                return;
            }
            if room.conns.load(Ordering::SeqCst) == 0 && !room.dirty.load(Ordering::SeqCst) {
                let mut rooms = self.0.rooms.lock().unwrap();
                if room.conns.load(Ordering::SeqCst) == 0 {
                    if rooms.get(&room.name).is_some_and(|r| Arc::ptr_eq(r, &room)) {
                        rooms.remove(&room.name);
                    }
                    return;
                }
            }
        }
    }

    /// Asks storage what each connected user may do now and tells their sockets.
    async fn recheck(&self, room: &Arc<Room>) {
        let users: Vec<String> = room.users.lock().unwrap().keys().cloned().collect();
        let mut access = HashMap::with_capacity(users.len());
        for user in users {
            match self.0.store.access(&room.name, &user).await {
                Ok(a) => {
                    access.insert(user, a);
                }
                Err(StoreError::Gone) => {
                    self.drop_room(room);
                    return;
                }
                // Keep the last decision; the next check tries again.
                Err(StoreError::Failed(e)) => {
                    tracing::warn!(doc = %room.name, error = %e, "live access check failed");
                    if let Some(a) = room.verdict.borrow().access.get(&user) {
                        access.insert(user, *a);
                    }
                }
            }
        }
        room.verdict.send_if_modified(|v| {
            if *v.access == access {
                return false;
            }
            v.access = Arc::new(access);
            true
        });
    }

    /// Sends everything since the last successful flush to storage. Returns whether it succeeded.
    pub(crate) async fn flush(&self, room: &Arc<Room>) -> bool {
        let _one_at_a_time = room.flushing.lock().await;
        let (flush, sv) = {
            let mut st = room.state.lock().await;
            room.dirty.store(false, Ordering::SeqCst);
            // Taken now: anyone who edits while the write is in flight belongs to the next flush.
            let authors = std::mem::take(&mut st.authors);
            let txn = st.awareness.doc().transact();
            let flush = Flush {
                update: txn.encode_diff_v1(&st.persisted),
                text: crate::text::plain_text(&txn, self.0.config.max_text_bytes),
                refs: crate::text::refs(&txn),
                authors: authors.into_iter().collect(),
            };
            (flush, txn.state_vector())
        };
        let bytes = flush.update.len() as u64;
        let authors = flush.authors.clone();
        match self.0.store.persist(&room.name, flush).await {
            Ok(()) => {
                room.state.lock().await.persisted = sv;
                self.0.stats.persists.fetch_add(1, Ordering::Relaxed);
                self.0
                    .stats
                    .persisted_bytes
                    .fetch_add(bytes, Ordering::Relaxed);
                self.recheck(room).await;
                true
            }
            Err(StoreError::Gone) => {
                tracing::info!(doc = %room.name, "live doc is gone; closing it");
                self.drop_room(room);
                false
            }
            Err(StoreError::Failed(e)) => {
                tracing::warn!(doc = %room.name, error = %e, "live doc flush failed; will retry");
                room.state.lock().await.authors.extend(authors);
                room.dirty.store(true, Ordering::SeqCst);
                self.0.stats.failed_persists.fetch_add(1, Ordering::Relaxed);
                false
            }
        }
    }
}

/// One socket's view of a room.
pub(crate) struct Session {
    pub room: Arc<Room>,
    pub origin: Origin,
    pub user: String,
    pub can_write: bool,
    /// Awareness client ids this socket announced, removed when it leaves.
    pub clients: BTreeSet<ClientID>,
}

impl Session {
    pub fn subscribe(&self) -> broadcast::Receiver<Frame> {
        self.room.tx.subscribe()
    }

    pub fn verdicts(&self) -> watch::Receiver<Verdict> {
        self.room.verdict.subscribe()
    }

    /// Whether the latest verdict still allows what this socket's token granted.
    pub fn still_allowed(&self, v: &Verdict) -> bool {
        if v.gone {
            return false;
        }
        let granted = if self.can_write {
            Access::Write
        } else {
            Access::Read
        };
        v.access.get(&self.user).is_none_or(|a| *a >= granted)
    }

    /// The opening messages: the server's state vector (so the client sends what we miss) and current cursors.
    pub async fn start(&self) -> Vec<u8> {
        let st = self.room.state.lock().await;
        let mut enc = EncoderV1::new();
        let sv = st.awareness.doc().transact().state_vector();
        Message::Sync(SyncMessage::SyncStep1(sv)).encode(&mut enc);
        if let Ok(update) = st.awareness.update()
            && !update.clients.is_empty()
        {
            Message::Awareness(update).encode(&mut enc);
        }
        enc.to_vec()
    }

    /// Handles one binary frame from the client and returns the direct reply, if any.
    pub async fn handle(
        &mut self,
        hub: &Hub,
        data: &[u8],
    ) -> Result<Option<Vec<u8>>, yrs::sync::Error> {
        use yrs::updates::decoder::DecoderV1;
        let mut decoder = DecoderV1::from(data);
        let reader = yrs::sync::MessageReader::new(&mut decoder);
        let mut reply = EncoderV1::new();
        let mut replied = false;
        let messages: Vec<Message> = reader.collect::<Result<_, _>>()?;
        let mut st = self.room.state.lock().await;
        for message in messages {
            match message {
                Message::Sync(SyncMessage::SyncStep1(sv)) => {
                    let update = st.awareness.doc().transact().encode_state_as_update_v1(&sv);
                    Message::Sync(SyncMessage::SyncStep2(update)).encode(&mut reply);
                    replied = true;
                }
                Message::Sync(SyncMessage::SyncStep2(bytes) | SyncMessage::Update(bytes)) => {
                    if !self.can_write {
                        continue;
                    }
                    let update = Update::decode_v1(&bytes)?;
                    // The origin lets the update observer skip echoing back to this socket.
                    st.awareness
                        .doc()
                        .transact_mut_with(self.origin.clone())
                        .apply_update(update)?;
                    st.authors.insert(self.user.clone());
                    hub.0.stats.updates_applied.fetch_add(1, Ordering::Relaxed);
                }
                Message::Awareness(update) => {
                    self.clients.extend(update.clients.keys().copied());
                    let frame = Message::Awareness(AwarenessUpdate {
                        clients: update.clients.clone(),
                    })
                    .encode_v1();
                    st.awareness.apply_update(update)?;
                    let _ = self.room.tx.send(Frame {
                        origin: self.origin.clone(),
                        data: frame.into(),
                    });
                }
                Message::AwarenessQuery => {
                    Message::Awareness(st.awareness.update()?).encode(&mut reply);
                    replied = true;
                }
                Message::Auth(_) | Message::Custom(..) => {}
            }
        }
        Ok(replied.then(|| reply.to_vec()))
    }
}
