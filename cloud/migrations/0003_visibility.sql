-- 可见性：每个"面"（totals / models / providers / activity）一个级别。没写的面是私有。
-- visibility 是 JSON：{"totals":"public","models":"link"}。
-- read_key 是"凭链接"用的只读 key，明文存：设置页和徽章制作页要把它拼进地址里再给用户看，
-- 它只能读到设成"凭链接"的那几个面，重置一次旧链接就全部失效。

ALTER TABLE users ADD COLUMN visibility TEXT NOT NULL DEFAULT '{}';
ALTER TABLE users ADD COLUMN read_key TEXT;

-- 价格表：数据里出现过的每个模型在价格目录里的价格（llm-pricing 的 PriceSchedule，JSON）。
-- 由 scripts/prices.ts 从在线目录取出来写进这里（CI 每天跑），Worker 只读：
-- 完整的目录有几 MB，不适合在每个 Worker 实例里下载和解析，而库里内置的那份快照认不出新出的模型。
CREATE TABLE prices (
  model      TEXT PRIMARY KEY,
  schedule   TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
