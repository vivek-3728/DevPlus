-- Proof that the person who added a site controls it, and an optional public status page.
ALTER TABLE project_sites
    ADD COLUMN IF NOT EXISTS verification_token TEXT,
    ADD COLUMN IF NOT EXISTS verified_at TIMESTAMPTZ,
    -- Verification belongs to one hostname. Pointing the project at another host clears it.
    ADD COLUMN IF NOT EXISTS verified_host TEXT,
    ADD COLUMN IF NOT EXISTS status_slug TEXT,
    ADD COLUMN IF NOT EXISTS status_public BOOLEAN NOT NULL DEFAULT FALSE;

CREATE UNIQUE INDEX IF NOT EXISTS project_sites_status_slug_idx
    ON project_sites (status_slug) WHERE status_slug IS NOT NULL;

-- Scheduled checks now require verification, so any schedule set earlier is paused
-- until the owner verifies the site.
UPDATE project_sites
SET check_interval_minutes = NULL, next_check_at = NULL
WHERE verified_at IS NULL AND check_interval_minutes IS NOT NULL;
