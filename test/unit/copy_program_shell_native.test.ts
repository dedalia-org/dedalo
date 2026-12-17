/**
 * GATE — THE ONE SHELL DOOR OF psql `\copy … TO PROGRAM` (RCZ-158;
 * src/core/ontology/copy_program.ts). The program the export doors hand to
 * `/bin/sh -c` is RUN here by a real `/bin/sh`, exactly as psql runs it, in a
 * scratch directory whose name holds a space and every shell metacharacter the
 * door admits as a literal (`; & | < > ( ) * ?` and non-ASCII):
 *
 *   1. the gzip lands at the named path, whole, and NOTHING else appears — not in
 *      the scratch parent (a bare `> /x/My Dedalo/f` used to redirect to `/x/My`,
 *      creating or truncating it), not anywhere a word split could name;
 *   2. every byte that keeps a meaning inside psql '…' + sh "…" (`'` `"` `\` `$`
 *      backtick, control characters) and a relative path is REFUSED by name, and
 *      the planted `$(touch …)` / backtick substitution never runs;
 *   3. the two production doors build their command through it: the hierarchy
 *      export (exportCopyCommand / exportDirRefusal) and the ontology export
 *      (data_io runCopyExport, via its confinedCopyPath).
 *
 * Mutant: the door returning the bare `gzip -c > ${path}` → leg 1 red (the split
 * file appears, the dump is missing); the hostile set without `$` → leg 2 red.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { gunzipSync } from 'node:zlib';
import {
	exportCopyCommand,
	exportDirRefusal,
} from '../../src/core/area_maintenance/widgets/export_hierarchy.ts';
import { copyProgramPathRefusal, gzipToFileProgram } from '../../src/core/ontology/copy_program.ts';
import { removeScratchDir, scratchDir } from '../helpers/scratch_dir.ts';
import { stripComments } from '../helpers/strip_comments.ts';
import {
	REPO_ROOT,
	WRITE_PATH_CORPUS_FLOOR,
	writePathSourceFiles,
} from '../helpers/write_path_corpus.ts';

const scratch = scratchDir('copy_program');
afterAll(() => removeScratchDir(scratch));

/** Run `program` through /bin/sh with `input` on stdin, as psql's TO PROGRAM does. */
function runAsPsqlWould(program: string, input: string): number {
	const run = Bun.spawnSync(['/bin/sh', '-c', program], {
		stdin: Buffer.from(input),
		stdout: 'ignore',
		stderr: 'ignore',
	});
	return run.exitCode;
}

/** Every entry under `dir`, recursively, relative. */
function tree(dir: string, prefix = ''): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
		return entry.isDirectory() ? [rel, ...tree(join(dir, entry.name), rel)] : [rel];
	});
}

describe('1. a directory with a space and literal metacharacters works, and writes nowhere else', () => {
	test.each(['My Dedalo', 'a;b&c|d', 'x <y> (z)', 'glob * ?', 'ünïcødé dir'])('%s', (dirName) => {
		const parent = mkdtempSync(join(scratch, 'case_'));
		const dir = join(parent, dirName);
		mkdirSync(dir);
		const out = join(dir, 'es1.copy.gz.tmp-abc123');
		const program = gzipToFileProgram(out, { sync: true });
		expect(program).not.toBeNull();
		expect(runAsPsqlWould(program as string, 'row\t1\n')).toBe(0);
		expect(gunzipSync(readFileSync(out)).toString('utf8')).toBe('row\t1\n');
		// the ONLY new entries are the directory and the dump
		expect(tree(parent).sort()).toEqual([dirName, `${dirName}/es1.copy.gz.tmp-abc123`].sort());
	});
});

describe('2. the bytes that keep a meaning are refused by name; a substitution never runs', () => {
	const canary = join(scratch, 'PWNED');
	test.each([
		[`${scratch}/$(touch ${canary})/f.gz`, '$'],
		[`${scratch}/\`touch ${canary}\`/f.gz`, '`'],
		[`${scratch}/o'brien/f.gz`, "'"],
		[`${scratch}/say "hi"/f.gz`, '"'],
		[`${scratch}/back\\slash/f.gz`, '\\'],
		[`${scratch}/new\nline/f.gz`, '\n'],
		[`${scratch}/tab\there/f.gz`, '\t'],
		[`${scratch}/nul\u0000/f.gz`, '\u0000'],
	])('%j', (path, byte) => {
		expect(gzipToFileProgram(path)).toBeNull();
		expect(copyProgramPathRefusal(path)).toContain(JSON.stringify(byte));
		expect(exportDirRefusal(path)).toContain('cannot be used in a shell command');
		expect(() => exportCopyCommand('matrix_hierarchy', 'true', 'section_id', path)).toThrow();
		expect(existsSync(canary)).toBe(false);
	});

	test('a relative path is refused (the shell would resolve it against psql’s cwd)', () => {
		expect(copyProgramPathRefusal('install/import/f.gz')).toContain('not absolute');
		expect(gzipToFileProgram('f.gz')).toBeNull();
	});
});

describe('3. the production doors build through it', () => {
	test('exportCopyCommand quotes the path for sh inside psql’s single quotes', () => {
		const command = exportCopyCommand(
			'matrix_hierarchy',
			"section_tipo = 'testgeoa1'",
			'section_id ASC',
			'/srv/My Dedalo/testgeoa1.copy.gz',
		);
		expect(command).toEndWith(` TO PROGRAM 'gzip -c > "/srv/My Dedalo/testgeoa1.copy.gz" && sync'`);
	});

	test('exportDirRefusal admits a directory with a space (it exists), refuses one with `$`', () => {
		const spaced = join(scratch, 'export dir');
		mkdirSync(spaced, { recursive: true });
		expect(exportDirRefusal(spaced)).toBeNull();
		expect(exportDirRefusal(join(scratch, 'cost$HOME'))).toContain('"$"');
	});

	test('the ontology export (data_io) routes its program through the door — no bare redirect left', () => {
		const text = readFileSync(join(import.meta.dir, '../../src/core/ontology/data_io.ts'), 'utf8');
		const hierarchy = readFileSync(
			join(import.meta.dir, '../../src/core/area_maintenance/widgets/export_hierarchy.ts'),
			'utf8',
		);
		for (const source of [text, hierarchy]) {
			expect(source).toContain('gzipToFileProgram(');
			expect(source).not.toMatch(/TO PROGRAM '[^'$]*gzip -c > \$\{/);
		}
	});
	/**
	 * Review of RCZ-158 (#10): the two files above are not the census — EVERY `TO PROGRAM`
	 * in code (comments blanked) over the write-path corpus is in a file classified at its
	 * EXACT count, and every program-building file imports the door. No exemption list:
	 * a new site is red until it builds through gzipToFileProgram.
	 */
	const TO_PROGRAM = /\bTO\s+PROGRAM\b/gi;
	const TO_PROGRAM_SITES: Readonly<Record<string, number>> = {
		'src/core/ontology/copy_program.ts': 1, // the door itself: its refusal sentence names the clause
		'src/core/ontology/data_io.ts': 1, // exportToFile's \copy
		'src/core/area_maintenance/widgets/export_hierarchy.ts': 1, // the partial dump's \copy
	};

	test('every TO PROGRAM site in code is classified, at its exact count, and builds through the door', () => {
		const planted = "const c = `\\copy (${q}) TO PROGRAM '${p}';`; // TO PROGRAM in a comment";
		expect(stripComments(planted).match(TO_PROGRAM)).toHaveLength(1);
		const corpus = writePathSourceFiles();
		expect(corpus.length).toBeGreaterThanOrEqual(WRITE_PATH_CORPUS_FLOOR);
		const found: Record<string, number> = {};
		for (const file of corpus) {
			const source = readFileSync(join(REPO_ROOT, file), 'utf8');
			const count = (stripComments(source).match(TO_PROGRAM) ?? []).length;
			if (count === 0) continue;
			found[file] = count;
			if (file !== 'src/core/ontology/copy_program.ts') {
				expect(source, `${file} builds a TO PROGRAM without the door`).toContain(
					'gzipToFileProgram(',
				);
			}
		}
		expect(Object.keys(found).length).toBeGreaterThanOrEqual(2);
		expect(found).toEqual(TO_PROGRAM_SITES);
	});
});
