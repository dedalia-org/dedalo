/**
 * The SHELL DRILL harness (test/helpers/shell_drill.ts), proved on its own fixture
 * (test/fixtures/shell_drill/swap_pair.sh) — every injection primitive FIRES where it says,
 * and the live-state verdict tells a whole pair from a mixed one (code-quality plan Q9.2).
 *
 * A drill that never fires its injection is a green test over nothing, so each leg asserts
 * `fired(id)` and the effect (the exit, the signal, the bytes on disk), not only the final
 * verdict. The naive mode of the fixture is the PLANTED DEFECT: a kill between its two
 * renames must make `expectOldOrNewSet` fail, or the verdict proves nothing.
 *
 * Hermetic: bash + coreutils in a mkdtemp scratch, no database.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	enospc,
	expectOldOrNewSet,
	failNth,
	killAfter,
	ShellDrill,
	signalAfter,
	snapshotSet,
} from '../helpers/shell_drill.ts';

const SUBJECT = 'test/fixtures/shell_drill/swap_pair.sh';
const SCRATCH = realpathSync(mkdtempSync(join(tmpdir(), 'dedalo-shell-drill-native-')));
afterAll(() => rmSync(SCRATCH, { recursive: true, force: true }));

const OLD = { 'current/key': 'old key\n', 'current/crt': 'old certificate\n' };
const NEW = { 'current/key': 'new key, a longer one\n', 'current/crt': 'new certificate\n' };
const PAIR = ['current/key', 'current/crt'];

let cases = 0;
/** A live dir (current → gen.0 holding the OLD pair), the NEXT pair, and a drill over cp/mv/ln. */
function scene(): { live: string; next: string; drill: ShellDrill } {
	cases += 1;
	const root = join(SCRATCH, `case-${cases}`);
	const live = join(root, 'live');
	const next = join(root, 'next');
	mkdirSync(join(live, 'gen.0'), { recursive: true });
	mkdirSync(next, { recursive: true });
	writeFileSync(join(live, 'gen.0', 'key'), OLD['current/key']);
	writeFileSync(join(live, 'gen.0', 'crt'), OLD['current/crt']);
	symlinkSync('gen.0', join(live, 'current'));
	writeFileSync(join(next, 'key'), NEW['current/key']);
	writeFileSync(join(next, 'crt'), NEW['current/crt']);
	const drill = new ShellDrill({ subject: SUBJECT, root: join(root, 'harness') });
	for (const command of ['cp', 'mv', 'ln']) drill.wrap(command);
	return { live, next, drill };
}

describe('the harness runs the subject for real', () => {
	test('no injection: the atomic swap lands the NEW pair; every wrapped call is logged in order', () => {
		const { live, next, drill } = scene();
		const run = drill.run([live, next, 'atomic']);
		expect(run.code, run.stderr).toBe(0);
		expect(expectOldOrNewSet(snapshotSet(live, PAIR), { old: OLD, new: NEW })).toBe('new');
		expect(drill.calls().map((call) => call.command)).toEqual(['cp', 'cp', 'ln', 'mv']);
		expect(drill.calls()[3]?.args.at(-1)).toBe(join(live, 'current'));
	});

	test('the subject must be the tracked bytes: a copy that differs is refused, an identical one runs', () => {
		const { live, next, drill } = scene();
		const copy = join(SCRATCH, `copy-${cases}.sh`);
		copyFileSync(join(import.meta.dir, '..', '..', SUBJECT), copy);
		expect(drill.run([live, next, 'atomic'], { script: copy }).code).toBe(0);
		writeFileSync(copy, `${readFileSync(copy, 'utf8')}\n# edited\n`);
		expect(() => drill.run([live, next, 'atomic'], { script: copy })).toThrow('byte-identical');
	});

	test('an injection into a command the drill does not own is refused (it could never fire)', () => {
		const { drill } = scene();
		expect(() => drill.inject(failNth('rsync'))).toThrow('neither stubbed nor wrapped');
	});
});

describe('the injection primitives fire exactly where they say', () => {
	test('failNth: the 2nd cp fails without running; set -e stops the script; the OLD pair stays', () => {
		const { live, next, drill } = scene();
		drill.inject(failNth('cp', { id: 'second_cp', nth: 2 }));
		const run = drill.run([live, next, 'atomic']);
		expect(drill.fired('second_cp')).toBe(true);
		expect(run.code).toBe(1);
		expect(run.stderr).toContain('injected failure of cp');
		expect(expectOldOrNewSet(snapshotSet(live, PAIR), { old: OLD, new: NEW })).toBe('old');
		// the first cp ran, the second did not: the staged generation holds the key only
		const generation = drill.calls()[0]?.args.at(-1) as string;
		expect(readFileSync(generation, 'utf8')).toBe(NEW['current/key']);
		// both cps are logged (the wrapper logs before it decides); the 2nd never reached its target
		const calls = drill.calls();
		expect(calls.map((call) => call.command)).toEqual(['cp', 'cp']);
		expect(existsSync(calls[1]?.args.at(-1) as string)).toBe(false);
	});

	test('one-shot vs repeat: a one-shot rule fires once, a repeat rule on every matching call', () => {
		const once = scene();
		once.drill.inject(failNth('ln', { id: 'ln_once' }));
		expect(once.drill.run([once.live, once.next, 'atomic']).code).toBe(1);
		expect(once.drill.armed('ln_once')).toBe(false);
		rmSync(join(once.live, 'current.next'), { force: true });
		expect(once.drill.run([once.live, once.next, 'atomic']).code).toBe(0);

		const always = scene();
		always.drill.inject(failNth('ln', { id: 'ln_always', repeat: true }));
		expect(always.drill.run([always.live, always.next, 'atomic']).code).toBe(1);
		expect(always.drill.run([always.live, always.next, 'atomic']).code).toBe(1);
		expect(always.drill.armed('ln_always')).toBe(true);
		always.drill.disarm('ln_always');
		expect(always.drill.run([always.live, always.next, 'atomic']).code).toBe(0);
	});

	test('two rules on one command: EVERY matching rule counts the call; the one armed first acts', () => {
		// review of 776dded49b: a rule that acted used to hide the call from the rules after
		// it, so an nth=2 rule behind a one-shot fired on the 3rd call, not the 2nd.
		const { live, next, drill } = scene();
		drill.inject(
			failNth('cp', { id: 'z_first', match: { lastArg: '*/key' } }),
			failNth('cp', { id: 'a_second', nth: 2 }),
		);
		expect(drill.run([live, next, 'atomic']).code).toBe(1);
		expect(drill.fired('z_first')).toBe(true); // armed first, though its id sorts last
		expect(drill.fired('a_second')).toBe(false);
		expect(drill.run([live, next, 'atomic']).code).toBe(1);
		expect(drill.fired('a_second')).toBe(true); // on the 2nd matching cp, as it says
		expect(drill.calls().map((call) => call.command)).toEqual(['cp', 'cp']);
	});

	test('a run that outlives its budget THROWS (a hung drill reds, it never wedges the suite)', () => {
		const { live, next, drill } = scene();
		drill.stub('cp', '#!/bin/sh\nexec /bin/sleep 30\n'); // the first cp never returns
		const started = Date.now();
		expect(() => drill.run([live, next, 'atomic'], { timeoutMs: 500 })).toThrow(/did not finish/);
		expect(Date.now() - started).toBeLessThan(20_000);
	});

	test('match.lastArg narrows the calls that count; a non-matching rule never fires', () => {
		const { live, next, drill } = scene();
		drill.inject(failNth('cp', { id: 'crt_copy', match: { lastArg: '*/crt' } }));
		drill.inject(failNth('mv', { id: 'never', match: { lastArg: '*/nowhere' } }));
		expect(drill.run([live, next, 'atomic']).code).toBe(1);
		expect(drill.fired('crt_copy')).toBe(true);
		expect(drill.fired('never')).toBe(false);
		expect(drill.calls().map((call) => call.command)).toEqual(['cp', 'cp']);
	});

	test('killAfter at the commit point: the rename RAN, then SIGKILL — the NEW pair, whole', () => {
		const { live, next, drill } = scene();
		drill.inject(killAfter('mv', { id: 'flip', match: { lastArg: '*/current' } }));
		const run = drill.run([live, next, 'atomic']);
		expect(drill.fired('flip')).toBe(true);
		expect(run.signal).toBe('SIGKILL');
		expect(expectOldOrNewSet(snapshotSet(live, PAIR), { old: OLD, new: NEW })).toBe('new');
	});

	test('killAfter before the commit point (the link staged, not flipped): the OLD pair, whole', () => {
		const { live, next, drill } = scene();
		drill.inject(killAfter('ln', { id: 'staged' }));
		const run = drill.run([live, next, 'atomic']);
		expect(drill.fired('staged')).toBe(true);
		expect(run.signal).toBe('SIGKILL');
		expect(readlinkSync(join(live, 'current'))).toBe('gen.0');
		expect(expectOldOrNewSet(snapshotSet(live, PAIR), { old: OLD, new: NEW })).toBe('old');
	});

	test('a verdict that cannot tell old from new is refused (no paths, or identical sets)', () => {
		expect(() => expectOldOrNewSet({}, { old: {}, new: {} })).toThrow(/over no paths/);
		expect(() => expectOldOrNewSet({ ...OLD }, { old: OLD, new: { ...OLD } })).toThrow(/identical/);
	});

	test('THE PLANTED DEFECT: a kill between the naive renames leaves a MIXED pair, and the verdict says so', () => {
		const { live, next, drill } = scene();
		drill.inject(killAfter('mv', { id: 'between', match: { lastArg: '*/current/key' } }));
		const run = drill.run([live, next, 'naive']);
		expect(drill.fired('between')).toBe(true);
		expect(run.signal).toBe('SIGKILL');
		const after = snapshotSet(live, PAIR);
		expect(after).toEqual({ 'current/key': NEW['current/key'], 'current/crt': OLD['current/crt'] });
		expect(() => expectOldOrNewSet(after, { old: OLD, new: NEW })).toThrow();
	});

	test('enospc: the copy writes HALF its source and fails "No space left on device"; the live pair is untouched', () => {
		const { live, next, drill } = scene();
		drill.inject(enospc('cp', { id: 'full_disk' }));
		const run = drill.run([live, next, 'atomic']);
		expect(drill.fired('full_disk')).toBe(true);
		expect(run.code).toBe(1);
		expect(run.stderr).toContain('No space left on device');
		const staged = drill.calls()[0]?.args.at(-1) as string;
		const source = NEW['current/key'];
		expect(readFileSync(staged, 'utf8')).toBe(source.slice(0, Math.floor(source.length / 2)));
		expect(expectOldOrNewSet(snapshotSet(live, PAIR), { old: OLD, new: NEW })).toBe('old');
	});

	test('signalAfter with a pid-file target: the signal goes to the pid the file names', async () => {
		const { live, next, drill } = scene();
		// The target here is a sleeper, not the script: the script itself runs on to the end.
		const sleeper = Bun.spawn(['sleep', '30']);
		writeFileSync(join(live, 'holder.pid'), String(sleeper.pid));
		drill.inject(
			signalAfter('ln', 'TERM', {
				id: 'term_holder',
				target: { pidFile: join(live, 'holder.pid') },
			}),
		);
		const run = drill.run([live, next, 'atomic']);
		expect(drill.fired('term_holder')).toBe(true);
		expect(run.code, run.stderr).toBe(0);
		await sleeper.exited;
		expect(sleeper.signalCode).toBe('SIGTERM');
	});
});
