/**
 * THE FIVE STEPS a one-machine publication host is installed with (spec §9.14; owner decision
 * 2026-12-29) — each ONE command the operator copies on its own, with every value this engine
 * knows already in it: the draft, the archive of the running version and the server it is on.
 *
 *   become_root   an interactive root shell; the rest is typed in it
 *   save_draft    the draft, as a file only root can write (the agent's install.sh refuses any other)
 *   download      the release archive and the `.sha256` published beside it
 *   check         the digest is compared, and only then install.sh is taken OUT OF THAT ARCHIVE
 *   install       the installer's --publication-host verb, on that archive and that digest
 *
 * WHAT STAYS FROM RCX-078: root runs nothing from this server's Dédalo tree. The bootstrap comes
 * out of the downloaded archive after its check, never from the instance folder, which the service
 * account can rewrite; the sha256 is read from the code server, never handed over by this engine.
 *
 * WHAT CHANGED (it amends RCX-078's "the engine fills in neither URL nor SHA"): the URL is filled
 * in. The engine already writes every line root pastes, so a blank URL withheld nothing from a
 * compromised one, and left the operator to find a value only Dédalo knows. A server that is not
 * an official one is named (`archive.official`), so an edited CODE_SERVERS does not pass unseen.
 *
 * No step holds a comment, and none depends on a shell variable of another: a terminal reopened
 * between two steps loses nothing. Pure.
 */

import { ONE_MACHINE_INSTALLER } from '../../config/units_refresh_command.ts';
import type { RunningReleaseSource } from '../update/running_release_source.ts';

/** The install.sh of a release archive (code_build.ts `--prefix=dedalo_code/`). */
const ARCHIVE_INSTALLER = 'dedalo_code/install.sh';

type OneMachineStepId = 'become_root' | 'save_draft' | 'download' | 'check' | 'install';

/** One step: its id (the client words it) and the exact text its Copy button copies. */
export interface OneMachineStep {
	id: OneMachineStepId;
	command: string;
}

/** A word the shell reads back unchanged: bare when it is plainly safe, else single-quoted. */
export function shellWord(value: string): string {
	if (/^[A-Za-z0-9_@%+=:,./-]+$/.test(value)) return value;
	return `'${value.replace(/'/g, `'\\''`)}'`;
}

/** Where root keeps the downloaded archive: beside the draft, under the name it is published by. */
export function archivePathOf(version: string): string {
	return `/root/${version}.zip`;
}

/**
 * The steps, or null when no configured server publishes the running version: a download that
 * would fail is never shown. `saveDraft` and `install` are the caller's (drafts.ts), whose draft
 * they carry.
 */
export function oneMachineSteps(
	release: RunningReleaseSource,
	saveDraft: string,
	install: string,
): OneMachineStep[] | null {
	if (release.archive === null) return null;
	const file = `${release.version}.zip`;
	const url = release.archive.url;
	return [
		{ id: 'become_root', command: 'sudo -i' },
		{ id: 'save_draft', command: saveDraft },
		{
			id: 'download',
			command: `cd /root && curl -fO --proto =https ${shellWord(url)} && curl -fO --proto =https ${shellWord(`${url}.sha256`)}`,
		},
		{
			id: 'check',
			// C locale: the verdict the operator looks for is `OK`, never its translation. The
			// installer appears only whole: an earlier one goes first, a failed unzip leaves none.
			command: `cd /root && rm -f ${ONE_MACHINE_INSTALLER} && LC_ALL=C sha256sum -c ${file}.sha256 && unzip -p ${file} ${ARCHIVE_INSTALLER} > ${ONE_MACHINE_INSTALLER}.part && mv ${ONE_MACHINE_INSTALLER}.part ${ONE_MACHINE_INSTALLER}`,
		},
		{ id: 'install', command: install },
	];
}
