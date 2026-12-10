-- 0001_oss_velos_byoc_model.sql
-- Adds optional per-credential default model name for OSS BYOC Velos providers
-- (especially useful for OpenAI-compatible / Ollama / vLLM / LiteLLM endpoints).

ALTER TABLE velos_credentials
  ADD COLUMN IF NOT EXISTS default_model TEXT;
