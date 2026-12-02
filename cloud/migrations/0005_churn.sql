-- 编辑工具增删的行数、字符数（上传格式 schema 3 起有）。旧客户端报的行没有这几个数，记 0；
-- 客户端升级后统计口径变了，会把全部小时重报一遍，历史随之补齐。

ALTER TABLE activity ADD COLUMN lines_added INTEGER NOT NULL DEFAULT 0;
ALTER TABLE activity ADD COLUMN lines_removed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE activity ADD COLUMN chars_added INTEGER NOT NULL DEFAULT 0;
ALTER TABLE activity ADD COLUMN chars_removed INTEGER NOT NULL DEFAULT 0;

ALTER TABLE project_activity ADD COLUMN lines_added INTEGER NOT NULL DEFAULT 0;
ALTER TABLE project_activity ADD COLUMN lines_removed INTEGER NOT NULL DEFAULT 0;
ALTER TABLE project_activity ADD COLUMN chars_added INTEGER NOT NULL DEFAULT 0;
ALTER TABLE project_activity ADD COLUMN chars_removed INTEGER NOT NULL DEFAULT 0;
