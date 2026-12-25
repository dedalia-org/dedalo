/**
 * MEDIA JOB TARGET TRIPWIRE — every background job says what it is working on.
 *
 * THE INVARIANT: a `.submit(kind, worker, meta)` call either stamps a `target` in its meta
 * (JobTarget: the record/component/tier it will change) or is named in
 * EXEMPT_SUBMITTERS below with a reason.
 *
 * WHY IT IS MECHANICAL RATHER THAN A COMMENT (DEC-12 "tripwired or deleted"):
 * the whole media-job-visibility change rests on being able to ask "what is
 * running for this record?". A single untargeted submitter is invisible to
 * `jobsForRecord`, so the versions panel silently reverts to the empty-cell lie
 * for that one path — and nothing else fails. That is precisely the shape of a
 * regression a test must catch instead of an operator.
 *
 * The scan is deliberately dumb (a source scan, not a type check): the target is
 * OPTIONAL on JobRecord because the exempt jobs genuinely have none, so the
 * compiler cannot hold this line.
 */

import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { parse } from '@babel/parser';
import { type AstNode, nameOf, readsProperty, walkAst } from '../helpers/ast_walk.ts';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const SCAN_ROOTS = ['src', 'tools'];

/**
 * Submitters that legitimately have NO record target, each with the reason.
 * A new entry here is a DECISION: it says "this job changes nothing a record
 * owns", and it makes that job invisible to the record-scoped surfaces.
 */
const EXEMPT_SUBMITTERS: ReadonlyMap<string, string> = new Map([
	[
		'src/core/area_maintenance/widgets/update_data_version.ts',
		'Install-wide data migration: it targets the DATABASE, not a record — no section/component exists to attach it to.',
	],
	[
		'src/core/area_maintenance/widgets/move_common.ts',
		'The move_* bulk transform (its EXECUTE and its DRY RUN): it rewrites — or, dry, reads — definition-file-selected tipos/locators across every matrix table of the install — no single section/component owns it (the same class as the data-migration job above).',
	],
	[
		'src/core/area_maintenance/backup.ts',
		'The whole-DATABASE dump (make_backup): it reads every record and changes none — its output is a file in the backup directory, owned by no section or component.',
	],
	[
		'src/core/area_maintenance/widgets/build_database_version.ts',
		'The install-seed build: it compiles the seed file from the repository in a scratch database — no record, section or component it could be attached to.',
	],
	[
		'src/core/area_maintenance/user_stats_scheduler.ts',
		'The nightly user-statistics catch-up: one pass saves many days of many users — a set of records, not one, so no section_id/component target exists.',
	],
	[
		'src/core/area_maintenance/widgets/unit_test.ts',
		'The test-suite runner: it produces a report, not a media derivative.',
	],
	[
		'src/core/area_maintenance/widgets/update_code.ts',
		'Install-wide CODE update: it replaces the engine tree on disk and restarts the process — there is no record, section or component it could be attached to (the same class as the data-migration job above).',
	],
	[
		'src/core/area_maintenance/widgets/update_ontology.ts',
		'Install-wide ONTOLOGY update run: it replaces the shared ontology (dd_ontology + the TLD matrix slices) under maintenance — no record, section or component it could be attached to (the same class as the code update above).',
	],
	[
		'src/core/relations/declared_order_reconcile.ts',
		'The declared-order SWEEP after an ontology change (submitSweepJob): it re-sorts every stored record of the changed portal tipos across the install — the scope is a set of component definitions, not one record, so no section_id/component target exists (the same class as the move_* bulk transform above).',
	],
	[
		'src/core/section_record/obligation_ledger.ts',
		'The DEFERRED observer recomputes of one save (RCZ-012, observer_deferred_recompute): one job drains a group of up to thousands of dd1604 rows, each a mirror recompute on a DIFFERENT record — a set of records, not one, so no section_id/component target exists (the same class as the declared-order sweep above). A per-record stamp would mislabel the job and let the duplicate guard refuse the next save’s group. Visible in the maintenance lane; each row is a durable dd1604 task.',
	],
	[
		'src/core/tools/background.ts',
		'The GENERIC tool-background bridge: it runs whatever handler a tool declared backgroundRunnable, so it cannot know a target here. A tool whose background action IS record-scoped stamps its own target inside its handler.',
	],
]);

/** Every .ts file under the scan roots. */
function collectSourceFiles(dir: string, out: string[] = []): string[] {
	for (const name of readdirSync(dir)) {
		if (name === 'node_modules' || name.startsWith('.')) continue;
		const full = join(dir, name);
		if (statSync(full).isDirectory()) {
			collectSourceFiles(full, out);
		} else if (name.endsWith('.ts')) {
			out.push(full);
		}
	}
	return out;
}

/** Does this object literal have a property `target`, itself or in a conditional spread? */
function stampsTarget(meta: AstNode | undefined): boolean {
	if (meta?.type === 'ConditionalExpression') {
		return stampsTarget(meta.consequent as AstNode) || stampsTarget(meta.alternate as AstNode);
	}
	if (meta?.type !== 'ObjectExpression') return false;
	return (meta.properties as AstNode[]).some((property) =>
		property.type === 'SpreadElement'
			? stampsTarget(property.argument as AstNode)
			: nameOf(property.key) === 'target',
	);
}

/**
 * One entry per `<receiver>.submit(kind, worker, meta)` call, whatever the receiver is
 * called (a job manager is also handed in under another name): does its META — never the
 * worker's body — stamp a target?
 */
function submitCalls(source: string): boolean[] {
	const calls: boolean[] = [];
	walkAst(
		parse(source, { sourceType: 'module', plugins: ['typescript'] }).program.body,
		[],
		(node) => {
			if (node.type !== 'CallExpression' && node.type !== 'OptionalCallExpression') return;
			const callee = node.callee as AstNode;
			if (!/^(?:Optional)?MemberExpression$/.test(callee.type)) return;
			if (!readsProperty(callee, 'submit')) return;
			calls.push(stampsTarget((node.arguments as AstNode[])[2]));
		},
	);
	return calls;
}

describe('media job target tripwire', () => {
	test('every submit stamps a target or is an exempt submitter', () => {
		const offenders: string[] = [];
		const exemptSeen = new Set<string>();

		for (const root of SCAN_ROOTS) {
			for (const file of collectSourceFiles(join(REPO_ROOT, root))) {
				const relative = file.slice(REPO_ROOT.length + 1);
				if (relative.includes('/media/jobs.ts')) continue; // the manager itself
				const source = readFileSync(file, 'utf-8');
				if (!source.includes('submit')) continue;
				const calls = submitCalls(source);
				if (calls.length === 0) continue;
				if (EXEMPT_SUBMITTERS.has(relative)) {
					exemptSeen.add(relative);
					continue;
				}
				offenders.push(...calls.filter((stamped) => !stamped).map(() => relative));
			}
		}

		expect(offenders).toEqual([]);

		// A stale exemption is its own defect: it claims a job is record-less long
		// after that submitter moved or gained a target, and it silently widens the
		// hole for the next one.
		const stale = [...EXEMPT_SUBMITTERS.keys()].filter((path) => !exemptSeen.has(path));
		expect(stale).toEqual([]);
	});

	test('RDA-1521: only the META stamps a target, under any receiver name', () => {
		const worker = 'async () => { const target = 1; return run({ target, a: { target: 2 } }); }';
		for (const [call, stamped] of [
			[`mediaJobs.submit('k', ${worker}, { userId })`, false],
			[`jobs.submit('k', ${worker}, { userId })`, false],
			[`mediaJobs?.submit('k', ${worker})`, false],
			[`mediaJobs.submit('k', ${worker}, { userId, target: jobTarget })`, true],
			[`jobs.submit('k', ${worker}, { userId, target })`, true],
			[`mediaJobs.submit('k', ${worker}, { ...(target === null ? {} : { target }) })`, true],
		] as const) {
			expect(submitCalls(call), call).toEqual([stamped]);
		}
	});

	test('every exemption carries a non-trivial reason', () => {
		for (const [path, reason] of EXEMPT_SUBMITTERS) {
			expect(reason.length, `${path} needs a real reason, not a placeholder`).toBeGreaterThan(40);
		}
	});
});
