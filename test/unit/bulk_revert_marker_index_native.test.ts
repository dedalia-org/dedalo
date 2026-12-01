/**
 * GATE — THE BULK REVERT PLACES CASCADE MARKERS BY ADDRESS, NOT BY SCAN (RCX-147;
 * tools/tool_time_machine/server/bulk_revert_records.ts assignCascadeMarkers).
 *
 * Matching every unit against every marker (and every marker against every
 * other) was quadratic and synchronous: reverting the revert of a large import —
 * one role-4 marker per born record — froze the single event loop for minutes.
 * The markers are now indexed by record address and each image / snapshot is
 * read for the addresses it carries once.
 *
 *   EQUIVALENCE. On random graphs (shared addresses, string/number section
 *   ids, reference cycles, self-references, markers of one record twice) the
 *   result equals the naive reference below — the pre-index implementation,
 *   kept here verbatim as the specification: same byUnit lists, same children,
 *   same roots, same order.
 *   SCALE. 30 000 records reverted-of-a-revert (each unit owns its record's
 *   marker, each marker's snapshot links the next record) completes in well
 *   under the time the quadratic scan needed for 3 000.
 */

import { describe, expect, test } from 'bun:test';
import { compareLocators } from '../../src/core/concepts/locator.ts';
import { TM_ROLE } from '../../src/core/db/time_machine.ts';
import type {
	RecordMarker,
	RevertKey,
	RevertUnit,
	RunRow,
} from '../../tools/tool_time_machine/server/bulk_revert_plan.ts';
import { assignCascadeMarkers } from '../../tools/tool_time_machine/server/bulk_revert_records.ts';

const SECTIONS = ['zzbrmi1', 'zzbrmi2'];

let rowId = 0;
const row = (
	sectionTipo: string,
	sectionId: number,
	data: unknown,
	role: number | null,
): RunRow => ({
	id: ++rowId,
	section_id: sectionId,
	section_tipo: sectionTipo,
	tipo: 'zzbrmi9',
	lang: 'lg-nolan',
	data,
	data_absent: false,
	tm_role: role,
});

const locator = (sectionTipo: string, sectionId: number | string) => ({
	type: 'dd151',
	section_tipo: sectionTipo,
	section_id: sectionId,
	from_component_tipo: 'zzbrmi9',
});

const marker = (sectionTipo: string, sectionId: number, links: unknown[]): RecordMarker => ({
	sectionTipo,
	sectionId,
	row: row(sectionTipo, sectionId, { relation: { zzbrmi9: links } }, TM_ROLE.cascadeDelete),
});

const unit = (sectionTipo: string, sectionId: number, before: unknown[]): RevertUnit => {
	const key: RevertKey = {
		sectionTipo,
		sectionId,
		tipo: 'zzbrmi9',
		model: 'component_portal',
		sliced: false,
		lang: 'lg-nolan',
		rows: [row(sectionTipo, sectionId, before, TM_ROLE.before)],
		exact: true,
		composed: false,
		framed: false,
	};
	return { sectionTipo, sectionId, keys: [key], composed: null } as unknown as RevertUnit;
};

// ---- the naive reference (the pre-index implementation, verbatim in effect) ----

function referencesRecord(value: unknown, sectionTipo: string, sectionId: number): boolean {
	if (!Array.isArray(value)) return false;
	return value.some(
		(item) =>
			item !== null &&
			typeof item === 'object' &&
			compareLocators(
				item as Parameters<typeof compareLocators>[0],
				{ section_tipo: sectionTipo, section_id: sectionId },
				['section_tipo', 'section_id'],
			),
	);
}

function snapshotValues(m: RecordMarker): unknown[] {
	const relation = (m.row.data as { relation?: Record<string, unknown> }).relation ?? {};
	return Object.values(relation);
}

function naive(units: readonly RevertUnit[], markers: readonly RecordMarker[]) {
	const newestFirst = [...markers].sort((a, b) => b.row.id - a.row.id);
	const byUnit = new Map<RevertUnit, RecordMarker[]>();
	const owned = new Set<RecordMarker>();
	for (const u of units) {
		const images = u.keys.flatMap((key) =>
			key.rows.filter((r) => !key.exact || r.tm_role === TM_ROLE.before).map((r) => r.data),
		);
		const mine = newestFirst.filter(
			(m) =>
				(m.sectionTipo === u.sectionTipo && m.sectionId === u.sectionId) ||
				images.some((image) => referencesRecord(image, m.sectionTipo, m.sectionId)),
		);
		if (mine.length === 0) continue;
		byUnit.set(u, mine);
		for (const m of mine) owned.add(m);
	}
	const snapshots = new Map(newestFirst.map((m) => [m, snapshotValues(m)]));
	const same = (a: RecordMarker, b: RecordMarker) =>
		a.sectionTipo === b.sectionTipo && a.sectionId === b.sectionId;
	const references = (parent: RecordMarker, child: RecordMarker): boolean =>
		!same(parent, child) &&
		(snapshots.get(parent) ?? []).some((v) =>
			referencesRecord(v, child.sectionTipo, child.sectionId),
		);
	const children = new Map<RecordMarker, RecordMarker[]>();
	const placed = new Set<RecordMarker>(owned);
	const adopt = (parent: RecordMarker): void => {
		const kids = newestFirst.filter((m) => !placed.has(m) && references(parent, m));
		if (kids.length === 0) return;
		for (const kid of kids) placed.add(kid);
		children.set(parent, kids);
		for (const kid of kids) adopt(kid);
	};
	for (const m of newestFirst) if (owned.has(m)) adopt(m);
	const roots: RecordMarker[] = [];
	for (;;) {
		const free = newestFirst.filter((m) => !placed.has(m));
		if (free.length === 0) break;
		const root =
			free.find((m) => !free.some((other) => other !== m && references(other, m))) ??
			(free[0] as RecordMarker);
		placed.add(root);
		roots.push(root);
		adopt(root);
	}
	roots.sort((a, b) => b.row.id - a.row.id);
	return { byUnit, standalone: roots, children };
}

// ---- random graphs ----

function rng(seed: number): () => number {
	let state = seed >>> 0;
	return () => {
		state = (state * 1664525 + 1013904223) >>> 0;
		return state / 2 ** 32;
	};
}

function randomCase(seed: number) {
	const random = rng(seed);
	const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)] as T;
	const ids = Array.from({ length: 2 + Math.floor(random() * 10) }, (_, i) => i + 1);
	const anyLink = () => {
		const id = pick(ids);
		// a numeric-string id, and now and then a locator of no record of ours
		return random() < 0.2
			? locator(pick(SECTIONS), String(id))
			: random() < 0.1
				? locator('zzbrmo1', id)
				: locator(pick(SECTIONS), id);
	};
	const links = () => Array.from({ length: Math.floor(random() * 3) }, anyLink);
	const markers = Array.from({ length: Math.floor(random() * 12) }, () =>
		marker(pick(SECTIONS), pick(ids), links()),
	);
	const units = Array.from({ length: Math.floor(random() * 6) }, () =>
		unit(pick(SECTIONS), pick(ids), links()),
	);
	return { units, markers };
}

const shape = (result: ReturnType<typeof naive>) => ({
	byUnit: [...result.byUnit].map(([u, list]) => [
		u.keys[0]?.rows[0]?.id,
		list.map((m) => m.row.id),
	]),
	standalone: result.standalone.map((m) => m.row.id),
	children: [...result.children]
		.map(([parent, kids]) => [parent.row.id, kids.map((m) => m.row.id)] as const)
		.sort((a, b) => a[0] - b[0]),
});

describe('cascade markers are placed by address (RCX-147)', () => {
	test('EQUIVALENCE: 2 000 random graphs place every marker exactly as the naive scan does', () => {
		let nonTrivial = 0;
		for (let seed = 1; seed <= 2000; seed++) {
			const { units, markers } = randomCase(seed);
			const expected = shape(naive(units, markers));
			const actual = shape(assignCascadeMarkers(units, markers));
			expect({ seed, ...actual }).toEqual({ seed, ...expected });
			if (expected.children.length > 0 && expected.standalone.length > 0) nonTrivial++;
		}
		// FLOOR: the generator really builds nested and standalone groups.
		expect(nonTrivial).toBeGreaterThan(200);
	});

	test('SCALE: 30 000 markers of a reverted revert are placed without a quadratic scan', () => {
		const count = 30_000;
		const markers: RecordMarker[] = [];
		const units: RevertUnit[] = [];
		for (let id = 1; id <= count; id++) {
			markers.push(marker('zzbrmi1', id, [locator('zzbrmi1', id + 1)]));
			units.push(unit('zzbrmi1', id, [locator('zzbrmi2', id)]));
		}
		// half of them free of any unit: the root search runs over 15 000
		const owning = units.slice(0, count / 2);
		const started = performance.now();
		const result = assignCascadeMarkers(owning, markers);
		const elapsed = performance.now() - started;
		expect(result.byUnit.size).toBe(count / 2);
		// The quadratic scan took ~1 s at 3 000 and ~100 s at 30 000.
		expect(elapsed).toBeLessThan(3000);
	});
});
