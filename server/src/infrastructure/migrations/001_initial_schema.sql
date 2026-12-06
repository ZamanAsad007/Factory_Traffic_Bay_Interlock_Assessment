CREATE TABLE IF NOT EXISTS junctions (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  config_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS junction_state (
  junction_id TEXT PRIMARY KEY REFERENCES junctions(id),
  version INTEGER NOT NULL,
  state_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS queue_entries (
  junction_id TEXT NOT NULL REFERENCES junctions(id),
  vehicle_id TEXT NOT NULL,
  direction TEXT NOT NULL,
  vehicle_type TEXT NOT NULL,
  arrived_at INTEGER NOT NULL,
  PRIMARY KEY (junction_id, vehicle_id)
);

CREATE TABLE IF NOT EXISTS vehicle_tracks (
  junction_id TEXT NOT NULL REFERENCES junctions(id),
  vehicle_id TEXT NOT NULL,
  last_seq INTEGER NOT NULL,
  PRIMARY KEY (junction_id, vehicle_id)
);

CREATE TABLE IF NOT EXISTS processed_events (
  event_id TEXT PRIMARY KEY,
  junction_id TEXT NOT NULL REFERENCES junctions(id),
  outcome TEXT NOT NULL,
  received_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS controller_commands (
  command_id TEXT PRIMARY KEY,
  junction_id TEXT NOT NULL REFERENCES junctions(id),
  desired_json TEXT NOT NULL,
  status TEXT NOT NULL,
  sent_at INTEGER NOT NULL,
  resolved_at INTEGER
);

CREATE TABLE IF NOT EXISTS audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  junction_id TEXT NOT NULL REFERENCES junctions(id),
  type TEXT NOT NULL,
  direction TEXT,
  mode TEXT,
  actor TEXT,
  details_json TEXT
);

CREATE INDEX IF NOT EXISTS idx_audit_junction_ts ON audit_log (junction_id, ts);
CREATE INDEX IF NOT EXISTS idx_audit_type ON audit_log (junction_id, type);
