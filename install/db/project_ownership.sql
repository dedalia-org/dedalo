-- Hand a Dédalo project's database to the role that will run it: the database, the
-- schema public, and every table, view, sequence and function in it. Members of an
-- extension stay as they are; other databases and other schemas are not touched.
--
-- Run by a PostgreSQL superuser, connected to THAT database (-d), as one transaction:
--
--   psql -X -v ON_ERROR_STOP=1 -1 -d <database> -v role=<role> -f - < project_ownership.sql
--
-- The installer prints this command when the role does not own the project
-- (src/core/install/existing_target.ts). Gate: test/unit/install_existing_target_native.test.ts.

SELECT format('ALTER DATABASE %I OWNER TO %I', current_database(), :'role') \gexec

GRANT USAGE, CREATE ON SCHEMA public TO :"role";

-- A column's own sequence follows its table.
SELECT format('ALTER TABLE %s OWNER TO %I', c.oid::regclass, :'role')
  FROM pg_class c
 WHERE c.relnamespace = 'public'::regnamespace
   AND c.relkind IN ('r', 'p', 'v', 'm', 'S', 'f')
   AND NOT EXISTS (
	SELECT 1 FROM pg_depend d
	 WHERE d.classid = 'pg_class'::regclass AND d.objid = c.oid
	   AND (d.deptype = 'e' OR (c.relkind = 'S' AND d.deptype IN ('a', 'i')))) \gexec

SELECT format('ALTER ROUTINE %s OWNER TO %I', p.oid::regprocedure, :'role')
  FROM pg_proc p
 WHERE p.pronamespace = 'public'::regnamespace
   AND p.prokind <> 'a'
   AND NOT EXISTS (
	SELECT 1 FROM pg_depend d
	 WHERE d.classid = 'pg_proc'::regclass AND d.objid = p.oid AND d.deptype = 'e') \gexec
