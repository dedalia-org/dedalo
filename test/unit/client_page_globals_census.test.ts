/**
 * client_page_globals_census — every `page_globals.<key>` the browser client READS is a
 * key the server emits (src/core/resolve/environment.ts) or one the client assigns itself
 * (RC deep audit RCX-165, lane W12, 2026-12-06).
 *
 * WHAT WENT WRONG: the job tray built its 'open record' link from
 * `page_globals.dedalo_root_web`, a key no server code emits — every media job row
 * opened `undefined/?tipo=…`, a broken tab — and nothing could see it, because a missing
 * page_globals key reads as `undefined`, not as an error.
 *
 * THE CENSUS: emitted = the object-literal keys of environment.ts (buildPageGlobals and
 * the facts it spreads); assigned = every `page_globals.<key> =` in the client corpus;
 * read = every other `page_globals.<key>` reference, comments stripped. read ⊆ emitted ∪
 * assigned. Planted controls prove each leg can see a defect.
 *
 * DB-less → hermetic tier.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Glob } from 'bun';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const read = (rel: string): string => readFileSync(join(REPO_ROOT, rel), 'utf8');

function stripComments(src: string): string {
	return src
		.replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, ' '))
		.split('\n')
		.map((line) => line.replace(/(^|[^:'"`\\])\/\/.*$/, '$1'))
		.join('\n');
}

/** The keys environment.ts writes into an object literal (2-3 tabs deep: page_globals and its spread facts). */
function emittedKeys(environmentSource: string): Set<string> {
	const keys = new Set<string>();
	for (const match of environmentSource.matchAll(/^\t{2,3}([a-z_][a-z0-9_]*)\s*:/gm)) keys.add(match[1] as string);
	return keys;
}

/** reads and assignments of page_globals.<key> in one client source. */
function pageGlobalsRefs(source: string): { reads: string[]; assigned: string[] } {
	const reads: string[] = [];
	const assigned: string[] = [];
	for (const match of stripComments(source).matchAll(/page_globals\.([a-zA-Z_][a-zA-Z0-9_]*)(\s*=(?!=))?/g)) {
		(match[2] ? assigned : reads).push(match[1] as string);
	}
	return { reads, assigned };
}

function clientCorpus(): string[] {
	const files: string[] = [];
	for (const pattern of ['client/dedalo/core/**/*.js', 'tools/*/js/**/*.js']) {
		for (const file of new Glob(pattern).scanSync({ cwd: REPO_ROOT })) {
			if (!file.includes('/lib/') && !file.endsWith('.min.js')) files.push(file);
		}
	}
	return files.sort();
}

describe('page_globals reads resolve (RCX-165)', () => {
	const emitted = emittedKeys(read('src/core/resolve/environment.ts'));
	const reads = new Map<string, Set<string>>();
	const assigned = new Set<string>();
	for (const file of clientCorpus()) {
		const refs = pageGlobalsRefs(read(file));
		for (const key of refs.assigned) assigned.add(key);
		for (const key of refs.reads) {
			const where = reads.get(key) ?? new Set<string>();
			where.add(file);
			reads.set(key, where);
		}
	}

	test('controls: the readers see a read, an assignment, a comment and an emitted key', () => {
		expect(pageGlobalsRefs('const x = page_globals.dedalo_root_web')).toEqual({ reads: ['dedalo_root_web'], assigned: [] });
		expect(pageGlobalsRefs('page_globals.job_tray = controller')).toEqual({ reads: [], assigned: ['job_tray'] });
		expect(pageGlobalsRefs('// page_globals.tipo==="dd100"')).toEqual({ reads: [], assigned: [] });
		expect(pageGlobalsRefs('if (page_globals.mode===1) {}')).toEqual({ reads: ['mode'], assigned: [] });
		expect(emitted.has('is_logged')).toBe(true);
		expect(emitted.has('dedalo_notification')).toBe(true);
		expect(emitted.has('dedalo_root_web')).toBe(false);
		expect(reads.size).toBeGreaterThan(30);
	});

	test('every page_globals key the client reads is emitted by the server or assigned by the client', () => {
		const unknown = [...reads.entries()]
			.filter(([key]) => !emitted.has(key) && !assigned.has(key))
			.map(([key, files]) => `${key} ← ${[...files].join(', ')}`);
		expect(unknown).toEqual([]);
	});
});
