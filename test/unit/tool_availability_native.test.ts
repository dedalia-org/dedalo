/**
 * TOOL AVAILABILITY FAILS CLOSED — a tool whose server module exists but did
 * not load must be UNavailable, never "always available".
 *
 * The bug this gates: `toolIsAvailable` consulted the module's `isAvailable`
 * hook only when the loader held the module; a failed import (a missing npm
 * dependency — cheerio, 2026-10-07) dropped to the `return true` fallback, so a
 * section-scoped tool (the acquisition tools, gated to one section each) showed
 * in EVERY section's toolbar.
 *
 * Runs in a child process: the extra tool root comes from DEDALO_ADDITIONAL_TOOLS,
 * which the frozen config reads once at import. Fixtures are repo-owned
 * (test/fixtures/tool_roots/availability/) — a tmpdir root is refused by policy.
 * A package LINKED from outside its root is no tool at all (owner decision 2026-12-26): not
 * loaded, not registered, no asset served — with or without a server module (CLIENT_TOOL).
 * LINKED_TOOL is a symlink to linked_packages/ (outside the root) made for the run only:
 * a committed one would stop every release build (release_archive_tripwire).
 * No DB: both decisions are taken before any registry/DB read.
 */

import { describe, expect, test } from 'bun:test';
import { rmSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const FIXTURE_ROOT = join(REPO_ROOT, 'test/fixtures/tool_roots/availability');

const LINKED_TOOL = `tool_zz_linked_${process.pid}`;
const CLIENT_TOOL = `tool_zz_linked_client_${process.pid}`;

function probe(): Record<string, unknown> {
	const script = `
const loader = await import(${JSON.stringify(join(REPO_ROOT, 'src/core/tools/loader.ts'))});
const { toolIsAvailable } = await import(${JSON.stringify(join(REPO_ROOT, 'src/core/tools/registry.ts'))});
const paths = await import(${JSON.stringify(join(REPO_ROOT, 'src/core/tools/paths.ts'))});
const { listToolDirectories } = await import(${JSON.stringify(join(REPO_ROOT, 'src/core/tools/register.ts'))});
// The full availability context (T2-B5 O11-4, d9ced4da7f): the hook judges the
// element's REAL section (sectionTipo) and mode — for a section element both are its own.
const component = (tipo, sectionTipo) => ({ calledClass: 'component_input_text', tipo, sectionTipo, mode: 'edit', isComponent: true, hasToolConfig: false });
const section = (tipo) => ({ calledClass: 'section', tipo, sectionTipo: tipo, mode: 'edit', isComponent: false, hasToolConfig: false });
console.log(JSON.stringify({
	failedRecorded: await loader.toolModuleFailedToLoad('tool_zz_load_fails'),
	healthyRecorded: await loader.toolModuleFailedToLoad('tool_zz_hook_gated'),
	linkedRecorded: await loader.toolModuleFailedToLoad('${LINKED_TOOL}'),
	clientRecorded: await loader.toolModuleFailedToLoad('${CLIENT_TOOL}'),
	clientAvailable: await toolIsAvailable('${CLIENT_TOOL}', section('test3')),
	linkedAssets: ['${LINKED_TOOL}', '${CLIENT_TOOL}'].map((name) => paths.resolveToolAssetPath(name, 'register.json')),
	registrable: listToolDirectories().map((tool) => tool.name).filter((name) => name.startsWith('tool_zz_')),
	linkedAvailable: await toolIsAvailable('${LINKED_TOOL}', section('test3')),
	failedAvailable: await toolIsAvailable('tool_zz_load_fails', section('test3')),
	hookIn: await toolIsAvailable('tool_zz_hook_gated', section('test3')),
	hookOut: await toolIsAvailable('tool_zz_hook_gated', section('test2')),
	// A COMPONENT element: its tipo is NOT its section. The hook must judge the
	// element's REAL section (sectionTipo), never the tipo standing in for it.
	componentIn: await toolIsAvailable('tool_zz_hook_gated', component('test3_zz_component', 'test3')),
	componentOut: await toolIsAvailable('tool_zz_hook_gated', component('test3', 'test2')),
	noModule: await toolIsAvailable('tool_zz_no_module_on_disk', section('test3')),
}));
process.exit(0);`;
	const links = [LINKED_TOOL, CLIENT_TOOL].map((name) => join(FIXTURE_ROOT, name));
	symlinkSync('../linked_packages/tool_zz_linked', links[0] as string);
	symlinkSync('../linked_packages/tool_zz_linked_client', links[1] as string);
	const child = Bun.spawnSync([process.execPath, '-e', script], {
		cwd: REPO_ROOT,
		env: {
			...Bun.env,
			DEDALO_ADDITIONAL_TOOLS: JSON.stringify([{ path: FIXTURE_ROOT, url: '/zz_fixture_tools' }]),
		},
		stdout: 'pipe',
		stderr: 'pipe',
	});
	for (const link of links) rmSync(link);
	expect(child.exitCode, child.stderr.toString()).toBe(0);
	const lines = child.stdout.toString().trim().split('\n');
	return JSON.parse(lines[lines.length - 1] ?? '{}') as Record<string, unknown>;
}

describe('tool availability fails closed on a failed module load', () => {
	const out = probe();

	test('the loader records the failed load, and only that one', () => {
		expect(out.failedRecorded).toBe(true);
		expect(out.healthyRecorded).toBe(false);
	});

	test('a tool whose module failed to load is unavailable', () => {
		expect(out.failedAvailable).toBe(false);
	});

	test('RDA-714: a linked package whose server module the loader refuses is unavailable', () => {
		expect(out.linkedRecorded).toBe(true);
		expect(out.linkedAvailable).toBe(false);
	});

	test('a package linked from outside its root is refused whole: assets, registry, and a client-only one too', () => {
		expect(out.clientRecorded).toBe(true);
		expect(out.clientAvailable).toBe(false);
		expect(out.linkedAssets).toEqual([null, null]);
		expect(out.registrable).toEqual([]);
	});

	test('a loaded module still owns the decision through its hook', () => {
		expect(out.hookIn).toBe(true);
		expect(out.hookOut).toBe(false);
	});

	test('the hook judges a COMPONENT element by its section, not its tipo (tipo ≠ sectionTipo)', () => {
		// in-section component whose own tipo is not the admitted section → admitted
		expect(out.componentIn).toBe(true);
		// a component whose TIPO spells the admitted section, in another section → refused
		expect(out.componentOut).toBe(false);
	});

	test('a tool with no server module keeps the always-available fallback', () => {
		expect(out.noModule).toBe(true);
	});
});
