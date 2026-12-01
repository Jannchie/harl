//! 和 harl cloud 说话：设备授权的两步、吊销令牌。接口见 docs/cloud.md「路由」。
//! 服务端的错误体是 `{ "error": "<代码>" }`；设备授权的那几个代码（等确认、太勤、拒绝、过期）是流程的一部分，译成 `Poll`。

use std::time::Duration;

use anyhow::{Context, Result, bail};
use rust_i18n::t;
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::json;

pub struct Client {
    http: reqwest::Client,
    /// 不带结尾斜杠
    base: String,
}

/// `POST /v1/device` 的应答：给人看的码和网址，给命令行轮询用的 device_code
#[derive(Deserialize, Clone)]
pub struct DeviceCode {
    pub device_code: String,
    pub user_code: String,
    /// 带着码的确认页地址，打开就能点允许
    pub verification_uri_complete: String,
    /// 秒
    pub expires_in: u64,
    /// 两次轮询至少隔多少秒
    pub interval: u64,
}

#[derive(Serialize, Deserialize, Clone, PartialEq, Eq, Debug)]
pub struct MachineRef {
    pub id: String,
    pub name: String,
}

#[derive(Deserialize)]
pub struct UserRef {
    pub username: String,
}

/// 换到的机器令牌和它的身份
#[derive(Deserialize)]
pub struct Granted {
    pub token: String,
    pub user: UserRef,
    pub machine: MachineRef,
}

/// 一次轮询的结果
pub enum Poll {
    Pending,
    /// 问得太勤，把间隔拉长
    SlowDown,
    Granted(Granted),
    Denied,
    Expired,
}

#[derive(Deserialize)]
struct ErrorBody {
    error: String,
}

impl Client {
    /// 只接受 https；http 仅限回环地址（本地开发），令牌不走明文
    pub fn new(base: &str) -> Result<Self> {
        let base = base.trim_end_matches('/');
        let url = url::Url::parse(base).with_context(|| t!("cloud.bad_url", url = base))?;
        let loopback = matches!(url.host_str(), Some("localhost" | "127.0.0.1" | "[::1]"));
        if url.scheme() != "https" && !(url.scheme() == "http" && loopback) {
            bail!(t!("cloud.bad_url", url = base));
        }
        let http = reqwest::Client::builder()
            .user_agent(concat!("harl/", env!("CARGO_PKG_VERSION")))
            .timeout(Duration::from_secs(30))
            .build()?;
        Ok(Self { http, base: base.to_string() })
    }

    /// POST 一个 JSON。2xx 是 `Ok(T)`，服务端给了错误代码是 `Err(代码)`；连不上、应答看不懂才是外层的错
    async fn post<T: DeserializeOwned>(
        &self,
        path: &str,
        body: &impl Serialize,
        bearer: Option<&str>,
    ) -> Result<Result<T, String>> {
        let mut req = self
            .http
            .post(format!("{}{path}", self.base))
            .header("content-type", "application/json")
            .body(serde_json::to_vec(body)?);
        if let Some(token) = bearer {
            req = req.bearer_auth(token);
        }
        let resp = req.send().await.with_context(|| t!("cloud.unreachable", url = self.base))?;
        let status = resp.status();
        let bytes = resp.bytes().await.with_context(|| t!("cloud.unreachable", url = self.base))?;
        if status.is_success() {
            return Ok(Ok(serde_json::from_slice(&bytes).with_context(|| t!("cloud.bad_reply", url = self.base))?));
        }
        match serde_json::from_slice::<ErrorBody>(&bytes) {
            Ok(e) => Ok(Err(e.error)),
            Err(_) => bail!(t!("cloud.http_status", url = self.base, status = status.as_u16())),
        }
    }

    fn refused(&self, code: &str) -> anyhow::Error {
        match code {
            "slow_down" => anyhow::anyhow!(t!("cloud.too_many")),
            _ => anyhow::anyhow!(t!("cloud.refused", url = self.base, code = code)),
        }
    }

    /// 设备授权第一步：要一对码
    pub async fn device(&self, machine_id: &str, machine_name: &str) -> Result<DeviceCode> {
        let body = json!({ "machine_id": machine_id, "machine_name": machine_name });
        self.post("/v1/device", &body, None).await?.map_err(|code| self.refused(&code))
    }

    /// 设备授权第二步：拿 device_code 问一次
    pub async fn device_token(&self, device_code: &str) -> Result<Poll> {
        Ok(match self.post("/v1/device/token", &json!({ "device_code": device_code }), None).await? {
            Ok(granted) => Poll::Granted(granted),
            Err(code) => match code.as_str() {
                "authorization_pending" => Poll::Pending,
                "slow_down" => Poll::SlowDown,
                "access_denied" => Poll::Denied,
                "expired_token" => Poll::Expired,
                _ => return Err(self.refused(&code)),
            },
        })
    }

    /// 吊销这个令牌。已经失效的（服务端不认了）返回 false，不算错
    pub async fn revoke(&self, token: &str) -> Result<bool> {
        match self.post::<serde_json::Value>("/v1/auth/revoke", &json!({}), Some(token)).await? {
            Ok(_) => Ok(true),
            Err(code) if code == "unauthorized" => Ok(false),
            Err(code) => Err(self.refused(&code)),
        }
    }
}
