# 0002 raw 层不依赖 canonical 层

状态：已采纳（2026-11）

## 背景

`harl-core` 分两层：raw（`hash` / `pack` / `store`：逐字节可逆的内容寻址存储）和 canonical（`event` / `normalize`：跨 harness 的事件流）。
`store` 却调用 `normalize::live`（哪些源文件被新格式取代了——这是 provider 的策略）来决定派生缓存 GC 留哪些行，
还借用 `normalize::slashed`；`normalize` 又用 `store::Record`。这是 core 里唯一的模块环。

## 决定

- `store` 不引用 `normalize`、`event`、`stats`。`normalize` 可以用 `store::Record`（上层用下层）。
- `Store::gc_derived(keep, live)` 的"哪些快照还用得上"由调用方传进来：`live: impl Fn(&Latest) -> HashSet<String>`。
  CLI 的 `derived::gc` 传 `normalize::live`。闭包仍在每批的写锁里调用，"派生行总在它的快照进 manifest 之后才写"这个不变量不受影响。
- 旧派生表的迁移（`migrate_derived`）改成拷各源最新快照的行——是 live 的超集，多拷的几行由下一次 GC 清掉。
- `store` 内部按职责分成 `store/manifest.rs`（记录、"最新"规则、解析、增量缓存、旧 manifest 迁移）和
  `store/derived.rs`（派生缓存表、迁移、GC）；`store/mod.rs` 留句柄、chunk 索引、读写快照、机器登记。

## 后果

- raw 层可以单独理解和测试；加一个 provider 不会碰到 `store`。
- "最新记录"的规则只有 `manifest::supersedes` 一处；目录布局（`raw/packs`、`index.db`、`raw/machines`）只有常量一处，同步用 `Store::machine_path_of`。
