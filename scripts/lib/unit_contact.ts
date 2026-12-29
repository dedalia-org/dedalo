/**
 * NO UNIT FILE TOUCHES MARIADB WITHOUT ACQUIRING IT — measured on the unit run itself.
 *
 * The files that acquire the suite MariaDB run in scripts/ci/mariadb_tier.ts, alone. Every
 * other unit file runs here, in a bin whose OWN MariaDB server is up: connections of the
 * suite user on that server during the bin must be exactly 0. This was a second run of
 * ~380 files; the unit run is the same files, armed the same way, so its window is the
 * measure. Contacts only grow, so a zero for the bin is a zero for each of its files. A bin
 * that is not zero has its reaching files re-run one by one, to name the offender.
 *
 * The verdict is mariadb_tier.ts's `noContactFaults`, and the measure keeps its live
 * control in every lane: a planted file that opens nothing must read 0, one that opens a
 * pool without acquiring must read more than 0 (so the bins really are armed at this server).
 */

import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ensureSuiteMariadb, suiteUserContacts } from '../../test/helpers/suite_mariadb.ts';
import { suiteMariadbPaths } from '../../test/helpers/suite_mariadb_env.ts';
import {
	calibrationSource,
	contactCalibrationFaults,
	MARIADB_POOL_MODULE,
	type MariadbTierSet,
	noContactFaults,
	parseLedger,
	SUITE_MARIADB_HELPER,
} from '../ci/mariadb_tier.ts';
import { type ParityRun, parseJunit, REPO_ROOT } from './parity_census.ts';
import { tierArgv } from './tier_run.ts';

type Env = Record<string, string | undefined>;

/** One bin's lane, open: what the server and the ledger read before its files ran. */
export interface ContactWindow {
	lane: string;
	contacts: number;
	ledgerLines: number;
}

const ledgerText = (lane: string): string => {
	try {
		return readFileSync(suiteMariadbPaths(lane).acquisitions, 'utf8');
	} catch {
		// swallow:probe no ledger yet = no acquisition yet
		return '';
	}
};

/** Start the lane's server (idempotent) and read it. Before the bin's child spawns. */
export async function openContactWindow(lane: string): Promise<ContactWindow> {
	await ensureSuiteMariadb({ suiteDb: lane });
	return {
		lane,
		contacts: await suiteUserContacts(lane),
		ledgerLines: ledgerText(lane).split('\n').length - 1,
	};
}

/** `bun test <files>` in the bin's environment, parsed. Null: it left no report. */
function runIn(files: readonly string[], env: Env): Pick<ParityRun, 'cases' | 'perFile'> | null {
	const dir = mkdtempSync(join(tmpdir(), 'dedalo-unit-contact-'));
	try {
		const out = join(dir, 'run.xml');
		Bun.spawnSync(tierArgv(files, out), {
			cwd: REPO_ROOT,
			env,
			stdout: 'ignore',
			stderr: 'ignore',
		});
		return parseJunit(readFileSync(out, 'utf8'));
	} catch {
		// swallow:probe no readable report: the caller judges null
		return null;
	} finally {
		rmSync(dir, { recursive: true, force: true });
	}
}

/** Contacts made while `files` ran alone on the lane, and whether they ran clean. */
async function contactsOf(lane: string, files: readonly string[], env: Env) {
	const before = await suiteUserContacts(lane);
	const run = runIn(files, env);
	const contacts = (await suiteUserContacts(lane)) - before;
	const ran = run !== null && run.cases.length > 0 && run.cases.every((c) => c.status === 'pass');
	return { ran, contacts };
}

async function calibration(lane: string, env: Env): Promise<string[]> {
	const dir = join(suiteMariadbPaths(lane).root, 'calibration');
	mkdirSync(dir, { recursive: true });
	const measure = async (variant: 'no-contact' | 'one-contact') => {
		const file = join(dir, `unit_${variant.replace('-', '_')}.test.ts`);
		writeFileSync(
			file,
			calibrationSource(variant, {
				helper: join(REPO_ROOT, SUITE_MARIADB_HELPER),
				db: join(REPO_ROOT, MARIADB_POOL_MODULE),
			}),
		);
		try {
			return await contactsOf(lane, [file], env);
		} finally {
			rmSync(file, { force: true });
		}
	};
	return contactCalibrationFaults(await measure('no-contact'), await measure('one-contact'));
}

/**
 * Close a bin's window: its faults, empty when the bin made no contact. `report` is the
 * bin's JUnit file, `files` what it ran, `env` its environment. Never throws: a measure
 * that cannot be read is a fault.
 */
export async function closeContactWindow(
	window: ContactWindow,
	bin: { files: readonly string[]; report: string; env: Env },
	set: MariadbTierSet,
): Promise<string[]> {
	const { lane } = window;
	try {
		const contacts = (await suiteUserContacts(lane)) - window.contacts;
		const acquired = parseLedger(ledgerText(lane), window.ledgerLines).map((row) => row.file);
		const reaching = new Set(set.noContact);
		const mine = { ...set, noContact: bin.files.filter((file) => reaching.has(file)) };
		const perFile = new Map<string, number>();
		if (contacts !== 0)
			for (const file of mine.noContact)
				perFile.set(file, (await contactsOf(lane, [file], bin.env)).contacts);
		const named = [...perFile.values()].some((n) => n > 0);
		return [
			...(contacts !== 0 && !named
				? [
						`no file the import graph links to ${MARIADB_POOL_MODULE} does it alone: look also at the bin's other ${bin.files.length - mine.noContact.length} file(s), one may reach it by a computed import`,
					]
				: []),
			...noContactFaults(
				{ run: parseJunit(readFileSync(bin.report, 'utf8')), contacts, perFile, acquired },
				mine,
			),
			...acquired
				.filter((file) => !reaching.has(file))
				.map((file) => `${file}: acquired the suite MariaDB outside the MariaDB stage's set`),
			...(await calibration(lane, bin.env)),
		].map((fault) => `MariaDB contact, lane ${lane}: ${fault}`);
	} catch (error) {
		return [`MariaDB contact, lane ${lane}: the measure could not be read (${String(error)})`];
	}
}
