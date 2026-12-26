//! harl cloud 的客户端一侧（docs/cloud.md）：要上传的内容（`rollup`，纯计算）、哪些项目带着名字上传（`projects`）、
//! 每个 turn 归哪个项目（`attribution`）、
//! 和云服务说话（`client`）、本机的登录凭据（`state`）。这里把它们接成登录、登出和上传。
//!
//! 整个模块不碰存储也不读配置：机器 id、数据目录、服务地址、选了的项目都由调用方给（`scripts/check-arch.mjs` 守着）。

mod attribution;
mod client;
mod projects;
mod rollup;
mod state;
mod upload;

use std::path::Path;
use std::time::{Duration, Instant};

use anyhow::{Result, bail};
use rust_i18n::t;

use client::{Client, Poll};

pub use client::DeviceCode;
pub use projects::Projects;
pub use rollup::{Activity, machine_name, rollup};
pub use state::Credentials;
pub use upload::Outcome;

use crate::derived::Snapshot;

/// 轮询间隔的下限：服务端给多少就睡多少，但不低于这个（防着应答里是 0）
const MIN_POLL: Duration = Duration::from_millis(200);

/// 命令行登录（设备授权）：向 `url` 要一对码，`show` 把网址和码给用户看，然后轮询到用户在浏览器里确认。
/// 成功后凭据落盘。同一个账号下再登录一次，服务端会让这台机器的旧令牌作废；
/// 换了账号或换了服务，旧令牌服务端不会自己作废，这里顺手吊销（尽力而为）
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
            // 一次没问成不算完：用户可能正在浏览器里点允许。到期还问不成，把最后这次的原因报出来
            Poll::Retry(e) if Instant::now() >= deadline => return Err(e),
            Poll::Retry(_) => {}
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
                let previous = state::load(data_dir).ok().flatten();
                state::save(data_dir, &cred)?;
                if let Some(old) = previous.filter(|old| old.url != cred.url || old.username != cred.username) {
                    let _ = async { Client::new(&old.url)?.revoke(&old.token).await }.await;
                }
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

/// 上传一轮：把全部最新快照汇总成小时桶，只推和上次不一样的。没登录返回 None。
/// `projects` 是配置里选了要带着名字上传的项目。后台循环和 `harl cloud upload` 都走这里
pub async fn upload(data_dir: &Path, snapshots: &[Snapshot], projects: &Projects) -> Result<Option<Outcome>> {
    let Some(cred) = state::load(data_dir)? else { return Ok(None) };
    Ok(Some(upload::push(data_dir, &cred, &rollup(snapshots, projects), chrono::Utc::now()).await?))
}

#[cfg(test)]
mod tests {
    use std::sync::atomic::{AtomicUsize, Ordering};
    use std::sync::{Arc, Mutex};

    use axum::extract::State;
    use axum::http::{HeaderMap, StatusCode};
    use axum::response::{IntoResponse, Response};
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
        /// 头几次轮询网关出错（502，不是 JSON）
        hiccups: usize,
        /// 确认页的地址；None 是正常的 https 地址
        uri: Option<&'static str>,
        /// 发出去的令牌属于谁；None 是 alice
        user: Option<&'static str>,
        /// 被吊销了几次
        revoked: Arc<AtomicUsize>,
        /// 收到的上传请求体
        ingests: Arc<Mutex<Vec<Value>>>,
        /// 收下这么多次上传之后开始限流
        ingest_limit: Option<usize>,
        /// 这台机器"自己报过"，替它报的不收
        self_reporting: Option<&'static str>,
    }

    fn fail(code: &str) -> Response {
        (StatusCode::BAD_REQUEST, Json(json!({ "error": code }))).into_response()
    }

    /// 一个只会设备授权那三个接口的假服务，返回它的地址
    async fn serve(fake: Fake) -> String {
        let app = Router::new()
            .route(
                "/v1/device",
                post(|State(f): State<Fake>, Json(b): Json<Value>| async move {
                    assert_eq!(b, json!({ "machine_id": MACHINE, "machine_name": "machine-3e56da" }));
                    Json(json!({
                        "device_code": "dc", "user_code": "ABCD\u{1b}[31m-2345", "verification_uri": "https://x/device",
                        "verification_uri_complete": f.uri.unwrap_or("https://x/device?code=ABCD-2345"),
                        // 离谱的数：客户端要夹住，不能溢出也不能睡一年
                        "expires_in": u64::MAX, "interval": 0,
                    }))
                }),
            )
            .route(
                "/v1/device/token",
                post(|State(f): State<Fake>, Json(b): Json<Value>| async move {
                    assert_eq!(b, json!({ "device_code": "dc" }));
                    let n = f.polls.fetch_add(1, Ordering::SeqCst);
                    if n < f.hiccups {
                        return (StatusCode::BAD_GATEWAY, "<html>bad gateway</html>").into_response();
                    }
                    if n < f.hiccups + f.pending {
                        return fail("authorization_pending");
                    }
                    let user = f.user.unwrap_or("alice");
                    match f.ends_with {
                        Some(code) => fail(code),
                        None => Json(json!({
                            "token": format!("harl_{user}"), "user": { "username": user }, "machine": { "id": MACHINE, "name": "desk" },
                        }))
                        .into_response(),
                    }
                }),
            )
            .route(
                "/v1/auth/revoke",
                post(|State(f): State<Fake>, headers: HeaderMap| async move {
                    match headers.get("authorization").and_then(|v| v.to_str().ok()) {
                        Some("Bearer harl_alice") => {
                            f.revoked.fetch_add(1, Ordering::SeqCst);
                            Json(json!({ "ok": true })).into_response()
                        }
                        _ => (StatusCode::UNAUTHORIZED, Json(json!({ "error": "unauthorized" }))).into_response(),
                    }
                }),
            )
            .route(
                "/v1/ingest",
                post(|State(f): State<Fake>, headers: HeaderMap, Json(b): Json<Value>| async move {
                    if headers.get("authorization").and_then(|v| v.to_str().ok()) != Some("Bearer harl_alice") {
                        return (StatusCode::UNAUTHORIZED, Json(json!({ "error": "unauthorized" }))).into_response();
                    }
                    let mut seen = f.ingests.lock().unwrap();
                    if f.ingest_limit.is_some_and(|n| seen.len() >= n) {
                        return (StatusCode::TOO_MANY_REQUESTS, Json(json!({ "error": "slow_down" }))).into_response();
                    }
                    let machines = |key: &str| -> Vec<String> {
                        let rows = b[key].as_array().cloned().unwrap_or_default();
                        rows.iter().map(|r| r["machine"].as_str().unwrap().to_string()).collect()
                    };
                    let all = [machines("usage"), machines("activity"), machines("empty")].concat();
                    let dropped: Vec<Value> = f
                        .self_reporting
                        .filter(|m| all.iter().any(|x| x == m))
                        .map(|m| json!({ "machine": m, "reason": "self_reported" }))
                        .into_iter()
                        .collect();
                    seen.push(b);
                    Json(json!({ "hours": 0, "dropped": dropped })).into_response()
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
        let show =
            |c: &DeviceCode| shown = Some((c.verification_uri_complete.clone(), c.user_code.clone(), c.expires_in));
        let cred = login(&dir, &url, MACHINE, show).await.unwrap();
        // 给人看的码里的控制字符去掉了，有效期夹到了上限
        assert_eq!(shown, Some(("https://x/device?code=ABCD-2345".into(), "ABCD[31m-2345".into(), 1800)));
        assert_eq!(fake.polls.load(Ordering::SeqCst), 2);
        assert_eq!(
            (cred.username.as_str(), cred.machine.name.as_str(), cred.token.as_str()),
            ("alice", "desk", "harl_alice")
        );
        // 存下来的地址不带结尾斜杠，拼路径时不会多一个
        let saved = credentials(&dir).unwrap().unwrap();
        assert_eq!((saved.url.as_str(), saved.token.as_str()), (url.trim_end_matches('/'), "harl_alice"));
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

    // 轮询时网关出一次错不算完：授权还在，接着问
    #[tokio::test]
    async fn polling_survives_a_bad_reply() {
        let dir = temp("hiccup");
        let fake = Fake { hiccups: 1, pending: 1, ..Default::default() };
        let url = serve(fake.clone()).await;
        assert_eq!(login(&dir, &url, MACHINE, |_| {}).await.unwrap().username, "alice");
        assert_eq!(fake.polls.load(Ordering::SeqCst), 3);
        let _ = std::fs::remove_dir_all(dir);
    }

    // 服务端给的确认页地址要交给系统去打开：不是 https（或回环上的 http）就不认，也不去轮询
    #[tokio::test]
    async fn verification_url_must_be_web() {
        let bad = [
            "file:///C:/Windows/System32/calc.exe",
            r"\\evil\share\x",
            "http://evil.example/device",
            "javascript:alert(1)",
        ];
        for uri in bad {
            let dir = temp("uri");
            let fake = Fake { uri: Some(uri), ..Default::default() };
            let url = serve(fake.clone()).await;
            let mut shown = false;
            assert!(login(&dir, &url, MACHINE, |_| shown = true).await.is_err(), "{uri}");
            assert!(!shown && fake.polls.load(Ordering::SeqCst) == 0, "{uri}");
        }
    }

    // 换了账号或换了服务：旧令牌服务端不会自己作废，客户端顺手吊销；同一个账号再登录不用（服务端会换）
    #[tokio::test]
    async fn switching_account_revokes_the_old_token() {
        let dir = temp("switch");
        let fake = Fake::default();
        let url = serve(fake.clone()).await;
        login(&dir, &url, MACHINE, |_| {}).await.unwrap();
        login(&dir, &url, MACHINE, |_| {}).await.unwrap();
        assert_eq!(fake.revoked.load(Ordering::SeqCst), 0);
        // 登到另一个服务上的 bob：alice 的令牌要发回原来的地址去吊销
        let other = serve(Fake { user: Some("bob"), ..Default::default() }).await;
        let cred = login(&dir, &other, MACHINE, |_| {}).await.unwrap();
        assert_eq!(cred.username, "bob");
        assert_eq!(fake.revoked.load(Ordering::SeqCst), 1);
        let _ = std::fs::remove_dir_all(dir);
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
            token: "harl_alice".into(),
        };
        state::save(&dir, &cred).unwrap();
        let out = logout(&dir).await.unwrap().unwrap();
        assert!(out.revoke_error.is_some());
        assert!(credentials(&dir).unwrap().is_none());
        let _ = std::fs::remove_dir_all(dir);
    }

    const OTHER: &str = "cccc3333dddd4444";

    fn cred(url: &str, username: &str) -> Credentials {
        Credentials {
            url: url.trim_end_matches('/').into(),
            username: username.into(),
            machine: client::MachineRef { id: MACHINE.into(), name: "desk".into() },
            token: "harl_alice".into(),
        }
    }

    /// 2026-10-01 起第 n 个小时
    fn hour(n: i64) -> chrono::DateTime<chrono::Utc> {
        chrono::DateTime::from_timestamp(1_790_812_800 + n * 3600, 0).unwrap()
    }

    /// 手造一份汇总：每项是 (机器, 第几个小时, input tokens)，一个桶一行用量一行活动
    fn rolled(rows: &[(&str, i64, u64)]) -> rollup::Upload {
        use harl_core::stats::{ModelAgg, Tokens};
        let usage = rows.iter().map(|(m, h, input)| rollup::UsageRow {
            machine: m.to_string(),
            hour: hour(*h),
            provider: "codex".into(),
            model: "x".into(),
            agg: ModelAgg { steps: 1, tokens: Tokens { input: *input, ..Default::default() }, model_ms: 1, untimed: 0 },
        });
        let activity = rows.iter().map(|(m, h, _)| rollup::ActivityRow {
            machine: m.to_string(),
            hour: hour(*h),
            provider: "codex".into(),
            counts: Activity { turns: 1, ..Default::default() },
        });
        rollup::Upload {
            schema: rollup::SCHEMA,
            stats_v: 17,
            usage: usage.collect(),
            activity: activity.collect(),
            project_usage: Vec::new(),
            project_activity: Vec::new(),
        }
    }

    /// 同一份汇总，其中第 `hours` 这几个小时（本机的）整个算在项目 `name` 名下：那些桶的行原样再记一份项目行
    fn in_project(mut up: rollup::Upload, name: &str, hours: &[i64]) -> rollup::Upload {
        let chosen =
            |machine: &str, h: chrono::DateTime<chrono::Utc>| machine == MACHINE && hours.iter().any(|n| hour(*n) == h);
        let usage = up.usage.iter().filter(|u| chosen(&u.machine, u.hour)).map(|u| rollup::ProjectUsageRow {
            machine: u.machine.clone(),
            hour: u.hour,
            project: name.into(),
            provider: u.provider.clone(),
            model: u.model.clone(),
            agg: u.agg.clone(),
        });
        up.project_usage = usage.collect();
        let activity = up.activity.iter().filter(|a| chosen(&a.machine, a.hour)).map(|a| rollup::ProjectActivityRow {
            machine: a.machine.clone(),
            hour: a.hour,
            project: name.into(),
            provider: a.provider.clone(),
            counts: a.counts,
        });
        up.project_activity = activity.collect();
        up
    }

    /// 一次上传请求里的项目行：(小时, 项目名)，两张表各一份
    fn sent_projects(body: &Value) -> [Vec<(String, String)>; 2] {
        ["project_usage", "project_activity"].map(|table| {
            let rows = body[table].as_array().unwrap().iter();
            rows.map(|r| (r["hour"].as_str().unwrap().to_string(), r["project"].as_str().unwrap().to_string()))
                .collect()
        })
    }

    /// 一次上传请求里的 (机器, 小时, input)；清空的桶 input 记成 None
    fn sent(body: &Value) -> Vec<(String, String, Option<u64>)> {
        let key = |r: &Value| (r["machine"].as_str().unwrap().to_string(), r["hour"].as_str().unwrap().to_string());
        let usage = body["usage"].as_array().unwrap().iter().map(|r| {
            let (m, h) = key(r);
            (m, h, r["tokens"]["input"].as_u64())
        });
        let empty = body["empty"].as_array().unwrap().iter().map(|r| {
            let (m, h) = key(r);
            (m, h, None)
        });
        usage.chain(empty).collect()
    }

    // 只推和上次不一样的小时：新的在前；没变的不推；没了的清空
    #[tokio::test]
    async fn only_changed_hours_are_sent() {
        let dir = temp("push");
        std::fs::create_dir_all(&dir).unwrap();
        let fake = Fake::default();
        let c = cred(&serve(fake.clone()).await, "alice");
        let now = chrono::Utc::now();
        let push = |up: rollup::Upload| {
            let (dir, c) = (dir.clone(), c.clone());
            async move { upload::push(&dir, &c, &up, now).await.unwrap() }
        };

        let first = push(rolled(&[(MACHINE, 0, 10), (MACHINE, 1, 20), (MACHINE, 2, 30)])).await;
        assert_eq!((first.sent, first.unchanged), (3, 0));
        let bodies = fake.ingests.lock().unwrap().clone();
        assert_eq!(bodies.len(), 1);
        assert_eq!(
            (bodies[0]["schema"].as_u64(), bodies[0]["stats_v"].as_u64()),
            (Some(u64::from(rollup::SCHEMA)), Some(17))
        );
        // 没选项目：两张项目表也在，是空的
        assert_eq!(sent_projects(&bodies[0]), [vec![], vec![]]);
        let hours: Vec<_> = sent(&bodies[0]).into_iter().map(|(_, h, input)| (h, input)).collect();
        assert_eq!(
            hours,
            [
                ("2026-10-01T02:00:00Z".to_string(), Some(30)),
                ("2026-10-01T01:00:00Z".to_string(), Some(20)),
                ("2026-10-01T00:00:00Z".to_string(), Some(10)),
            ]
        );

        // 什么都没变：不发请求
        let again = push(rolled(&[(MACHINE, 0, 10), (MACHINE, 1, 20), (MACHINE, 2, 30)])).await;
        assert_eq!((again.sent, again.unchanged, again.is_noop()), (0, 3, true));
        assert_eq!(fake.ingests.lock().unwrap().len(), 1);

        // 第 1 个小时变了，第 2 个小时没了，多了第 3 个小时
        let third = push(rolled(&[(MACHINE, 0, 10), (MACHINE, 1, 21), (MACHINE, 3, 40)])).await;
        assert_eq!((third.sent, third.unchanged), (3, 1));
        let body = fake.ingests.lock().unwrap()[1].clone();
        let hours: Vec<_> = sent(&body).into_iter().map(|(_, h, input)| (h, input)).collect();
        assert_eq!(
            hours,
            [
                ("2026-10-01T03:00:00Z".to_string(), Some(40)),
                ("2026-10-01T01:00:00Z".to_string(), Some(21)),
                ("2026-10-01T02:00:00Z".to_string(), None),
            ]
        );
        assert!(push(rolled(&[(MACHINE, 0, 10), (MACHINE, 1, 21), (MACHINE, 3, 40)])).await.is_noop());

        // 换了账号：推过什么不算数了，全部重推
        let bob = cred(&c.url, "bob");
        let all = upload::push(&dir, &bob, &rolled(&[(MACHINE, 0, 10), (MACHINE, 1, 21)]), now).await.unwrap();
        assert_eq!((all.sent, all.unchanged), (2, 0));
        let _ = std::fs::remove_dir_all(dir);
    }

    // 桶多了分批推；被限流就停，推过的记下了，下一轮只推剩下的
    #[tokio::test]
    async fn batches_and_resumes_after_rate_limit() {
        let dir = temp("batch");
        std::fs::create_dir_all(&dir).unwrap();
        let rows: Vec<(&str, i64, u64)> = (0..900).map(|h| (MACHINE, h, 1)).collect();
        let fake = Fake { ingest_limit: Some(2), ..Default::default() };
        let c = cred(&serve(fake.clone()).await, "alice");
        let now = chrono::Utc::now();

        let first = upload::push(&dir, &c, &rolled(&rows), now).await.unwrap();
        assert_eq!((first.sent, first.pending), (800, 100));
        let sizes: Vec<usize> = fake.ingests.lock().unwrap().iter().map(|b| sent(b).len()).collect();
        assert_eq!(sizes, [400, 400]);
        // 最新的先走：第一批是第 899 到 500 个小时
        assert_eq!(sent(&fake.ingests.lock().unwrap()[0])[0].1, "2026-11-07T11:00:00Z");

        // 下一轮（限流放开了）：只推剩下的 100 个
        let relaxed = Fake { ingests: fake.ingests.clone(), ..Default::default() };
        let c2 = cred(&serve(relaxed).await, "alice");
        // 地址变了算换了服务，会全部重推；所以把状态里的账号对上
        let state = std::fs::read_to_string(dir.join("cloud-state.json")).unwrap().replace(&c.url, &c2.url);
        std::fs::write(dir.join("cloud-state.json"), state).unwrap();
        let second = upload::push(&dir, &c2, &rolled(&rows), now).await.unwrap();
        assert_eq!((second.sent, second.unchanged, second.pending), (100, 800, 0));
        let _ = std::fs::remove_dir_all(dir);
    }

    // 选了一个项目：只重推它出现过的小时，带上项目行；别的小时不动。改名、去掉也一样只动这些小时，
    // 去掉之后那次不带项目行——服务端整桶覆盖，项目行就没了
    #[tokio::test]
    async fn project_changes_resend_only_their_hours() {
        let dir = temp("project");
        std::fs::create_dir_all(&dir).unwrap();
        let fake = Fake::default();
        let c = cred(&serve(fake.clone()).await, "alice");
        let now = chrono::Utc::now();
        let push = |up: rollup::Upload| {
            let (dir, c) = (dir.clone(), c.clone());
            async move { upload::push(&dir, &c, &up, now).await.unwrap() }
        };
        let plain = || rolled(&[(MACHINE, 0, 10), (MACHINE, 1, 20), (MACHINE, 2, 30)]);
        let last = || fake.ingests.lock().unwrap().last().unwrap().clone();
        let h1 = "2026-10-01T01:00:00Z".to_string();

        let first = push(plain()).await;
        assert_eq!((first.sent, first.unchanged), (3, 0));
        // 没有项目行的桶，记下的哈希只算前两张表——有项目之前就是这么算的，所以升级不会让没选项目的小时重推
        let recorded = |n: i64| -> Value {
            let state: Value = serde_json::from_slice(&std::fs::read(dir.join("cloud-state.json")).unwrap()).unwrap();
            state["buckets"][MACHINE][hour(n).timestamp().to_string()].clone()
        };
        let one = rolled(&[(MACHINE, 1, 20)]);
        let two_tables = serde_json::to_vec(&(&one.usage, &one.activity)).unwrap();
        let plain_digest = json!(harl_core::hash::hex(&harl_core::hash::hash(&two_tables))[..16]);
        assert_eq!(recorded(1), plain_digest);

        // 第 1 个小时的会话归了项目 harl：只有这个桶重推，总数的行原样带着，再加上项目行
        let added = push(in_project(plain(), "harl", &[1])).await;
        assert_eq!((added.sent, added.unchanged), (1, 2));
        assert_eq!(sent(&last()), [(MACHINE.to_string(), h1.clone(), Some(20))]);
        let rows = vec![(h1.clone(), "harl".to_string())];
        assert_eq!(sent_projects(&last()), [rows.clone(), rows]);
        assert_eq!(last()["project_usage"][0]["tokens"]["input"].as_u64(), Some(20));
        assert!(push(in_project(plain(), "harl", &[1])).await.is_noop());

        // 改名：还是只有这个桶
        let renamed = push(in_project(plain(), "harl-cli", &[1])).await;
        assert_eq!((renamed.sent, renamed.unchanged), (1, 2));
        assert_eq!(sent_projects(&last())[0], [(h1.clone(), "harl-cli".to_string())]);

        // 去掉：这个桶再推一次，这回没有项目行，也不是清空（总数还在）
        let removed = push(plain()).await;
        assert_eq!((removed.sent, removed.unchanged), (1, 2));
        assert_eq!(sent(&last()), [(MACHINE.to_string(), h1, Some(20))]);
        assert_eq!(sent_projects(&last()), [vec![], vec![]]);
        assert_eq!(recorded(1), plain_digest);
        assert!(push(plain()).await.is_noop());
        assert_eq!(fake.ingests.lock().unwrap().len(), 4);
        let _ = std::fs::remove_dir_all(dir);
    }

    // 项目行也算进一批的行数上限：行数翻倍，同样多的桶就要多分几批
    #[tokio::test]
    async fn project_rows_count_toward_the_batch_limit() {
        let dir = temp("project-batch");
        std::fs::create_dir_all(&dir).unwrap();
        // 100 个小时，每个小时 20 个模型：21 行，带上项目行是 42 行，一共 4200 行
        let mut up = rolled(&(0..100).map(|h| (MACHINE, h, 1)).collect::<Vec<_>>());
        let models =
            up.usage.iter().flat_map(|u| (0..20).map(|m| rollup::UsageRow { model: format!("m{m:02}"), ..u.clone() }));
        up.usage = models.collect();
        let up = in_project(up, "harl", &(0..100).collect::<Vec<_>>());
        let fake = Fake::default();
        let c = cred(&serve(fake.clone()).await, "alice");

        let out = upload::push(&dir, &c, &up, chrono::Utc::now()).await.unwrap();
        assert_eq!((out.sent, out.pending), (100, 0));
        let rows = |b: &Value| -> usize {
            let tables = ["usage", "activity", "project_usage", "project_activity"];
            tables.iter().map(|t| b[*t].as_array().unwrap().len()).sum()
        };
        let sizes: Vec<usize> = fake.ingests.lock().unwrap().iter().map(rows).collect();
        // 一批最多 3000 行，也就是 71 个桶
        assert_eq!(sizes, [71 * 42, 29 * 42]);
        let _ = std::fs::remove_dir_all(dir);
    }

    // 服务端说某台机器只认它自己报的：之后一天内不再替它报；本机的照推
    #[tokio::test]
    async fn machines_reporting_for_themselves_are_left_alone() {
        let dir = temp("skip");
        std::fs::create_dir_all(&dir).unwrap();
        let fake = Fake { self_reporting: Some(OTHER), ..Default::default() };
        let c = cred(&serve(fake.clone()).await, "alice");
        let now = chrono::Utc::now();

        let first = upload::push(&dir, &c, &rolled(&[(MACHINE, 0, 1), (OTHER, 0, 2)]), now).await.unwrap();
        assert_eq!((first.sent, first.dropped.get(OTHER).map(String::as_str)), (1, Some("self_reported")));
        assert_eq!(first.to_string(), "1 hours sent, 0 unchanged  |  not accepted for machine-cccc33 (self_reported)");
        // 两台机器都有新数据：只推本机的
        let second = upload::push(&dir, &c, &rolled(&[(MACHINE, 0, 5), (OTHER, 0, 6)]), now).await.unwrap();
        assert_eq!((second.sent, second.dropped.len()), (1, 0));
        let machines: Vec<String> = sent(&fake.ingests.lock().unwrap()[1]).into_iter().map(|(m, _, _)| m).collect();
        assert_eq!(machines, [MACHINE]);
        // 过了一天再试一次（那台机器可能已经不自己报了）
        let later = now + chrono::TimeDelta::hours(25);
        upload::push(&dir, &c, &rolled(&[(MACHINE, 0, 5), (OTHER, 0, 6)]), later).await.unwrap();
        let machines: Vec<String> = sent(&fake.ingests.lock().unwrap()[2]).into_iter().map(|(m, _, _)| m).collect();
        assert_eq!(machines, [OTHER]);
        let _ = std::fs::remove_dir_all(dir);
    }

    // 令牌被吊销：报错，说清楚要重新登录；什么都不记
    #[tokio::test]
    async fn rejected_token_is_an_error() {
        let dir = temp("rejected");
        std::fs::create_dir_all(&dir).unwrap();
        let mut c = cred(&serve(Fake::default()).await, "alice");
        c.token = "harl_revoked".into();
        let e = upload::push(&dir, &c, &rolled(&[(MACHINE, 0, 1)]), chrono::Utc::now()).await.unwrap_err();
        assert!(format!("{e:#}").contains("harl cloud login"), "{e:#}");
        assert!(!dir.join("cloud-state.json").exists());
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
