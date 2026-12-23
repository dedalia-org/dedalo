/**
 * THE APPLY-RULES ROUND — what this process knows of the last `apply_rules` of each host.
 *
 * An apply waits on root's oneshots on the publication host (agent_client.ts AGENT_TIMEOUTS_MS:
 * up to 12 min for the include, 24 for the nginx map), longer than any browser request lives.
 * So the action answers `running` after a bounded wait and the round goes on detached; its
 * outcome is kept here for the panel to read (`hosts[].rules_apply`).
 *
 * One round per host at a time: a second apply while one runs is `resource.conflict`.
 * In memory only: a restart ends the round and forgets it (`null`, never a stale "running").
 */
import { toDedaloError, wireMessage } from '../errors/convert.ts';
import { DedaloError } from '../errors/dedalo_error.ts';

export type RulesRound =
	| { state: 'running'; at: string }
	/** `text`: the sentence the action answers with, or the refusal's public one. */
	| { state: 'ok' | 'failed'; at: string; text: string };

// Keyed on the registry host name, never request identity (module_state_tripwire allowlisted):
// at most one entry per registered host, replaced by its next apply, dropped with the host.
const rounds = new Map<string, RulesRound>();

/** The host's last round in this process, or null when none ran since boot. */
export function rulesRoundOf(host: string): RulesRound | null {
	return rounds.get(host) ?? null;
}

/** A host leaves the registry: another one paired under its name starts with no round. */
export function forgetRulesRound(host: string): void {
	rounds.delete(host);
}

/** Runs one apply for `host` and records how it ended. The rejection still reaches the caller. */
export async function runRulesRound<T extends { msg?: string }>(
	host: string,
	apply: () => Promise<T>,
): Promise<T> {
	if (rounds.get(host)?.state === 'running') {
		throw new DedaloError('resource.conflict', {
			message: `media rules are already being applied on publication host '${host}'`,
		});
	}
	const mine: RulesRound = { state: 'running', at: new Date().toISOString() };
	rounds.set(host, mine);
	// a host removed (or re-paired under the name) meanwhile is no longer this round's to describe
	const end = (state: 'ok' | 'failed', text: string): void => {
		if (rounds.get(host) === mine) rounds.set(host, { state, at: new Date().toISOString(), text });
	};
	try {
		const answer = await apply();
		end('ok', answer.msg ?? '');
		return answer;
	} catch (error) {
		end('failed', wireMessage(toDedaloError(error)));
		throw error;
	}
}
