/**
 * ROOT'S AUDIT-ROTATOR COPY (RCY-100, decided option (a): the host-map renderer's pattern) — what
 * `provision apply` installs into `<host_base>/audit_rotator/<instance>/` (layout auditRotatorRoot: a
 * version directory `<digest>/` switched in through `current`, layout auditRotatorDir — agent_runtime.ts
 * ROOT COPIES SWITCHED WHOLE), and the rule that decides whether it installs.
 *
 * WHY A COPY. The hourly `<agent unit>-audit-rotate.service` is a ROOT oneshot. It ran the pinned
 * Bun and src/audit_rotate_main.ts from the declaration's bun_bin and agent_dir — which, in the
 * home layout, sit under the site account's home. A home given back to the site account (a hosting
 * panel's "fix permissions") made the site account's bytes root's, hourly, with no check at run
 * time. Root now runs ONLY its own copy: the zero-dependency closure of the entry
 * (AUDIT_ROTATOR_FILES, package-relative), the instance's verified Bun as `<dir>/bun`, an empty
 * `<dir>/empty.bunfig.toml` (passed as `--config=`), and a `VERSION` record written LAST. The copy
 * is root-owned (`u=rwX,go=rX`) under root's own host directory: nothing the agent, the site
 * account or a home tree holds is read as code by the unit (render/audit_rotate.ts).
 *
 * WHERE THE BYTES COME FROM: agent_dir, at apply time, judged first — every entry of the agent
 * tree must be root's and not group/world-writable (plan.ts agentTreeTrustRefusals, RCY-259), and
 * bun_bin is pinned code (plan.ts PINNED). A copy is only as trusted as its source at copy time;
 * after it, the source no longer matters to root.
 *
 * PER INSTANCE, so never a downgrade between siblings (RCY-267's class): each instance's apply
 * installs ITS OWN agent's rotator, replacing the copy whenever the digest differs — there is no
 * other instance's code to keep. The digest covers the closure AND the instance's Bun (apply.ts
 * observeHost, `bun` beside the closure paths): a Bun-only upgrade reinstalls root's copied Bun.
 *
 * PURE, ZERO-DEPENDENCY: node: builtins and host_map_renderer.ts (the digest and VERSION format).
 */
import {
	MAP_RENDERER_BUN,
	MAP_RENDERER_BUNFIG,
	MAP_RENDERER_VERSION_FILE,
	parseRendererVersion,
	type RendererVersion,
	renderRendererVersion,
} from './host_map_renderer';

/**
 * The rotator's closure, package-relative, sorted: every file src/audit_rotate_main.ts reaches
 * through value imports. tests/provision_audit_rotator.test.ts computes it from the sources and
 * holds it EQUAL to this list (no package import, src/config.ts outside it).
 */
export const AUDIT_ROTATOR_FILES: readonly string[] = Object.freeze([
	'src/audit_chain.ts',
	'src/audit_rotate_main.ts',
	'src/errors.ts',
	'src/exec.ts',
	'src/instance/roots.ts',
	'src/media/web_access.ts',
	'src/provision/exec_contract.ts',
	'src/provision/fapolicyd_rules.ts',
	'src/provision/flock.ts',
	'src/provision/layout.ts',
	'src/provision/lock.ts',
	'src/provision/root_program.ts',
	'src/write_all.ts',
]);

/** The entry the unit runs, below the copy's directory. */
export const AUDIT_ROTATOR_ENTRY = 'src/audit_rotate_main.ts';
/** The same three names as the renderer copy: the Bun, the empty bunfig, the record. */
export const AUDIT_ROTATOR_BUN = MAP_RENDERER_BUN;
export const AUDIT_ROTATOR_BUNFIG = MAP_RENDERER_BUNFIG;
export const AUDIT_ROTATOR_VERSION_FILE = MAP_RENDERER_VERSION_FILE;
/** The VERSION format's grammar field (the rotator has no wire grammar: fixed). */
export const AUDIT_ROTATOR_GRAMMAR = 1;

export type AuditRotatorDecision =
	| { readonly install: true; readonly why: 'absent' | 'digest' }
	| { readonly install: false; readonly why: 'same' };

/** Install when nothing (readable) is installed or the installed digest is not this agent's. */
export function auditRotatorDecision(
	installedText: string | null,
	ownDigest: string,
): AuditRotatorDecision {
	const installed = parseRendererVersion(installedText);
	if (installed === null) return { install: true, why: 'absent' };
	return installed.digest === ownDigest
		? { install: false, why: 'same' }
		: { install: true, why: 'digest' };
}

/** The VERSION body the install writes last. */
export function renderAuditRotatorVersion(digest: string, from: string): string {
	const version: RendererVersion = { grammar: AUDIT_ROTATOR_GRAMMAR, digest, from };
	return renderRendererVersion(version);
}
