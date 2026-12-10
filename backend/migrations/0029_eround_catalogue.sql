BEGIN;

-- A singleton coordinates on-demand checks of eRound's public static offer.
-- The map contains only verified public site IDs and potentially competing pins.
CREATE TABLE nextstop.eround_catalogue (
  singleton boolean PRIMARY KEY CHECK (singleton),
  seed_hash text,
  attempt_seed_hash text,
  known_version timestamptz,
  verified_version timestamptz,
  published_at timestamptz,
  checked_at timestamptz,
  next_attempt_at timestamptz NOT NULL,
  lease_token uuid,
  body_hash text CHECK (body_hash ~ '^[0-9a-f]{64}$'),
  neighbours jsonb CHECK (jsonb_typeof(neighbours)='object')
);

INSERT INTO nextstop.schema_migrations (name) VALUES ('0029_eround_catalogue.sql');
COMMIT;
