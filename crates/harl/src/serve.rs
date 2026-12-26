//! `harl serve`：本地 HTTP。`/api/*` 是 JSON，其余路径给 web 的构建产物（编译时嵌进二进制），
//! 没有的路径回退到 index.html 让前端路由接管。
//!
//! Store 不是 Sync（rusqlite）：HTTP 请求在 blocking 线程上从读句柄池借一个（各自一条 SQLite 连接，WAL 下互不阻塞），
//! 页面同时发的几个请求不用排队。后台的 capture、同步、预热在 `daemon`，这里只管 HTTP。

use std::collections::{BTreeSet, HashMap, VecDeque};
use std::net::SocketAddr;
use std::sync::{Arc, LazyLock, Mutex};
use std::time::Duration;

use anyhow::{Context, Result};
use axum::body::Bytes;
use axum::extract::{Path, Query, State};
use axum::http::{HeaderMap, StatusCode, Uri, header};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post};
use axum::{Extension, Json, Router};
use chrono::{DateTime, NaiveDate, Utc};
use rust_embed::RustEmbed;
use rust_i18n::t;
use serde::{Deserialize, Serialize};

use harl_core::event::Role;
use harl_core::store::{Record, Store};

use crate::api;
use crate::derived;
use crate::mcp;
use crate::repo::Repos;
use crate::search;
use crate::summary;
use crate::update::{self, Updater, VersionInfo};

#[derive(RustEmbed)]
#[folder = "../../web/dist"]
struct Web;

/// 读句柄池里最多留这么多个空闲的；并发多于此时临时开的用完就关
const POOL_IDLE: usize = 8;

/// HTTP 读请求用的 Store 句柄（`Store::reopen`）：借出去用完放回，空了就新开一个
pub struct Pool {
    /// 只用来 reopen；不和写句柄共用锁，capture 写着的时候也能开新句柄
    seed: Mutex<Store>,
    idle: Mutex<Vec<Store>>,
}

impl Pool {
    pub fn new(store: &Store) -> Result<Self> {
        Ok(Self { seed: Mutex::new(store.reopen()?), idle: Mutex::new(Vec::new()) })
    }

    pub fn get(&self) -> Result<Store> {
        if let Some(s) = self.idle.lock().unwrap_or_else(|p| p.into_inner()).pop() {
            return Ok(s);
        }
        self.seed.lock().unwrap_or_else(|p| p.into_inner()).reopen()
    }

    pub fn put(&self, store: Store) {
        let mut idle = self.idle.lock().unwrap_or_else(|p| p.into_inner());
        if idle.len() < POOL_IDLE {
            idle.push(store);
        }
    }
}

/// events 响应体的缓存上限（所有会话合计）；最久没用的先丢
const EVENTS_CACHE_BYTES: usize = 256 << 20;

/// 序列化好的 events 响应体，按 tree 记：快照不可变，同一个 tree 的事件流不会变
#[derive(Default)]
struct Bodies {
    map: HashMap<String, Bytes>,
    /// 从最久没用到最近用过
    order: VecDeque<String>,
    bytes: usize,
}

impl Bodies {
    fn get(&mut self, id: &str) -> Option<Bytes> {
        let body = self.map.get(id)?.clone();
        if let Some(i) = self.order.iter().position(|k| k == id) {
            let k = self.order.remove(i).unwrap();
            self.order.push_back(k);
        }
        Some(body)
    }

    fn put(&mut self, id: String, body: Bytes) {
        if body.len() > EVENTS_CACHE_BYTES || self.map.contains_key(&id) {
            return;
        }
        self.bytes += body.len();
        self.order.push_back(id.clone());
        self.map.insert(id, body);
        while self.bytes > EVENTS_CACHE_BYTES {
            let Some(old) = self.order.pop_front() else { break };
            if let Some(b) = self.map.remove(&old) {
                self.bytes -= b.len();
            }
        }
    }
}

/// 会话列表和它序列化好的响应体（搜索要用前者），连同键 (manifest 版本, packs 行数, pack 总字节)：
/// 列表只由各源的最新记录和它们的 head 决定，head 只取决于内容（chunk 晚到时 packs 会变）
type SessionList = (Arc<Vec<api::Session>>, Bytes);
type SessionsCache = Arc<Mutex<Option<((u64, u64, u64), SessionList)>>>;

/// handler 共用的状态
#[derive(Clone)]
struct App {
    /// capture / 同步写入用的句柄；HTTP 只在重启前拿它（等 capture 写完）
    store: Arc<Mutex<Store>>,
    pool: Arc<Pool>,
    sessions: SessionsCache,
    events: Arc<Mutex<Bodies>>,
    /// 工作目录 → git 仓库，会话列表和汇总都按它把同一个仓库的目录归成一个项目
    repos: Arc<Repos>,
}

/// anyhow 错误 → 500 + 文字；找不到 → 404
struct ApiError(StatusCode, String);

impl From<anyhow::Error> for ApiError {
    fn from(e: anyhow::Error) -> Self {
        Self(StatusCode::INTERNAL_SERVER_ERROR, format!("{e:#}"))
    }
}

impl IntoResponse for ApiError {
    fn into_response(self) -> Response {
        (self.0, self.1).into_response()
    }
}

/// 在 blocking 线程上借一个读句柄干活
async fn with_store<T: Send + 'static>(
    app: &App,
    f: impl FnOnce(&Store) -> Result<T, ApiError> + Send + 'static,
) -> Result<T, ApiError> {
    let pool = app.pool.clone();
    tokio::task::spawn_blocking(move || {
        let store = pool.get()?;
        let out = f(&store);
        pool.put(store);
        out
    })
    .await
    .map_err(|e| ApiError(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
}

async fn status(State(app): State<App>) -> Result<Json<api::Status>, ApiError> {
    Ok(Json(with_store(&app, |store| Ok(api::status(store)?)).await?))
}

#[derive(Deserialize)]
struct SummaryQuery {
    /// 客户端时区偏移，分钟，东为正（JS 的 -getTimezoneOffset()）
    #[serde(default)]
    tz: i32,
    /// 本地日期 YYYY-MM-DD，两端都含；不给就不限
    from: Option<NaiveDate>,
    to: Option<NaiveDate>,
    /// RFC 3339 时刻，滚动窗口的起点（含）
    since: Option<DateTime<Utc>>,
    /// 逗号分隔，多选；不给就不限
    provider: Option<String>,
    model: Option<String>,
    /// 换行分隔的项目键（路径可能含逗号，见 summary::project_key）；空串表示"没有 cwd 的会话"
    project: Option<String>,
}

/// 项目是路径，可能含逗号，所以前端用 `\n` 分隔；空项保留（表示没有 cwd）
fn projects(v: Option<String>) -> BTreeSet<String> {
    v.iter().flat_map(|s| s.split('\n')).map(String::from).collect()
}

async fn summary(State(app): State<App>, Query(q): Query<SummaryQuery>) -> Result<Response, ApiError> {
    let range = summary::Range { from: q.from, to: q.to, since: q.since };
    let filter = summary::Filter {
        providers: summary::csv(q.provider.as_deref()),
        models: summary::csv(q.model.as_deref()),
        projects: projects(q.project),
    };
    let repos = app.repos.clone();
    let s = with_store(&app, move |store| {
        Ok(summary::build(&derived::snapshots(store)?, q.tz, range, filter, &|cwd| repos.of(cwd)))
    })
    .await?;
    Ok(Json(s).into_response())
}

fn session_list(store: &Store, cache: &SessionsCache, repos: &Repos) -> Result<SessionList> {
    let m = store.manifest()?;
    let (packs, pack_bytes) = store.pack_totals()?;
    let key = (m.generation, packs, pack_bytes);
    // 拿着锁建：同时来的几个请求只建一次
    let mut cached = cache.lock().unwrap_or_else(|p| p.into_inner());
    if let Some((k, list)) = cached.as_ref()
        && *k == key
    {
        return Ok(list.clone());
    }
    let rows = api::session_list(store, &m.latest, repos);
    let body = Bytes::from(serde_json::to_vec(&rows)?);
    let list = (Arc::new(rows), body);
    *cached = Some((key, list.clone()));
    Ok(list)
}

async fn sessions(State(app): State<App>) -> Result<Response, ApiError> {
    let (cache, repos) = (app.sessions.clone(), app.repos.clone());
    let (_, body) = with_store(&app, move |store| Ok(session_list(store, &cache, &repos)?)).await?;
    Ok(([(header::CONTENT_TYPE, "application/json")], body).into_response())
}

#[derive(Deserialize)]
struct SearchQuery {
    q: String,
    limit: Option<usize>,
    /// 逗号分隔，多选；不给就不限
    provider: Option<String>,
    /// `snippets=0`：只要哪些会话命中，不读片段
    snippets: Option<u8>,
}

async fn search_sessions(
    State(app): State<App>,
    Query(q): Query<SearchQuery>,
) -> Result<Json<api::SearchResult>, ApiError> {
    let (cache, repos) = (app.sessions.clone(), app.repos.clone());
    let page = search::Page { offset: 0, limit: q.limit.unwrap_or(50), snippets: q.snippets != Some(0) };
    let found = with_store(&app, move |store| {
        let (rows, _) = session_list(store, &cache, &repos)?;
        Ok(api::search(store, &rows, &summary::csv(q.provider.as_deref()), &q.q, &page)?)
    })
    .await?;
    Ok(Json(found))
}

/// 数谁说的话
#[derive(Deserialize, Default, Clone, Copy)]
#[serde(rename_all = "lowercase")]
enum Who {
    #[default]
    Ai,
    User,
}

impl From<Who> for Role {
    fn from(w: Who) -> Self {
        match w {
            Who::Ai => Role::Assistant,
            Who::User => Role::User,
        }
    }
}

#[derive(Deserialize)]
struct CommonQuery {
    #[serde(default)]
    who: Who,
    #[serde(default)]
    tz: i32,
    from: Option<NaiveDate>,
    to: Option<NaiveDate>,
}

#[derive(Deserialize)]
struct PhrasesQuery {
    #[serde(default)]
    who: Who,
    #[serde(default)]
    tz: i32,
    /// 换行分隔的说法
    q: String,
}

async fn phrases(State(app): State<App>, Query(q): Query<PhrasesQuery>) -> Result<Json<api::Phrases>, ApiError> {
    let list: Vec<String> = q.q.lines().map(str::trim).filter(|p| !p.is_empty()).map(String::from).collect();
    if list.len() > search::prose::MAX_PHRASES {
        return Err(ApiError(StatusCode::BAD_REQUEST, format!("at most {} phrases", search::prose::MAX_PHRASES)));
    }
    let (cache, repos) = (app.sessions.clone(), app.repos.clone());
    let found = with_store(&app, move |store| {
        let (rows, _) = session_list(store, &cache, &repos)?;
        Ok(api::phrases(store, &rows, q.who.into(), list, q.tz)?)
    })
    .await?;
    Ok(Json(found))
}

async fn common_phrases(
    State(app): State<App>,
    Query(q): Query<CommonQuery>,
) -> Result<Json<search::prose::CommonList>, ApiError> {
    let (cache, repos) = (app.sessions.clone(), app.repos.clone());
    let found = with_store(&app, move |store| {
        let (rows, _) = session_list(store, &cache, &repos)?;
        let days = search::prose::Days { from: q.from, to: q.to, tz: q.tz };
        Ok(api::common_phrases(store, &rows, q.who.into(), days)?)
    })
    .await?;
    Ok(Json(found))
}

fn find(store: &Store, id: &str) -> Result<Record, ApiError> {
    store
        .record_by_tree(id)?
        .ok_or_else(|| ApiError(StatusCode::NOT_FOUND, t!("serve.no_snapshot", tree = id).into_owned()))
}

/// 这个构建的标识，拼进 events 的 ETag：同一个 tree 换了版本（normalizer 改了）出来的事件可能不同。
/// 开发时版本号不变，所以再带上可执行文件的修改时间
static BUILD: LazyLock<String> = LazyLock::new(|| {
    let stamp = std::env::current_exe()
        .and_then(std::fs::metadata)
        .and_then(|m| m.modified())
        .ok()
        .and_then(|t| t.duration_since(std::time::UNIX_EPOCH).ok())
        .map_or(0, |d| d.as_secs());
    format!("{}-{stamp:x}", update::CURRENT)
});

/// 快照按内容寻址、不可变，响应可以按 ETag 缓存。不用 immutable：升级后同一个 tree 的 events 可能变，
/// 浏览器每次带 If-None-Match 来问一下（本地一个来回），没变就 304
const REVALIDATE: &str = "private, no-cache";

/// If-None-Match 里有没有这个 ETag（可以是逗号分隔的多个，或者 `*`）
fn etag_matches(headers: &HeaderMap, etag: &str) -> bool {
    headers
        .get_all(header::IF_NONE_MATCH)
        .iter()
        .filter_map(|v| v.to_str().ok())
        .flat_map(|v| v.split(','))
        .map(str::trim)
        .any(|t| t == "*" || t.strip_prefix("W/").unwrap_or(t) == etag)
}

/// 带上缓存头；客户端已经有这一份就回 304
fn cacheable(headers: &HeaderMap, etag: &str, content_type: &'static str, body: impl FnOnce() -> Bytes) -> Response {
    let cache = [(header::ETAG, etag.to_string()), (header::CACHE_CONTROL, REVALIDATE.to_string())];
    if etag_matches(headers, etag) {
        return (StatusCode::NOT_MODIFIED, cache).into_response();
    }
    (cache, [(header::CONTENT_TYPE, content_type)], body()).into_response()
}

#[derive(Deserialize)]
struct EventsQuery {
    /// `slim=1`：大块的 base64（图片、文件）换成占位，见 `events`
    slim: Option<String>,
}

impl EventsQuery {
    fn slim(&self) -> bool {
        self.slim.as_deref().is_some_and(|v| v == "1" || v == "true")
    }
}

async fn events(
    State(app): State<App>,
    Path(id): Path<String>,
    Query(q): Query<EventsQuery>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let slim = q.slim();
    // 两种形状各自一个 ETag、各自一份缓存
    let variant = if slim { "-slim" } else { "" };
    let etag = format!("\"{id}-{}{variant}\"", *BUILD);
    // 记录只追加不删除，客户端拿到过这个 ETag 就说明这个快照在，不用再查
    if etag_matches(&headers, &etag) {
        return Ok(cacheable(&headers, &etag, "application/json", Bytes::new));
    }
    let cache_key = format!("{id}{variant}");
    let hit = app.events.lock().unwrap_or_else(|p| p.into_inner()).get(&cache_key);
    let body = match hit {
        Some(b) => b,
        None => {
            let body = Bytes::from(
                with_store(&app, move |store| Ok(crate::events::json(store, &find(store, &id)?, slim)?)).await?,
            );
            app.events.lock().unwrap_or_else(|p| p.into_inner()).put(cache_key, body.clone());
            body
        }
    };
    Ok(cacheable(&headers, &etag, "application/json", || body))
}

/// slim 省略掉的一块 base64 原文（不含 `data:…;base64,` 前缀）
async fn blob(
    State(app): State<App>,
    Path((id, seq, ord)): Path<(String, u32, u32)>,
    headers: HeaderMap,
) -> Result<Response, ApiError> {
    let etag = format!("\"{id}-{}-{seq}-{ord}\"", *BUILD);
    if etag_matches(&headers, &etag) {
        return Ok(cacheable(&headers, &etag, "text/plain; charset=utf-8", Bytes::new));
    }
    let body = with_store(&app, move |store| {
        crate::events::blob(store, &find(store, &id)?, seq, ord)?
            .ok_or_else(|| ApiError(StatusCode::NOT_FOUND, format!("no blob {seq}:{ord} in {id}")))
    })
    .await?;
    Ok(cacheable(&headers, &etag, "text/plain; charset=utf-8", || Bytes::from(body)))
}

async fn raw(State(app): State<App>, Path(id): Path<String>, headers: HeaderMap) -> Result<Response, ApiError> {
    // 原文逐字节由 tree 决定，和版本无关
    let etag = format!("\"{id}\"");
    if etag_matches(&headers, &etag) {
        return Ok(cacheable(&headers, &etag, "text/plain; charset=utf-8", Bytes::new));
    }
    let bytes = with_store(&app, move |store| {
        let rec = find(store, &id)?;
        Ok(store.reader().reconstruct(&rec)?)
    })
    .await?;
    Ok(cacheable(&headers, &etag, "text/plain; charset=utf-8", || Bytes::from(bytes)))
}

/// 嵌入的静态文件；没有就回 index.html（前端路由）。`/api/` 下没有的路由是 404，不回页面：
/// 否则打错的 API 路径拿到的是 200 + HTML，调用方只看到 JSON 解析错误
async fn web(uri: Uri) -> Response {
    let path = uri.path().trim_start_matches('/');
    if path == "api" || path.starts_with("api/") {
        return (StatusCode::NOT_FOUND, format!("no such API route: {}", uri.path())).into_response();
    }
    let (path, file) = match Web::get(path) {
        Some(f) if !path.is_empty() => (path, f),
        _ => match Web::get("index.html") {
            Some(f) => ("index.html", f),
            None => {
                return (StatusCode::NOT_FOUND, t!("serve.no_web_build")).into_response();
            }
        },
    };
    let mime = mime_guess::from_path(path).first_or_octet_stream();
    ([(header::CONTENT_TYPE, mime.as_ref())], file.data).into_response()
}

#[derive(Deserialize)]
struct VersionQuery {
    /// 忽略缓存，马上查一次
    #[serde(default)]
    force: bool,
}

async fn version(Extension(up): Extension<Arc<Updater>>, Query(q): Query<VersionQuery>) -> Json<VersionInfo> {
    Json(up.info(q.force).await)
}

/// 只接受本页面发起的请求：Origin 必须和 Host 一致。
/// 更新会替换本机的可执行文件，不能让随便哪个网页对 127.0.0.1 发个 POST 就触发
fn same_origin(headers: &HeaderMap) -> Result<(), ApiError> {
    let get = |h| headers.get(h).and_then(|v| v.to_str().ok());
    let forbid = || ApiError(StatusCode::FORBIDDEN, t!("serve.same_origin_only").into_owned());
    let (Some(origin), Some(host)) = (get(header::ORIGIN), get(header::HOST)) else {
        return Err(forbid());
    };
    let origin_host = origin.split_once("://").map(|(_, rest)| rest).unwrap_or_default();
    if origin_host != host {
        return Err(forbid());
    }
    Ok(())
}

#[derive(Serialize)]
struct Updated {
    version: String,
}

/// 下载并换上新版本，回应之后重启自己；页面轮询 /api/version 等新版本起来。
/// 安装和重启在单独的任务里跑：页面中途关掉（axum 丢掉这个 handler 的 future）也会装完、重启
async fn do_update(
    State(app): State<App>,
    Extension(up): Extension<Arc<Updater>>,
    headers: HeaderMap,
) -> Result<Json<Updated>, ApiError> {
    same_origin(&headers)?;
    let task = tokio::spawn(async move {
        let version = up.update(true).await?;
        println!("update  {}", t!("serve.updated_restarting", version = version));
        tokio::spawn(async move {
            // 让响应先发出去
            tokio::time::sleep(Duration::from_millis(500)).await;
            update::restart_holding(&app.store, up.exe())
        });
        anyhow::Ok(version)
    });
    let version = task
        .await
        .map_err(|e| ApiError(StatusCode::INTERNAL_SERVER_ERROR, e.to_string()))?
        .map_err(|e| ApiError(StatusCode::CONFLICT, format!("{e:#}")))?;
    Ok(Json(Updated { version }))
}

/// `POST /mcp`：MCP 的 Streamable HTTP，无状态用法（见 `mcp`）。只在本机回环上听，不要登录，
/// 但要挡 DNS rebinding：Origin 不是本机的一律 403
async fn mcp_post(State(app): State<App>, headers: HeaderMap, body: Bytes) -> Result<Response, ApiError> {
    if let Some(reject) = mcp_check(&headers) {
        return Ok(reject);
    }
    let repos = app.repos.clone();
    let reply = with_store(&app, move |store| Ok(mcp::handle_bytes(&mcp::Ctx { store, repos: &repos }, &body))).await?;
    Ok(mcp_reply(reply))
}

/// 请求头不对时的应答：Origin 不是本机的 403；`MCP-Protocol-Version` 给了但不认识的 400
fn mcp_check(headers: &HeaderMap) -> Option<Response> {
    let get = |h: &str| headers.get(h).map(|v| v.to_str().unwrap_or("\u{0}"));
    if !origin_allowed(get("origin")) {
        return Some((StatusCode::FORBIDDEN, t!("mcp.origin_forbidden")).into_response());
    }
    if let Some(v) = get("mcp-protocol-version")
        && !mcp::PROTOCOL_VERSIONS.contains(&v)
    {
        return Some((StatusCode::BAD_REQUEST, t!("mcp.bad_protocol_version", version = v)).into_response());
    }
    None
}

/// Origin 头允许不允许：没有（命令行客户端、桌面应用）或者来自本机的才行。
/// 挡的是 DNS rebinding：别的网站把自己的域名解析到 127.0.0.1，浏览器会带上那个网站的 Origin
fn origin_allowed(origin: Option<&str>) -> bool {
    let Some(origin) = origin else { return true };
    let Ok(url) = url::Url::parse(origin) else { return false };
    if !matches!(url.scheme(), "http" | "https") {
        return false;
    }
    match url.host() {
        Some(url::Host::Domain(d)) => is_localhost(d),
        Some(url::Host::Ipv4(ip)) => ip.is_loopback(),
        Some(url::Host::Ipv6(ip)) => ip.is_loopback(),
        None => false,
    }
}

fn is_localhost(domain: &str) -> bool {
    domain.eq_ignore_ascii_case("localhost") || domain.to_ascii_lowercase().ends_with(".localhost")
}

/// 每个请求的 Host 头只能是 IP 字面量或 localhost。挡 DNS rebinding：别的网站把自己的域名解析到
/// 127.0.0.1 之后，浏览器会把它当同源，GET 就能读走全部会话；这时 Host 是那个网站的域名。
/// IP 不限于回环：`--host 0.0.0.0` 时局域网里按 IP 访问照常可用
fn host_allowed(host: &str) -> bool {
    let Ok(url) = url::Url::parse(&format!("http://{host}")) else { return false };
    match url.host() {
        Some(url::Host::Domain(d)) => is_localhost(d),
        Some(url::Host::Ipv4(_) | url::Host::Ipv6(_)) => true,
        None => false,
    }
}

async fn local_host_only(req: axum::extract::Request, next: axum::middleware::Next) -> Response {
    let host = req
        .headers()
        .get(header::HOST)
        .and_then(|v| v.to_str().ok())
        .or_else(|| req.uri().authority().map(|a| a.as_str()));
    if host.is_some_and(host_allowed) {
        next.run(req).await
    } else {
        (StatusCode::FORBIDDEN, t!("serve.host_forbidden")).into_response()
    }
}

/// 有应答就 200 + JSON；全是通知就 202、没有正文
fn mcp_reply(reply: Option<Vec<u8>>) -> Response {
    match reply {
        Some(body) => ([(header::CONTENT_TYPE, "application/json")], body).into_response(),
        None => StatusCode::ACCEPTED.into_response(),
    }
}

/// 不开 SSE 流：GET 回 405（规范允许），客户端就只用 POST
async fn mcp_get() -> Response {
    (StatusCode::METHOD_NOT_ALLOWED, [(header::ALLOW, "POST")]).into_response()
}

fn router(app: App, updater: Arc<Updater>) -> Router {
    Router::new()
        .route("/api/version", get(version))
        .route("/api/update", post(do_update))
        .route("/api/status", get(status))
        .route("/api/summary", get(summary))
        .route("/api/sessions", get(sessions))
        .route("/api/search", get(search_sessions))
        .route("/api/phrases", get(phrases))
        .route("/api/phrases/common", get(common_phrases))
        .route("/api/sessions/{id}/events", get(events))
        .route("/api/sessions/{id}/blobs/{seq}/{ord}", get(blob))
        .route("/api/sessions/{id}/raw", get(raw))
        .route("/mcp", post(mcp_post).get(mcp_get))
        .fallback(web)
        .layer(axum::middleware::from_fn(local_host_only))
        .layer(Extension(updater))
        .with_state(app)
}

pub struct Http {
    pub host: String,
    pub port: u16,
    pub open: bool,
}

/// 起 HTTP，一直跑到出错。`store` 是写句柄：HTTP 只在重启前拿它（等 capture 写完）
pub async fn listen(http: Http, store: Arc<Mutex<Store>>, pool: Arc<Pool>, updater: Arc<Updater>) -> Result<()> {
    let Http { host, port, open } = http;
    let addr: SocketAddr = format!("{host}:{port}").parse().context(t!("serve.bad_addr"))?;
    let listener = bind(addr).await?;
    let url = format!("http://{addr}");
    println!("harl serve  {url}");
    // 自更新后自己拉起的新进程带着原来的 --open，不要每次更新都再开一个标签页
    if open && std::env::var_os(crate::common::RESTARTED_ENV).is_none() {
        let _ = ::open::that(&url);
    }
    let repos = Arc::new(Repos::open(store.lock().unwrap_or_else(|p| p.into_inner()).root()));
    let app = App { store, pool, sessions: Arc::default(), events: Arc::default(), repos };
    axum::serve(listener, router(app, updater)).await?;
    Ok(())
}

/// 更新后自己拉起的新进程会比旧进程先跑到这里：端口被占时等一会儿
async fn bind(addr: SocketAddr) -> Result<tokio::net::TcpListener> {
    let mut tries = 0;
    loop {
        match tokio::net::TcpListener::bind(addr).await {
            Ok(l) => return Ok(l),
            Err(e) if e.kind() == std::io::ErrorKind::AddrInUse && tries < 40 => {
                tries += 1;
                tokio::time::sleep(Duration::from_millis(250)).await;
            }
            Err(e) => return Err(e).with_context(|| t!("serve.listen", addr = addr)),
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn mcp_origin_only_local() {
        for ok in [None, Some("http://localhost:7461"), Some("http://127.0.0.1"), Some("https://[::1]:3000")] {
            assert!(origin_allowed(ok), "{ok:?}");
        }
        for bad in [Some("https://evil.example"), Some("null"), Some("http://127.0.0.1.evil.example"), Some("file://")]
        {
            assert!(!origin_allowed(bad), "{bad:?}");
        }
    }

    #[test]
    fn host_ip_or_localhost_only() {
        for ok in
            ["localhost:7461", "LOCALHOST", "app.localhost:3000", "127.0.0.1:7461", "[::1]:7461", "192.168.1.5:7461"]
        {
            assert!(host_allowed(ok), "{ok}");
        }
        for bad in ["evil.example:7461", "127.0.0.1.evil.example", "localhost.evil.example", "", "a b"] {
            assert!(!host_allowed(bad), "{bad}");
        }
    }

    #[test]
    fn etag_list_weak_and_star() {
        let mut h = HeaderMap::new();
        assert!(!etag_matches(&h, "\"a\""));
        h.insert(header::IF_NONE_MATCH, "\"b\", W/\"a\"".parse().unwrap());
        assert!(etag_matches(&h, "\"a\""));
        assert!(!etag_matches(&h, "\"c\""));
        h.insert(header::IF_NONE_MATCH, "*".parse().unwrap());
        assert!(etag_matches(&h, "\"c\""));
    }

    #[tokio::test]
    async fn unknown_api_route_is_404_not_the_page() {
        assert_eq!(web("/api/nope".parse().unwrap()).await.status(), StatusCode::NOT_FOUND);
        assert_ne!(web("/s/abc".parse().unwrap()).await.status(), StatusCode::INTERNAL_SERVER_ERROR);
    }

    #[test]
    fn mcp_headers_and_status() {
        let mut h = HeaderMap::new();
        assert!(mcp_check(&h).is_none());
        h.insert(header::ORIGIN, "http://localhost:5173".parse().unwrap());
        h.insert("mcp-protocol-version", "2025-06-18".parse().unwrap());
        assert!(mcp_check(&h).is_none());
        h.insert("mcp-protocol-version", "2000-01-01".parse().unwrap());
        assert_eq!(mcp_check(&h).unwrap().status(), StatusCode::BAD_REQUEST);
        h.insert(header::ORIGIN, "https://evil.example".parse().unwrap());
        assert_eq!(mcp_check(&h).unwrap().status(), StatusCode::FORBIDDEN);
        assert_eq!(mcp_reply(None).status(), StatusCode::ACCEPTED);
        assert_eq!(mcp_reply(Some(b"{}".to_vec())).status(), StatusCode::OK);
    }

    #[test]
    fn bodies_evict_least_recent_by_bytes() {
        let mut b = Bodies::default();
        let mb = |n: usize| Bytes::from(vec![0u8; n << 20]);
        b.put("a".into(), mb(100));
        b.put("b".into(), mb(100));
        // 用过 a，挤掉的是 b
        assert!(b.get("a").is_some());
        b.put("c".into(), mb(100));
        assert!(b.get("b").is_none());
        assert!(b.get("a").is_some() && b.get("c").is_some());
        assert_eq!(b.bytes, 200 << 20);
        // 超过上限的不缓存
        b.put("huge".into(), mb(300));
        assert!(b.get("huge").is_none());
        assert_eq!(b.bytes, 200 << 20);
    }
}
