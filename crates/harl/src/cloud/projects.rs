//! 用户选了要带着名字上传的项目（config.toml 的 `[[cloud.projects]]`）：会话的工作目录 → 项目名。
//!
//! 纯计算。目录只在本机用来比对，离开机器的只有用户起的那个名字；没选的项目不出现在任何一行里。

use harl_core::normalize::path_key;

/// 配置里的项目，整理成好查的样子
#[derive(Default, Debug, Clone)]
pub struct Projects {
    /// (目录的键, 项目名)，键长的在前：从头找，第一个对上的就是最长的那个
    dirs: Vec<(String, String)>,
}

impl Projects {
    /// 每项是 (名字, 目录们)，照配置里的写法给。名字和目录合不合规矩由 `config::load` 管，这里不再查
    pub fn new<'a>(projects: impl IntoIterator<Item = (&'a str, &'a [String])>) -> Self {
        let each = projects.into_iter().flat_map(|(name, paths)| paths.iter().map(move |p| (path_key(p), name.into())));
        let mut dirs: Vec<(String, String)> = each.collect();
        // 稳定排序：一样长的保持配置里的先后
        dirs.sort_by_key(|(dir, _)| std::cmp::Reverse(dir.len()));
        Self { dirs }
    }

    /// 这个工作目录属于哪个项目：配置的目录本身和它底下的任何一层都算，比的是 `path_key`（和仪表盘的项目分组同一个规则，
    /// 不分大小写）；几个目录都对得上取最长的。没有工作目录的会话不属于任何项目
    pub fn of(&self, cwd: Option<&str>) -> Option<&str> {
        let cwd = path_key(cwd.filter(|c| !c.is_empty())?);
        let under = |dir: &str| cwd.strip_prefix(dir).is_some_and(|rest| rest.is_empty() || rest.starts_with('/'));
        self.dirs.iter().find(|(dir, _)| under(dir)).map(|(_, name)| name.as_str())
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

    // 目录本身和子目录都算；只是前缀相同的兄弟目录不算
    #[test]
    fn a_directory_and_everything_under_it() {
        let p = projects(&[("harl", &["E:/code/harl", "/srv/harl/"])]);
        assert_eq!(p.of(Some("E:/code/harl")), Some("harl"));
        assert_eq!(p.of(Some("E:/code/harl/crates/harl")), Some("harl"));
        assert_eq!(p.of(Some("/srv/harl/web")), Some("harl"));
        assert_eq!(p.of(Some("E:/code/harl-cloud")), None);
        assert_eq!(p.of(Some("E:/code")), None);
        assert_eq!(p.of(Some("")), None);
        assert_eq!(p.of(None), None);
    }

    // 和仪表盘的项目键同一个规则：斜杠方向、结尾斜杠、大小写都不影响
    #[test]
    fn slashes_and_case_do_not_matter() {
        let p = projects(&[("Harl", &[r"e:\Code\HARL\"])]);
        assert_eq!(p.of(Some("E:/code/harl")), Some("Harl"));
        assert_eq!(p.of(Some(r"E:\CODE\harl\web")), Some("Harl"));
    }

    // 嵌套的目录各归各的：最长的那个赢，和配置里谁写在前面无关
    #[test]
    fn longest_directory_wins() {
        for list in [
            [("mono", &["/w/mono"][..]), ("web", &["/w/mono/apps/web"][..])],
            [("web", &["/w/mono/apps/web"][..]), ("mono", &["/w/mono"][..])],
        ] {
            let p = projects(&list);
            assert_eq!(p.of(Some("/w/mono/apps/web/src")), Some("web"));
            assert_eq!(p.of(Some("/w/mono/apps/api")), Some("mono"));
        }
    }

    // 根目录也能当项目：底下的全算
    #[test]
    fn root_directory() {
        let p = projects(&[("all", &["/"]), ("c", &["C:/"])]);
        assert_eq!(p.of(Some("/home/me/x")), Some("all"));
        assert_eq!(p.of(Some("/")), Some("all"));
        assert_eq!(p.of(Some("C:/x")), Some("c"));
        assert_eq!(p.of(Some("D:/x")), None);
    }
}
