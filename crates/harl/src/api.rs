//! 本地 JSON API 里不属于统计聚合的两个形状：存储总览（`/api/status`，`harl status` 和 MCP 的 `storage_status`
//! 也从这里取）和会话列表（`/api/sessions`）。

use std::collections::{BTreeMap, BTreeSet, HashMap, HashSet};

use anyhow::Result;
use chrono::{DateTime, Utc};
use serde::Serialize;

use harl_core::event::Role;
use harl_core::normalize::{self, AgentKind, Run, import::is_imported};
use harl_core::store::{self, Record, Store};

use crate::head;
use crate::repo::Repos;
use crate::search::{self, prose};

#[derive(Serialize)]
pub struct Status {
    pub data_dir: String,
    pub machine: String,
    /// 存储里所有机器：id → 主机名（raw/machines/）
    pub machines: BTreeMap<String, String>,
    pub sources: usize,
    pub records: usize,
    pub logical_bytes: u64,
    pub packs: u64,
    pub pack_bytes: u64,
    pub chunks: u64,
    pub index_bytes: u64,
    /// pack 占逻辑大小的比例；还没有快照时没有
    pub pack_ratio: Option<f64>,
}

/// 存储总览，和 `harl status` 打印的是同一组数
pub fn status(store: &Store) -> Result<Status> {
    let stats = store.stats()?;
    Ok(Status {
        data_dir: store.root().display().to_string(),
        machine: store.machine().to_string(),
        machines: store.machines()?.into_values().map(|m| (m.id, m.hostname)).collect(),
        sources: stats.sources,
        records: stats.records,
        logical_bytes: stats.logical_bytes,
        packs: stats.packs,
        pack_bytes: stats.pack_bytes,
        chunks: stats.chunks,
        index_bytes: stats.index_bytes,
        pack_ratio: (stats.logical_bytes > 0).then(|| stats.pack_bytes as f64 / stats.logical_bytes as f64),
    })
}

/// 一个源文件的最新快照，id 是 tree hash
#[derive(Serialize)]
pub struct Session {
    pub id: String,
    pub provider: String,
    pub machine: String,
    pub source: String,
    pub session: String,
    pub parent_session: Option<String>,
    /// 第一条用户提示的第一行，没有就 None
    pub title: Option<String>,
    /// 会话的工作目录（`/` 分隔）；开头几行里没写就 None
    pub cwd: Option<String>,
    /// 工作目录所在的 git 仓库（`crate::repo` 的统一写法）；UI 有它时按仓库分组，没有就按目录
    pub repo: Option<String>,
    /// 作为 agent 的类别：`main`、`subagent`、`fork`、`workflow`，或 provider 自己的类别（Codex 的 `review`）
    pub kind: AgentKind,
    /// agent 的短名字（Codex 的 agent 路径 / 昵称、workflow 脚本给的 label）；不知道就 None
    pub label: Option<String>,
    /// 同一次编排（一次 workflow 运行）的分组键，只在同一个根会话下面有意义；拿不到就 None
    pub run: Option<Run>,
    /// 这次编排的由来：workflow 转述的用户请求的第一行
    pub run_title: Option<String>,
    pub size: u64,
    pub lines: u32,
    pub mtime: DateTime<Utc>,
    pub captured_at: DateTime<Utc>,
}

/// 搜索命中的一个会话
#[derive(Serialize)]
pub struct SearchHit {
    pub id: String,
    /// harness 的会话 id（同 `Session::session`）
    pub session: String,
    /// 命中在哪个元数据字段（`title`、`cwd`……）；在内容里就是 `content`
    pub field: &'static str,
    /// 内容里的命中是哪个事件
    pub seq: Option<u32>,
    /// 命中处的片段，普通文字和命中的字交替（下标是奇数的是命中的）
    pub snippet: Vec<String>,
}

#[derive(Serialize)]
pub struct SearchResult {
    /// 最相关的在前
    pub hits: Vec<SearchHit>,
    pub total: usize,
    /// 内容还没进索引的会话数，大于 0 时结果可能不全
    pub pending: usize,
}

/// 同一个会话的几份副本（多机器、ssh 镜像）只留写得最新的那份，和 web 列表显示的是同一份（`lib/sessions.ts` 的 bySession）
fn newest<'a>(sessions: impl Iterator<Item = &'a Session>) -> Vec<&'a Session> {
    let mut newest: HashMap<&str, &Session> = HashMap::new();
    for s in sessions {
        let had = newest.entry(&s.session).or_insert(s);
        if (s.mtime, s.size, s.captured_at) > (had.mtime, had.size, had.captured_at) {
            *had = s;
        }
    }
    newest.into_values().collect()
}

/// 用词的计数（`crate::search::prose`）
#[derive(Serialize)]
pub struct Phrases {
    /// 查的说法，和 `counts`、`recent` 一一对应
    pub phrases: Vec<String>,
    pub cells: Vec<prose::Cell>,
    pub recent: Vec<Vec<PhrasePlace>>,
    /// 内容还没进索引的会话数，大于 0 时数字偏小
    pub pending: usize,
}

#[derive(Serialize)]
pub struct PhrasePlace {
    pub id: String,
    #[serde(flatten)]
    pub place: prose::Place,
}

/// 人在里面说话的会话：子 agent 是和另一个 agent 说的，不算
fn spoken(sessions: &[Session]) -> Vec<&str> {
    newest(sessions.iter().filter(|s| s.parent_session.is_none())).into_iter().map(|s| s.id.as_str()).collect()
}

pub fn phrases(store: &Store, sessions: &[Session], who: Role, phrases: Vec<String>, tz: i32) -> Result<Phrases> {
    let ids = spoken(sessions);
    let found = prose::count(store, &ids, who, &phrases, tz)?;
    let place = |p: prose::Place| PhrasePlace { id: ids[p.i].to_string(), place: p };
    let recent = found.recent.into_iter().map(|ps| ps.into_iter().map(place).collect()).collect();
    Ok(Phrases { phrases, cells: found.cells, recent, pending: found.pending })
}

pub fn common_phrases(store: &Store, sessions: &[Session], who: Role, days: prose::Days) -> Result<prose::CommonList> {
    prose::common(store, &spoken(sessions), who, days)
}

/// 在会话列表里搜（`crate::search`）。`providers` 空就是不限
pub fn search(
    store: &Store,
    sessions: &[Session],
    providers: &BTreeSet<String>,
    query: &str,
    page: &search::Page,
) -> Result<SearchResult> {
    let sessions = newest(sessions.iter().filter(|s| providers.is_empty() || providers.contains(&s.provider)));
    let candidates: Vec<search::Candidate> = sessions
        .iter()
        .map(|s| search::Candidate {
            id: &s.id,
            last: Some(s.mtime),
            child: s.parent_session.is_some(),
            fields: [
                ("title", s.title.as_deref()),
                ("label", s.label.as_deref()),
                ("run_title", s.run_title.as_deref()),
                ("repo", s.repo.as_deref()),
                ("cwd", s.cwd.as_deref()),
                ("session", Some(s.session.as_str())),
            ]
            .into_iter()
            .filter_map(|(name, v)| Some((name, v?)))
            .collect(),
        })
        .collect();
    let found = search::search(store, &candidates, query, page)?;
    Ok(SearchResult {
        hits: found
            .hits
            .into_iter()
            .map(|h| {
                let (s, (field, seq, _)) = (sessions[h.i], h.at.parts());
                let (id, session) = (s.id.clone(), s.session.clone());
                SearchHit { id, session, field, seq, snippet: h.snippet }
            })
            .collect(),
        total: found.total,
        pending: found.pending,
    })
}

/// 每个源文件的最新快照，最近 capture 的在前
pub fn session_list(store: &Store, latest: &store::Latest, repos: &Repos) -> Vec<Session> {
    let mut reader = store.reader();
    let mut live = normalize::live(latest.values().cloned());
    // 只有统计的没有内容可看
    live.retain(|r| !is_imported(&r.source));
    head::retain(&live.iter().map(|r| r.tree.as_str()).collect::<HashSet<_>>());
    let (recs, mut rows): (Vec<Record>, Vec<head::ListRow>) = live
        .into_iter()
        .map(|r| {
            // 标题拿不到（chunk 缺失等）不影响列表
            let row = match normalize::of(&r) {
                Some(p) => head::row_for(store, &mut reader, p, &r),
                None => head::ListRow {
                    session: normalize::file_stem(&r.source).to_string(),
                    head: Default::default(),
                    dir: None,
                },
            };
            (r, row)
        })
        .unzip();
    head::fill_agents(&mut rows);
    // 不是对话的不进列表：workflow 的运行日志（journal）只用来给同一 run 目录的 agent 补 label，空会话没有内容
    let mut out: Vec<Session> = recs
        .into_iter()
        .zip(rows)
        .filter(|(_, row)| row.head.agent.kind.is_session())
        .map(|(r, head::ListRow { session, head: h, .. })| Session {
            id: r.tree,
            provider: r.provider,
            machine: r.machine,
            source: r.source,
            session,
            parent_session: h.parent,
            title: h.title,
            repo: h.cwd.as_deref().and_then(|c| repos.of(c)),
            cwd: h.cwd,
            kind: h.agent.kind,
            label: h.agent.label,
            run: h.agent.run,
            run_title: h.agent.run_title,
            size: r.size,
            lines: r.lines,
            mtime: r.mtime,
            captured_at: r.captured_at,
        })
        .collect();
    out.sort_by_key(|s| std::cmp::Reverse(s.captured_at));
    out
}
