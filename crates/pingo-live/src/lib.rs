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
    Ok(digest(updates, max_bytes)?.0)
}

/// Plain text and refs of a stored document. An import hands the server a whole document as one update, and
/// the server reads both from the bytes itself rather than trusting the client's account of them.
pub fn digest(updates: &[Vec<u8>], max_bytes: usize) -> Result<(String, Vec<String>), DecodeError> {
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
    let txn = doc.transact();
    Ok((text::plain_text(&txn, max_bytes), text::refs(&txn)))
}

#[cfg(test)]
mod tests {
    use super::*;
    use yrs::{Doc, ReadTxn, Transact, Xml, XmlElementPrelim, XmlFragment, XmlTextPrelim};

    #[test]
    fn digest_reads_text_and_refs_and_refuses_garbage() {
        let doc = Doc::new();
        let root = doc.get_or_insert_xml_fragment(text::FIELD);
        {
            let mut txn = doc.transact_mut();
            let p = root.insert(&mut txn, 0, XmlElementPrelim::empty("paragraph"));
            p.insert(&mut txn, 0, XmlTextPrelim::new("Ship it"));
            let chip = p.insert(&mut txn, 1, XmlElementPrelim::empty("pageRef"));
            chip.insert_attribute(&mut txn, "id", "abc");
        }
        let update = doc
            .transact()
            .encode_state_as_update_v1(&yrs::StateVector::default());
        let (text, refs) = digest(&[update], 1024).unwrap();
        assert!(text.contains("Ship it"), "{text}");
        assert_eq!(refs, vec!["p:abc".to_string()]);
        assert!(digest(&[vec![0xff, 0x13, 0x07]], 1024).is_err());
    }
}
