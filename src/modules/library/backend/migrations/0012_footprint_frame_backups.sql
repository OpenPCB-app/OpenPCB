-- 0012_footprint_frame_backups.sql
-- Footprints imported from KiCad used to be stored Y-down, which mirrors the
-- part (KF1). The library converts those rows on start-up; this table keeps
-- each row's previous data_json, once, so a conversion can be undone.

CREATE TABLE IF NOT EXISTS library_footprint_frame_backups (
  footprint_id TEXT PRIMARY KEY NOT NULL,
  data_json TEXT NOT NULL,
  backed_up_at TEXT NOT NULL
);
