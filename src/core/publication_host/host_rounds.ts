/**
 * HOST ROUNDS — what this process knows of the last `apply_rules` and the last `rollback_api` of
 * each publication host.
 *
 * Both wait on the publication host for longer than any browser request lives (agent_client.ts
 * AGENT_TIMEOUTS_MS: up to 12 min for the media include, 24 for the nginx map, 10 for a rollback).
 * So the action answers `running` after a bounded wait and the round goes on detached; its
 * outcome is kept here for the panel to read (`hosts[].rules_apply`, `hosts[].rollback`).
 *
 * One round of a kind per host at a time: a second one while it runs is `resource.conflict`.
 * A round belongs to the PAIRING it began under (same_pairing.ts): a name paired with another agent
 * meanwhile neither shows the old machine's round nor waits for it.
 * In memory only: a restart ends the round and forgets it (`null`, never a stale "running").
 */
import { toDedaloError, wireMessage } from '../errors/convert.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import type { PublicationHostRecord } from './registry.ts';
import { pairingKey } from './same_pairing.ts';
import { answerSentence } from './wire.ts';

export type HostRound =
	| { state: 'running'; at: string }
	/** `text`: the sentence the action answers with, or why it failed: a failure of the host's says its cause. */
	| { state: 'ok' | 'failed'; at: string; text: string };

const RUNNING_ALREADY = {
	apply_rules: 'media rules are already being applied',
	rollback_api: 'an API rollback is already running',
} as const;
export type HostRoundKind = keyof typeof RUNNING_ALREADY;

interface KeptRound {
	pairing: string;
	round: HostRound;
}

// Keyed on kind + registry host name, never request identity (module_state_tripwire allowlisted):
// at most one entry per kind and registered host, replaced by its next round, dropped with the host.
const rounds = new Map<string, KeptRound>();

const roundKey = (kind: HostRoundKind, name: string): string => `${kind} ${name}`;

/** The last round of this pairing in this process, or null when none ran since boot. */
export function hostRoundOf(kind: HostRoundKind, host: PublicationHostRecord): HostRound | null {
	const kept = rounds.get(roundKey(kind, host.name));
	return kept?.pairing === pairingKey(host) ? kept.round : null;
}

/** A host leaves the registry: what ran against it is nobody's. */
export function forgetHostRounds(name: string): void {
	for (const kind of Object.keys(RUNNING_ALREADY) as HostRoundKind[]) {
		rounds.delete(roundKey(kind, name));
	}
}

/** Runs one round against `host` and records how it ended. The rejection still reaches the caller. */
export async function runHostRound<T extends { msg?: string }>(
	kind: HostRoundKind,
	host: PublicationHostRecord,
	work: () => Promise<T>,
): Promise<T> {
	if (hostRoundOf(kind, host)?.state === 'running') {
		throw new DedaloError('resource.conflict', {
			message: `${RUNNING_ALREADY[kind]} on publication host '${host.name}'`,
		});
	}
	const key = roundKey(kind, host.name);
	const pairing = pairingKey(host);
	const mine: KeptRound = { pairing, round: { state: 'running', at: new Date().toISOString() } };
	rounds.set(key, mine);
	// a round started meanwhile under another pairing, or a removed host, is not this one's to describe
	const end = (state: 'ok' | 'failed', text: string): void => {
		if (rounds.get(key) !== mine) return;
		rounds.set(key, { pairing, round: { state, at: new Date().toISOString(), text } });
	};
	try {
		const answer = await work();
		end('ok', answer.msg ?? '');
		return answer;
	} catch (error) {
		end('failed', answerSentence(error) ?? wireMessage(toDedaloError(error)));
		throw error;
	}
}
