-- Opaque research's final reports (user 2026-11-30: "项目没有'结题报告'吗？"; "邮箱里放通知，双清观里放报告存档，玩家
-- 可以选择删除"): the application a project was approved on (to read again while it runs, and in its report), and the
-- reports kept until the player deletes them (the newest 50).
ALTER TABLE opaque_research_projects ADD COLUMN application TEXT;
CREATE TABLE opaque_research_reports (
	id TEXT PRIMARY KEY,
	player_id TEXT NOT NULL,
	hero_id TEXT NOT NULL,
	hero_name TEXT NOT NULL,
	tier INTEGER NOT NULL CHECK (tier BETWEEN 1 AND 4),
	target INTEGER NOT NULL CHECK (target BETWEEN 0 AND 255),
	grp INTEGER NOT NULL CHECK (grp >= 0),
	promise INTEGER NOT NULL CHECK (promise IN (0, 1)),
	rate REAL NOT NULL CHECK (rate >= 0),
	offset INTEGER NOT NULL,
	points REAL NOT NULL CHECK (points >= 0),
	before INTEGER NOT NULL CHECK (before >= 0),
	after INTEGER NOT NULL CHECK (after >= 0),
	elsewhere INTEGER NOT NULL CHECK (elsewhere IN (0, 1)),
	exp INTEGER NOT NULL CHECK (exp >= 0),
	started_at INTEGER NOT NULL,
	ended_at INTEGER NOT NULL,
	application TEXT
);
CREATE INDEX opaque_research_reports_player ON opaque_research_reports (player_id, ended_at);
