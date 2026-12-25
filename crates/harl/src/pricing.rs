//! 把 tokens 折成美元：各家 API 牌价的等价费用，不是账单。
//!
//! 价目表 `prices.json` 由 `web/scripts/prices.mjs` 用页面那个库（llm-pricing）生成，编进二进制，这里不联网。
//! 每个模型是若干段 `[从什么时候起（毫秒）, 输入, 缓存写, 缓存读, 输出]`，单价是每百万 token 的美元。
//! 口径同 `web/src/lib/pricing.ts`：按模型分别折算再相加，1 小时的缓存写按输入价两倍；表里没有的模型是
//! "未定价"，单独报 tokens，不当成 0 元。和页面的差别只有分时价（DeepSeek 的峰谷）：这里是一周的平均价。

use std::collections::{BTreeMap, HashMap};
use std::sync::LazyLock;

use chrono::{DateTime, Utc};
use harl_core::stats::{ModelAgg, Tokens};
use serde::Deserialize;

/// 用量发生在这段时间里；首尾相同就是那一刻
pub type Window = (DateTime<Utc>, DateTime<Utc>);

#[derive(Deserialize)]
struct Table {
    /// 价目表是哪天生成的
    synced: String,
    models: HashMap<String, Vec<Period>>,
}

/// 从哪一刻（毫秒）起，每百万 token 的价：输入、缓存写、缓存读、输出
#[derive(Deserialize, Clone, Copy)]
struct Period(i64, f64, f64, f64, f64);

static TABLE: LazyLock<Table> =
    LazyLock::new(|| serde_json::from_str(include_str!("prices.json")).expect("prices.json 是生成出来的"));

pub fn synced() -> &'static str {
    &TABLE.synced
}

/// 一笔费用，连同没算进去的 tokens
#[derive(Debug, Default, Clone, Copy, PartialEq)]
pub struct Cost {
    pub usd: f64,
    pub unpriced_tokens: u64,
}

impl Cost {
    pub fn add(&mut self, o: Cost) {
        self.usd += o.usd;
        self.unpriced_tokens += o.unpriced_tokens;
    }

    /// 给人看的：到万分之一美元
    pub fn rounded(&self) -> f64 {
        (self.usd * 1e4).round() / 1e4
    }
}

pub fn sum<'a>(costs: impl IntoIterator<Item = (&'a String, &'a Cost)>) -> Cost {
    let mut out = Cost::default();
    costs.into_iter().for_each(|(_, c)| out.add(*c));
    out
}

pub fn by_model(models: &BTreeMap<String, ModelAgg>, window: Window) -> BTreeMap<String, Cost> {
    models.iter().map(|(m, a)| (m.clone(), cost(m, &a.tokens, window))).collect()
}

pub fn total(models: &BTreeMap<String, ModelAgg>, window: Window) -> Cost {
    sum(&by_model(models, window))
}

fn cost(model: &str, t: &Tokens, window: Window) -> Cost {
    let Some(periods) = find(model) else {
        // 占位模型（<synthetic>、unknown）没有 token，费用确实是 0
        return Cost { usd: 0.0, unpriced_tokens: t.total() };
    };
    let Period(_, input, write, read, output) = average(periods, window);
    let write_1h = t.cache_write_1h.min(t.cache_write);
    let usd = t.input as f64 * input
        + (t.cache_write - write_1h) as f64 * write
        + write_1h as f64 * input * 2.0
        + t.cache_read as f64 * read
        + t.output as f64 * output;
    Cost { usd: usd / 1e6, unpriced_tokens: 0 }
}

/// 这段时间里的平均价，按各段价格占的时长加权
fn average(periods: &[Period], (from, to): Window) -> Period {
    let (from, to) = (from.timestamp_millis(), to.timestamp_millis());
    let at = periods.iter().rposition(|p| p.0 <= from).unwrap_or(0);
    if to <= from {
        return periods[at];
    }
    let mut out = Period(from, 0.0, 0.0, 0.0, 0.0);
    for (i, p) in periods.iter().enumerate().skip(at) {
        let start = if i == at { from } else { p.0 };
        let end = periods.get(i + 1).map_or(to, |n| n.0.min(to));
        let w = (end - start).max(0) as f64 / (to - from) as f64;
        out.1 += p.1 * w;
        out.2 += p.2 * w;
        out.3 += p.3 * w;
        out.4 += p.4 * w;
    }
    out
}

/// harness 记下的模型名写法不一，按这个顺序找：原样（去掉平台前后缀）、去掉日期、去掉推理档位
fn find(model: &str) -> Option<&'static [Period]> {
    let mut id = bare(model);
    loop {
        for form in [id.as_str(), undated(&id)] {
            if let Some(p) = TABLE.models.get(form) {
                return Some(p);
            }
        }
        let tier = ["-thinking", "-xhigh", "-high", "-medium", "-low", "-minimal", "-none"];
        id = tier.iter().find_map(|t| id.strip_suffix(t))?.to_string();
    }
}

/// 价目表的键：小写，去掉厂商前缀（`openai/`、`us.anthropic.`）和部署后缀（`-v1:0`、`@20250929`），点写成横线
fn bare(model: &str) -> String {
    let id = model.trim().to_lowercase();
    let id = id.rsplit('/').next().unwrap_or_default();
    let id = id.rsplit("anthropic.").next().unwrap_or_default();
    let id = id.split(['@', ':']).next().unwrap_or_default();
    let digits = |s: &str| !s.is_empty() && s.bytes().all(|b| b.is_ascii_digit());
    let id = match id.rsplit_once("-v") {
        Some((head, v)) if model.contains(':') && digits(v) => head,
        _ => id,
    };
    id.replace('.', "-")
}

/// 去掉结尾的 `-20250929`、`-2025-09-29`、`-latest`
fn undated(id: &str) -> &str {
    if let Some(s) = id.strip_suffix("-latest") {
        return s;
    }
    for pattern in ["-dddddddd", "-dddd-dd-dd"] {
        let Some(at) = id.len().checked_sub(pattern.len()) else { continue };
        let tail = &id.as_bytes()[at..];
        if tail.iter().zip(pattern.bytes()).all(|(b, p)| if p == b'd' { b.is_ascii_digit() } else { *b == p }) {
            return &id[..at];
        }
    }
    id
}

#[cfg(test)]
mod tests {
    use super::*;

    fn at(s: &str) -> DateTime<Utc> {
        s.parse().unwrap()
    }

    #[test]
    fn names_from_different_harnesses_find_the_same_price() {
        let want = find("claude-haiku-4-5").unwrap()[0].1;
        for name in [
            "claude-haiku-4-5-20251001",
            "anthropic/claude-haiku-4.5",
            "us.anthropic.claude-haiku-4-5-20251001-v1:0",
            "claude-haiku-4-5@20251001",
            "Claude-Haiku-4-5-high",
        ] {
            assert_eq!(find(name).unwrap_or_else(|| panic!("{name}"))[0].1, want, "{name}");
        }
        for name in ["", "unknown", "<synthetic>", "my-model", "-high", "模型-一"] {
            assert!(find(name).is_none(), "{name}");
        }
    }

    #[test]
    fn each_kind_of_token_has_its_own_price() {
        // Haiku 4.5：输入 1、缓存写 1.25、缓存读 0.1、输出 5；1 小时的缓存写是输入的两倍
        let t = Tokens {
            input: 1_000_000,
            output: 1_000_000,
            cache_read: 1_000_000,
            cache_write: 2_000_000,
            cache_write_1h: 1_000_000,
            reasoning: 9,
        };
        let now = at("2026-12-01T00:00:00Z");
        assert_eq!(cost("claude-haiku-4-5", &t, (now, now)).rounded(), 1.0 + 5.0 + 0.1 + 1.25 + 2.0);
        assert_eq!(cost("my-model", &t, (now, now)), Cost { usd: 0.0, unpriced_tokens: 5_000_000 });
    }

    #[test]
    fn a_price_change_is_weighted_by_time() {
        let p = [Period(0, 1.0, 0.0, 0.0, 0.0), Period(1000, 3.0, 0.0, 0.0, 0.0), Period(2000, 9.0, 0.0, 0.0, 0.0)];
        let w = |a, b| {
            average(&p, (DateTime::from_timestamp_millis(a).unwrap(), DateTime::from_timestamp_millis(b).unwrap())).1
        };
        assert_eq!((w(0, 500), w(999, 999), w(1000, 1000), w(500, 1500), w(3000, 4000)), (1.0, 1.0, 3.0, 2.0, 9.0));
        assert_eq!(w(500, 2500), 1.0 * 0.25 + 3.0 * 0.5 + 9.0 * 0.25);
    }
}
