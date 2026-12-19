-- Workbench-managed AI provider configuration (API key encrypted at rest by the Worker).
CREATE TABLE IF NOT EXISTS ai_provider_config (
  id TEXT PRIMARY KEY,
  provider TEXT NOT NULL,
  encrypted_api_key TEXT NOT NULL,
  base_url TEXT NOT NULL,
  models_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
