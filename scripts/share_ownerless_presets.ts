/**
 * ============================================================================
 * SHARE OWNERLESS PRESETS — one-time ops command for installs upgraded to v7
 * BEFORE the preset ownership rule (owner ruling 2026-12-13).
 * ============================================================================
 *
 * WHY
 * A preset section is dd623 or any section whose REAL section is dd623 (saved
 * searches dd623, export presets dd1781, layout-map presets dd1244, layout
 * templates dd25; security/permissions.ts isPresetSection). Its rows are
 * owner-bound: read = owner / creator OR public (dd640 = yes), write = owner
 * (WC-2026-12-13-search-preset-ownership). An OWNERLESS row (no dd654 owner)
 * is public ONLY through dd640. Before the rule these sections lived in a
 * public list table and every row was readable by every user, so an ownerless
 * row was in fact shared. Without this command the rule silently hides those
 * rows from everyone but their creator and the global admins.
 *
 * THE RULE THIS COMMAND APPLIES (the same rule the v6→v7 upgrade applies to
 * PHP-era data; this command is for installs that upgraded before it):
 *
 *   for every row of every preset section EXCEPT dd655
 *     whose dd654 (owner) holds no locator
 *     and whose dd640 (public) is not already yes (dd64/1)
 *   → set dd640 = yes (one locator to dd64/1).
 *
 * NOT ownerless: a print template (dd25) saved before the Print tool wrote dd654.
 * Its owner is named INSIDE its layout blob (dd625 `owner_user_id`), and the tool
 * offered it to nobody else (`visibility` other than 'public'): it is PRIVATE and
 * is never shared here (owner ruling on RDA-1337). Its author shares it with the
 * tool's own Public control.
 *
 * An ownerless row whose dd640 says NO is set to yes too: before the rule that
 * flag hid nothing (every row was readable), so yes is what the row WAS. The
 * dry-run lists those rows apart, so an operator sees them before --apply.
 *
 * dd655 is EXCLUDED by rule, not by oversight: it is each user's transient
 * EDITING copy of a search, owner-only with no public arm (its dd640 is copied
 * from the preset it was loaded from, not a decision to share the working
 * search). The section set comes from the engine's own predicates
 * (isPresetSection + presetPublicReadArm), never a hand list, so a future
 * dd623 virtual is covered.
 *
 * HOW IT WRITES
 * Every share goes through the engine's write path, saveComponentData (one Time
 * Machine row per share, attributed to the MANDATORY --user, which must be a
 * global admin — the only principal the rule lets write an ownerless row). The
 * dd197/dd201 modified stamp is NOT written: a mechanical sweep is not an edit
 * (save_component.ts skipModifiedStamp).
 * The scan is a PLAN, never an authority to write: each row is re-read under
 * its row lock (readMatrixKeyForUpdate, FOR NO KEY UPDATE) in the same
 * transaction as its save, and a row that gained an owner or the yes flag
 * since the scan is SKIPPED and reported ("changed"). After --apply the plan
 * re-runs; anything still planned is a failure (exit 1).
 *
 * IDEMPOTENT: a second run plans nothing.
 * NOT A MIGRATION: no data rung, no migration class (owner ruling 2026-12-13).
 * Gate: test/unit/share_ownerless_presets_native.test.ts.
 *
 * USAGE (dry-run is the default):
 *
 *     bun scripts/share_ownerless_presets.ts --user -1
 *     bun scripts/share_ownerless_presets.ts --user -1 --apply
 */

// Side-effect: registers the component-model lookup the ontology resolver
// requires (standalone scripts must do what the server entrypoint does).
import '../src/core/components/registry.ts';
import { searchDdOntology } from '../src/core/db/dd_ontology.ts';
import { readMatrixKeyForUpdate } from '../src/core/db/matrix_write.ts';
import { sql, withTransaction } from '../src/core/db/postgres.ts';
import { SI_NO_YES, YES_NO_SECTION } from '../src/core/ontology/ontology_tipos.ts';
import { getMatrixTableFromTipo } from '../src/core/ontology/resolver.ts';
import {
	isPresetSection,
	PRESET_OWNER_COMPONENT,
	PRESET_PUBLIC_COMPONENT,
	presetPublicReadArm,
	resolvePrincipal,
} from '../src/core/security/permissions.ts';
import { registerCliWriteHooks } from './lib/cli_write_hooks.ts';

/** One ownerless row the command would share. */
export interface ShareCandidate {
	sectionTipo: string;
	table: string;
	sectionId: number;
	/** What dd640 holds now: nothing, an explicit no, or something else. */
	publicFlag: 'absent' | 'no' | 'other';
}

/** How one planned share ended. */
export type ShareOutcome = 'shared' | 'changed' | 'gone';

/** The yes locator dd640 receives. */
const PUBLIC_YES = {
	type: 'dd151',
	section_id: SI_NO_YES,
	section_tipo: YES_NO_SECTION,
	from_component_tipo: PRESET_PUBLIC_COMPONENT,
};

/** Does a dd654 value name no owner (absent, not an array, or empty)? */
export function isOwnerless(owner: unknown): boolean {
	return !Array.isArray(owner) || owner.length === 0;
}

/** Does a dd640 value already say yes (a locator to dd64/1)? */
export function holdsPublicYes(flag: unknown): boolean {
	if (!Array.isArray(flag)) return false;
	return flag.some((locator) => isYesLocator(locator));
}

/** dd625 — the configuration blob of a preset (component_json, `misc` column). */
const PRESET_BLOB_COMPONENT = 'dd625';

/** Does a dd625 value hold a print layout that names its owner and was never shared? */
function isPrivateTemplate(blob: unknown): boolean {
	if (!Array.isArray(blob)) return false;
	return blob.some((entry) => {
		const layout = (entry?.value ?? {}) as Record<string, unknown>;
		return Boolean(layout.owner_user_id) && layout.visibility !== 'public';
	});
}

function isYesLocator(locator: unknown): boolean {
	if (typeof locator !== 'object' || locator === null) return false;
	const { section_tipo: sectionTipo, section_id: sectionId } = locator as Record<string, unknown>;
	return sectionTipo === YES_NO_SECTION && Number(sectionId) === SI_NO_YES;
}

/** What an existing, not-yes dd640 holds, for the dry-run listing. */
function publicFlagOf(flag: unknown): ShareCandidate['publicFlag'] {
	if (!Array.isArray(flag) || flag.length === 0) return 'absent';
	const noOnly = flag.every((locator) => {
		const { section_tipo: sectionTipo } = (locator ?? {}) as Record<string, unknown>;
		return sectionTipo === YES_NO_SECTION;
	});
	return noOnly ? 'no' : 'other';
}

/** THE RULE for one row, asked by the scan and again under the row lock. */
function isShareable(row: { owner: unknown; flag: unknown; blob: unknown }): boolean {
	return isOwnerless(row.owner) && !holdsPublicYes(row.flag) && !isPrivateTemplate(row.blob);
}

/**
 * The sections the rule covers: every preset section (dd623 or a section whose
 * real section is dd623) whose public arm admits reads — every one but dd655.
 */
export async function shareSections(): Promise<string[]> {
	const out: string[] = [];
	for (const tipo of await searchDdOntology({ model: 'section' }, true)) {
		if ((await isPresetSection(tipo)) && presetPublicReadArm(tipo)) out.push(tipo);
	}
	return out;
}

/** THE PLAN: every ownerless, not-yet-public row of the covered sections. */
export async function planOwnerlessShares(): Promise<ShareCandidate[]> {
	const plan: ShareCandidate[] = [];
	for (const sectionTipo of await shareSections()) {
		const table = await getMatrixTableFromTipo(sectionTipo);
		if (table === null) continue;
		const rows = (await sql.unsafe(
			`SELECT section_id, relation->$2 AS owner, relation->$3 AS flag, misc->$4 AS blob
			   FROM "${table}" WHERE section_tipo = $1 ORDER BY section_id`,
			[sectionTipo, PRESET_OWNER_COMPONENT, PRESET_PUBLIC_COMPONENT, PRESET_BLOB_COMPONENT],
		)) as { section_id: number; owner: unknown; flag: unknown; blob: unknown }[];
		for (const row of rows) {
			if (!isShareable(row)) continue;
			plan.push({
				sectionTipo,
				table,
				sectionId: Number(row.section_id),
				publicFlag: publicFlagOf(row.flag),
			});
		}
	}
	return plan;
}

/**
 * APPLY the plan as `userId` (a global admin, or this throws before any
 * write). Each row: re-read under its row lock, re-judged, saved through
 * saveComponentData in the same transaction. Returns each row's outcome.
 */
export async function applyOwnerlessShares(
	plan: readonly ShareCandidate[],
	userId: number,
): Promise<Map<ShareCandidate, ShareOutcome>> {
	const principal = await resolvePrincipal(userId);
	if (!principal.isGlobalAdmin) {
		throw new Error(
			`--user ${userId} is not a global admin: only a global admin may write an ownerless preset`,
		);
	}
	const { saveComponentData } = await import('../src/core/section/record/save_component.ts');
	const outcomes = new Map<ShareCandidate, ShareOutcome>();
	for (const candidate of plan) {
		outcomes.set(
			candidate,
			await withTransaction(() => shareOne(candidate, userId, saveComponentData)),
		);
	}
	return outcomes;
}

type SaveFn = typeof import('../src/core/section/record/save_component.ts')['saveComponentData'];

/** One row, inside its transaction: locked re-judgement, then the save. */
async function shareOne(
	candidate: ShareCandidate,
	userId: number,
	save: SaveFn,
): Promise<ShareOutcome> {
	const { table, sectionTipo, sectionId } = candidate;
	const locked = (column: 'relation' | 'misc', key: string) =>
		readMatrixKeyForUpdate(table, sectionTipo, sectionId, column, key);
	const owner = await locked('relation', PRESET_OWNER_COMPONENT);
	if (owner === null) return 'gone';
	const flag = await locked('relation', PRESET_PUBLIC_COMPONENT);
	const blob = await locked('misc', PRESET_BLOB_COMPONENT);
	if (!isShareable({ owner, flag, blob })) return 'changed';
	const outcome = await save({
		componentTipo: PRESET_PUBLIC_COMPONENT,
		sectionTipo,
		sectionId,
		lang: 'lg-nolan',
		changedData: [{ action: 'set_data', id: null, value: [PUBLIC_YES] }],
		userId,
		skipModifiedStamp: true,
	} as never);
	if (!outcome.ok) {
		throw new Error(`share FAILED at ${sectionTipo}/${sectionId}: ${outcome.message}`);
	}
	return 'shared';
}

/** The `--user` value, mandatory: a falsified actor on a sweep is worse than a refusal. */
function userArg(argv: readonly string[]): number {
	const at = argv.indexOf('--user');
	const value = at >= 0 ? Number(argv[at + 1]) : Number.NaN;
	if (!Number.isSafeInteger(value)) {
		throw new Error('--user <section_id of a global admin> is mandatory (e.g. --user -1 for root)');
	}
	return value;
}

function printPlan(plan: readonly ShareCandidate[]): void {
	for (const c of plan) {
		const note = c.publicFlag === 'absent' ? '' : `  (dd640 holds ${c.publicFlag}: overridden)`;
		console.log(`  ${c.sectionTipo}/${c.sectionId}${note}`);
	}
	console.log(`${plan.length} ownerless preset row(s) to share`);
}

async function main(argv: readonly string[]): Promise<number> {
	const userId = userArg(argv);
	const plan = await planOwnerlessShares();
	printPlan(plan);
	if (!argv.includes('--apply')) {
		console.log('dry-run: nothing written. Re-run with --apply to share them.');
		return 0;
	}
	await registerCliWriteHooks();
	const outcomes = await applyOwnerlessShares(plan, userId);
	for (const [c, outcome] of outcomes)
		if (outcome !== 'shared') console.log(`  ${c.sectionTipo}/${c.sectionId}: ${outcome}`);
	const shared = [...outcomes.values()].filter((outcome) => outcome === 'shared').length;
	console.log(`${shared} shared`);
	const left = await planOwnerlessShares();
	if (left.length > 0) {
		printPlan(left);
		console.error('NOT DONE: rows above are still ownerless and not public');
		return 1;
	}
	return 0;
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
