-- Scheduled monitoring: how often to check a site, where to send alerts, and the
-- small amount of state the alert rules need between checks.
ALTER TABLE project_sites
    ADD COLUMN check_interval_minutes INTEGER
        CONSTRAINT project_sites_interval_check
        CHECK (check_interval_minutes IS NULL
               OR check_interval_minutes IN (5, 10, 15, 30, 60, 360, 1440)),
    ADD COLUMN next_check_at TIMESTAMPTZ,
    ADD COLUMN webhook_url TEXT
        CONSTRAINT project_sites_webhook_length CHECK (char_length(webhook_url) <= 2048),
    ADD COLUMN consecutive_failures INTEGER NOT NULL DEFAULT 0,
    ADD COLUMN last_alerted_status VARCHAR(10),
    ADD COLUMN cert_alerted_at TIMESTAMPTZ;

-- The scheduler looks for due sites on every tick, so index only the sites that
-- are actually monitored.
CREATE INDEX project_sites_due_idx
    ON project_sites (next_check_at)
    WHERE check_interval_minutes IS NOT NULL;

-- Scheduled checks run far more often than manual ones. Old checks keep their
-- summary columns (enough for uptime and charts) but drop the bulky full report,
-- so the report column must be allowed to be empty.
ALTER TABLE site_checks ALTER COLUMN result DROP NOT NULL;
ALTER TABLE site_checks
    ADD COLUMN trigger VARCHAR(10) NOT NULL DEFAULT 'manual'
        CONSTRAINT site_checks_trigger_check CHECK (trigger IN ('manual', 'scheduled'));
