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
import { trackedRepoFiles } from '../helpers/css_reference_corpus.ts';
import { docsPages } from '../helpers/docs_corpus.ts';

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

/**
 * reads and assignments of page_globals.<key> in one client source — EVERY spelling of a
 * named read (RCY-403): `page_globals.k`, the optional chain `page_globals?.k` (how the
 * client reads an optional global), and a literal bracket `page_globals['k']` /
 * `page_globals?.['k']`. A COMPUTED bracket (`page_globals[expr]`) names no key: it is
 * returned in `computed` and must be an enumerated exemption with its key domain.
 */
function pageGlobalsRefs(source: string): {
	reads: string[];
	assigned: string[];
	computed: number;
} {
	const reads: string[] = [];
	const assigned: string[] = [];
	const code = stripComments(source);
	for (const match of code.matchAll(
		/page_globals(?:\??\.([a-zA-Z_][a-zA-Z0-9_]*)|(?:\?\.)?\[\s*(['"])([a-zA-Z_][a-zA-Z0-9_]*)\2\s*\])(\s*=(?!=))?/g,
	)) {
		const key = (match[1] ?? match[3]) as string;
		(match[4] ? assigned : reads).push(key);
	}
	const computed = [...code.matchAll(/page_globals(?:\?\.)?\[\s*(?!['"])/g)].length;
	return { reads, assigned, computed };
}

/**
 * The computed `page_globals[expr]` reads, per file, with the keys `expr` can take. Each
 * domain key must itself be emitted or assigned; a computed read in a file not listed
 * here is RED (its key set is unknowable to this census).
 */
const COMPUTED_READS: Record<string, { count: number; domain: string[]; why: string }> = {
	'client/dedalo/core/menu/js/view_default_edit_menu.js': {
		count: 2,
		domain: ['dedalo_application_lang', 'dedalo_data_lang'],
		why: 'the lang selector resets to the session value of its own lang_type (application or data lang)',
	},
};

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
	const computedSeen = new Map<string, number>();
	for (const file of corpus) {
		const refs = pageGlobalsRefs(read(file));
		if (refs.computed > 0) computedSeen.set(file, refs.computed);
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
			computed: 0,
		});
		expect(pageGlobalsRefs('page_globals.job_tray = controller')).toEqual({
			reads: [],
			assigned: ['job_tray'],
			computed: 0,
		});
		expect(pageGlobalsRefs('// page_globals.tipo==="dd100"')).toEqual({
			reads: [],
			assigned: [],
			computed: 0,
		});
		expect(pageGlobalsRefs('if (page_globals.mode===1) {}')).toEqual({
			reads: ['mode'],
			assigned: [],
			computed: 0,
		});
		// RCY-403: the optional chain and the literal bracket are reads too; a computed
		// bracket is counted, never guessed
		expect(pageGlobalsRefs('const v = page_globals?.css_version').reads).toEqual(['css_version']);
		expect(pageGlobalsRefs("x = page_globals['user_id'] + page_globals?.['lang_x']").reads).toEqual(
			['user_id', 'lang_x'],
		);
		expect(pageGlobalsRefs("page_globals['job_tray'] = c").assigned).toEqual(['job_tray']);
		expect(pageGlobalsRefs('const v = page_globals[lang_type]')).toEqual({
			reads: [],
			assigned: [],
			computed: 1,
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

	test('every COMPUTED page_globals[expr] read is enumerated, with a domain that resolves (RCY-403)', () => {
		const unlisted = [...computedSeen.entries()]
			.filter(([file, count]) => COMPUTED_READS[file]?.count !== count)
			.map(
				([file, count]) =>
					`${file}: ${count} computed read(s), listed ${COMPUTED_READS[file]?.count ?? 0}`,
			);
		expect(unlisted).toEqual([]);
		const stale = Object.keys(COMPUTED_READS).filter((file) => !computedSeen.has(file));
		expect(stale, 'an exemption whose computed read is gone').toEqual([]);
		const badDomain = Object.entries(COMPUTED_READS).flatMap(([file, entry]) =>
			entry.domain
				.filter((key) => !emitted.has(key) && !assigned.has(key))
				.map((key) => `${file}: ${key}`),
		);
		expect(badDomain).toEqual([]);
	});

	test('the operator banner is adopted through ONE door, from a success only (RCY-295)', () => {
		// every client write of page_globals.dedalo_notification lives in
		// adopt_dedalo_notification, which refuses a failed answer — the lock answers of
		// page.js (focus, navigation cleanup), section.js (navigation cleanup) and
		// component_common (blur) all go through it. The one other writer is the
		// maintenance panel that SETS the banner, after its own success
		// (`if (response_data(api_response))`).
		const writers = corpus.filter((file) =>
			pageGlobalsRefs(read(file)).assigned.includes('dedalo_notification'),
		);
		expect(writers).toEqual([
			'client/dedalo/core/area_maintenance/widgets/check_config/js/render_check_config.js',
			'client/dedalo/core/common/js/utils/notifications.js',
		]);
		const panel = stripComments(
			read('client/dedalo/core/area_maintenance/widgets/check_config/js/render_check_config.js'),
		);
		expect(panel).toMatch(
			/if \(response_data\(api_response\)\) \{\s*\/?\/?[^\n]*\n\s*page_globals\.dedalo_notification =/,
		);
		const door = stripComments(read('client/dedalo/core/common/js/utils/notifications.js'));
		const body = door.slice(door.indexOf('export function adopt_dedalo_notification'));
		expect(body.indexOf('request_failed(api_response)')).toBeGreaterThan(-1);
		expect(body.indexOf('request_failed(api_response)')).toBeLessThan(
			body.indexOf('page_globals.dedalo_notification ='),
		);
	});

	test('the client developer docs name only things that exist (RCY-296)', () => {
		// The v1 error channel survived in the docs after the code was gone: pages
		// "subscribe to api_response_errors", data_manager "exports _record_api_error",
		// render guards "page_globals.api_errors" — none of them exist, so an author
		// following the docs wired handlers that never run. Two legs over
		// docs/core/client/** and docs/core/ui/**:
		//  1. every `page_globals.<key>` they name is a key the page carries
		//     (emitted ∪ assigned ∪ read by the client);
		//  2. every backticked snake_case name exists in the code (client, tools, src,
		//     the client test suites) — an example id built from a tipo is exempt.
		const docs = docCorpus();
		expect(docs.length).toBeGreaterThan(10);
		const known = codeIdentifiers();
		const badKeys: string[] = [];
		const badNames: string[] = [];
		for (const file of docs) {
			const text = read(file);
			for (const match of text.matchAll(/page_globals(?:\?)?\.([a-zA-Z_][a-zA-Z0-9_]*)/g)) {
				const key = match[1] as string;
				if (!emitted.has(key) && !assigned.has(key) && !reads.has(key))
					badKeys.push(`${file}: page_globals.${key}`);
			}
			for (const span of text.matchAll(/`([^`\n]+)`/g)) {
				for (const name of (span[1] as string).matchAll(/\b([a-z][a-z0-9]*(?:_[a-z0-9]+)+)\b/g)) {
					const ident = name[1] as string;
					if (/(^|_)[a-z]+\d+(_|$)/.test(ident)) continue; // an example built from a tipo
					if (DOC_NAME_EXEMPT[ident] !== undefined) continue;
					if (!known.has(ident)) badNames.push(`${file}: ${ident}`);
				}
			}
		}
		expect(badKeys).toEqual([]);
		expect([...new Set(badNames)]).toEqual([]);
		// controls: the retired names are unknown to the code, so a doc naming them is red
		expect(known.has('api_response_errors')).toBe(false);
		expect(known.has('_record_api_error')).toBe(false);
		expect(known.has('adopt_dedalo_notification')).toBe(true);
	});
});

/** docs/core/client/** and docs/core/ui/** (markdown) — narrowed from the manual's one lister. */
function docCorpus(): string[] {
	return docsPages().filter(
		(page) => page.startsWith('docs/core/client/') || page.startsWith('docs/core/ui/'),
	);
}

/**
 * Where a client doc's backticked names may live, and which files' TEXT is read for
 * identifiers (every file's stem counts). Narrowed from the repo's one tracked-file
 * listing (census_derivation_tripwire: a gate never chooses a walk root in-file).
 */
const IDENTIFIER_TREES: ReadonlyArray<readonly [prefix: string, text: RegExp]> = [
	['client/dedalo/core/', /\.(js|json|less)$/],
	['client/dedalo/test/client/', /\.js$/],
	['tools/', /\.(js|json|ts)$/],
	['src/', /\.ts$/],
];

/** Every identifier (and file stem) in the code a client doc may name. */
function codeIdentifiers(): Set<string> {
	const known = new Set<string>();
	const stem = (file: string): string => (file.split('/').pop() ?? file).replace(/\.[^.]+$/, '');
	for (const file of trackedRepoFiles()) {
		if (file.startsWith('test/unit/') && file.endsWith('.test.ts')) {
			known.add(stem(file).replace(/\.test$/, ''));
			continue;
		}
		if (file.startsWith('engineering/')) {
			// engineering/'s own entries: a top-level file's stem, a subdirectory's name.
			const entry = file.slice('engineering/'.length).split('/')[0] ?? '';
			known.add(entry.replace(/\.[^.]+$/, ''));
			continue;
		}
		const tree = IDENTIFIER_TREES.find(([prefix]) => file.startsWith(prefix));
		if (!tree || /\/(node_modules|lib)\//.test(file)) continue;
		known.add(stem(file).replace(/\.test$/, ''));
		if (!tree[1].test(file)) continue;
		for (const match of read(file).matchAll(/[A-Za-z_][A-Za-z0-9_]*/g)) known.add(match[0]);
	}
	return known;
}

/** Backticked names a client doc may use that are NOT code identifiers — each with why. */
const DOC_NAME_EXEMPT: Record<string, string> = {
	component_xxx: 'placeholder for "any component model" in the CSS-architecture and page prose',
	json_response: 'prose name of the parsed response body in the data_manager walkthrough',
	top_window: 'prose name of the outermost window in the event_manager cross-frame note',
	worker_data: 'prose name of the worker message payload in the lifecycle sequence',
};
