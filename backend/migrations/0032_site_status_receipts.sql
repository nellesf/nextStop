BEGIN;

-- One short-lived worker response per search and site. A crash may discard it.
-- Only the opaque receipt key, expiry and normalized response belong here.
CREATE UNLOGGED TABLE nextstop.site_status_receipts (
  receipt_key text PRIMARY KEY CHECK (receipt_key ~ '^[0-9a-f]{64}$'),
  expires_at timestamptz NOT NULL,
  payload jsonb NOT NULL
);
CREATE INDEX site_status_receipts_expiry ON nextstop.site_status_receipts (expires_at);

-- Exact EVSE claims can locate an upstream site even when its catalogue
-- record has insufficient evidence for an aggregate inventory match.
CREATE INDEX german_site_claims_exact_evse_keys ON nextstop.german_site_claims
  USING gin (issuer_evidence jsonb_path_ops) WITH (fastupdate=off);

INSERT INTO nextstop.schema_migrations (name) VALUES ('0032_site_status_receipts.sql');
COMMIT;
