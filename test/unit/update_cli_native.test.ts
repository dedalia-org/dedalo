/**
 * THE UPDATE RUN'S COMMAND LINE (update audit 2026-10-29, Phase 2.6; U-33) —
 * scripts/update.ts, over scratch journal roots (no database, no network).
 *
 *  - status names the run in flight and its phases; no run → exit 3; an
 *    unreadable journal → exit 4 (it blocks every new run);
 *  - abort ends a run by a human: ABANDONED before the swap, MANUAL after it,
 *    REFUSED from PLANNED; refused while the code phase runs (the swap may have
 *    landed) and while any process holds the update lock (or it cannot be read);
 *    afterwards no run blocks;
 *  - check is the rollback predicate's verdict;
 *  - apply / resume are refused here with the reason (the server owns them);
 *  - plan reads the master's manifest: a release it does not offer is refused.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { abortTarget, type LockProbe, runUpdateCli } from '../../scripts/update.ts';
import { rollbackCheck } from '../../scripts/update_run_rollback_check.ts';
import {
	HOST_REGISTRY_DIR,
	type HostUnitsState,
	readHostUnitsStateFromShell,
} from '../../src/core/update/run/host_units.ts';
import {
	blockingRun,
	createRunJournal,
	finishPhase,
	orderedRollback,
	type RunJournal,
	startPhase,
	transition,
	unclosedRestore,
	writeRunJournal,
} from '../../src/core/update/run/journal.ts';
import { planCodeUpdate } from '../../src/core/update/run/start.ts';

const roots: string[] = [];
afterAll(() => {
	for (const root of roots) rmSync(root, { recursive: true, force: true });
});

function scratch(): string {
	const root = mkdtempSync(join(tmpdir(), 'dedalo_update_cli_'));
	roots.push(root);
	return root;
}

/** A run of [ontology, code, schema] advanced `phasesOk` phases, optionally with the next running. */
function runAt(phasesOk: number, running = false): RunJournal {
	let journal = createRunJournal({
		from: { release: '7.0.1', data: '7.0.0', model: '7.0.0' },
		to: { release: '7.0.2', data: '7.0.0', model: '7.0.0' },
		plan: [
			{ release: '7.0.2', step: { kind: 'ontology' } },
			{ release: '7.0.2', step: { kind: 'code' } },
			{ release: '7.0.2', step: { kind: 'schema' } },
		],
	});
	journal = transition(journal, 'PREFLIGHT_OK');
	journal = transition(journal, 'BACKED_UP');
	for (let at = 0; at < phasesOk; at++) journal = finishPhase(startPhase(journal), 'ok', {});
	return running ? startPhase(journal) : journal;
}

/** A free update lock (no process drives the run). */
const FREE: LockProbe = async () => ({ release: async () => {} });
const cli = (root: string, ...argv: string[]) => runUpdateCli([...argv, '--root', root], FREE);

describe('status', () => {
	test('no run → 3; a run in flight → 0, named, with its phases', async () => {
		const root = scratch();
		expect((await cli(root, 'status')).code).toBe(3);
		await writeRunJournal(root, runAt(1, true));
		const shown = await cli(root, 'status');
		expect(shown.code).toBe(0);
		expect(shown.lines[0]).toContain('IN FLIGHT');
		expect(shown.lines.join('\n')).toContain('7.0.2 code — running');
		expect(shown.lines.join('\n')).toContain('7.0.2 schema — pending');
	});

	test("status prints the post-verify verdicts, and an ok verdict's OFFER (C33) as its own root line", async () => {
		const root = scratch();
		const refresh =
			'sudo sh install.sh --release "$URL" --release-sha256 "$SHA" -- --route production --instance zzucli --refresh-units';
		const verified = {
			...runAt(3),
			verify: [
				{ id: 'schema_clean', ok: true, detail: 'every boot migration applied, hashes = ledger' },
				{
					id: 'host_units',
					ok: true,
					detail:
						"the host's systemd unit templates are not this release's render (dedalo-ts@.service)",
					offer: refresh,
				},
			],
		};
		await writeRunJournal(root, verified);
		const shown = await cli(root, 'status');
		expect(shown.code).toBe(0);
		const text = shown.lines.join('\n');
		expect(text).toContain('verify schema_clean — ok: every boot migration applied');
		expect(text).toContain("verify host_units — ok: the host's systemd unit templates are not");
		expect(text).toContain(`    to do (as root): ${refresh}`);
		// a verdict without an offer prints no to-do line
		expect(text.split('to do (as root)').length).toBe(2);
	});

	// VM check of RC1, D4: the offer stood in `status` after root had run the command.
	test('status asks for the root command only while it is owed: the units are judged again', async () => {
		const root = scratch();
		const offer = 'sudo sh install.sh … --refresh-units';
		const recorded = {
			...runAt(3),
			verify: [
				{ id: 'schema_clean', ok: true, detail: 'every boot migration applied' },
				{ id: 'host_units', ok: true, detail: 'templates differ', offer, notice: true as const },
			],
		};
		await writeRunJournal(root, recorded);
		const statusWith = (now: () => Promise<HostUnitsState>) =>
			runUpdateCli(['status', '--root', root], FREE, now);

		const done = await statusWith(async () => ({ kind: 'current' }));
		const text = done.lines.join('\n');
		expect(text).not.toContain('to do (as root)');
		expect(text).not.toContain('templates differ');
		expect(text).toContain('verify host_units — ok: done since the run');
		expect((done.json as RunJournal).verify?.[1]).toEqual({
			id: 'host_units',
			ok: true,
			detail: expect.stringContaining('done since the run'),
		});

		// owed still, not to be told from this shell, or unreadable: the run's own offer stands
		const undecided: (() => Promise<HostUnitsState>)[] = [
			async () => ({ kind: 'differs', refresh: offer, templates: ['x'] }),
			async () => ({ kind: 'not_systemd' }),
			async () => Promise.reject(new Error('unreadable')),
		];
		for (const now of undecided) {
			const owed = await statusWith(now);
			expect(owed.lines.join('\n')).toContain(`    to do (as root): ${offer}`);
			expect(owed.json).toEqual(JSON.parse(JSON.stringify(recorded)));
		}
		// a run that recorded no offer asks nothing of the host
		const quiet = scratch();
		await writeRunJournal(quiet, runAt(3));
		let asked = 0;
		await runUpdateCli(['status', '--root', quiet], FREE, async () => {
			asked += 1;
			return { kind: 'current' };
		});
		expect(asked).toBe(0);
	});

	test('in a shell the units are judged by the manifest the server drop-in names', async () => {
		const source = scratch();
		const tree = join(source, 'dedalo');
		mkdirSync(join(tree, 'deploy/systemd'), { recursive: true });
		writeFileSync(join(tree, 'deploy/systemd/dedalo-ts@.service'), 'this release\n');
		const unitDir = '/etc/systemd/system/dedalo-ts@zzucli.service.d';
		const manifest = `${unitDir}/dedalo-writable-roots.json`;
		const files = new Map([
			[
				`${HOST_REGISTRY_DIR}/zzucli.json`,
				JSON.stringify({ instance: 'zzucli', install_dir: source }),
			],
			['/etc/systemd/system/dedalo-ts@.service', 'an earlier release\n'],
			[
				`${unitDir}/10-dedalo-install.conf`,
				`# dedalo-install zzucli 1\n[Service]\nEnvironment="DEDALO_WRITABLE_ROOTS_MANIFEST=${manifest}"\n`,
			],
			[
				manifest,
				JSON.stringify({
					format: 1,
					instance: 'zzucli',
					stamp: '1',
					read_write_paths: ['/srv/x'],
					refresh: 'x',
					planned: {
						MEDIA_PATH: '/srv/m',
						DEDALO_BACKUP_DIR: '/srv/b',
						SERVER_UNIX_SOCKET: '/run/s',
					},
				}),
			],
		]);
		const judge = () =>
			readHostUnitsStateFromShell({
				manifestPath: '',
				source: tree,
				readText: async (path) => files.get(path) ?? null,
				listDir: async () => ['zzucli.json'],
				servedRules: () => ({ kind: 'none' }),
				servedApacheRules: () => ({ kind: 'none' }),
			});
		expect((await judge()).kind).toBe('differs');
		files.set('/etc/systemd/system/dedalo-ts@.service', 'this release\n');
		expect((await judge()).kind).toBe('current');
		// a drop-in from before the manifest: the re-render is owed whatever the templates say
		files.set(`${unitDir}/10-dedalo-install.conf`, '# dedalo-install zzucli 1\n[Service]\n');
		expect((await judge()).kind).toBe('legacy');
	});

	test("status prints a phase's warning under it (RDA-1091)", async () => {
		const root = scratch();
		const warning = 'not updated: zzupcli — no ONTOLOGY_SERVERS entry lists them in its tlds';
		await writeRunJournal(root, finishPhase(startPhase(runAt(0)), 'ok', { warning }));
		const { lines } = await cli(root, 'status');
		expect(lines[lines.indexOf('  7.0.2 ontology — ok') + 1]).toBe(`    ${warning}`);
	});

	test('an unreadable journal → 4', async () => {
		const root = scratch();
		writeFileSync(join(root, '20261030T000000Z_torn.json'), '{"format":');
		expect((await cli(root, 'status')).code).toBe(4);
	});
});

describe('abort', () => {
	test('the human exits: REFUSED from PLANNED, ABANDONED before the swap, MANUAL after it', () => {
		const planned = createRunJournal({
			from: { release: '7.0.1', data: '7.0.0', model: '7.0.0' },
			to: { release: '7.0.2', data: '7.0.0', model: '7.0.0' },
			plan: [],
		});
		expect(abortTarget(planned)).toBe('REFUSED');
		expect(abortTarget(runAt(1))).toBe('ABANDONED');
		expect(abortTarget(runAt(0, true))).toBe('ABANDONED');
		expect(abortTarget(runAt(2))).toBe('MANUAL');
		expect(abortTarget(runAt(2, true))).toBe('MANUAL');
		expect(abortTarget(runAt(1, true))).toContain('swap may have landed');
	});

	test('ends the run on disk (a running phase marked aborted); nothing blocks after it', async () => {
		const root = scratch();
		await writeRunJournal(root, runAt(2, true));
		const ended = await cli(root, 'abort', 'migration', 'hung');
		expect(ended.code).toBe(0);
		expect(await blockingRun(root)).toBeNull();
		const shown = await cli(root, 'status', '--json');
		const journal = shown.json as RunJournal;
		expect(journal.state).toBe('MANUAL');
		expect(journal.note).toContain('migration hung');
		expect(journal.phases.at(-1)).toMatchObject({ outcome: 'failed', evidence: { aborted: true } });
	});

	test('an unknown option is never the note: `abort --help` / `--dry-run` answer usage, journal untouched', async () => {
		const root = scratch();
		await writeRunJournal(root, runAt(1, true));
		const before = readdirSync(root, { recursive: true, withFileTypes: true })
			.filter((entry) => entry.isFile())
			.map((entry) => readFileSync(join(entry.parentPath, entry.name), 'utf8'));
		expect(before.length).toBeGreaterThan(0);
		for (const argv of [['--help'], ['--dry-run'], ['-h'], ['hung', '--force']]) {
			const answered = await cli(root, 'abort', ...argv);
			expect(answered.code, argv.join(' ')).toBe(2);
			expect(answered.lines.join('\n')).toContain('usage:');
		}
		expect((await runUpdateCli(['abort', '--root'], FREE)).code).toBe(2);
		expect((await runUpdateCli(['abort', '--root', '--json'], FREE)).code).toBe(2);
		const after = readdirSync(root, { recursive: true, withFileTypes: true })
			.filter((entry) => entry.isFile())
			.map((entry) => readFileSync(join(entry.parentPath, entry.name), 'utf8'));
		expect(after).toEqual(before);
	});

	test('refused while a process holds the update lock — the live server would overwrite the abort; the lock is released after', async () => {
		const root = scratch();
		await writeRunJournal(root, runAt(2, true));
		const held = await runUpdateCli(['abort', '--root', root], async () => null);
		expect(held.code).toBe(1);
		expect(held.lines[0]).toContain('holds the update lock');
		expect(await blockingRun(root)).not.toBeNull();
		const unreadable = await runUpdateCli(['abort', '--root', root], async () => {
			throw new Error('planted: database down');
		}).catch((error: unknown) => String(error));
		expect(String(unreadable)).toContain('cannot read the update lock');
		let released = 0;
		const ended = await runUpdateCli(['abort', '--root', root], async () => ({
			release: async () => {
				released++;
			},
		}));
		expect(ended.code).toBe(0);
		expect(released).toBe(1);
	});

	test('closes a NEEDS_DB_RESTORE run (B3): new runs blocked until then, free after', async () => {
		const root = scratch();
		const restored = transition(runAt(2), 'NEEDS_DB_RESTORE', 'planted');
		await writeRunJournal(root, restored);
		expect(await blockingRun(root)).toBeNull(); // terminal: nothing resumes it
		expect((await unclosedRestore(root))?.run_id).toBe(restored.run_id);
		const closed = await cli(root, 'abort', 'restored', 'the', 'dump');
		expect(closed.code).toBe(0);
		expect(closed.json).toMatchObject({ run_id: restored.run_id, restore_closed: true });
		// RDA-289: migrations were withheld while it was open; only a restart applies them
		expect(closed.lines.join('\n')).toMatch(/restart the server/i);
		expect(await unclosedRestore(root)).toBeNull();
		expect((await cli(root, 'abort')).code).toBe(3);
	});

	test('RCX-152: withdraws an uncarried ROLLED_BACK_CODE order — the ordered-out tree may confirm after', async () => {
		const root = scratch();
		const ordered = { ...runAt(2), state: 'ROLLED_BACK_CODE' as const };
		await writeRunJournal(root, ordered);
		expect((await orderedRollback(root))?.run_id).toBe(ordered.run_id);
		const closed = await cli(root, 'abort', 'kept', 'on', 'purpose');
		expect(closed.code).toBe(0);
		expect(closed.json).toMatchObject({ run_id: ordered.run_id, rollback_closed: true });
		expect(await orderedRollback(root)).toBeNull();
		expect((await cli(root, 'abort')).code).toBe(3);
	});

	test('refused while the code phase runs; no run → 3', async () => {
		const root = scratch();
		expect((await cli(root, 'abort')).code).toBe(3);
		await writeRunJournal(root, runAt(1, true));
		expect((await cli(root, 'abort')).code).toBe(1);
		expect(await blockingRun(root)).not.toBeNull();
	});
});

describe('check, apply, resume', () => {
	test('check answers the rollback predicate; apply / resume are the server’s', async () => {
		const root = scratch();
		expect((await cli(root, 'check')).code).toBe(3);
		// Known verdicts, planted: [ontology, code, schema] all ran — the schema phase
		// AFTER the code swap. Its release compat decides (the journal's own plans).
		const planOf = (compat: 'compatible' | 'incompatible') => ({
			'7.0.2': { version: '7.0.2', compat, steps: [], declared: true },
		});
		await writeRunJournal(root, { ...runAt(3), release_plans: planOf('compatible') });
		const allowed = await cli(root, 'check');
		expect(allowed.code).toBe(0);
		expect(allowed.json).toMatchObject({ verdict: 'allowed' });
		expect(allowed).toMatchObject(
			await rollbackCheck(root).then(({ code, line }) => ({ code, json: line })),
		);

		const refusedRoot = scratch();
		await writeRunJournal(refusedRoot, { ...runAt(3), release_plans: planOf('incompatible') });
		const refused = await cli(refusedRoot, 'check');
		expect(refused.code).toBe(1);
		expect(refused.json).toMatchObject({
			verdict: 'needs_db_restore',
			report: { crossedBy: '7.0.2 schema', previousRelease: '7.0.1' },
		});
		expect(refused).toMatchObject(
			await rollbackCheck(refusedRoot).then(({ code, line }) => ({ code, json: line })),
		);
		// FLOOR: the same incompatible release whose database phase ran only BEFORE the
		// swap (the ontology precondition) is still allowed — the verdict reads order.
		const preSwapRoot = scratch();
		await writeRunJournal(preSwapRoot, { ...runAt(2), release_plans: planOf('incompatible') });
		const preSwap = await cli(preSwapRoot, 'check');
		expect(preSwap.code).toBe(0);
		expect(preSwap.json).toMatchObject({ verdict: 'allowed' });
		for (const command of ['apply', 'resume']) {
			const answer = await cli(root, command);
			expect(answer.code).toBe(2);
			expect(answer.lines[0]).toContain('runs in the server');
		}
		expect((await cli(root, 'nonsense')).code).toBe(2);
	});
});

describe('plan (the dry run)', () => {
	test('a release the master does not offer is refused; no master configured is said', async () => {
		const master = { url: 'https://master.example/api/', code: 'k' };
		const empty = async () => ({ items: [], plans: { plans: {}, data: {} } });
		expect(await planCodeUpdate('7.0.2', empty, [master])).toMatchObject({
			ok: false,
			refusal: 'release_unknown',
		});
		expect(await planCodeUpdate('7.0.2', empty, [])).toMatchObject({
			ok: false,
			detail: expect.stringContaining('CODE_SERVERS'),
		});
	});

	test('with two masters, a prerelease is asked of EVERY master on the prerelease channel, not only the first', async () => {
		const first = { url: 'https://master.example/api/', code: 'k1' };
		const second = { url: 'https://beta.example/api/', code: 'k2' };
		const asked: string[] = [];
		const read = async (master: { url: string }, channel: string) => {
			asked.push(`${master.url}|${channel}`);
			return master.url === second.url
				? {
						items: [{ version: '7.1.0', release: '7.1.0-beta.1' }],
						plans: { plans: {}, data: {} },
					}
				: { items: [], plans: { plans: {}, data: {} } };
		};
		const plan = await planCodeUpdate('7.1.0-beta.1', read as never, [first, second]);
		expect(asked).toEqual([`${first.url}|prerelease`, `${second.url}|prerelease`]);
		// Found on the second master, so planRun ran on ITS manifest: the refusal is the
		// catalog one for that release (the fake manifest ships no plans), not "no master offers it".
		expect(plan).toMatchObject({
			ok: false,
			refusal: 'release_unknown',
			detail: expect.stringContaining('7.1.0-beta.1 is in no catalog'),
		});
	});

	test('no master offers it: every master asked is named; an unreachable one is named, not thrown', async () => {
		const first = { url: 'https://master.example/api/', code: 'k1' };
		const second = { url: 'https://beta.example/api/', code: 'k2' };
		const read = async (master: { url: string }) => {
			if (master.url === second.url) throw new Error('HTTP 403');
			return { items: [], plans: { plans: {}, data: {} } };
		};
		const plan = await planCodeUpdate('7.0.2', read as never, [first, second]);
		expect(plan).toMatchObject({ ok: false, refusal: 'release_unknown' });
		const detail = (plan as { detail: string }).detail;
		expect(detail).toContain(first.url);
		expect(detail).toContain(`${second.url} (internal.unexpected)`);
	});
});
