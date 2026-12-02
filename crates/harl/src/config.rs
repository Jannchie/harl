//! `<data_dir>/config.toml`：远程同步等需要持久下来的设置。文件不存在就全用默认值。
//!
//! ```toml
//! [remote]
//! url = "s3://my-bucket/harl"          # 或本地 / 网盘目录：url = "D:/nas/harl"
//! pull = true                          # 把别的机器的数据拉下来；只采集的机器设 false
//! interval = 60                        # 秒；有新快照会提前推
//!
//! [remote.options]                     # 原样交给 object_store，见其 AmazonS3ConfigKey
//! aws_endpoint = "https://<account>.r2.cloudflarestorage.com"
//! aws_region = "auto"
//! aws_access_key_id = "…"
//! aws_secret_access_key = "…"
//! ```
//!
//! options 里没写的 `aws_*` 从同名的大写环境变量补（AWS_ACCESS_KEY_ID 等），密钥可以不落盘。
//!
//! ```toml
//! [cloud]
//! url = "https://harl.jannchie.com"    # harl cloud 的地址，自建时改；登录凭据不在这里，在 cloud.json
//! upload = true                        # 登录之后 serve / agent 在后台上传统计汇总；想登录着但不传就设 false
//!
//! [[cloud.projects]]                   # 带着名字上传的项目，一个个选；没选的项目只进总数，云端看不到它的存在
//! name = "harl"                        # 离开这台机器的只有这个名字，仓库地址和目录都不会
//! repo = "github.com/Jannchie/harl"    # 这个仓库的所有 clone 和 worktree 里的会话（远端地址，写法随意）
//! paths = ["D:/scratch/harl"]          # 再加上工作目录是其中之一或在它底下的会话（不在仓库里的目录用这个）
//! ```
//!
//! `repo` 和 `paths` 至少写一个。项目名是字母数字开头的 1–64 个字符（还可以有 `.` `_` `-`），不分大小写地不能重名；
//! 目录比的时候不分大小写、不分斜杠方向（和仪表盘的项目分组同一个规则），同一个目录、同一个仓库不能写在两个项目下，
//! 嵌套的目录最长的赢；目录先比，比不上再看仓库（`crate::repo`）。
//! `harl cloud project add / remove` 改的就是这一段，文件里别的内容和注释原样留着。

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};
use rust_i18n::t;
use serde::Deserialize;
use toml_edit::{Array, ArrayOfTables, DocumentMut, Item, Table, Value};

use harl_core::normalize::path_key;

#[derive(Deserialize, Default, Debug)]
#[serde(deny_unknown_fields)]
pub struct Config {
    pub remote: Option<RemoteConfig>,
    #[serde(default)]
    pub update: UpdateConfig,
    #[serde(default)]
    pub cloud: CloudConfig,
}

#[derive(Deserialize, Debug, Clone)]
#[serde(default, deny_unknown_fields)]
pub struct CloudConfig {
    pub url: String,
    /// 登录之后后台上传；手动的 `harl cloud upload` 不看它
    pub upload: bool,
    /// 带着名字上传的项目。空的（默认）就是不上传任何项目名
    pub projects: Vec<ProjectConfig>,
}

impl Default for CloudConfig {
    fn default() -> Self {
        Self { url: "https://harl.jannchie.com".into(), upload: true, projects: Vec::new() }
    }
}

impl CloudConfig {
    /// 每个项目的 (名字, 目录们)：`cloud::Projects::new` 要的形状
    pub fn project_dirs(&self) -> impl Iterator<Item = (&str, &[String])> {
        self.projects.iter().map(|p| (p.name.as_str(), p.paths.as_slice()))
    }

    /// 按仓库认的项目的 (名字, 统一过的仓库地址)：`cloud::Projects::with_repos` 要的形状
    pub fn project_repos(&self) -> impl Iterator<Item = (&str, &str)> {
        self.projects.iter().filter_map(|p| Some((p.name.as_str(), p.repo.as_deref()?)))
    }
}

/// `[[cloud.projects]]` 的一项
#[derive(Deserialize, Debug, Clone, PartialEq, Eq)]
#[serde(deny_unknown_fields)]
pub struct ProjectConfig {
    /// 云端显示的名字，照这里写的原样上传
    pub name: String,
    /// 这个项目在本机（以及拉下来的别的机器上）的目录；只在本机比对，不上传
    #[serde(default)]
    pub paths: Vec<String>,
    /// 这个项目的 git 仓库（远端地址）。读进来时统一成 `host/路径` 的写法；只在本机比对，不上传
    #[serde(default, deserialize_with = "repo_address")]
    pub repo: Option<String>,
}

/// 配置里的仓库地址统一写法；认不出的原样留着，由 `check_projects` 报错
fn repo_address<'de, D: serde::Deserializer<'de>>(d: D) -> Result<Option<String>, D::Error> {
    let raw: Option<String> = Option::deserialize(d)?;
    Ok(raw.map(|r| crate::repo::normalize(&r).unwrap_or(r)))
}

#[derive(Deserialize, Debug, Clone)]
#[serde(deny_unknown_fields)]
pub struct RemoteConfig {
    pub url: String,
    #[serde(default = "yes")]
    pub pull: bool,
    #[serde(default = "default_interval")]
    pub interval: u64,
    #[serde(default)]
    pub options: BTreeMap<String, String>,
}

#[derive(Deserialize, Debug, Clone)]
#[serde(default, deny_unknown_fields)]
pub struct UpdateConfig {
    /// 定期查 GitHub Releases 有没有新版本
    pub check: bool,
    /// serve / agent 在后台自动安装新版本并重启；关掉就只在页面上提示
    pub auto: bool,
}

impl Default for UpdateConfig {
    fn default() -> Self {
        Self { check: true, auto: true }
    }
}

fn yes() -> bool {
    true
}

fn default_interval() -> u64 {
    60
}

pub fn path(data_dir: &Path) -> PathBuf {
    data_dir.join("config.toml")
}

pub fn load(data_dir: &Path) -> Result<Config> {
    Ok(read(data_dir)?.1)
}

/// 文件的原文和解析结果；文件不存在就是空的原文和默认值
fn read(data_dir: &Path) -> Result<(String, Config)> {
    let p = path(data_dir);
    match std::fs::read_to_string(&p) {
        Ok(s) => {
            let config = parse(&s).with_context(|| t!("main.config_parse", path = p.display()))?;
            Ok((s, config))
        }
        Err(e) if e.kind() == std::io::ErrorKind::NotFound => Ok((String::new(), Config::default())),
        Err(e) => Err(e).with_context(|| t!("main.config_read", path = p.display())),
    }
}

/// 解析并检查。读进来和写出去之前都过这一道，所以 `harl cloud project` 写不出读不回来的文件
fn parse(text: &str) -> Result<Config> {
    let config: Config = toml::from_str(text)?;
    check_projects(&config.cloud.projects)?;
    Ok(config)
}

/// 项目名：字母数字开头，后面还可以有 `.` `_` `-`，一共 1–64 个字符。名字要进网址、要显示在页面上，所以收得紧
fn valid_project_name(name: &str) -> bool {
    let rest = |c: char| c.is_ascii_alphanumeric() || matches!(c, '.' | '_' | '-');
    name.len() <= 64 && name.starts_with(|c: char| c.is_ascii_alphanumeric()) && name.chars().all(rest)
}

/// 名字合规矩、不分大小写地不重名；每个项目有仓库或至少一个目录；同一个目录、同一个仓库不写在两个项目下
/// （不然它的会话归谁说不清）
fn check_projects(projects: &[ProjectConfig]) -> Result<()> {
    // 目录的键 → 写着它的项目
    let mut owner: BTreeMap<String, &str> = BTreeMap::new();
    // 仓库地址（小写）→ 写着它的项目
    let mut repo_owner: BTreeMap<String, &str> = BTreeMap::new();
    for (i, p) in projects.iter().enumerate() {
        if !valid_project_name(&p.name) {
            bail!(t!("main.project_name_invalid", name = p.name : {:?}));
        }
        if projects[..i].iter().any(|q| q.name.eq_ignore_ascii_case(&p.name)) {
            bail!(t!("main.project_duplicate", name = p.name));
        }
        if (p.paths.is_empty() && p.repo.is_none()) || p.paths.iter().any(|path| path.trim().is_empty()) {
            bail!(t!("main.project_no_paths", name = p.name));
        }
        if let Some(repo) = &p.repo {
            if crate::repo::normalize(repo).as_deref() != Some(repo.as_str()) {
                bail!(t!("main.project_repo_invalid", name = p.name, repo = repo : {:?}));
            }
            if let Some(other) = repo_owner.insert(repo.to_ascii_lowercase(), &p.name) {
                bail!(t!("main.project_repo_shared", repo = repo, a = other, b = p.name));
            }
        }
        for path in &p.paths {
            match owner.insert(path_key(path), &p.name) {
                Some(other) if other != p.name => {
                    bail!(t!("main.project_path_shared", path = path, a = other, b = p.name))
                }
                _ => {}
            }
        }
    }
    Ok(())
}

/// 文档里的 `cloud.projects`，没有就建。它的第 i 张表就是 `Config.cloud.projects[i]`。
/// 手写成行内形式的（`cloud = { … }`、`projects = [{ … }]`）先展开成 `[[cloud.projects]]`：行内表里添不了表数组
fn project_tables(doc: &mut DocumentMut) -> Option<&mut ArrayOfTables> {
    let cloud = doc.entry("cloud").or_insert(Item::None);
    *cloud = match std::mem::replace(cloud, Item::None) {
        // 新建的不单独占一行 `[cloud]`，只在底下有内容时以 `[[cloud.projects]]` 的形式出现
        Item::None => {
            let mut table = Table::new();
            table.set_implicit(true);
            Item::Table(table)
        }
        other => Item::Table(other.into_table().ok()?),
    };
    let projects = cloud.as_table_mut()?.entry("projects").or_insert(Item::None);
    *projects = match std::mem::replace(projects, Item::None) {
        Item::None => Item::ArrayOfTables(ArrayOfTables::new()),
        Item::Value(Value::Array(a)) if a.is_empty() => Item::ArrayOfTables(ArrayOfTables::new()),
        other => Item::ArrayOfTables(other.into_array_of_tables().ok()?),
    };
    projects.as_array_of_tables_mut()
}

/// 改 `cloud.projects` 再写回去：`change` 拿到现在的项目和文档里对应的那组表（下标一一对应），在表上动手。
/// 用 toml_edit 改，文件里别的设置、注释和排版原样留着。写之前把结果重新解析检查一遍，不合规矩的（名字不对、
/// 目录已经在别的项目下……）报的是和手写配置时一样的错，文件不动。返回改完之后的项目
fn edit_projects(
    data_dir: &Path,
    change: impl FnOnce(&[ProjectConfig], &mut ArrayOfTables) -> Result<()>,
) -> Result<Vec<ProjectConfig>> {
    let p = path(data_dir);
    let (text, config) = read(data_dir)?;
    let unparsed = || t!("main.config_parse", path = p.display());
    let mut doc: DocumentMut = text.parse().with_context(unparsed)?;
    change(&config.cloud.projects, project_tables(&mut doc).with_context(unparsed)?)?;
    let text = doc.to_string();
    let after = parse(&text)?.cloud.projects;
    let tmp = data_dir.join(".config.toml.tmp");
    let write = || -> std::io::Result<()> {
        std::fs::create_dir_all(data_dir)?;
        std::fs::write(&tmp, &text)?;
        std::fs::rename(&tmp, &p)
    };
    write().with_context(|| t!("main.config_write", path = p.display()))?;
    Ok(after)
}

fn named<'a>(projects: &'a [ProjectConfig], name: &str) -> Option<(usize, &'a ProjectConfig)> {
    projects.iter().enumerate().find(|(_, p)| p.name.eq_ignore_ascii_case(name))
}

/// 第 i 张项目表里的 `paths` 数组；只按仓库认的项目还没有，建一个
fn paths_mut(tables: &mut ArrayOfTables, i: usize) -> Result<&mut Array> {
    let table = tables.get_mut(i).context("cloud.projects")?;
    let paths = table.entry("paths").or_insert_with(|| toml_edit::value(Array::new()));
    paths.as_array_mut().context("cloud.projects.paths")
}

/// `harl cloud project add` 加的是什么
pub enum Target<'a> {
    /// 一个目录（和它底下的）
    Dir(&'a str),
    /// 一个仓库，统一过的地址
    Repo(&'a str),
}

/// `harl cloud project add`：把目录或仓库加进叫 `name` 的项目（不分大小写，名字照已有的写法），没有这个项目就新建。
/// 已经在里面就什么都不改；项目已经认了另一个仓库时报错。返回改完之后的这个项目
pub fn add_project(data_dir: &Path, name: &str, target: Target) -> Result<ProjectConfig> {
    let after = edit_projects(data_dir, |projects, tables| {
        match (named(projects, name), target) {
            (Some((_, p)), Target::Dir(dir)) if p.paths.iter().any(|q| path_key(q) == path_key(dir)) => {}
            (Some((i, _)), Target::Dir(dir)) => paths_mut(tables, i)?.push(dir),
            (Some((_, p)), Target::Repo(repo)) if p.repo.as_deref().is_some_and(|r| crate::repo::same(r, repo)) => {}
            (Some((_, p)), Target::Repo(repo)) if p.repo.is_some() => {
                bail!(t!(
                    "main.project_repo_taken",
                    name = p.name,
                    repo = p.repo.as_deref().unwrap_or_default(),
                    new = repo
                ))
            }
            (Some((i, _)), Target::Repo(repo)) => {
                tables.get_mut(i).context("cloud.projects")?.insert("repo", toml_edit::value(repo));
            }
            (None, target) => {
                let mut table = Table::new();
                table.insert("name", toml_edit::value(name));
                match target {
                    Target::Dir(dir) => table.insert("paths", toml_edit::value(Array::from_iter([dir]))),
                    Target::Repo(repo) => table.insert("repo", toml_edit::value(repo)),
                };
                tables.push(table);
            }
        }
        Ok(())
    })?;
    named(&after, name).map(|(_, p)| p.clone()).with_context(|| t!("main.project_unknown", name = name))
}

/// `harl cloud project remove`：不给 `dir` 去掉整个项目；给了只去掉这一个目录，项目一个目录都不剩、也没有仓库时
/// 连项目一起去掉。
/// 返回改完之后的这个项目，整个去掉了是 None
pub fn remove_project(data_dir: &Path, name: &str, dir: Option<&str>) -> Result<Option<ProjectConfig>> {
    let after = edit_projects(data_dir, |projects, tables| {
        let (i, p) = named(projects, name).with_context(|| t!("main.project_unknown", name = name))?;
        let Some(dir) = dir else {
            tables.remove(i);
            return Ok(());
        };
        let hit: Vec<usize> = (0..p.paths.len()).filter(|j| path_key(&p.paths[*j]) == path_key(dir)).collect();
        if hit.is_empty() {
            bail!(t!("main.project_path_unknown", name = p.name, path = dir));
        }
        if hit.len() == p.paths.len() {
            if p.repo.is_none() {
                tables.remove(i);
            } else if let Some(t) = tables.get_mut(i) {
                t.remove("paths");
            }
            return Ok(());
        }
        let paths = paths_mut(tables, i)?;
        // 从后往前删，前面的下标不变
        for j in hit.into_iter().rev() {
            paths.remove(j);
        }
        Ok(())
    })?;
    Ok(named(&after, name).map(|(_, p)| p.clone()))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn temp(name: &str) -> PathBuf {
        let dir = std::env::temp_dir().join(format!("harl-config-{name}-{}", std::process::id()));
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        dir
    }

    fn projects(text: &str) -> Result<Vec<(String, Vec<String>)>> {
        Ok(parse(text)?.cloud.projects.into_iter().map(|p| (p.name, p.paths)).collect())
    }

    fn on_disk(dir: &Path) -> String {
        std::fs::read_to_string(path(dir)).unwrap()
    }

    #[test]
    fn projects_parse() {
        // 不写就是没有：什么项目名都不上传
        assert!(parse("").unwrap().cloud.projects.is_empty());
        assert!(parse("[cloud]\nupload = false\n").unwrap().cloud.projects.is_empty());
        let text = r#"
            [cloud]
            url = "https://harl.example"

            [[cloud.projects]]
            name = "harl"
            paths = ["E:/code/harl", 'D:\worktrees\harl']

            [[cloud.projects]]
            name = "Web.site-2_x"
            paths = ["/srv/web"]
        "#;
        let config = parse(text).unwrap();
        assert_eq!(config.cloud.url, "https://harl.example");
        let dirs: Vec<_> = config.cloud.project_dirs().map(|(name, paths)| (name, paths.len())).collect();
        assert_eq!(dirs, [("harl", 2), ("Web.site-2_x", 1)]);
        assert_eq!(config.cloud.projects[0].paths[1], r"D:\worktrees\harl");
        // 行内的写法也认
        let inline = projects(r#"cloud = { projects = [{ name = "a", paths = ["/a"] }] }"#).unwrap();
        assert_eq!(inline, [("a".to_string(), vec!["/a".to_string()])]);
    }

    #[test]
    fn project_names() {
        let longest = "a".repeat(64);
        for ok in ["a", "0", "harl", "Harl.cloud_v2-x", "9lives", longest.as_str()] {
            assert!(valid_project_name(ok), "{ok}");
        }
        let too_long = "a".repeat(65);
        for bad in ["", ".hidden", "-x", "_x", "my project", "a/b", "名字", "a\n", too_long.as_str()] {
            assert!(!valid_project_name(bad), "{bad:?}");
        }
    }

    #[test]
    fn bad_projects_are_config_errors() {
        let one = |name: &str, paths: &str| format!("[[cloud.projects]]\nname = \"{name}\"\npaths = {paths}\n");
        let bad = [
            // 名字不合规矩
            one("my project", r#"["/a"]"#),
            one("", r#"["/a"]"#),
            // 只差大小写的两个名字
            one("harl", r#"["/a"]"#) + &one("Harl", r#"["/b"]"#),
            // 没有目录、目录是空的、压根没写 paths
            one("harl", "[]"),
            one("harl", r#"["/a", " "]"#),
            "[[cloud.projects]]\nname = \"harl\"\n".to_string(),
            // 同一个目录（斜杠、大小写、结尾斜杠不算区别）写在两个项目下
            one("a", r#"["E:/code/x"]"#) + &one("b", r#"['e:\CODE\x\']"#),
            // 不认识的字段
            one("harl", r#"["/a"]"#) + "public = true\n",
        ];
        for text in &bad {
            assert!(parse(text).is_err(), "{text}");
        }
        // 嵌套的目录分给两个项目可以（最长的赢）；同一个项目里重复写一个目录也不算错
        assert_eq!(projects(&(one("a", r#"["/w", "/w/"]"#) + &one("b", r#"["/w/sub"]"#))).unwrap().len(), 2);
        // 报错里带着是哪个文件
        let dir = temp("bad");
        std::fs::write(path(&dir), &bad[2]).unwrap();
        let e = format!("{:#}", load(&dir).unwrap_err());
        assert!(e.contains("config.toml") && e.contains("Harl"), "{e}");
        let _ = std::fs::remove_dir_all(dir);
    }

    // 加、再加、去掉一个目录、去掉整个项目：只动 cloud.projects，别的设置和注释原样留着
    #[test]
    fn add_and_remove_keep_the_rest_of_the_file() {
        let dir = temp("edit");
        let original = "# 我的配置\n[remote]\nurl = \"D:/nas/harl\"   # 网盘\n\n[cloud]\nupload = false # 先不传\n";
        std::fs::write(path(&dir), original).unwrap();

        let p = add_project(&dir, "harl", Target::Dir("E:/code/harl")).unwrap();
        assert_eq!((p.name.as_str(), p.paths.as_slice()), ("harl", &["E:/code/harl".to_string()][..]));
        let text = on_disk(&dir);
        assert_eq!(text, format!("{original}\n[[cloud.projects]]\nname = \"harl\"\npaths = [\"E:/code/harl\"]\n"));

        // 名字不分大小写，照已有的写法；同一个目录换个写法再加一次不重复
        let p = add_project(&dir, "HARL", Target::Dir("D:/worktrees/harl")).unwrap();
        assert_eq!((p.name.as_str(), p.paths.len()), ("harl", 2));
        assert_eq!(add_project(&dir, "harl", Target::Dir(r"e:\CODE\harl\")).unwrap(), p);
        assert!(on_disk(&dir).ends_with("paths = [\"E:/code/harl\", \"D:/worktrees/harl\"]\n"));
        add_project(&dir, "web", Target::Dir("/srv/web")).unwrap();
        let config = load(&dir).unwrap();
        assert!(!config.cloud.upload);
        assert_eq!(config.remote.unwrap().url, "D:/nas/harl");
        assert_eq!(config.cloud.projects.len(), 2);

        // 不合规矩的不写：名字不对、目录已经在别的项目下
        let before = on_disk(&dir);
        assert!(add_project(&dir, "my project", Target::Dir("/x")).is_err());
        assert!(add_project(&dir, "other", Target::Dir("/SRV/web/")).is_err());
        assert!(add_project(&dir, "other", Target::Dir(" ")).is_err());
        assert!(remove_project(&dir, "nope", None).is_err());
        assert!(remove_project(&dir, "harl", Some("/not/there")).is_err());
        assert_eq!(on_disk(&dir), before);

        // 去掉一个目录：项目还在；去掉最后一个目录：项目也没了
        let left = remove_project(&dir, "Harl", Some("e:/code/HARL")).unwrap().unwrap();
        assert_eq!(left.paths, ["D:/worktrees/harl"]);
        assert_eq!(remove_project(&dir, "harl", Some("D:/worktrees/harl")).unwrap(), None);
        assert_eq!(remove_project(&dir, "web", None).unwrap(), None);
        assert_eq!(on_disk(&dir), original);
        let _ = std::fs::remove_dir_all(dir);
    }

    // 还没有 config.toml：新建；手写成行内形式的：展开成 [[cloud.projects]] 再改
    #[test]
    fn add_to_a_missing_or_inline_config() {
        let dir = temp("fresh");
        add_project(&dir, "harl", Target::Dir("/home/me/harl")).unwrap();
        assert_eq!(on_disk(&dir), "[[cloud.projects]]\nname = \"harl\"\npaths = [\"/home/me/harl\"]\n");

        // 每项是原文，和原文里项目 a 已有几个目录
        for (text, had) in [
            ("cloud = { upload = false, projects = [{ name = \"a\", paths = [\"/a\"] }] }\n", 1),
            ("[cloud]\nupload = false\nprojects = [{ name = \"a\", paths = [\"/a\"] }]\n", 1),
            ("cloud.upload = false\ncloud.projects = [{ name = \"a\", paths = [\"/a\"] }]\n", 1),
            ("[cloud]\nupload = false\nprojects = []\n\n[update]\nauto = false\n", 0),
        ] {
            std::fs::write(path(&dir), text).unwrap();
            add_project(&dir, "a", Target::Dir("/a2")).unwrap();
            add_project(&dir, "b", Target::Dir("/b")).unwrap();
            let config = load(&dir).unwrap_or_else(|e| panic!("{text}: {e:#}\n{}", on_disk(&dir)));
            assert!(!config.cloud.upload, "{text}");
            let got: Vec<_> = config.cloud.project_dirs().map(|(name, paths)| (name, paths.len())).collect();
            assert_eq!(got, [("a", had + 1), ("b", 1)], "{text}\n{}", on_disk(&dir));
        }
        let _ = std::fs::remove_dir_all(dir);
    }

    // 按仓库认的项目：地址读进来统一写法；没有目录也行；同一个仓库不能给两个项目；加目录、去目录都不丢仓库
    #[test]
    fn repo_projects() {
        let config = parse(
            "[[cloud.projects]]
name = \"harl\"
repo = \"git@GitHub.com:Jannchie/harl.git\"
",
        )
        .unwrap();
        assert_eq!(config.cloud.projects[0].repo.as_deref(), Some("github.com/Jannchie/harl"));
        assert_eq!(config.cloud.project_repos().collect::<Vec<_>>(), [("harl", "github.com/Jannchie/harl")]);
        assert_eq!(config.cloud.project_dirs().next().map(|(_, p)| p.len()), Some(0));
        let one = |name: &str, repo: &str| {
            format!(
                "[[cloud.projects]]
name = \"{name}\"
repo = \"{repo}\"
"
            )
        };
        for bad in [one("a", "/srv/git/harl"), one("a", "github.com/x/y") + &one("b", "https://github.com/X/Y.git")] {
            assert!(parse(&bad).is_err(), "{bad}");
        }

        let dir = temp("repo");
        let p = add_project(&dir, "harl", Target::Repo("github.com/Jannchie/harl")).unwrap();
        assert_eq!((p.repo.as_deref(), p.paths.len()), (Some("github.com/Jannchie/harl"), 0));
        assert_eq!(
            on_disk(&dir),
            "[[cloud.projects]]
name = \"harl\"
repo = \"github.com/Jannchie/harl\"
"
        );
        // 同一个仓库再加一次不变；换一个仓库报错，文件不动
        assert_eq!(add_project(&dir, "HARL", Target::Repo("github.com/jannchie/HARL")).unwrap(), p);
        assert!(add_project(&dir, "harl", Target::Repo("github.com/a/b")).is_err());
        // 再加一个目录，去掉它：仓库还在
        let p = add_project(&dir, "harl", Target::Dir("D:/scratch/harl")).unwrap();
        assert_eq!(p.paths, ["D:/scratch/harl"]);
        let left = remove_project(&dir, "harl", Some("d:/scratch/harl")).unwrap().unwrap();
        assert_eq!((left.repo.as_deref(), left.paths.len()), (Some("github.com/Jannchie/harl"), 0));
        // 目录的项目后来认上仓库
        add_project(&dir, "web", Target::Dir("/srv/web")).unwrap();
        let web = add_project(&dir, "web", Target::Repo("github.com/a/web")).unwrap();
        assert_eq!(
            (web.repo.as_deref(), web.paths.as_slice()),
            (Some("github.com/a/web"), &["/srv/web".to_string()][..])
        );
        let _ = std::fs::remove_dir_all(dir);
    }
}
