//! Imports: the page tree in batches, and a converted document stored as an empty page's content.
use super::*;
use crate::docs;
use crate::imports::{self, NewPage};
use crate::pages::{self, PageSummary};
use yrs::{Doc, ReadTxn, StateVector, Transact, Xml, XmlElementPrelim, XmlFragment, XmlTextPrelim};

type PageId = Id<pages::Page>;

fn item(title: &str, within: Option<u32>) -> NewPage {
    NewPage {
        title: title.into(),
        icon: None,
        parent: None,
        within,
    }
}
async fn import(f: &Fixture, who: Id<User>, items: Vec<NewPage>) -> Result<Vec<PageId>> {
    f.t.as_user(who)
        .mutation::<imports::pages>((f.space, items))
        .await
}
async fn tree(f: &Fixture) -> Vec<PageSummary> {
    f.t.as_user(f.ann)
        .query::<pages::tree>((f.space,))
        .await
        .unwrap()
}
/// A document as the editor would store it: a paragraph of text, then a link to `page`.
fn document(text: &str, page: Option<PageId>) -> Vec<u8> {
    let doc = Doc::new();
    let root = doc.get_or_insert_xml_fragment(pingo_live::text::FIELD);
    {
        let mut txn = doc.transact_mut();
        let p = root.insert(&mut txn, 0, XmlElementPrelim::empty("paragraph"));
        p.insert(&mut txn, 0, XmlTextPrelim::new(text));
        if let Some(page) = page {
            let chip = p.insert(&mut txn, 1, XmlElementPrelim::empty("pageRef"));
            chip.insert_attribute(&mut txn, "id", page.to_string());
        }
    }
    doc.transact()
        .encode_state_as_update_v1(&StateVector::default())
}
async fn content(f: &Fixture, who: Id<User>, page: PageId, bytes: Vec<u8>) -> Result<()> {
    f.t.as_user(who)
        .action::<imports::content>((page, Some(Bytes::from(bytes)), None))
        .await
}

#[tokio::test]
async fn a_batch_builds_the_tree_in_order_under_an_existing_page() {
    let f = fixture().await;
    let root = import(&f, f.ann, vec![item("Imported from Outline", None)])
        .await
        .unwrap()[0];
    let ids = import(
        &f,
        f.ann,
        vec![
            NewPage {
                parent: Some(root),
                icon: Some("📘".into()),
                ..item("Handbook", None)
            },
            item("Onboarding", Some(0)),
            item("Benefits", Some(0)),
            NewPage {
                parent: Some(root),
                // Not one emoji: dropped rather than failing the import.
                icon: Some("not an emoji at all".into()),
                ..item(&"Long ".repeat(40), None)
            },
        ],
    )
    .await
    .unwrap();
    let pages = tree(&f).await;
    let get = |id: PageId| pages.iter().find(|p| p.id == id).unwrap().clone();
    assert_eq!(get(ids[0]).parent, Some(root));
    assert_eq!(get(ids[0]).icon.as_deref(), Some("📘"));
    assert_eq!(get(ids[1]).parent, Some(ids[0]));
    assert_eq!(get(ids[2]).parent, Some(ids[0]));
    // Siblings keep the export's order.
    assert!(get(ids[1]).rank < get(ids[2]).rank);
    assert!(get(ids[0]).rank < get(ids[3]).rank);
    assert_eq!(
        get(ids[3]).title.chars().count(),
        120 - 1,
        "cut, then trimmed"
    );
    assert_eq!(get(ids[3]).icon, None);
    // Titles are searchable straight away.
    let hits =
        f.t.as_user(f.bob)
            .query::<docs::search>((f.space, "Onboarding".into()))
            .await
            .unwrap();
    assert_eq!(hits.len(), 1);

    // Only earlier pages of the batch can be parents, and only people who can edit work may import.
    let err = import(&f, f.ann, vec![item("A", Some(0))])
        .await
        .unwrap_err();
    assert_eq!(code(err), "invalid_parent");
    let err = import(&f, f.eve, vec![item("A", None)]).await.unwrap_err();
    assert_eq!(code(err), "forbidden");
    let many = (0..101).map(|i| item(&format!("P{i}"), None)).collect();
    assert_eq!(code(import(&f, f.ann, many).await.unwrap_err()), "too_many");
}

#[tokio::test]
async fn content_fills_an_empty_page_once_and_indexes_text_and_links() {
    let f = fixture().await;
    let ids = import(&f, f.ann, vec![item("Plan", None), item("Notes", None)])
        .await
        .unwrap();
    let (plan, notes) = (ids[0], ids[1]);
    content(
        &f,
        f.ann,
        plan,
        document("zebrafish migration", Some(notes)),
    )
    .await
    .unwrap();
    // Search sees the body; the link shows as a backlink on the other page.
    let hits =
        f.t.as_user(f.bob)
            .query::<docs::search>((f.space, "zebrafish".into()))
            .await
            .unwrap();
    assert_eq!(hits.iter().map(|h| h.page.id).collect::<Vec<_>>(), [plan]);
    let back =
        f.t.as_user(f.bob)
            .query::<docs::backlinks>((notes,))
            .await
            .unwrap();
    assert_eq!(back.iter().map(|p| p.id).collect::<Vec<_>>(), [plan]);
    // What the hub loads is exactly what was imported.
    let loaded =
        f.t.app()
            .action::<docs::load>((plan.to_string(),))
            .await
            .unwrap();
    let text =
        pingo_live::text_of(&loaded.iter().map(|b| b.to_vec()).collect::<Vec<_>>(), 1024).unwrap();
    assert!(text.contains("zebrafish migration"), "{text}");

    // Never over existing content, never from someone who can't edit, never garbage.
    let err = content(&f, f.ann, plan, document("again", None))
        .await
        .unwrap_err();
    assert_eq!(code(err), "not_empty");
    let err = content(&f, f.eve, notes, document("hi", None))
        .await
        .unwrap_err();
    assert_eq!(code(err), "forbidden");
    let err = content(&f, f.ann, notes, vec![0xff, 0x01, 0x02])
        .await
        .unwrap_err();
    assert_eq!(code(err), "invalid_update");
    // A removed page can't be filled either.
    f.t.as_user(f.ann)
        .mutation::<pages::remove>((notes,))
        .await
        .unwrap();
    let err = content(&f, f.ann, notes, document("late", None))
        .await
        .unwrap_err();
    assert_eq!(code(err), "not_found");
}

#[tokio::test]
async fn a_big_document_arrives_as_an_upload_and_stays_in_file_storage() {
    let f = fixture().await;
    let ids = import(&f, f.ann, vec![item("Big", None), item("Small", None)])
        .await
        .unwrap();
    let big = document(&"lorem ipsum ".repeat(6000), None);
    assert!(big.len() > docs::INLINE_MAX);
    let upload =
        f.t.as_user(f.ann)
            .storage()
            .store(big, Some("application/octet-stream"))
            .await
            .unwrap();
    // Someone else's upload is refused.
    let err =
        f.t.as_user(f.bob)
            .action::<imports::content>((ids[0], None, Some(upload)))
            .await
            .unwrap_err();
    assert_eq!(code(err), "forbidden");
    f.t.as_user(f.ann)
        .action::<imports::content>((ids[0], None, Some(upload)))
        .await
        .unwrap();
    let s = f.t.app().query::<docs::stored>((ids[0],)).await.unwrap();
    assert_eq!(s.parts.len(), 1);
    assert_eq!(s.parts[0].file, Some(upload), "kept as the update's file");

    // A small upload is folded into the row, and the carrier file is deleted.
    let small = document("tiny", None);
    let carrier =
        f.t.as_user(f.ann)
            .storage()
            .store(small, Some("application/octet-stream"))
            .await
            .unwrap();
    f.t.as_user(f.ann)
        .action::<imports::content>((ids[1], None, Some(carrier)))
        .await
        .unwrap();
    let s = f.t.app().query::<docs::stored>((ids[1],)).await.unwrap();
    assert!(s.parts[0].inline.is_some() && s.parts[0].file.is_none());
    assert!(f.t.storage().get(carrier).await.unwrap().is_none());
}

#[tokio::test]
async fn upload_urls_come_in_batches_for_editors_only() {
    let f = fixture().await;
    let urls =
        f.t.as_user(f.ann)
            .mutation::<imports::uploadUrls>((f.space, 50))
            .await
            .unwrap();
    assert_eq!(urls.len(), 50);
    assert!(
        urls.iter()
            .all(|u| u.contains("/api/storage/upload?token="))
    );
    assert_eq!(
        urls.iter().collect::<std::collections::HashSet<_>>().len(),
        50,
        "each one distinct"
    );
    for (who, count, expected) in [
        (f.ann, 51, "too_many"),
        (f.ann, 0, "too_many"),
        (f.eve, 1, "forbidden"),
    ] {
        let err =
            f.t.as_user(who)
                .mutation::<imports::uploadUrls>((f.space, count))
                .await
                .unwrap_err();
        assert_eq!(code(err), expected);
    }
}
