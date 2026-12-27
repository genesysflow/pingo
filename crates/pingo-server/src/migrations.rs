//! Data migrations. They run once per database, in name order, in the background after startup
//! (`RXFERRIX_MIGRATE`, set by default in `main`).
use crate::model::{Perm, Role};
use crate::pages::Page;
use crate::tasks::{self, Task};
use rxferrix::prelude::*;
use serde_json::Value;

/// Tasks and pages need `EDIT_WORK`, which existing `@everyone` roles don't have. Grant it only where
/// `@everyone` can already send messages, so a space that locked everyone down stays locked down.
///
/// A plain batch migration rather than `on_read`: after it ran, an `@everyone` with `SEND` and without
/// `EDIT_WORK` is a choice an admin made, not an old document.
#[migration(table = Role, name = "0001_work_perms")]
pub async fn work_perms(_ctx: &MutationCtx, doc: Value) -> Result<Option<Value>> {
    Ok(grant_work(&doc))
}

fn grant_work(doc: &Value) -> Option<Value> {
    if doc.get("name").and_then(Value::as_str) != Some("@everyone") {
        return None;
    }
    let perms = Perm::from_bits_truncate(doc.get("perms").and_then(Value::as_u64)?);
    (perms.contains(Perm::SEND) && !perms.contains(Perm::EDIT_WORK))
        .then(|| json!({ "perms": (perms | Perm::EDIT_WORK).bits() }))
}

/// Pages stored before task descriptions have no `task` key. Indexes key a missing field apart from `null`, so
/// without this they'd drop out of `by_space_tree`, which the tree reads with `task == None`.
#[migration(table = Page, name = "0002_page_task")]
pub async fn page_task(_ctx: &MutationCtx, doc: Value) -> Result<Option<Value>> {
    Ok(no_task(&doc))
}

fn no_task(doc: &Value) -> Option<Value> {
    doc.get("task").is_none().then(|| json!({ "task": null }))
}

/// Subtasks could be made before cards showed their count, and it's otherwise only kept up as they change.
#[migration(table = Task, name = "0003_task_progress")]
pub async fn task_progress(ctx: &MutationCtx, doc: Value) -> Result<Option<Value>> {
    if doc.get("progress").is_some_and(|p| !p.is_null()) {
        return Ok(None);
    }
    let Some(id) = doc
        .get("_id")
        .and_then(Value::as_str)
        .and_then(|id| id.parse().ok())
    else {
        return Ok(None);
    };
    let progress = tasks::count_progress(&ctx.db, id).await?;
    Ok(progress.map(|p| json!({ "progress": p })))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pages_without_a_task_key_get_a_null_one() {
        assert_eq!(
            no_task(&json!({ "title": "Old" })),
            Some(json!({ "task": null }))
        );
        assert_eq!(no_task(&json!({ "title": "New", "task": null })), None);
        assert_eq!(no_task(&json!({ "title": "Desc", "task": "t1" })), None);
    }

    #[test]
    fn grants_edit_work_only_to_everyone_roles_that_can_send() {
        let send = (Perm::VIEW | Perm::SEND).bits();
        let read_only = Perm::VIEW.bits();
        let granted = grant_work(&json!({ "name": "@everyone", "perms": send })).unwrap();
        assert_eq!(
            granted["perms"],
            (Perm::VIEW | Perm::SEND | Perm::EDIT_WORK).bits()
        );
        assert_eq!(
            grant_work(&json!({ "name": "@everyone", "perms": read_only })),
            None
        );
        assert_eq!(grant_work(&json!({ "name": "Mods", "perms": send })), None);
        let already = (Perm::VIEW | Perm::SEND | Perm::EDIT_WORK).bits();
        assert_eq!(
            grant_work(&json!({ "name": "@everyone", "perms": already })),
            None
        );
    }
}
