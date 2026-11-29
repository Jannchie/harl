//! 派生数据缓存：index.db 的 `derived(kind, tree, v, json)`。按 tree 存，快照不可变所以永不失效；
//! v 是调用方的口径版本，变了就当没有。这里管表结构、旧主键的迁移、读写和 GC。

use std::collections::HashSet;

use anyhow::Result;
use rusqlite::{Connection, OptionalExtension, Transaction, TransactionBehavior, params};
use serde::Serialize;

use super::{Latest, Store};

/// 派生缓存表。主键带 v（见 `Store::migrate_derived`）；json 常有几十 KB，所以是普通的 rowid 表
pub(super) const DERIVED_SCHEMA: &str = "CREATE TABLE IF NOT EXISTS derived(
   kind TEXT NOT NULL, tree TEXT NOT NULL, v INTEGER NOT NULL, json TEXT NOT NULL,
   PRIMARY KEY(kind, tree, v)
 );";

/// `gc_derived` 每个写事务处理的行数
pub(super) const GC_BATCH: usize = 512;

/// `Store::gc_derived` 的结果
#[derive(Default, Debug, Clone, Copy)]
pub struct DerivedGc {
    /// 迁移留下的旧表里删掉的行
    pub legacy: usize,
    /// derived 表里看过的、删掉的、留下的行
    pub scanned: usize,
    pub deleted: usize,
    pub kept: usize,
}

/// derived 表主键有几列：迁移前是 2（kind, tree），之后是 3（kind, tree, v）
pub(super) fn derived_key_columns(db: &Connection) -> Result<usize> {
    let mut stmt = db.prepare("PRAGMA table_info(derived)")?;
    let pks = stmt.query_map([], |r| r.get::<_, i64>("pk"))?.collect::<rusqlite::Result<Vec<_>>>()?;
    Ok(pks.into_iter().filter(|&pk| pk > 0).count())
}

pub(super) fn table_exists(db: &Connection, name: &str) -> Result<bool> {
    Ok(db
        .prepare_cached("SELECT 1 FROM sqlite_master WHERE type='table' AND name=?1")?
        .query_row(params![name], |_| Ok(()))
        .optional()?
        .is_some())
}

impl Store {
    /// 旧库的 derived 主键是 (kind, tree)，不含 v：口径版本不同的两个进程（还开着的旧版 serve 和新版）
    /// 用 INSERT OR REPLACE 互相覆盖对方的行，谁读都是没缓存、重算、再覆盖，没完没了。
    ///
    /// 迁移：旧表改名 `derived_legacy`，按新主键建 `derived`，只把各源最新快照的行拷过去
    /// ——旧主键下每个 (kind, tree) 只有一行，拷的量就是会话数 × kind 数；其余留在旧表里等 `gc_derived` 分批删掉。
    /// 改名是瞬间的，几个 GB 的旧表不在打开时删（DROP 要把整张表的页走一遍，会长时间拿着写锁）。
    ///
    /// 旧版二进制打开迁移后的库照常工作：它的 `CREATE TABLE IF NOT EXISTS derived` 看到表已在就什么也不做，
    /// 读按 (kind, tree, v) 查、写 `INSERT OR REPLACE INTO derived(kind, tree, v, json)` 都不依赖主键的形状，
    /// 在新主键下只会替换同一版本的那一行。它开着的连接里预编译的语句碰到改名会按新 schema 自动重编译。
    /// 它不认识 `derived_legacy`，不会碰。
    pub(super) fn migrate_derived(&self) -> Result<()> {
        if derived_key_columns(&self.db)? == 3 {
            return Ok(());
        }
        let live: HashSet<String> = self.manifest()?.latest.values().map(|r| r.tree.clone()).collect();
        let tx = Transaction::new_unchecked(&self.db, TransactionBehavior::Immediate)?;
        // 拿到写锁后再看一次：两个新版进程同时打开时，后到的那个看到的已经是迁好的
        if derived_key_columns(&tx)? != 3 {
            tx.execute_batch(
                "DROP TABLE IF EXISTS derived_legacy;
                 ALTER TABLE derived RENAME TO derived_legacy;",
            )?;
            tx.execute_batch(DERIVED_SCHEMA)?;
            tx.execute_batch(
                "CREATE TEMP TABLE IF NOT EXISTS live_trees(tree TEXT PRIMARY KEY); DELETE FROM temp.live_trees;",
            )?;
            {
                let mut ins = tx.prepare("INSERT OR IGNORE INTO temp.live_trees(tree) VALUES(?1)")?;
                for t in &live {
                    ins.execute(params![t])?;
                }
            }
            tx.execute(
                "INSERT OR IGNORE INTO derived(kind, tree, v, json)
                 SELECT kind, tree, v, json FROM derived_legacy WHERE tree IN (SELECT tree FROM temp.live_trees)",
                [],
            )?;
            tx.execute_batch("DROP TABLE temp.live_trees;")?;
        }
        tx.commit()?;
        Ok(())
    }

    /// 缓存过的派生数据（会话统计、会话头……），按 (kind, tree, v) 存；v 由调用方管，口径变了 +1 旧的就当没有。
    /// 不同版本的进程各读各写自己 v 的那一行，不互相覆盖；用不上的行由 `gc_derived` 清
    pub fn cached<T: serde::de::DeserializeOwned>(&self, kind: &str, v: u32, tree: &str) -> Result<Option<T>> {
        let json: Option<String> = self
            .db
            .prepare_cached("SELECT json FROM derived WHERE kind=?1 AND tree=?2 AND v=?3")?
            .query_row(params![kind, tree, v], |r| r.get(0))
            .optional()?;
        Ok(json.map(|j| serde_json::from_str(&j)).transpose()?)
    }

    pub fn put_cached<T: Serialize>(&self, kind: &str, v: u32, tree: &str, value: &T) -> Result<()> {
        self.db
            .prepare_cached("INSERT OR REPLACE INTO derived(kind, tree, v, json) VALUES(?1,?2,?3,?4)")?
            .execute(params![kind, tree, v, serde_json::to_string(value)?])?;
        Ok(())
    }

    /// 清掉用不上的派生缓存，返回删了多少。留下的只有：kind 在 `keep` 里、v 是那里给的当前版本、
    /// 而且 tree 在 `live` 给出的集合里的行。`live` 由调用方定：从各源的最新记录里挑出还用得上的快照的 tree
    /// （哪些源被取代了是 provider 的事，raw 层不知道）。其余的——旧口径版本、被新快照取代的 tree、
    /// 不认识的 kind——都删。迁移留下的 `derived_legacy` 整张删掉。
    ///
    /// 分批做，每批 GC_BATCH 行一个写事务，不长时间挡住 capture 和别的进程写缓存。
    /// 每批先在写锁里读出这批行，再对一遍 manifest 算最新快照：派生行总是在它的快照写进 manifest 之后才算出来的，
    /// 所以 GC 进行中新 capture 的快照的行不会被误删。
    ///
    /// 删掉的只是缓存：别的版本的进程（比如还开着的旧版 serve）下次要用时发现没有，重算再写一行，不会出错；
    /// 两个版本长期同时跑时，对方的行每次 GC 都会被删一遍、各自重算一次。
    /// 释放的页留在文件里给以后的写入复用，不还给文件系统；要缩小文件用 `vacuum`
    pub fn gc_derived(&self, keep: &[(&str, u32)], live: impl Fn(&Latest) -> HashSet<String>) -> Result<DerivedGc> {
        let mut out = DerivedGc::default();
        // 迁移留下的旧表：活着的行迁移时已经拷进新表，这里全删
        while table_exists(&self.db, "derived_legacy")? {
            let tx = Transaction::new_unchecked(&self.db, TransactionBehavior::Immediate)?;
            if !table_exists(&tx, "derived_legacy")? {
                break;
            }
            // 旧表可能是 WITHOUT ROWID 的，按旧主键删
            let n = tx.execute(
                "DELETE FROM derived_legacy WHERE (kind, tree) IN (SELECT kind, tree FROM derived_legacy LIMIT ?1)",
                params![GC_BATCH as i64],
            )?;
            if n == 0 {
                tx.execute_batch("DROP TABLE derived_legacy;")?;
            }
            tx.commit()?;
            out.legacy += n;
        }
        let mut trees: Option<(u64, HashSet<String>)> = None;
        let mut after = 0i64;
        loop {
            let tx = Transaction::new_unchecked(&self.db, TransactionBehavior::Immediate)?;
            let rows: Vec<(i64, String, i64, String)> = tx
                .prepare_cached("SELECT rowid, kind, v, tree FROM derived WHERE rowid > ?1 ORDER BY rowid LIMIT ?2")?
                .query_map(params![after, GC_BATCH as i64], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?, r.get(3)?)))?
                .collect::<rusqlite::Result<_>>()?;
            let Some(&(last, ..)) = rows.last() else { break };
            // 先读行再看 manifest（见上）；manifest 没变就不重算
            let m = self.manifest()?;
            if trees.as_ref().is_none_or(|(g, _)| *g != m.generation) {
                trees = Some((m.generation, live(&m.latest)));
            }
            let trees = &trees.as_ref().unwrap().1;
            {
                let mut del = tx.prepare_cached("DELETE FROM derived WHERE rowid=?1")?;
                for (rowid, kind, v, tree) in &rows {
                    let current = keep.iter().any(|(k, kv)| k == kind && i64::from(*kv) == *v);
                    if !(current && trees.contains(tree)) {
                        del.execute(params![rowid])?;
                        out.deleted += 1;
                    }
                }
            }
            tx.commit()?;
            out.scanned += rows.len();
            after = last;
        }
        out.kept = out.scanned - out.deleted;
        Ok(out)
    }
}
