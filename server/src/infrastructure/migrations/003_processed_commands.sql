CREATE TABLE IF NOT EXISTS processed_commands (
  command_id TEXT PRIMARY KEY,
  junction_id TEXT NOT NULL REFERENCES junctions(id),
  outcome_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
