//! Data migrations. They run once per database, in name order, in the background after startup
//! (`RXFERRIX_MIGRATE`, set by default in `main`).
use crate::model::{Perm, Role};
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

#[cfg(test)]
mod tests {
    use super::*;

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
