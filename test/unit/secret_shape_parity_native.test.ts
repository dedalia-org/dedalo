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
import { refuseUntrackedSecrets } from '../../src/core/update/code_update.ts';
import { isSecretShapedName, SECRET_KEY_EXTENSIONS } from '../../src/core/update/secret_shape.ts';
import { BuildContext } from '../helpers/dockerignore_matcher.ts';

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
 * derived from it: if either lane's rule widens to one of them (the tree-swap lane
 * still keeps its own copy of the regex in code_update.ts until it imports the
 * shared module), the lanes diverge on a planted entry and leg 2 names it. One that
 * joins the shared list on purpose moves out of here.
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
