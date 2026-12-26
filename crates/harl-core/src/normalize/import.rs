//! 导入的统计（见 `crate::import`）在归一化这一层的样子：一行一个 Meta 事件，会话头从里面取 `cwd`。
//!
//! 记录上的 provider 是会话真正的来源（`claude-code`……），所以不在 `PROVIDERS` 里，靠 source 的开头认（`of`）。

use serde_json::{Map, Value};

use super::{Agent, AgentKind, LineNormalizer, Provider};
use crate::event::{Event, Prov};

/// 导入的会话 source 的开头。真的文件路径不会长这样
pub const SCHEME: &str = "import:/";

pub static PROVIDER: Provider = Provider {
    name: "import",
    owns: is_imported,
    default_roots: |_| Vec::new(),
    new: |path| Box::new(Normalizer { path: path.to_string() }),
    superseded_by: |_| Vec::new(),
    mirror_id: |_| None,
    // 一行是整个会话，不能当一行一事件接着上次算
    unfold: Some(|raw| raw),
};

pub fn is_imported(source: &str) -> bool {
    source.starts_with(SCHEME)
}

/// `import:/<provider>/<会话>[/<子 agent>]` → (会话, 子 agent)
pub(super) fn ids(source: &str) -> (&str, Option<&str>) {
    let rest = source.strip_prefix(SCHEME).and_then(|r| r.split_once('/')).map_or(source, |(_, id)| id);
    rest.split_once('/').map_or((rest, None), |(s, a)| (s, Some(a)))
}

struct Normalizer {
    path: String,
}

impl LineNormalizer for Normalizer {
    fn identity(&self) -> (String, Option<String>) {
        match ids(&self.path) {
            (s, None) => (s.to_string(), None),
            (s, Some(a)) => (format!("{s}/{a}"), Some(s.to_string())),
        }
    }

    fn line(&mut self, seq: u32, obj: Map<String, Value>, prov: Prov) -> Event {
        let (session, parent_session) = self.identity();
        Event { provider: PROVIDER.name, session, parent_session, seq, prov, ext: obj, ..Default::default() }
    }

    /// 没有内容可看，不进会话列表
    fn agent(&self) -> Agent {
        Agent { kind: AgentKind::Empty, ..Default::default() }
    }
}
