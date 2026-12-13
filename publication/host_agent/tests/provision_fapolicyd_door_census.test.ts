/**
 * THE EXECUTE-RULE DOOR CENSUS (review of 3b21825d40, S3 #5). fapolicyd_instance.ts
 * executeRuleRuntime is THE ONE DOOR for every writer of a fapolicyd execute rule for a Bun
 * (RCY-123): it adds the "the directory holds the Bun and nothing else" law to
 * judgeRuntimeDir's "root's alone all the way up". The brand judgeRuntimeDir issues is accepted by
 * the rule renderers too, so a new writer calling judgeRuntimeDir directly would render an execute
 * rule for a shared program directory (/usr/local/bin → every program in it) with every gate green.
 * Held here by source: judgeRuntimeDir is CALLED only from its own module (judgeClosedRuntimeDir),
 * the door's module (the door, and the root-created runtime entries that list nothing) and
 * root_program.ts (a root-run program's chain, no rule written). Anything else must go through
 * executeRuleRuntime.
 */
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

const PACKAGE = join(import.meta.dir, '..');
const ALLOWED = new Set([
	'src/provision/fapolicyd_rules.ts',
	'src/provision/fapolicyd_instance.ts',
	'src/provision/root_program.ts',
]);
const CALL = /\bjudgeRuntimeDir\s*\(/;

function sources(dir: string): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) return sources(path);
		return entry.name.endsWith('.ts') ? [path] : [];
	});
}

/** Files (package-relative) with a judgeRuntimeDir CALL outside comments and the definition. */
function callers(files: readonly { readonly rel: string; readonly text: string }[]): string[] {
	const out = new Set<string>();
	for (const { rel, text } of files) {
		for (const raw of text.split('\n')) {
			const line = raw.replace(/\/\/.*$/, '');
			if (/^\s*\*|^\s*\/\*/.test(line) || /\bfunction\s+judgeRuntimeDir\b/.test(line)) continue;
			if (CALL.test(line)) out.add(rel);
		}
	}
	return [...out].sort();
}

const real = sources(join(PACKAGE, 'src')).map((path) => ({
	rel: relative(PACKAGE, path),
	text: readFileSync(path, 'utf8'),
}));

describe('judgeRuntimeDir is called only where no execute rule is written around the door', () => {
	test('the callers are exactly the three named modules (floor: all three seen)', () => {
		expect(callers(real)).toEqual([...ALLOWED].sort());
		expect(real.length).toBeGreaterThan(50); // the walk saw the package, not an empty dir
	});

	test('a new writer calling it directly is named (positive control); a comment naming it is not', () => {
		const planted = [
			...real,
			{
				rel: 'src/provision/init/new_writer.ts',
				text: 'const v = judgeRuntimeDir(dirname(bun), lstat);\n// judgeRuntimeDir(x) in prose\n',
			},
		];
		expect(callers(planted).filter((rel) => !ALLOWED.has(rel))).toEqual([
			'src/provision/init/new_writer.ts',
		]);
	});
});
