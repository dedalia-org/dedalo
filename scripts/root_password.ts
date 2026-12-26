/**
 * ROOT_PASSWORD (CLI) — reset the root account's password, or only end its open
 * sessions, from the server's shell (S07-Q6 + TODO-076, owner ruling 2026-11-27 —
 * WC-2026-11-27-root-account-operator).
 *
 * The application never writes root's password (every door refuses it; root's own
 * form shows it read-only). Shell access to the server is the authority that does.
 *
 * USAGE
 *   bun run root:password                  # asks the new password twice (hidden)
 *   bun run root:password --stdin          # reads ONE line from stdin (automation)
 *   bun run root:password --end-sessions   # ends root's open sessions and jobs, no password change
 *
 * The password is NEVER taken from argv or the environment (both are readable by
 * other accounts of the machine: `ps`, /proc), never printed and never logged.
 * Run it as the installation's account: the session store under the private dir
 * is that account's (mode 0600).
 *
 * THE DOOR is src/core/security/root_password_reset.ts — this file is its command
 * line (arguments, the hidden prompt, the printed result). Every run is recorded in
 * the activity log by the door (who, what, how many sessions ended).
 */

import { userInfo } from 'node:os';

const TAG = '✖ root:password:';
const USAGE = `usage:
  bun run root:password                  ask the new password twice (hidden)
  bun run root:password --stdin          read the new password from the first line of stdin
  bun run root:password --end-sessions   end root's open sessions and background jobs, change no password`;
const KNOWN_FLAGS = new Set(['--stdin', '--end-sessions', '--help', '-h']);

class CliRefusal extends Error {}

function cliActor(): { userId: number; host: string; via: 'cli'; osUser?: string } {
	let osUser: string | undefined;
	try {
		osUser = userInfo().username || undefined;
	} catch {
		// no passwd entry for this uid (a container): the entry goes without it
	}
	return { userId: -1, host: 'cli', via: 'cli', ...(osUser === undefined ? {} : { osUser }) };
}

/** One hidden line from the controlling terminal (raw mode, nothing echoed, prompt on stderr). */
async function promptHidden(prompt: string): Promise<string> {
	const input = process.stdin;
	if (!input.isTTY || typeof input.setRawMode !== 'function') {
		throw new CliRefusal(
			'no terminal to ask the password on: pipe it with --stdin (never as an argument).',
		);
	}
	process.stderr.write(prompt);
	input.setRawMode(true);
	input.resume();
	try {
		return await new Promise<string>((resolve, reject) => {
			let typed = '';
			const onData = (chunk: Buffer | string): void => {
				for (const char of typeof chunk === 'string' ? chunk : chunk.toString('utf8')) {
					if (char === '\r' || char === '\n') {
						input.removeListener('data', onData);
						resolve(typed);
						return;
					}
					if (char === '\x03' || char === '\x04') {
						input.removeListener('data', onData);
						reject(new CliRefusal('aborted at the password prompt. Nothing was written.'));
						return;
					}
					if (char === '\x7f' || char === '\b') typed = typed.slice(0, -1);
					else typed += char;
				}
			};
			input.on('data', onData);
		});
	} finally {
		input.setRawMode(false);
		input.pause();
		process.stderr.write('\n');
	}
}

async function readNewPassword(fromStdin: boolean): Promise<string> {
	if (fromStdin) return (await Bun.stdin.text()).split(/\r?\n/)[0] ?? '';
	const first = await promptHidden('new root password: ');
	const second = await promptHidden('repeat it: ');
	if (first !== second) throw new CliRefusal('the two passwords differ. Nothing was written.');
	return first;
}

function sessionsLine(count: number): string {
	return `${count} root session${count === 1 ? '' : 's'} ended`;
}

async function main(argv: readonly string[]): Promise<number> {
	const unknown = argv.filter((flag) => !KNOWN_FLAGS.has(flag));
	if (unknown.length > 0) {
		// A password typed as an argument is refused like any unknown flag — and not echoed.
		throw new CliRefusal(`unknown argument (passwords are never taken from argv).\n${USAGE}`);
	}
	if (argv.includes('--help') || argv.includes('-h')) {
		console.log(USAGE);
		return 0;
	}
	const { endRootSessions, resetRootPassword } = await import(
		'../src/core/security/root_password_reset.ts'
	);
	// Root's publication runs and site-builder turns are stopped too (RDA-915); the server stops its other jobs.
	(await import('../src/write_process_boot.ts')).registerAccountRunStop();
	if (argv.includes('--end-sessions')) {
		const outcome = await endRootSessions(cliActor());
		console.log(`✔ ${sessionsLine(outcome.sessionsEnded)}`);
		return 0;
	}
	const password = await readNewPassword(argv.includes('--stdin'));
	if (password === '') throw new CliRefusal('empty password. Nothing was written.');
	const outcome = await resetRootPassword(password, cliActor());
	console.log(`✔ Root password reset — ${sessionsLine(outcome.sessionsEnded)}`);
	return 0;
}

try {
	process.exit(await main(Bun.argv.slice(2)));
} catch (error) {
	// The refusals carry their own sentence (a DedaloError's message is the operator
	// text); never the password, which no message here contains.
	const message = error instanceof Error ? error.message : String(error);
	console.error(`${TAG} ${message}`);
	process.exit(1);
}
