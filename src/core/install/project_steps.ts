/**
 * AN EXISTING PROJECT'S ENGINE STEPS after its records are in place and backed
 * up: its v6 tool settings, its v6 passwords, the root credential. Each writes
 * through the engine's own door — the one the command line and Maintenance use —
 * so it is judged, locked and recorded there; nothing here holds a statement.
 *
 * PREPARED FIRST (`prepareProjectDatabase`): those doors belong to THIS release,
 * and the database may still have an earlier one's tables and search stores —
 * what a server repairs when it starts, and no server has started on it yet.
 *
 * Gate: test/unit/install_existing_project_drill.test.ts.
 */

import { userInfo } from 'node:os';
import type { ToolConfigMovePlan } from '../../config/migration_map.ts';
import type { LegacyKeyMaterial } from '../security/legacy_password.ts';
import { refuseInstall } from './refuse.ts';

interface ProjectStepResult {
	ok: true;
	msg: string;
	warnings: string[];
}

/** Who the activity log names: the command line has no session, so root, as every CLI migration. */
function installerActor(): { userId: number; host: string; via: 'cli'; osUser?: string } {
	const osUser = osUserName();
	return { userId: -1, host: 'cli', via: 'cli', ...(osUser === null ? {} : { osUser }) };
}

function osUserName(): string | null {
	try {
		return userInfo().username;
	} catch {
		// swallow:probe no passwd entry for this uid (a container): the entry goes without it
		return null;
	}
}

/** This release's schema and search stores, as a starting server makes them. Runs again safely. */
async function prepareProjectDatabase(): Promise<void> {
	// lazy:cold only this step of an existing project's install uses it
	const { runBootSchema } = await import('../../../install/db/migrate.ts');
	const schema = await runBootSchema();
	if (schema.state === 'failed') {
		refuseInstall(
			'install.step_failed',
			`the project's database could not be brought to this release's schema: ${schema.error ?? 'see the log'}`,
		);
	}
	// lazy:cold only this step of an existing project's install uses it
	const { buildAndStampSearchStores } = await import('./db_restore.ts');
	await buildAndStampSearchStores();
}

/** The v6 settings that v7 keeps in a tool's own configuration record. A value already there stays. */
export async function carryToolSettings(
	moves: readonly ToolConfigMovePlan[],
): Promise<ProjectStepResult> {
	if (moves.length === 0) {
		return { ok: true, msg: 'the v6 configuration holds no tool setting', warnings: [] };
	}
	await prepareProjectDatabase();
	// lazy:cold only this step of an existing project's install uses it
	const { moveValueIntoToolConfig } = await import('../tools/tool_config_move.ts');
	const said: string[] = [];
	const warnings: string[] = [];
	for (const { from, tool, key, value, parse } of moves) {
		const { outcome } = await moveValueIntoToolConfig({
			toolName: tool,
			key,
			value,
			parse,
			userId: -1,
		});
		said.push(`${from} → ${tool} '${key}': ${outcome}`);
		if (outcome === 'replaced') {
			warnings.push(
				`the v6 setting ${from} replaced the value of '${key}' in ${tool}: check it there`,
			);
		}
	}
	return { ok: true, msg: `v6 tool settings: ${said.join('; ')}`, warnings };
}

/** At most this many account names in one line. */
const NAMED = 20;

function names(accounts: readonly { username: string }[]): string {
	const shown = accounts.slice(0, NAMED).map(({ username }) => username);
	const more = accounts.length - shown.length;
	return `${shown.join(', ')}${more > 0 ? ` and ${more} more` : ''}`;
}

const ROOT_LEFT =
	"root's password is still the v6 one, which this release cannot check — root could never log in";

const ROOT_CURE =
	'If it is lost, set a new one (bun run root:password, in the installed code, as its account), then --resume with it';

/**
 * Convert the passwords v6 stored, with the v6 key. Nobody gets a new password.
 * An account the key does not open keeps its value and is NAMED; for root that
 * refuses — the install would end in a project nobody can administer — unless a
 * new root password follows (`rootReset`).
 */
export async function convertProjectPasswords(
	key: LegacyKeyMaterial | null,
	rootReset: boolean,
): Promise<ProjectStepResult> {
	await prepareProjectDatabase();
	// lazy:cold only this step of an existing project's install uses it
	const { legacyPasswordCensus, migrateLegacyPasswords } = await import(
		'../security/legacy_password_migration.ts'
	);
	// lazy:cold only this step of an existing project's install uses it
	const { rootPasswordState } = await import('./root_pw.ts');
	const rootStuck = async (): Promise<boolean> =>
		!rootReset && (await rootPasswordState()) === 'legacy';
	const { legacy } = await legacyPasswordCensus();
	if (legacy === 0) return { ok: true, msg: 'no v6 password is left', warnings: [] };
	if (key === null) {
		if (await rootStuck()) {
			refuseInstall(
				'install.invalid_input',
				`${ROOT_LEFT}. Its two v6 values open it: --resume with DEDALO_INSTALL_V6_INFORMATION and DEDALO_INSTALL_V6_INFO_KEY set. ${ROOT_CURE}`,
			);
		}
		return {
			ok: true,
			msg: `${legacy} account(s) keep a v6 password`,
			warnings: [
				`${legacy} account(s) keep a v6 password and cannot log in until it is converted: Maintenance → Legacy passwords`,
			],
		};
	}
	const report = await migrateLegacyPasswords(key, installerActor(), { execute: true });
	if (await rootStuck()) {
		refuseInstall(
			'install.step_failed',
			`${ROOT_LEFT}, and the v6 values given do not open it: --resume with the right ones. ${ROOT_CURE}`,
		);
	}
	return {
		ok: true,
		msg: `${report.converted} v6 password(s) converted`,
		warnings:
			report.failed === 0
				? []
				: [
						`${report.failed} account(s) keep a v6 password the v6 values do not open, and cannot log in until an administrator sets a new one: ${names(report.failed_accounts)}`,
					],
	};
}

/** Root's new password, by the door `bun run root:password` uses (policy, record, sessions ended). */
export async function resetProjectRoot(password: string): Promise<ProjectStepResult> {
	// lazy:cold only this step of an existing project's install uses it
	const { resetRootPassword } = await import('../security/root_password_reset.ts');
	await resetRootPassword(password, installerActor());
	return { ok: true, msg: 'new root password set', warnings: [] };
}

/** The root password given must open the project: read, never written. */
export async function checkProjectRoot(password: string): Promise<ProjectStepResult> {
	// lazy:cold only this step of an existing project's install uses it
	const { rootPasswordMatches, rootPasswordState } = await import('./root_pw.ts');
	const state = await rootPasswordState();
	if (state !== 'set') {
		refuseInstall(
			'install.state_conflict',
			state === 'empty'
				? `root has no password in this project. ${ROOT_CURE}`
				: `${ROOT_LEFT}. ${ROOT_CURE}`,
		);
	}
	if (!(await rootPasswordMatches(password))) {
		refuseInstall(
			'install.invalid_input',
			`the root password given is not this project's: --resume asks for it again. ${ROOT_CURE}`,
		);
	}
	return { ok: true, msg: 'the root password is the project’s', warnings: [] };
}
