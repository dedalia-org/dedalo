/**
 * STAGING_VALIDATION §H (the section_id migration rehearsal) — every command READS
 * OR WRITES THE SCRATCH DATABASE, never the live one (RCY-354, RCX-214).
 *
 * The section says "every step names the scratch database", and for two rounds a
 * step did not: a bare `bun test test/parity/` (the suite DB + the frozen fixture
 * store — never the migrated data) and an app smoke with no repoint (the live
 * server). A rehearsal sign-off that ticks those boxes has verified nothing about
 * the operator's swept copy. This gate reads the section's shell blocks and holds
 * each engine invocation to the rule, so the claim is measured, not stated.
 *
 * RULE: in §H's ```bash blocks, every logical command line (backslash
 * continuations joined) that runs the engine — `bun scripts/…`, `bun src/…`,
 * `bun run …`, `bun test …` — must either carry `DB_NAME=<scratch_db>` or pass
 * `--database <scratch_db>`. `bun test` is refused outright: it always repoints to
 * the suite database.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

const DOC = join(import.meta.dir, '..', '..', 'engineering', 'STAGING_VALIDATION.md');

/** The text of section H, up to the next `## ` heading. */
function sectionH(text: string): string {
	const start = text.indexOf('\n## H.');
	expect(start, 'STAGING_VALIDATION.md has a section H').toBeGreaterThan(-1);
	const next = text.indexOf('\n## ', start + 1);
	return text.slice(start, next === -1 ? undefined : next);
}

/** Logical command lines of every ```bash block (continuations joined, comments dropped). */
function bashCommands(section: string): string[] {
	const out: string[] = [];
	for (const block of section.matchAll(/```bash\n([\s\S]*?)```/g)) {
		const joined = (block[1] ?? '').replace(/\\\n\s*/g, ' ');
		for (const line of joined.split('\n')) {
			const command = line.trim();
			if (command === '' || command.startsWith('#')) continue;
			out.push(command);
		}
	}
	return out;
}

/** The refusal for one command, or null when it addresses the scratch database. */
function scratchViolation(command: string): string | null {
	if (!/\bbun\b/.test(command)) return null;
	if (/\bbun\s+test\b/.test(command)) {
		return 'runs `bun test`, which always repoints to the SUITE database — it never reads the scratch copy';
	}
	const runsEngine = /\bbun\s+(?:run\s+\S+|scripts\/|src\/)/.test(command);
	if (!runsEngine) return null;
	if (/\bDB_NAME=<scratch_db>(?:\s|$)/.test(command)) return null;
	if (/--database\s+<scratch_db>(?:\s|$)/.test(command)) return null;
	return 'runs the engine without DB_NAME=<scratch_db> or --database <scratch_db> — it reads the LIVE database';
}

describe('STAGING §H rehearsal addresses the scratch database (RCY-354)', () => {
	const commands = bashCommands(sectionH(readFileSync(DOC, 'utf8')));

	test('the section has engine commands to check (non-vacuity)', () => {
		expect(commands.filter((c) => /\bbun\b/.test(c)).length).toBeGreaterThanOrEqual(6);
	});

	test('every engine command names the scratch database', () => {
		const offenders = commands
			.map((command) => ({ command, why: scratchViolation(command) }))
			.filter((entry) => entry.why !== null)
			.map((entry) => `${entry.command}\n    → ${entry.why}`);
		expect(offenders, offenders.join('\n')).toEqual([]);
	});

	test('mutants: the two shapes that slipped through before are refused', () => {
		expect(scratchViolation('bun test test/parity/')).not.toBeNull();
		expect(scratchViolation('bun run dev')).not.toBeNull();
		expect(scratchViolation('bun scripts/census_section_id.ts')).not.toBeNull();
		expect(scratchViolation('DB_NAME=<scratch_db> bun scripts/census_section_id.ts')).toBeNull();
		expect(
			scratchViolation('bun scripts/restore.ts <artifact> --database <scratch_db>'),
		).toBeNull();
	});
});
