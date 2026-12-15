//! Plain-text projection of a ProseMirror document stored by `y-prosemirror`, for full-text search.
//!
//! Runs on the hub, outside any mutation, so persisting stays cheap for the single RxFerrix writer.

use yrs::types::text::TextRef;
use yrs::{GetString, ReadTxn, Xml, XmlFragment, XmlOut};

/// TipTap's Collaboration extension stores the document in this root fragment by default.
pub const FIELD: &str = "default";

/// Inline nodes stay on the current line; every other element ends a line.
fn inline_text(tag: &str, el: &yrs::XmlElementRef, txn: &impl ReadTxn) -> Option<String> {
    match tag {
        "hardBreak" => Some("\n".into()),
        "mention" | "taskRef" | "pageRef" => Some(
            el.get_attribute(txn, "label")
                .map(|v| v.to_string(txn))
                .unwrap_or_default(),
        ),
        "image" => Some(String::new()),
        _ => None,
    }
}

fn walk<F: XmlFragment>(node: &F, txn: &impl ReadTxn, out: &mut String) {
    for child in node.children(txn) {
        match child {
            XmlOut::Text(t) => out.push_str(&AsRef::<TextRef>::as_ref(&t).get_string(txn)),
            XmlOut::Element(el) => {
                let tag = el.tag().clone();
                if let Some(text) = inline_text(&tag, &el, txn) {
                    out.push_str(&text);
                    continue;
                }
                walk(&el, txn, out);
                if !out.is_empty() && !out.ends_with('\n') {
                    out.push('\n');
                }
            }
            XmlOut::Fragment(f) => walk(&f, txn, out),
        }
    }
}

/// The document's text, one block per line, truncated to `max_bytes` on a char boundary.
pub fn plain_text(txn: &impl ReadTxn, max_bytes: usize) -> String {
    let Some(root) = txn.get_xml_fragment(FIELD) else {
        return String::new();
    };
    let mut out = String::new();
    walk(&root, txn, &mut out);
    let mut text = out.trim_end().to_owned();
    if text.len() > max_bytes {
        let mut end = max_bytes;
        while !text.is_char_boundary(end) {
            end -= 1;
        }
        text.truncate(end);
    }
    text
}

#[cfg(test)]
mod tests {
    use super::*;
    use yrs::{Doc, Text, Transact, XmlElementPrelim, XmlTextPrelim};

    #[test]
    fn blocks_become_lines_and_inline_nodes_stay_inline() {
        let doc = Doc::new();
        let root = doc.get_or_insert_xml_fragment(FIELD);
        {
            let mut txn = doc.transact_mut();
            let h = root.insert(&mut txn, 0, XmlElementPrelim::empty("heading"));
            h.insert(&mut txn, 0, XmlTextPrelim::new("Launch plan"));
            let p = root.insert(&mut txn, 1, XmlElementPrelim::empty("paragraph"));
            let t = p.insert(&mut txn, 0, XmlTextPrelim::new("Ship it, "));
            let m = p.insert(&mut txn, 1, XmlElementPrelim::empty("mention"));
            m.insert_attribute(&mut txn, "label", "@ada");
            let t2 = p.insert(&mut txn, 2, XmlTextPrelim::new(" says hi"));
            t2.push(&mut txn, "!");
            let _ = t;
            let list = root.insert(&mut txn, 2, XmlElementPrelim::empty("bulletList"));
            let item = list.insert(&mut txn, 0, XmlElementPrelim::empty("listItem"));
            let ip = item.insert(&mut txn, 0, XmlElementPrelim::empty("paragraph"));
            ip.insert(&mut txn, 0, XmlTextPrelim::new("tests ✅"));
        }
        let txn = doc.transact();
        assert_eq!(
            plain_text(&txn, 1 << 15),
            "Launch plan\nShip it, @ada says hi!\ntests ✅"
        );
        // Truncation never splits a character.
        let short = plain_text(&txn, 33);
        assert!(short.len() <= 33 && short.starts_with("Launch plan"));
        let cut = plain_text(
            &txn,
            "Launch plan\nShip it, @ada says hi!\ntests ".len() + 1,
        );
        assert!(cut.ends_with("tests "));
    }

    #[test]
    fn empty_document_is_empty_text() {
        let doc = Doc::new();
        assert_eq!(plain_text(&doc.transact(), 100), "");
    }
}
