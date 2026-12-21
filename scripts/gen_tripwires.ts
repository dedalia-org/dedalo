#!/usr/bin/env bun
/**
 * Generate or verify the tripwire control surface from `engineering/tripwires.json`.
 *
 *   bun run tripwires:gen     # validate + write TRIPWIRES.md, verify.ts, hermetic.sh, db_tier.sh
 *   bun run tripwires:check   # validate + verify generated == committed (exit 1 on drift)
 */

import { statSync } from 'node:fs';
import { join } from 'node:path';
import {
	checkGeneratedTargets,
	DB_TIER_SH_PATH,
	HERMETIC_SH_PATH,
	judgeManifestKinds,
	loadTripwireManifest,
	MANIFEST_PATH,
	REGENERATE_CMD,
	TRIPWIRES_MD_PATH,
	VERIFY_TS_PATH,
	validateManifestSchema,
	writeGeneratedTargets,
} from './lib/tripwire_manifest.ts';

const ROOT = join(import.meta.dir, '..');
const checkOnly = process.argv.includes('--check');

const manifest = loadTripwireManifest(ROOT);
const schemaProblems = validateManifestSchema(manifest, ROOT);
const kindProblems = judgeManifestKinds(manifest, ROOT);
const problems = [...schemaProblems, ...kindProblems];

if (problems.length > 0) {
	console.error(`${MANIFEST_PATH}: ${problems.length} validation problem(s):`);
	for (const problem of problems) console.error(`  - ${problem}`);
	process.exit(1);
}

if (checkOnly) {
	const result = checkGeneratedTargets(ROOT);
	if (!result.ok) {
		console.error(
			`tripwires:check: DRIFT in ${result.drifted.join(', ')} — run \`${REGENERATE_CMD}\``,
		);
		process.exit(1);
	}
	const mdBytes = statSync(join(ROOT, TRIPWIRES_MD_PATH)).size;
	console.log(
		`tripwires:check: OK (${manifest.entries.length} entries; targets: ${TRIPWIRES_MD_PATH} (${mdBytes} B), ${VERIFY_TS_PATH}, ${HERMETIC_SH_PATH}, ${DB_TIER_SH_PATH})`,
	);
	process.exit(0);
}

const written = writeGeneratedTargets(ROOT);
const mdBytes = statSync(join(ROOT, TRIPWIRES_MD_PATH)).size;
console.log(
	`tripwires:gen: wrote ${written.length} target(s)${written.length > 0 ? `: ${written.join(', ')}` : ''} (${manifest.entries.length} entries; ${TRIPWIRES_MD_PATH} = ${mdBytes} B)`,
);
