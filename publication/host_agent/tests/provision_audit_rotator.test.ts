/**
 * ROOT'S AUDIT-ROTATOR COPY (RCY-100, RCY-259) — src/provision/audit_rotator.ts, plan.ts
 * planAuditRotator / agentTreeTrustRefusals, render/audit_rotate.ts.
 *
 * THE ROOT-UNIT CENSUS (outcome, over every renderer and several layouts, the home layout
 * included): every rendered systemd unit that runs as root runs a program, reads its bunfig and
 * entry, and works in a directory that are ALL under root's own host directory — never under a
 * home tree, never agent_dir, never bun_bin. A home given back to the site account can then no
 * longer hand root its bytes.
 *
 * THE CLOSURE: AUDIT_ROTATOR_FILES is exactly the value-import closure of audit_rotate_main.ts,
 * with no package import and src/config.ts outside it (root's oneshot has no node_modules, no env).
 *
 * THE SOURCE: root copies from agent_dir, so EVERY entry of agent_dir's tree must be root's and
 * not group/world-writable (RCY-259), not only the top directory and the agent's entry.
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import {
	AUDIT_ROTATOR_ENTRY,
	AUDIT_ROTATOR_FILES,
	auditRotatorDecision,
	renderAuditRotatorVersion,
} from '../src/provision/audit_rotator';
import { MAP_GRAMMAR } from '../src/provision/host_map_renderer';
import { type AgentLayout, derive, HOME_TREES, type HostDeclaration } from '../src/provision/layout';
import {
	type HostState,
	PlanRefused,
	plan,
	type RendererInstallAction,
	RENDERERS,
	renderAll,
} from '../src/provision/plan';
import { auditRotateUnitBody } from '../src/provision/render/audit_rotate';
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
	if (named === null || /^\s*\w/.test(clause.replace(/\{[^}]*\}/, '').replace(/,/g, ''))) return false;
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
		for (const m of source.matchAll(DYNAMIC)) if (LAZY_EXEMPT[file] !== m[1]) specs.push(m[1] ?? '');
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
	['home layout (nginx conf_d)', derive(homeDecl({ web: { server: 'nginx', unit: 'nginx', nginx_map: 'conf_d' } }))],
];

interface RootUnit {
	readonly path: string;
	readonly paths: readonly string[];
}

/** Every root-run unit's program, its absolute path arguments (`--config=<p>` included) and its working directory. */
function rootUnits(layout: AgentLayout): RootUnit[] {
	const out: RootUnit[] = [];
	for (const art of renderAll(layout, PENDING_FACTS, RENDERERS)) {
		const body = art.body;
		if (!/^\[Service\]$/m.test(body)) continue;
		const user = /^User=(.*)$/m.exec(body)?.[1] ?? 'root';
		if (user !== 'root') continue;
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

describe('the root-unit census (RCY-100): root runs only what is under root\'s own host directory', () => {
	for (const [name, layout] of LAYOUTS) {
		test(name, () => {
			const units = rootUnits(layout);
			// anti-vacuity: the audit rotation is every instance's root unit
			expect(units.map((u) => u.path).some((p) => p.endsWith('-audit-rotate.service'))).toBe(true);
			for (const unit of units) {
				expect(unit.paths.length).toBeGreaterThan(0);
				const rotate = unit.path.endsWith('-audit-rotate.service');
				for (const path of unit.paths) {
					const where = `${unit.path}: ${path}`;
					// the audit directory it rotates is DATA, an argument; everything else is code or its cwd
					if (rotate && path === layout.state.audit) continue;
					expect(path.startsWith(`${layout.host.base}/`), where).toBe(true);
					expect(HOME_TREES.test(path), where).toBe(false);
					expect(path === layout.agentDir || path.startsWith(`${layout.agentDir}/`), where).toBe(false);
					expect(path === layout.bunBin, where).toBe(false);
				}
			}
		});
	}

	test('the census sees a unit that runs agent_dir code (anti-vacuity on a planted body)', () => {
		const layout = LAYOUTS[2]?.[1] as AgentLayout;
		const planted = auditRotateUnitBody(layout).replace(
			/^ExecStart=.*$/m,
			`ExecStart=${layout.bunBin} --no-env-file ${layout.agentDir}/src/audit_rotate_main.ts rotate --audit-dir ${layout.state.audit}`,
		);
		const exec = /^ExecStart=(.*)$/m.exec(planted)?.[1] ?? '';
		const offending = exec.split(/\s+/).filter((w) => w.startsWith('/') && !w.startsWith(`${layout.host.base}/`));
		expect(offending).toContain(layout.bunBin);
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

	test('SELinux: the copy is usr_t, its bun bin_t (the renderer copy\'s labels)', () => {
		const layout = LAYOUTS[0]?.[1] as AgentLayout;
		const rules = selinuxRules(layout).map((r) => [r.row, r.path, r.type]);
		expect(rules).toContainEqual(['Q', layout.auditRotatorDir, 'usr_t']);
		expect(rules).toContainEqual(['Q/bun', `${layout.auditRotatorDir}/bun`, 'bin_t']);
	});
});

/* ── the plan: the copy installed, and the tree it is copied from judged ──────────────── */

function refusalsOf(l: AgentLayout, state: HostState): readonly string[] {
	try {
		plan(l, state);
	} catch (error) {
		if (error instanceof PlanRefused) return error.reasons;
		throw error;
	}
	return [];
}

describe('plan: root\'s audit-rotator copy', () => {
	test('installed when absent or another digest, never when the same; refused when agent_dir is not whole', () => {
		const l = derive(unixDeclaration());
		const state = new FakeHost(l).state();
		const install = plan(l, { ...state, auditRotator: { installed: null, ownDigest: D1 } }).find(
			(a) => a.op === 'renderer-install' && (a as RendererInstallAction).dir === l.auditRotatorDir,
		) as RendererInstallAction;
		expect(install).toMatchObject({ sourceDir: l.agentDir, bun: l.bunBin, why: 'absent' });
		expect(install.files).toEqual([...AUDIT_ROTATOR_FILES]);
		expect(install.subdirs).toEqual(['src', 'src/instance', 'src/media', 'src/provision']);
		expect(JSON.parse(install.versionBody)).toEqual({ digest: D1, from: l.instance, grammar: 1 });
		const same = renderAuditRotatorVersion(D1, l.instance);
		const other = renderAuditRotatorVersion(D2, 'other');
		const installs = (installed: string | null) =>
			plan(l, { ...state, auditRotator: { installed, ownDigest: D1 } }).filter(
				(a) => a.op === 'renderer-install' && (a as RendererInstallAction).dir === l.auditRotatorDir,
			).length;
		expect(installs(same)).toBe(0);
		expect(installs(other)).toBe(1);
		expect(installs('not json')).toBe(1);
		expect(refusalsOf(l, { ...state, auditRotator: { installed: null, ownDigest: null } }).join('\n')).toContain(
			"the audit rotator's files could not be read whole",
		);
	});

	test('auditRotatorDecision: per instance, any other digest is replaced (no grammar ordering)', () => {
		expect(auditRotatorDecision(null, D1)).toEqual({ install: true, why: 'absent' });
		expect(auditRotatorDecision(renderAuditRotatorVersion(D2, 'test'), D1)).toEqual({ install: true, why: 'digest' });
		expect(auditRotatorDecision(renderAuditRotatorVersion(D1, 'test'), D1)).toEqual({ install: false, why: 'same' });
		const higher = JSON.stringify({ digest: D2, from: 'test', grammar: MAP_GRAMMAR + 5 });
		expect(auditRotatorDecision(higher, D1)).toEqual({ install: true, why: 'digest' });
	});

	test('the root directory and its per-instance copy are created root 0755', () => {
		const l = derive(unixDeclaration());
		const made = plan(l, new FakeHost(l).state())
			.filter((a) => a.op === 'mkdir')
			.map((a) => [(a as { path: string }).path, (a as { mode: number }).mode]);
		expect(made).toEqual(expect.arrayContaining([[l.host.auditRotatorBase, 0o755], [l.auditRotatorDir, 0o755]]));
	});
});

describe('plan: every entry of agent_dir is root\'s (RCY-259)', () => {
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
			expect(reasons).toContain(`agent_dir '${l.agentDir}' holds 1 entry a non-root principal could replace`);
			expect(reasons).toContain(`'${path}' (${why}`);
		});
	}

	test('a root-owned, read-only tree is not refused by it (control)', () => {
		const l = derive(unixDeclaration());
		const host = new FakeHost(l);
		host.seedFile(join(l.agentDir, 'src', 'audit_chain.ts'), 'x', 0o644, 0, 0);
		expect(refusalsOf(l, host.state()).join('\n')).not.toContain('a non-root principal could replace');
	});
});
