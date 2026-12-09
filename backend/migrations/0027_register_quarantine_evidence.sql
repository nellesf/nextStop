BEGIN;

-- A rejected authority row can still disprove a site match. The API may
-- inspect the public operator and pin for one projection, never the source row.
CREATE FUNCTION nextstop.register_quarantine_locations(target_projection uuid)
RETURNS TABLE (operator_name text, latitude double precision, longitude double precision)
LANGUAGE sql STABLE STRICT SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
  SELECT CASE WHEN jsonb_typeof(q.raw_payload->'Betreiber')='string'
                   AND length(q.raw_payload->>'Betreiber')<=256 THEN q.raw_payload->>'Betreiber' END,
    CASE WHEN lat BETWEEN 47 AND 56 AND lon BETWEEN 5 AND 16 THEN lat END,
    CASE WHEN lat BETWEEN 47 AND 56 AND lon BETWEEN 5 AND 16 THEN lon END
  FROM nextstop.provider_quarantine q
  CROSS JOIN LATERAL (SELECT trim(q.raw_payload->>'Breitengrad') AS y, trim(q.raw_payload->>'Längengrad') AS x) raw
  CROSS JOIN LATERAL (SELECT
    CASE WHEN raw.y ~ '^[+]?[0-9]{1,3}([.,][0-9]{1,18})?$' THEN replace(raw.y,',','.')::double precision END AS lat,
    CASE WHEN raw.x ~ '^[+]?[0-9]{1,3}([.,][0-9]{1,18})?$' THEN replace(raw.x,',','.')::double precision END AS lon) pin
  WHERE q.projection_id=target_projection AND q.provider_id='bundesnetzagentur_ladesaeulenregister';
$function$;

-- At most 256 primary and 256 alternate identifiers per provider site. Return
-- only whether a published register EVSE slot contradicts this set. Invalid
-- requests block the match without inspecting the quarantine.
CREATE FUNCTION nextstop.register_quarantine_key_conflict(target_projection uuid, requested_keys text[])
RETURNS boolean
LANGUAGE sql STABLE SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
  SELECT CASE WHEN target_projection IS NULL OR requested_keys IS NULL
      OR cardinality(requested_keys) NOT BETWEEN 1 AND 512 OR array_ndims(requested_keys)<>1
      OR EXISTS (SELECT FROM unnest(requested_keys) AS k(key)
        WHERE k.key IS NULL OR length(k.key)>54 OR
          k.key !~ '^([A-Z]{2}[A-Z0-9]{3}E[A-Z0-9]{1,48}|DECPI[0-9]{7}[12])$') THEN true
    ELSE EXISTS (
      SELECT FROM nextstop.provider_quarantine q
      CROSS JOIN generate_series(1,6) slot
      CROSS JOIN LATERAL (SELECT q.raw_payload->>('EVSE-ID'||slot) AS raw) value
      CROSS JOIN LATERAL (SELECT value.raw UNION ALL
        SELECT regexp_split_to_table(value.raw,'[[:space:],;/|]+')) mention
      WHERE q.projection_id=target_projection AND q.provider_id='bundesnetzagentur_ladesaeulenregister'
        AND upper(regexp_replace(mention.raw,'[^A-Za-z0-9]','','g'))=ANY(requested_keys)
    ) END;
$function$;

-- Both IDs must name public, active installations of the same operator at the
-- exact same pin. Check the original authority fields from this projection's
-- content-addressed records without exposing the payload or accepting free text.
CREATE FUNCTION nextstop.register_site_name_matches(target_projection uuid, alias_id uuid, named_id uuid)
RETURNS boolean
LANGUAGE sql STABLE STRICT SECURITY DEFINER
SET search_path = pg_catalog, pg_temp
AS $function$
  SELECT EXISTS (
    SELECT FROM nextstop.normalized_charging_locations alias
    JOIN nextstop.normalized_charging_locations named ON named.projection_id=alias.projection_id
    JOIN nextstop.provider_records a ON a.provider_id='bundesnetzagentur_ladesaeulenregister'
      AND (a.provider_id,a.source_record_id,a.content_hash)=(alias.source_reference->>'providerId',
        alias.source_reference->>'sourceRecordId',alias.source_reference->>'contentHash')
    JOIN nextstop.provider_records n ON (n.provider_id,n.source_record_id,n.content_hash)=(named.source_reference->>'providerId',
        named.source_reference->>'sourceRecordId',named.source_reference->>'contentHash') AND n.provider_id=a.provider_id
    WHERE alias.projection_id=target_projection AND alias.location_id=alias_id AND named.location_id=named_id
      AND alias_id<>named_id AND alias.active AND named.active AND alias.operator_name=named.operator_name
      AND a.raw_payload->>'Ladeeinrichtungs-ID'=a.source_record_id AND n.raw_payload->>'Ladeeinrichtungs-ID'=n.source_record_id
      AND trim(a.raw_payload->>'Betreiber')=alias.operator_name AND trim(n.raw_payload->>'Betreiber')=named.operator_name
      AND alias.address->>'postalCode'=named.address->>'postalCode' AND alias.address->>'city'=named.address->>'city'
      AND public.st_equals(alias.coordinate::public.geometry,named.coordinate::public.geometry)
      AND alias.address->>'houseNumber'='0' AND trim(a.raw_payload->>'Hausnummer')='0'
      AND trim(a.raw_payload->>'Straße')=alias.address->>'street'
      AND trim(n.raw_payload->>'Standortbezeichnung')=alias.address->>'street'
      AND length(alias.address->>'street') BETWEEN 3 AND 256 AND alias.address->>'street'<>alias.operator_name
  );
$function$;

REVOKE ALL ON FUNCTION nextstop.register_site_name_matches(uuid,uuid,uuid) FROM PUBLIC;

REVOKE ALL ON FUNCTION nextstop.register_quarantine_locations(uuid) FROM PUBLIC;
REVOKE ALL ON FUNCTION nextstop.register_quarantine_key_conflict(uuid,text[]) FROM PUBLIC;

INSERT INTO nextstop.schema_migrations (name) VALUES ('0027_register_quarantine_evidence.sql');
COMMIT;
