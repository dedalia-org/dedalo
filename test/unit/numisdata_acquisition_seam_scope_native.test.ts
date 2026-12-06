/**
 * tool_numisdata_acquisition — the test seam can rebind commit_lots' write
 * targets ONLY to the shipped tipos or to `zz` scratch tipos
 * (`withAcquisitionSeamForTests`; the twin of ai_spend's seamLedger/seamLimits).
 *
 * The dd128 write census records this tool as `not-dd128` because every write
 * target is a module constant, never the payload. The seam is the one other way
 * to name a target; unbounded, it could point commit_lots at ANY section
 * (dd128 users among them) and the census verdict would rest on a promise.
 * OUTCOMES:
 *  S1 a seam naming a non-scratch tipo that is not the shipped one (dd128 as the
 *     lot section) is REFUSED before the work runs (internal.invariant);
 *  S2 a seam of shipped tipos, or of `zz` scratch tipos, runs the work;
 *  S3 the shipped targets themselves name no `dd` tipo — the census's
 *     `not-dd128` verdict, measured.
 *
 *
 * THE TRANSPORT OVERRIDE IS TEST-ONLY (review fold ab146cd5f8 S3 #2). A seam
 * also carries the harvesting door's `HarvestDeps` — its `hop` replaces the
 * socket (and the SSRF-pinned connect) with a scripted site. Census over the
 * engine corpus (src/, tools/, scripts/, tests excluded), both acquisition
 * tools' seams:
 *  S4 every `with*SeamForTests` is named by NO production file but its own
 *     (only a gate opens a seam: no request, no tool option, no handler);
 *  S5 the seam's AsyncLocalStorage is `.run` ONLY inside that function;
 *  S6 every `harvestFetch` second argument in the tool is a call of an accessor
 *     whose whole body reads that store (`return <seam>.getStore()?.harvest;`)
 *     — never a value built from a request or an option.
 * Planted controls: a production caller of the seam, a stray `.run`, an
 * options-built deps argument are each found. Floors: both seams, ≥ 2 deps sites.
 *
 * SITUATION: none — nothing is written; the work callbacks only report that
 * they ran.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { getTldFromTipo } from '../../src/core/ontology/tld.ts';
import {
	NUMISDATA_ACQUISITION_TARGETS,
	withAcquisitionSeamForTests,
} from '../../tools/tool_numisdata_acquisition/server/index.ts';
import { REPO_ROOT, writePathSourceFiles } from '../helpers/write_path_corpus.ts';

async function outcomeOf(targets: Record<string, string>): Promise<string> {
	let ran = false;
	const result = await withAcquisitionSeamForTests(
		{ targets: targets as unknown as typeof NUMISDATA_ACQUISITION_TARGETS },
		async () => {
			ran = true;
			return 'ran';
		},
	).then(
		(value) => value,
		(error: unknown) => (error as { code?: string }).code ?? String(error),
	);
	if (result !== 'ran') expect(ran).toBe(false);
	return result;
}

describe('the acquisition seam is scratch-only', () => {
	test('S1 a seam naming dd128 (or any non-shipped, non-zz tipo) is refused before the work runs', async () => {
		expect(await outcomeOf({ ...NUMISDATA_ACQUISITION_TARGETS, object: 'dd128' })).toBe(
			'internal.invariant',
		);
		expect(await outcomeOf({ ...NUMISDATA_ACQUISITION_TARGETS, imageSection: 'test3' })).toBe(
			'internal.invariant',
		);
	});

	test('S2 shipped tipos, and zz scratch tipos, run the work', async () => {
		expect(await outcomeOf({ ...NUMISDATA_ACQUISITION_TARGETS })).toBe('ran');
		const scratch = Object.fromEntries(
			Object.keys(NUMISDATA_ACQUISITION_TARGETS).map((field, index) => [field, `zzsq${index + 1}`]),
		);
		expect(await outcomeOf(scratch)).toBe('ran');
	});

	test('S3 the shipped targets name no dd tipo (the census not-dd128 verdict)', () => {
		const tipos = Object.values(NUMISDATA_ACQUISITION_TARGETS);
		expect(tipos.length).toBeGreaterThan(0);
		expect(tipos.filter((tipo) => getTldFromTipo(tipo) === 'dd')).toEqual([]);
	});
});

// ── THE TRANSPORT OVERRIDE IS TEST-ONLY (S4–S6) ───────────────────────────────

/** The text of the `{…}` block opening at or after `from` (brace-matched; strings skipped). */
function blockAt(code: string, from: number): string {
	const open = code.indexOf('{', from);
	let depth = 0;
	for (let i = open; i < code.length; i++) {
		const ch = code[i];
		if (ch === "'" || ch === '"' || ch === '`') {
			i = code.indexOf(ch, i + 1);
			if (i === -1) break;
			continue;
		}
		if (ch === '{') depth += 1;
		else if (ch === '}') {
			depth -= 1;
			if (depth === 0) return code.slice(open, i + 1);
		}
	}
	return code.slice(open);
}

/** The top-level arguments of the call whose `(` is at `open` (strings skipped). */
function callArguments(code: string, open: number): string[] {
	const args: string[] = [];
	let depth = 0;
	let start = open + 1;
	for (let i = open; i < code.length; i++) {
		const ch = code[i];
		if (ch === "'" || ch === '"' || ch === '`') {
			i = code.indexOf(ch, i + 1);
			if (i === -1) break;
			continue;
		}
		if (ch === '(' || ch === '[' || ch === '{') depth += 1;
		else if (ch === ')' || ch === ']' || ch === '}') {
			depth -= 1;
			if (depth === 0) {
				args.push(code.slice(start, i).trim());
				return args.filter((arg) => arg !== '');
			}
		} else if (ch === ',' && depth === 1) {
			args.push(code.slice(start, i).trim());
			start = i + 1;
		}
	}
	return args;
}

interface SeamCensus {
	seams: string[];
	depsSites: number;
	violations: string[];
}

/** S4–S6 over `{path: source}`: the test seams, the deps sites, every violation. */
function seamCensus(sources: Record<string, string>): SeamCensus {
	const violations: string[] = [];
	const seams: string[] = [];
	let depsSites = 0;
	for (const [file, code] of Object.entries(sources)) {
		for (const seam of code.matchAll(/export async function (with\w*SeamForTests)\b/g)) {
			const name = seam[1] as string;
			seams.push(name);
			const body = blockAt(code, seam.index ?? 0);
			// S4 — no other production file names it
			for (const [other, otherCode] of Object.entries(sources)) {
				if (other !== file && new RegExp(`\\b${name}\\b`).test(otherCode))
					violations.push(`${other}: names the test seam ${name}`);
			}
			// S5 — the store is run ONLY inside the seam function
			const store = /const (\w+) = new AsyncLocalStorage<\w*Seam>/.exec(code)?.[1];
			if (store === undefined) {
				violations.push(`${file}: ${name} has no AsyncLocalStorage<…Seam> store`);
				continue;
			}
			const runs = [...code.matchAll(new RegExp(`\\b${store}\\.run\\(`, 'g'))].length;
			const inside = [...body.matchAll(new RegExp(`\\b${store}\\.run\\(`, 'g'))].length;
			if (runs !== inside || inside === 0)
				violations.push(`${file}: ${store}.run outside ${name} (${runs - inside})`);
			// S6 — every harvestFetch deps argument of the tool is a store accessor
			const tool = file.split('/').slice(0, 2).join('/');
			for (const [site, siteCode] of Object.entries(sources)) {
				if (!site.startsWith(`${tool}/`)) continue;
				for (const call of siteCode.matchAll(/\bharvestFetch\s*\(/g)) {
					const args = callArguments(siteCode, (call.index ?? 0) + call[0].length - 1);
					if (args.length < 2) continue;
					depsSites += 1;
					const accessor = /^(\w+)\(\)$/.exec(args[1] as string)?.[1];
					const declared =
						accessor === undefined
							? undefined
							: Object.values(sources)
									.map((text) => new RegExp(`function ${accessor}\\(\\)[^{]*`).exec(text))
									.find((found) => found !== null);
					const accessorBody =
						declared === undefined || declared === null
							? ''
							: blockAt(declared.input, declared.index).replace(/\s+/g, ' ');
					if (accessorBody !== `{ return ${store}.getStore()?.harvest; }`)
						violations.push(`${site}: harvestFetch deps '${args[1]}' is not the seam store`);
				}
			}
		}
	}
	return { seams: seams.sort(), depsSites, violations };
}

function productionSources(): Record<string, string> {
	const out: Record<string, string> = {};
	for (const file of writePathSourceFiles())
		out[file] = readFileSync(join(REPO_ROOT, file), 'utf8');
	return out;
}

describe('the harvesting transport override reaches the engine only through a test seam', () => {
	test('S4–S6 the engine: both seams test-only, every deps argument the seam store', () => {
		const census = seamCensus(productionSources());
		expect(census.seams).toEqual(
			expect.arrayContaining(['withAcquisitionSeamForTests', 'withBibliographySeamForTests']),
		);
		expect(census.depsSites).toBeGreaterThanOrEqual(2); // FLOOR
		expect(census.violations).toEqual([]);
	});

	test('planted controls: a production caller, a stray run, an options-built deps argument', () => {
		const sources = productionSources();
		const seamFile = 'tools/tool_bibliography_acquisition/server/lib/domain/targets.ts';
		const indexFile = 'tools/tool_bibliography_acquisition/server/index.ts';
		const planted = {
			...sources,
			'tools/tool_bibliography_acquisition/server/planted.ts':
				"import { withBibliographySeamForTests } from './lib/domain/targets.ts';\nawait withBibliographySeamForTests(context.options.seam, run);",
			[seamFile]: `${sources[seamFile]}\nexport function leak(seam, work) { return bibliographySeam.run(seam, work); }`,
			[indexFile]: (sources[indexFile] as string).replace(
				'bibliographyHarvestDeps(),',
				'context.options.harvest,',
			),
		};
		const { violations } = seamCensus(planted);
		expect(violations).toEqual(
			expect.arrayContaining([
				'tools/tool_bibliography_acquisition/server/planted.ts: names the test seam withBibliographySeamForTests',
				`${seamFile}: bibliographySeam.run outside withBibliographySeamForTests (1)`,
				`${indexFile}: harvestFetch deps 'context.options.harvest' is not the seam store`,
			]),
		);
	});
});
