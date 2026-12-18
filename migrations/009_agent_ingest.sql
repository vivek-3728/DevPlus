-- Data sent by the DevPulse SDK from inside a user's own application.

-- An API key identifies one project. Only a SHA-256 hash is stored, so a database
-- leak does not reveal usable keys; the key itself is shown once, when created.
CREATE TABLE project_api_keys (
    id BIGSERIAL PRIMARY KEY,
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    name VARCHAR(60) NOT NULL,
    key_hash CHAR(64) NOT NULL CONSTRAINT project_api_keys_hash_unique UNIQUE,
    key_prefix VARCHAR(16) NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_used_at TIMESTAMPTZ,
    revoked_at TIMESTAMPTZ
);
CREATE INDEX project_api_keys_project_idx ON project_api_keys (project_id);

-- A periodic health snapshot from the app (memory, event loop, request timings).
CREATE TABLE agent_metrics (
    id BIGSERIAL PRIMARY KEY,
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    recorded_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    data JSONB NOT NULL
);
CREATE INDEX agent_metrics_project_time_idx ON agent_metrics (project_id, recorded_at DESC);

-- Errors are grouped by a fingerprint, so one bug that happens a thousand times
-- is one row with a count rather than a thousand rows.
CREATE TABLE agent_errors (
    id BIGSERIAL PRIMARY KEY,
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    fingerprint CHAR(40) NOT NULL,
    name VARCHAR(120) NOT NULL,
    message TEXT NOT NULL,
    stack TEXT,
    route VARCHAR(200),
    occurrences INTEGER NOT NULL DEFAULT 1,
    first_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    last_seen_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    CONSTRAINT agent_errors_project_fingerprint_unique UNIQUE (project_id, fingerprint)
);
CREATE INDEX agent_errors_project_seen_idx ON agent_errors (project_id, last_seen_at DESC);
