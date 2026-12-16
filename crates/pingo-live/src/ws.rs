//! `/live/{doc}?token=…`: the y-websocket wire protocol, so the browser uses the stock `y-websocket` provider.
//!
//! One socket per open document. (The plan's single multiplexed socket would need a custom client
//! protocol; a page view opens one document at a time, so it waits until something needs more.)
//!
//! Close codes the client acts on: 1012 the server is restarting (reconnect); 4403 access changed (fetch a
//! new token, which says what's allowed now, or stop if there's none); 4404 the page is gone (stop).

use std::sync::Arc;
use std::time::{SystemTime, UNIX_EPOCH};

use async_trait::async_trait;
use axum::Router;
use axum::extract::ws::{Message as WsMessage, WebSocket, WebSocketUpgrade};
use axum::extract::{Path, Query};
use axum::http::StatusCode;
use axum::response::{IntoResponse, Response};
use axum::routing::get;
use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use tokio::sync::broadcast::error::RecvError;

use crate::hub::{Hub, Session};
use crate::token::{LiveClaims, verify};

/// Where `/live` reads the token key; the server reads it from RxFerrix Environment.
#[async_trait]
pub trait SecretSource: Send + Sync + 'static {
    async fn secret(&self) -> Option<Vec<u8>>;
}

#[async_trait]
impl SecretSource for Vec<u8> {
    async fn secret(&self) -> Option<Vec<u8>> {
        Some(self.clone())
    }
}

#[derive(Deserialize)]
struct Params {
    token: String,
}

fn now_ms() -> f64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map_or(0.0, |d| d.as_millis() as f64)
}

/// Mount with `Router::merge`. `S` is the outer router's state (RxFerrix's `App`).
pub fn router<S: Clone + Send + Sync + 'static>(
    hub: Hub,
    secrets: Arc<dyn SecretSource>,
) -> Router<S> {
    Router::new().route(
        "/live/{doc}",
        get(
            move |Path(doc): Path<String>, Query(params): Query<Params>, ws: WebSocketUpgrade| {
                let hub = hub.clone();
                let secrets = secrets.clone();
                async move {
                    let Some(secret) = secrets.secret().await else {
                        return StatusCode::SERVICE_UNAVAILABLE.into_response();
                    };
                    match verify(&params.token, &secret, now_ms()) {
                        Ok(claims) if claims.doc == doc => {
                            ws.on_upgrade(move |socket| serve(hub, claims, socket))
                        }
                        _ => StatusCode::FORBIDDEN.into_response(),
                    }
                }
            },
        ),
    )
}

pub const CLOSE_RESTART: u16 = 1012;
pub const CLOSE_ACCESS: u16 = 4403;
pub const CLOSE_GONE: u16 = 4404;

fn close(code: u16, reason: &str) -> WsMessage {
    WsMessage::Close(Some(axum::extract::ws::CloseFrame {
        code,
        reason: reason.into(),
    }))
}

async fn serve(hub: Hub, claims: LiveClaims, socket: WebSocket) {
    let (room, origin) = match hub.join(&claims.doc, &claims.user).await {
        Ok(joined) => joined,
        Err(e) => {
            tracing::warn!(doc = %claims.doc, error = %e, "cannot open live doc");
            let (mut sink, _) = socket.split();
            let code = match e {
                crate::hub::StoreError::Gone => CLOSE_GONE,
                crate::hub::StoreError::Failed(_) => CLOSE_RESTART,
            };
            let _ = sink.send(close(code, "unavailable")).await;
            return;
        }
    };
    let mut session = Session {
        room,
        origin,
        user: claims.user,
        can_write: claims.can_write,
        clients: Default::default(),
    };
    let mut frames = session.subscribe();
    let mut verdicts = session.verdicts();
    let mut closing = hub.closing();
    let (mut sink, mut stream) = socket.split();
    let start = session.start().await;
    // At connect the ticket is fresher than the room's last access check, so only a removed page counts.
    let gone = verdicts.borrow_and_update().gone;
    if gone {
        let _ = sink.send(close(CLOSE_GONE, "gone")).await;
    } else if sink.send(WsMessage::Binary(start.into())).await.is_ok() {
        loop {
            tokio::select! {
                _ = async { closing.wait_for(|c| *c).await.map(|_| ()) } => {
                    // "Service restart": y-websocket reconnects at once.
                    let _ = sink.send(close(CLOSE_RESTART, "restart")).await;
                    break;
                }
                changed = verdicts.changed() => {
                    let verdict = verdicts.borrow_and_update().clone();
                    if changed.is_err() || verdict.gone {
                        let _ = sink.send(close(CLOSE_GONE, "gone")).await;
                        break;
                    }
                    if !session.still_allowed(&verdict) {
                        let _ = sink.send(close(CLOSE_ACCESS, "access changed")).await;
                        break;
                    }
                }
                incoming = stream.next() => match incoming {
                    Some(Ok(WsMessage::Binary(data))) => match session.handle(&hub, &data).await {
                        Ok(Some(reply)) => {
                            if sink.send(WsMessage::Binary(reply.into())).await.is_err() { break; }
                        }
                        Ok(None) => {}
                        Err(e) => {
                            tracing::debug!(error = %e, "bad live frame");
                            break;
                        }
                    },
                    Some(Ok(WsMessage::Close(_))) | None | Some(Err(_)) => break,
                    Some(Ok(_)) => {}
                },
                frame = frames.recv() => match frame {
                    Ok(f) if f.origin != session.origin => {
                        if sink.send(WsMessage::Binary(f.data.to_vec().into())).await.is_err() { break; }
                    }
                    Ok(_) => {}
                    // A socket too slow to keep up reconnects and resyncs rather than silently missing updates.
                    Err(RecvError::Lagged(_)) | Err(RecvError::Closed) => break,
                },
            }
        }
    }
    let clients: Vec<_> = session.clients.iter().copied().collect();
    hub.leave(&session.room, &session.user, &clients).await;
}

impl IntoResponse for crate::hub::StoreError {
    fn into_response(self) -> Response {
        StatusCode::INTERNAL_SERVER_ERROR.into_response()
    }
}
