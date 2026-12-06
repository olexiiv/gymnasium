-- База лічильника переглядів (Cloudflare D1, діалект SQLite).
-- Один рядок = скільки разів за день сторінку відкрили з певної країни/області.
-- IP-адрес, міст, браузерів тут немає й бути не повинно.

CREATE TABLE IF NOT EXISTS hits (
  day     TEXT    NOT NULL,             -- 2026-12-07 (київський час)
  path    TEXT    NOT NULL,             -- /novyny/sviatyi-mykolai/
  country TEXT    NOT NULL,             -- UA, PL, DE… ; XX — невідомо
  region  TEXT    NOT NULL,             -- UA-23 для України; «-» для інших країн
  n       INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, path, country, region)
);

-- Для лічильників на картках новин (SUM за path без фільтра за днем)
CREATE INDEX IF NOT EXISTS hits_path ON hits (path);
