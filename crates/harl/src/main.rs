//! harl CLI：capture / 查看 / 校验，以及 `serve` 起本地 web。

mod api;
mod capture;
mod cloud;
mod common;
mod config;
mod daemon;
mod derived;
mod events;
mod head;
mod i18n;
mod mcp;
mod pricing;
mod repo;
mod search;
mod serve;
mod service;
mod summary;
mod sync;
mod term;
#[cfg(test)]
mod testkit;
mod update;

use std::collections::{BTreeMap, BTreeSet};
use std::io::{BufWriter, Write};
use std::path::PathBuf;

use anyhow::{Context, Result, bail};
use clap::{CommandFactory, FromArgMatches, Parser, Subcommand};
use rust_i18n::t;

use harl_core::normalize::{self, import::is_imported};
use harl_core::stats::ModelAgg;
use harl_core::store::{Record, Store, Verified};

use term::{human_bytes, human_count, warn};

rust_i18n::i18n!("locales", fallback = "en");

#[derive(Parser)]
// 帮助文字不写在这里：全部来自 locales/cli.toml，由 localize 按当前语言套上（cli_help_localized 测试保证每项都有）
#[command(name = "harl", version)]
struct Cli {
    // 数据目录（默认 $HARL_DATA_DIR 或 ~/.harl）
    #[arg(long, global = true, env = common::DATA_DIR_ENV)]
    data_dir: Option<PathBuf>,
    #[command(subcommand)]
    cmd: Cmd,
}

#[derive(Subcommand)]
enum Cmd {
    // 把会话文件快照进 raw 存储
    Capture {
        // 扫描根目录，可重复；默认是各 provider 的标准位置
        #[arg(long = "root")]
        roots: Vec<PathBuf>,
    },
    // 导入只有统计的会话（一行 JSON 一个，格式见 docs/import.md）
    Import {
        file: PathBuf,
    },
    // 列出每个源文件的最新快照
    Ls,
    // 存储总览
    Status,
    // 验证每个快照能逐字节还原（默认只查最新快照）
    Check {
        // 查 manifest 里的每一条记录，而不只是最新的
        #[arg(long)]
        all: bool,
    },
    // 还原一个快照到 stdout（参数是 tree hash，或源文件路径）
    Cat {
        what: String,
    },
    // 从 packs 重建 index.db
    Reindex,
    // 清掉 index.db 里用不上的派生缓存（旧口径版本、被新快照取代的会话）
    Gc {
        // 之后再 VACUUM，把空出来的空间还给文件系统（慢，临时要再占一份库大小的磁盘）
        #[arg(long)]
        vacuum: bool,
    },
    // 把一个会话归一化成 canonical 事件流（NDJSON）。参数匹配源文件路径的任意子串
    Events {
        needle: String,
    },
    // 只采集不起 UI：监听会话目录、增量 capture，配了远端就定时推上去。装在需要采集的远程机器上
    Agent {
        // 监听并 capture 的根目录，可重复；默认是各 provider 的标准位置
        #[arg(long = "root")]
        roots: Vec<PathBuf>,
    },
    // 和 config.toml 里配置的远端同步一次（推本机的数据，拉别的机器的数据）
    Sync {
        // 只推，不拉
        #[arg(long, conflicts_with = "pull_only")]
        push_only: bool,
        // 只拉，不推
        #[arg(long)]
        pull_only: bool,
    },
    // 检查并安装新版本（GitHub Releases）
    Update {
        // 只检查，不安装
        #[arg(long)]
        check: bool,
    },
    // harl cloud：云服务的账号和统计上传
    Cloud {
        #[command(subcommand)]
        action: CloudCmd,
    },
    // 开机自启：登录后在后台运行 harl serve（或 agent），挂了自动拉起
    Service {
        #[command(subcommand)]
        action: ServiceCmd,
    },
    // MCP 服务器，走 stdio：给只支持 stdio 的客户端（HTTP 的在 harl serve 的 /mcp）
    Mcp,
    // 起本地 HTTP，在浏览器里看会话
    Serve {
        #[arg(long, default_value = "127.0.0.1")]
        host: String,
        #[arg(long, default_value_t = 7461)]
        port: u16,
        // 启动后打开浏览器
        #[arg(long)]
        open: bool,
        // 不在后台 capture（默认启动时先 capture 一次，之后监听会话目录，有变化就增量 capture）
        #[arg(long)]
        no_watch: bool,
        // 监听并 capture 的根目录，可重复；默认是各 provider 的标准位置
        #[arg(long = "root")]
        roots: Vec<PathBuf>,
    },
}

#[derive(Subcommand)]
enum CloudCmd {
    // 把这台机器登录到 harl cloud：在浏览器里确认一次
    Login {
        // 只打印网址，不去打开浏览器
        #[arg(long)]
        no_browser: bool,
    },
    // 吊销这台机器的令牌并删除本地凭据
    Logout,
    // 现在就上传一轮（平时由 serve / agent 在后台做）
    Upload,
    // 看登录后会上传什么：只读本地数据，不联网
    Preview {
        // 原样打印请求体（JSON），而不是摘要
        #[arg(long)]
        json: bool,
    },
    // 选哪些项目带着名字上传（config.toml 的 [[cloud.projects]]）；没选的项目只进总数
    Project {
        #[command(subcommand)]
        action: ProjectCmd,
    },
}

#[derive(Subcommand)]
enum ProjectCmd {
    // 列出选了的项目和它们的仓库、目录
    List,
    // 把当前仓库（或给的目录）加进项目，没有这个项目就新建
    Add {
        // 云端显示的名字，默认是仓库名
        name: Option<String>,
        // 加这个目录，而不是仓库
        path: Option<String>,
        // 加这个仓库（远端地址），默认是当前目录所在的仓库
        #[arg(long, conflicts_with = "path")]
        repo: Option<String>,
    },
    // 去掉一个项目，或者只去掉它的一个目录
    Remove {
        name: String,
        // 只去掉这个目录；不给就去掉整个项目
        path: Option<String>,
    },
}

#[derive(Subcommand)]
enum ServiceCmd {
    // 安装并立即启动
    Install {
        // 后台跑 harl agent（只采集、不起 UI），而不是 harl serve
        #[arg(long)]
        agent: bool,
        // serve 的端口
        #[arg(long, conflicts_with = "agent")]
        port: Option<u16>,
    },
    // 停止并移除开机自启
    Uninstall,
    Start,
    Stop,
    // 停下再起来：换了配置、或者想让后台的 serve 马上用上新装的二进制
    Restart,
    // 是否已安装、是否在运行、日志在哪
    Status,
}

/// 按当前语言套上 clap 的帮助文字（key 见 locales/cli.toml）：子命令说明是 `<路径>.about`，参数是 `<路径>.<参数 id>`，
/// 全局参数是 `cli.<参数 id>`，clap 自带的 help / version 参数和 help 子命令用 `cli.builtin.*`。
/// 在 build 之后做，这时自带参数已经加上、全局参数也已传到各子命令
fn localize(cmd: clap::Command, path: &str) -> clap::Command {
    let help_cmd = cmd.get_name() == "help" && path != "cli";
    let about = if help_cmd { t!("cli.builtin.help_cmd") } else { t!(format!("{path}.about")) };
    let usage = cmd.get_styles().get_usage();
    let template = format!(
        "{{before-help}}{{about-with-newline}}
{}{}{} {{usage}}

{{all-args}}{{after-help}}",
        usage.render(),
        t!("cli.heading.usage"),
        usage.render_reset()
    );
    cmd.about(about.into_owned())
        .help_template(template)
        .subcommand_help_heading(t!("cli.heading.commands").into_owned())
        .mut_args(|a| {
            let key = match a.get_id().as_str() {
                "help" => "cli.builtin.help".to_string(),
                "version" => "cli.builtin.version".to_string(),
                _ if help_cmd => "cli.builtin.help_cmd_arg".to_string(),
                id if a.is_global_set() => format!("cli.{id}"),
                id => format!("{path}.{id}"),
            };
            let heading = if a.is_positional() { t!("cli.heading.arguments") } else { t!("cli.heading.options") };
            a.help(t!(&key).into_owned()).help_heading(heading.into_owned())
        })
        .mut_subcommands(|s| {
            // help 子命令底下是一份镜像的子命令树（`harl help service install`），用真实命令的 key
            let base = if help_cmd { path.strip_suffix(".help").unwrap_or(path) } else { path };
            let sub_path = format!("{base}.{}", s.get_name());
            localize(s, &sub_path)
        })
}

/// 已经按当前语言换好帮助文字的 clap 命令
fn command() -> clap::Command {
    let mut cmd = Cli::command();
    cmd.build();
    localize(cmd, "cli")
}

fn ls(store: &Store) -> Result<()> {
    let latest = store.latest()?;
    for rec in latest.values() {
        println!(
            "{:>9} {:>6}  {}  {:<12} {}",
            human_bytes(rec.size),
            rec.lines,
            rec.captured_at.format("%Y-%m-%d %H:%M"),
            rec.provider,
            rec.source
        );
    }
    println!("{} sources", latest.len());
    Ok(())
}

/// `harl cloud login`：打印确认用的网址和码，等用户在浏览器里点允许
fn cloud_login(store: &Store, url: &str, no_browser: bool) -> Result<()> {
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
    let show = |code: &cloud::DeviceCode| {
        println!("{}", t!("cloud.visit"));
        println!("  {}", code.verification_uri_complete);
        println!("{}", t!("cloud.code", code = code.user_code, minutes = code.expires_in / 60));
        if !no_browser {
            // 不等它退出：没有图形界面的机器上可能拉起一个占着终端的文本浏览器
            let _ = open::that_detached(&code.verification_uri_complete);
        }
    };
    let cred = rt.block_on(cloud::login(store.root(), url, store.machine(), show))?;
    println!("{}", t!("cloud.logged_in", url = cred.url, user = cred.username, machine = cred.machine.name));
    println!("{}", t!("cloud.upload_notice"));
    Ok(())
}

/// `harl cloud upload`：现在就推一轮。和后台循环是同一个函数，只是不等那五分钟
fn cloud_upload(store: &Store, config: &config::CloudConfig) -> Result<()> {
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
    if cloud::credentials(store.root())?.is_none() {
        println!("{}", t!("cloud.not_logged_in"));
        return Ok(());
    }
    let projects = daemon::chosen_projects(store.root(), config);
    if let Some(outcome) = rt.block_on(cloud::upload(store.root(), &derived::snapshots(store)?, &projects))? {
        println!("{outcome}");
    }
    Ok(())
}

/// `harl cloud project add / remove` 的目录参数，整理成写进配置的样子：`/` 分隔、不带结尾斜杠，大小写不动
/// （比对时不分大小写）。不给就是当前目录，相对路径按当前目录补全。
/// 已经是绝对路径的原样留着，包括另一种系统的写法（Windows 上的 `/home/me/x`、Linux 上的 `E:/x`）：
/// 从别的机器拉下来的会话，目录是那台机器上的
fn project_dir(arg: Option<&str>) -> Result<String> {
    let slashed = |p: &std::path::Path| normalize::slashed(&p.to_string_lossy());
    let dir = match arg.map(normalize::slashed) {
        None => slashed(&std::env::current_dir()?),
        Some(p) if p.starts_with('/') || matches!(p.as_bytes(), [d, b':', b'/', ..] if d.is_ascii_alphabetic()) => p,
        Some(p) => slashed(&std::path::absolute(&p)?),
    };
    // 根目录去掉结尾斜杠就空了，留一个
    let trimmed = dir.trim_end_matches('/');
    Ok(if trimmed.is_empty() { "/".to_string() } else { trimmed.to_string() })
}

/// 一个项目认的是什么，给人看：仓库地址和目录
fn project_scope(p: &config::ProjectConfig) -> String {
    p.repo.iter().chain(&p.paths).cloned().collect::<Vec<_>>().join(", ")
}

/// `harl cloud project …`：改 config.toml 里选了要带着名字上传的项目。改完打印这个项目现在的样子；
/// 后台在跑的 serve / agent 下一轮上传时就按新的来，不用重启
fn cloud_project(data_dir: &std::path::Path, config: &config::CloudConfig, action: &ProjectCmd) -> Result<()> {
    let show = |p: &config::ProjectConfig| println!("{}", t!("cloud.project", name = p.name, what = project_scope(p)));
    match action {
        ProjectCmd::List if config.projects.is_empty() => println!("{}", t!("cloud.no_projects")),
        ProjectCmd::List => {
            let rows: Vec<Vec<String>> = config
                .projects
                .iter()
                .map(|p| vec![p.name.clone(), p.repo.clone().unwrap_or_default(), p.paths.join(", ")])
                .collect();
            print_table(3, &["project", "repo (stays local)", "paths (stay local)"], &rows);
        }
        ProjectCmd::Add { name, path, repo } => {
            // 给了目录就加目录；不然加仓库：给了地址用它，没给就是当前目录所在的仓库
            let added = match (path, repo) {
                (Some(path), _) => {
                    let name = name.as_deref().context(t!("cloud.project_not_repo", dir = path))?;
                    config::add_project(data_dir, name, config::Target::Dir(&project_dir(Some(path))?))?
                }
                (None, given) => {
                    let found = match given {
                        Some(url) => {
                            Some(repo::normalize(url).with_context(|| t!("cloud.project_bad_repo", repo = url))?)
                        }
                        None => repo::origin_of(&std::env::current_dir()?),
                    };
                    match (found, name) {
                        (Some(r), name) => {
                            let name = name.as_deref().unwrap_or(repo::name_of(&r));
                            config::add_project(data_dir, name, config::Target::Repo(&r))?
                        }
                        // 不在仓库里：给了名字就退回到加当前目录
                        (None, Some(name)) => {
                            config::add_project(data_dir, name, config::Target::Dir(&project_dir(None)?))?
                        }
                        (None, None) => bail!(t!("cloud.project_not_repo", dir = project_dir(None)?)),
                    }
                }
            };
            show(&added);
        }
        ProjectCmd::Remove { name, path } => {
            let dir = path.as_deref().map(|p| project_dir(Some(p))).transpose()?;
            match config::remove_project(data_dir, name, dir.as_deref())? {
                Some(left) => show(&left),
                None => {
                    // 名字不分大小写，报的时候用配置里的写法
                    let was = config.projects.iter().find(|p| p.name.eq_ignore_ascii_case(name));
                    println!("{}", t!("cloud.project_removed", name = was.map_or(name, |p| &p.name)));
                }
            }
        }
    }
    Ok(())
}

fn cloud_logout(store: &Store) -> Result<()> {
    let rt = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
    let Some(out) = rt.block_on(cloud::logout(store.root()))? else {
        println!("{}", t!("cloud.not_logged_in"));
        return Ok(());
    };
    println!("{}", t!("cloud.logged_out", url = out.was.url, user = out.was.username));
    if let Some(e) = out.revoke_error {
        warn(t!("cloud.revoke_failed", url = out.was.url, err = format!("{e:#}")));
    }
    Ok(())
}

fn status(store: &Store) -> Result<()> {
    let s = api::status(store)?;
    println!("data dir   {}", s.data_dir);
    let host = s.machines.get(&s.machine).map(String::as_str).unwrap_or("?");
    println!("machine    {}  ({host})", s.machine);
    if s.machines.len() > 1 {
        println!("machines   {}", s.machines.values().map(String::as_str).collect::<Vec<_>>().join(", "));
    }
    println!("sources    {}   ({} records)", s.sources, s.records);
    println!("logical    {}   (latest snapshots)", human_bytes(s.logical_bytes));
    println!("packs      {}   {}   {} chunks", s.packs, human_bytes(s.pack_bytes), s.chunks);
    println!("index.db   {}", human_bytes(s.index_bytes));
    if let Some(ratio) = s.pack_ratio {
        println!("ratio      {:.1}%  (packs / logical)", ratio * 100.0);
    }
    if let Some(c) = cloud::credentials(store.root())? {
        println!("cloud      {} @ {}  ({})", c.username, c.url, c.machine.name);
    }
    Ok(())
}

fn check(store: &Store, all: bool) -> Result<()> {
    let records: Vec<Record> = if all { store.records()? } else { store.latest()?.into_values().collect() };
    let mut reader = store.reader();
    let (mut ok, mut bad) = (0usize, 0usize);
    for rec in &records {
        match reader.verify(rec) {
            Ok(Verified::Ok) => ok += 1,
            Ok(Verified::Mismatch { got_len }) => {
                bad += 1;
                eprintln!("MISMATCH {}  got {got_len} bytes, want {}", rec.source, rec.size);
            }
            Err(e) => {
                bad += 1;
                eprintln!("ERROR    {}  {e}", rec.source);
            }
        }
    }
    println!("{} snapshots checked: {ok} ok, {bad} bad", records.len());
    if bad > 0 {
        std::process::exit(1);
    }
    Ok(())
}

/// 按路径子串找唯一一个最新快照
fn find_one(store: &Store, needle: &str) -> Result<Record> {
    let latest = store.latest()?;
    let hits: Vec<&Record> = latest.values().filter(|r| r.source.contains(needle)).collect();
    match hits.as_slice() {
        [one] => Ok((*one).clone()),
        [] => bail!(t!("main.no_match", needle = needle : {:?})),
        many => bail!(
            "{}\n{}",
            t!(
                "main.many_matches",
                needle = needle : {:?},
                n = many.len()
            ),
            many.iter().map(|r| format!("  {}", r.source)).collect::<Vec<_>>().join("\n")
        ),
    }
}

fn cat(store: &Store, what: &str) -> Result<()> {
    // 64 位 hex 当 tree hash；tree 的编码由记录版本决定，所以也得先找到引用它的记录（哪台机器的都行）
    let rec = if harl_core::store::is_tree_hash(what) {
        store.record_by_tree(what)?.with_context(|| t!("main.no_tree_record", tree = what))?
    } else {
        find_one(store, what)?
    };
    let bytes = store.reader().reconstruct(&rec)?;
    std::io::stdout().lock().write_all(&bytes)?;
    Ok(())
}

fn print_events(store: &Store, needle: &str) -> Result<()> {
    let rec = find_one(store, needle)?;
    let mut out = BufWriter::new(std::io::stdout().lock());
    events::each(store, &rec, |ev| {
        serde_json::to_writer(&mut out, &ev)?;
        out.write_all(b"\n")?;
        Ok(())
    })?;
    out.flush()?;
    Ok(())
}

/// 派生缓存 GC（见 `Store::gc_derived`）。分批删，serve 开着也能跑；--vacuum 再把空闲页还给文件系统
fn gc(store: &Store, vacuum: bool) -> Result<()> {
    let gc = derived::gc(store)?;
    let (_, free) = store.db_space()?;
    println!("{}", t!("main.gc_done", removed = gc.deleted + gc.legacy, kept = gc.kept, free = human_bytes(free)));
    if vacuum {
        let before = store.stats()?.index_bytes;
        store.vacuum()?;
        let after = store.stats()?.index_bytes;
        println!("{}", t!("main.gc_vacuumed", before = human_bytes(before), after = human_bytes(after)));
    } else if free > 0 {
        println!("{}", t!("main.gc_vacuum_hint"));
    }
    Ok(())
}

/// 前 `text` 列左对齐，其余（数字）右对齐；列宽按内容定
fn print_table(text: usize, head: &[&str], rows: &[Vec<String>]) {
    let width = |i: usize| rows.iter().map(|r| r[i].chars().count()).chain([head[i].len()]).max().unwrap_or(0);
    let widths: Vec<usize> = (0..head.len()).map(width).collect();
    let line = |cells: Vec<&str>| {
        let cols = cells.iter().zip(&widths).enumerate();
        let cols = cols.map(|(i, (c, w))| if i < text { format!("{c:<w$}") } else { format!("{c:>w$}") });
        println!("{}", cols.collect::<Vec<_>>().join("  ").trim_end());
    };
    line(head.to_vec());
    for r in rows {
        line(r.iter().map(String::as_str).collect());
    }
}

/// `harl cloud preview`：登录后会上传什么（`cloud::rollup`）。--json 是原样的请求体，否则按机器、按模型各列一张摘要，
/// 配置里选了项目的话再按项目列一张
fn cloud_preview(store: &Store, config: &config::CloudConfig, json: bool) -> Result<()> {
    let up = cloud::rollup(&derived::snapshots(store)?, &daemon::chosen_projects(store.root(), config));
    if json {
        let mut out = BufWriter::new(std::io::stdout().lock());
        serde_json::to_writer_pretty(&mut out, &up)?;
        out.write_all(b"\n")?;
        out.flush()?;
        return Ok(());
    }
    let hours: BTreeSet<_> = up.activity.iter().map(|a| (&a.machine, a.hour)).collect();
    let span = (up.activity.iter().map(|a| a.hour).min(), up.activity.iter().map(|a| a.hour).max());
    let (Some(first), Some(last)) = span else {
        println!("{}", t!("main.cloud_empty"));
        return Ok(());
    };
    println!("schema   {}  (stats v{})", up.schema, up.stats_v);
    let fmt = "%Y-%m-%d %H:00";
    println!("hours    {}  ({} .. {} UTC)", hours.len(), first.format(fmt), last.format(fmt));
    print!("rows     {} usage + {} activity", up.usage.len(), up.activity.len());
    if !config.projects.is_empty() {
        print!(", by project {} usage + {} activity", up.project_usage.len(), up.project_activity.len());
    }
    println!();

    // 每台机器：会话、turn、工具调用、墙钟时间、tokens
    let mut machines: BTreeMap<&str, (cloud::Activity, u64)> = BTreeMap::new();
    for a in &up.activity {
        let (m, _) = machines.entry(&a.machine).or_default();
        m.sessions_started += a.counts.sessions_started;
        m.turns += a.counts.turns;
        m.tool_calls += a.counts.tool_calls;
        m.wall_ms += a.counts.wall_ms;
    }
    let mut models: BTreeMap<(&str, &str), ModelAgg> = BTreeMap::new();
    for u in &up.usage {
        machines.entry(&u.machine).or_default().1 += u.agg.tokens.total();
        models.entry((&u.provider, &u.model)).or_default().add(&u.agg);
    }
    let known = store.machines()?;
    let rows: Vec<Vec<String>> = machines
        .iter()
        .map(|(id, (a, tokens))| {
            let host = known.get(*id).map(|m| m.hostname.as_str()).unwrap_or("?");
            vec![
                cloud::machine_name(id),
                if *id == store.machine() { format!("{host} *") } else { host.to_string() },
                a.sessions_started.to_string(),
                a.turns.to_string(),
                a.tool_calls.to_string(),
                format!("{:.1}", a.wall_ms as f64 / 3_600_000.0),
                human_count(*tokens),
            ]
        })
        .collect();
    println!();
    print_table(2, &["machine", "host (stays local)", "sessions", "turns", "tool calls", "hours", "tokens"], &rows);
    let rows: Vec<Vec<String>> = models
        .iter()
        .map(|((provider, model), a)| {
            let t = &a.tokens;
            let mut row = vec![provider.to_string(), model.to_string(), a.steps.to_string()];
            row.extend([t.input, t.output, t.cache_read, t.cache_write].map(human_count));
            row
        })
        .collect();
    println!();
    print_table(2, &["provider", "model", "steps", "input", "output", "cache read", "cache write"], &rows);
    if !config.projects.is_empty() {
        // 每个选了的项目：会话、turn、墙钟时间、tokens。照配置里的顺序，一个会话都没对上的也列出来（全是 0）
        let mut projects: BTreeMap<&str, (cloud::Activity, u64)> = BTreeMap::new();
        for a in &up.project_activity {
            let (p, _) = projects.entry(&a.project).or_default();
            p.sessions_started += a.counts.sessions_started;
            p.turns += a.counts.turns;
            p.wall_ms += a.counts.wall_ms;
        }
        for u in &up.project_usage {
            projects.entry(&u.project).or_default().1 += u.agg.tokens.total();
        }
        let rows: Vec<Vec<String>> = config
            .projects
            .iter()
            .map(|p| {
                let (a, tokens) = projects.get(p.name.as_str()).copied().unwrap_or_default();
                vec![
                    p.name.clone(),
                    a.sessions_started.to_string(),
                    a.turns.to_string(),
                    format!("{:.1}", a.wall_ms as f64 / 3_600_000.0),
                    human_count(tokens),
                ]
            })
            .collect();
        println!();
        print_table(1, &["project", "sessions", "turns", "hours", "tokens"], &rows);
    }
    println!();
    println!("{}", t!("main.cloud_scope"));
    println!("{}", t!("main.cloud_not_sent"));
    Ok(())
}

fn main() -> Result<()> {
    i18n::init();
    let cli = Cli::from_arg_matches(&command().get_matches()).unwrap_or_else(|e| e.exit());
    update::cleanup();
    let data_dir = common::data_dir(cli.data_dir.as_deref());
    // 更新不需要数据目录：连 home 都没有的环境（容器、服务账号）里也要能更新
    if let Cmd::Update { check } = &cli.cmd {
        return update::cli(*check, data_dir.as_deref());
    }
    let data_dir = data_dir.context(t!("main.no_home"))?;
    if let Cmd::Service { action } = &cli.cmd {
        return match action {
            ServiceCmd::Install { agent, port } => {
                let mut args = vec![if *agent { "agent" } else { "serve" }.to_string()];
                if let Some(p) = port {
                    args.extend(["--port".into(), p.to_string()]);
                }
                // 显式指定的数据目录（参数或环境变量）要带给后台进程
                if let Some(d) = &cli.data_dir {
                    let d = std::path::absolute(d)?;
                    args.extend(["--data-dir".into(), d.to_string_lossy().into_owned()]);
                }
                service::install(&service::Spec { args, data_dir })
            }
            ServiceCmd::Uninstall => service::uninstall(&data_dir),
            ServiceCmd::Start => service::start(&data_dir),
            ServiceCmd::Stop => service::stop(&data_dir),
            ServiceCmd::Restart => service::restart(&data_dir),
            ServiceCmd::Status => service::status(&data_dir),
        };
    }
    let config = config::load(&data_dir)?;
    let mut store = Store::open(data_dir.clone())?;
    match &cli.cmd {
        Cmd::Capture { roots } => {
            let roots = capture::roots_or_default(roots)?;
            for r in roots.iter().filter(|r| !r.is_dir()) {
                warn(t!("main.root_missing", path = r.display()));
            }
            println!("{}", capture::capture(&mut store, &capture::discover(&roots))?);
            Ok(())
        }
        Cmd::Import { file } => {
            let (total, wrote) = capture::import(&mut store, file)?;
            // 有日志的会话以日志为准，导入的那份不算（见 normalize::live）
            let live = normalize::live(store.latest()?.into_values());
            let counted = live.iter().filter(|r| is_imported(&r.source)).count();
            println!("{}", t!("main.imported", total = total, wrote = wrote, counted = counted));
            Ok(())
        }
        Cmd::Ls => ls(&store),
        Cmd::Status => status(&store),
        Cmd::Check { all } => check(&store, *all),
        Cmd::Cat { what } => cat(&store, what),
        Cmd::Events { needle } => print_events(&store, needle),
        Cmd::Mcp => {
            let repos = repo::Repos::open(store.root());
            let indexer = store.reopen()?;
            // serve 没在跑时搜索也要跟得上；它正在建就不抢。stdout 是协议，出错也不打印
            std::thread::spawn(move || {
                let mut index = search::Indexer::default();
                loop {
                    let _ = index.round(&indexer, false);
                    std::thread::sleep(search::INDEX_EVERY);
                }
            });
            mcp::stdio(&mcp::Ctx { store: &store, repos: &repos })
        }
        Cmd::Serve { host, port, open, no_watch, roots } => {
            let roots = if *no_watch { None } else { Some(capture::Roots::from_args(roots)) };
            let remote = config.remote.as_ref().map(sync::Remote::new).transpose()?;
            let http = Some(serve::Http { host: host.clone(), port: *port, open: *open });
            daemon::run(
                store,
                daemon::Options {
                    http,
                    watch_roots: roots,
                    remote,
                    update: config.update.clone(),
                    cloud_upload: config.cloud.upload,
                },
            )
        }
        Cmd::Agent { roots } => {
            let remote = config.remote.as_ref().map(sync::Remote::new).transpose()?;
            if remote.is_none() {
                eprintln!("note: {}", t!("main.no_remote", path = config::path(&data_dir).display()));
            }
            println!("harl agent  data {}", data_dir.display());
            daemon::run(
                store,
                daemon::Options {
                    http: None,
                    watch_roots: Some(capture::Roots::from_args(roots)),
                    remote,
                    update: config.update.clone(),
                    cloud_upload: config.cloud.upload,
                },
            )
        }
        Cmd::Sync { push_only, pull_only } => {
            let remote = sync::require(config.remote.as_ref(), &config::path(&data_dir))?;
            let store = std::sync::Mutex::new(store);
            let rt = tokio::runtime::Builder::new_current_thread().enable_all().build()?;
            let (push, pull) = sync::directions(*push_only, *pull_only, remote.pull);
            let synced = rt.block_on(remote.sync(&store, push, pull))?;
            println!("{synced}");
            if !pull && !*push_only {
                eprintln!("note: {}", t!("sync.pull_disabled", path = config::path(&data_dir).display()));
            }
            Ok(())
        }
        Cmd::Service { .. } | Cmd::Update { .. } => unreachable!("handled above"),
        Cmd::Reindex => {
            let (packs, chunks) = store.reindex()?;
            println!("reindexed {packs} packs, {chunks} chunks");
            Ok(())
        }
        Cmd::Gc { vacuum } => gc(&store, *vacuum),
        Cmd::Cloud { action } => match action {
            CloudCmd::Login { no_browser } => cloud_login(&store, &config.cloud.url, *no_browser),
            CloudCmd::Logout => cloud_logout(&store),
            CloudCmd::Upload => cloud_upload(&store, &config.cloud),
            CloudCmd::Preview { json } => cloud_preview(&store, &config.cloud, *json),
            CloudCmd::Project { action } => cloud_project(&data_dir, &config.cloud, action),
        },
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// 拿不到译文时 t! 原样返回 key，所以帮助里不该出现 `cli.` 开头的文字
    fn assert_localized(cmd: &clap::Command, locale: &str) {
        let about = cmd.get_about().map(|s| s.to_string()).unwrap_or_default();
        assert!(!about.is_empty() && !about.contains("cli."), "{locale}: {} 缺 about：{about:?}", cmd.get_name());
        for a in cmd.get_arguments() {
            let help = a.get_help().map(|s| s.to_string()).unwrap_or_default();
            assert!(
                !help.is_empty() && !help.contains("cli."),
                "{locale}: {} 的 {} 缺 help：{help:?}",
                cmd.get_name(),
                a.get_id()
            );
        }
        for s in cmd.get_subcommands() {
            assert_localized(s, locale);
        }
    }

    #[test]
    fn cli_help_localized() {
        for locale in i18n::LOCALES {
            rust_i18n::set_locale(locale);
            assert_localized(&command(), locale);
        }
    }

    // 项目目录写进配置的样子：`/` 分隔、不带结尾斜杠；绝对路径（哪种系统的写法都算）原样留着，相对的按当前目录补全
    #[test]
    fn project_dir_is_absolute_and_slashed() {
        for (given, want) in [
            ("/home/me/harl/", "/home/me/harl"),
            (r"E:\code\Harl\", "E:/code/Harl"),
            ("e:/code/harl", "e:/code/harl"),
            ("/", "/"),
        ] {
            assert_eq!(project_dir(Some(given)).unwrap(), want);
        }
        let here = normalize::slashed(&std::env::current_dir().unwrap().to_string_lossy());
        let here = here.trim_end_matches('/');
        assert_eq!(project_dir(None).unwrap(), here);
        assert_eq!(project_dir(Some("sub/dir/")).unwrap(), format!("{here}/sub/dir"));
    }
}
