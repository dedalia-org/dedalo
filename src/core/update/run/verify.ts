/**
 * POST-VERIFY: what VERIFIED means (update audit 2026-10-29, U-01; design §3.5).
 *
 * A run is confirmed on evidence, never on "the process answered": each
 * predicate below reads the install and says ok or not with a detail an
 * operator can act on. VERIFIED requires every predicate ok; the run records
 * the full list in its journal either way.
 *
 * The predicates of the phases that exist today:
 *   - booted_is_target  a run that swapped code is verified by its target tree
 *                       only (RCY-080);
 *   - schema_clean      no boot migration pending (ONLINE ones run post-confirm),
 *                       and every recorded hash equals the frozen ledger's (U-23);
 *   - data_version      the database's data version equals the target's (U-04);
 *   - data_model        that data version's model equals the target's (D-2);
 *   - host_units        on a production systemd instance, whether the host's unit
 *                       templates are this release's render — ALWAYS ok (the run
 *                       runs as the service user and never writes /etc/systemd):
 *                       when they differ it OFFERS the root re-render command in
 *                       its verdict (`offer`, owner ruling C33, 2026-11-13).
 * Later phases append theirs (ontology census, tool registry, observers,
 * search derivation, media rules — design §3.5) to `RUN_VERIFY_PREDICATES`.
 *
 * Every read is a seam (`VerifyReads`) so a gate drives each verdict without
 * the ambient database.
 */

import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import {
	MIGRATIONS_DIR,
	pendingMigrations,
	readRecordedMigrationHashes,
} from '../../../../install/db/migrate.ts';
import {
	type MigrationLedger,
	readMigrationLedger,
} from '../../../../install/db/migration_ledger.ts';
import { isOnlineMigration } from '../../../../install/db/online_migration.ts';
import { unitsRefreshClause, unitsRefreshClauseOf } from '../../../config/units_refresh_command.ts';
import { readInstalledDataVersionStrict } from '../../area_maintenance/backup.ts';
import { DEDALO_DATA_VERSION, formatVersion } from '../version.ts';
import { dataModelOf } from '../version_contract.ts';
import {
	HOST_REGISTRY_DIR,
	type HostUnitsState,
	readHostUnitsState,
	UNNAMED_INSTANCE,
} from './host_units.ts';
import {
	type BootedTree,
	failureSentence,
	type RunJournal,
	runsTargetTree,
	thisTree,
} from './journal.ts';

export interface PredicateVerdict {
	id: string;
	ok: boolean;
	detail: string;
	/** A ROOT command the operator may run — named, never run (an ok verdict with something to do). */
	offer?: string;
	/** An ok verdict the operator must read: said in the server log (every offer, and guidance without one). Never journaled. */
	notice?: true;
	/** Red because the read THREW: no verdict on the release (RDA-1762). Never journaled. */
	unread?: true;
}

/** The install facts the predicates read. */
export interface VerifyReads {
	pendingBootMigrations: () => Promise<string[]>;
	recordedHashes: () => Promise<{ version: string; sha256: string | null }[]>;
	ledger: () => Promise<MigrationLedger>;
	installedDataVersion: () => Promise<number[]>;
	/** The data version THIS process's code works on (version.ts DEDALO_DATA_VERSION). */
	engineDataVersion: () => readonly number[];
	hostUnits: () => Promise<HostUnitsState>;
	/** The tree this process runs (RCY-080: VERIFIED is a fact of the target tree only). */
	bootedTree: () => BootedTree;
}

/** The pending files the BOOT runner owns (ONLINE files are post-confirm). */
async function pendingBootMigrations(): Promise<string[]> {
	const { pending } = await pendingMigrations();
	const boot: string[] = [];
	for (const file of pending) {
		if (!isOnlineMigration(await readFile(join(MIGRATIONS_DIR, file), 'utf8'))) boot.push(file);
	}
	return boot;
}

export const PRODUCTION_VERIFY_READS: VerifyReads = {
	pendingBootMigrations,
	recordedHashes: readRecordedMigrationHashes,
	ledger: () => readMigrationLedger(),
	installedDataVersion: readInstalledDataVersionStrict,
	engineDataVersion: () => DEDALO_DATA_VERSION,
	hostUnits: () => readHostUnitsState(),
	bootedTree: thisTree,
};

/** One named check: its verdict's `ok` and `detail` (the id is the predicate's). */
interface Predicate {
	id: string;
	check: (journal: RunJournal, reads: VerifyReads) => Promise<Omit<PredicateVerdict, 'id'>>;
}

/** `<what>: <names>` as a list of one, or nothing when there are no names. */
const named = (what: string, names: readonly string[]): string[] =>
	names.length > 0 ? [`${what}: ${names.join(', ')}`] : [];

/**
 * Every migration of this release applied, each recorded with this release's bytes. A
 * recorded migration this release does NOT ship is another fact (RDA-391): it is what a
 * code rollback leaves (a compatible migration of the release that was put back), and the
 * boot accepts it. A run that swapped no code cannot have caused it, so it is said, not
 * failed; after a code phase it means the tree in place is not the one planned.
 */
const schemaClean: Predicate['check'] = async (journal, reads) => {
	const pending = await reads.pendingBootMigrations();
	const { migrations } = await reads.ledger();
	const recorded = (await reads.recordedHashes()).filter((row) => row.sha256 !== null);
	const unknown = recorded.filter((row) => migrations[row.version] === undefined);
	const drifted = recorded.filter(
		(row) =>
			migrations[row.version] !== undefined && migrations[row.version]?.sha256 !== row.sha256,
	);
	const foreign = named(
		'recorded by another release, not in this one',
		unknown.map((row) => row.version),
	);
	const swapsCode = journal.plan.some((entry) => entry.step.kind === 'code');
	const problems = [
		...named('pending', pending),
		...named(
			'hash differs from the ledger',
			drifted.map((row) => row.version),
		),
		...(swapsCode ? foreign : []),
	];
	if (problems.length > 0) return { ok: false, detail: problems.join('; ') };
	return {
		ok: true,
		detail: ['every boot migration applied, hashes = ledger', ...foreign].join('; '),
	};
};

/**
 * The database is where the plan says AND where the swapped-in code works: a planner
 * that did not see a release's data step (RDA-717) must not end CONFIRMED over data
 * its own code never migrated.
 */
const dataVersion: Predicate['check'] = async (journal, reads) => {
	const installed = formatVersion(await reads.installedDataVersion());
	const swapsCode = journal.plan.some((entry) => entry.step.kind === 'code');
	const engine = swapsCode ? formatVersion([...reads.engineDataVersion()]) : journal.to.data;
	return {
		ok: installed === journal.to.data && installed === engine,
		detail: `database ${installed}, target ${journal.to.data}${engine === journal.to.data ? '' : `, this release's code ${engine}`}`,
	};
};

const dataModel: Predicate['check'] = async (journal, reads) => {
	const model = dataModelOf(await reads.installedDataVersion());
	const named = model === null ? 'unknown' : formatVersion(model);
	return {
		ok: named === journal.to.model,
		detail: `database on model ${named}, target model ${journal.to.model}`,
	};
};

/** When neither the running unit nor the host registry tells the instance (RCD-32): where it was looked for, and whose name to give. */
function unnamedInstanceClause(state: Extract<HostUnitsState, { kind: 'legacy' }>): string {
	if (state.instance !== null) return '';
	return ` (the unit this process runs as could not be read and no single entry of the host registry ${HOST_REGISTRY_DIR} names this install folder, ${state.installDir}: put the instance name in place of ${UNNAMED_INSTANCE})`;
}

/** The `legacy` sentence: a pre-C32 instance, its templates named when they are not this release's. */
function legacyHostUnitsDetail(state: Extract<HostUnitsState, { kind: 'legacy' }>): string {
	const templates =
		state.templates.length === 0
			? ''
			: `; templates not this release's render: ${state.templates.join(', ')}`;
	return `this instance was installed before the writable-roots release: its drop-in names no manifest and opens no ReadWritePaths= (ProtectSystem=strict would run it read-only at its next restart${templates}) — re-render the units as root, then restart the instance: ${unitsRefreshClauseOf(state.refresh)}${unnamedInstanceClause(state)}${SIBLING_LAW_CLAUSE}`;
}

/**
 * THE SIBLING LAW, said where the offer is made (host/production/units.ts): on
 * a host with several instances the offered command upgrades a SHARED template
 * only once every instance runs this release's drop-ins — until then it keeps
 * the template and names each instance to bring there first (an update of that
 * instance when its tree is an earlier release, then its own re-render), so the
 * offer stands after every update until the last instance is re-rendered.
 */
const SIBLING_LAW_CLAUSE =
	". On a host with several instances the command upgrades a shared template only once every instance runs this release's drop-ins: until then it keeps the earlier template and names each instance to bring to this release first (update it, then its own re-render) — this offer stands until the last one is re-rendered";

type HostUnitsKind = HostUnitsState['kind'];

/** A hand-managed unit's guidance: never a command (the run cannot touch it). */
function handManagedDetail(state: Extract<HostUnitsState, { kind: 'hand_managed' }>): string {
	return state.templates.length === 0
		? `this instance runs as ${state.unit}, no unit this installer makes: its systemd units are hand-managed, already on this release's templates (ProtectSystem=strict) — the update ran as the service user and never writes /etc/systemd; its own drop-in must open ReadWritePaths= for the instance's writable roots, or it runs read-only`
		: `this instance runs as ${state.unit}, no unit this installer makes: its systemd units are hand-managed (templates not this release's render: ${state.templates.join(', ')}) — the update ran as the service user and never writes /etc/systemd; before adopting this release's dedalo-ts@.service (ProtectSystem=strict), open ReadWritePaths= for the instance's writable roots in its own drop-in, or it runs read-only`;
}

/** What a hand-installed instance owes of its writable-roots manifest. */
const HAND_MANIFEST_OWED: Record<
	Extract<HostUnitsState, { kind: 'hand_installed' }>['manifest'],
	string
> = {
	none: 'its drop-in names no writable-roots manifest and opens no ReadWritePaths= (this release\'s template would run it read-only at its next restart): write its drop-ins and its manifest as "host_units" prints them, then systemctl daemon-reload and a restart of the instance',
	predates_plan:
		'its writable-roots manifest carries no `planned` places: write it again as "host_units" prints it',
	current: '',
};

/**
 * A hand-installed instance (RDA-1047): what it owes, each part with the manual's remedy.
 * Never the re-render command — it reads an install record, and refuses this instance.
 */
function handInstalledDetail(state: Extract<HostUnitsState, { kind: 'hand_installed' }>): string {
	const owed = [
		state.templates.length === 0
			? ''
			: `the unit templates are not this release's render (${state.templates.join(', ')}): write its drop-ins and its manifest again as "host_units" prints them, then the templates — a template only once every other instance on the host has this release's drop-ins —, then systemctl daemon-reload and a restart of the instance`,
		HAND_MANIFEST_OWED[state.manifest],
		state.copies.length === 0
			? ''
			: `the web server serves root's copies of the media rules (${state.copies.join(', ')}), older than the rules this release generated: until they are written again it keeps serving the old gate. Copy this release's root-run scripts to /opt/dedalo/instances/${state.instance}/bin as "host_runtime" prints it, then run dedalo-media-rules.sh as "Changing the media access mode" prints it (docs/install/production.md)`,
	].filter((part) => part !== '');
	return `instance ${state.instance} was installed by hand and has no install record: no command renders its files again. Owed as root, from this release's Install by hand page (docs/install/manual_install.md) — ${owed.join('; ')}`;
}

/** One sentence per host-units state (the verdict's `detail`), by kind — a table, not a branch per kind. */
const HOST_UNITS_DETAIL: {
	[K in HostUnitsKind]: (state: Extract<HostUnitsState, { kind: K }>) => string;
} = {
	not_systemd: () => 'not a production systemd instance: no unit templates to compare',
	manifest_unreadable: (state) =>
		`the writable-roots manifest ${state.path} ${state.reason}: the templates could not be judged (the next boot refuses on it — re-render the units as root: ${unitsRefreshClause(UNNAMED_INSTANCE)})`,
	legacy: legacyHostUnitsDetail,
	hand_managed: handManagedDetail,
	hand_installed: handInstalledDetail,
	manifest_predates_plan: (state) =>
		`the host's systemd unit templates are this release's render, but the writable-roots manifest ${state.path} predates the plan's places (no \`planned\`): a start refused on a moved MEDIA_PATH, DEDALO_BACKUP_DIR or SERVER_UNIX_SOCKET could not name the value to put back — re-render the units as root (it rewrites the manifest from the install's plan), then restart the instance: ${unitsRefreshClauseOf(state.refresh)}`,
	media_rules_stale: (state) =>
		`the media gate the web server serves is a root-owned COPY of the engine's rules, and it is older than the rules this release generated (${state.copies.join(', ')}): the update ran as the service user and never writes /etc/nginx, /etc/apache2 or /etc/httpd — until root copies them again the web server keeps serving the old gate. Re-render as root (it copies the rules, validated, and reloads the web server): ${unitsRefreshClauseOf(state.refresh)}`,
	current: () => "the host's systemd unit templates are this release's render",
	differs: (state) =>
		`the host's systemd unit templates are not this release's render (${state.templates.join(', ')}): the update ran as the service user and never writes /etc/systemd — re-render them as root, then restart the instance: ${unitsRefreshClauseOf(state.refresh)}${SIBLING_LAW_CLAUSE}`,
};

function hostUnitsDetail(state: HostUnitsState): string {
	return (HOST_UNITS_DETAIL[state.kind] as (state: HostUnitsState) => string)(state);
}

/**
 * The host's systemd templates vs this release's render (C33). ALWAYS ok: the
 * run has no privilege to rewrite /etc/systemd and gains none; a difference is
 * an OFFER — the instance's own root re-render command, read from the writable-
 * roots manifest the drop-in names (host_units.ts), or derived on a pre-C32
 * instance (`legacy`: named from the running unit, else the host registry).
 * Hand-managed units (`hand_managed`) and an instance installed by hand
 * (`hand_installed`): guidance, no command — ok like `legacy`,
 * since the run cannot and does not touch them. Not a systemd instance: nothing
 * to judge, said so.
 */
/** The states whose detail carries the root re-render command as the verdict's OFFER (`legacy` only when named). */
const OFFERED_HOST_UNITS: ReadonlySet<HostUnitsKind> = new Set([
	'legacy',
	'differs',
	'manifest_predates_plan',
	'media_rules_stale',
]);

/** The host-units states that carry a notice (an offer or guidance for the operator). */
const NOTICE_HOST_UNITS_KINDS: ReadonlySet<HostUnitsKind> = new Set([
	...OFFERED_HOST_UNITS,
	'hand_managed',
	'hand_installed',
]);

/** The root re-render command to offer, if any: a command with the <i> placeholder is no command to run — said, never offered. */
function offeredRefresh(state: HostUnitsState): { offer: string } | Record<string, never> {
	if (!OFFERED_HOST_UNITS.has(state.kind)) return {};
	if (state.kind === 'legacy' && state.instance === null) return {};
	return { offer: (state as { refresh: string }).refresh };
}

const hostUnits: Predicate['check'] = async (_journal, reads) => {
	const state = await reads.hostUnits();
	return {
		ok: true,
		detail: hostUnitsDetail(state),
		...offeredRefresh(state),
		...(NOTICE_HOST_UNITS_KINDS.has(state.kind) ? { notice: true as const } : {}),
	};
};

/**
 * RCY-080, the second fence: a run that swapped code is VERIFIED only by its
 * target tree. The resume door already ends a run the previous tree resumes
 * (executor.ts endOnPreviousTree); this keeps any other path from verifying the
 * wrong tree. A run with no code phase (ontology-only) runs on the tree it found.
 */
const bootedIsTarget: Predicate['check'] = async (journal, reads) => {
	if (!journal.plan.some((entry) => entry.step.kind === 'code')) {
		return { ok: true, detail: 'no code phase: the run applies to the tree it started on' };
	}
	const booted = reads.bootedTree();
	return {
		ok: runsTargetTree(journal, booted),
		detail: `running ${booted.release} (digest ${booted.digest ?? 'none'}), target ${journal.to.release} (digest ${journal.to.digest ?? 'none'})`,
	};
};

/** The predicates VERIFIED requires, in report order. */
export const RUN_VERIFY_PREDICATES: readonly Predicate[] = [
	{ id: 'booted_is_target', check: bootedIsTarget },
	{ id: 'schema_clean', check: schemaClean },
	{ id: 'data_version', check: dataVersion },
	{ id: 'data_model', check: dataModel },
	{ id: 'host_units', check: hostUnits },
];

/** A predicate whose read threw is RED and `unread`, its sentence pointing at the log. */
function unreadable(id: string, thrown: unknown): Omit<PredicateVerdict, 'id'> {
	const detail = failureSentence(`post-verify ${id} could not be read`, thrown);
	return { ok: false, detail, unread: true };
}

/**
 * Run every predicate (a predicate that throws is not ok, its error the detail —
 * never a skipped one; executor.ts verifyCut tells it from a wrong value). VERIFIED iff all are ok.
 */
export async function verifyRun(
	journal: RunJournal,
	reads: VerifyReads = PRODUCTION_VERIFY_READS,
	predicates: readonly Predicate[] = RUN_VERIFY_PREDICATES,
): Promise<{ verified: boolean; verdicts: PredicateVerdict[] }> {
	const verdicts: PredicateVerdict[] = [];
	for (const { id, check } of predicates) {
		const verdict = await check(journal, reads).catch((thrown: unknown) => unreadable(id, thrown));
		verdicts.push({ id, ...verdict });
	}
	return { verified: verdicts.every((verdict) => verdict.ok), verdicts };
}
