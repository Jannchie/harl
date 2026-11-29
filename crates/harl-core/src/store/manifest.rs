//! manifest：事实来源。每台机器一份只追加的 JSONL，一行一条 `Record`。
//! 这里管记录的形状、"最新"的规则、逐行解析（坏行和太新的行跳过）、进程内的增量解析缓存（`Manifests`）、
//! 追加写，以及旧的单文件 manifest 的迁移。

use std::collections::hash_map::Entry;
use std::collections::{BTreeMap, HashMap, HashSet};
use std::fs::{self, OpenOptions};
use std::io::{BufRead, BufReader, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::SystemTime;

use anyhow::{Context, Result};
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use super::{is_machine_id, write_atomic};
use crate::hash::{Hash, unhex};

pub(super) const MANIFEST_VERSION: u32 = 3;

/// manifest 的一行
#[derive(Serialize, Deserialize, Clone, Debug)]
pub struct Record {
    /// 记录格式版本，同时决定 tree 的编码（见模块注释）
    pub v: u32,
    pub provider: String,
    pub machine: String,
    pub source: String,
    /// tree 对象的 hash：v3 是块 hash 列表（每块是 ≤ BLOCK_LINES 个行 hash），v≤2 是平铺的行 hash 列表
    pub tree: String,
    /// 整个文件的 blake3，check 时的比对目标
    pub blob: String,
    pub size: u64,
    /// 源文件在磁盘上的大小，和 `size` 不同时才有（压缩文件）
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub file_size: Option<u64>,
    pub lines: u32,
    pub mtime: DateTime<Utc>,
    pub captured_at: DateTime<Utc>,
}

impl Record {
    /// tree 是旧的平铺编码（v≤2：一个 chunk 装全部行 hash），而不是块 hash 列表
    pub(crate) fn flat_tree(&self) -> bool {
        self.v <= 2
    }
}

/// 每个 (machine, source) 的最新记录
pub type Latest = BTreeMap<(String, String), Record>;

/// 早期（v2）在 Windows 上记的 source 是 `C:\…` 写法，现在的 source_key 统一成 `/`。
/// 读的时候折成一样，否则同一个文件新旧两种写法会被当成两个源、会话重复计算。
/// 只动带盘符的路径：Linux 的文件名里 `\` 是合法字符
pub(super) fn legacy_source(s: String) -> String {
    let b = s.as_bytes();
    if b.len() > 2 && b[0].is_ascii_alphabetic() && b[1] == b':' { s.replace('\\', "/") } else { s }
}

/// "最新"的规则，只此一处：按 captured_at 取最新，而不是按行序——manifest 是集合，拼接、合并别的机器的记录都不改变结果；
/// 时间相同的后到的赢
pub(super) fn supersedes(new: &Record, old: &Record) -> bool {
    old.captured_at <= new.captured_at
}

/// 每个 (machine, source) 的最新记录。只克隆胜出的那些：几十万条记录里每个源只留一条
pub(super) fn latest_of<'a>(records: impl Iterator<Item = &'a Record>) -> Latest {
    let mut m: HashMap<(&str, &str), &Record> = HashMap::new();
    for r in records {
        match m.entry((&r.machine, &r.source)) {
            Entry::Occupied(mut e) => {
                if supersedes(r, e.get()) {
                    e.insert(r);
                }
            }
            Entry::Vacant(e) => {
                e.insert(r);
            }
        }
    }
    m.into_iter().map(|((machine, source), r)| ((machine.to_string(), source.to_string()), r.clone())).collect()
}

pub(super) const MANIFEST_DIR: &str = "raw/manifest";
/// 按机器分文件之前的单个 manifest；打开存储时拆进 MANIFEST_DIR
pub(super) const LEGACY_MANIFEST: &str = "raw/manifest.jsonl";

pub(super) fn manifest_path(root: &Path, machine: &str) -> PathBuf {
    root.join(MANIFEST_DIR).join(format!("{machine}.jsonl"))
}

/// MANIFEST_DIR 下每台机器的 manifest，按文件名排序
pub(super) fn manifest_files(root: &Path) -> Result<Vec<PathBuf>> {
    let Ok(dir) = fs::read_dir(root.join(MANIFEST_DIR)) else { return Ok(Vec::new()) };
    let mut out: Vec<PathBuf> = dir
        .filter_map(Result::ok)
        .map(|e| e.path())
        .filter(|p| {
            p.file_stem().and_then(|s| s.to_str()).is_some_and(is_machine_id)
                && p.extension().is_some_and(|x| x == "jsonl")
        })
        .collect();
    out.sort();
    Ok(out)
}

/// 逐行解析一份 manifest，追加到 out。文件不存在就是空。
/// 坏行（半行、非 JSON）和版本比本程序新的行都 warning 跳过，不让一行毁掉整个 manifest
pub(super) fn read_manifest(path: &Path, out: &mut Vec<Record>) -> Result<()> {
    let Ok(file) = fs::File::open(path) else { return Ok(()) };
    let name = path.file_name().unwrap_or_default().to_string_lossy();
    for (i, line) in BufReader::new(file).split(b'\n').enumerate() {
        let line = line.with_context(|| format!("read {name}"))?;
        out.extend(parse_line(&name, i + 1, &line, true));
    }
    Ok(())
}

/// manifest 的一行（不含 `\n`）。空白行是 None；坏行和版本太新的行也是 None，warn 为真时 warning
pub(super) fn parse_line(name: &str, line_no: usize, line: &[u8], warn: bool) -> Option<Record> {
    if line.iter().all(u8::is_ascii_whitespace) {
        return None;
    }
    match serde_json::from_slice::<Record>(line) {
        Ok(rec) if rec.v > MANIFEST_VERSION => {
            if warn {
                eprintln!(
                    "warning: {name} line {line_no} is v{}, but this build only reads up to v{MANIFEST_VERSION}; skipped",
                    rec.v
                );
            }
            None
        }
        Ok(mut rec) => {
            rec.source = legacy_source(rec.source);
            Some(rec)
        }
        Err(_) => {
            if warn {
                eprintln!("warning: {name} line {line_no} is corrupt; skipped");
            }
            None
        }
    }
}

/// 进程内解析好的全部 manifest。manifest 只追加，所以每份文件记住解析到了哪个字节，
/// 下次只读新增的部分（几十 MiB 的 manifest 每次全量解析要一秒左右）。
/// 文件大小、修改时间都没变就不打开；变短了或者偏移前的字节对不上（被整份重写过）就从头读
#[derive(Default)]
pub(super) struct Manifests {
    /// 和 `manifest_files` 同序
    pub(super) files: Vec<ManifestFile>,
    /// 所有文件按序拼起来的 `latest_of`
    pub(super) latest: Arc<Latest>,
    /// tree → 按序第一条引用它的记录（文件下标, 记录下标）
    pub(super) by_tree: HashMap<Hash, (usize, usize)>,
    /// 内容每变一次 +1
    pub(super) generation: u64,
}

/// 偏移前留这么多字节做比对，认出文件被重写
pub(super) const SIG_LEN: usize = 64;

pub(super) struct ManifestFile {
    pub(super) path: PathBuf,
    /// 上次实际读到的字节数，和读之前的修改时间
    pub(super) len: u64,
    pub(super) mtime: Option<SystemTime>,
    /// 已经解析到的位置，总在某个 `\n` 之后
    pub(super) off: u64,
    /// off 之前有多少行（warning 里的行号）
    pub(super) lines: usize,
    /// off 之前的最后至多 SIG_LEN 个字节
    pub(super) sig: Vec<u8>,
    pub(super) records: Vec<Record>,
    /// records 的前这么多条来自完整的行；之后至多一条是末尾还没写换行的那段解析出来的，下次重读
    pub(super) complete: usize,
}

impl ManifestFile {
    pub(super) fn new(path: PathBuf) -> Self {
        Self { path, len: 0, mtime: None, off: 0, lines: 0, sig: Vec::new(), records: Vec::new(), complete: 0 }
    }

    /// 读新增的字节。返回 true 表示已有的记录变了（被重写、末尾那段要重读），而不只是在后面追加
    pub(super) fn update(&mut self, mtime: Option<SystemTime>) -> Result<bool> {
        let mut reset = self.records.len() > self.complete;
        self.records.truncate(self.complete);
        let Ok(mut file) = fs::File::open(&self.path) else {
            // 列完目录之后被删了：当空的
            reset |= !self.records.is_empty();
            *self = Self { mtime, ..Self::new(std::mem::take(&mut self.path)) };
            return Ok(reset);
        };
        let len = file.metadata()?.len();
        if self.off > 0 {
            let mut sig = vec![0u8; self.sig.len()];
            let same = len >= self.off
                && file.seek(SeekFrom::Start(self.off - sig.len() as u64)).is_ok()
                && file.read_exact(&mut sig).is_ok()
                && sig == self.sig;
            if !same {
                reset = true;
                *self = Self::new(std::mem::take(&mut self.path));
            }
        }
        let name = self.path.file_name().unwrap_or_default().to_string_lossy().into_owned();
        file.seek(SeekFrom::Start(self.off))?;
        let mut buf = Vec::new();
        file.read_to_end(&mut buf).with_context(|| format!("read {name}"))?;
        let end = buf.iter().rposition(|&b| b == b'\n').map_or(0, |i| i + 1);
        for line in buf[..end].split_inclusive(|&b| b == b'\n') {
            self.lines += 1;
            self.records.extend(parse_line(&name, self.lines, &line[..line.len() - 1], true));
        }
        self.complete = self.records.len();
        if end > 0 {
            let keep = SIG_LEN.saturating_sub(end).min(self.sig.len());
            let mut sig = self.sig[self.sig.len() - keep..].to_vec();
            sig.extend_from_slice(&buf[end.saturating_sub(SIG_LEN)..end]);
            self.sig = sig;
        }
        self.off += end as u64;
        // 末尾没有换行的那段可能正写到一半：先不报坏行，等它写完整了再说
        self.records.extend(parse_line(&name, self.lines + 1, &buf[end..], false));
        self.len = self.off + (buf.len() - end) as u64;
        self.mtime = mtime;
        Ok(reset)
    }
}

impl Manifests {
    pub(super) fn refresh(&mut self, root: &Path) -> Result<()> {
        let paths = manifest_files(root)?;
        let mut rebuild = paths.len() != self.files.len() || paths.iter().zip(&self.files).any(|(p, f)| *p != f.path);
        if rebuild {
            // 文件集合变了（同步来了新机器……）：还在的文件接着用已经解析的
            let mut old: HashMap<PathBuf, ManifestFile> = self.files.drain(..).map(|f| (f.path.clone(), f)).collect();
            self.files = paths.into_iter().map(|p| old.remove(&p).unwrap_or_else(|| ManifestFile::new(p))).collect();
        }
        let mut changed = rebuild;
        // 只有最后一份文件在末尾追加了记录时，latest / by_tree 增量更新：顺序和从头算一样
        let mut appended = None;
        let last = self.files.len().saturating_sub(1);
        for (i, f) in self.files.iter_mut().enumerate() {
            let meta = fs::metadata(&f.path).ok();
            let (len, mtime) = meta.map_or((0, None), |m| (m.len(), m.modified().ok()));
            if len == f.len && mtime == f.mtime {
                continue;
            }
            let before = f.records.len();
            let reset = f.update(mtime)?;
            if !reset && f.records.len() == before {
                continue;
            }
            changed = true;
            if reset || i != last {
                rebuild = true;
            } else {
                appended = Some(before);
            }
        }
        if !changed {
            return Ok(());
        }
        self.generation += 1;
        if rebuild {
            self.latest = Arc::new(latest_of(self.files.iter().flat_map(|f| &f.records)));
            self.by_tree.clear();
            for (i, f) in self.files.iter().enumerate() {
                for (j, r) in f.records.iter().enumerate() {
                    if let Ok(h) = unhex(&r.tree) {
                        self.by_tree.entry(h).or_insert((i, j));
                    }
                }
            }
        } else if let Some(from) = appended {
            let latest = Arc::make_mut(&mut self.latest);
            for (j, r) in self.files[last].records.iter().enumerate().skip(from) {
                let k = (r.machine.clone(), r.source.clone());
                if latest.get(&k).is_none_or(|p| supersedes(r, p)) {
                    latest.insert(k, r.clone());
                }
                if let Ok(h) = unhex(&r.tree) {
                    self.by_tree.entry(h).or_insert((last, j));
                }
            }
        }
        Ok(())
    }
}

/// 追加到一份 manifest
pub(super) fn append_records(path: &Path, recs: &[Record]) -> Result<()> {
    if recs.is_empty() {
        return Ok(());
    }
    fs::create_dir_all(path.parent().context("manifest path has no parent directory")?)?;
    let mut file = OpenOptions::new().create(true).append(true).read(true).open(path)?;
    // 上次崩溃可能留下没写完的半行；先补个换行隔开，别让新记录接在它后面一起坏掉
    let len = file.metadata()?.len();
    if len > 0 {
        let mut last = [0u8; 1];
        file.seek(SeekFrom::Start(len - 1))?;
        file.read_exact(&mut last)?;
        if last != *b"\n" {
            file.write_all(b"\n")?;
        }
    }
    // 整批一次 write：进程被杀不会留半行（掉电仍可能，靠上面的补换行和 read_manifest 的容错兜底）
    let mut buf = Vec::new();
    for rec in recs {
        serde_json::to_writer(&mut buf, rec)?;
        buf.push(b'\n');
    }
    file.write_all(&buf)?;
    file.sync_all()?;
    Ok(())
}

/// 旧的单文件 manifest 按机器拆进 MANIFEST_DIR，然后改名留底。
/// 每台机器的目标文件 = 已有内容 + 旧文件里属于它的行（按行去重），整份重写：中途崩溃再跑一遍结果一样
pub(super) fn migrate_legacy_manifest(root: &Path) -> Result<()> {
    let legacy = root.join(LEGACY_MANIFEST);
    if !legacy.is_file() {
        return Ok(());
    }
    let mut old = Vec::new();
    read_manifest(&legacy, &mut old)?;
    let mut by_machine: BTreeMap<String, Vec<Record>> = BTreeMap::new();
    for rec in old {
        by_machine.entry(rec.machine.clone()).or_default().push(rec);
    }
    for (machine, recs) in by_machine {
        if !is_machine_id(&machine) {
            eprintln!(
                "warning: invalid machine id {machine:?} in manifest; {} records not migrated (old file kept)",
                recs.len()
            );
            continue;
        }
        let path = manifest_path(root, &machine);
        let mut merged = Vec::new();
        read_manifest(&path, &mut merged)?;
        merged.extend(recs);
        let mut seen = HashSet::new();
        let mut buf = Vec::new();
        for rec in &merged {
            let line = serde_json::to_vec(rec)?;
            if seen.insert(line.clone()) {
                buf.extend_from_slice(&line);
                buf.push(b'\n');
            }
        }
        write_atomic(&path, &buf)?;
    }
    fs::rename(&legacy, root.join(format!("{LEGACY_MANIFEST}.migrated"))).context("rename old manifest")?;
    Ok(())
}
