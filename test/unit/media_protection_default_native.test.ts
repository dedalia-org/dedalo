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
 *  2. an explicit `false` on either key is still honoured — an operator who chose an
 *     open tree chose it; what is refused is silence;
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
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseEnvFile } from '../../src/config/env.ts';
import { classifyLegacyKey, encodeEnvValue } from '../../src/config/migration_map.ts';
import { readMediaAccessMode } from '../../src/config/readers.ts';
import { resolveModeSource } from '../../src/core/media/protection.ts';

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

	test('an explicit opt-out is honoured on either key', () => {
		// An operator who deliberately serves an open tree said so. Silence is what
		// this change refuses, not choice.
		for (const spelling of ['false', 'off', '0']) {
			setKeys({ DEDALO_MEDIA_ACCESS_MODE: spelling });
			expect(readMediaAccessMode()).toBe(false);
		}
		setKeys({ DEDALO_PROTECT_MEDIA_FILES: 'false' });
		expect(readMediaAccessMode()).toBe(false);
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

	test('legacy true → private; legacy false → off; nothing → publication', () => {
		expect(readMediaAccessMode(readerOf({ DEDALO_PROTECT_MEDIA_FILES: 'true' }))).toBe('private');
		expect(readMediaAccessMode(readerOf({ DEDALO_PROTECT_MEDIA_FILES: 'false' }))).toBe(false);
		expect(readMediaAccessMode(readerOf({}))).toBe('publication');
		expect(readMediaAccessMode(readerOf({ DEDALO_PROTECT_MEDIA_FILES: '' }))).toBe('publication');
	});

	test('a configured mode key still wins over the legacy flag', () => {
		const both = { DEDALO_MEDIA_ACCESS_MODE: 'publication', DEDALO_PROTECT_MEDIA_FILES: 'true' };
		expect(readMediaAccessMode(readerOf(both))).toBe('publication');
	});

	test('a v6-migrated .env (the legacy line alone) resolves to private', () => {
		// The migration carries the v6 constant over verbatim; the v6 fixture defines only it.
		expect(classifyLegacyKey('DEDALO_PROTECT_MEDIA_FILES')).toBeDefined();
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

	test('legacy false alone → off; nothing at all → publication (controls)', () => {
		expect(resolveIn('migrated_false', 'DEDALO_PROTECT_MEDIA_FILES=false\n').mode).toBe(false);
		expect(resolveIn('nothing', '# empty\n').mode).toBe('publication');
	});
});
