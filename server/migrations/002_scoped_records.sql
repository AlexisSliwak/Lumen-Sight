-- runMigrations holds the migration lock and transaction. The exclusive lock
-- also drains older binaries before the legacy column is retired.
LOCK TABLE control_state IN ACCESS EXCLUSIVE MODE;
ALTER TABLE control_state ADD COLUMN IF NOT EXISTS version BIGINT NOT NULL DEFAULT 0;
ALTER TABLE control_state ADD COLUMN shared_version BIGINT NOT NULL DEFAULT 0;
ALTER TABLE control_state ADD COLUMN sizes JSONB NOT NULL DEFAULT '{}';

ALTER TABLE control_state ADD CONSTRAINT control_clock_bounds CHECK (
  shared_version >= 0 AND shared_version <= version AND version <= 9007199254740991
);

DO $$
DECLARE
  empty_state JSONB := '{
    "users": [], "households": [], "memberships": [], "invitations": [],
    "refreshSessions": [], "deviceAuthorizations": [], "totpChallenges": [],
    "edgePairings": [], "edgeCredentials": [], "edgeSequences": [],
    "edgeCommands": [], "homes": [], "idempotency": [], "audit": []
  }'::jsonb;
BEGIN
  INSERT INTO control_state(singleton, state) VALUES (TRUE, empty_state)
  ON CONFLICT (singleton) DO NOTHING;
  IF EXISTS (
    SELECT FROM control_state CROSS JOIN LATERAL jsonb_object_keys(state) AS keys(name)
    WHERE NOT (empty_state ? name)
  ) THEN
    RAISE EXCEPTION 'Unrecognized legacy control state collection';
  END IF;
END $$;

-- Top-level collections retain their exact order, including command queues
-- and receipt eviction order. Each property's event journal has its own slots.
CREATE TABLE control_records (
  collection TEXT NOT NULL,
  owner TEXT NOT NULL,
  ordinal BIGINT NOT NULL CHECK (ordinal >= 0),
  revision BIGINT NOT NULL,
  -- Retries must reproduce the original command payload bytes. JSONB changes
  -- object key order. Validate legacy export compatibility without reordering.
  body JSON NOT NULL CHECK (jsonb_typeof(body::jsonb) = 'object'),
  home_id TEXT GENERATED ALWAYS AS
    (CASE WHEN collection = 'homes' THEN body #>> '{summary,id}' END) STORED,
  UNIQUE (home_id) DEFERRABLE INITIALLY DEFERRED,
  PRIMARY KEY (collection, owner, ordinal),
  CHECK ((collection = 'events') = (owner <> '')),
  CHECK (collection <> 'events' OR (
    json_typeof(body -> 'homeId') = 'string' AND (body ->> 'homeId') IS NOT DISTINCT FROM owner
  )),
  CHECK (collection <> 'homes' OR (
    home_id IS NOT NULL AND home_id <> '' AND json_typeof(body #> '{summary,id}') = 'string'
  ))
);
CREATE INDEX control_records_revision ON control_records(revision);

UPDATE control_state SET shared_version = version, sizes = COALESCE((
  SELECT jsonb_object_agg(key, jsonb_array_length(value)) FROM jsonb_each(state)
), '{}'::jsonb);

INSERT INTO control_records(collection, owner, ordinal, revision, body)
SELECT fields.key, '', item.position - 1, current.version,
       CASE WHEN fields.key = 'homes' THEN jsonb_set(item.body, '{events}', jsonb_build_object(
         'first', COALESCE((item.body #>> '{events,0,sequence}')::bigint, 0),
         'length', jsonb_array_length(item.body -> 'events')
       )) ELSE item.body END::json
FROM control_state AS current
CROSS JOIN LATERAL jsonb_each(current.state) AS fields
CROSS JOIN LATERAL jsonb_array_elements(fields.value) WITH ORDINALITY AS item(body, position);

INSERT INTO control_records(collection, owner, ordinal, revision, body)
SELECT 'events', home #>> '{summary,id}',
       (home #>> '{events,0,sequence}')::bigint + item.position - 1, current.version, item.body::json
FROM control_state AS current
CROSS JOIN LATERAL jsonb_array_elements(current.state -> 'homes') AS homes(home)
CROSS JOIN LATERAL jsonb_array_elements(home -> 'events') WITH ORDINALITY AS item(body, position);

-- The compatibility projection is read only. It is used for backfill
-- verification and for an explicit rollback while all writers are stopped.
CREATE VIEW control_state_export AS
WITH history AS (
  SELECT owner, jsonb_agg(body::jsonb ORDER BY ordinal) AS entries
  FROM control_records WHERE collection = 'events' GROUP BY owner
), lists AS (
  SELECT r.collection, jsonb_agg(
    CASE WHEN r.collection = 'homes'
      THEN jsonb_set(r.body::jsonb, '{events}', COALESCE(h.entries, '[]'::jsonb))
      ELSE r.body::jsonb END ORDER BY r.ordinal
  ) AS entries
  FROM control_records r
  LEFT JOIN history h ON r.home_id = h.owner
  WHERE r.collection <> 'events' GROUP BY r.collection
)
SELECT singleton, version, updated_at, COALESCE((
  SELECT jsonb_object_agg(field, COALESCE(lists.entries, '[]'::jsonb))
  FROM jsonb_object_keys(sizes) AS fields(field)
  LEFT JOIN lists ON lists.collection = field
), '{}'::jsonb) AS state
FROM control_state;

DO $$
BEGIN
  -- Verify the same event envelope the incremental loader requires before
  -- retiring the original snapshot. An incompatible history rolls back intact.
  IF EXISTS (
    SELECT FROM control_records e, (VALUES ('sequence'), ('configRevision'), ('worldRevision')) AS f(name)
    WHERE e.collection = 'events' AND (
      json_typeof(e.body -> 'kind') IS DISTINCT FROM 'string' OR
      json_typeof(e.body -> 'occurredAt') IS DISTINCT FROM 'string' OR
      json_typeof(e.body -> f.name) IS DISTINCT FROM 'number' OR
      (e.body ->> f.name)::numeric NOT BETWEEN 0 AND 9007199254740991 OR
      (e.body ->> f.name)::numeric <> trunc((e.body ->> f.name)::numeric)
    )
  ) THEN
    RAISE EXCEPTION 'Incompatible legacy event history';
  END IF;
  IF EXISTS (
    SELECT FROM control_state s JOIN control_state_export e USING (singleton)
    WHERE s.state IS DISTINCT FROM e.state
  ) THEN
    RAISE EXCEPTION 'Control state backfill failed verification';
  END IF;
END $$;

-- An old SELECT/UPDATE against the singleton now fails closed. Keeping a
-- second writable snapshot would allow an old replica to supersede new leases.
ALTER TABLE control_state DROP COLUMN state;

-- A cold planner otherwise treats the singleton like a large join and may
-- spend more time compiling each commit than writing the records.
ANALYZE control_state;
ANALYZE control_records;
