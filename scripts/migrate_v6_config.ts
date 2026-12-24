/**
 * MIGRATE_V6_CONFIG (CLI) — turn a v6 PHP config into the v7 `../private/.env`.
 *
 * USAGE
 *   bun run dedalo:migrate-config --config-dir=<dedalo_v6>/config            # DRY-RUN (default)
 *   bun run dedalo:migrate-config --config-dir=… --out=/tmp/candidate.env    # write a candidate
 *   bun run dedalo:migrate-config --config-dir=… --execute                   # merge into the live .env
 *
 * SOURCE OF TRUTH
 *   - the classification: `src/config/migration_map.ts` (tripwired against the
 *     keys the engine actually reads — `test/unit/config_census_tripwire.test.ts`)
 *   - the parser:         `src/config/php_defines.ts`
 *
 * SCOPE — reads `<config-dir>` ONLY: config.php, config_db.php, config_areas.php,
 * config_core.php. It NEVER follows an `include` out of that directory (some
 * installs park the payload in `../private/config.inc`); an include that is seen
 * and not followed is REPORTED, so an operator on that layout cannot end up with
 * a silently empty migration.
 *
 * SAFETY
 *   - dry-run unless `--execute`; values are NEVER printed (secrets)
 *   - `--execute` MERGES: existing lines are never rewritten or reordered
 *     (`../private/.env` is append-only), the previous file is backed up to
 *     `.env.bak.<ts>`, and the write is an atomic tmp+rename at 0600
 *   - it refuses to `--execute` when a boot-critical key is unresolved
 */

import { existsSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { EnvValueRefusal, privateDir } from '../src/config/env.ts';
import { planToolConfigMoves, type ToolConfigMovePlan } from '../src/config/migration_map.ts';
import { type DefineRecord, extractDefines } from '../src/config/php_defines.ts';
import {
	mergeMigratedEnv,
	planV6Migration,
	unresolvedBootCriticalKeys,
} from './lib/v6_config_migration.ts';

const SOURCE_FILES = ['config.php', 'config_db.php', 'config_areas.php', 'config_core.php'];

/**
 * The second process of an `--execute` (see applyInFreshProcess): it applies the
 * TOOL_CONFIG moves and nothing else. Internal — an operator never types it.
 */
const MOVES_ONLY = '--tool-config-moves-only';

function fail(message: string): never {
	console.error(`\n✖ migrate_v6_config: ${message}`);
	process.exit(1);
}

function arg(name: string): string | undefined {
	const hit = Bun.argv.slice(2).find((a) => a.startsWith(`--${name}=`));
	return hit?.slice(name.length + 3);
}

/**
 * Apply the TOOL_CONFIG moves (`--execute` only): each value goes into its tool's
 * Tools-configuration record through the engine's write door, as root (`-1`, as
 * every CLI migration runs). Imported HERE — the door boots the engine config,
 * which this script otherwise never loads.
 */
async function applyToolConfigMoves(moves: readonly ToolConfigMovePlan[]): Promise<void> {
	if (moves.length === 0) return;
	const { moveValueIntoToolConfig } = await import('../src/core/tools/tool_config_move.ts');
	for (const move of moves) {
		const result = await moveValueIntoToolConfig({
			toolName: move.tool,
			key: move.key,
			value: move.value,
			parse: move.parse,
			userId: -1,
		});
		const record = result.sectionId === undefined ? '' : ` (dd996 record ${result.sectionId})`;
		const said = {
			empty: 'empty in v6 — nothing to move',
			kept: 'the tool configuration already holds a value (v6 read it first) — kept, define not applied',
			written: 'written into the existing Tools configuration record',
			replaced: `written over a MALFORMED value v6 ignored — the old value was ${JSON.stringify(result.replaced)}`,
			created: 'a Tools configuration record was created for the tool',
		}[result.outcome];
		console.log(`  ${move.from} → ${move.tool} config '${move.key}': ${said}${record}`);
	}
}

/**
 * Run the moves in a FRESH process, once the .env is written. src/config/env.ts reads
 * the file ONCE, when it is imported: in the process that wrote it the engine still sees
 * no database key, and the move went to the placeholder database (RDA-177). Answers the
 * exit code.
 */
async function applyInFreshProcess(moves: readonly ToolConfigMovePlan[]): Promise<number> {
	if (moves.length === 0) return 0;
	const child = Bun.spawn([process.execPath, import.meta.path, ...Bun.argv.slice(2), MOVES_ONLY], {
		stdio: ['ignore', 'inherit', 'inherit'],
	});
	return child.exited;
}

async function main(): Promise<void> {
	const configDir = arg('config-dir');
	const outPath = arg('out');
	const execute = Bun.argv.includes('--execute');

	if (configDir === undefined) {
		fail('--config-dir=<dedalo_v6>/config is required (the v6 config directory)');
	}
	if (!existsSync(configDir)) fail(`config dir not found: ${configDir}`);

	// --- read the four sources (this directory only; never /private) -------------
	const files = SOURCE_FILES.filter((f) => existsSync(join(configDir, f))).map((f) => ({
		path: f,
		content: readFileSync(join(configDir, f), 'utf8'),
	}));
	if (files.length === 0)
		fail(`no v6 config files found in ${configDir} (${SOURCE_FILES.join(', ')})`);

	const extracted = extractDefines(files);

	// --- classify (scripts/lib/v6_config_migration.ts — the same code the gate drives) ---
	const plan = planV6Migration(extracted.records);
	const { planned, skippedNull, notMigratable, droppedByReason, unknown } = plan;

	// --- TOOL_CONFIG: moved into a tool's configuration (the database) ------------
	const toolConfig = planToolConfigMoves(extracted.records);
	// Not moved: computed at runtime, or not the shape v7 reads (v6 ignored it) —
	// set by hand in Tools configuration (dd996), never in the .env.
	const toolConfigNotMoved = [...toolConfig.runtime, ...toolConfig.invalid];

	// DEDALO_DIFFUSION_LANGS is DERIVED, never pinned, when it equals the project
	// languages — decided in planV6Migration (the reasoning lives there).
	const { diffusionLangsDerived } = plan;

	if (execute && Bun.argv.includes(MOVES_ONLY)) {
		await applyToolConfigMoves(toolConfig.moves);
		process.exit(0);
	}

	// --- report (values are NEVER printed) ---------------------------------------
	const byClass = (c: string): string[] =>
		planned.filter((p) => p.rule.cls === c).map((p) => `${p.from} → ${p.key}`);

	console.log(`\n\x1b[1m▶ v6 → v7 config migration — ${execute ? 'EXECUTE' : 'DRY-RUN'}\x1b[0m`);
	console.log(`  source: ${configDir}`);
	console.log(`  files:  ${files.map((f) => basename(f.path)).join(', ')}`);
	console.log(
		`  defines: ${extracted.records.size} (${
			[...extracted.records.values()].filter((r) => r.kind === 'literal').length
		} literal)\n`,
	);

	for (const cls of ['SAME', 'ALIAS', 'RENAMED', 'RESHAPED'] as const) {
		const names = byClass(cls);
		if (names.length === 0) continue;
		console.log(`\x1b[1m${cls}\x1b[0m (${names.length}): ${names.join(', ')}\n`);
	}

	if (toolConfig.moves.length > 0) {
		console.log(
			`\x1b[1mTOOL_CONFIG\x1b[0m (${toolConfig.moves.length}) — moved into the tool's Tools configuration record (dd996), not the .env; applied by --execute only: ${toolConfig.moves
				.map((m) => `${m.from} → ${m.tool} '${m.key}'`)
				.join(', ')}\n`,
		);
	}

	for (const [reason, names] of droppedByReason) {
		console.log(`\x1b[2mDROPPED — ${reason}\x1b[0m (${names.length}): ${names.join(', ')}\n`);
	}

	if (extracted.commentedOut.length > 0) {
		console.log(
			`\x1b[2mCOMMENTED OUT in the v6 config — left at the v7 default, on purpose\x1b[0m (${extracted.commentedOut.length}): ${extracted.commentedOut.join(', ')}\n`,
		);
	}

	if (diffusionLangsDerived) {
		console.log(
			"\x1b[2mDERIVED, NOT PINNED\x1b[0m (1): DEDALO_DIFFUSION_LANGS — the v6 value is exactly\n   DEDALO_PROJECTS_DEFAULT_LANGS, which is what v7 derives it from when it is unset.\n   Writing it would freeze today's languages; adding a project language later would\n   not reach publication. Set it by hand ONLY to diffuse a different set.\n",
		);
	} else if (plan.diffusionLangsPlanned && plan.projectLangsPlanned) {
		console.log(
			'\x1b[2mDEDALO_DIFFUSION_LANGS is a genuine OVERRIDE in this v6 config (it differs from\n   DEDALO_PROJECTS_DEFAULT_LANGS in content or order) — migrated as-is.\x1b[0m\n',
		);
	} else if (plan.diffusionLangsPlanned) {
		console.log(
			'\x1b[2mDEDALO_DIFFUSION_LANGS migrated as-is: this config has no usable\n   DEDALO_PROJECTS_DEFAULT_LANGS to compare it against, so it cannot be shown to be\n   the derived default.\x1b[0m\n',
		);
	}

	if (skippedNull.length > 0) {
		console.log(
			`\x1b[2mNULL, only a stock placeholder, or a value v7 cannot start with in v6 (= unset; the v7 default stands where there is one)\x1b[0m (${skippedNull.length}): ${skippedNull.join(', ')}\n`,
		);
	}

	// --- the loud sections --------------------------------------------------------
	let refuse = false;

	// Most includes are CODE (class.loader.php, core_functions.php) — expected and
	// irrelevant. The one that matters is an include that could carry CONFIG from
	// outside this directory (the `../private/config.inc` layout): that would mean
	// the defines are somewhere we deliberately do not read.
	const readHere = new Set(SOURCE_FILES);
	const configIncludes = extracted.includes.filter(
		(inc) =>
			/private|config\.inc|config\.local|config_db\.inc/i.test(inc.raw) &&
			!SOURCE_FILES.some((f) => inc.raw.includes(f) && readHere.has(f)),
	);
	const codeIncludes = extracted.includes.length - configIncludes.length;

	// The catch-all that cannot be fooled by HOW the include was written (a real v6
	// box writes `$path = dirname(…).'/private/config.inc'; include $path;`, whose
	// include statement mentions no filename at all): we parsed the config directory,
	// found NOTHING to migrate, and skipped some includes. The settings are in one of
	// them. Refuse — a silently empty migration is worse than no migration.
	const emptyButIncludes = planned.length === 0 && extracted.includes.length > 0;

	if (configIncludes.length > 0 || emptyButIncludes) {
		refuse = true;
		console.log('\x1b[31m!! CONFIG LIVES OUTSIDE THE CONFIG DIRECTORY — and was NOT read.\x1b[0m');
		if (emptyButIncludes) {
			console.log(
				`   Nothing to migrate was found in ${configDir}, yet ${extracted.includes.length} include(s) were`,
			);
			console.log('   skipped. This install keeps its defines in one of them (the');
			console.log('   `../private/config.inc` layout).');
		} else {
			console.log('   This install keeps (some of) its defines in an included file, so the plan');
			console.log('   above is INCOMPLETE.');
		}
		console.log('   Point --config-dir at the directory that really holds the define()s:');
		for (const inc of extracted.includes) console.log(`   ${inc.file}:${inc.line}  ${inc.raw}`);
		console.log('');
	} else if (codeIncludes > 0) {
		console.log(
			`\x1b[2m${codeIncludes} code include(s) not followed (expected — they carry no config).\x1b[0m\n`,
		);
	}

	// A v6 install that defines DEDALO_INFORMATION stores its passwords as AES
	// ciphertext keyed by it (component_password::encrypt_password). v7 accepts ONLY
	// Argon2id and refuses anything else — and the PHP lazy-upgrade-on-login that used
	// to convert them is gone with the PHP engine. Say so BEFORE they migrate and find
	// nobody can log in; the config half of the migration cannot fix it.
	if (extracted.records.has('DEDALO_INFORMATION')) {
		console.log('\x1b[33m!! LEGACY PASSWORD HASHES — users may be locked out of v7\x1b[0m');
		console.log('   v6 stored passwords as AES ciphertext keyed by DEDALO_INFORMATION; v7 accepts');
		console.log('   ONLY Argon2id. A user whose stored value does not start with `$argon2` cannot');
		console.log('   log in, and the PHP upgrade-on-login path no longer exists.');
		console.log('   Check before cutting over:');
		console.log(
			"     SELECT COUNT(*) FROM matrix_users WHERE \"string\"->'dd133'->0->>'value' NOT LIKE '$argon2%';",
		);
		console.log('   If that is > 0, convert them; nobody has to choose a new password:');
		console.log(`     bun run dedalo:migrate-passwords --config-dir=${configDir}   (a dry run)`);
		console.log('   then the same command with --execute. Only if the ROOT password cannot be');
		console.log('   converted, set a new one: bun run root:password\n');
	}

	// Values deliberately NOT carried with their v6 meaning (E6: the legacy media flag).
	for (const notice of plan.notices) console.log(`\x1b[33m!! ${notice}\x1b[0m\n`);

	if (extracted.duplicates.length > 0) {
		console.log(
			`\x1b[33m!! DEFINED MORE THAN ONCE\x1b[0m (${extracted.duplicates.length}) — PHP keeps the first; a static\n   parse cannot know which branch ran. Check these by hand: ${extracted.duplicates.join(', ')}\n`,
		);
	}

	const conditional = [...extracted.records.values()].filter((r: DefineRecord) => r.conditional);
	if (conditional.length > 0) {
		console.log(
			`\x1b[33m!! DEFINED INSIDE A BRANCH\x1b[0m (${conditional.length}) — value taken from the branch as written: ${conditional
				.map((r) => r.name)
				.join(', ')}\n`,
		);
	}

	if (toolConfigNotMoved.length > 0) {
		console.log(
			'\x1b[33m!! TOOL_CONFIG NOT MOVED — computed at runtime, or not the shape v7 reads\x1b[0m',
		);
		console.log("   (v6 ignored a value that is not a list). Set it by hand in the tool's");
		console.log('   Tools configuration record (dd996), NOT in the .env:');
		for (const item of toolConfigNotMoved) console.log(`   ${item}`);
		console.log('');
	}

	if (notMigratable.length > 0) {
		console.log('\x1b[33m!! NOT MIGRATABLE — the v6 value is computed at runtime\x1b[0m');
		console.log('   ($_SERVER, dirname(), a function call). The v7 engine needs these set');
		console.log('   EXPLICITLY. Set them by hand in the .env:');
		for (const item of notMigratable) console.log(`   ${item}`);
		console.log('');
	}

	if (unknown.length > 0) {
		refuse = true;
		console.log(
			`\x1b[31m!! UNKNOWN constants\x1b[0m (${unknown.length}) — not in the migration map, so this tool\n   cannot say whether they matter. Classify them in src/config/migration_map.ts:\n   ${unknown.join(', ')}\n`,
		);
	}

	// --- boot-critical check -------------------------------------------------------
	const target = outPath ?? join(privateDir, '.env');
	const missing = unresolvedBootCriticalKeys(planned, target);
	if (missing.length > 0) {
		console.log(
			`\x1b[31m!! BOOT-CRITICAL keys unresolved\x1b[0m (${missing.length}): ${missing.join(', ')}`,
		);
		console.log('   A configured install without these crash-loops. Set them by hand');
		console.log(`   in ${target}, then run this again.\n`);
		refuse = true;
	}

	console.log(`\x1b[1mPlan: ${planned.length} keys to write.\x1b[0m`);

	// --- write ---------------------------------------------------------------------

	if (!execute && outPath === undefined) {
		console.log('\nDry-run complete. Re-run with --out=FILE to write a candidate .env,');
		console.log(`or --execute to MERGE into ${target} (existing lines are never touched).`);
		process.exit(0);
	}

	if (refuse && execute) {
		fail('refusing to --execute with unresolved UNKNOWN or boot-critical keys (see above)');
	}

	// MERGE, never rewrite: ../private/.env is append-only (mergeMigratedEnv).
	const stamp = new Date().toISOString().replace(/[:.]/g, '-');
	let merged: ReturnType<typeof mergeMigratedEnv>;
	try {
		merged = mergeMigratedEnv({
			target,
			planned,
			header: [
				`--- migrated from the v6 config (${SOURCE_FILES.filter((f) => existsSync(join(configDir, f))).join(', ')}) ---`,
				`by scripts/migrate_v6_config.ts on ${stamp}. Classification: src/config/migration_map.ts`,
			],
		});
	} catch (error) {
		if (error instanceof EnvValueRefusal) fail(`nothing written: ${error.message}`);
		throw error;
	}
	const { fresh, already } = merged;

	if (already.length > 0) {
		console.log(
			`\n  ${already.length} key(s) already present in the target — left untouched: ${already
				.map((p) => (p.presentAs === p.key ? p.key : `${p.key} (as ${p.presentAs})`))
				.join(', ')}`,
		);
	}
	if (fresh.length === 0) {
		console.log('\n✔ nothing to add — the target already carries every migrated key.');
		process.exit(execute ? await applyInFreshProcess(toolConfig.moves) : 0);
	}

	console.log(`\n✔ wrote ${fresh.length} key(s) to ${target}`);
	if (notMigratable.length > 0 || missing.length > 0 || toolConfigNotMoved.length > 0) {
		console.log('  Remember the hand-set keys listed above before booting.');
	}
	if (execute) process.exit(await applyInFreshProcess(toolConfig.moves));
	if (toolConfig.moves.length > 0) {
		console.log(
			'  The TOOL_CONFIG move(s) listed above go to the database: --execute applies them.',
		);
	}
	process.exit(0);
}

await main();
