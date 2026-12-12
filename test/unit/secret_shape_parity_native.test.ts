/**
 * ONE SECRET SHAPE, TWO LANES — by OUTCOME (RCY-198). A code tree travels by the
 * tree swap (`src/core/update/code_update.ts`, `refuseUntrackedSecrets`: an
 * untracked secret-shaped entry refuses the swap) and by the image
 * (`.dockerignore`, rendered by `deploy/build_context.ts`: the same shape denied
 * at every depth). If one lane refuses a name the other ships, the second lane is
 * the hole — and it was: the swap lane matched `.PEM/.KEY/.PFX` in any case, the
 * image lane's globs were lower-case only, and Docker matches case-sensitively, so
 * `client/tls/SITE.KEY` was refused by the updater and copied into the image.
 *
 * HOW. A corpus of names — every key/certificate extension in four letter cases,
 * the `certs` directory and `.env*` names, the near misses, AND credential-ish
 * extensions the shared list does NOT hold (`OUTSIDE_EXTENSIONS`, a literal here:
 * a corpus derived only from the shared list cannot see the swap lane's private
 * regex widen past it — review C#8) — is planted as
 * UNTRACKED entries of a scratch tree, and the tree-swap lane's REAL refusal runs
 * over it (an empty incoming tree: everything is untracked). Its verdict per entry
 * is then held:
 *  1. EQUAL to the shared definition (`src/core/update/secret_shape.ts`
 *     isSecretShapedName), both ways — the updater judges by that shape, nothing
 *     else;
 *  2. a SUBSET of what the REAL `.dockerignore` (this checkout's artifact, through
 *     the daemon-free Docker matcher) keeps out of the context, planted nested in
 *     an allowlisted tree — every name the swap lane refuses, the image lane denies.
 * RED BEFORE THE FIX (the lower-case `**​/*.pem` … artifact): leg 2 named every
 * upper- and mixed-case key/certificate name.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { Glob } from 'bun';
import { refuseUntrackedSecrets } from '../../src/core/update/code_update.ts';
import { isSecretShapedName, SECRET_KEY_EXTENSIONS } from '../../src/core/update/secret_shape.ts';
import { BuildContext } from '../helpers/dockerignore_matcher.ts';
import { stripComments } from '../helpers/strip_comments.ts';

const ROOT = resolve(import.meta.dir, '../..');
const CONTEXT = new BuildContext(readFileSync(join(ROOT, '.dockerignore'), 'utf-8'));
const SCRATCH = realpathSync(mkdtempSync(join(tmpdir(), 'dedalo-secret-shape-')));
afterAll(() => rmSync(SCRATCH, { recursive: true, force: true }));

/** Four spellings of one word: lower, UPPER, Capitalised, aLtErNaTiNg. */
function letterCases(word: string): string[] {
	const alternating = [...word]
		.map((char, index) => (index % 2 === 0 ? char.toLowerCase() : char.toUpperCase()))
		.join('');
	return [
		...new Set([word, word.toUpperCase(), word[0]?.toUpperCase() + word.slice(1), alternating]),
	];
}

interface Entry {
	/** The planted name (a file, or a directory when `directory`). */
	name: string;
	directory: boolean;
}

/**
 * Credential-ish extensions OUTSIDE the shared list, written out here and never
 * derived from it: if either lane's rule widens to one of them (a private rule in
 * code_update.ts beside the shared import, or a widened .dockerignore), the lanes
 * diverge on a planted entry and leg 2 names it. One that joins the shared list on
 * purpose moves out of here.
 */
const OUTSIDE_EXTENSIONS = [
	'asc',
	'gpg',
	'jks',
	'keystore',
	'p7b',
	'p8',
	'ovpn',
	'ppk',
	'der',
	'kdbx',
];

const CORPUS: Entry[] = [
	...[...SECRET_KEY_EXTENSIONS, ...OUTSIDE_EXTENSIONS].flatMap((extension) =>
		letterCases(extension).map((spelled) => ({ name: `backup.${spelled}`, directory: false })),
	),
	...['certs', 'CERTS', 'Certs', 'mycerts', 'certs.d'].map((name) => ({ name, directory: true })),
	...['.env', '.env.local', '.env.production', '.ENV', 'sample.env', 'env', '.envrc'].map(
		(name) => ({ name, directory: false }),
	),
	...['.env.d', 'x.pem'].map((name) => ({ name, directory: true })),
	...['backup.pemx', 'backup.pem.bak', 'keys.ts', 'key', 'pem', 'certificate_view.js', 'x.p13'].map(
		(name) => ({ name, directory: false }),
	),
];

/** The entry's planted path, relative to the tree: `d<i>/<name>` (+ a file inside a directory). */
function plantedPath(entry: Entry, index: number): string {
	return `d${index}/${entry.name}${entry.directory ? '/inside.txt' : ''}`;
}

/** The entries the tree-swap lane's REAL refusal names, by corpus index. */
function swapLaneRefuses(): Set<number> {
	const live = join(SCRATCH, 'live');
	const incoming = join(SCRATCH, 'incoming');
	mkdirSync(incoming, { recursive: true });
	CORPUS.forEach((entry, index) => {
		const path = join(live, plantedPath(entry, index));
		mkdirSync(join(path, '..'), { recursive: true });
		writeFileSync(path, 'planted\n');
	});
	let message = '';
	try {
		refuseUntrackedSecrets(incoming, live);
	} catch (error) {
		message = error instanceof Error ? error.message : String(error);
	}
	const named = /would be moved into the backup by the swap: (.*) — move them/.exec(message);
	const offenders = new Set((named?.[1] ?? '').split(', ').filter(Boolean));
	const refused = new Set<number>();
	CORPUS.forEach((entry, index) => {
		if (offenders.has(`d${index}/${entry.name}`)) refused.add(index);
	});
	return refused;
}

const REFUSED = swapLaneRefuses();

describe('the tree-swap lane and the image lane refuse ONE secret shape (RCY-198)', () => {
	test('the swap lane really refused (anti-vacuity): every extension in every letter case', () => {
		const upper = CORPUS.findIndex((entry) => entry.name === 'backup.PFX');
		expect(upper).toBeGreaterThan(-1);
		expect(REFUSED.has(upper)).toBe(true);
		expect(REFUSED.size).toBeGreaterThanOrEqual(SECRET_KEY_EXTENSIONS.length * 3);
	});

	test('the corpus reaches past the shared list: outside extensions planted, none in the list', () => {
		const outside = CORPUS.filter((entry) =>
			OUTSIDE_EXTENSIONS.some((extension) => entry.name.toLowerCase() === `backup.${extension}`),
		);
		expect(outside.length).toBeGreaterThanOrEqual(OUTSIDE_EXTENSIONS.length * 3);
		expect(
			OUTSIDE_EXTENSIONS.filter((extension) => SECRET_KEY_EXTENSIONS.includes(extension)),
		).toHaveLength(0);
	});

	test("the swap lane's verdict IS the shared shape, entry by entry, both ways", () => {
		const diverging = CORPUS.filter(
			(entry, index) => REFUSED.has(index) !== isSecretShapedName(entry.name),
		).map((entry) => entry.name);
		expect(diverging).toEqual([]);
	});

	test('every entry the swap lane refuses is kept out of the image — nested in an allowlisted tree', () => {
		const shipped = CORPUS.flatMap((entry, index) => {
			if (!REFUSED.has(index)) return [];
			const path = `src/${plantedPath(entry, index)}`;
			return CONTEXT.excludes(path) ? [] : [path];
		});
		expect(shipped).toEqual([]);
	});

	test('the near misses travel in both lanes (the shape is not "deny everything")', () => {
		for (const name of [
			'backup.pemx',
			'keys.ts',
			'sample.env',
			'certificate_view.js',
			...OUTSIDE_EXTENSIONS.map((extension) => `backup.${extension.toUpperCase()}`),
		]) {
			const index = CORPUS.findIndex((entry) => entry.name === name);
			expect({ name, refused: REFUSED.has(index) }).toEqual({ name, refused: false });
			expect({
				name,
				excluded: CONTEXT.excludes(`src/${plantedPath(CORPUS[index] as Entry, index)}`),
			}).toEqual({ name, excluded: false });
		}
	});
});

/**
 * ONE DEFINITION, NO COPY (C8, RCY-198's tree-swap half): the swap lane imports
 * isSecretShapedName from secret_shape.ts. The outcome legs above see a copy only
 * once it DISAGREES; this leg sees it the day it is written. A copy is any server
 * source (src/, tools/<tool>/server/, deploy/, comments stripped) other than the
 * definition that spells the key/certificate extension set — a regex alternation
 * or a list literal naming THREE of its extensions in a row.
 * NOT this shape: the publication-host shipment policy (RCY-256, its own contract — what
 * never leaves for a DMZ machine, by name AND bytes), named below with its reason.
 */
describe('the secret shape has one definition (secret_shape.ts)', () => {
	const DEFINITION = 'src/core/update/secret_shape.ts';
	/** Three of the shared extensions in a row: `pem|key|crt`, `'pem', 'key', 'crt'`… */
	const EXT = `\\b(?:${SECRET_KEY_EXTENSIONS.join('|')})\\b`;
	const SPELLS_THE_SET = new RegExp(`(?:${EXT}['"]?\\s*[|,]\\s*['"]?){2}${EXT}`);
	/** Server files that spell part of the set for ANOTHER contract — each with its reason. */
	const OTHER_CONTRACTS: Readonly<Record<string, string>> = {
		'src/core/publication_host/secret_policy.ts':
			'RCY-256: what never ships to a publication host (kit + API bundles) — a whole-segment ' +
			'policy with its own members (jks, id_rsa, SERVICE_TOKEN…) and a bytes check; not the ' +
			'code-tree shape the image and tree-swap lanes share',
	};

	function serverSources(): string[] {
		const files: string[] = [];
		for (const pattern of ['src/**/*.ts', 'tools/*/server/**/*.ts', 'deploy/**/*.ts'])
			for (const match of new Glob(pattern).scanSync({ cwd: ROOT }))
				if (!match.endsWith('.test.ts')) files.push(match);
		return files.sort();
	}

	test('the detector sees the definition and the old private copy (anti-vacuity)', () => {
		expect(SPELLS_THE_SET.test(stripComments(readFileSync(join(ROOT, DEFINITION), 'utf-8')))).toBe(
			true,
		);
		expect(SPELLS_THE_SET.test('const SECRET_LIKE_NAME = /\\.(pem|key|crt|cer|p12|pfx)$/i;')).toBe(
			true,
		);
		expect(SPELLS_THE_SET.test("const LIST = ['crt', 'pem', 'key'];")).toBe(true);
		expect(SPELLS_THE_SET.test('authorize(key, key.sectionTipo)')).toBe(false);
		expect(SPELLS_THE_SET.test('minViolations(key, key, steps)')).toBe(false);
	});

	test('no other server source spells the set; the swap lane imports the definition', () => {
		const files = serverSources();
		expect(files.length).toBeGreaterThan(1000);
		const copies = files.filter(
			(file) =>
				file !== DEFINITION &&
				OTHER_CONTRACTS[file] === undefined &&
				SPELLS_THE_SET.test(stripComments(readFileSync(join(ROOT, file), 'utf-8'))),
		);
		expect(copies).toEqual([]);
		// every named other contract is live (still spells part of the set) — a stale row is red
		for (const file of Object.keys(OTHER_CONTRACTS))
			expect({
				file,
				live: SPELLS_THE_SET.test(stripComments(readFileSync(join(ROOT, file), 'utf-8'))),
			}).toEqual({
				file,
				live: true,
			});
		const swapLane = stripComments(
			readFileSync(join(ROOT, 'src/core/update/code_update.ts'), 'utf-8'),
		);
		expect(swapLane).toMatch(
			/import\s*\{[^}]*\bisSecretShapedName\b[^}]*\}\s*from\s*'\.\/secret_shape\.ts'/,
		);
		expect(swapLane).not.toMatch(/function\s+isSecretShapedName\b/);
	});
});
