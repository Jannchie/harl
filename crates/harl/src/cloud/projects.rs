//! 用户选了要带着名字上传的项目（config.toml 的 `[[cloud.projects]]`）：路径 → 项目名。
//!
//! 项目有两种认法：列出来的目录（目录本身和它底下的都算），或者一个 git 仓库（这个仓库的所有 clone 和 worktree 都算，
//! 在哪个目录都行）。目录先比，比不上再看仓库。目录在哪个仓库由调用方给的 `resolve` 认（`crate::repo`），这里只比对，
//! 不碰文件。目录和仓库地址只在本机用来比对，离开机器的只有用户起的那个名字；没选的项目不出现在任何一行里。

use std::sync::Arc;

use harl_core::normalize::path_key;

/// 路径 → 它所在的仓库：统一地址（`crate::repo::normalize` 的写法），没有远端的仓库是它的目录
pub type Resolve = Arc<dyn Fn(&str) -> Option<String> + Send + Sync>;

/// 一个路径属于哪里
#[derive(Debug, Clone, PartialEq, Eq, PartialOrd, Ord)]
pub enum Place<'a> {
    /// 选了的项目，配置里起的名字
    Chosen(&'a str),
    /// 没选的仓库（或目录）：不上传，但在这里干的活不能算到选了的项目头上
    Other(String),
}

/// 配置里的项目，整理成好查的样子
#[derive(Default, Clone)]
pub struct Projects {
    /// (目录的键, 项目名)，键长的在前：从头找，第一个对上的就是最长的那个
    dirs: Vec<(String, String)>,
    /// (仓库地址，小写, 项目名)
    repos: Vec<(String, String)>,
    resolve: Option<Resolve>,
}

impl Projects {
    /// 每项是 (名字, 目录们)，照配置里的写法给。名字和目录合不合规矩由 `config::load` 管，这里不再查
    pub fn new<'a>(projects: impl IntoIterator<Item = (&'a str, &'a [String])>) -> Self {
        let each = projects.into_iter().flat_map(|(name, paths)| paths.iter().map(move |p| (path_key(p), name.into())));
        let mut dirs: Vec<(String, String)> = each.collect();
        // 稳定排序：一样长的保持配置里的先后
        dirs.sort_by_key(|(dir, _)| std::cmp::Reverse(dir.len()));
        Self { dirs, ..Default::default() }
    }

    /// 再加上按仓库认的项目：每项是 (名字, 仓库地址)；`resolve` 认路径在哪个仓库
    pub fn with_repos<'a>(mut self, repos: impl IntoIterator<Item = (&'a str, &'a str)>, resolve: Resolve) -> Self {
        self.repos = repos.into_iter().map(|(name, repo)| (repo.to_ascii_lowercase(), name.to_string())).collect();
        self.resolve = Some(resolve);
        self
    }

    /// 一个项目都没选
    pub fn is_empty(&self) -> bool {
        self.dirs.is_empty() && self.repos.is_empty()
    }

    /// 这个路径属于哪里：配置的目录本身和它底下的任何一层都算，比的是 `path_key`（和仪表盘的项目分组同一个规则，
    /// 不分大小写）；几个目录都对得上取最长的。目录都对不上再看它在哪个仓库里。哪里都不是就是 None
    pub fn place(&self, path: &str) -> Option<Place<'_>> {
        if path.is_empty() {
            return None;
        }
        let key = path_key(path);
        let under = |dir: &str| key.strip_prefix(dir).is_some_and(|rest| rest.is_empty() || rest.starts_with('/'));
        if let Some((_, name)) = self.dirs.iter().find(|(dir, _)| under(dir)) {
            return Some(Place::Chosen(name));
        }
        let repo = self.resolve.as_ref()?(path)?.to_ascii_lowercase();
        Some(match self.repos.iter().find(|(r, _)| *r == repo) {
            Some((_, name)) => Place::Chosen(name),
            None => Place::Other(repo),
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn projects(list: &[(&str, &[&str])]) -> Projects {
        let owned: Vec<(&str, Vec<String>)> =
            list.iter().map(|(name, paths)| (*name, paths.iter().map(|p| p.to_string()).collect())).collect();
        Projects::new(owned.iter().map(|(name, paths)| (*name, paths.as_slice())))
    }

    /// 选了的项目的名字
    fn of<'a>(p: &'a Projects, path: &str) -> Option<&'a str> {
        match p.place(path)? {
            Place::Chosen(name) => Some(name),
            Place::Other(_) => None,
        }
    }

    // 目录本身和子目录都算；只是前缀相同的兄弟目录不算
    #[test]
    fn a_directory_and_everything_under_it() {
        let p = projects(&[("harl", &["E:/code/harl", "/srv/harl/"])]);
        assert_eq!(of(&p, "E:/code/harl"), Some("harl"));
        assert_eq!(of(&p, "E:/code/harl/crates/harl"), Some("harl"));
        assert_eq!(of(&p, "/srv/harl/web"), Some("harl"));
        assert_eq!(of(&p, "E:/code/harl-cloud"), None);
        assert_eq!(of(&p, "E:/code"), None);
        assert_eq!(of(&p, ""), None);
    }

    // 和仪表盘的项目键同一个规则：斜杠方向、结尾斜杠、大小写都不影响
    #[test]
    fn slashes_and_case_do_not_matter() {
        let p = projects(&[("Harl", &[r"e:\Code\HARL\"])]);
        assert_eq!(of(&p, "E:/code/harl"), Some("Harl"));
        assert_eq!(of(&p, r"E:\CODE\harl\web"), Some("Harl"));
    }

    // 嵌套的目录各归各的：最长的那个赢，和配置里谁写在前面无关
    #[test]
    fn longest_directory_wins() {
        for list in [
            [("mono", &["/w/mono"][..]), ("web", &["/w/mono/apps/web"][..])],
            [("web", &["/w/mono/apps/web"][..]), ("mono", &["/w/mono"][..])],
        ] {
            let p = projects(&list);
            assert_eq!(of(&p, "/w/mono/apps/web/src"), Some("web"));
            assert_eq!(of(&p, "/w/mono/apps/api"), Some("mono"));
        }
    }

    // 根目录也能当项目：底下的全算
    #[test]
    fn root_directory() {
        let p = projects(&[("all", &["/"]), ("c", &["C:/"])]);
        assert_eq!(of(&p, "/home/me/x"), Some("all"));
        assert_eq!(of(&p, "/"), Some("all"));
        assert_eq!(of(&p, "C:/x"), Some("c"));
        assert_eq!(of(&p, "D:/x"), None);
    }

    // 按仓库认：目录不在列表里也算；目录先比，比上了就不看仓库
    #[test]
    fn by_repository() {
        let resolve: Resolve = Arc::new(|cwd: &str| match cwd {
            "/w/harl" | "/tmp/wt-1" => Some("github.com/Jannchie/harl".into()),
            "/w/other" => Some("github.com/a/other".into()),
            _ => None,
        });
        let p = projects(&[("pinned", &["/tmp/wt-1"])]).with_repos([("harl", "github.com/jannchie/HARL")], resolve);
        assert_eq!(of(&p, "/w/harl"), Some("harl"));
        assert_eq!(of(&p, "/tmp/wt-1"), Some("pinned"));
        assert_eq!(p.place("/w/other"), Some(Place::Other("github.com/a/other".into())));
        assert_eq!(of(&p, "/nowhere"), None);
    }
}
