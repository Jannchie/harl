//! 上传一轮：把 `rollup` 的结果按 (机器, 小时) 分成桶，和上次推上去的比，只推变了的。
//!
//! 服务端对每个桶是整桶覆盖，所以这里不需要知道"哪些会话变了"：每轮从全部快照重算，桶的内容哈希一样就不推。
//! 推过什么记在 `<数据目录>/cloud-state.json`，每推完一批就落盘，中途断了下一轮接着推剩下的。
//! 这份状态只是省流量用的，删了也只是全部重推一遍。
//!
//! 按项目的行跟着它所在的桶走：选了、去掉、改名一个项目，变的只是它出现过的那些小时的哈希，重推的也只有这些桶。

use std::collections::BTreeMap;
use std::fs;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use chrono::{DateTime, Utc};
use rust_i18n::t;
use serde::{Deserialize, Serialize};

use harl_core::hash;

use super::client::{Client, Ingest};
use super::rollup::{ActivityRow, ProjectActivityRow, ProjectUsageRow, SCHEMA, Upload, UsageRow};
use super::state::Credentials;

/// 一次请求最多带这么多个桶、这么多行（服务端的上限是 500 和 5000，留些余量）。按项目的行也算行
const BATCH_BUCKETS: usize = 400;
const BATCH_ROWS: usize = 3000;
/// 服务端没收某台机器的数据（它自己在报，或者这边的统计口径比已有的旧）之后，这么久之内不再替它报。
/// 不记的话每一轮都会把同一批桶原样重推一遍
const SKIP_SECS: i64 = 24 * 3600;

/// (机器, 小时)。小时是 unix 秒
type Key = (String, i64);

/// 推过什么。`account` 变了（换了账号或换了服务）整份作废
#[derive(Serialize, Deserialize, Default)]
struct Sent {
    account: String,
    /// 机器 → 小时 → 那个桶推上去时的内容哈希
    buckets: BTreeMap<String, BTreeMap<i64, String>>,
    /// 机器 → 到什么时候（unix 秒）之前不替它报
    #[serde(default)]
    skip: BTreeMap<String, i64>,
}

fn state_path(data_dir: &Path) -> PathBuf {
    data_dir.join("cloud-state.json")
}

impl Sent {
    /// 读不出来、或者不是这个账号的，就当什么都没推过
    fn load(data_dir: &Path, account: &str) -> Self {
        let sent = fs::read(state_path(data_dir)).ok().and_then(|b| serde_json::from_slice::<Sent>(&b).ok());
        sent.filter(|s| s.account == account).unwrap_or_else(|| Sent { account: account.into(), ..Default::default() })
    }

    fn save(&self, data_dir: &Path) -> Result<()> {
        let p = state_path(data_dir);
        let tmp = data_dir.join(".cloud-state.json.tmp");
        let write = || -> std::io::Result<()> {
            fs::write(&tmp, serde_json::to_vec(self)?)?;
            fs::rename(&tmp, &p)
        };
        write().with_context(|| t!("cloud.credentials_write", path = p.display()))
    }
}

/// 一个桶要推的内容
#[derive(Default)]
struct Bucket<'a> {
    usage: Vec<&'a UsageRow>,
    activity: Vec<&'a ActivityRow>,
    project_usage: Vec<&'a ProjectUsageRow>,
    project_activity: Vec<&'a ProjectActivityRow>,
}

impl Bucket<'_> {
    fn rows(&self) -> usize {
        self.usage.len() + self.activity.len() + self.project_usage.len() + self.project_activity.len()
    }

    /// 内容哈希：行已经按键排好序（rollup 保证），所以同样的数据就是同样的哈希。
    /// 没有项目行的桶只哈希前两张表，和有项目之前的算法一样：升级之后这些桶的哈希不变，不会因为格式升了版本就全部重推。
    /// 有项目行的桶四张表都算进去；项目行没了，哈希退回两张表的那个，和记着的不一样，于是再推一次，服务端整桶覆盖时把项目行清掉
    fn digest(&self) -> String {
        let bytes = if self.project_usage.is_empty() && self.project_activity.is_empty() {
            serde_json::to_vec(&(&self.usage, &self.activity))
        } else {
            serde_json::to_vec(&(&self.usage, &self.activity, &self.project_usage, &self.project_activity))
        };
        hash::hex(&hash::hash(&bytes.expect("行里只有字符串和数字")))[..16].to_string()
    }
}

#[derive(Serialize)]
struct Hour<'a> {
    machine: &'a str,
    hour: DateTime<Utc>,
}

/// `POST /v1/ingest` 的请求体。`empty` 是以前推过、现在什么都没有了的小时：只清空
#[derive(Serialize)]
struct Request<'a> {
    schema: u32,
    stats_v: u32,
    usage: Vec<&'a UsageRow>,
    activity: Vec<&'a ActivityRow>,
    project_usage: Vec<&'a ProjectUsageRow>,
    project_activity: Vec<&'a ProjectActivityRow>,
    empty: Vec<Hour<'a>>,
}

/// 一轮的结果
#[derive(Default, Debug, PartialEq, Eq)]
pub struct Outcome {
    /// 推上去的桶（含清空的）
    pub sent: usize,
    pub unchanged: usize,
    /// 服务端没收的机器和原因：`self_reported`（它自己在报）或 `older_stats`（这边的统计口径比已有的旧）
    pub dropped: BTreeMap<String, String>,
    /// 被限流了，还剩这么多桶留给下一轮
    pub pending: usize,
}

impl Outcome {
    pub fn is_noop(&self) -> bool {
        self.sent == 0 && self.pending == 0 && self.dropped.is_empty()
    }
}

/// 日志和 `harl cloud upload` 打的那一行。和 sync 的那行一样固定英文
impl std::fmt::Display for Outcome {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        write!(f, "{} hours sent, {} unchanged", self.sent, self.unchanged)?;
        if self.pending > 0 {
            write!(f, "  |  rate limited, {} hours left for the next round", self.pending)?;
        }
        if !self.dropped.is_empty() {
            let each = self.dropped.iter().map(|(m, why)| format!("{} ({why})", super::rollup::machine_name(m)));
            write!(f, "  |  not accepted for {}", each.collect::<Vec<_>>().join(", "))?;
        }
        Ok(())
    }
}

fn hour_of(secs: i64) -> DateTime<Utc> {
    DateTime::from_timestamp(secs, 0).unwrap_or_default()
}

/// 把 `up` 推到 `cred` 登录的那个账号下，只推和上次不一样的桶
pub async fn push(data_dir: &Path, cred: &Credentials, up: &Upload, now: DateTime<Utc>) -> Result<Outcome> {
    let mut sent = Sent::load(data_dir, &format!("{}|{}", cred.url, cred.username));
    sent.skip.retain(|_, until| *until > now.timestamp());

    let mut buckets: BTreeMap<Key, Bucket> = BTreeMap::new();
    for u in &up.usage {
        buckets.entry((u.machine.clone(), u.hour.timestamp())).or_default().usage.push(u);
    }
    for a in &up.activity {
        buckets.entry((a.machine.clone(), a.hour.timestamp())).or_default().activity.push(a);
    }
    for u in &up.project_usage {
        buckets.entry((u.machine.clone(), u.hour.timestamp())).or_default().project_usage.push(u);
    }
    for a in &up.project_activity {
        buckets.entry((a.machine.clone(), a.hour.timestamp())).or_default().project_activity.push(a);
    }
    // 别的机器的数据，在"只认它自己"的那段时间里不碰；本机的永远照推
    let skipped = |machine: &str| machine != cred.machine.id && sent.skip.contains_key(machine);

    // 变了的桶，新的在前：回填历史时主页先有最近的数据
    let mut out = Outcome::default();
    let mut todo: Vec<(&Key, Option<&Bucket>, String)> = Vec::new();
    for (key, b) in buckets.iter().rev() {
        if skipped(&key.0) {
            continue;
        }
        let digest = b.digest();
        if sent.buckets.get(&key.0).and_then(|m| m.get(&key.1)) == Some(&digest) {
            out.unchanged += 1;
        } else {
            todo.push((key, Some(b), digest));
        }
    }
    // 以前推过、现在没有了的桶：清空
    let gone: Vec<Key> = sent
        .buckets
        .iter()
        .filter(|(machine, _)| !skipped(machine))
        .flat_map(|(machine, hours)| hours.keys().map(move |h| (machine.clone(), *h)))
        .filter(|key| !buckets.contains_key(key))
        .collect();
    todo.extend(gone.iter().map(|key| (key, None, String::new())));

    let client = Client::new(&cred.url)?;
    let mut rest = todo.as_slice();
    while !rest.is_empty() {
        // 一批：桶数和行数都不超
        let mut n = 0;
        let mut rows = 0;
        while n < rest.len() && n < BATCH_BUCKETS {
            let r = rest[n].1.map_or(0, Bucket::rows);
            if n > 0 && rows + r > BATCH_ROWS {
                break;
            }
            rows += r;
            n += 1;
        }
        let (batch, tail) = rest.split_at(n);
        // 这一批里有内容的桶；每张表各自把这些桶的行接起来
        let full = || batch.iter().filter_map(|(_, b, _)| *b);
        let request = Request {
            schema: SCHEMA,
            stats_v: up.stats_v,
            usage: full().flat_map(|b| b.usage.iter().copied()).collect(),
            activity: full().flat_map(|b| b.activity.iter().copied()).collect(),
            project_usage: full().flat_map(|b| b.project_usage.iter().copied()).collect(),
            project_activity: full().flat_map(|b| b.project_activity.iter().copied()).collect(),
            empty: batch
                .iter()
                .filter(|(_, b, _)| b.is_none())
                .map(|(key, _, _)| Hour { machine: &key.0, hour: hour_of(key.1) })
                .collect(),
        };
        let dropped = match client.ingest(&cred.token, &request).await? {
            Ingest::Accepted { dropped } => dropped,
            // 被限流：这一轮到此为止，推过的已经记下了，剩下的下一轮接着推
            Ingest::SlowDown => {
                out.pending = rest.len();
                break;
            }
            Ingest::Unauthorized => bail!(t!("cloud.token_rejected", url = cred.url)),
            Ingest::BadSchema => bail!(t!("cloud.schema_rejected", url = cred.url)),
        };
        for d in &dropped {
            if d.machine != cred.machine.id {
                sent.skip.insert(d.machine.clone(), now.timestamp() + SKIP_SECS);
            }
            out.dropped.insert(d.machine.clone(), d.reason.clone());
        }
        for (key, bucket, digest) in batch {
            if out.dropped.contains_key(&key.0) {
                continue;
            }
            match bucket {
                Some(_) => {
                    sent.buckets.entry(key.0.clone()).or_default().insert(key.1, digest.clone());
                }
                None => {
                    if let Some(hours) = sent.buckets.get_mut(&key.0) {
                        hours.remove(&key.1);
                    }
                }
            }
            out.sent += 1;
        }
        sent.buckets.retain(|_, hours| !hours.is_empty());
        sent.save(data_dir)?;
        rest = tail;
    }
    Ok(out)
}
