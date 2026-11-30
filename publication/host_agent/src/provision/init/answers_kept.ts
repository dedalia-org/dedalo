/**
 * AN ANSWER INIT REMEMBERS (C6 campaign, P-A7: "a second run on a correct host asks nothing") —
 * an OPTIONAL decision the operator answered "leave it as it is" was asked again by every later
 * run (the vhost logs: four times on one Debian host), so a re-run never ended "is right".
 *
 * WHAT IS KEPT HERE, FOR GOOD: only such an answer — an optional item, an option that resolves
 * `skip`. Never a by-hand one (the work is still to do), never a required decision. An answer that
 * makes init act is kept HERE never (once acted on, the host shows it: the item is right by
 * itself) — and, by owner decision 2026-11-30 ("Yes, keep them"), it IS kept for the window in
 * which the instance has not converged: a run that failed or stopped after its confirmation keeps
 * its acting, non-secret answers (typed confirmations included, each with a fingerprint of the
 * exact change answered) for the next run, which uses one only while its question is unchanged,
 * says each one it used, and forgets them all on convergence or `--abort`. That is
 * answers_pending.ts: its own file, its own rules; nothing of it is read here.
 *
 * WHERE: one record in init's journal per answer (item ANSWER_KEPT_ITEM, phase `done`, detail
 * `{ name: <item id>, outcome: <option id>, sha: <fingerprint> }` — keys of the journal's closed
 * grammar). The LAST record for an item is the one read.
 *
 * WHAT A KEPT ITEM STILL SHOWS (review 2c8d3d9bb9 F6): its COMMANDS. "Leave it" does not make
 * them wrong — a later failure sends the operator back here for them (pair.ts pairDeniedReason:
 * "the commands of the item host.fapolicyd_work (run provision init again to see them)"), and an
 * item that had dropped them answered that with nothing. They are printed under the item as
 * information; nothing is asked, and init runs none of them.
 *
 * WHEN IT STOPS HOLDING: the fingerprint is the decision as it was put — its title, facts,
 * commands and options. Anything the host shows differently (another log file, another reason)
 * is another decision: it is asked again. `--decide <id>=…` always asks init to decide again.
 *
 * A STATEMENT ABOUT THE HOST IS REMEMBERED TOO (review febefad040 F8) — a different kind of
 * answer, with its own record (ANSWER_STATED_ITEM): `--decide host.mariadb=elsewhere` says where
 * MariaDB is NOT (on this server, where discovery looks), which init cannot find out and must not
 * ask again. It was read from the command line of ONE run: a first run that stopped later (a
 * refusal, a failed step) was followed by a re-run without the flag, which stopped at "MariaDB is
 * not installed on this server" again. STATED_ANSWERS is the closed list of such answers; the
 * record is written when the answer is GIVEN (before anything else can fail), holds until another
 * `--decide` for that item replaces it, and is applied as if the flag were given.
 *
 * PURE, ZERO-DEPENDENCY (node:crypto).
 */
import { createHash } from 'node:crypto';
import type { Item, JournalRecord } from './types';

/** The journal item of a remembered answer (not a compared item: nothing on the host changes). */
export const ANSWER_KEPT_ITEM = 'answer.kept';

export interface KeptAnswer {
	readonly option: string;
	readonly fingerprint: string;
}

type Asked = Pick<Item, 'title' | 'facts' | 'commands' | 'options'>;

/** The decision as it was put to the operator, as one sha256. */
export function answerFingerprint(item: Asked): string {
	const put = [item.title, item.facts, item.commands, (item.options ?? []).map((row) => row.id)];
	return createHash('sha256').update(JSON.stringify(put)).digest('hex');
}

/** True for the one kind of answer that is remembered: "leave it" on an optional decision. */
export function isKeptAnswer(
	item: Pick<Item, 'list' | 'optional' | 'options'>,
	option: string,
): boolean {
	if (item.list !== 'decision' || !item.optional) return false;
	return item.options?.find((row) => row.id === option)?.resolves === 'skip';
}

/** What the journal remembers: the last record of each item, read back under the record's own shapes. */
export function keptAnswers(history: readonly JournalRecord[]): Map<string, KeptAnswer> {
	const kept = new Map<string, KeptAnswer>();
	for (const record of history) {
		if (record.item !== ANSWER_KEPT_ITEM || record.phase !== 'done') continue;
		const { name, outcome, sha } = record.detail as Record<string, unknown>;
		if (typeof name !== 'string' || typeof outcome !== 'string' || typeof sha !== 'string')
			continue;
		kept.set(name, { option: outcome, fingerprint: sha });
	}
	return kept;
}

/** The record's detail for one answer. */
export function keptAnswerDetail(
	item: Asked & Pick<Item, 'id'>,
	option: string,
): Record<string, unknown> {
	return { name: item.id, outcome: option, sha: answerFingerprint(item) };
}

/**
 * `item` as a later run shows it when its remembered answer still holds: already right, saying
 * whose answer it is and how to be asked again. Null when nothing is remembered for it, when the
 * decision is no longer the one that was answered, or when the answer is no longer one it offers.
 */
export function withKeptAnswer<T extends Item>(
	item: T,
	kept: ReadonlyMap<string, KeptAnswer>,
): T | null {
	const answer = kept.get(item.id);
	if (answer === undefined || !isKeptAnswer(item, answer.option)) return null;
	if (answer.fingerprint !== answerFingerprint(item)) return null;
	const label = item.options?.find((row) => row.id === answer.option)?.label ?? answer.option;
	const ids = (item.options ?? []).map((row) => row.id).join(' | ');
	return Object.freeze({
		...item,
		list: 'right',
		title: `${item.title}: left as it is`,
		facts: [
			...item.facts,
			`left as it is: "${label}" is what you answered in an earlier run, and nothing about it changed since. To decide again: --decide ${item.id}=<${ids}>`,
			...(item.commands.length === 0
				? []
				: [
						'the commands below are the ones that answer would have had you run: shown for reference, not asked, and init runs none of them',
					]),
		],
		commands: [...item.commands],
		options: undefined,
		defaultOption: undefined,
		blocking: false,
	}) as T;
}

/** The journal item of a remembered statement about the host. */
export const ANSWER_STATED_ITEM = 'answer.stated';

/** THE CLOSED LIST: item id → the one option of it that is a statement about the host (see the header). */
export const STATED_ANSWERS: ReadonlyMap<string, string> = new Map([['host.mariadb', 'elsewhere']]);

/** The statements that stand: per item, the LAST record — when it is the statement (another answer took it back). */
export function statedAnswers(history: readonly JournalRecord[]): Map<string, string> {
	const last = new Map<string, string>();
	for (const record of history) {
		if (record.item !== ANSWER_STATED_ITEM || record.phase !== 'done') continue;
		const { name, outcome } = record.detail as Record<string, unknown>;
		if (typeof name === 'string' && typeof outcome === 'string') last.set(name, outcome);
	}
	return new Map([...last].filter(([name, outcome]) => STATED_ANSWERS.get(name) === outcome));
}

/**
 * What this run's `--decide` answers change in what is remembered: the statement given and not
 * yet standing, or another answer for an item whose statement stands (it is taken back).
 */
export function statedAnswerRecords(
	history: readonly JournalRecord[],
	decide: ReadonlyMap<string, string>,
): { name: string; outcome: string }[] {
	const standing = statedAnswers(history);
	const records: { name: string; outcome: string }[] = [];
	for (const [name, statement] of STATED_ANSWERS) {
		const given = decide.get(name);
		if (given === undefined) continue;
		const stands = standing.get(name) === statement;
		if ((given === statement) !== stands) records.push({ name, outcome: given });
	}
	return records;
}
