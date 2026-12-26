-- Source-only downgrade. Drain pending commands, stop all coordinators and
-- back up the database first. The old JSONB format reorders command keys.
-- Refuse to proceed if a later migration has changed the persistence contract.
BEGIN;
SELECT pg_advisory_xact_lock(1280658757, 1);
LOCK TABLE control_state, control_records IN ACCESS EXCLUSIVE MODE;
DO $$
BEGIN
  IF (SELECT max(name) FROM schema_migrations) IS DISTINCT FROM '002_scoped_records.sql' THEN
    RAISE EXCEPTION 'Expected 002_scoped_records.sql as the latest migration';
  END IF;
END $$;
ALTER TABLE control_state ADD COLUMN state JSONB;
UPDATE control_state c SET state = e.state
FROM control_state_export e WHERE c.singleton = e.singleton;
ALTER TABLE control_state ALTER COLUMN state SET NOT NULL;
-- Refuse a partial export before removing the scoped rows.
DO $$
BEGIN
  IF NOT EXISTS (SELECT FROM control_state WHERE singleton) OR EXISTS (
    SELECT FROM control_state CROSS JOIN LATERAL jsonb_each_text(sizes) AS fields(name, expected)
    WHERE jsonb_array_length(state -> name) IS DISTINCT FROM expected::bigint
  ) OR EXISTS (
    SELECT FROM control_records r CROSS JOIN control_state s
    WHERE r.collection <> 'events' AND NOT (s.sizes ? r.collection)
  ) OR EXISTS (
    SELECT FROM control_records e LEFT JOIN control_records h ON h.home_id = e.owner
    WHERE e.collection = 'events' AND h.home_id IS NULL
  ) OR EXISTS (
    SELECT FROM control_records h WHERE h.collection = 'homes'
    AND (h.body #>> '{events,length}')::bigint IS DISTINCT FROM (
      SELECT count(*) FROM control_records e WHERE e.collection = 'events' AND e.owner = h.home_id
    )
  ) THEN
    RAISE EXCEPTION 'Control state export is incomplete';
  END IF;
END $$;
DROP VIEW control_state_export;
DROP TABLE control_records;
ALTER TABLE control_state DROP COLUMN sizes, DROP COLUMN shared_version;
DELETE FROM schema_migrations WHERE name = '002_scoped_records.sql';
COMMIT;
