-- Lightweight, pseudonymous setup and Listen funnel events so drop-offs
-- during first-run setup can be seen without recording account identity or Live set content.
CREATE TABLE onboarding_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  install_id TEXT NOT NULL,
  event TEXT NOT NULL,
  from_step TEXT,
  to_step TEXT,
  elapsed_ms INTEGER,
  error_kind TEXT,
  app_version TEXT,
  os_version TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX onboarding_events_time ON onboarding_events(created_at);
CREATE INDEX onboarding_events_install ON onboarding_events(install_id, created_at);
