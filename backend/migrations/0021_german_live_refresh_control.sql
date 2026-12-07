BEGIN;

-- Keep Swiss leases shared with older workers during rolling upgrades.
CREATE TABLE nextstop.german_live_refresh_control (
  provider_id text PRIMARY KEY CHECK (provider_id IN ('chargecloud', 'tesla_de')),
  lease_owner uuid,
  lease_until timestamptz,
  next_allowed_at timestamptz NOT NULL,
  last_attempt_at timestamptz,
  last_success_at timestamptz,
  CHECK ((lease_owner IS NULL) = (lease_until IS NULL))
);

INSERT INTO nextstop.schema_migrations (name) VALUES ('0021_german_live_refresh_control.sql');
COMMIT;
