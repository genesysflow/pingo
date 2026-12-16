//! Live tokens: a mutation in the server checks access and mints one; `/live` verifies it before syncing.
//!
//! Same format as media tokens (`pingo_proto::token`): `base64url(json claims) + "." + base64url(HMAC-SHA256)`.
//! Both are signed with the media key, so the claims carry `"typ": "live"`: a media token can never pass
//! here, and a live token never parses as media claims.

use base64::Engine;
use base64::engine::general_purpose::URL_SAFE_NO_PAD as B64;
use hmac::{Hmac, Mac};
use serde::{Deserialize, Serialize};
use sha2::Sha256;

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LiveClaims {
    /// The document name in `/live/{doc}`; a token is valid for that one document.
    pub doc: String,
    pub user: String,
    pub name: String,
    pub color: String,
    /// Read-only sockets receive updates but their own updates are dropped.
    pub can_write: bool,
    /// Expiry, Unix milliseconds. Only checked when connecting.
    pub exp: f64,
}

/// What's actually signed: the claims plus their type.
#[derive(Serialize, Deserialize)]
struct Envelope<C> {
    typ: String,
    #[serde(flatten)]
    claims: C,
}
const TYP: &str = "live";

#[derive(Debug, thiserror::Error, PartialEq)]
pub enum TokenError {
    #[error("malformed token")]
    Malformed,
    #[error("bad signature")]
    BadSignature,
    #[error("token expired")]
    Expired,
}

fn mac(secret: &[u8]) -> Hmac<Sha256> {
    Hmac::<Sha256>::new_from_slice(secret).expect("HMAC accepts any key length")
}

pub fn sign(claims: &LiveClaims, secret: &[u8]) -> String {
    let envelope = Envelope {
        typ: TYP.to_owned(),
        claims,
    };
    let body = B64.encode(serde_json::to_vec(&envelope).expect("claims serialize"));
    let mut m = mac(secret);
    m.update(body.as_bytes());
    format!("{body}.{}", B64.encode(m.finalize().into_bytes()))
}

pub fn verify(token: &str, secret: &[u8], now_ms: f64) -> Result<LiveClaims, TokenError> {
    let (body, sig) = token.split_once('.').ok_or(TokenError::Malformed)?;
    let sig = B64.decode(sig).map_err(|_| TokenError::Malformed)?;
    let mut m = mac(secret);
    m.update(body.as_bytes());
    m.verify_slice(&sig).map_err(|_| TokenError::BadSignature)?;
    let json = B64.decode(body).map_err(|_| TokenError::Malformed)?;
    let Envelope { typ, claims } =
        serde_json::from_slice::<Envelope<LiveClaims>>(&json).map_err(|_| TokenError::Malformed)?;
    if typ != TYP {
        return Err(TokenError::Malformed);
    }
    if claims.exp < now_ms {
        return Err(TokenError::Expired);
    }
    Ok(claims)
}

#[cfg(test)]
mod tests {
    use super::*;

    fn claims(exp: f64) -> LiveClaims {
        LiveClaims {
            doc: "p1".into(),
            user: "u1".into(),
            name: "Ann".into(),
            color: "#f97316".into(),
            can_write: true,
            exp,
        }
    }

    #[test]
    fn round_trip_signature_and_expiry() {
        let t = sign(&claims(2000.0), b"k");
        assert_eq!(verify(&t, b"k", 1000.0).unwrap(), claims(2000.0));
        assert_eq!(verify(&t, b"other", 1000.0), Err(TokenError::BadSignature));
        assert_eq!(verify(&t, b"k", 3000.0), Err(TokenError::Expired));
        assert_eq!(verify("nope", b"k", 0.0), Err(TokenError::Malformed));
        // Correctly signed claims without the live type (e.g. a media token) are refused.
        let body = B64.encode(serde_json::to_vec(&claims(2000.0)).unwrap());
        let mut m = mac(b"k");
        m.update(body.as_bytes());
        let untyped = format!("{body}.{}", B64.encode(m.finalize().into_bytes()));
        assert_eq!(verify(&untyped, b"k", 1000.0), Err(TokenError::Malformed));
    }
}
