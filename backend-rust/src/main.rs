mod fixture;

use std::io;

use laravel::{
    Application,
    axum::{self, Json, http::header::CACHE_CONTROL},
};
use serde_json::{Value, json};
use socketioxide::{
    SocketIo,
    extract::{AckSender, Data, SocketRef},
};
use tokio::{
    net::TcpListener,
    signal::unix::{SignalKind, signal},
};

#[tokio::main]
async fn main() -> io::Result<()> {
    let diagnostics = std::env::var("TRIVIA_DEV_BACKENDS").as_deref() == Ok("1")
        && matches!(std::env::var("APP_ENV").as_deref(), Ok("local" | "testing"));
    let app = Application::configure()
        .with_routing(move |routing, _| {
            routing.routes(move |route| {
                route.get("/health", health);
                if diagnostics {
                    route.get("/version", version);
                }
            });
        })
        .create();
    app.boot()
        .await
        .map_err(|error| io::Error::other(format!("Laravel boot failed: {error}")))?;

    let (socket_service, io) = SocketIo::new_svc();
    io.ns("/", |socket: SocketRef| async move {
        socket.on("JoinMatch", join_match);
    });

    if diagnostics {
        io.ns("/diagnostics", |socket: SocketRef| async move {
            socket.on("diag:echo", diagnostic_echo);
        });
    }

    if std::env::var("TRIVIA_PLAYABLE_FIXTURE").as_deref() == Ok("1")
        && matches!(std::env::var("APP_ENV").as_deref(), Ok("local" | "testing"))
    {
        fixture::install(&io);
    }

    let router = app
        .into_router()
        .route_service("/socket.io/", socket_service);
    let listener = TcpListener::bind("0.0.0.0:3000").await?;
    let mut terminate = signal(SignalKind::terminate())?;
    axum::serve(listener, router)
        .with_graceful_shutdown(async move {
            tokio::select! {
                _ = terminate.recv() => {}
                _ = tokio::signal::ctrl_c() => {}
            }
            io.close().await;
        })
        .await?;
    Ok(())
}

async fn health() -> Json<Value> {
    Json(json!({ "status": "ok" }))
}

async fn version() -> ([(axum::http::HeaderName, &'static str); 1], Json<Value>) {
    (
        [(CACHE_CONTROL, "no-store")],
        Json(json!({
            "version": env!("CARGO_PKG_VERSION"),
            "buildId": env!("TRIVIA_ARTIFACT_ID"),
            "builtAt": env!("TRIVIA_ARTIFACT_TIME"),
            "gitSha": option_env!("TRIVIA_ARTIFACT_SHA"),
            "dirty": option_env!("TRIVIA_ARTIFACT_DIRTY").map(|value| value == "true"),
        })),
    )
}

fn join_ack(command: &Value) -> Value {
    let command_id = command.get("commandId").and_then(Value::as_str);
    let match_id = command
        .get("payload")
        .and_then(|payload| payload.get("matchId"))
        .and_then(Value::as_str);

    if let (Some(command_id), Some(match_id)) = (command_id, match_id)
        && !command_id.trim().is_empty()
        && !match_id.trim().is_empty()
        && command.as_object().is_some_and(|fields| fields.len() == 2)
        && command["payload"]
            .as_object()
            .is_some_and(|fields| fields.len() == 1)
    {
        return json!({
            "commandId": command_id,
            "status": "rejected",
            "matchId": match_id,
            "error": { "code": "MATCH_NOT_FOUND" }
        });
    }

    json!({
        "commandId": command_id,
        "status": "error",
        "error": { "code": "INVALID_REQUEST" }
    })
}

async fn join_match(Data(command): Data<Value>, ack: AckSender) {
    if let Err(error) = ack.send(&join_ack(&command)) {
        eprintln!("Socket.IO acknowledgement failed: {error}");
    }
}

async fn diagnostic_echo(Data(value): Data<Value>, ack: AckSender) {
    let Some(fields) = value.as_object().filter(|fields| fields.len() == 2) else {
        return;
    };
    let (Some(request_id), Some(payload)) = (
        fields.get("requestId").and_then(Value::as_str),
        fields.get("payload").and_then(Value::as_str),
    ) else {
        return;
    };
    if (1..=64).contains(&request_id.len())
        && request_id
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || byte == b'-')
        && (1..=64).contains(&payload.len())
        && payload
            .bytes()
            .all(|byte| byte.is_ascii_alphanumeric() || matches!(byte, b'-' | b' '))
        && let Err(error) = ack.send(&value)
    {
        eprintln!("Diagnostic acknowledgement failed: {error}");
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn valid_join_returns_fixture_rejection_without_version() {
        assert_eq!(
            join_ack(&json!({ "commandId": " request ", "payload": { "matchId": " match " } })),
            json!({
                "commandId": " request ",
                "status": "rejected",
                "matchId": " match ",
                "error": { "code": "MATCH_NOT_FOUND" }
            })
        );
    }

    #[test]
    fn invalid_envelopes_preserve_only_string_command_ids() {
        for (command, expected_id) in [
            (json!(null), json!(null)),
            (json!({ "commandId": 1, "payload": {} }), json!(null)),
            (
                json!({ "commandId": "id", "payload": { "matchId": " " } }),
                json!("id"),
            ),
            (
                json!({ "commandId": "id", "payload": { "matchId": "m", "actorId": "p" } }),
                json!("id"),
            ),
            (
                json!({ "commandId": "id", "payload": { "matchId": "m" }, "actorId": "p" }),
                json!("id"),
            ),
        ] {
            assert_eq!(
                join_ack(&command),
                json!({
                    "commandId": expected_id,
                    "status": "error",
                    "error": { "code": "INVALID_REQUEST" }
                })
            );
        }
    }
}
