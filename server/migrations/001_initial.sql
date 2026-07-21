CREATE TABLE IF NOT EXISTS users (
  id UUID PRIMARY KEY,
  email TEXT NOT NULL UNIQUE,
  password_hash JSONB NOT NULL,
  totp_secret_ciphertext BYTEA NOT NULL,
  totp_verified BOOLEAN NOT NULL DEFAULT FALSE,
  disabled BOOLEAN NOT NULL DEFAULT FALSE,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS recovery_codes (
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  code_hash TEXT NOT NULL,
  consumed_at TIMESTAMPTZ,
  PRIMARY KEY (user_id, code_hash)
);

CREATE TABLE IF NOT EXISTS households (
  id UUID PRIMARY KEY,
  name TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS household_memberships (
  household_id UUID NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  role TEXT NOT NULL CHECK (role IN ('owner', 'manager', 'viewer')),
  PRIMARY KEY (household_id, user_id)
);

CREATE TABLE IF NOT EXISTS invitations (
  id UUID PRIMARY KEY,
  household_id UUID NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  email TEXT NOT NULL,
  role TEXT NOT NULL CHECK (role IN ('owner', 'manager', 'viewer')),
  code_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  consumed_at TIMESTAMPTZ,
  created_by UUID NOT NULL REFERENCES users(id),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS homes (
  id UUID PRIMARY KEY,
  household_id UUID NOT NULL REFERENCES households(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  lifecycle TEXT NOT NULL CHECK (lifecycle IN ('draft', 'shadow', 'active', 'degraded')),
  world_revision BIGINT NOT NULL DEFAULT 0,
  config_revision BIGINT NOT NULL DEFAULT 1,
  event_sequence BIGINT NOT NULL DEFAULT 0,
  snapshot_digest TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS edges (
  id UUID PRIMARY KEY,
  home_id UUID NOT NULL UNIQUE REFERENCES homes(id) ON DELETE CASCADE,
  public_key BYTEA,
  credential_hash TEXT,
  state TEXT NOT NULL,
  version TEXT,
  architecture TEXT,
  last_seen_at TIMESTAMPTZ,
  lease_expires_at TIMESTAMPTZ,
  revoked_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS edge_credentials (
  edge_id UUID PRIMARY KEY REFERENCES edges(id) ON DELETE CASCADE,
  home_id UUID NOT NULL REFERENCES homes(id) ON DELETE CASCADE,
  credential_hash TEXT NOT NULL,
  public_key BYTEA NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS edge_sequences (
  edge_id UUID NOT NULL REFERENCES edges(id) ON DELETE CASCADE,
  home_id UUID NOT NULL REFERENCES homes(id) ON DELETE CASCADE,
  last_sequence BIGINT NOT NULL DEFAULT 0 CHECK (last_sequence >= 0),
  PRIMARY KEY (edge_id, home_id)
);

CREATE TABLE IF NOT EXISTS edge_commands (
  edge_id UUID NOT NULL REFERENCES edges(id) ON DELETE CASCADE,
  home_id UUID NOT NULL REFERENCES homes(id) ON DELETE CASCADE,
  idempotency_key TEXT NOT NULL,
  expected_config_revision BIGINT NOT NULL,
  command JSONB NOT NULL,
  result JSONB,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  PRIMARY KEY (edge_id, idempotency_key)
);

CREATE TABLE IF NOT EXISTS cameras (
  id UUID PRIMARY KEY,
  home_id UUID NOT NULL REFERENCES homes(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  source_kind TEXT NOT NULL CHECK (source_kind IN ('onvif', 'rtsp')),
  profile TEXT NOT NULL CHECK (profile IN ('T', 'S', 'manual')),
  edge_secret_reference TEXT,
  state TEXT NOT NULL,
  calibrated BOOLEAN NOT NULL DEFAULT FALSE,
  reprojection_error DOUBLE PRECISION,
  cloud_inference_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  inference_fps INTEGER NOT NULL DEFAULT 5,
  last_frame_at TIMESTAMPTZ
);

CREATE TABLE IF NOT EXISTS sections (
  id UUID PRIMARY KEY,
  home_id UUID NOT NULL REFERENCES homes(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('indoor', 'outdoor_property')),
  inferred_occupancy_enabled BOOLEAN NOT NULL DEFAULT FALSE,
  count INTEGER NOT NULL DEFAULT 0 CHECK (count >= 0),
  confidence TEXT NOT NULL DEFAULT 'confirmed',
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS light_zones (
  id UUID PRIMARY KEY,
  home_id UUID NOT NULL REFERENCES homes(id) ON DELETE CASCADE,
  section_id UUID REFERENCES sections(id),
  name TEXT NOT NULL,
  transition TEXT NOT NULL DEFAULT 'off',
  active BOOLEAN NOT NULL DEFAULT FALSE
);

CREATE TABLE IF NOT EXISTS light_fixtures (
  id UUID PRIMARY KEY,
  home_id UUID NOT NULL REFERENCES homes(id) ON DELETE CASCADE,
  display_name TEXT NOT NULL,
  entity_id TEXT NOT NULL,
  classification TEXT NOT NULL CHECK (classification IN ('indoor', 'outdoor_property')),
  inferred_occupancy_eligible BOOLEAN NOT NULL DEFAULT FALSE,
  managed BOOLEAN NOT NULL DEFAULT FALSE,
  desired_on BOOLEAN NOT NULL DEFAULT FALSE,
  reported_state TEXT NOT NULL DEFAULT 'unknown',
  connected BOOLEAN NOT NULL DEFAULT FALSE,
  override_mode TEXT NOT NULL DEFAULT 'auto',
  last_reason TEXT,
  observed_at TIMESTAMPTZ,
  UNIQUE (home_id, entity_id)
);

CREATE TABLE IF NOT EXISTS light_zone_fixtures (
  zone_id UUID NOT NULL REFERENCES light_zones(id) ON DELETE CASCADE,
  fixture_id UUID NOT NULL REFERENCES light_fixtures(id) ON DELETE CASCADE,
  PRIMARY KEY (zone_id, fixture_id)
);

CREATE TABLE IF NOT EXISTS refresh_sessions (
  id UUID PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  refresh_hash TEXT NOT NULL UNIQUE,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS idempotency_records (
  actor_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status_code INTEGER NOT NULL,
  response JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (actor_id, scope, idempotency_key)
);

CREATE TABLE IF NOT EXISTS runtime_events (
  home_id UUID NOT NULL REFERENCES homes(id) ON DELETE CASCADE,
  sequence BIGINT NOT NULL,
  world_revision BIGINT NOT NULL,
  config_revision BIGINT NOT NULL,
  kind TEXT NOT NULL,
  payload JSONB NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL,
  PRIMARY KEY (home_id, sequence)
);

CREATE TABLE IF NOT EXISTS audit_events (
  id UUID PRIMARY KEY,
  actor_id UUID REFERENCES users(id),
  household_id UUID REFERENCES households(id),
  home_id UUID REFERENCES homes(id),
  action TEXT NOT NULL,
  metadata JSONB NOT NULL,
  occurred_at TIMESTAMPTZ NOT NULL
);

-- The current service persists an atomic JSON projection here while the
-- normalized tables above define the stable migration target for query-heavy
-- deployments.
CREATE TABLE IF NOT EXISTS control_state (
  singleton BOOLEAN PRIMARY KEY DEFAULT TRUE CHECK (singleton),
  state JSONB NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE INDEX IF NOT EXISTS runtime_events_home_occurred
  ON runtime_events(home_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS audit_events_household_occurred
  ON audit_events(household_id, occurred_at DESC);
CREATE INDEX IF NOT EXISTS edge_commands_pending
  ON edge_commands(edge_id, created_at)
  WHERE completed_at IS NULL;
