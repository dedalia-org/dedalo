/**
 * WHAT INIT REMEMBERS OF A DRAFT (clarity plan P1) — the draft-only keys the final
 * declaration cannot hold: `work` (the work system this instance pairs with, one machine),
 * `databases` (the names of the MariaDB databases the public APIs read) and `entity` (the work
 * system's entity name, API v1's API_ENTITY). The first run reads them
 * from `--draft`; a re-run has no draft (the declaration is the draft), so without this it lost
 * both: it printed the pairing command with `<work checkout>`, `<engine user>` and a placeholder
 * for the pinned Bun (measured: C5 Ubuntu 24.04 F7, Debian 13 F8), and asked for the database
 * names again.
 *
 * WHERE: one record in init's journal (`<INIT_BASE>/<instance>/journal.jsonl`: root only, 0600,
 * already read on every run) — item DRAFT_KEPT_ITEM, phase `done`, detail = the blocks as flat keys (keptDetail). The LAST
 * such record is what is remembered; a `--draft` run that carries neither block writes an empty
 * one (the operator took them out). Never a secret: paths, an account name, database names.
 *
 * READ BACK UNDER THE DRAFT'S OWN GRAMMARS (draftWorkProblem, databaseNamesProblem): a record that
 * fails them is ignored, never trusted because root wrote it.
 *
 * PURE, ZERO-DEPENDENCY.
 */
import { databaseNamesProblem } from './api_config';
import type { DraftDatabases, DraftDeclaration, DraftKept, DraftWork } from './draft';
import { draftEntityProblem, draftWorkProblem } from './draft';
import type { JournalRecord } from './types';

/** The journal item of the remembered blocks (not a compared item: nothing on the host changes). */
export const DRAFT_KEPT_ITEM = 'draft.kept';

/** The blocks a draft carries that the declaration cannot hold. */
export function keptOf(draft: Pick<DraftDeclaration, 'work' | 'databases' | 'entity'>): DraftKept {
	return {
		...(draft.work === undefined ? {} : { work: draft.work }),
		...(draft.databases === undefined ? {} : { databases: draft.databases }),
		...(draft.entity === undefined ? {} : { entity: draft.entity }),
	};
}

/**
 * The record's detail: flat keys of the journal's closed grammar (journal_format.ts DETAIL_KEYS —
 * paths, words, a list of words; the journal takes no nested value).
 */
export function keptDetail(kept: DraftKept): Record<string, unknown> {
	const { work, databases } = kept;
	return {
		...(work === undefined
			? {}
			: { workCheckout: work.checkout, workUser: work.user, workBun: work.bun }),
		...(work?.private_dir === undefined ? {} : { workPrivateDir: work.private_dir }),
		...(databases?.v2 === undefined ? {} : { databasesV2: [...databases.v2] }),
		...(databases?.v1 === undefined ? {} : { databaseV1: databases.v1 }),
		...(kept.entity === undefined ? {} : { apiEntity: kept.entity }),
	};
}

const optionalText = (value: unknown): value is string | undefined =>
	value === undefined || typeof value === 'string';

function workOf(detail: Readonly<Record<string, unknown>>): DraftWork | undefined {
	const {
		workCheckout: checkout,
		workUser: user,
		workBun: bun,
		workPrivateDir: private_dir,
	} = detail;
	if (
		typeof checkout !== 'string' ||
		typeof user !== 'string' ||
		typeof bun !== 'string' ||
		!optionalText(private_dir)
	)
		return undefined;
	const work: DraftWork = {
		checkout,
		user,
		bun,
		...(private_dir === undefined ? {} : { private_dir }),
	};
	return draftWorkProblem(work) === null ? work : undefined;
}

function databasesOf(detail: Readonly<Record<string, unknown>>): DraftDatabases | undefined {
	const block = { v2: detail.databasesV2, v1: detail.databaseV1 };
	if (databaseNamesProblem(block) !== null) return undefined;
	const { v2, v1 } = block as { v2?: string[]; v1?: string };
	return { ...(v2 === undefined ? {} : { v2: [...v2] }), ...(v1 === undefined ? {} : { v1 }) };
}

/** What the journal remembers: the last DRAFT_KEPT_ITEM record, each block re-judged. */
export function lastKept(history: readonly JournalRecord[]): DraftKept {
	const record = history
		.filter((row) => row.item === DRAFT_KEPT_ITEM && row.phase === 'done')
		.at(-1);
	if (record === undefined) return {};
	const work = workOf(record.detail);
	const databases = databasesOf(record.detail);
	const entity = record.detail.apiEntity;
	return {
		...(work === undefined ? {} : { work }),
		...(databases === undefined ? {} : { databases }),
		...(draftEntityProblem(entity) === null ? { entity: entity as string } : {}),
	};
}

/** The same blocks? (Key order never matters: the record is written from keptOf.) */
export function sameKept(a: DraftKept, b: DraftKept): boolean {
	const canonical = (kept: DraftKept): string =>
		JSON.stringify([
			kept.work === undefined
				? null
				: [kept.work.checkout, kept.work.user, kept.work.bun, kept.work.private_dir ?? null],
			kept.databases === undefined ? null : [kept.databases.v2 ?? null, kept.databases.v1 ?? null],
			kept.entity ?? null,
		]);
	return canonical(a) === canonical(b);
}

/**
 * The declaration AS A DRAFT on a re-run without `--draft`: with the remembered blocks. `work`
 * only beside a socket listener (the block names the work system on THIS machine: draft_schema.ts
 * refuses it beside TLS); a block the declaration-as-draft already holds is never replaced.
 */
export function withKept<
	T extends Pick<DraftDeclaration, 'listen' | 'work' | 'databases' | 'entity'>,
>(draft: T, kept: DraftKept): T {
	const work = draft.work ?? (draft.listen?.kind === 'tls' ? undefined : kept.work);
	const databases = draft.databases ?? kept.databases;
	const entity = draft.entity ?? kept.entity;
	return {
		...draft,
		...(work === undefined ? {} : { work }),
		...(databases === undefined ? {} : { databases }),
		...(entity === undefined ? {} : { entity }),
	};
}
