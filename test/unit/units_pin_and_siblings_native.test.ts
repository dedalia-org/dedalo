/**
 * THE RUNNING PIN, THE HAND SIBLING'S OWN RECORD, A LATER RELEASE'S TEMPLATES —
 * RCY-119 / RCY-206 / RCY-208 (C7a), on scratch hosts (no database, no machine).
 *
 * RCY-119 — the re-render takes the runtime pin from the server drop-in's
 *   `ExecStart=` (the line bun_runtime.md repoints by hand), never from the host
 *   registry's `bun_pin`: a hand-moved instance's re-render keeps the moved pin;
 *   a sibling moved by hand is not stale; a drop-in pin that is neither the
 *   registry's nor the release's is refused (a move not finished), naming all
 *   three; a drop-in line it cannot read is refused; an absent binary is refused
 *   (assertRuntimeInstalled); the registry records the running pin (recordRunningPin).
 * RCY-206 — a hand-installed sibling is judged with ITS OWN DEDALO_PROXY_BODY_LIMITS
 *   record: the consistent raise Check config asks for is ready; a malformed one
 *   is not; the catalog no longer says a hand host has no record.
 * RCY-208 — a template whose bytes a LATER release wrote (the host-wide writer
 *   record) is refused with "update it first", never "remove it"; an absent one
 *   that writer last wrote likewise; an absent template is held back while a
 *   sibling that is not ready holds a drop-in of it; the install records who
 *   wrote each template.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname, tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { SERVER_KEYS } from '../../src/config/catalog/server.ts';
import {
	DEFAULT_BODY_CAPS,
	formatProxyBodyLimits,
	PROXY_LIMITS_KEY,
	proxyBodyLimits,
} from '../../src/core/api/proxy_body_limits.ts';
import type { HostPlanCtx } from '../../src/core/install/host/contract.ts';
import { hostFs } from '../../src/core/install/host/fs.ts';
import { instancePaths } from '../../src/core/install/host/layout.ts';
import { osRowById } from '../../src/core/install/host/os_support.ts';
import {
	assertRuntimeInstalled,
	recordedPlanContext,
	recordRunningPin,
	serverDropinPin,
} from '../../src/core/install/host/production/instance_record.ts';
import { manualSiblingFiles } from '../../src/core/install/host/production/manual_sibling.ts';
import {
	isLaterWriter,
	provenancePath,
	readTemplateWriters,
	renderProvenance,
	TEMPLATE_PROVENANCE_PATH,
} from '../../src/core/install/host/production/release_provenance.ts';
import { dropinWrites } from '../../src/core/install/host/production/units.ts';
import { refreshInstanceUnits } from '../../src/core/install/host/production/units_refresh.ts';
import {
	dropinPath,
	instanceDropins,
	instanceManifests,
	renderTemplate,
	UNIT_TEMPLATES,
} from '../../src/core/install/host/systemd/render.ts';
import type { InstallAnswers } from '../../src/core/install/install_plan.ts';
import { installerIdentity } from '../../src/core/install/installer_identity.ts';
import { BUILD_INFO_PATH } from '../../src/core/update/release_identity.ts';
import {
	BUN_PIN,
	freshRequest,
	HOST_VARIANTS,
	type HostVariant,
	INSTANCE,
	laterRequest,
	productionPlan,
	runHost,
	SCRATCH_DIR,
	type ScratchHost,
} from '../helpers/install_host_scratch.ts';
import {
	plantEarlierShipped,
	plantStaleSibling,
	readRecordOver,
	SCENE_VARIANT,
	sceneHost,
} from '../helpers/refresh_units_scene.ts';

const base = mkdtempSync(join(tmpdir(), 'dedalo_units_pin_siblings_'));
afterAll(() => rmSync(base, { recursive: true, force: true }));

/** The pin the operator moved to by hand (bun_runtime.md), never the tree's. */
const MOVED = '9.9.9';
const SERVER_TEMPLATE = '/etc/systemd/system/dedalo-ts@.service';
const SERVER_DROPIN = dropinPath('dedalo-ts@.service', INSTANCE);
const runtimeOf = (pin: string) => `/opt/dedalo/bun/${pin}/bun`;
const sha256 = (text: string) => createHash('sha256').update(text).digest('hex');

/** A completed install of demo on a fresh scratch host (the runtime binary planted: the run's install is simulated). */
async function installed(variant: HostVariant = SCENE_VARIANT): Promise<ScratchHost> {
	const host = sceneHost(base, variant);
	const done = await runHost(host, freshRequest(productionPlan(variant).planFile));
	expect(done.outcome.result).toBe('complete');
	put(host, runtimeOf(BUN_PIN), 'the pinned runtime\n');
	return host;
}

function put(host: ScratchHost, path: string, content: string): void {
	mkdirSync(dirname(join(host.root, path)), { recursive: true });
	writeFileSync(join(host.root, path), content);
}

function read(host: ScratchHost, path: string): string {
	return readFileSync(join(host.root, path), 'utf8');
}

function fsOf(host: ScratchHost) {
	return hostFs(host.root, join(host.root, SCRATCH_DIR, 'owners.json'));
}

/** The refresh's seams over the scratch host (no root command runs: the caps did not move). */
function depsOf(host: ScratchHost) {
	return {
		fs: fsOf(host),
		readRecord: readRecordOver(host),
		systemctl: () => {},
		runRoot: () => ({ exitCode: 0, output: '' }),
		source: host.source,
	};
}

/** The registered instances (the sibling law's census): a `blockers: []` verdict is only meaningful over more than one. */
function registered(host: ScratchHost): string[] {
	return fsOf(host).list('/var/lib/dedalo-install/instances');
}

/** What bun_runtime.md step 4 does: repoint the drop-in's ExecStart at another pin. */
function repoint(host: ScratchHost, instance: string, from: string, to: string): void {
	const path = dropinPath('dedalo-ts@.service', instance);
	put(
		host,
		path,
		read(host, path).replace(`ExecStart=${runtimeOf(from)} `, `ExecStart=${runtimeOf(to)} `),
	);
}

/** The release that moved the pin installed: its tree's .bun-version names it. */
function releasePins(host: ScratchHost, pin: string): void {
	writeFileSync(join(host.source, '.bun-version'), `${pin}\n`);
}

function registryPin(host: ScratchHost, instance: string): string | null {
	return JSON.parse(read(host, `/var/lib/dedalo-install/instances/${instance}.json`)).bun_pin;
}

/** A recorded sibling `name` whose drop-ins are this release's render (its record = demo's, renamed). */
function plantRecordedSibling(host: ScratchHost, name: string): void {
	plantStaleSibling(host, name);
	const fs = fsOf(host);
	const ctx = recordedPlanContext(name, {
		fs,
		readRecord: readRecordOver(host),
		source: host.source,
	});
	for (const write of dropinWrites(ctx)) put(host, write.path, write.content);
}

/**
 * A sibling INSTALLED BY HAND, as manual_install.md writes it (the installer's
 * render over the page's placeholders, then the page's `render` substitution),
 * with its registry entry and no install record.
 */
function plantManualSibling(
	host: ScratchHost,
	name: string,
	pin: string = BUN_PIN,
	media = '@@DIR@@/media',
): string[] {
	const values: Record<string, string> = {
		'@@INSTANCE@@': name,
		'@@USER@@': `ded_${name}`,
		'@@GROUP@@': `ded_${name}`,
		'@@DIR@@': `/home/ded_${name}`,
		'@@BACKUP_DIR@@': `/home/ded_${name}/backups`,
		'@@PIN@@': pin,
		'@@PG_BIN@@': osRowById(SCENE_VARIANT.os)?.pgBinDir ?? '',
	};
	const fill = (text: string) =>
		Object.entries(values).reduce((out, [key, value]) => out.replaceAll(key, value), text);
	const answers = {
		instance: '@@INSTANCE@@',
		install_dir: '@@DIR@@',
		service_user: '@@USER@@',
		service_group: '@@GROUP@@',
		media_path: media,
		unix_socket: '/run/dedalo-@@INSTANCE@@/dedalo_ts.sock',
		backup_dir: '@@BACKUP_DIR@@',
		backup_site_builder: false,
	} as InstallAnswers;
	const paths = instancePaths(answers, '@@PIN@@', '@@GROUP@@');
	const row = {
		...(osRowById(SCENE_VARIANT.os) as NonNullable<ReturnType<typeof osRowById>>),
		pgBinDir: '@@PG_BIN@@',
	};
	const stamp = '# dedalo-install @@INSTANCE@@ manual';
	const planted: string[] = [];
	for (const file of [
		...instanceDropins(paths, row, answers, stamp, DEFAULT_BODY_CAPS),
		...instanceManifests(paths, answers, stamp),
	]) {
		put(host, fill(file.path), fill(file.content));
		planted.push(fill(file.path));
	}
	put(
		host,
		`/var/lib/dedalo-install/instances/${name}.json`,
		`${JSON.stringify({
			instance: name,
			bun_pin: BUN_PIN,
			templates: true,
			selinux_module: false,
			nginx_map_owner: false,
			catch_all: false,
			media: fill(media),
			user: `ded_${name}`,
			group: `ded_${name}`,
			install_dir: `/home/ded_${name}`,
			backup_dir: `/home/ded_${name}/backups`,
		})}\n`,
	);
	return planted;
}

/** The record line of a server drop-in, for one record value. */
const recordLine = (value: string) => `Environment="${PROXY_LIMITS_KEY}=${value}"`;
const DEFAULT_RECORD = formatProxyBodyLimits(proxyBodyLimits(DEFAULT_BODY_CAPS));
/** The record Check config asks for after SERVER_MAX_BODY_BYTES / the JSON cap were raised. */
const RAISED_RECORD = formatProxyBodyLimits(
	proxyBodyLimits({ jsonAuthBytes: 16 * 1024 * 1024, uploadBytes: 512 * 1024 * 1024 }),
);

/** Record that a LATER release wrote `bytes` at `template` (what its own host_units / refresh records). */
function plantLaterWriter(
	host: ScratchHost,
	template: string,
	bytes: string | null,
	digestOf = bytes,
): void {
	if (bytes !== null) put(host, `/etc/systemd/system/${template}`, bytes);
	const record = JSON.parse(read(host, TEMPLATE_PROVENANCE_PATH));
	record.templates[template] = {
		release: '99.0.0',
		build_sha: 'f'.repeat(40),
		build_date: '2099-01-01T00:00:00+00:00',
		digest: sha256(digestOf ?? ''),
	};
	put(host, TEMPLATE_PROVENANCE_PATH, `${JSON.stringify(record, null, '\t')}\n`);
}

describe('RCY-119: the running pin is the drop-in ExecStart, never the registry', () => {
	test('a hand-moved pin survives the re-render once its release is installed; the window before refuses naming all three; nothing written on a refusal', async () => {
		const host = await installed();
		// bun_runtime.md: the new runtime beside the old one, the drop-in repointed
		put(host, runtimeOf(MOVED), 'the moved runtime\n');
		repoint(host, INSTANCE, BUN_PIN, MOVED);
		const before = read(host, SERVER_DROPIN);
		// the window (code still pins the old runtime): a re-render is a move half done
		expect(() => refreshInstanceUnits(INSTANCE, depsOf(host))).toThrow(
			new RegExp(
				`runs Bun ${MOVED}, which is neither the pin the host registry records \\(${BUN_PIN}.*nor the pin of the release rendered here \\(${BUN_PIN}`,
			),
		);
		expect(read(host, SERVER_DROPIN)).toBe(before);
		// the code update that pins MOVED is installed; the old runtime is removed (the page allows it)
		releasePins(host, MOVED);
		rmSync(join(host.root, runtimeOf(BUN_PIN)));
		refreshInstanceUnits(INSTANCE, depsOf(host));
		// RED before: ExecStart went back to the registry's BUN_PIN — a binary the page had just deleted
		expect(read(host, SERVER_DROPIN)).toContain(`ExecStart=${runtimeOf(MOVED)} run src/server.ts`);
		expect(read(host, SERVER_DROPIN)).not.toContain(runtimeOf(BUN_PIN));
		expect(serverDropinPin(fsOf(host), INSTANCE)).toEqual({ kind: 'pin', pin: MOVED });
	});

	test('the registry records the running pin after a re-render (recordRunningPin); an absent binary is refused (assertRuntimeInstalled)', async () => {
		const host = await installed();
		put(host, runtimeOf(MOVED), 'the moved runtime\n');
		repoint(host, INSTANCE, BUN_PIN, MOVED);
		releasePins(host, MOVED);
		const fs = fsOf(host);
		const ctx = recordedPlanContext(INSTANCE, {
			fs,
			readRecord: readRecordOver(host),
			source: host.source,
		});
		expect(ctx.paths.bun).toBe(runtimeOf(MOVED));
		expect(registryPin(host, INSTANCE)).toBe(BUN_PIN);
		recordRunningPin(fs, ctx.paths);
		expect(registryPin(host, INSTANCE)).toBe(MOVED);
		expect(() => assertRuntimeInstalled(ctx, fs)).not.toThrow();
		rmSync(join(host.root, runtimeOf(MOVED)));
		expect(() => assertRuntimeInstalled(ctx, fs)).toThrow(
			new RegExp(`not installed \\(${runtimeOf(MOVED).replaceAll('.', '\\.')}\\)`),
		);
		// no entry: nothing written (an entry is the install's to create)
		const ghost = { ...ctx.paths, registry: '/var/lib/dedalo-install/instances/ghost.json' };
		recordRunningPin(fs, ghost);
		expect(fs.exists(ghost.registry)).toBe(false);
	});

	test('the RE-RENDER itself records the running pin and refuses an absent runtime with nothing written (units_refresh wiring)', async () => {
		const host = await installed();
		put(host, runtimeOf(MOVED), 'the moved runtime\n');
		repoint(host, INSTANCE, BUN_PIN, MOVED);
		releasePins(host, MOVED);
		expect(registryPin(host, INSTANCE)).toBe(BUN_PIN);
		refreshInstanceUnits(INSTANCE, depsOf(host));
		expect(registryPin(host, INSTANCE)).toBe(MOVED);
		// the runtime the drop-in names removed: refused before any write
		rmSync(join(host.root, runtimeOf(MOVED)));
		const dropin = read(host, SERVER_DROPIN);
		put(host, SERVER_DROPIN, `${dropin}# hand note\n`);
		expect(() => refreshInstanceUnits(INSTANCE, depsOf(host))).toThrow(/is not installed/);
		expect(read(host, SERVER_DROPIN)).toBe(`${dropin}# hand note\n`);
	});

	test('a drop-in line the installer cannot read is refused before any write; the parse is strict', async () => {
		const host = await installed();
		const fs = fsOf(host);
		const rendered = read(host, SERVER_DROPIN);
		const command = `ExecStart=${runtimeOf(BUN_PIN)} run src/server.ts`;
		for (const [label, text] of [
			['a second command', rendered.replace(command, `${command}\n${command}`)],
			['an ignore-failure prefix', rendered.replace(command, command.replace('=', '=-'))],
			[
				'another directory',
				rendered.replace(command, 'ExecStart=/usr/local/bin/bun run src/server.ts'),
			],
			['no command at all', rendered.replace(`${command}\n`, '')],
		] as const) {
			put(host, SERVER_DROPIN, text);
			expect([label, serverDropinPin(fs, INSTANCE)]).toEqual([label, { kind: 'unreadable' }]);
			expect(() => refreshInstanceUnits(INSTANCE, depsOf(host))).toThrow(
				/names no runtime the installer can read/,
			);
			expect(read(host, SERVER_DROPIN)).toBe(text);
		}
		put(host, SERVER_DROPIN, rendered);
		expect(serverDropinPin(fs, INSTANCE)).toEqual({ kind: 'pin', pin: BUN_PIN });
		rmSync(join(host.root, SERVER_DROPIN));
		expect(serverDropinPin(fs, INSTANCE)).toEqual({ kind: 'absent' });
	});

	test('THE SIBLING LAW: a recorded sibling moved by hand is ready (its own pin rendered); a hand-installed one too', async () => {
		const host = await installed();
		plantRecordedSibling(host, 'other');
		repoint(host, 'other', BUN_PIN, MOVED); // its registry still says BUN_PIN
		plantEarlierShipped(host);
		expect(registered(host).length).toBeGreaterThan(1); // the census the empty verdict reads
		const report = refreshInstanceUnits(INSTANCE, depsOf(host));
		// RED before: 'other' named stale with its own refresh as the remedy — the command that undoes the move
		expect(report.blockers).toEqual([]);
		expect(report.upgraded).toEqual([SERVER_TEMPLATE]);
		// the hand-installed sibling, moved by hand: judged by its ExecStart, not by bun_pin
		const hand = await installed();
		plantManualSibling(hand, 'byhand', MOVED);
		plantEarlierShipped(hand);
		expect(registered(hand).length).toBeGreaterThan(1);
		const handReport = refreshInstanceUnits(INSTANCE, depsOf(hand));
		expect(handReport.blockers).toEqual([]);
		expect(handReport.upgraded).toEqual([SERVER_TEMPLATE]);
		// control: a sibling whose drop-in is NOT this release's render still blocks
		plantManualSibling(hand, 'byhand', MOVED);
		const serverPath = dropinPath('dedalo-ts@.service', 'byhand');
		put(hand, serverPath, read(hand, serverPath).replace(/^ReadWritePaths=.*\n/gm, ''));
		plantEarlierShipped(hand);
		const stale = refreshInstanceUnits(INSTANCE, depsOf(hand));
		expect(stale.blockers.map((b) => b.instance)).toEqual(['byhand']);
		expect(stale.blockers[0]?.remedy).toContain('keeping the runtime its ExecStart= runs');
	});
});

describe('a hand sibling is judged with its OWN media place (2026-12-29)', () => {
	for (const media of [
		'@@DIR@@/media',
		// an earlier release's page: nothing has to move
		'/srv/dedalo/@@INSTANCE@@/dedalo/media',
		'/mnt/volume/media',
	]) {
		test(`${media}: ready`, async () => {
			const host = await installed();
			plantManualSibling(host, 'byhand', BUN_PIN, media);
			plantEarlierShipped(host);
			expect(registered(host).length).toBeGreaterThan(1);
			expect(refreshInstanceUnits(INSTANCE, depsOf(host)).blockers).toEqual([]);
		});
	}
});

describe('RCY-206: a hand sibling is judged with its OWN body-limit record', () => {
	test('the consistent raise Check config asks for is ready; a malformed record is not; the page render keeps the record line', async () => {
		const host = await installed();
		plantManualSibling(host, 'byhand');
		const server = dropinPath('dedalo-ts@.service', 'byhand');
		expect(read(host, server)).toContain(recordLine(DEFAULT_RECORD));
		put(
			host,
			server,
			read(host, server).replace(recordLine(DEFAULT_RECORD), recordLine(RAISED_RECORD)),
		);
		plantEarlierShipped(host);
		expect(registered(host).length).toBeGreaterThan(1);
		const raised = refreshInstanceUnits(INSTANCE, depsOf(host));
		// RED before: judged against the page's DEFAULT record — blocked, remedy = put the default back
		expect(raised.blockers).toEqual([]);
		expect(raised.upgraded).toEqual([SERVER_TEMPLATE]);
		// the expected bytes carry the instance's own record
		const fs = fsOf(host);
		const entry = JSON.parse(read(host, '/var/lib/dedalo-install/instances/byhand.json'));
		const ctx = { row: osRowById(SCENE_VARIANT.os) } as unknown as HostPlanCtx;
		const expected = manualSiblingFiles(entry, ctx, fs, BUN_PIN).find((f) => f.path === server);
		expect(expected?.content).toContain(recordLine(RAISED_RECORD));
		// control: a record not in the api=<bytes>,upload=<bytes> form is no record — stale
		put(
			host,
			server,
			read(host, server).replace(recordLine(RAISED_RECORD), recordLine('api=9m,upload=288m')),
		);
		plantEarlierShipped(host);
		const malformed = refreshInstanceUnits(INSTANCE, depsOf(host));
		expect(malformed.blockers.map((b) => b.instance)).toEqual(['byhand']);
		expect(malformed.blockers[0]?.remedy).toContain(`its ${PROXY_LIMITS_KEY} record`);
	});

	test('the catalog does not claim a hand-installed host carries no record (the page writes one)', () => {
		const doc = SERVER_KEYS.DEDALO_PROXY_BODY_LIMITS.doc;
		const unset = doc.slice(doc.lastIndexOf('Unset'));
		expect(unset).not.toMatch(/by hand/);
		expect(doc).toMatch(/set up by hand carries it/);
	});
});

describe("RCY-208: a LATER release's templates", () => {
	test('the install records who wrote each template (this release, the digest of its bytes)', async () => {
		const host = await installed();
		const writers = readTemplateWriters(fsOf(host));
		expect(Object.keys(writers).sort()).toEqual([...UNIT_TEMPLATES].sort());
		const row = osRowById(SCENE_VARIANT.os) as NonNullable<ReturnType<typeof osRowById>>;
		expect(writers['dedalo-ts@.service']?.digest).toBe(
			sha256(renderTemplate('dedalo-ts@.service', row, host.source)),
		);
		expect(writers['dedalo-ts@.service']?.release).toBe(installerIdentity().version);
	});

	test('a later writer\'s bytes: refused "update it first", never "remove it", nothing written; absent with a later writer: refused too', async () => {
		const host = await installed();
		const newer = "# a later release's render\n[Service]\nExecStart=/bin/false\n";
		plantLaterWriter(host, 'dedalo-ts@.service', newer);
		const before = read(host, SERVER_DROPIN);
		let message = '';
		try {
			refreshInstanceUnits(INSTANCE, depsOf(host));
		} catch (error) {
			message = String((error as Error).message);
		}
		// RED before: "… other content than any release shipped … remove it"
		expect(message).toContain('this instance runs an older release');
		expect(message).toContain('99.0.0');
		expect(message).toContain('Update this instance');
		expect(message).not.toMatch(/then remove it|remove it or keep/);
		expect(read(host, SERVER_TEMPLATE)).toBe(newer);
		expect(read(host, SERVER_DROPIN)).toBe(before);
		// the operator removed it anyway: the older release never writes its template back
		rmSync(join(host.root, SERVER_TEMPLATE));
		expect(() => refreshInstanceUnits(INSTANCE, depsOf(host))).toThrow(/runs an older release/);
		expect(fsOf(host).exists(SERVER_TEMPLATE)).toBe(false);
	});

	test('controls: the record does not excuse bytes its writer did not write; an EARLIER writer is no later release', async () => {
		const host = await installed();
		const edited = '# hand-edited\n[Service]\nExecStart=/bin/false\n';
		plantLaterWriter(host, 'dedalo-ts@.service', edited, 'other bytes');
		expect(() => refreshInstanceUnits(INSTANCE, depsOf(host))).toThrow(
			/other content than any release shipped up to this one/,
		);
		const staged = { release: installerIdentity().version, build_sha: null, build_date: null };
		expect(isLaterWriter({ ...staged, release: '0.0.1' }, staged)).toBe(false);
		expect(isLaterWriter({ ...staged, release: '99.0.0' }, staged)).toBe(true);
		expect(isLaterWriter(staged, staged)).toBe(false);
		// two builds of one identity: only a strictly later date orders; undecidable counts as later
		const a = { ...staged, build_sha: 'a'.repeat(40), build_date: '2026-01-01T00:00:00Z' };
		const b = { ...staged, build_sha: 'b'.repeat(40), build_date: '2026-02-01T00:00:00Z' };
		expect(isLaterWriter(b, a)).toBe(true);
		expect(isLaterWriter(a, b)).toBe(false);
		expect(isLaterWriter({ ...b, build_date: null }, a)).toBe(true);
	});

	test('an ABSENT template is held back while a sibling that is not ready holds a drop-in of it; written when none does', async () => {
		const host = await installed();
		plantStaleSibling(host, 'other'); // a record, no drop-ins: not ready
		const other = dropinPath('dedalo-ts-watchdog@.service', 'other');
		put(host, other, "[Timer]\n# an earlier release's drop-in\n");
		rmSync(join(host.root, '/etc/systemd/system/dedalo-ts-watchdog@.service'));
		const held = refreshInstanceUnits(INSTANCE, depsOf(host));
		// RED before: written under 'other' with no sibling check
		expect(fsOf(host).exists('/etc/systemd/system/dedalo-ts-watchdog@.service')).toBe(false);
		expect(held.deferred).toEqual(['/etc/systemd/system/dedalo-ts-watchdog@.service']);
		expect(held.next).toContain('NOT WRITTEN (dedalo-ts-watchdog@.service)');
		// the sibling holds no drop-in of it: nothing it runs changes — written
		rmSync(join(host.root, other));
		const written = refreshInstanceUnits(INSTANCE, depsOf(host));
		expect(written.written).toEqual(['/etc/systemd/system/dedalo-ts-watchdog@.service']);
	});
});

// ── review A (#10 / #18 / #21) ───────────────────────────────────────────────

/** Two builds of this identity: R1 (earlier commit date) and R2 (later) — the writer record orders them. */
const R1 = { sha: '1'.repeat(40), date: '2026-11-01T00:00:00+00:00' };
const R2 = { sha: '2'.repeat(40), date: '2026-12-01T00:00:00+00:00' };
/** The template R2 changed (its render differs from R1's; R1's render is in R2's ledger: an earlier one). */
const TIMER = 'dedalo-ts-watchdog@.timer';
const TIMER_PATH = `/etc/systemd/system/${TIMER}`;

function stampBuild(tree: string, build: { sha: string; date: string }): void {
	mkdirSync(dirname(join(tree, BUILD_INFO_PATH)), { recursive: true });
	writeFileSync(join(tree, BUILD_INFO_PATH), `${build.sha} ${build.date} v7.0.0-test\n`);
}

/** demo installed and its source stamped R1; a copy of that source as R2, whose TIMER render changed. */
async function twoBuilds(): Promise<{ host: ScratchHost; r2: string }> {
	const host = await installed();
	stampBuild(host.source, R1);
	const r2 = join(dirname(host.source), 'source_r2');
	cpSync(host.source, r2, { recursive: true });
	stampBuild(r2, R2);
	const template = join(r2, `deploy/systemd/${TIMER}`);
	writeFileSync(template, `${readFileSync(template, 'utf8')}# R2: a later build's render\n`);
	return { host, r2 };
}

/** demo's refresh from `source` (R1 = the host's own source), optionally a deliberate downgrade. */
function refreshFrom(host: ScratchHost, source: string, allowDowngrade = false) {
	return refreshInstanceUnits(INSTANCE, { ...depsOf(host), source, allowDowngrade });
}

function writerShaOf(host: ScratchHost, template: string): string | null | undefined {
	return readTemplateWriters(fsOf(host))[template]?.build_sha;
}

describe('review A #10: a deliberate --allow-downgrade goes back over a later writer', () => {
	test('refused without the flag (the sentence names it); with it the R1 render is written and recorded; an absent one too', async () => {
		const { host, r2 } = await twoBuilds();
		expect(refreshFrom(host, r2).upgraded).toEqual([TIMER_PATH]);
		expect(writerShaOf(host, TIMER)).toBe(R2.sha);
		const r2Bytes = read(host, TIMER_PATH);
		// the rollback without the flag: refused, the flag named, nothing written
		expect(() => refreshFrom(host, host.source)).toThrow(
			/runs an older release[\s\S]*the same re-render with --allow-downgrade/,
		);
		expect(read(host, TIMER_PATH)).toBe(r2Bytes);
		// RED before: refused even with --allow-downgrade — no route back but hand-editing root's record
		const back = refreshFrom(host, host.source, true);
		expect(back.upgraded).toEqual([TIMER_PATH]);
		expect(read(host, TIMER_PATH)).toBe(
			renderTemplate(
				TIMER,
				osRowById(SCENE_VARIANT.os) as NonNullable<ReturnType<typeof osRowById>>,
				host.source,
			),
		);
		expect(writerShaOf(host, TIMER)).toBe(R1.sha);
		// an ABSENT template a later writer last wrote: the flag writes it too
		refreshFrom(host, r2);
		rmSync(join(host.root, TIMER_PATH));
		expect(() => refreshFrom(host, host.source)).toThrow(/runs an older release/);
		expect(refreshFrom(host, host.source, true).written).toEqual([TIMER_PATH]);
		expect(writerShaOf(host, TIMER)).toBe(R1.sha);
	});

	test('control: another instance that runs the later release (or one whose release root cannot read) keeps the refusal, named', async () => {
		const { host, r2 } = await twoBuilds();
		refreshFrom(host, r2);
		plantRecordedSibling(host, 'other');
		expect(() => refreshFrom(host, host.source, true)).toThrow(
			/--allow-downgrade cannot take them back: other \(it has no release record root can read/,
		);
		put(
			host,
			provenancePath('/opt/dedalo/instances/other/bin'),
			renderProvenance({
				release: installerIdentity().version,
				build_sha: R2.sha,
				build_date: R2.date,
			}),
		);
		expect(() => refreshFrom(host, host.source, true)).toThrow(
			/--allow-downgrade cannot take them back: other \(it runs a later release/,
		);
		// the sibling back on R1: the downgrade goes through
		put(
			host,
			provenancePath('/opt/dedalo/instances/other/bin'),
			renderProvenance({
				release: installerIdentity().version,
				build_sha: R1.sha,
				build_date: R1.date,
			}),
		);
		expect(refreshFrom(host, host.source, true).upgraded).toEqual([TIMER_PATH]);
	});
});

describe('review A #18: the template judgement, writes and record are ONE host-wide critical section', () => {
	/** Another process's re-render of demo from `source` (a second PID: the lock tells holders apart by process). */
	function childRefresh(host: ScratchHost, source: string): string {
		const script = join(import.meta.dir, '../helpers/refresh_units_child.ts');
		const child = Bun.spawnSync([process.execPath, script, host.root, source, INSTANCE], {
			env: process.env,
			stdout: 'pipe',
			stderr: 'pipe',
		});
		return `${child.stdout.toString().trim()}${child.stderr.toString().trim()}`;
	}

	test('a later re-render interleaved after an older one judged is refused; afterwards it writes, and the older one refuses "newer"', async () => {
		const { host, r2 } = await twoBuilds();
		rmSync(join(host.root, TIMER_PATH)); // the older (R1) re-render judges it absent: it will write it
		let interleaved = '';
		const older = refreshInstanceUnits(
			INSTANCE,
			{ ...depsOf(host), source: host.source },
			{
				// R1 judged, not written yet: the later (R2) re-render runs now, in another process
				beforeSite: () => {
					interleaved = childRefresh(host, r2);
				},
			},
		);
		// RED without the lock: R2 ran to the end (wrote and recorded its timer), then R1
		// wrote its render over it and recorded itself — the later instance silently downgraded
		expect(interleaved).toContain('holds the host-wide template lock');
		expect(older.written).toEqual([TIMER_PATH]);
		expect(writerShaOf(host, TIMER)).toBe(R1.sha);
		// released: the later re-render now writes, and the older one is judged after it
		expect(childRefresh(host, r2)).toBe('ran');
		expect(read(host, TIMER_PATH)).toContain('# R2: a later build');
		expect(writerShaOf(host, TIMER)).toBe(R2.sha);
		expect(() => refreshFrom(host, host.source)).toThrow(/runs an older release/);
	});

	test("an install's host_units waits for a live holder, then refuses naming it: no template written", async () => {
		const host = sceneHost(base);
		const holder = Bun.spawn(['sleep', '30']);
		put(
			host,
			'/var/lib/dedalo-install/template-lock/install.lock',
			JSON.stringify({ pid: holder.pid, host: hostname(), started_at: 'then', mode: 'fresh' }),
		);
		let clock = 0;
		const run = await runHost(host, freshRequest(productionPlan(SCENE_VARIANT).planFile), {
			now: () => {
				clock += 60_000;
				return clock;
			},
		});
		holder.kill();
		expect(run.outcome.result).toBe('failed');
		expect(run.outcome.failedStep).toBe('host_units');
		expect(run.outcome.message).toContain('holds the host-wide template lock');
		expect(run.outcome.message).toContain(`pid ${holder.pid}`);
		expect(fsOf(host).exists(TIMER_PATH)).toBe(false);
	});
});

describe('review A #21: the last instance removed forgets the template writers', () => {
	test('abort of the only instance: templates and their record gone; control: another entry using them keeps both', async () => {
		const plan = productionPlan(SCENE_VARIANT).plan;
		const host = await installed();
		expect(Object.keys(readTemplateWriters(fsOf(host))).length).toBe(UNIT_TEMPLATES.length);
		expect((await runHost(host, laterRequest('abort', plan))).outcome.result).toBe('aborted');
		expect(fsOf(host).exists(TIMER_PATH)).toBe(false);
		// RED with the forget call removed: the record still names writers of templates no longer there
		expect(fsOf(host).exists(TEMPLATE_PROVENANCE_PATH)).toBe(false);
		// control
		const kept = await installed();
		plantStaleSibling(kept, 'other');
		expect((await runHost(kept, laterRequest('abort', plan))).outcome.result).toBe('aborted');
		expect(fsOf(kept).exists(TIMER_PATH)).toBe(true);
		expect(Object.keys(readTemplateWriters(fsOf(kept))).length).toBe(UNIT_TEMPLATES.length);
	});
});

/**
 * The abort with a live template-lock holder, on a scene WITHOUT SELinux: host_selinux's
 * undo takes the template lock only where SELinux applies (RCZ-038's module refcount), so
 * the refusal here is host_units' own (review 2 #1 — the undo used to take it everywhere,
 * refused first, and this gate could not see host_units' lock). An EL scene's refusal at
 * host_selinux is the second case.
 */
const PLAIN_VARIANT = HOST_VARIANTS.find((variant) => !variant.os.startsWith('el')) as HostVariant;
const SELINUX_VARIANT = HOST_VARIANTS.find((variant) => variant.os.startsWith('el')) as HostVariant;

async function abortWithTemplateHolder(
	variant: HostVariant,
): Promise<Awaited<ReturnType<typeof runHost>> & { host: ScratchHost }> {
	const plan = productionPlan(variant).plan;
	const host = await installed(variant);
	const holder = Bun.spawn(['sleep', '30']);
	put(
		host,
		'/var/lib/dedalo-install/template-lock/install.lock',
		JSON.stringify({ pid: holder.pid, host: hostname(), started_at: 'then', mode: 'fresh' }),
	);
	let clock = 0;
	try {
		const abort = await runHost(host, laterRequest('abort', plan), {
			now: () => {
				clock += 60_000;
				return clock;
			},
		});
		return { ...abort, host };
	} finally {
		holder.kill();
	}
}

test("the last instance's template removal waits for the template lock too: with a live holder it removes nothing", async () => {
	expect(PLAIN_VARIANT).toBeDefined();
	const abort = await abortWithTemplateHolder(PLAIN_VARIANT);
	expect(abort.outcome.failedStep).toBe('host_units');
	expect(abort.outcome.message).toContain('holds the host-wide template lock');
	expect(fsOf(abort.host).exists(TIMER_PATH)).toBe(true);
	expect(Object.keys(readTemplateWriters(fsOf(abort.host))).length).toBe(UNIT_TEMPLATES.length);
});

test('on an SELinux host the module refcount waits for the template lock first: host_selinux refuses, nothing shared removed', async () => {
	expect(SELINUX_VARIANT).toBeDefined();
	const abort = await abortWithTemplateHolder(SELINUX_VARIANT);
	expect(abort.outcome.failedStep).toBe('host_selinux');
	expect(abort.outcome.message).toContain('holds the host-wide template lock');
	expect(fsOf(abort.host).exists(TIMER_PATH)).toBe(true);
	expect(Object.keys(readTemplateWriters(fsOf(abort.host))).length).toBe(UNIT_TEMPLATES.length);
});
