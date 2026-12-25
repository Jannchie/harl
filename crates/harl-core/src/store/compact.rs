//! 合并小 pack。每次 capture 有新内容就写一个 pack，活跃时一分钟好几个、每个几十 KiB，几个月就有十几万个文件：
//! 目录变慢，读一个会话要打开成千上万个文件，几十 KiB 的帧也压不好。这里把它们并成大的。
//!
//! 数据只有这一份，所以顺序是：逐个 chunk 核对 hash → 新 pack 落盘 → 一个事务里把索引指过去、旧 pack 除名并记进 `retired`
//! → 过了 GRACE 才删旧文件（正在读的查到旧位置后还打得开）。任何一步中断，剩下的文件都足够 `reindex` 重建。
//!
//! 同步到远端时不能合并：远端按 pack 名认有没有传过，合并会让所有机器重传、再把旧的拉回来。由调用方保证。

use std::collections::HashSet;
use std::fs;
use std::io::ErrorKind;
use std::time::Duration;

use anyhow::{Result, bail};
use chrono::Utc;
use rusqlite::{Transaction, TransactionBehavior, params};

use super::{Store, pack_totals};
use crate::hash::{Hash, hash, hex};
use crate::pack::{self, Writer};

pub(super) const SCHEMA: &str = "CREATE TABLE IF NOT EXISTS retired(name TEXT PRIMARY KEY, at INTEGER NOT NULL);";

/// 比这小的才合并，并出来的一般比它大，不会反复重写
const SMALL: i64 = 4 << 20;
/// 攒够这么多个小的才动手；不到这么多但已经凑满 TARGET 的也动手
const MIN_PACKS: usize = if cfg!(test) { 3 } else { 256 };
/// 一次并到大约这么大
const TARGET: i64 = if cfg!(test) { 1 << 20 } else { 64 << 20 };
/// 旧文件留这么久再删
const GRACE: Duration = Duration::from_secs(120);

/// 合并了一次的结果
#[derive(Debug, Default, PartialEq)]
pub struct Compacted {
    pub packs: usize,
    pub before: u64,
    pub after: u64,
}

impl Store {
    /// 删掉过了宽限期的旧 pack，再合并一批小 pack。小的不够多时返回 None
    pub fn compact(&self) -> Result<Option<Compacted>> {
        self.sweep_retired(GRACE)?;
        let victims = self.small_packs()?;
        let bytes: i64 = victims.iter().map(|(_, b)| b).sum();
        if victims.len() < MIN_PACKS && bytes < TARGET { Ok(None) } else { self.merge(&victims).map(Some) }
    }

    /// 按登记顺序取一批小 pack：挨着写的多半是同几个会话，并在一起读起来也挨着
    fn small_packs(&self) -> Result<Vec<(String, i64)>> {
        let mut q = self.db.prepare_cached("SELECT name, bytes FROM packs WHERE bytes < ?1 ORDER BY rowid")?;
        let mut rows = q.query([SMALL])?;
        let (mut out, mut total) = (Vec::new(), 0);
        while let Some(r) = rows.next()? {
            let (name, bytes): (String, i64) = (r.get(0)?, r.get(1)?);
            total += bytes;
            out.push((name, bytes));
            if total >= TARGET {
                break;
            }
        }
        Ok(out)
    }

    fn merge(&self, victims: &[(String, i64)]) -> Result<Compacted> {
        let dir = self.packs_dir();
        let names: HashSet<&str> = victims.iter().map(|(n, _)| n.as_str()).collect();
        let mut writer = Writer::create(&dir)?;
        // 索引指向别处的重复 chunk 不抄
        let mut skipped: Vec<Hash> = Vec::new();
        for (name, _) in victims {
            for frame in pack::scan(&dir, name)?.locs.chunk_by(|a, b| a.1.frame_off == b.1.frame_off) {
                let data = pack::read_frame(&dir, name, frame[0].1.frame_off)?;
                for (h, l) in frame {
                    let bytes = &data[l.inner_off as usize..(l.inner_off + l.len) as usize];
                    if hash(bytes) != *h {
                        bail!("pack {name}: chunk {} does not match its hash; not merging", hex(h));
                    }
                    if self.loc(h)?.is_some_and(|(p, at)| p == *name && at.frame_off == l.frame_off) {
                        writer.add(*h, bytes)?;
                    } else {
                        skipped.push(*h);
                    }
                }
            }
        }
        let done = writer.finish()?;

        let tx = Transaction::new_unchecked(&self.db, TransactionBehavior::Immediate)?;
        let totals = pack_totals(&tx)?;
        let mut after = 0;
        if let Some(mut done) = done {
            done.locs.sort_unstable_by_key(|(h, _)| *h);
            let mut up =
                tx.prepare_cached("UPDATE chunks SET pack=?2, frame_off=?3, inner_off=?4, len=?5 WHERE hash=?1")?;
            for (h, l) in &done.locs {
                if up.execute(params![&h[..], done.name, l.frame_off as i64, l.inner_off, l.len])? != 1 {
                    bail!("chunk {} left the index while merging packs", hex(h));
                }
            }
            tx.execute(
                "INSERT OR REPLACE INTO packs(name, bytes, frames, chunks) VALUES(?1,?2,?3,?4)",
                params![done.name, done.bytes as i64, done.frames, done.locs.len() as i64],
            )?;
            after = done.bytes;
        }
        // 没抄的那些必须仍在别的 pack 里：抄的过程中别的进程 reindex 过，就可能又指回要删的
        for h in &skipped {
            if self.loc(h)?.is_none_or(|(p, _)| names.contains(p.as_str())) {
                bail!("index changed while merging packs");
            }
        }
        for (name, _) in victims {
            tx.execute("DELETE FROM packs WHERE name=?1", [name])?;
            tx.execute(
                "INSERT OR REPLACE INTO retired(name, at) VALUES(?1,?2)",
                params![name, Utc::now().timestamp()],
            )?;
        }
        let now = pack_totals(&tx)?;
        tx.commit()?;
        // chunk 一个没多一个没少，计数缓存只换键
        let mut cached = self.cache.chunks.lock().unwrap_or_else(|p| p.into_inner());
        if let Some((key, _)) = cached.as_mut()
            && *key == totals
        {
            *key = now;
        }
        Ok(Compacted { packs: victims.len(), before: victims.iter().map(|(_, b)| *b as u64).sum(), after })
    }

    /// 删掉除名超过 `grace` 的 pack 文件。先把 WAL 刷到盘上：断电后索引不能退回到指着已删文件的样子
    pub(super) fn sweep_retired(&self, grace: Duration) -> Result<()> {
        let before = Utc::now().timestamp() - grace.as_secs() as i64;
        let due: Vec<String> = self
            .db
            .prepare_cached("SELECT name FROM retired WHERE at <= ?1 AND name NOT IN (SELECT name FROM packs)")?
            .query_map([before], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        if due.is_empty() {
            return Ok(());
        }
        self.db.query_row("PRAGMA wal_checkpoint(PASSIVE)", [], |_| Ok(()))?;
        let tx = Transaction::new_unchecked(&self.db, TransactionBehavior::Immediate)?;
        for name in due {
            match fs::remove_file(self.packs_dir().join(&name)) {
                Err(e) if e.kind() != ErrorKind::NotFound => continue, // 还被占着，下次再删
                _ => tx.execute("DELETE FROM retired WHERE name=?1", [&name])?,
            };
        }
        Ok(tx.commit()?)
    }
}
