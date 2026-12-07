BEGIN;

-- Keep existing Swiss, chargecloud and Tesla leases in their original tables
-- while old workers may still receive tasks. The new providers share this table.
CREATE TABLE nextstop.additional_live_refresh_control (
  LIKE nextstop.german_live_refresh_control,
  PRIMARY KEY (provider_id),
  CHECK (provider_id IN ('ewe_go', 'enbw', 'ionity_ecomovement')),
  CHECK ((lease_owner IS NULL) = (lease_until IS NULL))
);

INSERT INTO nextstop.schema_migrations (name) VALUES ('0022_additional_live_refresh_control.sql');
COMMIT;
