//! Live documents for Pingo: Yjs sync and cursors over `/live`, kept in memory and flushed to storage at a
//! bounded rate. See `docs/WORK_PLAN.md` §3.5 and §5.4.

pub mod hub;
pub mod text;
pub mod token;
pub mod ws;

pub use hub::{Access, Flush, Hub, HubConfig, Stats, Store, StoreError};
pub use ws::{SecretSource, router};

#[derive(Debug, thiserror::Error)]
#[error("invalid stored document: {0}")]
pub struct DecodeError(String);

/// Folds stored updates into one (compaction). Runs in a server action, never in a mutation.
pub fn merge(updates: &[Vec<u8>]) -> Result<Vec<u8>, DecodeError> {
    yrs::merge_updates_v1(updates).map_err(|e| DecodeError(e.to_string()))
}

/// Plain text of a stored document (snapshot plus updates), e.g. to rebuild a search index.
pub fn text_of(updates: &[Vec<u8>], max_bytes: usize) -> Result<String, DecodeError> {
    use yrs::updates::decoder::Decode;
    use yrs::{Doc, Transact, Update};
    let doc = Doc::new();
    {
        let mut txn = doc.transact_mut();
        for bytes in updates {
            let update = Update::decode_v1(bytes).map_err(|e| DecodeError(e.to_string()))?;
            txn.apply_update(update)
                .map_err(|e| DecodeError(e.to_string()))?;
        }
    }
    Ok(text::plain_text(&doc.transact(), max_bytes))
}
