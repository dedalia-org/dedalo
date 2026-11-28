-- 0016 — matrix_pending_task: the durable store of dd1604 Pending tasks (2026-11-28, RCD-24).
--
-- SHARED-SCHEMA NEW MATRIX TABLE: the table behind section dd1604 (Pending
-- tasks, under dd32; its matrix_table node dd1618 names `matrix_pending_task`).
-- An existing install receives the shared schema ONLY through this lane (the
-- installer restores a seed once, at birth; a v6-migrated database reaches v7
-- first boot with no seed at all), so a new section table has no other road.
-- install/db/seed/schema.sql carries the same table for a fresh install; this
-- file is then a no-op (IF NOT EXISTS everywhere).
--
-- WHAT IT HOLDS. Engine-owed work that must survive a restart. First kind:
-- `observer_obligation` — the post-COMMIT observer recompute of a record write
-- (src/core/section_record/obligation_ledger.ts). The row is written INSIDE the
-- save transaction that creates the obligation (a rollback leaves none), deleted
-- when the drain succeeds, and replayed by the next boot when a restart lands
-- between COMMIT and drain. Only writer: src/core/db/pending_task_store.ts.
--
-- WHY THE ACTIVITY SHAPE (owner ruling 2026-11-28). The section_id comes from
-- the table's OWN sequence (DEFAULT nextval), exactly like matrix_activity, and
-- never from matrix_counter: the row is written inside a caller's save
-- transaction, and a counter allocation holds the dd1604 counter row lock until
-- that transaction commits — every observed save of the instance would queue
-- behind any long import. Pending rows are transient, engine-written, never
-- user-minted: gapless ids buy nothing. Nothing may allocate a dd1604 id through
-- matrix_counter (dd1604 is consultation-only: every user write door refuses).
--
-- SHAPE. Column for column the matrix_activity shape (id + "timestamp" +
-- sequence section_id + defaulted NOT NULL section_tipo + the standard jsonb
-- bags), with the seed's two constraints inline under the seed's names. No GIN,
-- no search-store triggers: a store of a handful of transient rows, read by
-- address only (the UNIQUE key serves it). Pinned against the seed block by
-- test/unit/migration_shared_row_tripwire.test.ts.
--
-- SAFE AT BOOT: a CREATE of a table that does not exist takes no lock any
-- reader holds; lock_timeout bounds the wait anyway (migrate.ts retries 55P03).

SET LOCAL lock_timeout = '5s';

CREATE SEQUENCE IF NOT EXISTS public.matrix_pending_task_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

CREATE SEQUENCE IF NOT EXISTS public.matrix_pending_task_section_id_seq
    START WITH 1
    INCREMENT BY 1
    NO MINVALUE
    NO MAXVALUE
    CACHE 1;

CREATE TABLE IF NOT EXISTS public.matrix_pending_task (
    id integer DEFAULT nextval('public.matrix_pending_task_id_seq'::regclass) NOT NULL,
    "timestamp" timestamp without time zone DEFAULT now(),
    section_id integer DEFAULT nextval('public.matrix_pending_task_section_id_seq'::regclass),
    section_tipo character varying DEFAULT 'dd1604'::character varying NOT NULL,
    data jsonb,
    relation jsonb,
    string jsonb,
    date jsonb,
    iri jsonb,
    geo jsonb,
    number jsonb,
    media jsonb,
    misc jsonb,
    relation_search jsonb,
    meta jsonb,
    CONSTRAINT matrix_pending_task_pkey PRIMARY KEY (id),
    CONSTRAINT matrix_pending_task_section_id_section_tipo_key UNIQUE (section_id, section_tipo)
);

COMMENT ON TABLE public.matrix_pending_task IS 'Pending tasks (dd1604): durable engine work owed after a COMMIT, deleted when done';

ALTER SEQUENCE public.matrix_pending_task_id_seq OWNED BY public.matrix_pending_task.id;

ALTER SEQUENCE public.matrix_pending_task_section_id_seq OWNED BY public.matrix_pending_task.section_id;
