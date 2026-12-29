/**
 * THE PAIR COMMAND AS THIS WORK SYSTEM KNOWS ITSELF (C5 S2 F10, 2026-11-29). The panel's
 * "no host is paired" note, the widget's unknown-host refusal and the re-pair log lines used to
 * print `sudo -u <engine user> bun run dedalo:pair-publication-host`: pasted as it is, the shell
 * reads `<engine user>` as a redirection, and a bare `bun` is "command not found" once sudo has
 * reset PATH — while the process printing it knows the account it runs as, the Bun it runs on
 * and the checkout it runs from. They are filled in here, the way the CLI's own messages spell
 * the command (scripts/publication_host_pair.ts pairInvocation): from the checkout, through
 * sudo as the account that runs Dédalo (never root: the CLI refuses any uid that does not own
 * the private directory), with the running Bun named in full.
 *
 * A uid with no name (a container's bare uid) is sudo's `'#<uid>'` — never a placeholder.
 * Gate: test/unit/publication_host_door_tripwire.test.ts.
 */

import { userInfo } from 'node:os';
import { projectRoot } from '../../config/env.ts';
import { shellWord } from './one_machine_steps.ts';

/** The package script the operator runs (package.json `scripts`). */
export const PAIR_SCRIPT_NAME = 'dedalo:pair-publication-host';

export interface PairCommandFacts {
	/** The checkout / release tree this engine runs from. */
	root: string;
	/** The Bun running this engine, by its full path. */
	bun: string;
	/** The account that runs Dédalo; null for a uid with no name. */
	user: string | null;
	uid: number;
}

/** This process's own facts. */
export function ownPairFacts(): PairCommandFacts {
	let user: string | null = null;
	try {
		const name = userInfo().username;
		user = name === '' ? null : name;
	} catch {
		// a uid with no passwd entry: sudo takes '#<uid>'
	}
	return { root: projectRoot, bun: process.execPath, user, uid: process.getuid?.() ?? -1 };
}

/** `cd <root> && sudo -u <account> <bun> run dedalo:pair-publication-host`, every word shell-safe. */
export function pairCommand(facts: PairCommandFacts = ownPairFacts()): string {
	const who = facts.user === null ? `'#${facts.uid}'` : shellWord(facts.user);
	return `cd ${shellWord(facts.root)} && sudo -u ${who} ${shellWord(facts.bun)} run ${PAIR_SCRIPT_NAME}`;
}
