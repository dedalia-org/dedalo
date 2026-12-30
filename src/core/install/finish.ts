/**
 * install_finish (PHP installer::set_install_status('installed')). SEALS the
 * install: sets install_status='sealed' in the TS state file, after which the
 * server boots (any other install_status is refused at boot with exit 78 —
 * src/config/install_state.ts, src/boot_refusal.ts).
 *
 * Seal guard: refuse unless the DB actually has a root user WITH a password in the
 * ONE form the login reads (an Argon2 hash — root_pw.ts rootPasswordState): a forged
 * install_finish must never seal a half-built instance, nor one that only holds a
 * v6 password value, which the login refuses.
 */

import { setServerState } from '../resolve/server_state.ts';
import type { DbConnDescriptor } from './pg_exec.ts';
import { refuseInstall } from './refuse.ts';
import { type RootPasswordState, rootPasswordState } from './root_pw.ts';

/** The step's answer on the ONLY path that returns: sealed (every refusal throws). */
export interface InstallFinishResult {
	ok: true;
	msg: string;
}

/** Why each root credential other than a usable one cannot be sealed. */
const UNSEALABLE: Readonly<Record<Exclude<RootPasswordState, 'set'>, string>> = Object.freeze({
	missing: 'root user not found (run the database install step)',
	empty: 'root password is not set',
	legacy:
		'the root password is not an Argon2 hash (a Dédalo v6 value?), so root could not log in — set it with `bun run root:password`, then resume. If a project was restored into this database, do NOT use --abort: it empties the database',
});

/** Seal the install once the root user has an Argon2 password. */
export async function installFinish(conn?: DbConnDescriptor): Promise<InstallFinishResult> {
	const state = await rootPasswordState(conn);
	if (state !== 'set') refuseInstall('install.state_conflict', `Cannot seal: ${UNSEALABLE[state]}`);
	setServerState({ install_status: 'sealed' });
	return { ok: true, msg: 'Installation complete' };
}
