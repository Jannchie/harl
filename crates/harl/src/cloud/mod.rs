//! harl cloud 的客户端一侧（docs/cloud.md）：要上传的内容（`rollup`，纯计算）、和云服务说话（`client`）、
//! 本机的登录凭据（`state`）。这里把它们接成登录和登出。
//!
//! 整个模块不碰存储：机器 id、数据目录、服务地址都由调用方给（`scripts/check-arch.mjs` 守着）。

mod client;
mod rollup;
mod state;

use std::path::Path;
use std::time::{Duration, Instant};

use anyhow::{Result, bail};
use rust_i18n::t;

use client::{Client, Poll};

pub use client::DeviceCode;
pub use rollup::{Activity, machine_name, rollup};
pub use state::Credentials;

/// 轮询间隔的下限：服务端给多少就睡多少，但不低于这个（防着应答里是 0）
const MIN_POLL: Duration = Duration::from_millis(200);

/// 命令行登录（设备授权）：向 `url` 要一对码，`show` 把网址和码给用户看，然后轮询到用户在浏览器里确认。
/// 成功后凭据落盘。同一台机器再登录一次，服务端会让旧令牌作废
pub async fn login(
    data_dir: &Path,
    url: &str,
    machine_id: &str,
    show: impl FnOnce(&DeviceCode),
) -> Result<Credentials> {
    let client = Client::new(url)?;
    let code = client.device(machine_id, &machine_name(machine_id)).await?;
    show(&code);
    let deadline = Instant::now() + Duration::from_secs(code.expires_in);
    let mut interval = Duration::from_secs(code.interval);
    loop {
        tokio::time::sleep(interval.max(MIN_POLL)).await;
        match client.device_token(&code.device_code).await? {
            Poll::Pending => {}
            // RFC 8628：被嫌太勤就把间隔加 5 秒
            Poll::SlowDown => interval += Duration::from_secs(5),
            Poll::Denied => bail!(t!("cloud.denied")),
            Poll::Expired => bail!(t!("cloud.expired")),
            Poll::Granted(g) => {
                let cred = Credentials {
                    url: url.trim_end_matches('/').to_string(),
                    username: g.user.username,
                    machine: g.machine,
                    token: g.token,
                };
                state::save(data_dir, &cred)?;
                return Ok(cred);
            }
        }
        if Instant::now() >= deadline {
            bail!(t!("cloud.expired"));
        }
    }
}

/// 登出的结果：本地凭据已经删掉；`revoke_error` 是服务端那边没吊销成（连不上之类），令牌还得去设置页吊销
pub struct LoggedOut {
    pub was: Credentials,
    pub revoke_error: Option<anyhow::Error>,
}

/// 吊销令牌并删掉本地凭据。服务端连不上也照样删本地的；本来就没登录返回 None
pub async fn logout(data_dir: &Path) -> Result<Option<LoggedOut>> {
    let Some(was) = state::load(data_dir)? else { return Ok(None) };
    let revoked = async { Client::new(&was.url)?.revoke(&was.token).await }.await;
    state::clear(data_dir)?;
    Ok(Some(LoggedOut { was, revoke_error: revoked.err() }))
}

/// 当前的登录身份；没登录是 None
pub fn credentials(data_dir: &Path) -> Result<Option<Credentials>> {
    state::load(data_dir)
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use axum::extract::State;
    use axum::http::{HeaderMap, StatusCode};
    use axum::routing::post;
    use axum::{Json, Router};
    use serde_json::{Value, json};

    use super::*;

    const MACHINE: &str = "3e56da01c77690e0f996400a6f16db0c";

    #[derive(Clone, Default)]
    struct Fake {
        polls: Arc<AtomicUsize>,
        /// 第几次轮询之前都回"等确认"
        pending: usize,
        /// 确认之后回什么错误；None 就发令牌
        ends_with: Option<&'static str>,
    }

    fn fail(code: &str) -> (StatusCode, Json<Value>) {
        (StatusCode::BAD_REQUEST, Json(json!({ "error": code })))
    }

    /// 一个只会设备授权那三个接口的假服务，返回它的地址
    async fn serve(fake: Fake) -> String {
        let app = Router::new()
            .route(
                "/v1/device",
                post(|Json(b): Json<Value>| async move {
                    assert_eq!(b, json!({ "machine_id": MACHINE, "machine_name": "machine-3e56da" }));
                    Json(json!({
                        "device_code": "dc", "user_code": "ABCD-2345", "verification_uri": "https://x/device",
                        "verification_uri_complete": "https://x/device?code=ABCD-2345", "expires_in": 600, "interval": 0,
                    }))
                }),
            )
            .route(
                "/v1/device/token",
                post(|State(f): State<Fake>, Json(b): Json<Value>| async move {
                    assert_eq!(b, json!({ "device_code": "dc" }));
                    if f.polls.fetch_add(1, Ordering::SeqCst) < f.pending {
                        return fail("authorization_pending");
                    }
                    match f.ends_with {
                        Some(code) => fail(code),
                        None => (
                            StatusCode::OK,
                            Json(json!({ "token": "harl_secret", "user": { "username": "alice" }, "machine": { "id": MACHINE, "name": "desk" } })),
                        ),
                    }
                }),
            )
            .route(
                "/v1/auth/revoke",
                post(|headers: HeaderMap| async move {
                    match headers.get("authorization").and_then(|v| v.to_str().ok()) {
                        Some("Bearer harl_secret") => (StatusCode::OK, Json(json!({ "ok": true }))),
                        _ => (StatusCode::UNAUTHORIZED, Json(json!({ "error": "unauthorized" }))),
                    }
                }),
            )
            .with_state(fake);
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        format!("http://{addr}/")
    }

    fn temp(name: &str) -> std::path::PathBuf {
        let dir = std::env::temp_dir().join(format!("harl-cloud-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        dir
    }

    // 登录：给人看码 → 等确认 → 凭据落盘；登出：吊销并删掉凭据
    #[tokio::test]
    async fn login_then_logout() {
        let dir = temp("login");
        let fake = Fake { pending: 1, ..Default::default() };
        let url = serve(fake.clone()).await;
        assert!(credentials(&dir).unwrap().is_none());

        let mut shown = None;
        let cred = login(&dir, &url, MACHINE, |c| shown = Some(c.verification_uri_complete.clone())).await.unwrap();
        assert_eq!(shown.as_deref(), Some("https://x/device?code=ABCD-2345"));
        assert_eq!(fake.polls.load(Ordering::SeqCst), 2);
        assert_eq!(
            (cred.username.as_str(), cred.machine.name.as_str(), cred.token.as_str()),
            ("alice", "desk", "harl_secret")
        );
        // 存下来的地址不带结尾斜杠，拼路径时不会多一个
        let saved = credentials(&dir).unwrap().unwrap();
        assert_eq!((saved.url.as_str(), saved.token.as_str()), (url.trim_end_matches('/'), "harl_secret"));
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            assert_eq!(std::fs::metadata(dir.join("cloud.json")).unwrap().permissions().mode() & 0o777, 0o600);
        }

        let out = logout(&dir).await.unwrap().unwrap();
        assert!(out.revoke_error.is_none());
        assert_eq!(out.was.username, "alice");
        assert!(credentials(&dir).unwrap().is_none());
        assert!(logout(&dir).await.unwrap().is_none());
        let _ = std::fs::remove_dir_all(dir);
    }

    // 拒绝、过期：报错，不留凭据
    #[tokio::test]
    async fn denied_or_expired_leaves_no_credentials() {
        for code in ["access_denied", "expired_token"] {
            let dir = temp(code);
            let url = serve(Fake { ends_with: Some(code), ..Default::default() }).await;
            assert!(login(&dir, &url, MACHINE, |_| {}).await.is_err());
            assert!(credentials(&dir).unwrap().is_none());
        }
    }

    // 服务端连不上：登出照样删本地凭据，并把没吊销成这件事带回来
    #[tokio::test]
    async fn logout_offline_still_clears() {
        let dir = temp("offline");
        let cred = Credentials {
            // 没人监听的端口
            url: "http://127.0.0.1:9".into(),
            username: "alice".into(),
            machine: client::MachineRef { id: MACHINE.into(), name: "desk".into() },
            token: "harl_secret".into(),
        };
        state::save(&dir, &cred).unwrap();
        let out = logout(&dir).await.unwrap().unwrap();
        assert!(out.revoke_error.is_some());
        assert!(credentials(&dir).unwrap().is_none());
        let _ = std::fs::remove_dir_all(dir);
    }

    // 令牌不走明文：https，或者回环地址上的 http
    #[test]
    fn url_must_be_https_or_loopback() {
        for ok in
            ["https://harl.jannchie.com", "https://harl.example/", "http://localhost:7465", "http://127.0.0.1:7465"]
        {
            assert!(Client::new(ok).is_ok(), "{ok}");
        }
        for bad in ["http://harl.jannchie.com", "ftp://x", "harl.jannchie.com", ""] {
            assert!(Client::new(bad).is_err(), "{bad}");
        }
    }
}
