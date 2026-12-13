/**
 * THE FAIL-CLOSED MEDIA DEFAULT (2026-08-24, `WC-2026-08-24-media-protection-default-closed`).
 *
 * Until this landed, an install that configured no media access mode served its entire
 * media tree to anyone who could guess a URL — unpublished records, master-quality
 * originals, rights-restricted material — and `resolveModeSource()` reported that state
 * in those exact words: "default — no media protection configured (media is
 * world-readable)". The behaviour was documented, and documented is not defended.
 *
 * What this gate holds is not just "the default is on". A fail-closed default is easy;
 * a fail-closed default that does not BRICK the installs it protects is the actual
 * requirement, and it has three parts, each of which is a way this change could have
 * shipped as an outage instead of a fix:
 *
 *  1. the default is 'publication', not 'private' — identical on a fresh install, but
 *     'private' would later 404 the archive's OWN published site;
 *  2. an explicit `false` on the MODE key is still honoured — an operator who chose an
 *     open tree chose it; what is refused is silence. The LEGACY key's `false` is NOT
 *     a choice (owner ruling E6, RCY-418): it is the v6 sample default every untouched
 *     install carries, so it resolves to the fail-closed default like silence;
 *  3. the DEFAULT source degrades where an explicit mode fails loud: a login must not
 *     fail because MEDIA_PATH is unset, and an install with no web server in front of
 *     its media must still show its editors their images.
 *
 * `readMediaAccessMode` is exercised directly because `config` is a frozen module-level
 * const evaluated once at import — a test that set the env and re-read `config` would
 * assert nothing.
 */

import { afterAll, afterEach, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEnvFile } from '../../src/config/env.ts';
import { classifyLegacyKey, encodeEnvValue } from '../../src/config/migration_map.ts';
import type { DefineRecord } from '../../src/config/php_defines.ts';
import { readMediaAccessMode } from '../../src/config/readers.ts';
import {
	resolveMediaAccessModeDetail,
	resolveModeSource,
} from '../../src/core/media/protection.ts';

const KEYS = ['DEDALO_MEDIA_ACCESS_MODE', 'DEDALO_PROTECT_MEDIA_FILES'] as const;
const SAVED = new Map<string, string | undefined>(KEYS.map((k) => [k, process.env[k]]));

/**
 * Set the two keys, spelling ABSENCE as the empty string rather than `delete`.
 *
 * That is not a shortcut: `readEnv` merges `process.env` OVER the parsed
 * `../private/.env`, and this checkout's private file really does set
 * DEDALO_MEDIA_ACCESS_MODE. Deleting from `process.env` therefore uncovers the file
 * value instead of unsetting the key, and every "nothing is configured" assertion below
 * would silently be testing this developer's own configuration. The empty string is
 * exactly how the reader spells absence (an append-only .env accumulates empty keys),
 * so it is the honest way to express "no decision" from a test.
 */
function setKeys(values: Partial<Record<(typeof KEYS)[number], string | undefined>>): void {
	for (const key of KEYS) {
		process.env[key] = values[key] ?? '';
	}
}

afterEach(() => {
	for (const [key, value] of SAVED) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
});

describe('media protection: the default is fail-closed', () => {
	test('NOTHING configured resolves to publication, not off', () => {
		setKeys({});
		expect(readMediaAccessMode()).toBe('publication');
	});

	test('an empty value is still nothing configured', () => {
		// An append-only .env accumulates empty keys; an empty string is absence,
		// not a decision.
		setKeys({ DEDALO_MEDIA_ACCESS_MODE: '' });
		expect(readMediaAccessMode()).toBe('publication');
	});

	test('a TYPO fails closed rather than opening the tree', () => {
		// 'privat'/'public' used to coerce to OFF: a misspelling published the archive.
		setKeys({ DEDALO_MEDIA_ACCESS_MODE: 'privat' });
		expect(readMediaAccessMode()).toBe('publication');
	});

	test('an explicit opt-out is honoured on the mode key', () => {
		// An operator who deliberately serves an open tree said so. Silence is what
		// this change refuses, not choice.
		for (const spelling of ['false', 'off', '0']) {
			setKeys({ DEDALO_MEDIA_ACCESS_MODE: spelling });
			expect(readMediaAccessMode()).toBe(false);
		}
	});

	test('E6: the legacy false (the v6 sample default) is NOT an opt-out — it fails closed', () => {
		setKeys({ DEDALO_PROTECT_MEDIA_FILES: 'false' });
		expect(readMediaAccessMode()).toBe('publication');
	});

	test('E6: an ignored legacy false is the DEFAULT source, and the source says it was ignored', () => {
		// A 'legacy' source would make the unchosen fail-closed default look configured:
		// the dev media route stands down and the session media key stops degrading.
		setKeys({ DEDALO_PROTECT_MEDIA_FILES: 'false' });
		expect(resolveMediaAccessModeDetail().source).toBe('default');
		expect(resolveModeSource()).toContain('DEDALO_PROTECT_MEDIA_FILES=false is IGNORED');
		setKeys({ DEDALO_PROTECT_MEDIA_FILES: 'true' }); // control: a legacy true IS a choice
		expect(resolveMediaAccessModeDetail().source).toBe('legacy');
		setKeys({}); // control: nothing set
		expect(resolveMediaAccessModeDetail().source).toBe('default');
		expect(resolveModeSource()).not.toContain('IGNORED');
	});

	test('the legacy protect flag still means private', () => {
		setKeys({ DEDALO_PROTECT_MEDIA_FILES: 'true' });
		expect(readMediaAccessMode()).toBe('private');
	});

	test('an explicit mode always wins over the default', () => {
		setKeys({ DEDALO_MEDIA_ACCESS_MODE: 'private' });
		expect(readMediaAccessMode()).toBe('private');
		setKeys({ DEDALO_MEDIA_ACCESS_MODE: 'publication' });
		expect(readMediaAccessMode()).toBe('publication');
	});

	test('the mode source no longer describes the default as world-readable', () => {
		// The old string is the finding, quoted. If it ever comes back, so has the hole.
		expect(resolveModeSource()).not.toContain('world-readable');
	});
});

/**
 * RCX-051 — the legacy key is honoured when the mode key is truly ABSENT. The legs above
 * spell absence as '' (process.env cannot hide the private file's value), which is
 * exactly why the absent path went untested: readString folded an absent mode key into
 * the catalog default and never reached the legacy branch. An injected reader drives
 * real absence.
 */
describe('media protection: the legacy flag with the mode key ABSENT (RCX-051)', () => {
	const readerOf =
		(values: Readonly<Record<string, string>>) =>
		(key: string): string | undefined =>
			values[key];

	test('legacy true → private; legacy false → publication (E6); nothing → publication', () => {
		expect(readMediaAccessMode(readerOf({ DEDALO_PROTECT_MEDIA_FILES: 'true' }))).toBe('private');
		expect(readMediaAccessMode(readerOf({ DEDALO_PROTECT_MEDIA_FILES: 'false' }))).toBe(
			'publication',
		);
		expect(readMediaAccessMode(readerOf({}))).toBe('publication');
		expect(readMediaAccessMode(readerOf({ DEDALO_PROTECT_MEDIA_FILES: '' }))).toBe('publication');
	});

	test('a configured mode key still wins over the legacy flag', () => {
		const both = { DEDALO_MEDIA_ACCESS_MODE: 'publication', DEDALO_PROTECT_MEDIA_FILES: 'true' };
		expect(readMediaAccessMode(readerOf(both))).toBe('publication');
	});

	test('the migration writes v6 true as the MODE key, and never writes the legacy key', () => {
		// E6: RESHAPED — true → DEDALO_MEDIA_ACCESS_MODE=private; false → skipped (null).
		const rule = classifyLegacyKey('DEDALO_PROTECT_MEDIA_FILES');
		expect(rule?.cls).toBe('RESHAPED');
		expect(rule?.target).toBe('DEDALO_MEDIA_ACCESS_MODE');
		expect(rule?.transform?.(true)).toBe('private');
		expect(rule?.transform?.(false)).toBeNull();
		const migrated = parseEnvFile(
			`DEDALO_MEDIA_ACCESS_MODE=${encodeEnvValue(rule?.transform?.(true))}\n`,
		);
		expect(readMediaAccessMode(readerOf(migrated))).toBe('private');
	});

	test('an .env still carrying the legacy line alone (true) resolves to private', () => {
		const line = `DEDALO_PROTECT_MEDIA_FILES=${encodeEnvValue(true)}`;
		const migrated = parseEnvFile(`# migrated from v6\n${line}\n`);
		expect(migrated.DEDALO_MEDIA_ACCESS_MODE).toBeUndefined();
		expect(readMediaAccessMode(readerOf(migrated))).toBe('private');
	});
});

/**
 * RCX-051 — the DEFAULT reader, through TRUE absence. The legs above inject a map
 * reader, so a default parameter that folds an absent key into the catalog default
 * (`read = (k) => readString(k) || undefined`, the original defect) stayed green.
 * Here `readMediaAccessMode()` is called with NO argument in a child process whose
 * private dir (DEDALO_PRIVATE_DIR) is a scratch dir holding only the file under test,
 * and whose environment carries neither key: the same state a v6-migrated install
 * boots in. In-process this cannot be expressed — this checkout's own ../private/.env
 * sets the mode key and process.env cannot hide it.
 */
describe('media protection: the DEFAULT reader with the mode key truly absent (RCX-051)', () => {
	const READERS = join(import.meta.dir, '../../src/config/readers.ts');
	const ENV_MODULE = join(import.meta.dir, '../../src/config/env.ts');
	const scratch = mkdtempSync(join(tmpdir(), 'dedalo-media-mode-'));
	afterAll(() => rmSync(scratch, { recursive: true, force: true }));

	/** readMediaAccessMode() (default reader) + readEnv of the mode key, with `envFile` as the private .env. */
	function resolveIn(name: string, envFile: string): { mode: unknown; modeKey: unknown } {
		const dir = join(scratch, name);
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, '.env'), envFile);
		const script = [
			`import { readMediaAccessMode } from ${JSON.stringify(READERS)};`,
			`import { readEnv } from ${JSON.stringify(ENV_MODULE)};`,
			`console.log(JSON.stringify({ mode: readMediaAccessMode(), modeKey: readEnv('DEDALO_MEDIA_ACCESS_MODE') ?? null }));`,
		].join('\n');
		const child = spawnSync(process.execPath, ['-e', script], {
			cwd: dir,
			encoding: 'utf8',
			env: { PATH: process.env.PATH ?? '/usr/bin:/bin', HOME: dir, DEDALO_PRIVATE_DIR: dir },
		});
		expect({ status: child.status, stderr: child.status === 0 ? '' : child.stderr }).toEqual({
			status: 0,
			stderr: '',
		});
		const last = child.stdout.trim().split('\n').at(-1) ?? '';
		return JSON.parse(last) as { mode: unknown; modeKey: unknown };
	}

	test('a v6-migrated .env (legacy true alone) → private; the mode key reads as absent', () => {
		const line = `DEDALO_PROTECT_MEDIA_FILES=${encodeEnvValue(true)}`;
		expect(resolveIn('migrated_true', `# migrated from v6\n${line}\n`)).toEqual({
			mode: 'private',
			modeKey: null,
		});
	});

	test('legacy false alone → publication (E6); nothing at all → publication (controls)', () => {
		expect(resolveIn('migrated_false', 'DEDALO_PROTECT_MEDIA_FILES=false\n').mode).toBe(
			'publication',
		);
		expect(resolveIn('nothing', '# empty\n').mode).toBe('publication');
	});
});

/**
 * E6 (RCY-418) — the REAL v6 sample config (test/fixtures/v6_config, which defines
 * `DEDALO_PROTECT_MEDIA_FILES` false like every v6 sample) through the migration plan
 * the script runs: nothing turns protection OFF, and the operator is told so.
 */
describe('media protection: the real v6 fixture through the migration (E6)', () => {
	test('no OFF is planned, the mode key is not written, and the notice is raised', async () => {
		const { extractDefines } = await import('../../src/config/php_defines.ts');
		const { migratedEnvLine, planV6Migration } = await import(
			'../../scripts/lib/v6_config_migration.ts'
		);
		const dir = join(import.meta.dir, '../fixtures/v6_config');
		const files = ['config.php', 'config_db.php', 'config_core.php', 'config_areas.php'].map(
			(name) => ({ path: name, content: readFileSync(join(dir, name), 'utf8') }),
		);
		const { records } = extractDefines(files);
		const legacy = records.get('DEDALO_PROTECT_MEDIA_FILES');
		expect(legacy?.kind === 'literal' ? legacy.value : 'not a literal').toBe(false);

		const plan = planV6Migration(records);
		const keys = plan.planned.map((p) => p.key);
		expect(keys).not.toContain('DEDALO_PROTECT_MEDIA_FILES');
		expect(keys).not.toContain('DEDALO_MEDIA_ACCESS_MODE');
		expect(plan.notices.join('\n')).toContain('MEDIA ACCESS CHANGES');

		// The .env the script would write, read back by the engine's own reader.
		const env = parseEnvFile(plan.planned.map(migratedEnvLine).join('\n'));
		expect(readMediaAccessMode((key) => env[key])).toBe('publication');
	});
});

/**
 * The migrator's notice and its transform are ONE predicate: the operator is told "not
 * carried" exactly when nothing is written. v6 honoured only a strict `true`
 * (`DEDALO_PROTECT_MEDIA_FILES===true`), so `1` / 'yes' / false were OFF there; a string
 * 'true' is carried as private (stricter, never weaker).
 */
describe('media protection: the migration notice agrees with what is written (E6)', () => {
	test('every literal shape: notice ⇔ no mode key planned', async () => {
		const { legacyMediaProtectionNotice, planV6Migration } = await import(
			'../../scripts/lib/v6_config_migration.ts'
		);
		const cases: Array<{ value: unknown; carried: string | null }> = [
			{ value: true, carried: 'private' },
			{ value: 'true', carried: 'private' },
			{ value: false, carried: null },
			{ value: 1, carried: null },
			{ value: 'yes', carried: null },
		];
		for (const { value, carried } of cases) {
			const record: DefineRecord = {
				name: 'DEDALO_PROTECT_MEDIA_FILES',
				value,
				raw: JSON.stringify(value),
				kind: 'literal',
				file: 'config.php',
				line: 1,
				conditional: false,
			};
			const records = new Map([[record.name, record]]);
			const planned = planV6Migration(records).planned.find(
				(p) => p.key === 'DEDALO_MEDIA_ACCESS_MODE',
			);
			const notice = legacyMediaProtectionNotice(records);
			expect({ value, written: planned?.value ?? null, notice: notice !== null }).toEqual({
				value,
				written: carried,
				notice: carried === null,
			});
			if (notice !== null) expect(notice).toContain(JSON.stringify(value)); // names what v6 had
		}
	});
});
