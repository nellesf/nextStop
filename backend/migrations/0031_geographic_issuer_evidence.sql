BEGIN;

-- Additional evidence for an unlocated publisher claim. Older snapshots leave it unknown.
ALTER TABLE nextstop.german_site_claims ADD COLUMN issuer_evidence jsonb;

INSERT INTO nextstop.schema_migrations (name) VALUES ('0031_geographic_issuer_evidence.sql');
COMMIT;
