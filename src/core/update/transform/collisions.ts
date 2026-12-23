/**
 * THE COLLISION PREFLIGHT of move_tld (RDA-084). Two component tipos renamed onto one, or
 * one renamed onto a tipo the record already uses, end as ONE jsonb key — and jsonb keeps
 * only the last: the other value was gone, with nothing said. Two sections renamed onto
 * one, or onto one that has records, meet on the ids both use. So before the FIRST write
 * of a definition file (dry run included) every tipo is followed to its last name through
 * the file's ordered entries, and the file is refused naming the records where two values
 * (or two records) would end at one address.
 *
 * What is NOT a collision: a key with nothing in it ([], {}, null) beside one with a
 * value — the value stays ({@link foldRenamedKeys}); the item counters of the `meta`
 * column — the higher one stays; two tipos sharing a target that no record holds
 * together; an entry listed twice.
 *
 * TWO FIELDS DECLARED ONE (`merge_links`, merge_links.ts): when every entry a tipo goes
 * through declares it, and both values are lists of links, the record keeps both lists.
 * Judged here with the same query, and reported, dry run included.
 */

import { isJsonObject } from '../../concepts/guards.ts';
import {
	assertSectionTable,
	BULK_WRITABLE_MATRIX_TABLES,
	MATRIX_JSONB_COLUMNS,
	type SectionTableName,
} from '../../db/matrix.ts';
import { sql } from '../../db/postgres.ts';
import { DedaloError } from '../../errors/dedalo_error.ts';
import { AddressMap, type TipoStep } from './address_map.ts';
import { UNMERGEABLE_ITEM_PATH } from './merge_links.ts';
import type { TransformRecorder } from './report.ts';

/** Collisions named in the refusal's sentence, and read per query. */
const NAMED = 10;
const READ = 100;

/** A tipo that ends under a shared name, and whether every entry it goes through says `merge_links`. */
interface SharedName {
	first: string;
	last: string;
	declared: boolean;
}
type SharedNames = SharedName[];

/** One collision: where, and what meets there. */
interface Collision {
	table: string;
	section_tipo: string;
	section_id: string;
	names: string;
	last: string;
}

/** Refuse the file when two values or two records would end at one address. */
export async function assertNoCollisions(
	steps: readonly TipoStep[],
	recorder: TransformRecorder,
): Promise<void> {
	const components = sharedNames(steps, 'component');
	const found = [
		...(await recordCollisions(sharedNames(steps, 'section'))),
		...(await valueCollisions(components)),
	];
	if (found.length === 0) return reportMerges(components, recorder);
	for (const one of found) {
		recorder.record({
			op: 'refuse_collision',
			table: one.table,
			target: `${one.section_tipo}/${one.section_id}`,
			detail: `${one.names} would all become ${one.last}`,
		});
	}
	const list = found
		.slice(0, NAMED)
		.map(
			(one) => `${one.section_tipo}/${one.section_id} (${one.names} → ${one.last}, ${one.table})`,
		)
		.join('; ');
	throw new DedaloError('update.refused', {
		message: `changes_in_tipos: two values or records would end at one address and one of them would be lost: ${list}${found.length > NAMED ? '; and more' : ''} — the definition file is refused, nothing was written`,
		coordinates: { rule: 'move_tld_collision', found: found.length },
	});
}

/** The tipos of the file whose last name is shared. */
function sharedNames(steps: readonly TipoStep[], of: TipoStep['kind']): SharedNames {
	const map = new AddressMap();
	map.steps.push(...steps);
	const last = (tipo: string): string => {
		const moved = map.after({ componentTipo: tipo, sectionTipo: tipo, sectionId: 1 });
		return of === 'component' ? moved.componentTipo : moved.sectionTipo;
	};
	const named = steps
		.filter((step) => of === 'component' || step.kind === 'section')
		.flatMap((step) => [step.oldTipo, step.newTipo]);
	const pairs: SharedNames = [...new Set(named)].map((tipo) => ({
		first: tipo,
		last: last(tipo),
		declared: declaresMerge(tipo, steps),
	}));
	const holders = new Map<string, number>();
	for (const { last: end } of pairs) holders.set(end, (holders.get(end) ?? 0) + 1);
	return pairs.filter(({ last: end }) => (holders.get(end) ?? 0) > 1);
}

/** Does every entry this tipo goes through declare the merge? (None: it is the target's own.) */
function declaresMerge(tipo: string, steps: readonly TipoStep[]): boolean {
	let name = tipo;
	for (const step of steps) {
		if (step.oldTipo !== name) continue;
		if (step.kind !== 'component' || step.mergeLinks !== true) return false;
		name = step.newTipo;
	}
	return true;
}

/** The `names(first, last, declared)` relation of the three bound lists ($1, $2, $3). */
const NAMES =
	"unnest(string_to_array($1::text, ','), string_to_array($2::text, ','), string_to_array($3::text, ',')) AS names(first, last, declared)";

function namesParams(shared: SharedNames): string[] {
	return [
		shared.map(({ first }) => first).join(','),
		shared.map(({ last }) => last).join(','),
		shared.map(({ declared }) => (declared ? '1' : '0')).join(','),
	];
}

const RECORD_TABLES = BULK_WRITABLE_MATRIX_TABLES.filter(
	(table) => table !== 'matrix_counter' && table !== 'matrix_counter_dd',
);

/** Ids two renamed sections both use — live, or in the history a record would inherit. */
async function recordCollisions(shared: SharedNames): Promise<Collision[]> {
	if (shared.length === 0) return [];
	const addresses = [...RECORD_TABLES, 'matrix_time_machine']
		.map((table) => {
			assertSectionTable(table);
			return `SELECT section_tipo, section_id FROM "${table}" WHERE section_tipo = ANY(string_to_array($1::text, ','))`;
		})
		.join(' UNION ');
	const rows = await sql.unsafe(
		`SELECT 'records' AS "table", min(held.section_tipo) AS section_tipo, held.section_id::text AS section_id,
		        string_agg(held.section_tipo, ', ' ORDER BY held.section_tipo) AS names, names.last AS last
		   FROM (${addresses}) AS held JOIN ${NAMES} ON names.first = held.section_tipo
		  GROUP BY names.last, held.section_id HAVING count(*) > 1
		  ORDER BY names.last, held.section_id LIMIT ${READ}`,
		namesParams(shared),
	);
	return [...(rows as Collision[])];
}

/** Records (and whole-record snapshots in the history) holding values under two of the names. */
async function valueCollisions(shared: SharedNames): Promise<Collision[]> {
	if (shared.length === 0) return [];
	const found: Collision[] = [];
	for (const table of RECORD_TABLES)
		found.push(...(await valueCollisionsIn(table, (column) => `t."${column}"`, shared)));
	found.push(
		...(await valueCollisionsIn(
			'matrix_time_machine',
			(column) => `(t.data->'${column}')`,
			shared,
		)),
	);
	return found;
}

async function valueCollisionsIn(
	table: string,
	bagOf: (column: string) => string,
	shared: SharedNames,
): Promise<Collision[]> {
	assertSectionTable(table);
	const perColumn = MATRIX_JSONB_COLUMNS.filter((column) => column !== 'meta').map(
		(column) => `${heldTogether(table, bagOf(column))} AND NOT ${mergedIn(column)}`,
	);
	const rows = await sql.unsafe(
		`SELECT * FROM (${perColumn.join(' UNION ALL ')}) AS found ORDER BY section_tipo, section_id LIMIT ${READ}`,
		namesParams(shared),
	);
	return [...(rows as Collision[])];
}

/** One column's rows holding values under two names that end as one. */
function heldTogether(table: SectionTableName, bag: string): string {
	return `SELECT '${table}' AS "table", t.section_tipo, t.section_id::text AS section_id,
	        string_agg(names.first, ', ' ORDER BY names.first) AS names, names.last AS last
	   FROM "${table}" t
	   CROSS JOIN LATERAL jsonb_each(CASE WHEN jsonb_typeof(${bag}) = 'object' THEN ${bag} ELSE '{}'::jsonb END) AS held
	   JOIN ${NAMES} ON names.first = held.key
	  WHERE jsonb_typeof(${bag}) = 'object' AND jsonb_exists_any(${bag}, string_to_array($1::text, ','))
	    AND held.value NOT IN ('[]'::jsonb, '{}'::jsonb, 'null'::jsonb)
	  GROUP BY t.id, t.section_tipo, t.section_id, names.last HAVING count(*) > 1`;
}

/** Whether the merge keeps every value of a group: declared, and lists of links only. */
function mergedIn(column: string): string {
	if (column !== 'relation' && column !== 'relation_search') return 'false';
	const unmergeable =
		column === 'relation'
			? `jsonb_path_exists(held.value, '${UNMERGEABLE_ITEM_PATH}'::jsonpath)`
			: 'false';
	return `bool_and(names.declared = '1' AND jsonb_typeof(held.value) = 'array' AND NOT ${unmergeable})`;
}

/** Say which records will hold two lists as one: a line per table and target, some of them named. */
async function reportMerges(shared: SharedNames, recorder: TransformRecorder): Promise<void> {
	if (!shared.some(({ first, last, declared }) => declared && first !== last)) return;
	for (const table of [...RECORD_TABLES, 'matrix_time_machine']) {
		assertSectionTable(table);
		const bag = table === 'matrix_time_machine' ? "(t.data->'relation')" : 't."relation"';
		const rows = (await sql.unsafe(
			`SELECT names, last, count(*)::int AS records,
			        array_to_string((array_agg(section_tipo || '/' || section_id ORDER BY section_tipo, section_id))[1:${NAMED}], ', ') AS addresses
			   FROM (${heldTogether(table, bag)} AND ${mergedIn('relation')}) AS merged
			  GROUP BY names, last ORDER BY last, names`,
			namesParams(shared),
		)) as { names: string; last: string; records: number; addresses: string }[];
		for (const { names, last, records, addresses } of rows)
			recorder.record({
				op: 'merge_links',
				table,
				target: last,
				detail: `the links of ${names} in one list (${records} rows): ${addresses}`,
			});
	}
}

// ---------------------------------------------------------------------------
// The fold: two keys that are one after the rename
// ---------------------------------------------------------------------------

function holdsNothing(value: unknown): boolean {
	if (value === null || value === undefined) return true;
	return typeof value === 'object' && Object.keys(value).length === 0;
}

/** A `meta` item counter (`[{count: n}]`), or null. */
function itemCount(value: unknown): number | null {
	const first = Array.isArray(value) && value.length === 1 ? value[0] : null;
	if (!isJsonObject(first) || Object.keys(first).length !== 1) return null;
	return typeof first.count === 'number' ? first.count : null;
}

/** The one value two keys keep; refused when both hold one (the preflight's last guard). */
function keptValue(ours: unknown, theirs: unknown, oldTipo: string, newTipo: string): unknown {
	if (holdsNothing(ours)) return theirs;
	if (holdsNothing(theirs)) return ours;
	const one = itemCount(ours);
	const two = itemCount(theirs);
	if (one !== null && two !== null) return one > two ? ours : theirs;
	throw new DedaloError('update.refused', {
		message: `changes_in_tipos: a value under ${oldTipo} would replace the one under ${newTipo} — the definition file is refused and rolled back`,
		coordinates: { rule: 'move_tld_collision' },
	});
}

/** `value` with what `oldTipo` holds given to `newTipo` wherever an object has BOTH keys. */
export function foldRenamedKeys(value: unknown, oldTipo: string, newTipo: string): unknown {
	if (Array.isArray(value)) return value.map((item) => foldRenamedKeys(item, oldTipo, newTipo));
	if (!isJsonObject(value)) return value;
	const both = Object.hasOwn(value, oldTipo) && Object.hasOwn(value, newTipo);
	const entries = Object.entries(value)
		.filter(([key]) => !both || key !== oldTipo)
		.map(([key, item]) => {
			const kept =
				both && key === newTipo ? keptValue(value[oldTipo], item, oldTipo, newTipo) : item;
			return [key, foldRenamedKeys(kept, oldTipo, newTipo)];
		});
	return Object.fromEntries(entries);
}
