-- 4文字のコードで端末どうしの履歴をまとめる（docs/sync.md）。history_events の行は書き換えない。
-- 端末（x-history-id）が「グループ」に入り、同じグループの端末の解答を全部受け取る。まとめるときは、この2つの表の
-- group_id を書き換えるだけでよい。group_id は、そのグループを最初に作った端末の ID。
--   code_hash : コードの SHA-256。コードそのものは保存しない。1つのグループに複数のコードがありうる
CREATE TABLE history_codes (
  code_hash TEXT PRIMARY KEY,
  group_id  TEXT NOT NULL
) WITHOUT ROWID;
CREATE TABLE history_members (
  device_id TEXT PRIMARY KEY,
  group_id  TEXT NOT NULL
) WITHOUT ROWID;
CREATE INDEX history_members_group ON history_members (group_id);

-- 端末は「前回の seq より後」だけを受け取るので、索引を (device_id, seq) にする。
-- 古い版が使う GET /api/history の集計も、この索引の device_id で絞れる。
CREATE INDEX history_events_device_seq ON history_events (device_id, seq);
DROP INDEX history_events_device_problem;
