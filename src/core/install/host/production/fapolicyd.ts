/**
 * THE INSTANCE'S FAPOLICYD RULE FILE (C6 campaign 2026-11-30, S4: RHEL 10.2, fapolicyd running).
 * fapolicyd's default rules deny the service user every untrusted program and every untrusted
 * `.js`/`.ts` — the instance's Bun, its code, its node_modules, its package cache, the published
 * client: measured, the work system's install died at its first `bun install`. host_runtime writes
 * ONE rule file before the first Bun the instance runs, rendered by the shared renderer
 * (publication/host_agent/src/provision/fapolicyd_rules.ts — its header says why directories and
 * never trust-database entries):
 *
 *   runtime  /opt/dedalo/bun/          (root-owned; every pin of every instance)
 *   trees    <install folder>, /srv/dedalo/<i>
 *
 * Written when the fapolicyd package is installed (a stopped daemon reads it when it starts), then
 * `fagenrules --load` (compiles rules.d; a running daemon reloads). A file of that name that is not
 * ours refuses the step (never replaced). --abort removes the file this install wrote.
 */

import {
	fapolicydRulesPath,
	isOurFapolicydRules,
	renderFapolicydRules,
} from '../../../../../publication/host_agent/src/provision/fapolicyd_rules.ts';
import type { HostCommand, HostCtx, HostPlanCtx } from '../contract.ts';
import { executeCommands } from '../execute.ts';
import { hostRefuse } from '../refuse.ts';
import { exec } from './common.ts';

/** The directory every runtime of every instance lives under (instancePaths' bunDir parent). */
export const RUNTIME_ROOT = '/opt/dedalo/bun';

/** Does this host run fapolicyd's policy (the package is installed)? */
export function hasFapolicyd(ctx: HostPlanCtx): boolean {
	return ctx.facts.packages.includes('fapolicyd');
}

export function fapolicydRulesName(ctx: HostPlanCtx): string {
	return `instance-${ctx.paths.instance.replaceAll('_', '-')}`;
}

export function fapolicydRulesFile(ctx: HostPlanCtx): string {
	return fapolicydRulesPath(fapolicydRulesName(ctx));
}

export function fapolicydRulesText(ctx: HostPlanCtx): string {
	return renderFapolicydRules({
		name: fapolicydRulesName(ctx),
		writer: `the Dedalo installer (instance ${ctx.paths.instance})`,
		runtimes: [RUNTIME_ROOT],
		trees: [ctx.paths.instanceDir, ctx.paths.srv],
	});
}

/** The write and the reload — nothing on a host without fapolicyd. */
export function fapolicydCommands(ctx: HostPlanCtx): HostCommand[] {
	if (!hasFapolicyd(ctx)) return [];
	return [
		{
			kind: 'write',
			path: fapolicydRulesFile(ctx),
			mode: 0o644,
			owner: 'root',
			group: 'root',
			content: fapolicydRulesText(ctx),
			label: `fapolicyd: let the instance's Bun run and open its trees (${fapolicydRulesFile(ctx)}; by directory, no trust entry)`,
		},
		exec(
			ctx,
			'fagenrules',
			['--load'],
			'fapolicyd: compile the rules and have a running daemon read them',
		),
	];
}

/** Before writing: a file of our name that is not ours is the operator's — refused, kept. */
export function assertFapolicydFileOurs(ctx: HostCtx): void {
	if (!hasFapolicyd(ctx)) return;
	const path = fapolicydRulesFile(ctx);
	if (
		!ctx.fs.exists(path) ||
		isOurFapolicydRules(ctx.fs.readText(path) ?? '', fapolicydRulesName(ctx))
	)
		return;
	hostRefuse(
		'install.step_failed',
		`${path} exists and is not Dedalo's (its first line is not the Dedalo marker): left as it is — rename it, then resume`,
	);
}

/** verify: the file in place, byte-equal (a host without fapolicyd: nothing to check). */
export function fapolicydCheck(ctx: HostCtx): [boolean, string][] {
	if (!hasFapolicyd(ctx)) return [];
	const path = fapolicydRulesFile(ctx);
	return [
		[
			ctx.fs.readText(path) === fapolicydRulesText(ctx),
			`${path} is missing or differs from the rules this install writes`,
		],
	];
}

/** --abort: the file this install wrote, then the reload (fapolicyd forgets the rules). */
export async function undoFapolicyd(ctx: HostCtx): Promise<string> {
	const path = ctx.created.fapolicyd_rules;
	if (!path) return '';
	if (
		ctx.fs.exists(path) &&
		isOurFapolicydRules(ctx.fs.readText(path) ?? '', fapolicydRulesName(ctx))
	) {
		ctx.fs.remove(path);
		await executeCommands(
			[exec(ctx, 'fagenrules', ['--load'], 'fapolicyd: forget the instance rules')],
			ctx,
		);
	}
	ctx.created.fapolicyd_rules = null;
	return '; fapolicyd rules removed';
}
