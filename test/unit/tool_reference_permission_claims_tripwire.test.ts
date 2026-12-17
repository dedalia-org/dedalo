/**
 * TRIPWIRE: what a tool's developer reference says about an action's
 * PERMISSION GATE is what the loaded tool declares (RCZ-220, 2026-12-16).
 *
 * The developer reference (docs/development/tools/reference/tool_<name>.md)
 * states each action's declarative gate — the kind (`section`, `record_tipo`,
 * `global_admin`, `null`…) and its `minLevel`. Nothing compared those claims
 * with `apiActions`, and they drifted: the Time Machine page kept
 * `bulk_revert_process` at `section` level 2 after the owner ruling made it
 * `global_admin` (D5, RCX-300), and the media-versions page named a gate kind
 * (`'record'`) its actions do not declare (`'record_tipo'`). A reader auditing
 * who may run a bulk undo from the manual was told the wrong thing.
 *
 * THE CENSUS. Every page whose name is a LOADED tool is scanned (comments and
 * prose alike) for the claim shapes the pages use:
 *
 *  - CODE    `<action>: { permission: '<kind>'[, minLevel: n]` (the quoted
 *            apiActions block);
 *  - ROW     a reference-table row `| \`<action>\` | declarative[:] …` with
 *            either `` `permission: '<kind>'[, minLevel: n]` `` or
 *            `` `<kind>` [@ level n] ``;
 *  - PROSE   `` `<action>` `` followed (same clause: no `.`, `)`, `|`, backtick
 *            or newline in between, ≤ 40 chars) by
 *            `` `permission: '<kind>'|null[, minLevel: n]` ``;
 *  - EVERY   "every/each [media] action … `permission: '<kind>'`" (≤ 80 chars, no
 *            `.` before the claim) — a claim over every action of the tool
 *            except those its sentence names (an exception is named, never
 *            implied).
 *
 * Each claim must name an action the tool declares, with that kind, and — when
 * the claim states one — that minLevel. A claim on an action the tool does not
 * have is red too (a renamed or removed action leaves the page stale).
 *
 * THE HONEST LIMIT. This reads the claim SHAPES above; a claim worded otherwise
 * ("gated at write on the section") is not parsed, and a page that states no
 * gate at all is not required to. The floor below keeps the scan from passing
 * vacuously (a regex that stops matching is red, not green). It checks the
 * declarative half only — the imperative re-gates a page describes are the
 * handler's, proven by that tool's own gates.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { loadToolModules } from '../../src/core/tools/loader.ts';
import { docsPages } from '../helpers/docs_corpus.ts';

const REPO_ROOT = join(import.meta.dir, '..', '..');

/** The tool reference pages' directory, repo-relative — a filter over the manual's ONE lister (docs_corpus). */
const REFERENCE_DIR = 'docs/development/tools/reference';

/** One permission claim read from a reference page. */
interface PermissionClaim {
	action: string;
	/** The gate kind as written, `null` spelled as the string 'null'. */
	kind: string;
	/** The claimed minLevel, when the claim states one. */
	minLevel: number | null;
	/** Which claim shape produced it (for the failure message). */
	shape: 'code' | 'row' | 'prose' | 'every';
}

const ACTION = '[a-z][a-z0-9_]*';
const CODE = new RegExp(
	`\\b(${ACTION}):\\s*\\{\\s*permission:\\s*'([a-z_]+)'(?:,\\s*minLevel:\\s*(\\d))?`,
	'g',
);
const ROW = new RegExp(
	`^\\|\\s*\`(${ACTION})\`\\s*\\|\\s*declarative:?\\s*` +
		`(?:\`permission:\\s*'([a-z_]+)'(?:,\\s*minLevel:\\s*(\\d))?\`|\`([a-z_]+)\`(?:\\s*@\\s*level\\s*(\\d))?)`,
	'gm',
);
const PROSE = new RegExp(
	`\`(${ACTION})\`[^\`|\\n.)]{0,40}?\`permission:\\s*(?:'([a-z_]+)'|(null))(?:,\\s*minLevel:\\s*(\\d))?\``,
	'g',
);
const EVERY =
	/\b(?:[Ee]very|[Ee]ach) (?:media )?action\b[^.\n]{0,80}?`permission:\s*'([a-z_]+)'[^\n]*?(?:\.\s|\.$|$)/gm;
const NAMED = new RegExp(`\`(${ACTION})\``, 'g');

const level = (raw: string | undefined): number | null => (raw === undefined ? null : Number(raw));

/** Every claim on one page; `actions` is the tool's declared action set (for EVERY). */
function readPermissionClaims(page: string, actions: readonly string[]): PermissionClaim[] {
	const claims: PermissionClaim[] = [];
	for (const m of page.matchAll(CODE)) {
		claims.push({
			action: m[1] as string,
			kind: m[2] as string,
			minLevel: level(m[3]),
			shape: 'code',
		});
	}
	for (const m of page.matchAll(ROW)) {
		claims.push({
			action: m[1] as string,
			kind: (m[2] ?? m[4]) as string,
			minLevel: level(m[3] ?? m[5]),
			shape: 'row',
		});
	}
	for (const m of page.matchAll(PROSE)) {
		claims.push({
			action: m[1] as string,
			kind: m[2] ?? 'null',
			minLevel: level(m[4]),
			shape: 'prose',
		});
	}
	for (const m of page.matchAll(EVERY)) {
		const named = new Set([...m[0].matchAll(NAMED)].map((n) => n[1] as string));
		for (const action of actions) {
			if (!named.has(action))
				claims.push({ action, kind: m[1] as string, minLevel: null, shape: 'every' });
		}
	}
	return claims;
}

/** The declared gate of one action, as the claim compares it. */
interface DeclaredGate {
	permission: unknown;
	minLevel?: number;
}

/** The mismatch text of one claim against the declared specs, or null. */
function claimMismatch(
	page: string,
	claim: PermissionClaim,
	specs: Readonly<Record<string, DeclaredGate>>,
): string | null {
	const spec = Object.hasOwn(specs, claim.action) ? specs[claim.action] : undefined;
	const said = `${claim.kind}${claim.minLevel === null ? '' : ` @ ${claim.minLevel}`} (${claim.shape})`;
	if (spec === undefined)
		return `${page}: \`${claim.action}\` claimed ${said} — the tool declares no such action`;
	const kind = String(spec.permission);
	if (kind !== claim.kind)
		return `${page}: \`${claim.action}\` claimed ${said} — declared '${kind}'`;
	if (claim.minLevel !== null && spec.minLevel !== claim.minLevel) {
		return `${page}: \`${claim.action}\` claimed ${said} — declared minLevel ${String(spec.minLevel)}`;
	}
	return null;
}

describe('tool reference pages state the gate apiActions declares (RCZ-220)', () => {
	test('every parsed permission claim matches the loaded tool', async () => {
		const registry = await loadToolModules();
		expect(registry.size).toBeGreaterThan(10);
		const pages = docsPages()
			.filter((path) => dirname(path) === REFERENCE_DIR)
			.map((path) => basename(path))
			.filter((name) => /^tool_[a-z0-9_]+\.md$/.test(name));
		const mismatches: string[] = [];
		let claimCount = 0;
		const pagesWithClaims = new Set<string>();
		for (const page of pages) {
			const loaded = registry.get(page.replace(/\.md$/, ''));
			if (loaded === undefined) continue;
			const specs = loaded.module.apiActions as Readonly<Record<string, DeclaredGate>>;
			const claims = readPermissionClaims(
				readFileSync(join(REPO_ROOT, REFERENCE_DIR, page), 'utf8'),
				Object.keys(specs),
			);
			if (claims.length > 0) pagesWithClaims.add(page);
			claimCount += claims.length;
			for (const claim of claims) {
				const mismatch = claimMismatch(page, claim, specs);
				if (mismatch !== null) mismatches.push(mismatch);
			}
		}
		// Non-vacuity: the shapes still match the pages (measured 2026-12-16:
		// 18 pages, 90+ claims). A regex that stops matching must not go green.
		expect(pagesWithClaims.size).toBeGreaterThanOrEqual(15);
		expect(claimCount).toBeGreaterThanOrEqual(60);
		expect(mismatches).toEqual([]);
	});

	test('the reader sees each shape, and a drifted claim is named', () => {
		const specs: Record<string, DeclaredGate> = {
			bulk_revert_process: { permission: 'global_admin' },
			apply_value: { permission: 'tipo', minLevel: 2 },
			get_job_status: { permission: null },
		};
		const page = [
			"\tbulk_revert_process: { permission: 'section', minLevel: 2, handler: x },",
			'| `apply_value` | declarative: `tipo` @ level 1 (read) | x |',
			'- **`get_job_status`** — polls what `apply_value` returns). Its gate, `permission: null`, is deliberate.',
			"Every action is gated `permission: 'tipo'` (`get_job_status` excepted).",
			"`renamed_action` (`permission: 'tipo', minLevel: 2`)",
		].join('\n');
		const claims = readPermissionClaims(page, Object.keys(specs));
		const shapes = new Set(claims.map((claim) => claim.shape));
		expect([...shapes].sort()).toEqual(['code', 'every', 'prose', 'row']);
		const mismatches = claims
			.map((claim) => claimMismatch('p.md', claim, specs))
			.filter((text): text is string => text !== null);
		expect(
			mismatches.some((text) => text.includes('`bulk_revert_process` claimed section @ 2')),
		).toBe(true);
		expect(mismatches.some((text) => text.includes('`apply_value` claimed tipo @ 1 (row)'))).toBe(
			true,
		);
		expect(
			mismatches.some((text) => text.includes('`bulk_revert_process` claimed tipo (every)')),
		).toBe(true);
		expect(
			mismatches.some(
				(text) => text.includes('`renamed_action`') && text.includes('no such action'),
			),
		).toBe(true);
		// The clause boundary: the `apply_value` mention past the `.` is not read as a null claim,
		// and the EVERY sentence's named exception is not claimed.
		expect(mismatches.some((text) => text.includes('`apply_value` claimed null'))).toBe(false);
		expect(mismatches.some((text) => text.includes('`get_job_status` claimed tipo'))).toBe(false);
	});
});
