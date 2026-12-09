BEGIN;

-- A repeated Shell identifier names the two-outlet cabinet rather than one
-- EVSE. Expose a bounded conflict predicate, never the rejected authority row.
CREATE FUNCTION nextstop.register_shell_cabinet_conflict(target_projection uuid, requested_cabinets text[])
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
  SELECT CASE WHEN target_projection IS NULL OR requested_cabinets IS NULL
      OR cardinality(requested_cabinets) NOT BETWEEN 1 AND 128 OR array_ndims(requested_cabinets)<>1
      OR EXISTS (SELECT FROM unnest(requested_cabinets) c(id) WHERE c.id IS NULL
        OR length(c.id)<>13 OR c.id !~ '^49-02-[0-9]{4}-[0-9]{2}$') THEN true
    ELSE EXISTS (
      SELECT FROM nextstop.provider_quarantine q CROSS JOIN generate_series(1,6) slot
      CROSS JOIN LATERAL regexp_matches(q.raw_payload->>('EVSE-ID'||slot),
        '(?<![[:alnum:]])(49-02-[0-9]{4}-[0-9]{2})(?![[:alnum:]])','g') mention(parts)
      WHERE q.projection_id=target_projection AND q.provider_id='bundesnetzagentur_ladesaeulenregister'
        AND mention.parts[1]=ANY(requested_cabinets)
    ) END;
$function$;

REVOKE ALL ON FUNCTION nextstop.register_shell_cabinet_conflict(uuid,text[]) FROM PUBLIC;

INSERT INTO nextstop.schema_migrations (name) VALUES ('0028_shell_cabinet_quarantine.sql');
COMMIT;
