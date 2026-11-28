/**
 * RCD-36 — the public-tier reconcile scan groups the marker store / per-record
 * file directory per section in LINEAR time.
 *
 * Was: `map.set(k, [...(map.get(k) ?? []), x])` once per marker and once per
 * file — every append copied the whole group, so one (table, section) of n
 * markers cost n²/2 element copies (300k markers ≈ 4.5e10: a post-restore
 * dry run / maintenance reconcile took hours).
 *
 * Situation: a scratch marker store (tmp dir, the media_index test seam) of
 * N markers of ONE unknown scratch section `zzqtier1` (no ontology node → every
 * marker is an `unknown_section` ghost, no matrix row read, nothing written),
 * scanned with the scope narrowed to it. Outcomes:
 *   L1 the scan reports exactly the N ghosts, ids intact, within a bound the
 *      spread-copy grouping cannot meet (it alone spends seconds at this N);
 *   L2 the shared grouping door (`appendToGroup`, also used by the file-store
 *      loop) appends 150k items within a bound quadratic growth cannot meet,
 *      keeping order and identity of the group;
 *   L3 the FILE-STORE site (per-record file directory loop): a scratch situation
 *      (tld `zzqtf`, its OWN diffusion domain — DEDALO_DIFFUSION_DOMAIN pinned to
 *      it for this file, restored after) declares a markdown element publishing
 *      the record-less section `zzqtf3` into service `zzqtf_svc`; a marked
 *      scratch files root (DEDALO_DIFFUSION_FILES_ROOT) holds N `zzqtf3_<id>.md`
 *      files → N `record_absent` file ghosts, ids intact, within the linear
 *      bound. L1/L2 never reach this loop (review finding on 396d780390).
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { clearDiffusionTargetsCache } from '../../src/core/diffusion_bridge/diffusion_map.ts';
import {
	dropSituation,
	ensureSituation,
	residueOf,
	situation,
} from '../../src/core/test_data/situations/situation.ts';
import {
	appendToGroup,
	scanPublicTier,
} from '../../src/diffusion/targets/mariadb/public_tier_reconcile.ts';
import { overrideMediaIndexBaseForTests } from '../../src/diffusion/targets/mediastore/media_index.ts';
import { markMediaRoot } from '../helpers/media_scratch_root.ts';
import { removeScratchDir, scratchDir } from '../helpers/scratch_dir.ts';

const SCRATCH_TIPO = 'zzqtier1';
const MARKERS = 60_000;
const SCAN_BOUND_MS = 1500;
const GROUP_ITEMS = 150_000;
const GROUP_BOUND_MS = 250;

const FILE_SECTION = 'zzqtf3';
const FILE_SERVICE = 'zzqtf_svc';
const FILE_DOMAIN = 'zzqtf scan domain';
const FILES = 60_000;

const FILE_SITUATION = situation({
	name: 'RCD-36 public-tier file-store scan',
	tld: 'zzqtf',
	nodes: [
		{
			tipo: 'zzqtf0',
			parent: 'dd1190',
			model: 'diffusion_domain',
			term: { 'lg-spa': FILE_DOMAIN },
		},
		{
			tipo: 'zzqtf1',
			parent: 'zzqtf0',
			model: 'diffusion_element',
			term: { 'lg-spa': 'zzqtf markdown element' },
			properties: { diffusion: { type: 'markdown', service_name: FILE_SERVICE } },
		},
		{
			tipo: 'zzqtf2',
			parent: 'zzqtf1',
			model: 'table',
			term: { 'lg-spa': 'zzqtf_md' },
			relations: [{ tipo: FILE_SECTION }],
		},
		{ tipo: FILE_SECTION, parent: 'test1', model: 'section', term: { 'lg-spa': 'zzqtf section' } },
	],
});

const savedEnv: Record<string, string | undefined> = {};
function setEnv(key: string, value: string): void {
	if (!(key in savedEnv)) savedEnv[key] = process.env[key];
	process.env[key] = value;
}

let base = '';
let filesRoot = '';

beforeAll(async () => {
	base = await fs.mkdtemp(path.join(os.tmpdir(), 'zzqtier_'));
	const tableDir = path.join(base, 'dbs', 'zzqtier_db', 'zzqtier_table');
	await fs.mkdir(tableDir, { recursive: true });
	const names = Array.from({ length: MARKERS }, (_, index) => `${SCRATCH_TIPO}_${index + 1}`);
	for (let start = 0; start < names.length; start += 2000) {
		await Promise.all(
			names.slice(start, start + 2000).map((name) => fs.writeFile(path.join(tableDir, name), '')),
		);
	}
	overrideMediaIndexBaseForTests(base);

	await dropSituation(FILE_SITUATION);
	expect(await residueOf(FILE_SITUATION)).toBe(0);
	await ensureSituation(FILE_SITUATION);
	filesRoot = markMediaRoot(scratchDir('zzqtf_files'));
	const serviceDir = path.join(filesRoot, 'markdown', FILE_SERVICE);
	await fs.mkdir(serviceDir, { recursive: true });
	const files = Array.from({ length: FILES }, (_, index) => `${FILE_SECTION}_${index + 1}.md`);
	for (let start = 0; start < files.length; start += 2000) {
		await Promise.all(
			files.slice(start, start + 2000).map((name) => fs.writeFile(path.join(serviceDir, name), '')),
		);
	}
	setEnv('DEDALO_DIFFUSION_DOMAIN', FILE_DOMAIN);
	setEnv('DEDALO_DIFFUSION_FILES_ROOT', filesRoot);
	clearDiffusionTargetsCache();
}, 180_000);

afterAll(async () => {
	overrideMediaIndexBaseForTests(null);
	if (base !== '') await fs.rm(base, { recursive: true, force: true });
	for (const [key, value] of Object.entries(savedEnv)) {
		if (value === undefined) delete process.env[key];
		else process.env[key] = value;
	}
	clearDiffusionTargetsCache();
	await dropSituation(FILE_SITUATION);
	expect(await residueOf(FILE_SITUATION)).toBe(0);
	removeScratchDir(filesRoot);
}, 120_000);

describe('RCD-36 — public-tier scan grouping is linear', () => {
	test('L1 a 60k-marker section is scanned whole, inside a linear bound', async () => {
		// Warm the per-tipo caches (ontology lookups) outside the timed run.
		await scanPublicTier([SCRATCH_TIPO]);
		const started = performance.now();
		const scan = await scanPublicTier([SCRATCH_TIPO]);
		const elapsed = performance.now() - started;
		const ghosts = scan.ghosts.filter((ghost) => ghost.section_tipo === SCRATCH_TIPO);
		expect(scan.examined.markers).toBe(MARKERS);
		expect(ghosts.length).toBe(MARKERS);
		expect(ghosts.every((ghost) => ghost.store === 'marker')).toBe(true);
		expect(ghosts.every((ghost) => ghost.reason === 'unknown_section')).toBe(true);
		const ids = new Set(ghosts.map((ghost) => ghost.section_id));
		expect(ids.size).toBe(MARKERS);
		expect(ids.has(1)).toBe(true);
		expect(ids.has(MARKERS)).toBe(true);
		expect(elapsed).toBeLessThan(SCAN_BOUND_MS);
	}, 60_000);

	test('L2 appendToGroup grows a 150k group in linear time, order kept', () => {
		const groups = new Map<string, number[]>();
		const started = performance.now();
		for (let index = 0; index < GROUP_ITEMS; index++) {
			appendToGroup(groups, index % 3 === 0 ? 'a' : 'b', index);
		}
		const elapsed = performance.now() - started;
		const a = groups.get('a') as number[];
		const b = groups.get('b') as number[];
		expect(a.length + b.length).toBe(GROUP_ITEMS);
		expect(a.slice(0, 3)).toEqual([0, 3, 6]);
		expect(b.slice(0, 3)).toEqual([1, 2, 4]);
		expect(a.at(-1)).toBe(149_997);
		expect(elapsed).toBeLessThan(GROUP_BOUND_MS);
	}, 60_000);

	test('L3 a 60k-file per-record directory is scanned whole, inside a linear bound', async () => {
		await scanPublicTier([FILE_SECTION]);
		const started = performance.now();
		const scan = await scanPublicTier([FILE_SECTION]);
		const elapsed = performance.now() - started;
		const ghosts = scan.ghosts.filter((ghost) => ghost.section_tipo === FILE_SECTION);
		expect(scan.examined.files).toBe(FILES);
		expect(ghosts.length).toBe(FILES);
		expect(ghosts.every((ghost) => ghost.store === 'file')).toBe(true);
		expect(ghosts.every((ghost) => ghost.target === `markdown:${FILE_SERVICE}`)).toBe(true);
		expect(ghosts.every((ghost) => ghost.reason === 'record_absent')).toBe(true);
		const ids = new Set(ghosts.map((ghost) => ghost.section_id));
		expect(ids.size).toBe(FILES);
		expect(ids.has(1)).toBe(true);
		expect(ids.has(FILES)).toBe(true);
		const last = ghosts.find((ghost) => ghost.section_id === FILES);
		expect(last?.path).toBe(
			path.join(filesRoot, 'markdown', FILE_SERVICE, `${FILE_SECTION}_${FILES}.md`),
		);
		// Floor for the `missing: []` verdict: the per-target loop that computes it RAN
		// (a scan that examined no target reports no missing rows while reading nothing).
		expect(scan.examined.targets).toBeGreaterThan(0);
		expect(scan.missing.filter((entry) => entry.section_tipo === FILE_SECTION)).toEqual([]);
		expect(elapsed).toBeLessThan(SCAN_BOUND_MS);
	}, 60_000);
});
