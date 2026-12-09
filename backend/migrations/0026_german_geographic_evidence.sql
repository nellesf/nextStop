BEGIN;

-- A legacy catalogue has no neighbourhood proof. Existing readers can continue
-- using exact identities and the address-based equipment match during rollout.
ALTER TABLE nextstop.german_site_inventories ADD COLUMN geographic_unique boolean;
CREATE INDEX german_site_inventories_coordinate ON nextstop.german_site_inventories
  USING gist ((ST_SetSRID(ST_MakePoint(longitude,latitude),4326)::geography));

-- A receipt with no claims denotes a complete source with no rejected sites.
CREATE TABLE nextstop.german_geographic_catalogues (
  provider_id text PRIMARY KEY,
  fetched_at timestamptz NOT NULL
);
CREATE TABLE nextstop.german_site_claims (
  provider_id text NOT NULL REFERENCES nextstop.german_geographic_catalogues(provider_id),
  location_id text NOT NULL,
  operator_names text[] NOT NULL,
  coordinate geography(Point,4326),
  PRIMARY KEY (provider_id,location_id)
);
CREATE INDEX german_site_claims_coordinate ON nextstop.german_site_claims USING gist (coordinate);
CREATE INDEX german_site_claims_without_coordinate ON nextstop.german_site_claims (provider_id) WHERE coordinate IS NULL;

INSERT INTO nextstop.schema_migrations (name) VALUES ('0026_german_geographic_evidence.sql');
COMMIT;
