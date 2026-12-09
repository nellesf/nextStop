BEGIN;

-- Temporary, projection-scoped public site data. Lease tokens fence out slow
-- workers after retries. Cache expiration never prevents pruning a projection.
CREATE TABLE nextstop.viafrei_site_cache (
  projection_id uuid NOT NULL,
  anchor_id uuid NOT NULL,
  next_attempt_at timestamptz NOT NULL,
  lease_token uuid,
  observation jsonb,
  conflict_at timestamptz,
  last_attempt_failed boolean NOT NULL DEFAULT false,
  PRIMARY KEY (projection_id, anchor_id),
  CHECK (observation IS NULL OR (jsonb_typeof(observation) = 'object'
    AND observation ?& ARRAY['providerId','sourceRecordId','observedAt','fetchedAt','contentHash',
      'operator','minimumReportedPowerKW','knownAvailable','knownUnavailable','unknown','total','stale','attribution','sourceUrl']))
);
CREATE INDEX viafrei_site_cache_expiration ON nextstop.viafrei_site_cache (next_attempt_at);

INSERT INTO nextstop.schema_migrations (name) VALUES ('0025_viafrei_site_cache.sql');
COMMIT;
