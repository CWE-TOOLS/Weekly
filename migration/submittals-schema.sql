-- Submittal Tracker: one row per project the CAD drafters are doing a submittal for.
-- Replaces the "Submittal-Tracker" Google Sheet.
--
-- How rows get here:
--   * Automatically: every portal project with a PM assigned gets a row, the
--     moment the PM is set (trigger below) — plus a one-time backfill of the
--     projects that already have a PM.
--   * Seed: the rows typed into the old Google Sheet. These have no Job # yet;
--     a PM links each one by typing the Job # on the page (the page then
--     merges it into the auto-created row for that project, if one exists).
--
-- Kickoff and Need By are NOT stored here: the page reads
-- projects.project_date (Kickoff) and projects.need_by_date (Need By) live via
-- project_number. need_by_manual is only a fallback shown while a row has no
-- Job # (it carries the Need By dates from the old sheet).
--
-- Status, Days To Start CAD, Days To Complete and Days Until Need By are
-- calculated on the page, as the sheet did.
--
-- Idempotent so it can be re-run safely.

BEGIN;

CREATE TABLE IF NOT EXISTS submittals (
    id                      UUID PRIMARY KEY DEFAULT gen_random_uuid(),
    project_number          TEXT UNIQUE REFERENCES projects(project_number) ON DELETE CASCADE,
    person                  TEXT NOT NULL DEFAULT '',   -- CAD drafter
    job_name                TEXT NOT NULL DEFAULT '',   -- only used while unlinked; linked rows show projects.project_name
    need_by_manual          DATE,                       -- only used while unlinked
    start_date              DATE,
    completion_date         DATE,
    revision_request_date   DATE,
    revised_submittal_date  DATE,
    notes                   TEXT NOT NULL DEFAULT '',
    created_at              TIMESTAMPTZ DEFAULT now(),
    updated_at              TIMESTAMPTZ DEFAULT now()
);

CREATE INDEX IF NOT EXISTS submittals_person_idx ON submittals(person);

ALTER TABLE submittals ENABLE ROW LEVEL SECURITY;

DROP POLICY IF EXISTS "Allow all access to submittals" ON submittals;
CREATE POLICY "Allow all access to submittals"
    ON submittals
    FOR ALL
    TO anon, authenticated
    USING (true)
    WITH CHECK (true);

-- PostgREST role grants. Tables created via raw SQL do NOT get these
-- automatically, which surfaces as a 401 from the REST API even with
-- permissive RLS.
GRANT SELECT, INSERT, UPDATE, DELETE ON TABLE submittals TO anon, authenticated;

-- ---------------------------------------------------------------------------
-- Seed: the rows from the Submittal-Tracker Google Sheet as of 2026-11-30.
-- Skipped if the table already has rows.
-- ---------------------------------------------------------------------------
INSERT INTO submittals (person, job_name, need_by_manual, start_date, completion_date, revision_request_date, revised_submittal_date, notes)
SELECT * FROM (VALUES
    ('Ahmed', 'Quakertown ES Stairs',        DATE '2027-10-01', NULL::date,        NULL::date,        NULL::date,        NULL::date,        ''),
    ('Ahmed', 'Jane St Treads',              DATE '2027-01-01', DATE '2026-09-28', DATE '2026-10-30', DATE '2026-10-05', NULL,              'Awaiting revisions'),
    ('Ahmed', 'Hatzel & Buehler',            DATE '2026-11-10', DATE '2026-10-12', DATE '2026-10-16', NULL,              NULL,              'Approved'),
    ('Ahmed', 'Pop Mart',                    DATE '2027-01-01', DATE '2026-09-15', DATE '2026-10-15', NULL,              NULL,              'Approved'),
    ('Ahmed', 'Paper Mill Playhouse',        DATE '2027-04-01', DATE '2026-10-15', DATE '2026-10-22', NULL,              NULL,              'Awaiting revisions'),
    ('Ahmed', 'Asbury Park Hotel',           DATE '2027-03-01', DATE '2026-11-12', DATE '2026-11-13', NULL,              NULL,              'Approved'),
    ('Islam', 'Jane St 15th & 16th Floor',   DATE '2027-02-01', DATE '2026-07-08', DATE '2026-07-09', DATE '2026-10-23', DATE '2026-10-23', 'waiting on 16h fl tile approval'),
    ('Islam', 'Omaha (Waiting on VIF)',      DATE '2027-02-01', DATE '2026-09-01', DATE '2026-09-01', DATE '2026-10-05', NULL,              ''),
    ('Islam', 'CUNY Stairs',                 DATE '2027-03-01', NULL,              NULL,              NULL,              NULL,              ''),
    ('Islam', 'Bellworks',                   DATE '2027-01-01', DATE '2026-10-23', DATE '2026-10-27', NULL,              NULL,              ''),
    ('Islam', 'Lancaster',                   DATE '2027-02-01', DATE '2026-10-06', DATE '2026-10-08', NULL,              NULL,              'Awaiting VIFs'),
    ('Tim',   'Broadway Junction',           DATE '2028-03-01', NULL,              NULL,              DATE '2026-11-04', NULL,              'In progress'),
    ('Tim',   'Bush Terminal Remake',        DATE '2027-01-01', DATE '2026-09-14', DATE '2026-09-19', DATE '2026-10-29', DATE '2026-11-10', E'Rev1 Sent\nRedlines to be recieved'),
    ('Tim',   'U of M Stair Z Railing',      NULL,              DATE '2026-09-10', DATE '2026-09-29', NULL,              NULL,              ''),
    ('Tim',   'U of M Stair Learning Stair', DATE '2027-01-01', DATE '2026-10-03', DATE '2026-10-06', DATE '2026-11-23', DATE '2026-11-25', E'Recieved redlines.\nRevisions made, review and send 2026-11-25'),
    ('Tim',   'La Plata',                    DATE '2027-04-05', DATE '2026-10-06', DATE '2026-10-13', DATE '2026-11-04', DATE '2026-11-06', E'Stair C revised/resubmitted 11/06/2026\nAwaiting redlines on Stair A, B, E, and G\nInformation recieved, in progress'),
    ('Tim',   'Pennington',                  DATE '2027-03-01', DATE '2026-10-16', NULL,              DATE '2026-09-30', NULL,              ''),
    ('Tim',   'DOT Harper',                  DATE '2027-01-01', DATE '2026-10-13', DATE '2026-10-16', NULL,              NULL,              '')
) AS seed(person, job_name, need_by_manual, start_date, completion_date, revision_request_date, revised_submittal_date, notes)
WHERE NOT EXISTS (SELECT 1 FROM submittals);

-- Link seed rows to a portal project when the names match exactly (case-insensitive)
-- and that project isn't already linked.
UPDATE submittals s
SET    project_number = p.project_number
FROM   projects p
WHERE  s.project_number IS NULL
  AND  lower(trim(p.project_name)) = lower(trim(s.job_name))
  AND  NOT EXISTS (SELECT 1 FROM submittals x WHERE x.project_number = p.project_number)
  AND  (SELECT count(*) FROM projects q WHERE lower(trim(q.project_name)) = lower(trim(s.job_name))) = 1;

-- ---------------------------------------------------------------------------
-- Auto rows: every project with a PM gets a tracker row.
-- ---------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION submittals_ensure_row_for_project()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
BEGIN
    IF NEW.pm IS NOT NULL AND btrim(NEW.pm) <> '' THEN
        INSERT INTO submittals (project_number, job_name)
        VALUES (NEW.project_number, COALESCE(NEW.project_name, ''))
        ON CONFLICT (project_number) DO NOTHING;
    END IF;
    RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS submittals_on_project_pm ON projects;
CREATE TRIGGER submittals_on_project_pm
    AFTER INSERT OR UPDATE OF pm ON projects
    FOR EACH ROW
    EXECUTE FUNCTION submittals_ensure_row_for_project();

-- One-time backfill for projects that already have a PM.
INSERT INTO submittals (project_number, job_name)
SELECT p.project_number, COALESCE(p.project_name, '')
FROM   projects p
WHERE  p.pm IS NOT NULL AND btrim(p.pm) <> ''
ON CONFLICT (project_number) DO NOTHING;

COMMIT;

-- Nudge PostgREST to refresh its schema cache so the new table is reachable.
NOTIFY pgrst, 'reload schema';
