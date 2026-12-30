/**
 * set_root_pw (PHP installer_config_manager::set_root_pw, TS-native). Stores the
 * root user's password as an Argon2id hash (Bun.password.hash) directly on
 * matrix_users section_id -1, component dd133 — the same JSONB shape auth.ts
 * reads (`string.dd133[0].value`, must start with `$argon2`). Written by direct
 * UPDATE because the normal save path refuses section_id < 1.
 *
 * NOTE the deliberate divergence from PHP: PHP stores a REVERSIBLE openssl blob;
 * the TS server verifies Argon2id and rejects legacy hashes, so a TS-installed
 * DB is TS-login-only until PHP (if ever) is reconfigured (ledgered, DEC-19).
 *
 * Gate: not sealed (the dispatch surface guarantees this pre-seal) and the root
 * password is still empty (fresh seed) — never silently overwrite a real one.
 */

import { z } from 'zod';
import { pgLiteral } from '../db/pg_quote.ts';
import { ARGON2_OPTIONS } from '../security/argon2_params.ts';
import { storedPasswordState, verifyStoredPassword } from '../security/password_hash.ts';
import { passwordPolicyFailure } from '../security/password_policy.ts';
import { connFromConfig, type DbConnDescriptor, runPsqlScript } from './pg_exec.ts';
import { refuseInstall } from './refuse.ts';

/** The step's answer on the ONLY path that returns: success (every refusal throws). */
export interface SetRootPwResult {
	ok: true;
	msg: string;
}

const ROOT_SECTION_ID = -1;
const USERS_SECTION_TIPO = 'dd128';
const PASSWORD_COMPONENT = 'dd133';

/** Set the root password. `conn` defaults to config.db (browser post-restart). */
/*
 * COVERAGE-EXEMPT (coverage plan §5.2; reason registered in
 * engineering/crap_coverage_exempt.json): a ONE-SHOT install procedure that
 * MUTATES THE MACHINE — config files, a database restore, root credentials, a
 * 126 MB hierarchy import, or a process restart. Blocked by DANGER, not by
 * fixture: the hermetic logic in the same subsystem (deriveLangConfig,
 * pgBinaryCandidates, the hierarchy_meta readers) IS gated
 * (test/unit/tier1_install_native.test.ts).
 */
export async function setRootPassword(
	password: string,
	conn?: DbConnDescriptor,
): Promise<SetRootPwResult> {
	// Policy first: a refused password must not even probe the database.
	const hash = await hashRootPassword(password);
	const connection = conn ?? connFromConfig();

	// Gate: the root user must exist and still have an empty password.
	const stored = await readRootPassword(connection);
	if (stored.error !== null) {
		refuseInstall('install.step_failed', `Cannot read root user: ${stored.error}`);
	}
	if (stored.state === 'missing') {
		refuseInstall(
			'install.state_conflict',
			'Root user not found — run the database install step first',
		);
	}
	if (stored.state !== 'empty') {
		refuseInstall('install.state_conflict', 'Root password is already set');
	}

	// The hash charset is checked by hashRootPassword, and pg_quote builds the
	// literal (correct under either standard_conforming_strings); the SQL is piped via stdin
	// (never on argv).
	const updateSql = `UPDATE matrix_users
		SET string = jsonb_set(
			coalesce(string, '{}'::jsonb),
			'{${PASSWORD_COMPONENT}}',
			jsonb_build_array(jsonb_build_object('id', 1, 'value', ${pgLiteral(hash)}, 'lang', 'lg-nolan'))
		)
		WHERE section_id = ${ROOT_SECTION_ID} AND section_tipo = '${USERS_SECTION_TIPO}';`;
	const applied = await runPsqlScript(connection, updateSql, { flags: ['--quiet'] });
	if (applied.exitCode !== 0) {
		refuseInstall('install.step_failed', `Failed to set password: ${applied.stderr}`);
	}
	return { ok: true, msg: 'Root password set — OK' };
}

/**
 * ROOT'S PASSWORD POLICY + HASH — the ONE definition shared by the installer's
 * first set (above) and the operator reset (security/root_password_reset.ts,
 * `bun run root:password` — S07-Q6). The engine's ONE password policy
 * (password_policy.ts): the root credential is not held to a weaker rule than any
 * other account. Then Argon2id at the engine's parameters, and the charset check
 * ($argon2id$v=...$<b64>$<b64> carries no quote or backslash). Every refusal
 * throws, typed (install.invalid_input / install.step_failed).
 */
export async function hashRootPassword(password: string): Promise<string> {
	const brokenRule = passwordPolicyFailure(password);
	if (brokenRule !== null) {
		refuseInstall(
			'install.invalid_input',
			`Password does not meet the password policy (${brokenRule})`,
		);
	}
	const hash = await Bun.password.hash(password, ARGON2_OPTIONS);
	if (/['\\]/.test(hash)) {
		refuseInstall('install.step_failed', 'Unexpected hash format — aborting for safety');
	}
	return hash;
}

/**
 * The root credential as the installer's steps read it: `set` = an Argon2 hash,
 * the only form the login verifies; `legacy` = any other stored value (a v6 one).
 */
export type RootPasswordState = 'set' | 'legacy' | 'empty' | 'missing';

const STATE_OF_STORED = { none: 'empty', argon2: 'set', legacy: 'legacy' } as const;

/**
 * Read root's stored value and let password_hash.ts judge it (no SQL predicate
 * restates that rule). JSON, so an absent row and a null value stay distinct.
 * `error` = psql's own text when the read failed (the state is then `missing`).
 */
async function readRootPassword(
	conn: DbConnDescriptor,
): Promise<{ state: RootPasswordState; error: string | null }> {
	const probe = await runPsqlScript(
		conn,
		`SELECT jsonb_build_object('value', string->'${PASSWORD_COMPONENT}'->0->'value') FROM matrix_users WHERE section_id = ${ROOT_SECTION_ID} AND section_tipo = '${USERS_SECTION_TIPO}'`,
		{ flags: ['-tA'] },
	);
	if (probe.exitCode !== 0) return { state: 'missing', error: probe.stderr };
	const row = probe.stdout.trim();
	if (row === '') return { state: 'missing', error: null };
	const answered: unknown = JSON.parse(row);
	const { value } = z.object({ value: z.unknown() }).parse(answered);
	return { state: STATE_OF_STORED[storedPasswordState(value)], error: null };
}

/** Is the root user's password set? (`missing` = no root user / no seed / unreadable.) */
export async function rootPasswordState(conn?: DbConnDescriptor): Promise<RootPasswordState> {
	return (await readRootPassword(conn ?? connFromConfig())).state;
}

/**
 * Does `password` verify against the stored root hash? The terminal installer's
 * set_root_pw verify uses it when the password is in hand: a root password set
 * by an earlier run to a DIFFERENT value is drift, never silently accepted.
 */
export async function rootPasswordMatches(
	password: string,
	conn?: DbConnDescriptor,
): Promise<boolean> {
	const probe = await runPsqlScript(
		conn ?? connFromConfig(),
		`SELECT string->'${PASSWORD_COMPONENT}'->0->>'value' FROM matrix_users WHERE section_id = ${ROOT_SECTION_ID} AND section_tipo = '${USERS_SECTION_TIPO}'`,
		{ flags: ['-tA'] },
	);
	const hash = probe.stdout.trim();
	if (probe.exitCode !== 0 || !hash.startsWith('$argon2')) return false;
	// The ONE bounded verify (D4): a row's declared cost is never run past the ceiling.
	return (await verifyStoredPassword(password, hash)).outcome === 'match';
}
