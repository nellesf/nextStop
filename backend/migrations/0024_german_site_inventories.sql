BEGIN;

-- A NULL baseline includes snapshots written by earlier worker versions.
ALTER TABLE nextstop.availability_snapshots ADD COLUMN german_site_catalog_at timestamptz;

-- One complete public OCPI location. Points belong to the operator inventory,
-- never to individual anonymous slots in the register.
CREATE TABLE nextstop.german_site_inventories (
  provider_id text NOT NULL,
  location_id text NOT NULL,
  native_site_id text NOT NULL,
  operator_name text NOT NULL,
  postal_code text NOT NULL,
  city text NOT NULL,
  address text NOT NULL,
  latitude double precision NOT NULL CHECK (latitude BETWEEN -90 AND 90),
  longitude double precision NOT NULL CHECK (longitude BETWEEN -180 AND 180),
  points jsonb NOT NULL CHECK (jsonb_typeof(points) = 'array' AND jsonb_array_length(points) > 0),
  observed_at timestamptz NOT NULL,
  fetched_at timestamptz NOT NULL CHECK (fetched_at >= observed_at),
  source_url text NOT NULL,
  content_hash text NOT NULL,
  PRIMARY KEY (provider_id, location_id)
);

CREATE INDEX german_site_inventories_postal_code ON nextstop.german_site_inventories (postal_code);
-- The first driver query after publication can immediately probe ownership of each key.
CREATE INDEX german_site_inventories_points ON nextstop.german_site_inventories USING gin (points jsonb_path_ops) WITH (fastupdate=off);

INSERT INTO nextstop.schema_migrations (name) VALUES ('0024_german_site_inventories.sql');
COMMIT;
