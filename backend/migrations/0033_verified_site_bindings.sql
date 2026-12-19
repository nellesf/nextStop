BEGIN;

-- Durable public site identity only. Live readings remain search-scoped.
-- The stable anchor can outlive a projection. Readers must recheck the
-- register fingerprint before reusing the verified provider inventory.
CREATE TABLE nextstop.verified_site_bindings (
  anchor_id uuid PRIMARY KEY,
  register_hash text NOT NULL CHECK (register_hash ~ '^[0-9a-f]{64}$'),
  inventory jsonb NOT NULL CHECK (
    jsonb_typeof(inventory) = 'object'
    AND inventory ? 'points'
    AND jsonb_typeof(inventory->'points') = 'array'
    AND inventory->'points' <> '[]'::jsonb
  ),
  verified_at timestamptz NOT NULL
);

-- Look for the same key at other sites without scanning every binding.
CREATE INDEX verified_site_binding_outlets
  ON nextstop.verified_site_bindings USING gin ((inventory->'points') jsonb_path_ops);

INSERT INTO nextstop.schema_migrations (name) VALUES ('0033_verified_site_bindings.sql');
COMMIT;
