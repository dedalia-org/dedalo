/**
 * THE COMMAND THAT CHANGES A LINK'S OWN OWNER, PROVED ON THIS HOST BEFORE ROOT USES IT.
 *
 * Root re-owns entries in trees that belong to other accounts (a restored workspace, an earlier
 * agent identity) and relies on `chown -h`: a link gives ITSELF a new owner, never its target.
 * Ubuntu 26.04 first shipped a `chown` (uutils 0.8.0) that breaks it for a link to a DIRECTORY: it
 * re-owns the target. An agent could then plant a link to a folder outside its site and have root
 * hand that folder over. Ubuntu's update of the package cures it, and the GNU command is installed
 * beside it as `gnuchown`; a version table would age, so what the command DOES decides.
 *
 * ONE DOOR: `hostIo()` (apply.ts) runs every `chown` of the provisioner with the name proved here,
 * the ones inside a `find … -execdir` included.
 */

import { spawnSync } from 'node:child_process';
import { lstatSync, mkdirSync, mkdtempSync, rmSync, statSync, symlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

const COMMANDS = ['chown', 'gnuchown'] as const;
/** An account number no scratch folder of root's has. */
const OTHER = 65534;

/** Who the two entries belong to after `<command> -h <OTHER> <link to a directory>`; null = it did not run. */
export type LinkOwnerTrial = (
	command: string,
) => { readonly link: number; readonly target: number } | null;

/** A folder only root can enter, with a link to a directory in it. */
function trialAsRoot(command: string): ReturnType<LinkOwnerTrial> {
	const scratch = mkdtempSync(join(tmpdir(), 'dedalo-chown-'));
	try {
		const target = join(scratch, 'target');
		const link = join(scratch, 'link');
		mkdirSync(target);
		symlinkSync('target', link);
		const run = spawnSync(command, ['-h', `${OTHER}:${OTHER}`, './link'], {
			cwd: scratch,
			encoding: 'utf8',
		});
		return run.status === 0 ? { link: lstatSync(link).uid, target: statSync(target).uid } : null;
	} finally {
		rmSync(scratch, { recursive: true, force: true });
	}
}

/** The first command that re-owns the link and leaves its target alone. Throws when this host has none. */
export function linkOwnerCommand(trial: LinkOwnerTrial = trialAsRoot): string {
	const proved = COMMANDS.find((command) => {
		const after = trial(command);
		return after !== null && after.link === OTHER && after.target !== OTHER;
	});
	if (proved !== undefined) return proved;
	throw new Error(
		`this system's 'chown -h' does not change the owner of a link alone: it follows the link, and root could re-own a folder outside a site. ` +
			`Update the system's core commands (on Ubuntu 26.04: sudo apt-get update && sudo apt-get install --only-upgrade rust-coreutils) and run this again`,
	);
}

/** `argv` with the proved command in every place that RUNS chown: the command itself, or a find action's. */
export function withLinkOwnerCommand(
	argv: readonly string[],
	command: () => string,
): readonly string[] {
	const runs = (word: string, index: number) =>
		word === 'chown' && (index === 0 || /^-exec(dir)?$/.test(argv[index - 1] ?? ''));
	return argv.some(runs) ? argv.map((word, index) => (runs(word, index) ? command() : word)) : argv;
}
