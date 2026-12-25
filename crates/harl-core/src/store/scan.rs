//! 把源文件切成 v3 的 chunk，切完留着状态：文件只是追加时，下次只读、只算新增的字节。
//!
//! 活跃会话的文件有上百 MiB，每隔几秒追加几行；每次都整份重读、重算 hash，读的量是新内容的几千倍。
//! 接着算出来的 tree 和 blob 与整份重算逐字节一致：满块的 hash 只取决于那些行，blob 的 hasher 本来就是流式的。
//!
//! 认"是追加"只看旧结尾前的 SIG_LEN 个字节还在原处，前面的内容有没有被改过看不出来（和按 size/mtime 跳过一样的取舍）。
//! 所以接着算过的文件隔 RECHECK 还要整份读一遍核对（`Tail::due`），对不上就按改过的内容存一个新快照。

use std::borrow::Cow;
use std::collections::HashSet;
use std::time::{Duration, Instant};

use anyhow::Result;

use super::BLOCK_LINES;
use crate::hash::{Hash, hash};

/// 旧结尾前留这么多字节做比对
const SIG_LEN: usize = 4096;
/// 接着算过的文件隔这么久整份读一遍核对
pub(super) const RECHECK: Duration = Duration::from_secs(600);
/// 最多留多少个文件的状态：每个约几十 KiB，超了丢最久没用的
pub(super) const MAX_TAILS: usize = 256;

/// 切到文件末尾时的状态
#[derive(Default)]
pub(super) struct Scan {
    hasher: blake3::Hasher,
    size: u64,
    /// 完整的行数（不含末尾没换行的半行）
    lines: u32,
    /// 满块的 hash
    full: Vec<Hash>,
    /// 最后一个没满的块里完整行的 hash
    open: Vec<Hash>,
    /// 末尾没有换行的半行：下次和新字节拼起来重算
    half: Vec<u8>,
    sig: Vec<u8>,
}

/// 切完一次的结果
pub(super) struct Scanned {
    pub tree: Hash,
    pub blob: Hash,
    pub size: u64,
    pub lines: u32,
}

fn concat(hashes: &[Hash]) -> Vec<u8> {
    hashes.as_flattened().to_vec()
}

impl Scan {
    /// 接着读 `bytes`，要存的 chunk 交给 put。`stored` 里的块连同它们的行已经在库里，不用再交。
    /// 每块的行紧跟着块本身，最后是顶层——读的时候块和它的行才会落在同一个 frame
    pub fn feed(
        &mut self,
        bytes: &[u8],
        stored: &HashSet<Hash>,
        mut put: impl FnMut(Hash, &[u8]) -> Result<()>,
    ) -> Result<Scanned> {
        self.hasher.update(bytes);
        self.size += bytes.len() as u64;
        let from = bytes.len().saturating_sub(SIG_LEN);
        self.sig.extend_from_slice(&bytes[from..]);
        self.sig.drain(..self.sig.len().saturating_sub(SIG_LEN));

        // 当前块里新来的行：块满了才知道要不要存
        let mut fresh: Vec<(Hash, Cow<'_, [u8]>)> = Vec::new();
        for part in bytes.split_inclusive(|&c| c == b'\n') {
            let line: Cow<'_, [u8]> = if self.half.is_empty() {
                part.into()
            } else {
                let mut l = std::mem::take(&mut self.half);
                l.extend_from_slice(part);
                l.into()
            };
            if !line.ends_with(b"\n") {
                self.half = line.into_owned();
                break;
            }
            let h = hash(&line);
            self.open.push(h);
            self.lines += 1;
            fresh.push((h, line));
            if self.open.len() == BLOCK_LINES {
                let block = concat(&self.open);
                let bh = hash(&block);
                if !stored.contains(&bh) {
                    for (h, l) in &fresh {
                        put(*h, l)?;
                    }
                    put(bh, &block)?;
                }
                fresh.clear();
                self.open.clear();
                self.full.push(bh);
            }
        }

        // 没满的块和半行只进这次的快照，状态里仍是没满
        for (h, l) in &fresh {
            put(*h, l)?;
        }
        let mut last = self.open.clone();
        if !self.half.is_empty() {
            let h = hash(&self.half);
            put(h, &self.half)?;
            last.push(h);
        }
        let mut root = self.full.clone();
        if !last.is_empty() {
            let block = concat(&last);
            let bh = hash(&block);
            put(bh, &block)?;
            root.push(bh);
        }
        let root = concat(&root);
        let tree = hash(&root);
        put(tree, &root)?;
        Ok(Scanned {
            tree,
            blob: *self.hasher.finalize().as_bytes(),
            size: self.size,
            lines: self.lines + u32::from(!self.half.is_empty()),
        })
    }

    pub fn size(&self) -> u64 {
        self.size
    }

    /// 从哪个字节开始读：新内容前面带上 `sig` 那一段
    pub fn read_from(&self) -> u64 {
        self.size - self.sig.len() as u64
    }

    /// 从 `read_from` 读到的字节里新增的部分；旧结尾对不上（文件被重写、变短）给 None
    pub fn appended<'b>(&self, bytes: &'b [u8]) -> Option<&'b [u8]> {
        bytes.strip_prefix(self.sig.as_slice())
    }
}

/// 一个源文件上次存完时的状态，留在进程里
pub(super) struct Tail {
    pub scan: Scan,
    /// 对应哪个快照：别的进程存过更新的就作废
    pub tree: String,
    /// 上次整份读之后接着算过：到这个时间要整份核对
    pub recheck_at: Option<Instant>,
    pub used: Instant,
}

impl Tail {
    pub fn due(&self) -> bool {
        self.recheck_at.is_some_and(|t| t <= Instant::now())
    }
}
