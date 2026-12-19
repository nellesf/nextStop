\set ON_ERROR_STOP on
-- Read-only verification; safe to run again as owner after a release.
DO $verify$
DECLARE
  role_attributes record;
BEGIN
  FOR role_attributes IN
    SELECT rolname, rolsuper, rolinherit, rolcreaterole, rolcreatedb,
           rolreplication, rolbypassrls
    FROM pg_roles
    WHERE rolname IN ('nextstop_api', 'nextstop_auth', 'nextstop_worker', 'nextstop_support', 'nextstop_backup')
  LOOP
    IF role_attributes.rolsuper
       OR role_attributes.rolinherit
       OR role_attributes.rolcreaterole
       OR role_attributes.rolcreatedb
       OR role_attributes.rolreplication
       OR role_attributes.rolbypassrls THEN
      RAISE EXCEPTION 'Unsafe runtime role attributes';
    END IF;
  END LOOP;

  -- No runtime can inherit or SET any other role. A bootstrap administrator
  -- may hold only ADMIN (not INHERIT/SET) on a runtime role for password rotation.
  IF EXISTS (
    SELECT 1 FROM pg_auth_members m
    WHERE m.member IN ('nextstop_app'::regrole,'nextstop_api'::regrole,'nextstop_auth'::regrole,'nextstop_worker'::regrole,'nextstop_support'::regrole,'nextstop_backup'::regrole)
       OR (m.roleid IN ('nextstop_api'::regrole,'nextstop_auth'::regrole,'nextstop_worker'::regrole,'nextstop_support'::regrole,'nextstop_backup'::regrole)
           AND (NOT m.admin_option OR m.inherit_option OR m.set_option
                OR NOT pg_has_role(m.member, 'cloudsqlsuperuser'::regrole, 'MEMBER')))
  ) THEN
    RAISE EXCEPTION 'Unsafe runtime role membership';
  END IF;

  IF NOT has_table_privilege(
    'nextstop_auth', 'nextstop.app_attest_keys', 'SELECT,INSERT,UPDATE,DELETE'
  ) OR NOT has_table_privilege(
    'nextstop_auth', 'nextstop.app_attest_challenges', 'SELECT,INSERT,UPDATE,DELETE'
  ) OR has_table_privilege(
    'nextstop_auth', 'nextstop.projection_versions', 'SELECT,INSERT,UPDATE,DELETE'
  ) OR has_schema_privilege('nextstop_auth', 'nextstop', 'CREATE') THEN
    RAISE EXCEPTION 'nextstop_auth grants do not match the authentication contract';
  END IF;

  IF NOT has_table_privilege(
    'nextstop_api', 'nextstop.projection_versions', 'SELECT'
  ) OR NOT has_table_privilege(
    'nextstop_api', 'nextstop.site_status_receipts', 'SELECT'
  ) OR has_table_privilege(
    'nextstop_api', 'nextstop.site_status_receipts', 'INSERT,UPDATE,DELETE,TRUNCATE'
  ) OR NOT has_table_privilege(
    'nextstop_api', 'nextstop.eround_catalogue', 'SELECT'
  ) OR has_table_privilege(
    'nextstop_api', 'nextstop.eround_catalogue', 'INSERT,UPDATE,DELETE,TRUNCATE'
  ) OR NOT has_table_privilege(
    'nextstop_api', 'nextstop.viafrei_site_cache', 'SELECT'
  ) OR has_table_privilege(
    'nextstop_api', 'nextstop.viafrei_site_cache', 'INSERT,UPDATE,DELETE,TRUNCATE'
  ) OR NOT has_table_privilege(
    'nextstop_api', 'nextstop.german_site_inventories', 'SELECT'
  ) OR has_table_privilege(
    'nextstop_api', 'nextstop.german_site_inventories', 'INSERT,UPDATE,DELETE,TRUNCATE'
  ) OR has_table_privilege(
    'nextstop_api', 'nextstop.german_geographic_catalogues', 'INSERT,UPDATE,DELETE,TRUNCATE'
  ) OR NOT has_table_privilege(
    'nextstop_api', 'nextstop.german_geographic_catalogues', 'SELECT'
  ) OR has_table_privilege(
    'nextstop_api', 'nextstop.german_site_claims', 'INSERT,UPDATE,DELETE,TRUNCATE'
  ) OR NOT has_table_privilege(
    'nextstop_api', 'nextstop.german_site_claims', 'SELECT'
  ) OR has_table_privilege(
    'nextstop_api', 'nextstop.provider_records', 'SELECT'
  ) OR has_table_privilege(
    'nextstop_api', 'nextstop.projection_versions', 'INSERT,UPDATE,DELETE'
  ) OR has_schema_privilege('nextstop_api', 'nextstop', 'CREATE') THEN
    RAISE EXCEPTION 'nextstop_api grants do not match the read-only contract';
  END IF;

  IF has_any_column_privilege('nextstop_api','nextstop.provider_quarantine','SELECT,INSERT,UPDATE,REFERENCES')
     OR has_table_privilege('nextstop_api','nextstop.provider_quarantine','DELETE,TRUNCATE')
     OR EXISTS (
       SELECT FROM pg_proc p CROSS JOIN pg_roles r
       WHERE p.oid IN ('nextstop.register_quarantine_locations(uuid)'::regprocedure,
                       'nextstop.register_quarantine_key_conflict(uuid,text[])'::regprocedure,
                       'nextstop.register_shell_cabinet_conflict(uuid,text[])'::regprocedure,
                       'nextstop.register_site_name_matches(uuid,uuid,uuid)'::regprocedure)
         AND r.rolname IN ('nextstop_api','nextstop_worker','nextstop_auth','nextstop_support','nextstop_backup')
         AND has_function_privilege(r.oid,p.oid,'EXECUTE')<>(r.rolname IN ('nextstop_api','nextstop_worker'))
     ) THEN
    RAISE EXCEPTION 'Register quarantine evidence grants do not match the restricted reader contract';
  END IF;

  IF (SELECT relpersistence FROM pg_class WHERE oid='nextstop.site_status_receipts'::regclass) <> 'u'
     OR has_table_privilege('nextstop_auth','nextstop.site_status_receipts','SELECT,INSERT,UPDATE,DELETE,TRUNCATE')
     OR has_table_privilege('nextstop_support','nextstop.site_status_receipts','SELECT,INSERT,UPDATE,DELETE,TRUNCATE') THEN
    RAISE EXCEPTION 'Unexpected persistence or access to temporary site responses';
  END IF;

  IF (SELECT relpersistence FROM pg_class WHERE oid='nextstop.verified_site_bindings'::regclass) <> 'p'
     OR has_table_privilege('nextstop_worker','nextstop.verified_site_bindings','TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')
     OR EXISTS (
       SELECT FROM pg_roles WHERE rolname IN ('nextstop_api','nextstop_auth','nextstop_support')
         AND (has_any_column_privilege(oid,'nextstop.verified_site_bindings','SELECT,INSERT,UPDATE,REFERENCES')
              OR has_table_privilege(oid,'nextstop.verified_site_bindings','DELETE,TRUNCATE,TRIGGER,MAINTAIN'))
     ) THEN
    RAISE EXCEPTION 'Unexpected persistence or access to verified site bindings';
  END IF;

  IF NOT has_table_privilege(
    'nextstop_support', 'nextstop.user_error_reports', 'SELECT,INSERT,UPDATE,DELETE'
  ) OR has_table_privilege(
    'nextstop_api', 'nextstop.user_error_reports', 'SELECT,INSERT,UPDATE,DELETE'
  ) OR has_table_privilege(
    'nextstop_auth', 'nextstop.user_error_reports', 'SELECT,INSERT,UPDATE,DELETE'
  ) OR has_table_privilege(
    'nextstop_worker', 'nextstop.user_error_reports', 'SELECT,INSERT,UPDATE,DELETE'
  ) OR has_table_privilege(
    'nextstop_support', 'nextstop.projection_versions', 'SELECT,INSERT,UPDATE,DELETE'
  ) OR has_schema_privilege('nextstop_support', 'nextstop', 'CREATE') THEN
    RAISE EXCEPTION 'nextstop_support grants do not match the error-report contract';
  END IF;

  IF NOT has_table_privilege(
    'nextstop_worker', 'nextstop.provider_records', 'SELECT,INSERT,UPDATE,DELETE'
  ) OR EXISTS (
    SELECT FROM unnest(ARRAY['SELECT','INSERT','UPDATE','DELETE']) AS required(privilege)
    WHERE NOT has_table_privilege('nextstop_worker','nextstop.german_site_inventories',required.privilege)
       OR NOT has_table_privilege('nextstop_worker','nextstop.viafrei_site_cache',required.privilege)
       OR NOT has_table_privilege('nextstop_worker','nextstop.eround_catalogue',required.privilege)
       OR NOT has_table_privilege('nextstop_worker','nextstop.site_status_receipts',required.privilege)
       OR NOT has_table_privilege('nextstop_worker','nextstop.verified_site_bindings',required.privilege)
       OR NOT has_table_privilege('nextstop_worker','nextstop.german_geographic_catalogues',required.privilege)
       OR NOT has_table_privilege('nextstop_worker','nextstop.german_site_claims',required.privilege)
  ) OR NOT has_table_privilege(
    'nextstop_worker', 'nextstop.german_live_refresh_control', 'UPDATE'
  ) OR NOT has_table_privilege(
    'nextstop_worker', 'nextstop.additional_live_refresh_control', 'UPDATE'
  ) OR has_table_privilege(
    'nextstop_api', 'nextstop.additional_live_refresh_control', 'SELECT,INSERT,UPDATE,DELETE'
  ) OR has_table_privilege(
    'nextstop_api', 'nextstop.german_live_refresh_control', 'SELECT,INSERT,UPDATE,DELETE'
  ) OR has_table_privilege(
    'nextstop_worker', 'nextstop.schema_migrations', 'SELECT'
  ) OR has_schema_privilege('nextstop_worker', 'nextstop', 'CREATE')
     OR NOT has_function_privilege(
       'nextstop_worker',
       'nextstop.rebuild_charging_park_power_projection(uuid)',
       'EXECUTE'
     ) OR NOT has_function_privilege(
       'nextstop_worker',
       'nextstop.rebuild_charging_campus_power_projection(uuid)',
       'EXECUTE'
     ) OR NOT has_function_privilege(
       'nextstop_worker',
       'nextstop.refresh_food_projection_statistics()',
       'EXECUTE'
     ) OR EXISTS (
       SELECT 1 FROM pg_roles
       WHERE rolname IN ('nextstop_api', 'nextstop_auth', 'nextstop_support', 'nextstop_backup')
         AND has_function_privilege(oid, 'nextstop.refresh_food_projection_statistics()', 'EXECUTE')
     ) THEN
    RAISE EXCEPTION 'nextstop_worker grants do not match the ingestion contract';
  END IF;
  IF NOT has_table_privilege('nextstop_backup','nextstop.app_attest_keys','SELECT')
     OR NOT has_table_privilege('nextstop_backup','nextstop.german_site_inventories','SELECT')
     OR NOT has_table_privilege('nextstop_backup','nextstop.viafrei_site_cache','SELECT')
     OR NOT has_table_privilege('nextstop_backup','nextstop.eround_catalogue','SELECT')
     OR NOT has_table_privilege('nextstop_backup','nextstop.site_status_receipts','SELECT')
     OR NOT has_table_privilege('nextstop_backup','nextstop.verified_site_bindings','SELECT')
     OR has_any_column_privilege('nextstop_backup','nextstop.verified_site_bindings','INSERT,UPDATE,REFERENCES')
     OR NOT has_table_privilege('nextstop_backup','nextstop.german_geographic_catalogues','SELECT')
     OR NOT has_table_privilege('nextstop_backup','nextstop.german_site_claims','SELECT')
     OR NOT has_table_privilege('nextstop_backup','nextstop.german_live_refresh_control','SELECT')
     OR NOT has_table_privilege('nextstop_backup','nextstop.additional_live_refresh_control','SELECT')
     OR NOT has_table_privilege('nextstop_backup','nextstop.schema_migrations','SELECT')
     OR has_table_privilege('nextstop_backup','nextstop.user_error_reports','SELECT,INSERT,UPDATE,DELETE')
     OR has_schema_privilege('nextstop_backup','nextstop','CREATE')
     OR EXISTS (SELECT 1 FROM pg_class c JOIN pg_namespace n ON n.oid=c.relnamespace
                WHERE n.nspname='nextstop' AND c.relkind='r'
                  AND has_table_privilege('nextstop_backup',c.oid,'INSERT,UPDATE,DELETE,TRUNCATE,REFERENCES,TRIGGER,MAINTAIN')) THEN
    RAISE EXCEPTION 'Backup role exceeds its report-excluding read-only contract';
  END IF;
END
$verify$;
