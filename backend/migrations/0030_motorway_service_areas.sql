BEGIN;

-- Optional, projection-scoped authority evidence for physically separate carriageways.
ALTER TABLE nextstop.charging_park_projection ADD COLUMN motorway_side jsonb;
ALTER TABLE nextstop.charging_campus_projection ADD COLUMN motorway_side jsonb;

INSERT INTO nextstop.schema_migrations (name) VALUES ('0030_motorway_service_areas.sql');
COMMIT;
