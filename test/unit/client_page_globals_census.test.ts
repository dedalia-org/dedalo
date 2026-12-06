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
 * THE CENSUS: emitted = the keys of the object buildPageGlobals RETURNS, CALLED — anonymous
 * (null, null) ∪ a real root session + its resolved principal (W12 final review #14: the
 * old source parse of 2-tab `key:` lines + named spreads missed a conditional spread and
 * any key not on its own line). Nothing else in environment.ts counts (buildInfoData's
 * `php_sapi_name`, the envelope's `msg`). assigned = every `page_globals.<key> =` in the
 * client corpus; read = every other `page_globals.<key>` reference, comments stripped.
 * read ⊆ emitted ∪ assigned. Planted controls prove each leg can see a defect.
 *
 * Calls buildPageGlobals → the suite database → DB tier (db_tier.sh; NOT_HERMETIC row).
 */
import { beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildPageGlobals } from '../../src/core/resolve/environment.ts';
import { resolvePrincipal } from '../../src/core/security/permissions.ts';
import { createSession, getSession } from '../../src/core/security/session_store.ts';
import { browserSources } from '../helpers/browser_corpus.ts';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const read = (rel: string): string => readFileSync(join(REPO_ROOT, rel), 'utf8');

function stripComments(src: string): string {
	return src
		.replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, ' '))
		.split('\n')
		.map((line) => line.replace(/(^|[^:'"`\\])\/\/.*$/, '$1'))
		.join('\n');
}

/** The keys page_globals carries: the object buildPageGlobals RETURNS, anonymous ∪ logged in. */
async function emittedKeys(): Promise<Set<string>> {
	const anonymous = await buildPageGlobals(null, null);
	const session = getSession(createSession(-1, 'root', true));
	if (session === null) throw new Error('census: the root session was not created');
	const logged = await buildPageGlobals(session, await resolvePrincipal(-1));
	return new Set([...Object.keys(anonymous), ...Object.keys(logged)]);
}

/** reads and assignments of page_globals.<key> in one client source. */
function pageGlobalsRefs(source: string): { reads: string[]; assigned: string[] } {
	const reads: string[] = [];
	const assigned: string[] = [];
	for (const match of stripComments(source).matchAll(
		/page_globals\.([a-zA-Z_][a-zA-Z0-9_]*)(\s*=(?!=))?/g,
	)) {
		(match[2] ? assigned : reads).push(match[1] as string);
	}
	return { reads, assigned };
}

/** The client corpus: the shared browser lister, narrowed to the app core + the tool clients. */
function clientCorpus(): string[] {
	return browserSources()
		.filter((file) => file.startsWith('client/dedalo/core/') || /^tools\/[^/]+\/js\//.test(file))
		.sort();
}

describe('page_globals reads resolve (RCX-165)', () => {
	const environmentSource = read('src/core/resolve/environment.ts');
	let emitted = new Set<string>();
	beforeAll(async () => {
		emitted = await emittedKeys();
	});
	const corpus = clientCorpus();
	const reads = new Map<string, Set<string>>();
	const assigned = new Set<string>();
	for (const file of corpus) {
		const refs = pageGlobalsRefs(read(file));
		for (const key of refs.assigned) assigned.add(key);
		for (const key of refs.reads) {
			const where = reads.get(key) ?? new Set<string>();
			where.add(file);
			reads.set(key, where);
		}
	}

	test('controls: the readers see a read, an assignment, a comment and an emitted key', () => {
		expect(pageGlobalsRefs('const x = page_globals.dedalo_root_web')).toEqual({
			reads: ['dedalo_root_web'],
			assigned: [],
		});
		expect(pageGlobalsRefs('page_globals.job_tray = controller')).toEqual({
			reads: [],
			assigned: ['job_tray'],
		});
		expect(pageGlobalsRefs('// page_globals.tipo==="dd100"')).toEqual({ reads: [], assigned: [] });
		expect(pageGlobalsRefs('if (page_globals.mode===1) {}')).toEqual({
			reads: ['mode'],
			assigned: [],
		});
		expect(emitted.has('is_logged')).toBe(true);
		expect(emitted.has('dedalo_notification')).toBe(true);
		expect(emitted.has('dedalo_root_web')).toBe(false);
		// keys written elsewhere in environment.ts are NOT page_globals keys
		expect(emitted.has('php_sapi_name')).toBe(false); // buildInfoData
		expect(emitted.has('msg')).toBe(false);
		expect(environmentSource).toContain('php_sapi_name:');
		// the spread facts ARE (versionFacts, engineFacts), whatever their spelling
		expect(emitted.has('dedalo_version')).toBe(true);
		expect(emitted.has('dedalo_db_name')).toBe(true);
		expect(emitted.size).toBeGreaterThan(40);
		expect(corpus.length).toBeGreaterThan(500);
		expect(reads.size).toBeGreaterThan(30);
	});

	test('every page_globals key the client reads is emitted by the server or assigned by the client', () => {
		const unknown = [...reads.entries()]
			.filter(([key]) => !emitted.has(key) && !assigned.has(key))
			.map(([key, files]) => `${key} ← ${[...files].join(', ')}`);
		expect(unknown).toEqual([]);
	});
});
