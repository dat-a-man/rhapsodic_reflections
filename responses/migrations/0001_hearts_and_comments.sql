-- One row per reader who hearted an essay. "visitor" is a random id kept in
-- the reader's browser; nothing about who they are.
CREATE TABLE hearts (
  page       TEXT NOT NULL,
  visitor    TEXT NOT NULL,
  created_at TEXT NOT NULL,
  PRIMARY KEY (page, visitor)
);

CREATE TABLE comments (
  id         INTEGER PRIMARY KEY AUTOINCREMENT,
  page       TEXT NOT NULL,
  name       TEXT NOT NULL,
  body       TEXT NOT NULL,
  created_at TEXT NOT NULL,
  who        TEXT NOT NULL  -- scrambled internet address, only for slowing down floods
);
CREATE INDEX comments_by_page ON comments (page, id);

-- Recent hearts and comments per connection, for the speed limits. Cleared daily.
CREATE TABLE events (
  who  TEXT NOT NULL,
  kind TEXT NOT NULL,
  at   INTEGER NOT NULL
);
CREATE INDEX events_by_who ON events (who, kind, at);
CREATE INDEX events_by_age ON events (at);
