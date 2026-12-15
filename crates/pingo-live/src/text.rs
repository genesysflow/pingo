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
        _ => None,
    }
}

/// Images and files are atoms with no text of their own: search finds them by name (an image by its alt text).
fn file_text(tag: &str, el: &yrs::XmlElementRef, txn: &impl ReadTxn) -> Option<String> {
    let attr = |name: &str| {
        el.get_attribute(txn, name)
            .map(|v| v.to_string(txn))
            .filter(|v| !v.is_empty())
    };
    match tag {
        "image" => Some(attr("alt").or_else(|| attr("name")).unwrap_or_default()),
        "file" => Some(attr("name").unwrap_or_default()),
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
                if let Some(text) = file_text(&tag, &el, txn) {
                    if !text.is_empty() {
                        out.push_str(&text);
                        out.push('\n');
                    }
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

/// At most this many distinct refs are reported per document.
pub const MAX_REFS: usize = 200;

/// What the document points at, as `refs` keys: `t:<task id>` for task chips, `p:<page id>` for page links,
/// `b:<board id>` for embedded boards, `u:<user id>` for `@` mentions (`m:` already means a message).
/// Distinct, in document order. The server checks each one exists.
pub fn refs(txn: &impl ReadTxn) -> Vec<String> {
    fn visit<F: XmlFragment>(node: &F, txn: &impl ReadTxn, out: &mut Vec<String>) {
        for child in node.children(txn) {
            if out.len() >= MAX_REFS {
                return;
            }
            let XmlOut::Element(el) = child else { continue };
            let prefix = match el.tag().as_ref() {
                "taskRef" => Some("t"),
                "pageRef" => Some("p"),
                "boardEmbed" => Some("b"),
                "mention" => Some("u"),
                _ => None,
            };
            if let Some(prefix) = prefix {
                let id = el
                    .get_attribute(txn, "id")
                    .map(|v| v.to_string(txn))
                    .unwrap_or_default();
                let key = format!("{prefix}:{id}");
                if !id.is_empty() && id.len() <= 64 && !out.contains(&key) {
                    out.push(key);
                }
            }
            visit(&el, txn, out);
        }
    }
    let mut out = Vec::new();
    if let Some(root) = txn.get_xml_fragment(FIELD) {
        visit(&root, txn, &mut out);
    }
    out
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
    fn refs_are_distinct_keys_in_document_order() {
        let doc = Doc::new();
        let root = doc.get_or_insert_xml_fragment(FIELD);
        {
            let mut txn = doc.transact_mut();
            let p = root.insert(&mut txn, 0, XmlElementPrelim::empty("paragraph"));
            let t = p.insert(&mut txn, 0, XmlElementPrelim::empty("taskRef"));
            t.insert_attribute(&mut txn, "id", "task1");
            let pr = p.insert(&mut txn, 1, XmlElementPrelim::empty("pageRef"));
            pr.insert_attribute(&mut txn, "id", "page1");
            let list = root.insert(&mut txn, 1, XmlElementPrelim::empty("taskList"));
            let item = list.insert(&mut txn, 0, XmlElementPrelim::empty("taskItem"));
            let ip = item.insert(&mut txn, 0, XmlElementPrelim::empty("paragraph"));
            let again = ip.insert(&mut txn, 0, XmlElementPrelim::empty("taskRef"));
            again.insert_attribute(&mut txn, "id", "task1");
            let b = root.insert(&mut txn, 2, XmlElementPrelim::empty("boardEmbed"));
            b.insert_attribute(&mut txn, "id", "board1");
            let m = ip.insert(&mut txn, 1, XmlElementPrelim::empty("mention"));
            m.insert_attribute(&mut txn, "id", "user1");
            // A chip without an id is ignored.
            root.insert(&mut txn, 3, XmlElementPrelim::empty("taskRef"));
        }
        assert_eq!(
            refs(&doc.transact()),
            ["t:task1", "p:page1", "u:user1", "b:board1"]
        );
    }

    #[test]
    fn images_and_files_are_found_by_name() {
        let doc = Doc::new();
        let root = doc.get_or_insert_xml_fragment(FIELD);
        {
            let mut txn = doc.transact_mut();
            let img = root.insert(&mut txn, 0, XmlElementPrelim::empty("image"));
            img.insert_attribute(&mut txn, "file", "f1");
            img.insert_attribute(&mut txn, "name", "IMG_2041.png");
            img.insert_attribute(&mut txn, "alt", "Release diagram");
            let file = root.insert(&mut txn, 1, XmlElementPrelim::empty("file"));
            file.insert_attribute(&mut txn, "name", "budget-2027.xlsx");
            let p = root.insert(&mut txn, 2, XmlElementPrelim::empty("paragraph"));
            p.insert(&mut txn, 0, XmlTextPrelim::new("after"));
        }
        assert_eq!(
            plain_text(&doc.transact(), 1024),
            "Release diagram\nbudget-2027.xlsx\nafter"
        );
    }

    #[test]
    fn empty_document_is_empty_text() {
        let doc = Doc::new();
        assert_eq!(plain_text(&doc.transact(), 100), "");
    }
}
