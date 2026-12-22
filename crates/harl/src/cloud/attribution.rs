//! 每个 turn 属于哪个项目：看这一轮实际动了哪些目录（`TurnStat::places`），不只看会话启动的目录。规则见 docs/cloud.md「项目」。
//!
//! 一轮里每个地方得分 = 编辑 × `EDIT` + 其余，分最高的是这一轮的项目；平手留在上一轮的项目。没有线索的 turn 沿用上一轮。
//! 会话启动的目录本身就在某个仓库里时，别处只有编辑算分：顺手读几个文件、跑个命令不会把这一轮搬走，
//! 搬过去之后（上一轮已经在那边）才和自己家一样全算。
//!
//! 第一轮之前"上一轮"是谁，按顺序取：派发这个子 agent 的那一轮、启动目录、后面第一个有线索的 turn。
//! 启动目录排在后面的 turn 前头，是因为它是当时就有的事实；在家目录这种不属于任何项目的地方启动时才往后找，
//! 开头的讨论多半是在说马上要动手的那个项目。

use std::collections::{BTreeMap, HashMap};

use chrono::{DateTime, Utc};

use harl_core::normalize::{self, path_key};
use harl_core::places::Places;

use super::projects::{Place, Projects};
use crate::derived::Snapshot;

/// 一次编辑顶几次读取或命令
const EDIT: u32 = 5;

/// 每个快照的每个 turn（顺序同 `turn_stats`）属于哪个选了的项目；不属于的是 None
pub fn attribute<'a>(snapshots: &[Snapshot], projects: &'a Projects) -> Vec<Vec<Option<&'a str>>> {
    if projects.is_empty() {
        return snapshots.iter().map(|s| vec![None; s.stats.turn_stats.len()]).collect();
    }
    let mut sessions = HashMap::new();
    for (i, s) in snapshots.iter().enumerate() {
        if let Some(p) = normalize::by_name(&s.rec.provider) {
            let id = p.normalizer(&s.rec.source).identity().0;
            sessions.entry((s.rec.machine.as_str(), id)).or_insert(i);
        }
    }
    let mut a = Attribution {
        snapshots,
        projects,
        sessions,
        known: HashMap::new(),
        done: snapshots.iter().map(|_| None).collect(),
    };
    (0..snapshots.len()).for_each(|i| a.session(i));
    let chosen = |p: Option<Place<'a>>| match p {
        Some(Place::Chosen(name)) => Some(name),
        _ => None,
    };
    a.done.into_iter().map(|turns| turns.unwrap_or_default().into_iter().map(chosen).collect()).collect()
}

struct Attribution<'s, 'a> {
    snapshots: &'s [Snapshot],
    projects: &'a Projects,
    /// (机器, 会话 id) → 快照下标，找父会话用
    sessions: HashMap<(&'s str, String), usize>,
    /// 认过的路径
    known: HashMap<&'s str, Option<Place<'a>>>,
    /// 算好的会话；正在算的先放一个空的，父链成环时就当没有父会话
    done: Vec<Option<Vec<Option<Place<'a>>>>>,
}

impl<'s, 'a> Attribution<'s, 'a> {
    fn place(&mut self, path: &'s str) -> Option<Place<'a>> {
        let projects = self.projects;
        self.known.entry(path).or_insert_with(|| projects.place(path)).clone()
    }

    fn session(&mut self, i: usize) {
        if self.done[i].is_some() {
            return;
        }
        self.done[i] = Some(Vec::new());
        let snapshots = self.snapshots;
        let Snapshot { stats, head, .. } = &snapshots[i];
        let cwd = head.cwd.as_deref().filter(|c| !c.is_empty());
        let mut home = cwd.and_then(|c| self.place(c));
        // 启动目录不在认得的仓库里，但也不是家目录这种什么都装的地方：它自己就是一个地方，免得读一下别的仓库就被搬走
        if let (None, Some(c)) = (&home, cwd) {
            home = Some(path_key(c)).filter(|key| !holds_everything(key)).map(Place::Other);
        }
        let mut current = self.dispatched_from(i).or_else(|| home.clone());
        let mut turns = Vec::with_capacity(stats.turn_stats.len());
        for t in &stats.turn_stats {
            if let Some(p) = self.turn(&t.places, home.as_ref(), current.as_ref()) {
                current = Some(p);
            }
            turns.push(current.clone());
        }
        if let Some(first) = turns.iter().position(Option::is_some) {
            let p = turns[first].clone();
            turns[..first].fill(p);
        }
        self.done[i] = Some(turns);
    }

    /// 派发这个子 agent 的那一轮的项目：父会话里不晚于它第一轮的最后一轮
    fn dispatched_from(&mut self, i: usize) -> Option<Place<'a>> {
        let snapshots = self.snapshots;
        let s = &snapshots[i];
        let parent = *self.sessions.get(&(s.rec.machine.as_str(), s.head.parent.clone()?))?;
        self.session(parent);
        let start = s.stats.turn_stats.iter().filter_map(|t| t.ts).min()?;
        let turns = &snapshots[parent].stats.turn_stats;
        let before = |t: &(usize, DateTime<Utc>)| t.1 <= start;
        let (at, _) =
            turns.iter().enumerate().filter_map(|(k, t)| Some((k, t.ts?))).filter(before).max_by_key(|t| t.1)?;
        self.done[parent].as_ref()?.get(at)?.clone()
    }

    /// 这一轮动得最多的地方；没有线索是 None
    fn turn(&mut self, places: &'s Places, home: Option<&Place<'a>>, current: Option<&Place<'a>>) -> Option<Place<'a>> {
        let mut scores: BTreeMap<Place<'a>, u32> = BTreeMap::new();
        for (path, t) in places {
            // 启动目录自己是一个地方（见 `session`）时：底下认不出的算它，底下的仓库也不算别处
            let inside = matches!(home, Some(Place::Other(dir)) if under(path, dir));
            let Some(place) = self.place(path).or_else(|| home.filter(|_| inside).cloned()) else { continue };
            let settled = home.is_none() || inside || Some(&place) == home || Some(&place) == current;
            let score = t.edits * EDIT + if settled { t.touches } else { 0 };
            if score > 0 {
                *scores.entry(place).or_default() += score;
            }
        }
        // 平手：上一轮的项目，再是启动目录的，再按名字，好让同样的数据每次算出一样的结果
        let rank = |p: &Place<'a>| (Some(p) == current, Some(p) == home);
        scores.into_iter().rev().max_by_key(|(p, n)| (*n, rank(p))).map(|(p, _)| p)
    }
}

/// `path` 是不是 `dir`（`path_key` 的写法）或它底下的
fn under(path: &str, dir: &str) -> bool {
    path_key(path).strip_prefix(dir).is_some_and(|r| r.is_empty() || r.starts_with('/'))
}

/// 家目录和根目录：在这里启动说明不了在做哪个项目。别的机器的会话也要认，所以看写法，不看本机的家目录在哪
fn holds_everything(key: &str) -> bool {
    let rest = key.split_once(':').map_or(key, |(_, rest)| rest);
    let segs: Vec<&str> = rest.split('/').filter(|s| !s.is_empty()).collect();
    matches!(segs.as_slice(), [] | ["root"] | ["users" | "home", _])
}

#[cfg(test)]
mod tests {
    use std::sync::Arc;

    use serde_json::json;

    use harl_core::places::Touch;
    use harl_core::stats::{SessionStats, TurnStat};

    use super::*;
    use crate::head::Head;

    const HOME: &str = "C:/Users/me";

    /// `/code/<名字>` 各是一个仓库；选了 pulse、sweep、harl，没选 other
    fn chosen() -> Projects {
        let resolve = Arc::new(|p: &str| {
            let name = p.strip_prefix("E:/code/")?.split('/').next()?;
            ["pulse", "sweep", "harl", "other"].contains(&name).then(|| format!("github.com/me/{name}"))
        });
        let repos =
            [("pulse", "github.com/me/pulse"), ("sweep", "github.com/me/sweep"), ("harl", "github.com/me/harl")];
        Projects::default().with_repos(repos, resolve)
    }

    /// 一轮：[(目录, 编辑, 其余)]，目录写在 `E:/code/` 后面的部分
    fn turn(minute: u32, places: &[(&str, u32, u32)]) -> TurnStat {
        let places = places
            .iter()
            .map(|(p, edits, touches)| (format!("E:/code/{p}"), Touch { edits: *edits, touches: *touches }));
        let ts = format!("2026-10-14T09:{minute:02}:00Z").parse().ok();
        TurnStat { ts, places: places.collect(), ..Default::default() }
    }

    fn session(id: &str, parent: Option<&str>, cwd: &str, turns: Vec<TurnStat>) -> Snapshot {
        let rec = serde_json::from_value(json!({
            "v": 3, "provider": "claude-code", "machine": "m", "source": format!("/h/.claude/projects/p/{id}.jsonl"),
            "tree": id, "blob": "b", "size": 0, "lines": 0, "mtime": "2026-10-14T00:00:00Z", "captured_at": "2026-10-14T00:00:00Z",
        }))
        .unwrap();
        let head = Head { cwd: Some(cwd.into()), parent: parent.map(String::from), ..Default::default() };
        Snapshot {
            rec,
            stats: Arc::new(SessionStats { turn_stats: turns, ..Default::default() }),
            head: Arc::new(head),
        }
    }

    /// 各会话各轮的项目，不属于任何项目的写 `-`
    fn of(sessions: &[Snapshot]) -> Vec<String> {
        let p = chosen();
        let all = attribute(sessions, &p);
        all.iter().map(|t| t.iter().map(|p| p.unwrap_or("-")).collect::<Vec<_>>().join(" ")).collect()
    }

    fn solo(cwd: &str, turns: Vec<TurnStat>) -> String {
        of(&[session("s", None, cwd, turns)]).remove(0)
    }

    // 家目录里的会话先后做几个项目：各轮归各轮的；没线索的沿用上一轮，开头的用后面第一个有线索的
    #[test]
    fn a_session_across_projects() {
        let turns = vec![
            turn(0, &[]),
            // 认不出是哪的目录不算线索
            turn(1, &[("gone", 9, 9)]),
            turn(2, &[("pulse", 0, 3)]),
            turn(3, &[]),
            turn(4, &[("sweep/src", 2, 0), ("pulse", 0, 8)]),
            turn(5, &[]),
            // 平手留在上一轮的项目
            turn(6, &[("pulse", 0, 2), ("sweep", 0, 2)]),
            // 没选的仓库也是一个去处，不会算到上一个项目头上
            turn(7, &[("other", 0, 1)]),
            turn(8, &[]),
        ];
        assert_eq!(solo(HOME, turns), "pulse pulse pulse pulse sweep sweep sweep - -");
        assert_eq!(solo(HOME, vec![turn(0, &[])]), "-");
    }

    // 启动目录已经在仓库里：读别处、在别处跑命令都不搬，编辑占多数才搬；搬过去之后没线索的沿用，回来干活就回来
    #[test]
    fn a_session_inside_a_repository() {
        let turns = vec![
            turn(0, &[]),
            turn(1, &[("sweep", 0, 50)]),
            turn(2, &[("sweep", 1, 50), ("harl", 0, 6)]),
            turn(3, &[("sweep", 2, 0), ("harl", 1, 0)]),
            turn(4, &[]),
            turn(5, &[("sweep", 0, 1)]),
            turn(6, &[("harl", 0, 1)]),
        ];
        assert_eq!(solo("E:/code/harl/web", turns), "harl harl harl sweep sweep sweep harl");
    }

    // 启动目录不在仓库里也不是家目录：它自己算一个地方，读一下选了的项目不会把会话搬过去；它底下的仓库不算别处
    #[test]
    fn a_directory_without_a_repository() {
        assert_eq!(solo("E:/code/notes", vec![turn(0, &[("harl", 0, 5)]), turn(1, &[("notes/a", 0, 1)])]), "- -");
        assert_eq!(solo("E:/code/notes", vec![turn(0, &[("harl", 1, 0)]), turn(1, &[("notes/a", 0, 1)])]), "harl -");
        let turns =
            vec![turn(0, &[]), turn(1, &[("harl", 0, 5), ("x", 0, 1)]), turn(2, &[("x", 0, 9), ("harl", 0, 1)])];
        assert_eq!(solo("E:/code", turns), "- harl -");
        for (dir, want) in [
            ("c:/users/me", true),
            ("/home/me", true),
            ("/root", true),
            ("e:", true),
            ("", true),
            ("e:/code", false),
            ("/home/me/x", false),
        ] {
            assert_eq!(holds_everything(dir), want, "{dir}");
        }
    }

    // 子 agent：同一套规则；自己没线索时跟着派发它的那一轮，几层都行。父会话排在后面、父链成环也不出错
    #[test]
    fn subagents_follow_the_dispatching_turn() {
        let parent = vec![turn(0, &[("pulse", 1, 0)]), turn(10, &[("sweep", 1, 0)]), turn(20, &[("pulse", 1, 0)])];
        let got = of(&[
            session("grandchild", Some("child"), HOME, vec![turn(16, &[])]),
            session("child", Some("main"), HOME, vec![turn(15, &[])]),
            session("own", Some("main"), HOME, vec![turn(15, &[]), turn(16, &[("harl", 0, 1)])]),
            // 启动目录在仓库里的父会话正在改别的仓库：没线索的子 agent 跟着那一轮，不跟目录
            session("inside", Some("main"), "E:/code/harl", vec![turn(15, &[]), turn(16, &[("harl", 0, 1)])]),
            session("orphan", Some("missing"), "E:/code/harl", vec![turn(15, &[])]),
            session("main", None, HOME, parent),
            session("loop-a", Some("loop-b"), HOME, vec![turn(0, &[])]),
            session("loop-b", Some("loop-a"), HOME, vec![turn(0, &[("harl", 0, 1)])]),
        ]);
        assert_eq!(got[..6], ["sweep", "sweep", "sweep harl", "sweep harl", "harl", "pulse sweep pulse"]);
        assert_eq!(got[7], "harl");
    }
}
