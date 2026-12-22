/**
 * THE INSTALLERS READ THE SERVED PAIR THROUGH EXACTLY ONE LINK, CONFINED (P3-18, 2026-12-20).
 *
 * src/core/install/host/tls_served.ts `servedPair` is the one judge both routes' TLS checks
 * read a certificate directory with. Over a real scratch tree (hostFs rooted at it, as the
 * installer runs) it must:
 *  - answer the current generation's two files for the generator's layout, and a flat
 *    install's two files where they are;
 *  - refuse (null) every layout that would make it follow more than one link or leave the
 *    directory: `current` naming a path rather than one component, a generation that is
 *    itself a link (in or out of the directory), `served/` a link, a dangling link, a file
 *    where the generation should be, a link where a pair file should be, a flat link;
 *  - list for undo every path under served/ (files before their generation).
 * And the docker route's stack_tls step over the GENERATOR's real layout (its commands
 * executed in a scratch checkout): the argv, the resume probes, a flat stack migrated not
 * re-published, the verify refusing a flat or dangling pair, the undo exact.
 * Each refusal is a planted variant of the one good layout, so the green case proves the
 * judge is not refusing everything.
 *
 * DB-FREE (hermetic); needs bash and openssl (the CI image ships both — absent is RED).
 */

import { afterAll, describe, expect, test } from 'bun:test';
import {
	chmodSync,
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	realpathSync,
	renameSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import type { ExecCommand, HostCommand, HostCtx } from '../../src/core/install/host/contract.ts';
import { hostFs } from '../../src/core/install/host/fs.ts';
import {
	stack_tls,
	tlsCommands as stackTlsCommands,
} from '../../src/core/install/host/stack/tls.ts';
import { servedPair, servedTree } from '../../src/core/install/host/tls_served.ts';
import { REPO_ROOT, stackPlanCtx } from '../helpers/install_host_scratch.ts';
import { PINNED_IDENTITY, pinInstallerIdentity } from '../helpers/installer_identity.ts';

// The stack plan's image decisions follow the installer's identity: pinned STABLE, as the
// other stack gates do (test/helpers/installer_identity.ts), so HEAD's kind decides nothing.
pinInstallerIdentity(PINNED_IDENTITY.stable);

// Its real path: the installer's fs refuses to write through a link (macOS: /var → /private/var).
const ROOT = realpathSync(mkdtempSync(join(tmpdir(), 'dedalo_tls_served_')));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));
const fs = hostFs(ROOT);

let seq = 0;
/** A host certificate directory (host path) under the scratch root, built by `plant`. */
function certDir(plant: (real: string) => void): string {
	seq += 1;
	const host = `/certs/c${seq}`;
	const real = join(ROOT, host);
	mkdirSync(real, { recursive: true });
	plant(real);
	return host;
}

/** The generator's layout: served/gen-A/{privkey,fullchain}.pem, current -> gen-A, the names. */
function generatorLayout(real: string): void {
	mkdirSync(join(real, 'served', 'gen-A'), { recursive: true });
	writeFileSync(join(real, 'served', 'gen-A', 'privkey.pem'), 'KEY');
	writeFileSync(join(real, 'served', 'gen-A', 'fullchain.pem'), 'CRT');
	symlinkSync('gen-A', join(real, 'served', 'current'));
	symlinkSync('current/privkey.pem', join(real, 'served', 'privkey.pem'));
	symlinkSync('current/fullchain.pem', join(real, 'served', 'fullchain.pem'));
	symlinkSync('served/privkey.pem', join(real, 'privkey.pem'));
	symlinkSync('served/fullchain.pem', join(real, 'fullchain.pem'));
}

describe('servedPair: one link, confined', () => {
	test('the generator layout: the current generation’s two files', () => {
		const dir = certDir(generatorLayout);
		expect(servedPair(fs, dir)).toEqual({
			key: `${dir}/served/gen-A/privkey.pem`,
			fullchain: `${dir}/served/gen-A/fullchain.pem`,
		});
	});

	test('a flat install: the two files where they are', () => {
		const dir = certDir((real) => {
			writeFileSync(join(real, 'privkey.pem'), 'KEY');
			writeFileSync(join(real, 'fullchain.pem'), 'CRT');
		});
		expect(servedPair(fs, dir)).toEqual({
			key: `${dir}/privkey.pem`,
			fullchain: `${dir}/fullchain.pem`,
		});
	});

	const refused: [string, (real: string) => void][] = [
		['nothing published', () => {}],
		[
			'current names a path, not one component',
			(real) => {
				generatorLayout(real);
				rmSync(join(real, 'served', 'current'));
				symlinkSync('./gen-A', join(real, 'served', 'current'));
			},
		],
		[
			'current climbs out of the directory',
			(real) => {
				generatorLayout(real);
				rmSync(join(real, 'served', 'current'));
				symlinkSync('../../outside', join(real, 'served', 'current'));
				mkdirSync(join(real, '..', 'outside'), { recursive: true });
			},
		],
		[
			'current is absolute',
			(real) => {
				generatorLayout(real);
				rmSync(join(real, 'served', 'current'));
				symlinkSync(join(real, 'served', 'gen-A'), join(real, 'served', 'current'));
			},
		],
		[
			'the generation is itself a link inside the directory (a second link)',
			(real) => {
				generatorLayout(real);
				symlinkSync('gen-A', join(real, 'served', 'gen-B'));
				rmSync(join(real, 'served', 'current'));
				symlinkSync('gen-B', join(real, 'served', 'current'));
			},
		],
		[
			'the generation is a link out of the directory',
			(real) => {
				generatorLayout(real);
				const outside = join(ROOT, `elsewhere${seq}`);
				mkdirSync(outside, { recursive: true });
				writeFileSync(join(outside, 'privkey.pem'), 'K');
				writeFileSync(join(outside, 'fullchain.pem'), 'C');
				symlinkSync(outside, join(real, 'served', 'gen-X'));
				rmSync(join(real, 'served', 'current'));
				symlinkSync('gen-X', join(real, 'served', 'current'));
			},
		],
		[
			'served/ is a link',
			(real) => {
				generatorLayout(real);
				const moved = join(real, 'served-real');
				Bun.spawnSync(['mv', join(real, 'served'), moved]);
				symlinkSync('served-real', join(real, 'served'));
			},
		],
		[
			'current dangles',
			(real) => {
				generatorLayout(real);
				rmSync(join(real, 'served', 'current'));
				symlinkSync('gen-GONE', join(real, 'served', 'current'));
			},
		],
		[
			'current names a file',
			(real) => {
				generatorLayout(real);
				writeFileSync(join(real, 'served', 'gen-F'), 'x');
				rmSync(join(real, 'served', 'current'));
				symlinkSync('gen-F', join(real, 'served', 'current'));
			},
		],
		[
			'current is a directory, not a link',
			(real) => {
				generatorLayout(real);
				rmSync(join(real, 'served', 'current'));
				mkdirSync(join(real, 'served', 'current'));
			},
		],
		[
			'a pair file in the generation is a link',
			(real) => {
				generatorLayout(real);
				rmSync(join(real, 'served', 'gen-A', 'privkey.pem'));
				writeFileSync(join(real, 'served', 'k'), 'KEY');
				symlinkSync('../k', join(real, 'served', 'gen-A', 'privkey.pem'));
			},
		],
		[
			'a flat name is a link (no generation)',
			(real) => {
				writeFileSync(join(real, 'k'), 'KEY');
				symlinkSync('k', join(real, 'privkey.pem'));
				writeFileSync(join(real, 'fullchain.pem'), 'CRT');
			},
		],
		[
			'half a pair',
			(real) => {
				generatorLayout(real);
				rmSync(join(real, 'served', 'gen-A', 'fullchain.pem'));
			},
		],
	];
	for (const [name, plant] of refused) {
		test(`refused (null): ${name}`, () => {
			expect(servedPair(fs, certDir(plant))).toBeNull();
		});
	}
});

describe('servedTree: what an undo removes', () => {
	test('every path under served/, a generation’s files before the generation', () => {
		const dir = certDir(generatorLayout);
		const tree = servedTree(fs, dir);
		expect([...tree].sort()).toEqual(
			[
				'current',
				'fullchain.pem',
				'gen-A',
				'gen-A/fullchain.pem',
				'gen-A/privkey.pem',
				'privkey.pem',
			].map((rel) => `${dir}/served/${rel}`),
		);
		for (const file of ['privkey.pem', 'fullchain.pem'])
			expect(tree.indexOf(`${dir}/served/gen-A/${file}`)).toBeLessThan(
				tree.indexOf(`${dir}/served/gen-A`),
			);
	});
});

// ---------------------------------------------------------------------------
// The docker stack's stack_tls step over the GENERATOR's layout: the commands the plan
// renders, executed as the runner would (mkdir; an `unless` probe, then the command),
// against a scratch checkout holding the real deploy/dedalo-tls-rotate.sh; the step's own
// verify and undo over the result (review P3-18 S2: argv, resume probe, verify, undo).
// ---------------------------------------------------------------------------

describe('stack_tls: the docker route publishes, resumes, verifies and undoes the served pair', () => {
	const SERVER = 'dedalo.example.org';
	const OPENSSL = Bun.which('openssl');
	const inputs = join(ROOT, 'inputs');
	mkdirSync(inputs, { recursive: true });

	/** A pair for SERVER (EC: fast), its files under inputs/<label>. */
	function mint(label: string): { cert: string; key: string } {
		const dir = join(inputs, label);
		mkdirSync(dir, { recursive: true });
		const cert = join(dir, 'cert.pem');
		const key = join(dir, 'key.pem');
		const run = Bun.spawnSync(
			[
				OPENSSL as string,
				...['req', '-x509', '-newkey', 'ec', '-pkeyopt', 'ec_paramgen_curve:P-256', '-nodes'],
				...['-keyout', key, '-out', cert, '-days', '90', '-subj', `/CN=${SERVER}`],
				...['-addext', `subjectAltName=DNS:${SERVER}`],
			],
			{ stderr: 'pipe' },
		);
		if (run.exitCode !== 0) throw new Error(run.stderr.toString());
		chmodSync(key, 0o600);
		return { cert, key };
	}

	/** A scratch checkout: the real generator in deploy/, nothing else. */
	function checkout(): string {
		seq += 1;
		const dir = join(ROOT, `checkout${seq}`);
		mkdirSync(join(dir, 'deploy'), { recursive: true });
		copyFileSync(
			join(REPO_ROOT, 'deploy', 'dedalo-tls-rotate.sh'),
			join(dir, 'deploy', 'dedalo-tls-rotate.sh'),
		);
		return dir;
	}

	function stepCtx(source: string, pair: { cert: string; key: string }): HostCtx {
		const plan = stackPlanCtx({
			route: 'docker',
			entity: 'museo',
			server_name: SERVER,
			tls_mode: 'files',
			tls_cert_path: pair.cert,
			tls_key_path: pair.key,
		});
		// The plan is the repo's (its release identity picks the image); the checkout every
		// command and check names (inCheckout reads ctx.source) is the scratch one.
		return {
			...plan,
			source,
			fs: hostFs(''),
			created: {},
			now: () => new Date(),
		} as unknown as HostCtx;
	}

	/** Run the step's commands as the runner does; answers the argv of every command that RAN. */
	function runCommands(commands: readonly HostCommand[]): string[] {
		const ran: string[] = [];
		const spawn = (argv: readonly string[]) =>
			Bun.spawnSync(
				argv.map((word, at) =>
					// where the host's tools are (macOS keeps `test` in /bin)
					word === '/bin/bash' || (at === 0 && word === '/usr/bin/test')
						? (Bun.which(basename(word)) as string)
						: word,
				),
				{ stdout: 'pipe', stderr: 'pipe' },
			);
		for (const command of commands) {
			if (command.kind === 'mkdir') {
				mkdirSync(command.path, { recursive: true });
				chmodSync(command.path, command.mode);
				continue;
			}
			if (command.kind !== 'exec') throw new Error(`unexpected ${command.kind}`);
			if (command.unless !== undefined && spawn(command.unless.argv).exitCode === 0) continue;
			const run = spawn(command.argv);
			expect(run.exitCode, run.stderr.toString()).toBe(0);
			ran.push(command.argv.join(' '));
		}
		return ran;
	}

	const rotateRuns = (ran: readonly string[]) =>
		ran.map((line) => /--mode (\S+)/.exec(line)?.[1] ?? line);
	const served = (source: string, name: string) =>
		readFileSync(join(source, 'deploy', 'certs', 'served', name), 'utf8');

	test('openssl and bash are on PATH (absent is RED: the CI image ships both)', () => {
		expect(OPENSSL).not.toBeNull();
		expect(Bun.which('bash')).not.toBeNull();
	});

	test('the commands: both directories, then the migration, then the generator — both on <checkout>/deploy/certs', () => {
		const source = checkout();
		const certs = `${source}/deploy/certs`;
		const rotate = `${source}/deploy/dedalo-tls-rotate.sh`;
		const pair = mint('argv');
		for (const mode of ['files', 'local_ca'] as const) {
			const answers =
				mode === 'files'
					? { tls_mode: 'files', tls_cert_path: pair.cert, tls_key_path: pair.key }
					: { tls_mode: 'local_ca' };
			const plan = {
				...stackPlanCtx({ route: 'docker', entity: 'museo', server_name: SERVER, ...answers }),
				source,
			};
			const commands = stackTlsCommands(plan);
			expect(commands.map((command) => command.kind)).toEqual(['mkdir', 'mkdir', 'exec', 'exec']);
			expect(
				commands
					.slice(0, 2)
					.map((command) => command.kind === 'mkdir' && [command.path, command.mode]),
			).toEqual([
				[certs, 0o700],
				[`${certs}/served`, 0o755],
			]);
			const [migrate, generator] = commands.slice(2) as ExecCommand[];
			expect(migrate?.argv).toEqual([
				'/bin/bash',
				rotate,
				'--mode',
				'migrate',
				'--dir',
				certs,
				'--no-reload',
				'--quiet',
			]);
			expect(generator?.argv.slice(0, 2)).toEqual(['/bin/bash', rotate]);
			expect(generator?.argv.join(' ')).toContain(`--dir ${certs} --no-reload`);
			expect(generator?.argv[3]).toBe(mode === 'files' ? 'existing' : 'local-ca');
		}
	});

	test('fresh: the generator publishes; the verify passes; a resume runs nothing; a NEW pair is published', () => {
		const source = checkout();
		const first = mint('first');
		const ctx = stepCtx(source, first);
		stack_tls.intent?.(ctx);
		expect(rotateRuns(runCommands(stackTlsCommands(ctx)))).toEqual(['existing']);
		expect(served(source, 'privkey.pem')).toBe(readFileSync(first.key, 'utf8'));
		expect(served(source, 'fullchain.pem')).toBe(readFileSync(first.cert, 'utf8'));
		return stack_tls.verify?.(ctx).then(async (verdict) => {
			expect(verdict).toMatchObject({ ok: true });
			// a resume with the same answers: the probes see the served pair, nothing runs
			expect(runCommands(stackTlsCommands(ctx))).toEqual([]);
			// new answers: the probe sees another pair, the generator publishes it
			const second = mint('second');
			const next = stepCtx(source, second);
			expect(rotateRuns(runCommands(stackTlsCommands(next)))).toEqual(['existing']);
			expect(served(source, 'fullchain.pem')).toBe(readFileSync(second.cert, 'utf8'));
			expect((await stack_tls.verify?.(next))?.ok).toBe(true);
			// a dangling `current` is no served pair
			const certs = join(source, 'deploy', 'certs', 'served');
			const generation = readlinkSync(join(certs, 'current'));
			renameSync(join(certs, generation), join(certs, `${generation}.moved`));
			expect((await stack_tls.verify?.(next))?.ok).toBe(false);
			renameSync(join(certs, `${generation}.moved`), join(certs, generation));
		});
	});

	test('a stack installed before served/ (flat files): the verify refuses it; a re-run MIGRATES (same bytes), never re-publishes', async () => {
		const source = checkout();
		const pair = mint('flat');
		const certs = join(source, 'deploy', 'certs');
		mkdirSync(certs, { recursive: true });
		copyFileSync(pair.key, join(certs, 'privkey.pem'));
		copyFileSync(pair.cert, join(certs, 'fullchain.pem'));
		chmodSync(join(certs, 'privkey.pem'), 0o600);
		const ctx = stepCtx(source, pair);
		// nginx mounts served/ only: a flat pair serves nothing there
		expect((await stack_tls.verify?.(ctx))?.ok).toBe(false);
		expect(rotateRuns(runCommands(stackTlsCommands(ctx)))).toEqual(['migrate']);
		expect(served(source, 'privkey.pem')).toBe(readFileSync(pair.key, 'utf8'));
		expect(lstatSync(join(certs, 'fullchain.pem')).isSymbolicLink()).toBe(true);
		expect((await stack_tls.verify?.(ctx))?.ok).toBe(true);
		expect(runCommands(stackTlsCommands(ctx))).toEqual([]);
	});

	test('undo: removes the generations, the links, served/ and deploy/certs this install made — and nothing it did not', async () => {
		const made = checkout();
		const ctx = stepCtx(made, mint('undo'));
		stack_tls.intent?.(ctx);
		runCommands(stackTlsCommands(ctx));
		await stack_tls.undo?.(ctx);
		expect(existsSync(join(made, 'deploy', 'certs'))).toBe(false);
		// deploy/certs was the operator's before: their file stays, with the directory
		const kept = checkout();
		mkdirSync(join(kept, 'deploy', 'certs'), { recursive: true });
		writeFileSync(join(kept, 'deploy', 'certs', 'operator-notes.txt'), 'mine\n');
		const keptCtx = stepCtx(kept, mint('undo-kept'));
		stack_tls.intent?.(keptCtx);
		runCommands(stackTlsCommands(keptCtx));
		await stack_tls.undo?.(keptCtx);
		expect(readdirSync(join(kept, 'deploy', 'certs'))).toEqual(['operator-notes.txt']);
	});

	// G2 R9: the migration leaves the operator's own pair in a generation only.
	for (const mode of ['files', 'local_ca'] as const) {
		test(`undo (${mode}): a pair that was in deploy/certs before the install is back, byte for byte, as plain files`, async () => {
			const source = checkout();
			const certs = join(source, 'deploy', 'certs');
			const pair = mint(`before-${mode}`);
			mkdirSync(certs, { recursive: true });
			const own = { cert: join(certs, 'fullchain.pem'), key: join(certs, 'privkey.pem') };
			copyFileSync(pair.key, own.key);
			chmodSync(own.key, 0o600);
			copyFileSync(pair.cert, own.cert);
			const ctx = stepCtx(source, own);
			if (mode === 'local_ca') ctx.answers.tls_mode = 'local_ca';
			stack_tls.intent?.(ctx);
			expect(rotateRuns(runCommands(stackTlsCommands(ctx)))).toEqual(
				mode === 'files' ? ['migrate'] : ['migrate', 'local-ca'],
			);
			expect(lstatSync(own.key).isSymbolicLink()).toBe(true);
			stack_tls.intent?.(ctx); // a resume records nothing over the first record
			await stack_tls.undo?.(ctx);
			for (const [mine, was] of [
				[own.key, pair.key],
				[own.cert, pair.cert],
			] as const) {
				expect(lstatSync(mine).isFile()).toBe(true);
				expect(readFileSync(mine, 'utf8')).toBe(readFileSync(was, 'utf8'));
			}
			expect(lstatSync(own.key).mode & 0o077).toBe(0);
			expect(existsSync(join(certs, 'served'))).toBe(false);
		});
	}
});
