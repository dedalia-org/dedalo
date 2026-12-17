/**
 * ROOT'S AUDIT-ROTATOR COPY (RCY-100, RCY-259) — src/provision/audit_rotator.ts, plan.ts
 * planAuditRotator / agentTreeTrustRefusals, render/audit_rotate.ts.
 *
 * THE ROOT-UNIT CENSUS (outcome, over every renderer and several layouts, the home layout
 * included): every rendered systemd unit that runs as root runs a program, reads its bunfig and
 * entry, and works in a directory that are ALL under root's own host directory — never under a
 * home tree, never agent_dir, never bun_bin. A home given back to the site account can then no
 * longer hand root its bytes. Since RCZ-057 (owner ruling 2026-12-16) the census also takes the
 * units of the ROOT-REACHING account — the agent (its configtest grant reaches root) — which now
 * run root's agent runtime copy under the same host directory.
 *
 * THE CLOSURE: AUDIT_ROTATOR_FILES is exactly the value-import closure of audit_rotate_main.ts,
 * with no package import and src/config.ts outside it (root's oneshot has no node_modules, no env).
 *
 * THE SOURCE: root copies from agent_dir, so EVERY entry of agent_dir's tree must be root's and
 * not group/world-writable (RCY-259), not only the top directory and the agent's entry.
 */
import { describe, expect, test } from 'bun:test';
import { copyFileSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import { scratchDir } from '../../../test/helpers/scratch_dir';
import { runtimeLinkVerdict } from '../src/provision/agent_runtime';
import {
	AUDIT_ROTATOR_ENTRY,
	AUDIT_ROTATOR_FILES,
	auditRotatorDecision,
	renderAuditRotatorVersion,
} from '../src/provision/audit_rotator';
import { MAP_GRAMMAR } from '../src/provision/host_map_renderer';
import {
	type AgentLayout,
	derive,
	HOME_TREES,
	type HostDeclaration,
	SYSTEMD_FLOOR,
} from '../src/provision/layout';
import {
	type HostState,
	PlanRefused,
	plan,
	RENDERERS,
	type RuntimeInstallAction,
	renderAll,
} from '../src/provision/plan';
import { auditRotateUnitBody } from '../src/provision/render/audit_rotate';
import { floorRow } from '../src/provision/render/systemd_floors';
import { PENDING_FACTS } from '../src/provision/render/types';
import { selinuxRules } from '../src/provision/selinux';
import { tlsDeclaration, unixDeclaration } from './fixtures/provision_declaration';
import { FakeHost } from './support/provision_fake_host';

const PACKAGE = join(import.meta.dir, '..');
const HOME = '/home/museum.example.org';
const D1 = '1'.repeat(64);
const D2 = '2'.repeat(64);

/* ── the closure (the same walker as tests/provision_host_map_renderer.test.ts) ───────── */

const STATIC = /^\s*(?:import|export)\b([^'"]*?)from\s+['"]([^'"]+)['"]/gm;
const BARE = /^\s*import\s+['"]([^'"]+)['"]/gm;
const DYNAMIC = /\b(?:import|require)\(\s*['"]([^'"]+)['"]\s*\)/g;
/** The renderer gate's one named exemption: exec.ts's lazy agentConfig() require, never reached by root's entries. */
const LAZY_EXEMPT: Readonly<Record<string, string>> = { 'src/exec.ts': './config' };

function typeOnly(clause: string): boolean {
	if (/^\s*type\b/.test(clause)) return true;
	const named = /\{([^}]*)\}/.exec(clause);
	if (named === null || /^\s*\w/.test(clause.replace(/\{[^}]*\}/, '').replace(/,/g, '')))
		return false;
	const members = (named[1] ?? '')
		.split(',')
		.map((m) => m.trim())
		.filter(Boolean);
	return members.length > 0 && members.every((m) => m.startsWith('type '));
}

function closure(entry: string): { files: string[]; packages: string[] } {
	const seen = new Set<string>();
	const packages = new Set<string>();
	const queue = [entry];
	while (queue.length > 0) {
		const file = queue.shift() as string;
		if (seen.has(file)) continue;
		seen.add(file);
		const source = readFileSync(join(PACKAGE, file), 'utf8');
		const specs: string[] = [];
		for (const m of source.matchAll(STATIC)) if (!typeOnly(m[1] ?? '')) specs.push(m[2] ?? '');
		for (const m of source.matchAll(BARE)) specs.push(m[1] ?? '');
		for (const m of source.matchAll(DYNAMIC))
			if (LAZY_EXEMPT[file] !== m[1]) specs.push(m[1] ?? '');
		for (const spec of specs) {
			if (spec.startsWith('node:') || spec.startsWith('bun:')) continue;
			if (!spec.startsWith('.')) {
				packages.add(`${file} → ${spec}`);
				continue;
			}
			const target = relative(PACKAGE, resolve(dirname(join(PACKAGE, file)), spec));
			queue.push(target.endsWith('.ts') || target.endsWith('.json') ? target : `${target}.ts`);
		}
	}
	return { files: [...seen].sort(), packages: [...packages].sort() };
}

describe('the audit rotator closure', () => {
	test('AUDIT_ROTATOR_FILES is exactly the value-import closure of audit_rotate_main.ts; no package, no config', () => {
		const { files, packages } = closure(AUDIT_ROTATOR_ENTRY);
		expect(files).toEqual([...AUDIT_ROTATOR_FILES]);
		expect([...AUDIT_ROTATOR_FILES]).toEqual([...AUDIT_ROTATOR_FILES].sort());
		expect(packages).toEqual([]);
		expect(files).not.toContain('src/config.ts');
	});
});

/* ── the root-unit census ─────────────────────────────────────────────────────────── */

function homeDecl(extra: Partial<HostDeclaration> = {}): HostDeclaration {
	return {
		...unixDeclaration(),
		agent_dir: `${HOME}/host_agent`,
		state_root: `${HOME}/dedalo`,
		bun_bin: `${HOME}/.bun/bin/bun`,
		site: { domain: 'museum.example.org', fpm: { flavor: 'debian', version: '8.2' } },
		...extra,
	};
}

const LAYOUTS: ReadonlyArray<readonly [string, AgentLayout]> = [
	['unix', derive(unixDeclaration())],
	['tls', derive(tlsDeclaration())],
	['home layout (apache)', derive(homeDecl())],
	[
		'home layout (nginx conf_d)',
		derive(homeDecl({ web: { server: 'nginx', unit: 'nginx', nginx_map: 'conf_d' } })),
	],
];

interface RootUnit {
	readonly path: string;
	readonly paths: readonly string[];
}

/**
 * Every unit run by root or by a root-reaching account (`reaching`: the agent — RCZ-057): its
 * program, its absolute path arguments (`--config=<p>` included) and its working directory.
 */
function rootUnits(
	artifacts: readonly { readonly path: string; readonly body: string }[],
	reaching: readonly string[] = [],
): RootUnit[] {
	const out: RootUnit[] = [];
	for (const art of artifacts) {
		const body = art.body;
		if (!/^\[Service\]$/m.test(body)) continue;
		const user = /^User=(.*)$/m.exec(body)?.[1] ?? 'root';
		if (user !== 'root' && !reaching.includes(user)) continue;
		const paths: string[] = [];
		for (const line of body.split('\n')) {
			const exec = /^Exec[A-Za-z]*=[-@+!:]*(.*)$/.exec(line);
			if (exec !== null) {
				for (const word of (exec[1] ?? '').split(/\s+/)) {
					const path = word.replace(/^--[a-z-]+=/, '');
					if (path.startsWith('/')) paths.push(path);
				}
			}
			const cwd = /^WorkingDirectory=-?(.*)$/.exec(line);
			if (cwd !== null) paths.push(cwd[1] ?? '');
		}
		out.push({ path: art.path, paths });
	}
	return out;
}

/**
 * THE CENSUS (one function: the per-layout legs and the planted-body control both run it — review
 * of 3b21825d40 S3): every root unit's path that is not under `<host_base>/`, under a home tree,
 * in agent_dir or the pinned Bun; the rotate unit's audit directory is DATA (an argument), not code.
 */
function rootUnitViolations(
	layout: AgentLayout,
	artifacts = renderAll(layout, PENDING_FACTS, RENDERERS),
): string[] {
	const out: string[] = [];
	for (const unit of rootUnits(artifacts, [layout.identity.agentUser])) {
		if (unit.paths.length === 0) out.push(`${unit.path}: no path seen (the parse went blind)`);
		const rotate = unit.path.endsWith('-audit-rotate.service');
		for (const path of unit.paths) {
			if (rotate && path === layout.state.audit) continue;
			const bad =
				!path.startsWith(`${layout.host.base}/`) ||
				HOME_TREES.test(path) ||
				path === layout.agentDir ||
				path.startsWith(`${layout.agentDir}/`) ||
				path === layout.bunBin;
			if (bad) out.push(`${unit.path}: ${path}`);
		}
	}
	return out;
}

/**
 * THE CLOSURE BY OUTCOME (review of 3b21825d40, S3): the census above reads import spellings and a
 * hand-kept LAZY_EXEMPT; this RUNS the entry from a copy holding exactly AUDIT_ROTATOR_FILES and an
 * empty bunfig, as the unit does. A module the closure misses — a shape the regexes do not parse,
 * or the lazy './config' edge becoming reachable — is 'Cannot find module' here, not hourly on a host.
 */
describe('the copy runs from AUDIT_ROTATOR_FILES alone', () => {
	const PACKAGE = join(import.meta.dir, '..');
	const copyOf = (): string => {
		const dir = scratchDir('dd_audit_rotator_copy', { realpath: true });
		for (const rel of AUDIT_ROTATOR_FILES) {
			mkdirSync(dirname(join(dir, rel)), { recursive: true });
			copyFileSync(join(PACKAGE, rel), join(dir, rel));
		}
		writeFileSync(join(dir, 'empty.bunfig.toml'), '');
		return dir;
	};
	const bun = (dir: string, args: string[]) =>
		Bun.spawnSync(
			[
				process.execPath,
				'--no-env-file',
				'--no-install',
				`--config=${join(dir, 'empty.bunfig.toml')}`,
				...args,
			],
			{
				cwd: dir,
				env: { PATH: '/usr/bin:/bin' },
			},
		);

	test.if(process.getuid?.() !== 0)(
		"the unit's command line: every static import resolves (the non-root refusal, 2)",
		() => {
			const dir = copyOf();
			try {
				mkdirSync(join(dir, 'audit'));
				const run = bun(dir, [
					join(dir, AUDIT_ROTATOR_ENTRY),
					'verify',
					'--audit-dir',
					join(dir, 'audit'),
				]);
				expect(run.stderr.toString()).not.toContain('Cannot find module');
				expect(run.exitCode).toBe(2);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		},
	);

	test("a whole rotation through the copy's own modules, chattr through its own exec door (spawner recorded)", () => {
		const dir = copyOf();
		try {
			const audit = join(dir, 'audit');
			mkdirSync(audit);
			writeFileSync(
				join(audit, 'audit.jsonl'),
				'{"ts":"2026-10-01T00:00:00.000Z","actor":"drill","action":"x","outcome":"ok"}\n',
				{ mode: 0o600 },
			);
			const script = join(dir, 'drive.ts');
			writeFileSync(
				script,
				[
					"import { chmodSync, fsyncSync } from 'node:fs';",
					"import { rotateAudit, verifyChain } from './src/audit_chain';",
					"import { auditAttrExec } from './src/exec';",
					'const calls: string[] = [];',
					'const spawner = { run: (argv: string[]) => { calls.push(argv.slice(0, 2).join(" ")); return { code: 0, stdout: "", stderr: "" }; } };',
					'const io = { attr: auditAttrExec(spawner as never), seize: (p: string) => chmodSync(p, 0o400), sync: (fd: number) => fsyncSync(fd),',
					"  now: () => new Date('2026-12-06T00:00:00Z'), settle: () => {}, say: () => {} };",
					`const head = rotateAudit(${JSON.stringify(audit)}, io);`,
					`console.log(JSON.stringify({ seq: head?.seq, ok: verifyChain(${JSON.stringify(audit)}).ok, calls }));`,
				].join('\n'),
			);
			const run = bun(dir, [script]);
			expect(run.stderr.toString()).not.toContain('Cannot find module');
			const out = JSON.parse(run.stdout.toString().trim().split('\n').at(-1) ?? '{}');
			expect(out.seq).toBe(1);
			expect(out.ok).toBe(true);
			expect(out.calls).toContain('chattr +i');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("the root-unit census (RCY-100): root runs only what is under root's own host directory", () => {
	for (const [name, layout] of LAYOUTS) {
		test(name, () => {
			// anti-vacuity: the audit rotation is every instance's root unit, the agent unit its root-reaching one
			const units = rootUnits(renderAll(layout, PENDING_FACTS, RENDERERS), [
				layout.identity.agentUser,
			]);
			expect(units.map((u) => u.path).some((p) => p.endsWith('-audit-rotate.service'))).toBe(true);
			expect(units.map((u) => u.path)).toContain(layout.agentUnitPath);
			expect(rootUnitViolations(layout)).toEqual([]);
		});
	}

	test('the census names a unit that runs agent_dir code with the pinned Bun (the same function, a planted body)', () => {
		const layout = LAYOUTS[2]?.[1] as AgentLayout;
		const planted = auditRotateUnitBody(layout).replace(
			/^ExecStart=.*$/m,
			`ExecStart=${layout.bunBin} --no-env-file ${layout.agentDir}/src/audit_rotate_main.ts rotate --audit-dir ${layout.state.audit}`,
		);
		const artifacts = renderAll(layout, PENDING_FACTS, RENDERERS).map((a) =>
			a.path.endsWith('-audit-rotate.service') ? { ...a, body: planted } : a,
		);
		const found = rootUnitViolations(layout, artifacts).join('\n');
		expect(found).toContain(`: ${layout.bunBin}`);
		expect(found).toContain(`: ${layout.agentDir}/src/audit_rotate_main.ts`);
		expect(found).not.toContain(`: ${layout.state.audit}`);
	});

	test('the rotate unit runs the copy with --config=<its empty bunfig>, from the copy', () => {
		const layout = LAYOUTS[2]?.[1] as AgentLayout;
		const body = auditRotateUnitBody(layout);
		const dir = layout.auditRotatorDir;
		expect(body).toContain(
			`ExecStart=${dir}/bun --no-env-file --no-install --config=${dir}/empty.bunfig.toml ${dir}/src/audit_rotate_main.ts rotate --audit-dir ${layout.state.audit}\n`,
		);
		expect(body).toContain(`WorkingDirectory=${dir}\n`);
	});

	test('RCZ-052: the root rotate unit gets no /dev and only the capabilities a rotation uses', () => {
		for (const [, layout] of LAYOUTS) {
			const lines = auditRotateUnitBody(layout as AgentLayout).split('\n');
			expect(lines).toContain('PrivateDevices=yes');
			expect(lines.filter((line) => line.startsWith('CapabilityBoundingSet='))).toEqual([
				'CapabilityBoundingSet=CAP_CHOWN CAP_DAC_OVERRIDE CAP_FOWNER CAP_LINUX_IMMUTABLE',
			]);
		}
	});

	// RCZ-047 follow-up: a rotator KILLED inside its closed window (the agent still running) reruns
	// recovery at once; a BROKEN (1) or refused (2) verdict never loops. Oneshot + Restart= is 244+.
	test('a killed rotation is rerun: Restart=on-abnormal, RestartSec=30s — never always/on-failure; the form dated 244 ≤ the floor', () => {
		for (const [, layout] of LAYOUTS) {
			const lines = auditRotateUnitBody(layout as AgentLayout).split('\n');
			expect(lines).toContain('Type=oneshot');
			expect(lines.filter((line) => /^Restart(Sec)?=/.test(line))).toEqual([
				'Restart=on-abnormal',
				'RestartSec=30s',
			]);
		}
		expect(floorRow('Restart=on-abnormal')?.since).toBe(244);
		expect(244).toBeLessThanOrEqual(SYSTEMD_FLOOR);
	});

	test("SELinux: the copy is usr_t, its bun bin_t (the renderer copy's labels)", () => {
		const layout = LAYOUTS[0]?.[1] as AgentLayout;
		const rules = selinuxRules(layout).map((r) => [r.row, r.path, r.type]);
		// On the REAL directory, never `current` (a context matches the resolved path): every version's Bun.
		expect(rules).toContainEqual(['Q', layout.auditRotatorRoot, 'usr_t']);
		expect(rules).toContainEqual(['Q/bun', layout.auditRotatorRoot, 'bin_t']);
		expect(selinuxRules(layout).find((r) => r.row === 'Q/bun')?.spec).toBe(
			`${layout.auditRotatorRoot}/[0-9a-f]{64}/bun`,
		);
	});
});

/* ── the plan: the copy installed, and the tree it is copied from judged ──────────────── */

/** A root copy as observed with no `current` link: `installed` the VERSION text the decision reads (agent_runtime.ts). */
function observedCopy(
	installed: string | null,
	ownDigest: string | null,
): NonNullable<HostState['auditRotator']> {
	return { installed, ownDigest, active: null, linkProblem: null, entries: [] };
}

function refusalsOf(l: AgentLayout, state: HostState): readonly string[] {
	try {
		plan(l, state);
	} catch (error) {
		if (error instanceof PlanRefused) return error.reasons;
		throw error;
	}
	return [];
}

describe("plan: root's audit-rotator copy", () => {
	test('installed when absent or another digest, never when the same; refused when agent_dir is not whole', () => {
		const l = derive(unixDeclaration());
		const state = new FakeHost(l).state();
		const install = plan(l, { ...state, auditRotator: observedCopy(null, D1) }).find(
			(a) => a.op === 'runtime-install' && (a as RuntimeInstallAction).root === l.auditRotatorRoot,
		) as RuntimeInstallAction;
		// A fresh version directory switched in through `current` (coordinator ruling 2026-12-17); the
		// rotator's digest counts its Bun.
		expect(install).toMatchObject({
			dir: join(l.auditRotatorRoot, D1),
			link: l.auditRotatorDir,
			sourceDir: l.agentDir,
			bun: l.bunBin,
			bunInDigest: true,
			why: 'absent',
		});
		expect(l.auditRotatorDir).toBe(join(l.auditRotatorRoot, 'current'));
		expect(install.files).toEqual([...AUDIT_ROTATOR_FILES]);
		expect(install.subdirs).toEqual(['src', 'src/instance', 'src/media', 'src/provision']);
		expect(JSON.parse(install.versionBody)).toEqual({ digest: D1, from: l.instance, grammar: 1 });
		const same = renderAuditRotatorVersion(D1, l.instance);
		const other = renderAuditRotatorVersion(D2, 'other');
		const installs = (installed: string | null) =>
			plan(l, { ...state, auditRotator: observedCopy(installed, D1) }).filter(
				(a) =>
					a.op === 'runtime-install' && (a as RuntimeInstallAction).root === l.auditRotatorRoot,
			).length;
		expect(installs(same)).toBe(0);
		expect(installs(other)).toBe(1);
		expect(installs('not json')).toBe(1);
		expect(
			refusalsOf(l, { ...state, auditRotator: observedCopy(null, null) }).join('\n'),
		).toContain("the audit rotator's files could not be read whole");
	});

	// Coordinator review of the versioned copies, finding 2: a `current` that is not root's switch (the
	// verdict in the copy's own words) is refused — nothing installed or removed under the copy — and
	// said before a source that cannot be read whole (as the runtime's).
	test("a `current` that is not root's switch: refused in the rotator's words (the plan refused: nothing runs), said before the source's refusal", () => {
		const l = derive(unixDeclaration());
		const state = new FakeHost(l).state();
		// The link is not root's own (uid 1000): another account could have pointed it anywhere.
		const facts = {
			type: 'symlink' as const,
			uid: 1000,
			text: D2,
			named: { type: 'dir' as const, uid: 0, mode: 0o755 },
		};
		const verdict = runtimeLinkVerdict(l.auditRotatorDir, facts, 0, "root's audit rotator copy");
		expect(verdict.problem).toContain(`root's audit rotator copy: its link '${l.auditRotatorDir}'`);
		const broken = {
			...observedCopy(null, D1),
			linkProblem: verdict.problem,
			entries: [
				{ name: 'current', type: 'symlink' as const },
				{ name: 'bun', type: 'file' as const },
			],
		};
		expect(refusalsOf(l, { ...state, auditRotator: broken })).toContain(verdict.problem as string);
		const both = refusalsOf(l, { ...state, auditRotator: { ...broken, ownDigest: null } });
		expect(both).toContain(verdict.problem as string);
		expect(both.join('\n')).not.toContain("the audit rotator's files could not be read whole");
	});

	test('auditRotatorDecision: per instance, any other digest is replaced (no grammar ordering)', () => {
		expect(auditRotatorDecision(null, D1)).toEqual({ install: true, why: 'absent' });
		expect(auditRotatorDecision(renderAuditRotatorVersion(D2, 'test'), D1)).toEqual({
			install: true,
			why: 'digest',
		});
		expect(auditRotatorDecision(renderAuditRotatorVersion(D1, 'test'), D1)).toEqual({
			install: false,
			why: 'same',
		});
		const higher = JSON.stringify({ digest: D2, from: 'test', grammar: MAP_GRAMMAR + 5 });
		expect(auditRotatorDecision(higher, D1)).toEqual({ install: true, why: 'digest' });
	});

	test('the root directory and its per-instance real directory are created root 0755 — never `current` (the install switches it)', () => {
		const l = derive(unixDeclaration());
		const made = plan(l, new FakeHost(l).state())
			.filter((a) => a.op === 'mkdir')
			.map((a) => [(a as { path: string }).path, (a as { mode: number }).mode]);
		expect(made).toEqual(
			expect.arrayContaining([
				[l.host.auditRotatorBase, 0o755],
				[l.auditRotatorRoot, 0o755],
			]),
		);
		expect(made.some(([path]) => path === l.auditRotatorDir)).toBe(false);
	});
});

describe("plan: every entry of agent_dir is root's (RCY-259)", () => {
	const cases: ReadonlyArray<readonly [string, number, number, string]> = [
		['a closure file owned by the copying account', 0o644, 1000, 'owned by uid 1000, not root'],
		['a closure file left group-writable', 0o664, 0, 'group- or world-writable'],
		['a deep node_modules file world-writable', 0o646, 0, 'group- or world-writable'],
	];
	for (const [name, mode, uid, why] of cases) {
		test(`${name} → refused, naming it`, () => {
			const l = derive(unixDeclaration());
			const host = new FakeHost(l);
			const path = name.includes('node_modules')
				? join(l.agentDir, 'node_modules', 'zod', 'index.js')
				: join(l.agentDir, 'src', 'audit_chain.ts');
			host.seedFile(path, 'x', mode, uid, 0);
			const reasons = refusalsOf(l, host.state()).join('\n');
			expect(reasons).toContain(
				`agent_dir '${l.agentDir}' holds 1 entry a non-root principal could replace`,
			);
			expect(reasons).toContain(`'${path}' (${why}`);
		});
	}

	test('a root-owned, read-only tree is not refused by it (control)', () => {
		const l = derive(unixDeclaration());
		const host = new FakeHost(l);
		host.seedFile(join(l.agentDir, 'src', 'audit_chain.ts'), 'x', 0o644, 0, 0);
		expect(refusalsOf(l, host.state()).join('\n')).not.toContain(
			'a non-root principal could replace',
		);
	});
});
