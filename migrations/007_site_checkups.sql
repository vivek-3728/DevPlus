-- The website address a project is monitored at. It lives in its own table so
-- the existing projects table, its cache and its queries stay untouched.
CREATE TABLE project_sites (
    project_id INTEGER PRIMARY KEY REFERENCES projects(id) ON DELETE CASCADE,
    url TEXT NOT NULL CONSTRAINT project_sites_url_length CHECK (char_length(url) <= 2048),
    created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- One row per completed checkup. The summary columns support fast lists and
-- charts; the full report is kept in result. TIMESTAMPTZ (unlike the older
-- tables) stores an absolute moment, so cooldown and uptime maths do not depend
-- on the server's time zone.
CREATE TABLE site_checks (
    id BIGSERIAL PRIMARY KEY,
    project_id INTEGER NOT NULL REFERENCES projects(id) ON DELETE CASCADE,
    url TEXT NOT NULL,
    status VARCHAR(10) NOT NULL
        CONSTRAINT site_checks_status_check CHECK (status IN ('up', 'degraded', 'down')),
    score SMALLINT NOT NULL
        CONSTRAINT site_checks_score_check CHECK (score BETWEEN 0 AND 100),
    status_code SMALLINT,
    response_time_ms INTEGER,
    result JSONB NOT NULL,
    checked_at TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- History is always read newest-first for one project.
CREATE INDEX site_checks_project_checked_idx
    ON site_checks (project_id, checked_at DESC, id DESC);
