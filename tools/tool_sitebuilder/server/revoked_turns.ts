/**
 * THE AGENT TURNS OF AN ACCOUNT WHOSE ACCESS WAS REVOKED ARE STOPPED (RDA-915) — this
 * tool's `onAccountRevoked` hook (src/core/tools/module.ts).
 *
 * A turn runs in the site-builder daemon, which knows no account: it goes on writing the
 * site's workspace, on the installation's model credentials, after its owner lost their
 * access. The ownership ledger (session_owner.ts) says which sessions are the account's, the
 * daemon says which of them is at work, and each of those is told to stop through the same
 * route as the tool's own Stop button. What the agent wrote before that stays, as after Stop.
 *
 * OWNER, NOT AUTHOR: a turn a global administrator started inside somebody else's session
 * belongs to that session's owner, and stops with that one.
 *
 * A failure THROWS (after every site was tried): the revocation reports `failed: true`.
 */

import { DedaloError } from '../../../src/core/errors/index.ts';
import { type Actor, daemonJson, isConfigured } from './daemon_client.ts';
import { ownedSessionsBySite } from './session_owner.ts';
import { siteBuilderFailure } from './wire.ts';

/**
 * A turn being started is already `running` for the list and has no process to stop yet, so
 * the daemon answers `not_running`: it is looked at again, this often and this far apart.
 */
const LOOKS = 10;
const LOOK_AGAIN_MS = 300;

/** Stop every running agent turn of the account's own sessions; how many it was. */
export async function stopTurnsOfAccount(userId: number): Promise<number> {
	if (!isConfigured()) return 0;
	const actor: Actor = { user_id: userId, username: 'account_revocation' };
	const sites = [...(await ownedSessionsBySite(userId))];
	const outcomes = await Promise.allSettled(
		sites.map(([slug, owned]) => stopTurnsOnSite(slug, owned, actor)),
	);
	let stopped = 0;
	for (const outcome of outcomes) {
		if (outcome.status === 'rejected') throw outcome.reason;
		stopped += outcome.value;
	}
	return stopped;
}

async function stopTurnsOnSite(
	slug: string,
	owned: ReadonlySet<string>,
	actor: Actor,
): Promise<number> {
	const asked = new Map<string, StopAnswer>();
	for (let look = 0; look < LOOKS; look += 1) {
		const running = await runningSessions(slug, actor);
		const mine = running.filter((id) => owned.has(id) && asked.get(id) !== 'stopped');
		for (const id of mine) {
			if (asked.get(id) !== 'unanswered') asked.set(id, await stopTurn(id, actor));
		}
		if (mine.every((id) => asked.get(id) === 'stopped')) return countStopped(asked);
		await Bun.sleep(LOOK_AGAIN_MS);
	}
	throw siteBuilderFailure(
		'site_builder.failed',
		'A running agent turn of a revoked account could not be stopped.',
	);
}

/** The ids of the sessions at work on one site; none when the daemon no longer has the site. */
async function runningSessions(slug: string, actor: Actor): Promise<string[]> {
	const answer = await daemonJson('GET', `/v1/sites/${slug}/sessions`, actor).catch(
		(error: unknown) => {
			if (!isGone(error)) throw error;
			// swallow:probe 404 is the daemon saying the site is gone, so nothing runs there
			return null;
		},
	);
	if (answer === null) return [];
	const entries = (answer as { data?: unknown }).data;
	if (!Array.isArray(entries)) {
		throw siteBuilderFailure(
			'site_builder.failed',
			'The site builder returned an unrecognized session list.',
		);
	}
	return entries
		.filter((entry) => entry?.state === 'running')
		.map((entry) => String(entry?.session_id ?? ''));
}

function isGone(error: unknown): boolean {
	return error instanceof DedaloError && error.coordinates?.status === 404;
}

/**
 * `unanswered`: the daemon answers a stop once the run has ended, which can take longer than
 * this side waits. It was asked, so it is not asked again: the list says when it is over.
 * `not_running`: the daemon found no turn to stop (it ended, or is starting).
 */
type StopAnswer = 'stopped' | 'unanswered' | 'not_running';

function countStopped(asked: ReadonlyMap<string, StopAnswer>): number {
	return [...asked.values()].filter((answer) => answer !== 'not_running').length;
}

async function stopTurn(sessionId: string, actor: Actor): Promise<StopAnswer> {
	try {
		await daemonJson('POST', `/v1/sessions/${encodeURIComponent(sessionId)}/stop`, actor);
		return 'stopped';
	} catch (error) {
		// swallow:probe two answers positively identified by their code; any other is thrown
		if (hasCode(error, 'site_builder.not_running')) return 'not_running';
		if (hasCode(error, 'site_builder.outcome_unknown')) return 'unanswered';
		throw error;
	}
}

function hasCode(error: unknown, code: string): boolean {
	return error instanceof DedaloError && error.code === code;
}
