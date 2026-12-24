/**
 * Generator / checker for `engineering/twin_map.json` — the DEC-14b twin map,
 * made machine-readable.
 *
 *   bun run scripts/twin_map.ts --report   # human summary, writes nothing
 *   bun run scripts/twin_map.ts --check    # print drift, exit 1 if any
 *   bun run scripts/twin_map.ts --check --json   # the bank's verdict (checkVerdict)
 *   bun run scripts/twin_map.ts            # regenerate (refuses growth)
 *
 * THE RATCHET is `unmapped_reds`: parity files that still carry frozen reds and
 * have no twin. It is SHRINK-ONLY. Growth needs --allow-regression and a reason
 * in the commit message, because the only honest ways for it to grow are a new
 * corpus-bound gate (which needs justifying) or a twin being deleted.
 *
 * HERMETIC: reads tracked source + engineering/parity_baseline.json.
 */

import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { emitRatchetCheck, type RatchetCheck, wantsCheckJson } from './lib/ratchet_check.ts';
import {
	derivedStatus,
	filesNamingAParityGate,
	parseBackLinks,
	parseTwins,
	REPO_ROOT,
	redFilesFromBaseline,
} from './lib/twin_census.ts';

const ARTIFACT = join(REPO_ROOT, 'engineering/twin_map.json');

/**
 * Files whose header names a parity path that is NOT a twin claim. Set-equality
 * is asserted, so a stale entry is red.
 */
const NOT_A_TWIN: ReadonlyMap<string, string> = new Map([
	[
		'test/unit/parity_baseline_tripwire.test.ts',
		'names the SYNTHETIC path test/parity/x.test.ts inside planted JUnit XML and in-memory drift fixtures — it is the parity ratchet, not a twin of any gate',
	],
	[
		'test/unit/scratch_tld_uniqueness_tripwire.test.ts',
		'its shrink-only baseline pins the CARRIER FILES of each shared zz* scratch TLD, and one carrier set includes test/parity/regenerate_differential.test.ts — census data about which files touch a TLD, not a twin of that gate',
	],
	[
		'test/unit/corpus_scope_ownership_tripwire.test.ts',
		'its shrink-only baseline pins the OWNING FILES of each shared ensureTestCorpus/dropTestCorpus scope, and several owners are test/parity/*_differential.test.ts files — census data about who drives a corpus scope, not a twin of any of them',
	],
	[
		'test/unit/gate_vacuity_tripwire.test.ts',
		"names test/parity/oracle_canary.test.ts to assert that the CANARY censuses the permanently-unreachable parity gates from the tree — it gates the canary's honesty about what a run does not verify, and replaces no parity contract of its own",
	],
	[
		'test/unit/census_derivation_tripwire.test.ts',
		'names test/parity/oracle_canary.test.ts as an ENTRY of its floorless-walk and root-walker baselines (the canary walks the parity directory) and test/parity as a walk ROOT — census data about how gates derive their corpora, not a twin of the canary or of any parity gate',
	],
	[
		'test/unit/suite_assertion_floor_tripwire.test.ts',
		'names test/parity/ as the DIRECTORY the parity per-file records must cover and a SYNTHETIC test/parity/zz_planted_new.test.ts in a planted drift fixture — it is the per-file assertion-floor census over both tiers and replaces no parity contract',
	],
	[
		'test/unit/tier_assignment_tripwire.test.ts',
		"names test/parity as a DIRECTORY a CI tier claims — it censuses which tier executes each test file, so it necessarily spells every tier root including the parity one. It asserts nothing about any parity gate's contract and replaces none of them",
	],
	[
		'test/unit/suite_mariadb_target_native.test.ts',
		"names test/parity/*_differential.test.ts files as MEMBERS of the MariaDB tier's no-contact population (parity files whose runtime import closure reaches the pool module, asserted to be derived into it) and SYNTHETIC test/parity paths in planted import graphs — census data about which files the armed batch must run, not a twin of any parity gate",
	],
	[
		'test/unit/tier_wiring_tripwire.test.ts',
		'names the retired test/parity/get_widget_data_differential.test.ts as the REAL-CORPUS target of its no-twin-excuses-a-vacuous-file control (read back from twin_map.json, planted floors) — census data about which delivered files run nothing, not a twin of any parity gate',
	],
]);

export type TwinMap = {
	generated_by: string;
	rule: string;
	measured: {
		twins: number;
		retired: number;
		frozen_record: number;
		supplement: number;
		back_links: number;
		unmapped_red_files: number;
		unmapped_red_tests: number;
	};
	twins: { file: string; target: string; status: string }[];
	not_a_twin: Record<string, string>;
	unmapped_reds: Record<string, number>;
};

export function buildMap(): TwinMap {
	const red = redFilesFromBaseline();
	const twins = parseTwins();
	const mappedTargets = new Set(twins.map((t) => t.target));

	const unmapped: Record<string, number> = {};
	for (const [file, count] of [...red.entries()].sort()) {
		if (!mappedTargets.has(file)) unmapped[file] = count;
	}
	const byStatus = (s: string) => twins.filter((t) => t.status === s).length;

	return {
		generated_by: 'bun run scripts/twin_map.ts',
		rule: "The DEC-14b twin map, read from @twin-of/@twin-status directives in each twin's own header (engineering/ORACLE_HARVEST.md keeps the prose; this file is the enforcement). unmapped_reds is SHRINK-ONLY: a parity file with frozen reds and no twin. Status is DERIVED from the tree — retired (the gate is gone), frozen-record (the gate survives WITH frozen reds; this is the portable half), supplement (the gate survives GREEN; the twin adds coverage). A header claim that disagrees with the tree is a gate failure.",
		measured: {
			twins: twins.length,
			retired: byStatus('retired'),
			frozen_record: byStatus('frozen-record'),
			supplement: byStatus('supplement'),
			back_links: parseBackLinks().size,
			unmapped_red_files: Object.keys(unmapped).length,
			unmapped_red_tests: Object.values(unmapped).reduce((a, b) => a + b, 0),
		},
		twins: twins.map((t) => ({ file: t.file, target: t.target, status: t.status })),
		not_a_twin: Object.fromEntries([...NOT_A_TWIN.entries()].sort()),
		unmapped_reds: unmapped,
	};
}

export function loadMap(): TwinMap {
	return JSON.parse(readFileSync(ARTIFACT, 'utf8')) as TwinMap;
}

export { ARTIFACT, NOT_A_TWIN };

/** The only shape a twin target may have — a missing path is `retired`, so the grammar is what catches garbage. */
const TWIN_TARGET = /^test\/parity\/[a-z0-9_]+\.test\.ts$/;

/** Every way the tree can disagree with the frozen artifact. */
export function drift(fresh: TwinMap, frozen: TwinMap): string[] {
	const out: string[] = [];
	const red = redFilesFromBaseline();
	const redSet = new Set(red.keys());

	for (const t of fresh.twins) {
		const want = derivedStatus(t.target, redSet);
		if (t.status !== want) {
			out.push(`${t.file}: @twin-status says ${t.status}, the tree says ${want} (${t.target})`);
		}
		if (!TWIN_TARGET.test(t.target)) {
			out.push(
				`${t.file}: @twin-of names ${t.target}, which is not a test/parity/<gate>.test.ts path`,
			);
		}
		if (t.status !== 'retired' && !existsSync(join(REPO_ROOT, t.target))) {
			out.push(`${t.file}: @twin-of names ${t.target}, which does not exist`);
		}
	}

	// Population totality: named a parity gate => twin or allowlisted.
	const declared = new Set(fresh.twins.map((t) => t.file));
	for (const f of filesNamingAParityGate()) {
		if (!declared.has(f) && !NOT_A_TWIN.has(f)) {
			out.push(`${f}: names a parity gate but carries no @twin-of and is not in NOT_A_TWIN`);
		}
	}
	for (const f of NOT_A_TWIN.keys()) {
		if (!filesNamingAParityGate().includes(f)) {
			out.push(`NOT_A_TWIN lists ${f}, which no longer names a parity gate — stale`);
		}
		if (declared.has(f)) out.push(`NOT_A_TWIN lists ${f}, which now declares @twin-of`);
	}

	// Back-links: a surviving target must name its twins.
	const links = parseBackLinks();
	for (const t of fresh.twins) {
		if (!existsSync(join(REPO_ROOT, t.target))) continue;
		const named = links.get(t.target) ?? [];
		if (!named.includes(t.file)) {
			out.push(`${t.target}: surviving gate does not @twinned-by its twin ${t.file}`);
		}
	}

	// The ratchet.
	for (const [file, count] of Object.entries(fresh.unmapped_reds)) {
		const before = frozen.unmapped_reds[file];
		if (before === undefined) out.push(`NEW unmapped red file: ${file} (${count} tests)`);
		else if (count > before) out.push(`unmapped reds GREW in ${file}: ${before} -> ${count}`);
	}
	for (const file of Object.keys(frozen.unmapped_reds)) {
		if (fresh.unmapped_reds[file] === undefined) {
			out.push(`FIXED — ${file} is no longer an unmapped red; regenerate the map`);
		}
	}
	return out;
}

/**
 * THE BANK'S VERDICT (`--check --json`, scripts/lib/ratchet_check.ts): the lines of
 * {@link drift}, classified by what regenerating the map cures.
 *
 * Only the RATCHET's shrink — an unmapped red file that is no longer one (a twin was
 * written, or its parity reds were retired), or an unmapped file whose count fell — is
 * an improvement. Growth of `unmapped_reds` is what the writer refuses; every other
 * line (a header status that disagrees with the tree, a missing back-link, a stale or
 * missing NOT_A_TWIN row, a twin naming a vanished gate) lives in SOURCE, so a
 * regeneration cannot cure it and the bank must not pretend to: a regression.
 *
 * `drift()` compares the ratchet's growth only; a count that FELL inside a still-listed
 * file is read here, straight off the two maps, because the writer banks it too.
 */
export function checkVerdict(fresh: TwinMap, frozen: TwinMap): RatchetCheck {
	const verdict: RatchetCheck = {
		ratchet: 'twin_map',
		baselines: ['engineering/twin_map.json'],
		improvements: [],
		regressions: [],
	};
	for (const line of drift(fresh, frozen)) {
		(line.startsWith('FIXED — ') ? verdict.improvements : verdict.regressions).push(line);
	}
	for (const [file, count] of Object.entries(fresh.unmapped_reds)) {
		const before = frozen.unmapped_reds[file];
		if (before !== undefined && count < before) {
			verdict.improvements.push(`unmapped reds FELL in ${file}: ${before} -> ${count}`);
		}
	}
	return verdict;
}

/**
 * Why the writer may not record `fresh`, or null. Judged by IDENTITY (RDA-1579): the totals
 * alone let a new unmapped red take the place of one that was mapped. An absent artifact has
 * nothing to compare with, so every red would be new.
 */
export function writeRefusal(
	frozen: TwinMap | null,
	fresh: TwinMap,
	allowRegression: boolean,
): string | null {
	if (allowRegression) return null;
	if (frozen === null)
		return 'REFUSED: engineering/twin_map.json is absent, so every unmapped red would be new — restore it from git, or pass --allow-regression and say why in the commit message.';
	const grew = drift(fresh, frozen).filter((line) =>
		/^NEW unmapped|^unmapped reds GREW/.test(line),
	);
	if (grew.length === 0) return null;
	return `REFUSED: ${grew.join('\n  ')}\nWrite the twin, or pass --allow-regression and say why in the commit message.`;
}

if (import.meta.main) {
	const args = new Set(process.argv.slice(2));
	const fresh = buildMap();

	if (args.has('--report')) {
		console.log(JSON.stringify(fresh.measured, null, 2));
		console.log(`\nunmapped reds (${fresh.measured.unmapped_red_files} files):`);
		for (const [f, n] of Object.entries(fresh.unmapped_reds))
			console.log(`  ${String(n).padStart(3)}  ${f}`);
		process.exit(0);
	}
	if (wantsCheckJson(process.argv)) process.exit(emitRatchetCheck(checkVerdict(fresh, loadMap())));
	if (args.has('--check')) {
		const d = drift(fresh, loadMap());
		if (d.length === 0) {
			console.log('twin_map: no drift');
			process.exit(0);
		}
		for (const line of d) console.error(`  ${line}`);
		process.exit(1);
	}

	const refusal = writeRefusal(
		existsSync(ARTIFACT) ? loadMap() : null,
		fresh,
		args.has('--allow-regression'),
	);
	if (refusal !== null) {
		console.error(refusal);
		process.exit(1);
	}
	writeFileSync(ARTIFACT, `${JSON.stringify(fresh, null, '\t')}\n`);
	console.log(`twin_map: wrote ${ARTIFACT}`);
}
