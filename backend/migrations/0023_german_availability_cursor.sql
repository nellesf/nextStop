BEGIN;

-- A missing cursor identifies a legacy, partial or alternate-transport inventory.
-- The static projection pins the exact registry keys used to filter this publication.
ALTER TABLE nextstop.availability_snapshots
  ADD COLUMN german_projection_id uuid,
  ADD COLUMN german_relay_full_at timestamptz,
  ADD COLUMN german_relay_cursor_at timestamptz;

INSERT INTO nextstop.schema_migrations (name) VALUES ('0023_german_availability_cursor.sql');
COMMIT;
