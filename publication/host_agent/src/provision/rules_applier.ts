/**
 * ROOT'S RULES APPLIER COPY (SEC7-008 / SEC7-042 / SEC7-044) — mirrors audit_rotator.ts.
 *
 * `provision apply` installs the zero-dependency closure of `src/rules/rules_apply_main.ts`,
 * the instance's verified Bun binary, an empty bunfig, and a `VERSION` record under
 * `<host_base>/rules_applier/<instance>/current/`. The per-instance root oneshot
 * `dedalo-pubhost-rules-<instance>.service` reads the agent-staged candidate file, re-validates
 * it with root's own `refuseDirectives()`, executes configtest (dropping to `dw_<instance>` for
 * media-backend mode — never uid 0), reloads the web unit, and writes `result.json` into root-owned
 * `liveDir`.
 *
 * PURE, ZERO-DEPENDENCY: node builtins and host_map_renderer.ts (digest and VERSION format).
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
 * The rules applier's closure, package-relative, sorted: every file `src/rules/rules_apply_main.ts`
 * reaches through value imports.
 */
export const RULES_APPLIER_FILES: readonly string[] = Object.freeze([
  'src/errors.ts',
  'src/exec.ts',
  'src/instance/roots.ts',
  'src/media/web_access.ts',
  'src/provision/exec_contract.ts',
  'src/provision/fapolicyd_rules.ts',
  'src/provision/flock.ts',
  'src/provision/init/parse/nginx.ts',
  'src/provision/init/parse/redirect.ts',
  'src/provision/layout.ts',
  'src/provision/lock.ts',
  'src/provision/root_program.ts',
  'src/rules/directives.ts',
  'src/rules/rules_apply_main.ts',
  'src/rules/txn.ts',
  'src/write_all.ts',
]);

export const RULES_APPLIER_ENTRY = 'src/rules/rules_apply_main.ts';
export const RULES_APPLIER_BUN = MAP_RENDERER_BUN;
export const RULES_APPLIER_BUNFIG = MAP_RENDERER_BUNFIG;
export const RULES_APPLIER_VERSION_FILE = MAP_RENDERER_VERSION_FILE;
export const RULES_APPLIER_CONFIG_FILE = 'config.json';
export const RULES_APPLIER_GRAMMAR = 1;

export type RulesApplierDecision =
  | { readonly install: true; readonly why: 'absent' | 'digest' }
  | { readonly install: false; readonly why: 'same' };

export function rulesApplierDecision(
  installedText: string | null,
  ownDigest: string,
): RulesApplierDecision {
  const installed = parseRendererVersion(installedText);
  if (installed === null) return { install: true, why: 'absent' };
  return installed.digest === ownDigest
    ? { install: false, why: 'same' }
    : { install: true, why: 'digest' };
}

export function renderRulesApplierVersion(digest: string, from: string): string {
  const version: RendererVersion = { grammar: RULES_APPLIER_GRAMMAR, digest, from };
  return renderRendererVersion(version);
}
