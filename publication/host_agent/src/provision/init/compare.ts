/**
 * THE COMPARISON (spec §4, B2): host facts + the completed draft + the facts about the declared
 * layout → the item list, in §4.3's dependency order, every item under a FIXED id
 * (`--decide <id>=<option>` names it; ITEM_IDS is the catalog, tests/init_compare.test.ts runs
 * every emitted id and option through parseInitArgs). Three lists: `right` (nothing to do),
 * `change` (init will do it; `--yes` applies it unless `operatorFile`/`hostWide`), `decision`
 * (the operator answers; `blocking` ones stop the run until answered by an option that acts).
 *
 * Laws this module keeps:
 *   - It never acts and never reads: facts arrive as values (observe.ts, P2), the answers ride
 *     the completion (draft.ts). An item that would need a fact the contract does not carry is a
 *     blocking decision naming the missing fact — never a guess, never silently dropped.
 *   - Operator files are edited only by `{path, beforeSha, edit}` actions: act re-reads the file,
 *     requires the sha, computes the bytes (web_edit.ts) — compare never holds an `after` text.
 *   - The declaration body is canonicalDeclaration(decl) (layout.ts), the one writer.
 *   - A boolean or a label on an operator path is `hostWide` (never `--yes`); per-instance
 *     declarative labels (the exact home directory rule) are changes applied by provision apply.
 *   - An option whose action differs from the item's default carries it in `optionActions`
 *     (ComparedItem, a widening of types.ts Item — see the module's open issue).
 *
 * PURE, ZERO-DEPENDENCY: node: builtins, layout.ts, selinux.ts, the init contract and the pure
 * helpers it reuses (draft.ts, diff.ts, parse/*, pair.ts's planners).
 */
import { createHash } from 'node:crypto';
import { basename, dirname, join, posix } from 'node:path';
import type { SelinuxBoolean } from '../exec_contract';
import { APACHE_MODULES, BUN_ASSETS, NOLOGIN_SHELLS } from '../exec_contract';
import { fapolicydRulesCommands, fapolicydRulesCover, fapolicydRulesPath, RECOMMENDED_RUNTIME_ROOT } from '../fapolicyd_rules';
import type { AgentLayout, HostDeclaration } from '../layout';
import {
  BUN_KERNEL_FLOOR,
  canonicalDeclaration,
  DEFAULT_PATHS,
  dedicatedEngineGroup,
  ENGINE_ACCOUNT_PLACEHOLDER,
  FAPOLICYD_CONF,
  HOME_LAYOUT_NAMES,
  HOME_RELOCATED_NAMES,
  HOME_ROOT_MODE,
  instanceFapolicydRulesPath,
  MODES,
  NGINX_FLOOR,
  PUBHOST_GROUP,
  SYSTEMD_FLOOR,
  V1_PHP_FLOOR,
} from '../layout';
import { INIT_BASE } from '../lock';
import { v2EnvPath } from '../plan';
import { rotatedWebLog, rotatedWebLogName, WEB_LOG_SUFFIX } from '../render/logrotate';
import {
  canonicalPath,
  escapeSpec,
  HOME_TRAVERSE_TYPE,
  HTTPD_READABLE_TYPES,
  HTTPD_UNREADABLE_TYPES,
  isHomeLayout,
  moduleNeeded,
} from '../selinux';
import {
  FOREIGN_MODULE_HINT,
  installedModule,
  SELINUX_MODULE_NAME,
  SELINUX_MODULE_PRIORITY,
  selinuxModulePath,
  V2_TREE_TYPE,
} from '../selinux_module';
import { proposedAccount } from './api_ask';
import { firstRunInstruction, keptApplyCommand, MARIADB_SERVER_PACKAGE, MARIADB_SOCKET_CANDIDATES, MARIADB_TCP_HOST, MARIADB_TCP_PORT, MARIADB_UNIT, MARIADB_UNIT_NAMES, SOURCE_INSTALL_REL } from './constants';
import { lineEditDiff, unifiedDiff } from './diff';
import type { DraftCompletion, DraftDecision } from './draft';
import {
  describeVhost,
  fpmCandidates,
  homeCannotBeRoot,
  installedHome,
  isNetworkFs,
  layoutDecisionFor,
  modeText,
  mountOf,
  otherSitesIn,
  sandboxHides,
  selinuxRegisters,
  versionAtLeast,
  vhostSha8,
} from './draft';
import { siteOrigin } from './final_screen';
import { DOCS_BASE } from './help';
import { assertExplained, assertNoSkipTrap, shellWord, skipTrapChains } from './item_rules';
import { BY_HAND, BY_HAND_LABEL, BY_HAND_ONLY_STOP, leaveIt, restartByHandLine, whyOf } from './item_text';
import { MARIADB_ELSEWHERE, MARIADB_ITEM, mariadbMissing, socketWhere } from './mariadb_prerequisite';
import type { MediaAccess } from './media_access';
import { aclCommands, aclUnprintable } from './media_access';
import { shownOperatorLines } from './operator_lines';
import { pairItem, pairPlan, WORK_PAIR_SOURCE, workRuleFiles, workUnitLabel } from './pair';
import { groupHolders } from './parse/accounts';
import { unsupportedReason } from './parse/os';
import { POLKIT_DBUS_SERVICE, POLKIT_JS_FLOOR, POLKIT_UNIT } from './parse/polkit';
import { operatorText } from './report';
import type {
  Action,
  ApiAccountSource,
  CompareCtx,
  DeclaredFacts,
  FpmInstall,
  HostFacts,
  InitAction,
  InstallerMap,
  Item,
  ItemArea,
  ItemList,
  ItemOption,
  MapDef,
  MariadbAccountRow,
  Vhost,
  WorkUnit,
} from './types';
import { ITEM_ID_PATTERN } from './types';
import { REFERENCE_MARKER } from './web_edit';
import { isUnresolvedLog, judgeSiteLogs } from './web_logs';

/**
 * What allow_filesystem_mark = 1 does to polkit (measured, RHEL 10.2 two-machine drill, 2026-10-09):
 * polkit.service is sandboxed, so fapolicyd starts checking polkitd, which reads its rules files as
 * language files (application/javascript). fapolicyd-filter.conf leaves /usr/share out of the rpm
 * trust, so at polkit's next reload the distribution's own rules stop loading — host-wide. The
 * agent's own rule is named in the instance's fapolicyd rule file (fapolicyd_instance.ts: `allow
 * perm=open all : path=<it>`), so the agent keeps its grant.
 */
const FAPOLICYD_POLKIT_FACT =
  "with allow_filesystem_mark = 1 fapolicyd also checks the sandboxed polkit.service: polkitd reads its rules as language files, and the distribution's own rules (/usr/share/polkit-1/rules.d, left out of the rpm trust by fapolicyd-filter.conf) stop loading at polkit's next reload, host-wide (measured, RHEL 10.2: journalctl -u polkit shows 'Error loading script'); this instance's own polkit rule is named in its fapolicyd rule file, so the agent keeps its grant";

/* ── the item catalog ─────────────────────────────────────────────────────────────── */

/**
 * An Item, plus what an option other than the default does. GAP (types.ts is P1's): Item carries
 * one `action`, so a decision whose options act differently (`selinux.home_traverse` boolean,
 * `selinux.media_access` boolean) states the others here.
 */
export interface ComparedItem extends Item {
  readonly optionActions?: Readonly<Record<string, InitAction>>;
  readonly optionCommands?: Readonly<Record<string, readonly string[]>>;
}

/** Every fixed id compare may emit (spec §4.3), in dependency order. */
export const ITEM_IDS = Object.freeze([
  'host.os',
  'host.panel',
  'host.systemd',
  'host.polkit',
  'host.mariadb',
  'host.web',
  'host.php_mode',
  'host.fpm_install',
  'host.web_version',
  'host.kernel',
  'host.noexec',
  'host.fapolicyd',
  'host.fapolicyd_mounts',
  'host.fapolicyd_work',
  'host.unit_sandbox',
  'host.remi_label',
  'host.fpm_config_test',
  'host.fpm_cli',
  'host.cpu',
  'host.tools',
  'host.chattr',
  'host.nss',
  'host.selinux',
  'host.selinux_tools',
  'host.root_context',
  'declaration.fields',
  'declaration.apis',
  'declaration.layout',
  'declaration.fpm',
  'declaration.vhost',
  'declaration.work_unit',
  'declaration.home',
  'declaration.v1_user',
  'declaration.state_root',
  'declaration.layout_dirs',
  'declaration.shared_code',
  'account.pubhost_group',
  'account.v2_group',
  'account.agent_user',
  'account.v2_user',
  'account.v1_user',
  'account.engine_group',
  'account.media_access',
  'account.media_web_access',
  'home.root',
  'selinux.home_traverse',
  'api_config.v1_db_transport',
  'selinux.db_connect',
  'selinux.media_access',
  'selinux.v2_policy',
  'bun.install',
  'code.install',
  'declaration.write',
  'provision.apply',
  'provision.restart',
  'api_config.database_account',
  'api_config.v2_env',
  'api_config.v1_config',
  'web.modules',
  'web.nginx_map',
  'web.logs',
  'verify.agent',
  'pair.engine',
  'pair.package',
  'pair.instructions',
  'init.keep_ref',
] as const);

/** The id families keyed by a sha8 (spec §4.3 items 13-15). */
export const ITEM_ID_FAMILIES = Object.freeze(['web.manual_lines.', 'web.nginx_manual_map.', 'web.vhost.'] as const);

export function isKnownItemId(id: string): boolean {
  if ((ITEM_IDS as readonly string[]).includes(id)) return true;
  return ITEM_ID_FAMILIES.some(prefix => id.startsWith(prefix) && /^[0-9a-f]{8}$/.test(id.slice(prefix.length)));
}

/**
 * The USAGE check of the answers (spec §1.2 `--decide`: an unknown id or option is USAGE): an id
 * outside the catalog, or an option the emitted decision does not offer. An answer to an item a
 * recompute made `right` (a relocation done) is not an error: it was valid when given.
 */
export function unknownAnswers(items: readonly Item[], answers: ReadonlyMap<string, string>): string[] {
  const problems: string[] = [];
  for (const [id, option] of answers) {
    if (!isKnownItemId(id)) {
      problems.push(`--decide ${id}: no such item`);
      continue;
    }
    const item = items.find(row => row.id === id);
    if (item?.options === undefined || item.options.length === 0) continue;
    if (!item.options.some(row => row.id === option)) {
      problems.push(`--decide ${id}=${option}: the options are ${item.options.map(row => row.id).join(', ')}`);
    }
  }
  return problems;
}

/* ── builders ─────────────────────────────────────────────────────────────────────── */

/** "By hand" beside an option init could take, with what THIS item's by-hand answer means. */
function byHand(effect: string, label = BY_HAND_LABEL): ItemOption {
  return Object.freeze({ ...BY_HAND, label, effect });
}

/** The option init carries out itself (id `act`): its own label and what it does. */
function act(label: string, effect: string): ItemOption {
  return Object.freeze({ id: 'act', label, resolves: 'act', effect });
}

/**
 * `act` on a file of the operator's (decision_class.ts): choosing it asks for a typed `yes`.
 * Owner decision 2026-11-28: only an edit of the operator's own file (or the removal of a secret)
 * is confirmed by typing; an SELinux boolean is an ordinary numbered choice.
 */
function actOnYourFile(label: string, effect: string): ItemOption {
  return Object.freeze({ ...act(label, effect), confirm: 'typed' });
}

type Draft = { -readonly [K in keyof ComparedItem]: ComparedItem[K] };

function item(id: string, area: ItemArea, list: ItemList, title: string, extra: Partial<Draft> = {}): ComparedItem {
  if (!ITEM_ID_PATTERN.test(id)) throw new Error(`compare: item id '${id}' breaks ${ITEM_ID_PATTERN.source}`);
  assertNoSkipTrap(id, extra.options, extra.optional === true);
  // Why it matters: the call site's own sentence, else the item's (item_text.ts). A decision
  // without one is refused HERE (item_rules.ts), as is an option that does not say what it does.
  const why = extra.why ?? (list === 'decision' ? whyOf(id) : undefined);
  const row = {
    id,
    area,
    list,
    title,
    facts: [],
    commands: [],
    after: [],
    blocking: false,
    optional: false,
    operatorFile: false,
    hostWide: false,
    ...extra,
    ...(why === undefined ? {} : { why }),
  };
  assertExplained(row);
  return Object.freeze(row);
}

function right(id: string, area: ItemArea, title: string, facts: readonly string[] = [], extra: Partial<Draft> = {}): ComparedItem {
  return item(id, area, 'right', title, { facts: [...facts], ...extra });
}

/** A decision only the operator can settle by hand: init stops until it is (spec §4.1 `manual`). */
function blocked(id: string, area: ItemArea, title: string, facts: readonly string[], commands: readonly string[] = [], extra: Partial<Draft> = {}): ComparedItem {
  return item(id, area, 'decision', title, {
    facts: [...facts],
    commands: [...commands],
    options: [BY_HAND_ONLY_STOP],
    defaultOption: 'manual',
    blocking: true,
    ...extra,
  });
}

function fromDecision(decision: DraftDecision, after: readonly string[] = []): ComparedItem {
  return item(decision.id, decision.area, 'decision', decision.title, {
    facts: [...decision.facts],
    commands: [...decision.commands],
    options: [...decision.options],
    ...(decision.why === undefined ? {} : { why: decision.why }),
    ...(decision.defaultOption === undefined ? {} : { defaultOption: decision.defaultOption }),
    ...(decision.noRecommendation === undefined
      ? {}
      : { noRecommendation: decision.noRecommendation }),
    blocking: decision.blocking,
    after: [...after],
  });
}

export { shellWord };

function sha8(text: string): string {
  return createHash('sha256').update(text).digest('hex').slice(0, 8);
}

function selinuxType(context: string | null | undefined): string | null {
  return context?.split(':')[2] ?? null;
}

function plural(count: number, word: string): string {
  return `${count} ${word}${count === 1 ? '' : 's'}`;
}

/** The value of a dotted declaration field, as the `declaration.fields` line prints it. */
function fieldValue(decl: HostDeclaration, field: string): string {
  let value: unknown = decl;
  for (const key of field.split('.')) value = (value as Record<string, unknown> | undefined)?.[key];
  return typeof value === 'string' ? value : JSON.stringify(value);
}

function describeAction(action: Action): string {
  if ('path' in action) return `${action.op} ${action.path}`;
  if ('unit' in action) return `${action.op} ${action.unit}`;
  return action.op;
}

/**
 * The reference comment as web_edit.ts writes it (its marker is web_edit's; the tail is restated
 * until web_edit exports the whole line — open issue to P6). Shown only: act computes the bytes.
 */
const referenceComment = (instance: string) => `# ${REFERENCE_MARKER(instance)} — managed by \`provision init\`; delete both lines to detach`;

/* ── fapolicyd ───────────────────────────────────────────────────────────────────── */

/** `<key> = <value>` in fapolicyd.conf: a line that sets the key is replaced, else one is added. */
function fapolicydSet(key: string, value: string): string {
  return `grep -qE '^[[:space:]]*${key}[[:space:]]*=' ${FAPOLICYD_CONF} && sed -i -E 's/^[[:space:]]*${key}[[:space:]]*=.*/${key} = ${value}/' ${FAPOLICYD_CONF} || echo '${key} = ${value}' >> ${FAPOLICYD_CONF}`;
}

/**
 * `allow_filesystem_mark = 0` (fapolicyd's default), then the restart that reads it. NOT 1 (C6 campaign
 * 2026-11-30, S4, RHEL 10.2): with 1 fapolicyd also checks the sandboxed web server, which is then
 * denied every untrusted language file it serves — the work system's published client (`.js`)
 * answered 403 — and polkit (FAPOLICYD_POLKIT_FACT).
 */
export const FAPOLICYD_MOUNTS_COMMANDS: readonly string[] = Object.freeze([fapolicydSet('allow_filesystem_mark', '0'), 'systemctl try-restart fapolicyd']);

/**
 * host.fapolicyd_mounts. 0 (the default) is RIGHT: the sandboxed services (the agent, v2, the
 * web server) are not checked — the instance's rule file lets the agent's code run anyway. 1 is the
 * one worth changing back: the web server is checked too and denied the untrusted `.js` it serves.
 */
function fapolicydMountsItem(filesystemMark: boolean): ComparedItem {
  const unchecked =
    "allow_filesystem_mark = 0 (fapolicyd's default): it marks mounts, so it never sees what a service with its own mount namespace opens — the agent, v2 and the web server (ProtectSystem=, ProtectHome=, PrivateTmp=) run unchecked, whatever its rules say (measured, RHEL 9.8)";
  if (!filesystemMark) {
    return right('host.fapolicyd_mounts', 'host', 'fapolicyd and the services', [
      unchecked,
      "allow_filesystem_mark = 1 would check them, and then denies the sandboxed web server every untrusted language file it serves: the work system's published client (.js) answered 403 (measured, RHEL 10.2) — keep 0",
    ]);
  }
  return item('host.fapolicyd_mounts', 'host', 'decision', 'fapolicyd and the services', {
    facts: [
      'allow_filesystem_mark = 1: fapolicyd also checks the sandboxed web server, which is then denied every untrusted language file it serves — the work system\'s published client (.js) answered 403 (measured, RHEL 10.2), and so would the Publication API v1 release',
      FAPOLICYD_POLKIT_FACT,
      'allow_filesystem_mark = 0 (the default) stops that: the sandboxed services run unchecked by fapolicyd (recommended)',
    ],
    commands: [...FAPOLICYD_MOUNTS_COMMANDS],
    options: [
      byHand('you set allow_filesystem_mark = 0 yourself with the two commands shown (it changes fapolicyd for the whole server). init goes on with the install meanwhile', "I'll change it by hand"),
      leaveIt('fapolicyd keeps checking the sandboxed services: the web server stays denied the untrusted .js it serves (403) unless a rules file of yours allows it'),
    ],
    defaultOption: 'manual',
    optional: true,
    hostWide: true,
  });
}

/**
 * host.fapolicyd_work (C6 campaign 2026-11-30, S4): the work system on this host runs the pairing
 * as its account with its own Bun, which reads its checkout's TypeScript — and fapolicyd's default
 * rules deny an unprivileged account an untrusted program and every untrusted `.js`/`.ts` (measured:
 * EPERM reading scripts/publication_host_pair.ts, no pairing). Right when one of Dédalo's rule files
 * (the work installer writes one per instance) already lets that Bun run and open the checkout;
 * else the rule file to write, by directory — never trust entries (35 318 of them overflowed
 * fapolicyd's database). One file per work account with all its runtimes and trees, and an execute
 * rule only for a Bun directory that is root's alone (pair.ts workRuleFiles). Printed, written by
 * the operator: init writes no file under /etc/fapolicyd.
 */
function fapolicydWorkItem(facts: HostFacts): ComparedItem | null {
  if (facts.work.length === 0) return null;
  const rules = facts.fapolicyd.rules ?? [];
  const uncovered = facts.work.filter(unit => !fapolicydRulesCover(rules, unit.bun, `${unit.checkout}/${WORK_PAIR_SOURCE}`));
  if (uncovered.length === 0) {
    return right('host.fapolicyd_work', 'host', 'fapolicyd and the work system', [
      `a Dédalo rule file in /etc/fapolicyd/rules.d lets the work system's Bun run and open its checkout (${facts.work.map(unit => unit.checkout).join(', ')}): the pairing can run`,
    ]);
  }
  const { files, refused } = workRuleFiles(facts.work, uncovered);
  const commands = files.map(file => fapolicydRulesCommands(file)[0] as string);
  if (commands.length > 0) commands.push('fagenrules --load');
  const paths = files.map(file => fapolicydRulesPath(file.name));
  return item('host.fapolicyd_work', 'host', 'decision', 'fapolicyd and the work system', {
    facts: [
      `fapolicyd is installed (${facts.fapolicyd.active ? 'running' : 'not running now'}) and no Dédalo rule file lets the work system's Bun (${uncovered.map(unit => unit.bun).join(', ')}) run and open its checkout: the pairing runs that Bun as ${uncovered.map(unit => unit.user).join(', ')}, and fapolicyd denies it (EPERM, 'Operation not permitted' — measured, RHEL 10.2)`,
      ...(paths.length === 0
        ? []
        : [`the commands write ${paths.join(', ')} (one file per work account, with every Bun directory and checkout of that account's work systems): that Bun's directory may run and open the checkout, by directory — no file is added to the trust database (trusting the tree file by file overflowed it: MDB_MAP_FULL), then fagenrules loads it`]),
      ...refused,
    ],
    commands,
    options: [
      commands.length === 0
        ? byHand(`there is no command to run: you install Bun under ${RECOMMENDED_RUNTIME_ROOT} (root-owned) and point the work system's service at it, then run init again for the rule. init goes on meanwhile; the pairing ${facts.fapolicyd.active ? 'fails until then' : 'needs it once fapolicyd runs'}`, "I'll move Bun by hand")
        : byHand(`you run the commands shown as root (a file of Dédalo's own under /etc/fapolicyd/rules.d; one already there that is not Dédalo's is left as it is). init goes on meanwhile; the pairing ${facts.fapolicyd.active ? 'fails until it is loaded' : 'needs it once fapolicyd runs'}`, "I'll write it by hand"),
      leaveIt(`no rule is written: while fapolicyd runs, the pairing fails with EPERM (init names fapolicyd as the cause)`),
    ],
    defaultOption: 'manual',
    optional: true,
    hostWide: true,
  });
}

/**
 * host.fapolicyd (C7 campaign 2026-11-30, S4). Nothing to decide: provision apply writes ONE rule
 * file for the instance (fapolicyd_instance.ts) — its Bun directory may run and open the agent's
 * code and the releases, BY DIRECTORY — and loads it. No trust entry: the trust file it replaced
 * (one line per file of every release) overflowed fapolicyd's database at the first push, and so
 * neither fapolicyd's `trust` backends nor its `integrity` mode decide anything for Dédalo any
 * more (the two items that judged them are gone: a question whose answer changes nothing).
 */
function fapolicydItems(facts: HostFacts, layout: AgentLayout | null, decl: HostDeclaration | null): ComparedItem[] {
  const fapolicyd = facts.fapolicyd;
  if (!fapolicyd.installed) return [right('host.fapolicyd', 'host', 'fapolicyd', ['fapolicyd is not installed'])];
  const instance = layout?.instance ?? decl?.instance ?? '<instance>';
  // `<instance>` before a declaration exists: the same spelling, as a placeholder the operator reads.
  const file = instanceFapolicydRulesPath(instance);
  const conf = fapolicyd.conf;
  const out: ComparedItem[] = [
    right('host.fapolicyd', 'host', 'fapolicyd', [
      `fapolicyd is installed (${fapolicyd.active ? 'running' : 'not running'})`,
      `nothing to run by hand: provision apply writes ${file} — the agent's Bun directory may run, and open the agent's code and the releases, by directory — and has fapolicyd read it. A release pushed later needs nothing more, and no file is added to fapolicyd's trust database`,
      ...(conf === null ? [`${FAPOLICYD_CONF} could not be read: allow_filesystem_mark is not judged (fapolicyd-cli --check-config)`] : []),
    ]),
  ];
  if (conf !== null) out.push(fapolicydMountsItem(conf.filesystemMark));
  const work = fapolicydWorkItem(facts);
  if (work !== null) out.push(work);
  return out;
}

/* ── compare ──────────────────────────────────────────────────────────────────────── */

/** `path` as a file-context spec in the spelling this host's policy takes (selinux.ts canonicalPath). */
function specOf(env: Env, path: string): string {
  return escapeSpec(canonicalPath(path, env.facts.selinux.equivalences));
}

interface Env {
  readonly facts: HostFacts;
  readonly completion: DraftCompletion;
  readonly declared: DeclaredFacts | null;
  readonly ctx: CompareCtx;
  readonly decl: HostDeclaration | null;
  readonly layout: AgentLayout | null;
  readonly answers: ReadonlyMap<string, string>;
  readonly el: boolean;
  /** SELinux permissive/enforcing on EL (labels applied, booleans read). */
  readonly selinuxOn: boolean;
  readonly pkg: 'apt' | 'dnf';
  /** EL 9: AppStream PHP/nginx are `dnf module` streams; EL 10 has none (OsSupport.dnfModules). */
  readonly dnfModules: boolean;
  /** EL 10: the one PHP version AppStream ships (OsSupport.appStreamPhp); null otherwise. */
  readonly appStreamPhp: string | null;
  readonly homeLayout: boolean;
  readonly home: string | null;
  readonly homeReasons: readonly string[];
  readonly fpm: FpmInstall | null;
  readonly vhost: Vhost | null;
  /** The chosen vhost's address-family twins (completion.vhostTwins): each gets the same include. */
  readonly vhostTwins: readonly Vhost[];
  /**
   * The instance serves the Publication API v1 (completion.servesV1). False = v2-only: no PHP item
   * at all — no FPM, PHP CLI or PHP-handler fact, no v1 account, no v1 database transport, no v1
   * configuration.
   */
  readonly v1: boolean;
}

/**
 * Spec §4: every §4.3 item that applies to this host and draft, in dependency order. `declared` is
 * null when the completion produced no valid layout (nothing declared can be observed then).
 */
export function compare(
  facts: HostFacts,
  completion: DraftCompletion,
  declared: DeclaredFacts | null,
  ctx: CompareCtx,
): ComparedItem[] {
  const layout = completion.layout;
  const el = facts.os.family === 'el';
  const site = layout?.site ?? null;
  const reasons =
    completion.declaration?.site === undefined || completion.declaration === null
      ? []
      : homeCannotBeRoot(site?.home ?? completion.declaration.site.home ?? join('/home', completion.declaration.site.domain), facts, completion.fpm, declared);
  const env: Env = {
    facts,
    completion,
    declared,
    ctx,
    decl: completion.declaration,
    layout,
    answers: completion.answers,
    el,
    selinuxOn: el && (facts.selinux.mode === 'enforcing' || facts.selinux.mode === 'permissive') && facts.selinux.policy === 'targeted',
    pkg: facts.os.support?.packageTool ?? (el ? 'dnf' : 'apt'),
    dnfModules: facts.os.support?.dnfModules ?? false,
    appStreamPhp: facts.os.support?.appStreamPhp ?? null,
    homeLayout: completion.kind === 'home' && site !== null && reasons.length === 0,
    home: site?.home ?? null,
    homeReasons: reasons,
    fpm: completion.fpm,
    vhost: completion.vhost,
    vhostTwins: completion.vhostTwins,
    v1: completion.servesV1,
  };
  const items: ComparedItem[] = [
    ...hostItems(env),
    ...declarationItems(env),
    ...accountItems(env),
    ...mediaAgentAccessItem(env),
    ...mediaWebAccessItem(env),
    ...homeItems(env),
    ...selinuxItems(env),
  ];
  items.push(...codeItems(env, items));
  items.push(...applyItems(env, items));
  items.push(...apiConfigItems(env));
  items.push(...webItems(env));
  items.push(...tailItems(env, items));
  // `after` names only items this run emits (an absent dependency is no dependency).
  const ids = new Set(items.map(row => row.id));
  const list = items.map((row) =>
    row.after.every((id) => ids.has(id))
      ? row
      : Object.freeze({ ...row, after: row.after.filter((id) => ids.has(id)) }),
  );
  // No trap answer, across items (item_rules.ts): a required item never runs after a skippable one.
  const chains = skipTrapChains(list);
  if (chains.length > 0) throw new Error(`compare: ${chains.join('; ')}`);
  return list;
}

/* ── 1. host.* (never acted on) ───────────────────────────────────────────────────── */

/**
 * host.mariadb (C7 S3 F5, mariadb_prerequisite.ts): a configuration file this run writes reaches a
 * MariaDB of this server, and there is none (or it is stopped) — a prerequisite, said before the
 * first question with its command. Nothing when a MariaDB was found. `--decide
 * host.mariadb=elsewhere` says it is reachable somewhere discovery does not look — another
 * machine, a container, a socket file or a port of its own: init then asks where, as before, and
 * remembers the answer (answers_kept.ts STATED_ANSWERS: a re-run needs no flag).
 */
function mariadbItems(env: Env, install: (packages: string) => string): ComparedItem[] {
  const { facts, declared, layout } = env;
  const missing = mariadbMissing(facts.mariadb, {
    v2Configured: declared?.apiConfig.v2?.exists === true,
    v1Pending: layout?.v1 != null && declared?.apiConfig.v1?.exists !== true,
    v1OverNetwork: env.answers.get('api_config.v1_db_transport') === 'tcp',
    configuredHere: env.ctx.account?.configuredHere ?? null,
  });
  if (missing === null) return [];
  if (env.answers.get(MARIADB_ITEM) === MARIADB_ELSEWHERE) {
    return [right(MARIADB_ITEM, 'host', 'MariaDB', [MARIADB_ELSEWHERE_FACT])];
  }
  const elsewhere = `a MariaDB that is reachable elsewhere instead (another machine, a container, a socket file or a port of its own): run init again with --decide ${MARIADB_ITEM}=${MARIADB_ELSEWHERE}, and it asks where — its socket file, or its host and port. The answer is remembered`;
  const { title, found, command } = missing === 'absent' ? mariadbAbsent(install) : mariadbStopped(facts.mariadb.serverUnit ?? MARIADB_UNIT);
  // C11 S3#1: an instance already configured against this MariaDB is not "already right" while it
  // is gone — said as such, beside what was measured of the server itself.
  const configured = (env.ctx.account?.configuredHere ?? null) !== null ? [MARIADB_CONFIGURED_FACT] : [];
  return [blocked(MARIADB_ITEM, 'host', title, [found, ...configured, elsewhere], [command], { options: [BY_HAND_ONLY_STOP, MARIADB_ELSEWHERE_OPTION], why: mariadbWhy(missing, configured.length > 0) })];
}

/** Said when an API configuration file on this server reads from this machine's MariaDB (run.ts configuredHere). */
export const MARIADB_CONFIGURED_FACT =
  "the public APIs' configuration on this server reads from this machine's MariaDB (its socket file, or this machine's address): until MariaDB runs here, they cannot answer — API v2's health check answers 503";

/**
 * WHY, by what was measured (C10 F8, C11 S3#2): a MariaDB that is installed and stopped is never
 * explained as one to install. item_text.ts WHY['host.mariadb'] is the absent, not-configured case.
 */
function mariadbWhy(missing: 'absent' | 'stopped', configured: boolean): string | undefined {
  if (missing === 'absent') {
    return configured
      ? 'the public APIs of this instance are configured to read the published data from a MariaDB of this server, and none is installed now: until there is one, they cannot answer. Installing a database server is yours to do: init installs none'
      : whyOf(MARIADB_ITEM);
  }
  return configured
    ? 'the public APIs of this instance read the published data from the MariaDB of this server, which is installed and not running: until it runs again, they cannot answer. Starting it is yours to do: init never runs a database server'
    : 'the public APIs read the published data from MariaDB, and the one of this server is installed and not running. Starting it is yours to do: init never runs a database server. Once it runs, init creates the databases and the read-only account of the public APIs itself';
}

interface MariadbStop {
  readonly title: string;
  readonly found: string;
  readonly command: string;
}

/** No MariaDB server on this machine: what was looked at, and the package. */
function mariadbAbsent(install: (packages: string) => string): MariadbStop {
  return {
    title: 'MariaDB is not installed on this server',
    found: `MariaDB is not installed on this server: no socket file, nothing listening on port 3306, and systemd knows no unit of a MariaDB or MySQL server (${MARIADB_UNIT_NAMES.map(name => `${name}.service`).join(', ')}, or an instance of one)`,
    command: install(MARIADB_SERVER_PACKAGE),
  };
}

/** One is installed and stopped: the unit systemd has, named and started. */
function mariadbStopped(unit: string): MariadbStop {
  return {
    title: 'MariaDB is not running on this server',
    found: `MariaDB is installed on this server (${unit}.service) but is not running: no socket file, nothing listening on port 3306`,
    command: `systemctl enable --now ${unit}`,
  };
}

/** Offered to `--decide` only (both options are the operator's to do, so the item is never prompted: decision_class.ts). */
const MARIADB_ELSEWHERE_OPTION: ItemOption = Object.freeze({
  id: MARIADB_ELSEWHERE,
  label: 'MariaDB is reachable elsewhere (another machine, a container, a non-default socket or port)',
  resolves: 'manual',
  effect: 'init looks for no MariaDB server of this machine: it asks where the one you run is (its socket file, or its host and port), and the read-only account you create there. The answer is remembered for later runs',
});
/** The item once that answer was given (this run's `--decide`, or an earlier run's, remembered). */
export const MARIADB_ELSEWHERE_FACT = `MariaDB is reachable elsewhere, as you said (another machine, a container, or a socket file or port of its own): init asks where it is and the account of the public APIs. To take it back: --decide ${MARIADB_ITEM}=manual`;

function hostItems(env: Env): ComparedItem[] {
  const { facts, layout, decl, el, pkg } = env;
  const out: ComparedItem[] = [];
  const install = (packages: string) => `${pkg} install ${packages}`;

  // host.os
  const os = `${facts.os.id} ${facts.os.versionId}`;
  if (facts.os.supported && facts.os.support !== null) {
    out.push(right('host.os', 'host', 'operating system', [`${os}: supported (${facts.os.support.packageTool}, ${facts.os.support.apacheFlavor} Apache layout)`]));
  } else {
    // parse/os.ts names why (Ubuntu 22.04: polkit; EL 8: systemd and kernel; the rest: not supported).
    const why = unsupportedReason({ id: facts.os.id, versionId: facts.os.versionId, idLike: facts.os.family === 'el' ? ['rhel'] : [], prettyName: os }) ?? `${os} is not supported`;
    out.push(blocked('host.os', 'host', 'operating system', [why], [`${DOCS_BASE}install/publication_host_manual/ (the manual install)`]));
  }

  // host.panel
  out.push(
    facts.panel === null
      ? right('host.panel', 'host', 'hosting panel', ['no hosting panel found'])
      : blocked('host.panel', 'host', 'hosting panel', [`${facts.panel} manages this host: init does not act on a panel host; the manual guide applies`]),
  );

  // host.systemd
  if (facts.systemd === null || facts.systemd < SYSTEMD_FLOOR) {
    out.push(blocked('host.systemd', 'host', 'systemd', [`systemd ${facts.systemd ?? 'unknown'}: below ${SYSTEMD_FLOOR}, the oldest systemd the units are rendered for`]));
  } else {
    out.push(right('host.systemd', 'host', 'systemd', [`systemd ${facts.systemd} ≥ ${SYSTEMD_FLOOR}`]));
  }

  // host.polkit
  if (facts.polkit.version === null) {
    out.push(blocked('host.polkit', 'host', 'polkit', ['polkit is not installed: the agent reloads the web server through a polkit grant'], [install(el ? 'polkit' : 'polkitd')]));
  } else if (facts.polkit.version < POLKIT_JS_FLOOR) {
    out.push(blocked('host.polkit', 'host', 'polkit', [`polkit 0.${facts.polkit.version}: below 0.${POLKIT_JS_FLOOR}, which reads the JavaScript rules the grant is written in`]));
  } else if (facts.polkit.state === 'masked') {
    out.push(blocked('host.polkit', 'host', 'polkit', ['polkit.service is masked: nothing can start it, so every grant is refused'], ['systemctl unmask polkit.service']));
  } else if (facts.polkit.state === 'not_activatable') {
    out.push(
      blocked(
        'host.polkit',
        'host',
        'polkit',
        [`polkit is not running and the system bus cannot start it (${POLKIT_DBUS_SERVICE} does not name ${POLKIT_UNIT})`],
        [`${pkg} reinstall ${el ? 'polkit' : 'polkitd'}`, `systemctl start ${POLKIT_UNIT}`],
      ),
    );
  } else {
    // polkitd is D-Bus-activated: an idle host runs it only after the first request (parse/polkit.ts).
    out.push(right('host.polkit', 'host', 'polkit', [`polkit ${facts.polkit.version}: ${facts.polkit.state === 'running' ? 'running' : 'started on demand by the system bus'}`]));
  }

  // No sudo item: root's rules-apply oneshot runs the configtest and the reload, so the agent holds no sudo grant (SEC7-042/044).
  out.push(...mariadbItems(env, install));

  // host.web (several servers is a completion decision)
  const webDecision = env.completion.decisions.find(row => row.id === 'host.web');
  if (webDecision !== undefined) out.push(fromDecision(webDecision));
  else if (facts.web.candidates.length === 0) {
    out.push(blocked('host.web', 'host', 'web server', ['no apache2, httpd or nginx unit was found; init never installs one'], [install(el ? 'httpd' : 'apache2')]));
  } else out.push(right('host.web', 'host', 'web server', [`${layout?.web.server ?? facts.web.server ?? facts.web.candidates[0]} (${facts.web.unit ?? 'unit unknown'})`]));

  const server = layout?.web.server ?? decl?.web.server ?? facts.web.server;
  const hasSite = env.completion.siteDomain !== null;

  // host.php_mode (apache + site + v1)
  if (server === 'apache' && hasSite && env.v1) {
    const phpFacts: string[] = [];
    if (facts.web.phpModuleOnly) {
      phpFacts.push(
        'mod_php runs under prefork with no FPM handler: `php_admin_flag engine off` in our <Directory> keeps it off the v1 tree; v1 runs in its own FPM pool',
        'proxy_fcgi must be loaded (10-proxy_h2.conf/00-proxy.conf); the Apache modules are checked further down',
      );
    } else if (facts.web.phpModule) {
      phpFacts.push('v1 runs in its own FPM pool alongside mod_php; proxy_fcgi required; the v1 <Directory> turns the module\'s engine off');
    }
    if (facts.web.globalPhpHandler !== null) {
      phpFacts.push(
        `${facts.web.globalPhpHandler.file} sends .php to its pool server-wide${facts.web.globalPhpHandler.insideIf ? ' inside <If>' : ''}; the web include's own <If> handler, merged later inside the vhost, overrides it in the v1 tree`,
      );
    }
    if (phpFacts.length === 0) phpFacts.push('no server-wide PHP handler: the web include adds v1\'s own');
    out.push(right('host.php_mode', 'host', 'how PHP runs in the web server', phpFacts));
  }

  // host.fpm_install (site + v1)
  if (hasSite && env.v1) {
    const candidates = fpmCandidates(facts);
    const below = facts.fpm.filter(row => !candidates.includes(row));
    const belowFact = below.map(row => `${row.flavor} PHP ${row.version} (${row.unit}) is below the v1 floor ${V1_PHP_FLOOR}: not a candidate`);
    const declaredFpm = decl?.site?.fpm;
    if (facts.fpm.length === 0) {
      // EL 9's default AppStream PHP is 8.0, below the floor: the module stream is the only command that works
      out.push(
        blocked(
          'host.fpm_install',
          'host',
          'PHP-FPM',
          ['no PHP-FPM is installed: v1 runs in its own PHP-FPM pool'],
          el ? [fpmInstallCommand('el', V1_PHP_FLOOR, env.dnfModules)] : [install('php-fpm')],
        ),
      );
    } else if (candidates.length === 0) {
      out.push(
        blocked(
          'host.fpm_install',
          'host',
          'PHP-FPM',
          belowFact,
          el
            ? [fpmInstallCommand('el', V1_PHP_FLOOR, env.dnfModules), `dnf install php${V1_PHP_FLOOR.replace('.', '')}-php-fpm php${V1_PHP_FLOOR.replace('.', '')}-php-cli   # the Remi alternative`]
            : [install(`php${V1_PHP_FLOOR}-fpm php${V1_PHP_FLOOR}-cli`)],
        ),
      );
    } else if (declaredFpm !== undefined && env.fpm === null && declaredFpm.flavor === 'el' && env.appStreamPhp !== null && declaredFpm.version !== env.appStreamPhp) {
      // EL 10: no module streams. AppStream's `php-fpm` is its default PHP; another version is an
      // ALTERNATIVE package `php<v>-fpm` (measured RHEL 10.2: php8.4-fpm) installing the same paths
      // (/usr/sbin/php-fpm, php-fpm.service, /etc/php-fpm.d) — flavor 'el' — and conflicting with
      // the default one: one system PHP, so over an installed el PHP it needs --allowerasing.
      const v = declaredFpm.version;
      const nn = v.replace('.', '');
      const installedEl = facts.fpm.filter(row => row.flavor === 'el');
      out.push(
        blocked(
          'host.fpm_install',
          'host',
          'PHP-FPM',
          [
            `the declared el PHP ${v} is not installed. AppStream's php-fpm is PHP ${env.appStreamPhp}; another AppStream PHP is its alternative package php${v}-fpm (the same paths, flavor 'el'), where this release ships it — \`dnf list 'php*-fpm'\` shows which`,
            ...installedEl.map(row => `php${v}-fpm replaces the installed el PHP ${row.version} (${row.unit}): one system PHP, every pool in /etc/php-fpm.d then runs PHP ${v}`),
            ...belowFact,
          ],
          [
            `dnf install ${installedEl.length > 0 ? '--allowerasing ' : ''}php${v}-fpm php${v}-cli   # AppStream's alternative package, where this release ships it`,
            `dnf install php${nn}-php-fpm php${nn}-php-cli   # or Remi, then declare site.fpm {"flavor": "remi", "version": "${v}"}`,
            `dnf install php-fpm php-cli   # or the default AppStream PHP, then declare site.fpm {"flavor": "el", "version": "${env.appStreamPhp}"}`,
          ],
        ),
      );
    } else if (declaredFpm !== undefined && env.fpm === null) {
      out.push(
        blocked('host.fpm_install', 'host', 'PHP-FPM', [`the declared ${declaredFpm.flavor} PHP ${declaredFpm.version} is not installed`, ...belowFact], [fpmInstallCommand(declaredFpm.flavor, declaredFpm.version, env.dnfModules)]),
      );
    } else {
      out.push(right('host.fpm_install', 'host', 'PHP-FPM', [...candidates.map(row => `${row.flavor} PHP ${row.version}: ${row.unit}`), ...belowFact]));
    }
  }

  // host.web_version
  if (server !== null && server !== undefined) {
    const version = facts.web.version;
    const floor = server === 'nginx' ? NGINX_FLOOR : '2.4';
    if (version === null) {
      out.push(blocked('host.web_version', 'host', 'web server version', [`the ${server} version could not be read (${facts.web.dumpBin ?? 'no binary'} -v)`]));
    } else if (!versionAtLeast(version, floor)) {
      out.push(
        blocked('host.web_version', 'host', 'web server version', [`${server} ${version} is below ${floor}`], [
          el
            ? server === 'nginx'
              ? env.dnfModules
                ? 'dnf module reset nginx && dnf module enable nginx:<stream ≥ 1.20> && dnf install nginx'
                : 'dnf upgrade nginx'
              : 'dnf upgrade httpd'
            : install(server === 'nginx' ? 'nginx' : 'apache2'),
        ]),
      );
    } else out.push(right('host.web_version', 'host', 'web server version', [`${server} ${version}`]));
  }

  // host.kernel (S8)
  if (facts.kernel.meetsFloor) out.push(right('host.kernel', 'host', 'kernel', [`${facts.kernel.release} ≥ ${BUN_KERNEL_FLOOR}, Bun's floor`]));
  else {
    out.push(
      blocked('host.kernel', 'host', 'kernel', [
        `${facts.kernel.release} is below Bun's documented floor ${BUN_KERNEL_FLOOR}: boot the distribution's own kernel (every supported release ships a newer one)`,
      ]),
    );
  }

  // host.noexec
  out.push(noexecItem(env));

  // host.fapolicyd (C7 campaign 2026-11-30): AUTOMATIC — provision apply writes the instance's
  // fapolicyd rule file (by directory, no trust entry) and loads it; nothing is asked.
  out.push(...fapolicydItems(facts, layout, decl));

  // host.unit_sandbox
  out.push(unitSandboxItem(env));

  // host.remi_label (v1, Remi chosen, SELinux enabled)
  if (env.v1 && env.fpm?.flavor === 'remi' && env.selinuxOn) {
    const nn = env.fpm.version.replace('.', '');
    if (env.fpm.socketDirLabel === 'httpd_var_run_t') {
      out.push(right('host.remi_label', 'host', "Remi's PHP-FPM socket directory label", [`${env.fpm.socketDir} is httpd_var_run_t`]));
    } else {
      out.push(
        blocked(
          'host.remi_label',
          'host',
          "Remi's PHP-FPM socket directory label",
          [`${env.fpm.socketDir} is labelled ${env.fpm.socketDirLabel ?? '(unread)'}, not httpd_var_run_t: the package's label is broken, and it is not ours to override`],
          [`restorecon -Rv /var/opt/remi/php${nn}/run`, `dnf reinstall php${nn}-php-fpm   # when restorecon does not fix it`],
        ),
      );
    }
  }

  // host.fpm_config_test (v1): PHP-FPM's own configuration test must pass before init can read its
  // pools. A failure is a stop with its fix, never an abort (measured 2026-11-28).
  if (env.v1) {
    const title = "PHP-FPM's configuration test";
    if (env.fpm === null) {
      // No PHP-FPM is chosen yet (another item says why and stops the run): a failing install is
      // NAMED, every one of them, and blocks nothing by itself — it matters only once it is the
      // one v1 runs in, and the run that chooses it judges it then.
      const failing = fpmCandidates(facts).filter((row) => row.configTestFailure !== undefined);
      if (failing.length > 0) {
        out.push(
          right('host.fpm_config_test', 'host', title, [
            ...failing.map(
              (row) =>
                `${row.flavor} PHP ${row.version}: ${row.bin} -tt refuses its configuration (exit ${row.configTestFailure?.exit}): ${row.configTestFailure?.errors[0] ?? ''}`,
            ),
            'no PHP-FPM is chosen for v1 yet: this stops the install only if a failing one is the one chosen',
          ]),
        );
      }
    } else if (env.fpm.configTestFailure === undefined) {
      out.push(right('host.fpm_config_test', 'host', title, [`${env.fpm.bin} -tt passes`]));
    } else {
      const row = env.fpm;
      const failure = env.fpm.configTestFailure;
      const ownPool = layout?.site?.v1?.fpm.pool ?? `dedalo_${env.ctx.args.instance}_v1`;
      const chdirs = failure.missingChdirs;
      const ours = chdirs.length > 0 && chdirs.every((missing) => missing.pool === ownPool);
      // A directory is created by a command only when its path can be written as ONE shell word
      // (shellWord): a path holding a control character is named as a fact and left to the operator.
      const creatable = chdirs.filter((missing) => shellWord(missing.path) !== null);
      const unprintable = chdirs.length - creatable.length;
      out.push(
        blocked(
          'host.fpm_config_test',
          'host',
          "PHP-FPM's configuration test fails",
          [
            `${row.bin} -tt refuses the configuration (exit ${failure.exit}), so init cannot read the PHP-FPM pools, and ${row.unit} would not restart either`,
            ...failure.errors,
            ...(chdirs.length === 0
              ? ['fix what the lines above name (a pool file under ' + row.poolDir + '), then run init again']
              : ours
                ? [`the pool '${ownPool}' is THIS instance's own v1 pool, left by an earlier run; its directories are missing. Create them (provision apply sets their final owner and mode), then run init again`]
                : ['a pool names a working directory (chdir) that does not exist: create it, or fix that pool, then run init again']),
            ...(unprintable > 0
              ? [
                  `${plural(unprintable, 'missing directory')} cannot be shown as a command (its path holds control characters): read the path in the pool file and create it by hand`,
                ]
              : []),
          ],
          [
            ...creatable.map(
              (missing) => `install -d -o root -g root -m 0755 ${shellWord(missing.path)}`,
            ),
            `${row.bin} -t`,
          ],
        ),
      );
    }
  }

  // host.fpm_cli (v1)
  if (env.v1 && env.fpm !== null) {
    out.push(
      env.fpm.cli === null
        ? blocked('host.fpm_cli', 'host', 'PHP CLI', [`${env.fpm.flavor} PHP ${env.fpm.version} has no CLI`], [fpmCliCommand(env.fpm.flavor, env.fpm.version)])
        : right('host.fpm_cli', 'host', 'PHP CLI', [`${env.fpm.cli}${env.fpm.cliVersion === null ? '' : ` (${env.fpm.cliVersion})`}`]),
    );
  }

  // host.cpu
  if (facts.cpu.musl) out.push(blocked('host.cpu', 'host', 'CPU and C library', ['musl libc: the pinned Bun build needs glibc']));
  else if (facts.cpu.arch === 'other') out.push(blocked('host.cpu', 'host', 'CPU and C library', ['this CPU architecture has no Bun build (x86_64 and aarch64 only)']));
  else out.push(right('host.cpu', 'host', 'CPU and C library', [facts.cpu.arch === 'x64' && !facts.cpu.avx2 ? 'x86_64 without AVX2: the baseline Bun build' : `${facts.cpu.arch}, glibc`]));

  // host.tools: unzip is blocking only when bun.install must extract an archive.
  if (facts.tools.unzip) out.push(right('host.tools', 'host', 'tools', ['unzip present']));
  else if (bunNeedsInstall(env))
    out.push(
      blocked(
        'host.tools',
        'host',
        'tools',
        ['unzip is missing: the Bun install extracts the verified archive with it'],
        [install('unzip')],
      ),
    );
  else out.push(right('host.tools', 'host', 'tools', ['unzip is missing; nothing needs it in this run']));
  // chattr: provision apply makes the audit trail append-only (chattr +a) on every run that creates it.
  if (!facts.tools.chattr) {
    out.push(blocked('host.chattr', 'host', 'chattr', ['chattr is missing: provision apply makes the agent\'s audit trail append-only with chattr +a (e2fsprogs)'], [install('e2fsprogs')]));
  } else out.push(right('host.chattr', 'host', 'chattr', ['chattr present (the audit trail is made append-only)']));

  // host.nss
  const filesOnly = facts.nss.passwdFilesOnly && facts.nss.groupFilesOnly;
  out.push(
    right('host.nss', 'host', 'account databases (NSS)', [
      filesOnly
        ? 'passwd and group come from local files'
        : `passwd/group come from a directory service${facts.nss.sssDomains ? ' (sssd with domains)' : ''}: every account is looked up by name before it is created; the group of the account that runs Dédalo is checked by hand`,
    ]),
  );

  // host.selinux / host.selinux_tools / host.root_context
  const mode = facts.selinux.mode;
  if (mode === 'absent' || mode === 'disabled') {
    const registers = selinuxRegisters(facts);
    out.push(
      right('host.selinux', 'host', 'SELinux', [
        registers ? 'SELinux disabled: rules registered for a later enable; nothing relabelled' : `SELinux ${mode}: no labels needed`,
      ]),
    );
  } else if (el && facts.selinux.policy === 'targeted') {
    out.push(
      right('host.selinux', 'host', 'SELinux', [
        `SELinux ${mode}, policy targeted: init manages the labels`,
      ]),
    );
    const missing: string[] = [];
    if (!facts.selinux.tools.semanage) missing.push('dnf install policycoreutils-python-utils');
    if (!facts.selinux.tools.restorecon || !facts.selinux.tools.getsebool) missing.push('dnf install policycoreutils libselinux-utils');
    out.push(
      missing.length === 0
        ? right('host.selinux_tools', 'host', 'SELinux tools', ['semanage, restorecon and getsebool present'])
        : blocked('host.selinux_tools', 'host', 'SELinux tools', ['the SELinux management tools are missing'], missing),
    );
  } else {
    out.push(
      blocked('host.selinux', 'host', 'SELinux', [
        !el ? `SELinux ${mode} on a ${facts.os.family} system: not supported (the manual guide applies)` : `SELinux policy '${facts.selinux.policy ?? 'unknown'}': only targeted is supported`,
      ]),
    );
  }
  if (mode === 'enforcing' || mode === 'permissive') {
    const type = selinuxType(facts.selinux.rootContext);
    out.push(
      type === 'unconfined_t'
        ? right('host.root_context', 'host', "root's SELinux context", [facts.selinux.rootContext ?? ''])
        : blocked('host.root_context', 'host', "root's SELinux context", [`root runs as ${facts.selinux.rootContext ?? 'an unknown context'}: run install.sh from an unconfined root shell (id -Z shows unconfined_t)`]),
    );
  }
  return out;
}

/** bun.install will extract the archive: a pin to reach, an installed Bun that differs, an archive given. */
function bunNeedsInstall(env: Env): boolean {
  const pin = env.ctx.pin ?? env.ctx.source?.pin ?? null;
  return pin !== null && env.ctx.bunArchive !== null && env.declared?.bunVersion !== pin;
}

/** The install line for a PHP-FPM; EL AppStream picks the version by module stream on EL 9 only (EL 10 has one, non-modular). */
function fpmInstallCommand(flavor: FpmInstall['flavor'], version: string, dnfModules: boolean): string {
  const nn = version.replace('.', '');
  if (flavor === 'debian') return `apt install php${version}-fpm php${version}-cli`;
  if (flavor === 'remi') return `dnf install php${nn}-php-fpm php${nn}-php-cli`;
  if (!dnfModules) return 'dnf install php-fpm php-cli';
  return `dnf module reset php && dnf module enable php:${version} && dnf install php-fpm php-cli`;
}

function fpmCliCommand(flavor: FpmInstall['flavor'], version: string): string {
  if (flavor === 'debian') return `apt install php${version}-cli`;
  if (flavor === 'remi') return `dnf install php${version.replace('.', '')}-php-cli`;
  return 'dnf install php-cli';
}

function noexecItem(env: Env): ComparedItem {
  const { facts, layout, decl } = env;
  const bun = layout?.bunBin ?? decl?.bun_bin ?? null;
  const agent = layout?.agentDir ?? decl?.agent_dir ?? null;
  const paths: [string, string][] = [["init's own directory", INIT_BASE]];
  if (bun !== null) paths.push(["bun_bin's directory", bun.slice(0, bun.lastIndexOf('/')) || '/']);
  if (agent !== null) paths.push(['agent_dir', agent]);
  const hits: string[] = [];
  for (const [label, path] of paths) {
    const mount = mountOf(path, facts.mounts);
    if (mount?.noexec !== true) continue;
    // Under the home layout a noexec home is a home-cannot-be-root reason (declaration.layout).
    if (env.home !== null && env.completion.kind === 'home' && path.startsWith(`${env.home}/`)) continue;
    hits.push(`${label} ${path} is on ${mount.mountPoint} (${mount.fsType}), mounted noexec: root would run code from it`);
  }
  if (hits.length === 0) return right('host.noexec', 'host', 'noexec mounts', ['the paths root runs code from are on exec mounts']);
  return blocked('host.noexec', 'host', 'noexec mounts', hits, paths.map(([, path]) => `findmnt -T ${path}`));
}

function unitSandboxItem(env: Env): ComparedItem {
  const { facts, layout } = env;
  const title = env.v1 ? 'web server and PHP-FPM unit sandboxes' : 'web server unit sandbox';
  if (layout === null) return right('host.unit_sandbox', 'host', title, ['checked once the declaration is complete']);
  const problems: string[] = [];
  const units: string[] = [];
  const check = (unit: string | null, sandbox: HostFacts['web']['unitSandbox'], targets: readonly [string, boolean][]) => {
    if (sandbox === null || unit === null) return;
    for (const [path, write] of targets) {
      // A hidden home is a declaration.layout reason under the home layout (S6).
      const reasons = sandboxHides(sandbox, path, write).filter(why => !(env.completion.kind === 'home' && /ProtectHome/.test(why)));
      if (reasons.length > 0) {
        problems.push(...reasons.map(why => `${unit}: ${why}`));
        if (!units.includes(unit)) units.push(unit);
      }
    }
  };
  check(facts.web.unit, facts.web.unitSandbox, [[layout.state.root, false]]);
  if (layout.site?.v1 != null && env.fpm !== null) {
    check(env.fpm.unit, env.fpm.unitSandbox, [
      [layout.state.root, false],
      [layout.site.v1.var.root, true],
    ]);
  }
  if (problems.length === 0) return right('host.unit_sandbox', 'host', title, ['no unit sandbox hides the declared paths']);
  return blocked('host.unit_sandbox', 'host', title, problems, units.flatMap(unit => [`systemctl cat ${unit}   # the fragment and drop-ins that set it`, `systemctl edit ${unit}`]));
}

/* ── 2. declaration.* ─────────────────────────────────────────────────────────────── */

function declarationItems(env: Env): ComparedItem[] {
  const { completion, decl, declared, facts } = env;
  const out: ComparedItem[] = [];
  const decision = (id: string) => completion.decisions.find(row => row.id === id);

  // declaration.fields
  const lines = decl === null ? [] : [...completion.sources].map(([field, source]) => `${field} = ${fieldValue(decl, field)} (${source})`);
  const problems = [
    ...completion.unfilled.map(row => `${row.field}: ${row.reason}`),
    ...(completion.layoutError === null ? [] : [`the completed declaration is refused: ${completion.layoutError}`]),
  ];
  out.push(
    problems.length > 0
      ? blocked('declaration.fields', 'declaration', 'the declaration fields init fills', [...problems, ...lines], ['edit the draft and re-run install.sh'])
      : right('declaration.fields', 'declaration', 'the declaration fields init fills', lines.length > 0 ? lines : ['the draft names every field']),
  );

  // declaration.apis: which Publication APIs the instance serves (the draft's `apis`, else its v1 block)
  out.push(
    right(
      'declaration.apis',
      'declaration',
      'the Publication APIs this instance serves',
      env.v1
        ? ['v1 and v2: the Publication API v1 (legacy, v6-era websites) runs in its own PHP-FPM pool; v2 behind the web server']
        : ['v2 only: no PHP anywhere (no PHP-FPM pool, no v1 tree, no v1 configuration) — the recommended shape for a new site'],
    ),
  );

  // declaration.layout
  const site = decl?.site;
  if (site === undefined || decl === null) {
    out.push(right('declaration.layout', 'declaration', 'layout', ['no site: the system layout (/srv + /opt)']));
  } else {
    const home = site.home ?? join('/home', site.domain);
    const layoutDecision = layoutDecisionFor({ home, instance: decl.instance, reasons: env.homeReasons, kind: completion.kind, kindSource: completion.kindSource });
    if (layoutDecision !== null) out.push(fromDecision(layoutDecision));
    else {
      const how = completion.kindSource === 'draft' ? 'named by the draft' : completion.kindSource === 'existing' ? 'fixed by the existing declaration' : 'fixed by the declared paths';
      out.push(right('declaration.layout', 'declaration', 'layout', [`the ${completion.kind} layout (${how})`]));
    }
  }

  // declaration.fpm / vhost / work_unit / v1_user: completion decisions, else right
  const echo = (id: string, title: string, fact: string | null) => {
    const row = decision(id);
    if (row !== undefined) out.push(fromDecision(row));
    else if (fact !== null) out.push(right(id, 'declaration', title, [fact]));
  };
  if (site !== undefined && env.v1) {
    echo('declaration.fpm', 'PHP-FPM install', env.fpm === null ? null : `${env.fpm.flavor} PHP ${env.fpm.version} (${env.fpm.unit})`);
  }
  if (site !== undefined) {
    echo('declaration.vhost', 'vhost', env.vhost === null ? null : [env.vhost, ...env.vhostTwins].map(describeVhost).join(' + '));
  }
  if (decl?.listen.kind !== 'tls') {
    echo('declaration.work_unit', 'work engine unit', completion.workUnit === null ? null : `${workUnitLabel(completion.workUnit)} (group ${completion.workUnit.group})`);
  }

  // declaration.home
  if (site !== undefined && decl !== null) {
    const home = site.home ?? join('/home', site.domain);
    const homeFacts = [
      completion.homeFromVhost === true
        ? `home ${home}: where the site's own vhost serves it from (DocumentRoot ${env.vhost?.documentRoot}); the draft names no home, so it is read, not asked. To install elsewhere, set site.home in the draft`
        : `home ${home}`,
    ];
    if (env.vhost?.documentRoot && !env.vhost.documentRoot.startsWith(`${home}/`) && env.vhost.documentRoot !== home) {
      homeFacts.push(`the vhost's DocumentRoot ${env.vhost.documentRoot} lies outside ${home}`);
    }
    // Judged before the home is taken: once this site is installed there, a run never moves it, so
    // another site in it is said, never a refusal of every later run. The system layout puts nothing in it.
    const sharers = env.homeLayout ? otherSitesIn(home, env.vhost?.documentRoot ?? null, facts.web.otherSites) : [];
    const sharing = sharers.map(row => `${row.serverName} (${row.file}) also serves from under ${home}`);
    const taken = completion.existing?.site?.domain === site.domain && installedHome(completion.existing) === home;
    const grammar = completion.layoutError?.startsWith('site.home') ? completion.layoutError : null;
    if ((sharing.length > 0 && !taken) || grammar !== null) {
      out.push(
        blocked('declaration.home', 'declaration', 'the site home', [
          ...homeFacts,
          ...sharing.map(fact => `${fact}: a home shared with other vhosts cannot become this instance's`),
          ...(grammar === null ? [] : [grammar]),
        ]),
      );
    } else out.push(right('declaration.home', 'declaration', 'the site home', [...homeFacts, ...sharing]));
  }

  // declaration.v1_user
  const v1 = decision('declaration.v1_user');
  if (v1 !== undefined) out.push(fromDecision(v1));
  else if (decl?.v1 !== undefined)
    out.push(
      right('declaration.v1_user', 'declaration', 'the v1 account', [
        `v1 runs as ${decl.v1.user}, in its own PHP-FPM pool`,
      ]),
    );

  // declaration.state_root
  if (decl !== null && declared !== null) {
    if (declared.stateRoot === 'foreign') {
      const relocatable = env.homeLayout && env.home !== null && !decl.state_root.endsWith(`/${HOME_RELOCATED_NAMES.stateRoot}`);
      const proposal = env.home === null ? null : join(env.home, HOME_RELOCATED_NAMES.stateRoot);
      out.push(
        item('declaration.state_root', 'declaration', 'decision', 'the state root', {
          facts: [`${decl.state_root} exists and is not an agent state tree: it is never taken over`, ...(relocatable ? [`proposed: ${proposal}`] : [])],
          options: relocatable
            ? [
                {
                  id: 'relocate',
                  label: `Use ${proposal} instead`,
                  resolves: 'relocate',
                  effect: `this install keeps its state in ${proposal}. ${decl.state_root} is left exactly as it is. init recomputes the plan and shows it again`,
                },
                BY_HAND,
              ]
            : [BY_HAND_ONLY_STOP],
          defaultOption: relocatable ? 'relocate' : 'manual',
          blocking: true,
        }),
      );
    } else {
      out.push(right('declaration.state_root', 'declaration', 'the state root', [`${decl.state_root}: ${declared.stateRoot === 'ours' ? "this instance's" : 'absent, created by provision apply'}`]));
    }
  }

  // declaration.layout_dirs (home layout)
  if (env.homeLayout && env.home !== null && decl !== null && declared !== null) {
    const home = env.home;
    const foreign: string[] = [];
    const standard = (path: string, name: string) => path === join(home, name) || path.startsWith(`${join(home, name)}/`);
    for (const [name, path, relocatedName] of [
      ['.bun', decl.bun_bin, HOME_RELOCATED_NAMES.bunDir],
      ['host_agent', decl.agent_dir, HOME_RELOCATED_NAMES.agentDir],
    ] as const) {
      const row = declared.home.layoutDirs[name];
      if (row !== null && row.uid !== 0 && standard(path, name)) foreign.push(`${join(home, name)} exists, owned by uid ${row.uid}: never chowned; relocate to ${join(home, relocatedName)}`);
    }
    out.push(
      foreign.length === 0
        ? right('declaration.layout_dirs', 'declaration', 'the home layout directories', ['no existing directory is in the way'])
        : item('declaration.layout_dirs', 'declaration', 'decision', 'the home layout directories', {
            facts: foreign,
              options: [
                {
                  id: 'relocate',
                  label: 'Use the other directory names',
                  resolves: 'relocate',
                  effect:
                    "Bun and the agent's code are installed under the names shown above. The directories that already exist are left exactly as they are",
                },
                BY_HAND,
              ],
            defaultOption: 'relocate',
            blocking: true,
          }),
    );
  }

  // declaration.shared_code
  if (decl !== null && declared !== null) {
    // A question only when this run changes what is shared (RDA-437): on a converged host it was asked at
    // every run, so `--yes` always ended refused, and `act` restarted every instance for nothing.
    const sharing = siblingsOnChangedCode(env, decl.agent_dir, decl.bun_bin, declared);
    if (sharing.length === 0) {
      const shared = declared.siblings.filter(row => row.layout.agentDir === decl.agent_dir || row.layout.bunBin === decl.bun_bin);
      if (shared.length > 0) {
        out.push(right('declaration.shared_code', 'declaration', 'code shared with other instances', shared.map(row => `${row.source} uses the same code or Bun: this run changes neither`)));
      }
    } else {
      out.push(
        item('declaration.shared_code', 'declaration', 'decision', 'code shared with other instances', {
          facts: sharing.map(row => `${row.source} uses the same ${row.layout.agentDir === decl.agent_dir ? `agent_dir ${decl.agent_dir}` : `bun_bin ${decl.bun_bin}`}: its agent ${row.layout.agentUnitName} runs ${row.layout.agentDir !== decl.agent_dir && env.ctx.bunUnconfirmed === true ? 'its own copy of it, not updated yet (an earlier run stopped before that)' : 'the code this run installs'}`),
            options: [
              act(
                'Update them too',
                "after installing the new code init runs each other install's provision apply, which copies the new code for it and restarts its agent, so every agent on this server runs the same code",
              ),
              byHand(
                "init updates only this install. The others keep running their own copy of the old code until you run their provision apply yourself (a restart alone does not change it)",
                "I'll update them myself",
              ),
            ],
          defaultOption: 'manual',
        }),
      );
    }
  }

  return out;
}

/* ── 3. account.* ─────────────────────────────────────────────────────────────────── */

/**
 * WHAT THE SOCKET GROUP NEEDS (owner decision 2026-11-29). The agent's socket is 0660
 * <agent>:<engine_group>, so the group must hold the account that runs Dédalo and nobody else —
 * and the RUNNING Dédalo must have it (a process started before its account joined does not).
 * Measured, Debian 13 (C5, 2026-11-28): the work system's installer puts www-data in that
 * account's own group, so init refused the group the panel proposed and the operator had to
 * create one by hand. Now the dedicated group (layout.ts dedicatedEngineGroup) is init's to
 * create; any other group is judged, never changed; a member is never removed from any group.
 */
export type EngineGroupNeed =
  /** Held by the account alone, and the running Dédalo has it (or no process can be read). */
  | { readonly kind: 'ready' }
  /** init can finish it: `create` the group, `join` the account, then restart Dédalo. */
  | { readonly kind: 'act'; readonly create: boolean; readonly join: boolean }
  /** Other accounts hold it: never removed. */
  | { readonly kind: 'shared'; readonly others: readonly string[] }
  /** Absent, or without the account, and not the dedicated group: init never creates or fills it. */
  | { readonly kind: 'not_ours'; readonly exists: boolean };

export function engineGroupNeed(
  group: string,
  work: Pick<WorkUnit, 'user' | 'processGroups'>,
  accounts: HostFacts['accounts'],
): EngineGroupNeed {
  const holders = groupHolders(group, accounts.users, accounts.groups);
  const others = (holders ?? []).filter(name => name !== work.user);
  if (others.length > 0) return { kind: 'shared', others };
  const join = holders === null || !holders.includes(work.user);
  if (join) {
    return dedicatedEngineGroup(work.user) === group ? { kind: 'act', create: holders === null, join } : { kind: 'not_ours', exists: holders !== null };
  }
  const gid = accounts.groups.find(row => row.name === group)?.gid;
  const stale = work.processGroups != null && gid !== undefined && !work.processGroups.includes(gid);
  return stale ? { kind: 'act', create: false, join: false } : { kind: 'ready' };
}

/** The decision init can carry out: create the dedicated group, add the one account, restart Dédalo. */
function engineGroupDecision(group: string, work: WorkUnit, need: Extract<EngineGroupNeed, { kind: 'act' }>, title: string, ours: readonly string[]): ComparedItem {
  const unit = work.origin === 'draft' ? null : work.unit;
  const user = work.user;
  const steps = [
    ...(need.create ? [`creates the group ${group}`] : []),
    ...(need.join ? [`adds ${user} to it, and no other account`] : []),
    ...(unit === null ? [] : [`restarts ${unit} so that the running Dédalo has the group`]),
  ];
  const does =
    unit === null
      ? `init ${steps.join(', then ')}. It cannot restart Dédalo here (no service runs it), and until Dédalo runs with the group the work system's panel shows this host as unreachable. Afterwards: ${restartByHandLine(user, group)}`
      : `init ${steps.join(', then ')}. Dédalo does not answer for a few seconds while it restarts`;
  const facts = [
    need.create
      ? `no group named '${group}' exists yet`
      : need.join
        ? `the group '${group}' exists and ${user}, the account that runs Dédalo, is not in it yet`
        : `${user} is in '${group}', but the Dédalo that is running was started before that: it does not have the group yet`,
    `only ${user} may be in '${group}': every account in it can give orders to the publication agent`,
    'no other account and no other group is changed: the web server account stays exactly where it is',
  ];
  const label = need.create ? `Create ${group}` : need.join ? `Add ${user} to ${group}` : 'Restart Dédalo';
  return item('account.engine_group', 'account', 'decision', title, {
    facts,
    commands: [
      ...(need.create ? [`groupadd --system ${group}`] : []),
      ...(need.join ? [`usermod -aG ${group} ${user}`] : []),
      ...(unit === null ? [] : [`systemctl restart ${unit}`]),
    ],
    options: [act(label, does), BY_HAND],
    defaultOption: 'act',
    blocking: true,
    action: { kind: 'engine_group', group, user, unit, installAccounts: [...ours] },
  });
}

/**
 * The account databases AS THEY WILL BE once the socket-group item of `items` has acted: pairing is
 * planned from them (it runs later in the same run, and reads the databases again then — run.ts
 * pairNow). Unchanged when that item is right or cannot act.
 */
export function accountsAfterEngineGroup(accounts: HostFacts['accounts'], items: readonly Pick<Item, 'id' | 'list' | 'action'>[]): HostFacts['accounts'] {
  const action = items.find(row => row.id === 'account.engine_group' && row.list !== 'right')?.action;
  if (action?.kind !== 'engine_group') return accounts;
  const existing = accounts.groups.find(row => row.name === action.group);
  const joined = Object.freeze({ name: action.group, gid: existing?.gid ?? -1, members: Object.freeze([...new Set([...(existing?.members ?? []), action.user])]) });
  return { users: accounts.users, groups: [...accounts.groups.filter(row => row.name !== action.group), joined] };
}

function engineGroupItem(env: Env, engineGroup: string, ours: readonly string[]): ComparedItem {
  const { facts } = env;
  const { users, groups } = facts.accounts;
  const work = env.completion.workUnit;
  const workUser = work === null || work.user === '' ? null : work.user;
  const title = `the group that may reach the publication agent (${engineGroup})`;
  const checks = [`getent group ${engineGroup}`, `id -nG ${workUser ?? '<the account that runs Dédalo>'}`];
  const group = groups.find(row => row.name === engineGroup);
  const held = group === undefined ? [] : ours.filter(name => group.members.includes(name) || users.find(user => user.name === name)?.gid === group.gid);
  if (held.length > 0) {
    return blocked('account.engine_group', 'account', title, [
      `${held.join(', ')} ${held.length === 1 ? 'is' : 'are'} in '${engineGroup}': the accounts of this install must stay out of the group that may reach the agent (its members can open the agent's socket)`,
    ], checks);
  }
  // The account that runs Dédalo (for a draft-origin unit: text of the draft) must not be one of
  // this install's own: its group would hand the agent's socket to the agent or to an API account.
  if (workUser !== null && ours.includes(workUser)) {
    return blocked('account.engine_group', 'account', title, [
      `the draft names ${workUser} as the account that runs Dédalo, but ${workUser} is one of the accounts of this install (${ours.join(', ')}): init never puts one of them in the group that may reach the agent`,
      'name the account that really runs Dédalo in the draft (its work block, which the Dédalo panel writes), then run install.sh again',
    ], checks);
  }
  if (!(facts.nss.passwdFilesOnly && facts.nss.groupFilesOnly)) {
    return blocked('account.engine_group', 'account', title, [
      `accounts and groups come from a directory service here, so init cannot read who is in '${engineGroup}', and never creates a group there: it must hold the account that runs Dédalo and nobody else. Check it with the commands shown`,
    ], checks);
  }
  if (work === null || workUser === null) {
    // No account to judge it by: an existing group is taken as declared; an absent one cannot be created for nobody.
    if (group !== undefined) return right('account.engine_group', 'account', title, [`${engineGroup} exists; no account of this install is in it`]);
    return blocked('account.engine_group', 'account', title, [
      `the draft names the group '${engineGroup}', and no group of that name exists on this server`,
      'init creates that group only for an account it knows, and it found no Dédalo here: name the account that runs Dédalo in the draft (its work block, which the Dédalo panel writes), or create the group with that account alone in it, then run install.sh again',
    ], checks);
  }
  const need = engineGroupNeed(engineGroup, work, facts.accounts);
  if (need.kind === 'ready') {
    return right('account.engine_group', 'account', title, [`${engineGroup}: only ${workUser}, the account that runs Dédalo, is in it`]);
  }
  // A service that sets Group= to another group does not give its process the account's own
  // (primary) group at all: a restart changes nothing, so it is never offered.
  const viaPrimary = group !== undefined && !group.members.includes(workUser);
  if (need.kind === 'act' && !need.join && viaPrimary && work.origin !== 'draft' && work.group !== engineGroup) {
    return blocked('account.engine_group', 'account', title, [
      `${workUser} is in '${engineGroup}', but ${work.unit} is started with the group '${work.group}' instead of the account's own, so the running Dédalo does not have '${engineGroup}' and cannot reach the agent`,
      `restarting it would not change that: remove the Group= line from the service file of ${work.unit} and restart it, or use a group of its own (put '${dedicatedEngineGroup(workUser) ?? `a group with ${workUser} alone in it`}' in the draft as engine_group), then run init again`,
    ], [...checks, `systemctl cat ${work.unit}`]);
  }
  if (need.kind === 'act') return engineGroupDecision(engineGroup, work, need, title, ours);
  const dedicated = dedicatedEngineGroup(workUser);
  const useDedicated =
    dedicated === null || dedicated === engineGroup
      ? null
      : `use a group of its own instead: put '${dedicated}' in the draft as engine_group and run install.sh again. init creates it, with ${workUser} alone in it`;
  if (need.kind === 'shared') {
    const names = need.others.map(name => `'${name}'`).join(', ');
    return blocked('account.engine_group', 'account', title, [
      `the group '${engineGroup}' is also held by ${names}: every account in it could give orders to the publication agent`,
      `init never takes an account out of a group: ${names} ${need.others.length === 1 ? 'stays' : 'stay'} where ${need.others.length === 1 ? 'it is' : 'they are'}, and init changes nothing`,
      useDedicated ?? `'${engineGroup}' is the group init keeps for ${workUser} alone: take the other accounts out of it yourself (the command shown, once per account), then run init again`,
    ], useDedicated === null ? [...checks, `gpasswd -d <account> ${engineGroup}`] : checks);
  }
  return blocked('account.engine_group', 'account', title, [
    need.exists
      ? `${workUser}, the account that runs Dédalo, is not in the group '${engineGroup}' the draft names, so it could not reach the agent`
      : `the draft names the group '${engineGroup}', and no group of that name exists on this server`,
    useDedicated ?? `init changes only a group it keeps for one account, and '${workUser}' is not a name it can build one from: create a group with ${workUser} alone in it, name it in the draft as engine_group and run install.sh again`,
  ], checks);
}

function accountItems(env: Env): ComparedItem[] {
  const { facts, decl, layout } = env;
  if (decl === null || layout === null) return [];
  const out: ComparedItem[] = [];
  const users = facts.accounts.users;
  const groups = facts.accounts.groups;
  const groupNamed = (name: string) => groups.find(row => row.name === name);
  const shell = facts.os.support?.nologinShells[0] ?? NOLOGIN_SHELLS[0];
  const { agentUser, v2User, v2Group, engineGroup } = layout.identity;
  const v1User = layout.v1?.user ?? null;

  // account.pubhost_group (S11)
  const pubhost = groupNamed(PUBHOST_GROUP);
  if (pubhost === undefined && env.declared?.hostShared.group !== true) {
    out.push(
      item('account.pubhost_group', 'account', 'change', `create the host-wide group ${PUBHOST_GROUP}`, {
        facts: ['every agent unit joins it through SupplementaryGroups= (no existing account is modified)'],
        commands: [`groupadd --system ${PUBHOST_GROUP}`],
        action: { kind: 'group_add', name: PUBHOST_GROUP },
      }),
    );
  } else if (pubhost !== undefined && pubhost.gid >= 1000) {
    out.push(blocked('account.pubhost_group', 'account', `the group ${PUBHOST_GROUP}`, [`${PUBHOST_GROUP} exists with gid ${pubhost.gid}: not a system group; it is never modified`]));
  } else out.push(right('account.pubhost_group', 'account', `the group ${PUBHOST_GROUP}`, [`${PUBHOST_GROUP} exists`]));

  // account.v2_group
  out.push(
    groupNamed(v2Group) === undefined
      ? item('account.v2_group', 'account', 'change', `create the group ${v2Group}`, {
          commands: [`groupadd --system ${v2Group}`],
          action: { kind: 'group_add', name: v2Group },
        })
      : right('account.v2_group', 'account', `the group ${v2Group}`, [`${v2Group} exists`]),
  );

  const accountItem = (id: string, name: string, expected: string, create: InitAction, command: string, after: readonly string[]): ComparedItem => {
    const row = users.find(user => user.name === name);
    // `useradd --user-group` refuses a group name in use, on every run (RDA-840).
    if (row === undefined && create.kind === 'user_add_own' && groupNamed(name) !== undefined) {
      return blocked(id, 'account', `the account ${name}`, [`${name} does not exist, but a group ${name} does (gid ${groupNamed(name)?.gid}): useradd cannot make the account's own group, and init never adopts or removes a group it did not create`], [
        `groupdel ${name}   # if nothing uses that group: init then creates both`,
        `${command.replace('--user-group', `-g ${name}`)}   # or, if the group is meant for this account`,
      ]);
    }
    if (row === undefined) {
      return item(id, 'account', 'change', `create the account ${name}`, { commands: [command], action: create, after: [...after] });
    }
    const problems: string[] = [];
    const primary = groups.find(group => group.gid === row.gid)?.name ?? `gid ${row.gid}`;
    if (primary !== expected) problems.push(`${name}'s primary group is ${primary}, expected ${expected}`);
    if (!(NOLOGIN_SHELLS as readonly string[]).includes(row.shell)) problems.push(`${name}'s shell is ${row.shell}, not a nologin shell`);
    if (problems.length === 0) return right(id, 'account', `the account ${name}`, [`${name} exists (uid ${row.uid}, group ${expected})`]);
    return blocked(id, 'account', `the account ${name}`, [...problems, 'an existing account is never modified'], [`usermod -g ${expected} -s ${shell} ${name}   # by hand, if this account is meant for it`]);
  };
  out.push(
    accountItem('account.agent_user', agentUser, agentUser, { kind: 'user_add_own', name: agentUser }, `useradd --system --no-create-home --shell ${shell} --user-group ${agentUser}`, []),
    accountItem('account.v2_user', v2User, v2Group, { kind: 'user_add_in', name: v2User, group: v2Group }, `useradd --system --no-create-home --shell ${shell} -g ${v2Group} ${v2User}`, ['account.v2_group']),
  );
  // No v1 account on a v2-only instance.
  if (v1User !== null) {
    out.push(accountItem('account.v1_user', v1User, v1User, { kind: 'user_add_own', name: v1User }, `useradd --system --no-create-home --shell ${shell} --user-group ${v1User}`, []));
  }

  // account.engine_group (unix listener)
  if (engineGroup !== null) out.push(engineGroupItem(env, engineGroup, [agentUser, ...(v1User === null ? [] : [v1User]), v2User]));
  return out;
}

/* ── 4. home.* (layout home) ──────────────────────────────────────────────────────── */

/**
 * account.media_access (media_access.ts): on a SHARED media root the agent only reads — and it
 * must be able to. Right when its identity passes every directory above the root and lists the
 * root and its marker directories; else something only the operator can grant (the directories
 * are theirs): named with the exact ACL lines, and the group alternative with what it opens.
 * Never blocking: the APIs install and answer without it; the panel's media checks do not.
 */
function mediaAgentAccessItem(env: Env): ComparedItem[] {
  const { layout, declared, facts } = env;
  const access = declared?.mediaAccess ?? null;
  if (layout === null || access === null || access.levels.length === 0) return [];
  const agent = layout.identity.agentUser;
  const title = `the agent can read the media directory ${access.root}`;
  const nameOf = (uid: number) => facts.accounts.users.find(row => row.uid === uid)?.name ?? `uid ${uid}`;
  const groupOf = (gid: number) => facts.accounts.groups.find(row => row.gid === gid)?.name ?? `gid ${gid}`;
  const unprintable = aclUnprintable(access).map(path => `${JSON.stringify(path)} holds a control character: no command can carry it safely — grant it by hand (setfacl, the same entry)`);
  if (access.blocked === null && access.unjudged != null) return [mediaUnjudgedItem(env, access, access.unjudged, agent, nameOf, groupOf, unprintable)];
  if (access.blocked === null) {
    return [right('account.media_access', 'account', title, [`${agent} passes every directory above ${access.root} and can list it${access.judgedBy === 'kernel' ? ' (asked of the system as that account: an access list counts)' : ''}`])];
  }
  const { blocked } = access;
  const group = groupOf(blocked.gid);
  const groupBits = (blocked.mode >> 3) & 0o7;
  return [
    item('account.media_access', 'account', 'decision', `let the agent read the media directory ${access.root}`, {
      facts: [
        `${blocked.path} is ${nameOf(blocked.uid)}:${group} ${modeText(blocked.mode)}: the agent's account ${agent} is neither its owner nor in its group, so it cannot ${blocked.need === 'search' ? 'pass through it' : 'list it'}`,
        `until it can, the agent cannot check that directory for the work system (that it is there, that it cannot be written from here, which records are published): Probe media in the work system's panel answers that the media root cannot be inspected (EACCES). The public APIs are not affected`,
        ...setfaclMissingFact(env),
        ...aclLinesFact(env, agent),
        `the other way is to put ${agent} in the group ${group} (usermod -aG ${group} ${agent}, then systemctl restart ${layout.agentUnitName}): the agent then reads everything that group reads on this server${(groupBits & 0o2) !== 0 ? `, and may WRITE where the group may — a shared media directory must be read-only to the agent, so prefer the lines below` : ''}`,
        ...unprintable,
      ],
      commands: aclLines(env, access, agent),
      options: [
        byHand(
          `init changes nothing in your directories and shows you the lines. It goes on with the whole install; run them at any time, then run init again (or press Probe media in the work system's panel) to see it right`,
          "I'll grant it",
        ),
      ],
      defaultOption: 'manual',
      optional: true,
    }),
  ];
}

/**
 * THE PREREQUISITE OF EVERY setfacl LINE (C7 campaign 2026-11-30: Debian 13 and a minimal Ubuntu
 * ship no `setfacl`; the lines were printed, typed, and answered "command not found", with the
 * package named only inside a sentence). Where setfacl is absent the FIRST line installs it, and
 * a fact says so before anything else; where it is there, nothing is said about it.
 */
function setfaclMissingFact(env: Env): string[] {
  return env.facts.tools.setfacl ? [] : [`setfacl is not installed on this server (the package acl): the first line below installs it, and the others need it`];
}
/** Does the account exist on the host as observed? (A name in an ACL line must resolve, or setfacl answers "Invalid argument".) */
function accountExists(env: Env, account: string): boolean {
  return env.facts.accounts.users.some(row => row.name === account);
}

/** What the lines below give — or, for an account this install has not created yet, when they come (C8 campaign S2 F1). */
function aclLinesFact(env: Env, account: string): string[] {
  if (!accountExists(env, account)) {
    return [`the account ${account} does not exist yet: this install creates it. The setfacl lines that give it, and no other account, that passage are printed once it exists — at the end of the run that creates it`];
  }
  return [`the lines below give ${account}, and no other account, passage through the directories above the media directory and the right to list it and its publication markers. They change no owner and no mode`];
}

/** The ACL lines — never for an account that does not exist yet (setfacl refuses the name); the acl package first where it is missing. */
function aclLines(env: Env, access: MediaAccess, account: string): string[] {
  const lines = accountExists(env, account) ? aclCommands(access, account) : [];
  const needed = lines.length > 0 || !accountExists(env, account);
  return env.facts.tools.setfacl || !needed ? lines : [`${env.pkg} install acl`, ...lines];
}

/**
 * account.media_web_access (C7 campaign 2026-11-30, S1 F4; media_access.ts header): the generated
 * media rules make the WEB SERVER stat the publication marker and serve the file from the work
 * system's media directory. Its account must pass every directory down to it — under a home of
 * mode 0750 it cannot, and every media file answers 404, published or not; nothing said so (the
 * panel: "MEDIA REACHABLE BY THE WEB SERVER UNKNOWN"). Judged exactly as the agent's access is
 * (the bits for that identity, then the kernel asked as it: an access list counts), with the same
 * fix for that account. Never blocking: the APIs install and answer without it.
 */
function mediaWebAccessItem(env: Env): ComparedItem[] {
  const access = judgedWebAccess(env);
  if (access === null) return [];
  const stands = access.blocked ?? access.unjudged ?? null;
  return [stands === null ? mediaWebRight(access) : mediaWebBlocked(env, access, stands)];
}

/** The web server's judged access, or null: no layout, no shared root that resolves, an account not known, or nothing to judge. */
function judgedWebAccess(env: Env): NonNullable<DeclaredFacts['mediaWebAccess']> | null {
  const access = env.declared?.mediaWebAccess ?? null;
  return env.layout === null || access === null || access.levels.length === 0 ? null : access;
}

function mediaWebRight(access: NonNullable<DeclaredFacts['mediaWebAccess']>): ComparedItem {
  return right('account.media_web_access', 'account', `the web server can reach the media directory ${access.root}`, [
    `the web server's account ${access.user} passes every directory down to ${access.root} and its publication markers${access.judgedBy === 'kernel' ? ' (asked of the system as that account: an access list counts)' : ''}`,
    "whether each media file is readable by it is not checked here: the public gate probe in the work system's panel proves it once a record is published",
  ]);
}

function mediaWebBlocked(env: Env, access: NonNullable<DeclaredFacts['mediaWebAccess']>, stands: NonNullable<MediaAccess['blocked']>): ComparedItem {
  const { users, groups } = env.facts.accounts;
  const web = access.user;
  const owner = users.find(row => row.uid === stands.uid)?.name ?? `uid ${stands.uid}`;
  const group = groups.find(row => row.gid === stands.gid)?.name ?? `gid ${stands.gid}`;
  const where = `${JSON.stringify(stands.path).slice(1, -1)} is ${owner}:${group} ${modeText(stands.mode)}`;
  const unprintable = aclUnprintable(access).map(path => `${JSON.stringify(path)} holds a control character: no command can carry it safely — grant it by hand (setfacl, the same entry)`);
  return item('account.media_web_access', 'account', 'decision', `let the web server reach the media directory ${access.root}`, {
    facts: [
      access.blocked !== null
        ? `${where}: the web server's account ${web} is neither its owner nor in its group, so it cannot pass through it`
        : `init cannot tell whether the web server's account ${web} can pass through it: ${where}, its permission bits do not let it, and whether an access list does could not be asked — ${access.unjudged?.why ?? ''}`,
      `the website serves the media files from this directory, and the generated media rules look for each record's publication marker in it. Until the web server can pass every directory down to it, every media file answers 404, published or not. The public APIs are not affected`,
      ...setfaclMissingFact(env),
      `the lines below give ${web}, and no other account, passage through those directories. They change no owner and no mode, and give no right to list a directory or to write`,
      `the media files themselves must be readable by ${web} too. That is not checked here: the public gate probe in the work system's panel proves it once a record is published`,
      `the other way is to put ${web} in the group ${group} (usermod -aG ${group} ${web}, then restart the web server): it then reads everything that group reads on this server`,
      ...unprintable,
    ],
    commands: aclLines(env, access, web),
    options: [byHand(`init changes nothing in your directories and shows you the lines. It goes on with the whole install; run them at any time, then run init again to see it right`, "I'll grant it")],
    defaultOption: 'manual',
    optional: true,
  });
}

/**
 * account.media_access when ONE level could not be judged (review 2c8d3d9bb9 F3): its permission
 * bits refuse the agent, and the system could not be asked as the agent there (the access check
 * takes no path with a space, an accent…). Said as what it is — unknown at that level, nothing
 * below it judged — with the grant that settles it. Never blocking, and "leave it" is offered:
 * where an access list already grants it, there is nothing to do and init stops asking.
 */
function mediaUnjudgedItem(
  env: Env,
  access: MediaAccess,
  unjudged: NonNullable<MediaAccess['unjudged']>,
  agent: string,
  nameOf: (uid: number) => string,
  groupOf: (gid: number) => string,
  unprintable: readonly string[],
): ComparedItem {
  return item('account.media_access', 'account', 'decision', `check that the agent can read the media directory ${access.root}`, {
    facts: [
      `init cannot tell whether the agent's account ${agent} can ${unjudged.need === 'search' ? 'pass through' : 'list'} ${JSON.stringify(unjudged.path)} (${nameOf(unjudged.uid)}:${groupOf(unjudged.gid)} ${modeText(unjudged.mode)}): its permission bits do not let it, and whether an access list does could not be asked — ${unjudged.why}`,
      `the directories below it were not judged. When the agent cannot read the media directory it cannot check it for the work system: Probe media in the work system's panel answers that the media root cannot be inspected (EACCES). The public APIs are not affected`,
      ...setfaclMissingFact(env),
      `the lines below give ${agent}, and no other account, that passage; they change no owner and no mode, and are harmless where the entry is already there. To see what is granted now: getfacl on that directory`,
      ...unprintable,
    ],
    commands: aclLines(env, access, agent),
    options: [
      byHand(`init changes nothing in your directories and shows you the lines. It goes on with the whole install; run them at any time, then press Probe media in the work system's panel to see the media directory read`, "I'll grant it"),
      leaveIt(`nothing is granted: right when an access list already lets ${agent} in — the panel's Probe media tells. init does not ask again until something about it changes`),
    ],
    defaultOption: 'manual',
    optional: true,
  });
}

function homeItems(env: Env): ComparedItem[] {
  const { declared, facts } = env;
  if (!env.homeLayout || env.home === null || declared === null) return [];
  const home = env.home;
  const mode = modeText(HOME_ROOT_MODE);
  const out: ComparedItem[] = [];
  const own = declared.home.facts;
  if (own === null) {
    out.push(
      item('home.root', 'home', 'change', `create ${home} root:root ${mode}`, {
        commands: [`mkdir -m ${mode} ${home}`],
        action: { kind: 'mkdir', path: home, uid: 0, gid: 0, mode: HOME_ROOT_MODE },
      }),
    );
  } else if (own.uid === 0 && (own.mode & 0o022) === 0 && (own.mode & 0o001) !== 0) {
    // Right only when root-owned, not group/other-writable AND traversable by the instance's own
    // accounts (agent, v2, v1 are "other" to a root:root home): a root:root 0700 home — what a
    // re-run leaves after the operator tightened it — would pass the first two and then be
    // refused by apply's traversal check with nothing in the plan to fix it.
    out.push(right('home.root', 'home', `${home} is root's`, [`${home} is root-owned (${modeText(own.mode)})`]));
  } else {
    const nameOf = (uid: number) => facts.accounts.users.find(row => row.uid === uid)?.name ?? `uid ${uid}`;
    const groupOf = (gid: number) => facts.accounts.groups.find(row => row.gid === gid)?.name ?? `gid ${gid}`;
    const why = own.uid === 0 ? `the instance's accounts cannot traverse it` : 'root runs bun_bin and agent_dir from beneath it';
    const homeFacts = [
      `${home} is ${nameOf(own.uid)}:${groupOf(own.gid)} ${modeText(own.mode)}; ${why}, so it becomes root:root ${mode}`,
    ];
    if ((HOME_ROOT_MODE & ~own.mode & 0o077) !== 0) {
      homeFacts.push(
        `the mode widens from ${modeText(own.mode)} to ${mode}: other local accounts, including other sites' PHP-FPM users, gain r-x on ${home}: its listing and every file whose own mode allows it become reachable`,
      );
      const shown = declared.home.worldReadable.slice(0, 20);
      if (shown.length > 0) {
        const more = declared.home.worldReadableCount - shown.length;
        homeFacts.push(`world-readable files at depth ≤ 2: ${shown.join(', ')}${more > 0 ? ` … and ${more} more` : ''}`);
      }
    }
    const others = declared.home.topEntries.filter(row => row.uid !== 0);
    if (others.length > 0) homeFacts.push(`these entries keep their owners: ${others.map(row => `${row.name} (${nameOf(row.uid)})`).join(', ')}`);
    if (declared.home.homeOf.length > 0) {
      homeFacts.push(
        `${declared.home.homeOf.join(', ')} ${declared.home.homeOf.length === 1 ? 'has' : 'have'} it as home: login still works (sshd accepts a root-owned home); they can no longer create new top-level entries, including dotfiles such as .bash_history, .cache, .config, .ssh — existing ones stay writable`,
      );
    }
    if (declared.home.poolRefs.length > 0) homeFacts.push(`PHP-FPM pool paths point into it: ${declared.home.poolRefs.join('; ')}`);
    const command = `chown root:root ${home} && chmod ${mode} ${home}`;
    const action: InitAction = { kind: 'path_meta', path: home, uid: 0, gid: 0, mode: HOME_ROOT_MODE };
    if (own.uid === 0) {
      // Root's own directory, only its mode is short: a plain change.
      out.push(item('home.root', 'home', 'change', `make ${home} ${mode}`, { facts: homeFacts, commands: [command], action }));
    } else {
      // A directory that EXISTS and is somebody's (the museum's site home): its owner is never
      // changed inside "Apply these N changes?" (C6, every OS: root:root over the site account's
      // home, not asked). A decision, confirmed by typing — or done by hand, or not at all.
      const owner = nameOf(own.uid);
      out.push(
        item('home.root', 'home', 'decision', `give ${home} to root`, {
          facts: homeFacts,
          commands: [command],
          options: [
            actOnYourFile(
              `Give ${home} to root`,
              `init runs chown root:root and chmod ${mode} on ${home} itself, nothing inside it: every file and directory in it keeps its owner. ${owner} keeps what it has there but can no longer create a new entry directly in ${home}`,
            ),
            byHand(
              `init changes nothing in ${home} and shows you the command. Everything this install places under ${home} waits for it: run it, then run init again. To leave ${home} to ${owner} for good, install under the system directories instead: set "layout": "system" in the draft`,
            ),
          ],
          defaultOption: 'act',
          blocking: true,
          action,
        }),
      );
    }
  }

  return out;
}

/* ── 5. selinux.* ─────────────────────────────────────────────────────────────────── */

const MEDIA_BOOLEANS: readonly [RegExp, SelinuxBoolean][] = [
  [/^(nfs|nfs4|autofs)$/, 'httpd_use_nfs'],
  [/^(cifs|smb3)$/, 'httpd_use_cifs'],
  [/^fuse(\.|$)/, 'httpd_use_fusefs'],
];

function sebool(env: Env, name: SelinuxBoolean): InitAction {
  return { kind: 'sebool', name, value: true, previous: env.facts.selinux.booleans[name] ?? null };
}

function selinuxItems(env: Env): ComparedItem[] {
  const { facts, layout, decl } = env;
  const out: ComparedItem[] = [];
  const on = (name: SelinuxBoolean) => facts.selinux.booleans[name] === true;
  const v1Right = env.declared?.apiConfig.v1?.exists === true;

  if (env.selinuxOn && layout !== null) {
    // selinux.home_traverse (home layout)
    if (env.homeLayout && env.home !== null) {
      const home = env.home;
      const traversable = env.declared?.home.traversable === true || on('httpd_enable_homedirs');
      if (traversable) {
        out.push(right('selinux.home_traverse', 'selinux', `httpd can traverse ${home}`, [on('httpd_enable_homedirs') ? 'httpd_enable_homedirs is on' : `${home} carries a type httpd_t can search`]));
      } else {
        out.push(
          item('selinux.home_traverse', 'selinux', 'change', `let httpd traverse ${home}`, {
            facts: [
              `an exact rule on the directory ${home} only (${HOME_TRAVERSE_TYPE}); files under it keep their labels; local rules take precedence over the home-directory templates`,
              'applied by provision apply and monitored by provision check',
              'the alternative, turning on httpd_enable_homedirs, lets httpd search every home directory on this server and read httpd_user_content_t content in all of them',
              'or this install can live in the system directories instead of the home',
            ],
            commands: [`semanage fcontext -a -f d -t ${HOME_TRAVERSE_TYPE} '${specOf(env, home)}'`, `restorecon -v ${home}`],
            options: [
              act(
                `Label only ${home}`,
                `the web server may pass through this one directory (an exact ${HOME_TRAVERSE_TYPE} rule on it). Files under it keep their labels and no other home is affected`,
              ),
              {
                id: 'boolean',
                label: 'Turn on httpd_enable_homedirs',
                resolves: 'act',
                effect:
                  'the web server may search every home directory on this server and read web content in all of them: more than this install needs',
              },
              {
                id: 'relocate',
                label: 'Use the system directories instead',
                resolves: 'relocate',
                effect:
                  'this install is kept under /srv and /opt and the home is not touched. init recomputes the plan and shows it again',
              },
            ],
            defaultOption: 'act',
            optionActions: { boolean: sebool(env, 'httpd_enable_homedirs') },
            optionCommands: { boolean: ['setsebool -P httpd_enable_homedirs on'] },
            blocking: true,
            after: ['home.root'],
          }),
        );
      }
    }

    // selinux.proxy_connect is no longer produced (owner ruling 2026-12-16, RCZ-049): v2 listens
    // on a unix socket, so the network booleans it settled (httpd_can_network_relay / _connect) no
    // longer decide whether httpd reaches v2 — connectto on the listening domain and write on the
    // socket file's type do. What the module grants for that is an OPEN OWNER QUESTION (unmeasured
    // on EL); init claims nothing about it rather than settle the wrong boolean.
  }

  // api_config.v1_db_transport: asked before the secrets, and before selinux.db_connect. The
  // default follows discovery (facts.mariadb): the local socket when one exists, else TCP
  // 127.0.0.1:3306 — still a decision either way (--yes never settles it).
  const transport = v1Transport(env);
  // A MariaDB socket file found on this server IS the answer (C6: asked on every v1 install,
  // answered Enter on every one, while v2 was told the same file as a fact): said, not asked.
  // `--decide api_config.v1_db_transport=tcp` still brings the decision, for a MariaDB elsewhere.
  const v1SocketKnown = facts.mariadb.socket !== null && !env.answers.has('api_config.v1_db_transport');
  if (decl !== null && env.v1 && !v1Right && v1SocketKnown) {
    out.push(
      right('api_config.v1_db_transport', 'api_config', 'how v1 reaches MariaDB', [
        `through the local socket file ${facts.mariadb.socket}, ${socketWhere(facts.mariadb.socketExpected === true)}: no network and no port (not asked)`,
        'when the MariaDB that v1 reads runs on another machine, run init with --decide api_config.v1_db_transport=tcp: it then asks its host and port',
      ]),
    );
  } else if (decl !== null && env.v1 && !v1Right) {
    const found = facts.mariadb.socket;
    out.push(
      item('api_config.v1_db_transport', 'api_config', 'decision', 'how v1 reaches MariaDB', {
        facts: [
          found !== null
            ? facts.mariadb.socketExpected === true
              ? `a local MariaDB socket, once MariaDB runs: ${found} (${socketWhere(true)})`
              : `a local MariaDB socket: ${found}`
            : `no local MariaDB socket (looked at ${MARIADB_SOCKET_CANDIDATES.join(', ')}); the default is TCP ${MARIADB_TCP_HOST}:${MARIADB_TCP_PORT}`,
          ...(found === null
            ? [
                facts.mariadb.tcp3306
                  ? `TCP ${MARIADB_TCP_PORT} is listening on this host`
                  : `nothing listens on TCP ${MARIADB_TCP_PORT} here: if MariaDB is on another host, choose TCP and type its host and port`,
              ]
            : []),
          'over TCP, give the host as an address or as a name other than `localhost`: the v1 PHP driver reads `localhost` as "use the socket file"',
        ],
        options: [
          {
            id: 'socket',
            label: 'Through the local socket file',
            resolves: 'act',
            effect:
              found !== null
                ? `v1 connects through ${found}: no network and no port. Right when MariaDB runs on this machine`
                : 'v1 connects through a socket file whose path you type with the database account. Right only when MariaDB runs on this machine',
          },
          {
            id: 'tcp',
            label: 'Over TCP (host and port)',
            resolves: 'act',
            effect:
              'v1 connects to a host and port you type with the database account. Needed when MariaDB runs on another machine',
          },
        ],
        defaultOption: found !== null ? 'socket' : 'tcp',
      }),
    );
  }

  if (env.selinuxOn && layout !== null) {
    // selinux.db_connect (v1 over TCP)
    if (env.v1 && transport === 'tcp' && !v1Right) {
      out.push(
        on('httpd_can_network_connect_db')
          ? right('selinux.db_connect', 'selinux', 'v1 may reach MariaDB over TCP', ['httpd_can_network_connect_db is on'])
          : item('selinux.db_connect', 'selinux', 'decision', 'let v1 reach MariaDB over TCP', {
              facts: [
                'the v1 pool runs as httpd_t: a TCP connection to MariaDB needs httpd_can_network_connect_db',
              ],
              commands: ['setsebool -P httpd_can_network_connect_db on'],
              options: [
                act(
                  'Turn on httpd_can_network_connect_db',
                  'PHP run by the web server may connect to database servers over the network. The setting applies to every site on this server',
                ),
                BY_HAND,
              ],
              defaultOption: 'act',
              action: sebool(env, 'httpd_can_network_connect_db'),
              hostWide: true,
              after: ['api_config.v1_db_transport'],
            }),
      );
    }

    // selinux.media_access
    const media = layout.media;
    if (media.root !== null && media.mode !== 'none') {
      const mount = mountOf(media.root, facts.mounts);
      const network = mount !== null && isNetworkFs(mount.fsType) && !mount.seclabel;
      if (media.mode === 'shared' || network) out.push(mediaAccessItem(env, media.root, mount, network));
    }

    // selinux.v2_policy (every layout: the v2 tree is typed by the provisioner's own module)
    if (moduleNeeded(layout)) out.push(v2PolicyItem(env, layout));
  }
  return out;
}

/**
 * selinux.v2_policy (spec §9.8): the v2 tree has a type of its own, which systemd reads and httpd may
 * not. provision apply writes and installs the provisioner's policy module (selinux_module.ts) and
 * labels the tree with its type;
 * this item states it (no action of its own: provision.apply does it), right once the module of
 * this provisioner is installed and current, blocked by a module of that name that is not ours.
 */
function v2PolicyItem(env: Env, layout: AgentLayout): ComparedItem {
  const title = 'systemd can read the Publication API v2 tree (SELinux policy module)';
  const v2 = layout.state.apis.v2.root;
  const observed = env.declared?.hostState?.selinux?.module;
  const installed = observed === undefined ? ({ kind: 'absent' } as const) : installedModule(observed);
  if (installed.kind === 'foreign') {
    return blocked('selinux.v2_policy', 'selinux', title, [installed.reason, `the labels of ${v2} need its type ${V2_TREE_TYPE}; a module that is not ours is never replaced`], [FOREIGN_MODULE_HINT]);
  }
  if (installed.kind === 'ours' && installed.current) {
    return right('selinux.v2_policy', 'selinux', title, [`the policy module ${SELINUX_MODULE_NAME} is installed and current: ${v2} is ${V2_TREE_TYPE}, which systemd reads and httpd may not`]);
  }
  const path = selinuxModulePath(layout);
  return item('selinux.v2_policy', 'selinux', 'change', title, {
    facts: [
      `${v2} holds the code of the API v2 service: it gets a type of its own, which systemd reads and httpd may not`,
      `provision apply writes ${path} (CIL, stamped; one module for every instance on this host) and installs it: it defines the one file type ${V2_TREE_TYPE}, which systemd (init_t) may read and httpd may not; the v2 service and the agent run unconfined_service_t`,
      ...(installed.kind === 'ours' ? ['an older version of the module is installed: provision apply replaces it in place'] : []),
      'it changes nothing for any other site: the type is only ever given to the v2 trees of this host\'s instances',
      'provision apply removes the module when no instance on this host needs it any more; a module of that name that is not ours is refused, never replaced',
    ],
    commands: [`semodule -X ${SELINUX_MODULE_PRIORITY} -i ${path}`, `semanage fcontext -a -f a -t ${V2_TREE_TYPE} '${specOf(env, v2)}(/.*)?'`, `restorecon -R -v ${v2}`],
    // Installed once per host, but it widens nothing for another site: its one type is only ever
    // given to our v2 trees, and it grants systemd alone — `--yes` may apply it (not hostWide).
  });
}

function mediaAccessItem(env: Env, root: string, mount: ReturnType<typeof mountOf>, network: boolean): ComparedItem {
  const { facts } = env;
  const title = `httpd can read the media root ${root}`;
  if (network && mount !== null) {
    const contextType = mount.context === null ? null : selinuxType(mount.context.replace(/^"|"$/g, ''));
    const boolean = MEDIA_BOOLEANS.find(([pattern]) => pattern.test(mount.fsType))?.[1] ?? 'httpd_use_nfs';
    if ((contextType !== null && HTTPD_READABLE_TYPES.includes(contextType)) || facts.selinux.booleans[boolean] === true) {
      return right('selinux.media_access', 'selinux', title, [contextType !== null ? `${mount.mountPoint} is mounted context=…${contextType}` : `${boolean} is on`]);
    }
    return item('selinux.media_access', 'selinux', 'decision', title, {
      facts: [
        `${root} is on ${mount.mountPoint} (${mount.fsType}) without seclabel: httpd_t reads it only through the mount's context= or a boolean`,
        ...(contextType === null ? [] : [`it is mounted context=…${contextType}: init does not know whether the web server can read that type`]),
        `the alternative, turning on ${boolean}, lets httpd read every ${mount.fsType} mount on this server`,
      ],
      commands: [
        `in /etc/fstab, add context="system_u:object_r:httpd_sys_content_t:s0" to the options of ${mount.mountPoint} (it labels only that mount), then: umount ${mount.mountPoint} && mount ${mount.mountPoint}`,
      ],
      options: [
        {
          id: 'mount',
          label: "Label only this mount (I'll edit /etc/fstab)",
          resolves: 'manual',
          effect:
            'you add the context= option shown to this mount in /etc/fstab and remount it: only this mount becomes readable to the web server. init goes on with the install meanwhile',
        },
        {
          id: 'boolean',
          label: `Turn on ${boolean}`,
          resolves: 'act',
          effect: `the web server may read every ${mount.fsType} mount on this server, this one and any added later`,
        },
      ],
      defaultOption: 'mount',
      optionActions: { boolean: sebool(env, boolean) },
      optionCommands: { boolean: [`setsebool -P ${boolean} on`] },
      hostWide: true,
    });
  }
  const label = facts.selinux.labels.get(root) ?? null;
  if (label !== null && HTTPD_READABLE_TYPES.includes(label)) return right('selinux.media_access', 'selinux', title, [`${root} is ${label}`]);
  // Consented (the declaration's media.selinux_label — this run's `act` answer folds into it):
  // provision apply registers the M rule and relabels; nothing is left to decide.
  if (env.layout?.media.selinuxLabel === true) {
    return right('selinux.media_access', 'selinux', title, [
      `${root} is ${label ?? 'unlabelled'}; the declaration consents (media.selinux_label): provision apply registers M(/.*)? httpd_sys_content_t and relabels it`,
    ]);
  }
  // A type init does not know may be another service's (Samba, an application that writes there): relabelling is never the recommended answer.
  const unknown = label !== null && !HTTPD_UNREADABLE_TYPES.includes(label);
  return item('selinux.media_access', 'selinux', 'decision', title, {
    facts: [
      unknown
        ? `${root} is labelled ${label}: init does not know whether the web server can read that type. It is your media directory, and another service may need this label. Before you change it, look at what the policy says: sesearch -A -s httpd_t -t ${label} -c file -p read (package setools-console)`
        : `${root} is ${label === null ? 'not labelled' : `labelled ${label}`}: the web server cannot read it. It is your media directory, so init asks before it relabels it`,
    ],
    commands: [`semanage fcontext -a -f a -t httpd_sys_content_t '${specOf(env, root)}(/.*)?'`, `restorecon -R -v ${root}`],
    options: [
      actOnYourFile(
        `Label ${root} for the web server`,
        'everything under it is labelled httpd_sys_content_t (the rule is registered, so it survives a relabel). The files, their owners and their permissions are not changed',
      ),
      BY_HAND,
    ],
    defaultOption: unknown ? 'manual' : 'act',
    hostWide: true,
    operatorFile: true,
  });
}

/* ── 6-8. bun.install, code.install, declaration.write ────────────────────────────── */

/**
 * The home layout's levels above `bun_bin` that ANOTHER item answers for (RCX-112): the home itself
 * (home.root gives it to root before bun.install runs) and a `.bun/` another account owns
 * (declaration.layout_dirs blocks on it and offers the other name). Every other level is judged
 * like any chain: an account-owned `<home>/.dedalo_bun` — the relocated name, which layout_dirs
 * does not look at — or a writable directory under `.bun/` is never where root installs and runs Bun.
 */
function homeLevelsAnsweredElsewhere(env: Env, bunBin: string): string[] {
  if (!env.homeLayout || env.home === null) return [];
  const standard = join(env.home, HOME_LAYOUT_NAMES.bunDir);
  const row = env.declared?.home.layoutDirs['.bun'] ?? null;
  const foreignStandard = row !== null && row.uid !== 0 && bunBin.startsWith(`${standard}/`);
  return foreignStandard ? [env.home, standard] : [env.home];
}

/**
 * RCY-102: the code tree's names (agent_dir, `.dedalo-init.new`, `.dedalo-init.prev`) another
 * account owns — code.install would remove or rename them as root, and run what stands at
 * agent_dir. A standard `<home>/host_agent` of another account is declaration.layout_dirs'
 * (a decision that offers the other name), so it is not repeated here.
 */
function agentTreeStrangers(env: Env, agentDir: string): readonly { readonly path: string; readonly uid: number }[] {
  const all = env.declared?.agentTreeStrangers ?? [];
  const answered = env.homeLayout && env.home !== null && agentDir === join(env.home, HOME_LAYOUT_NAMES.agentDir) ? agentDir : null;
  return all.filter(stranger => stranger.path !== answered);
}

function codeItems(env: Env, earlier: readonly ComparedItem[]): ComparedItem[] {
  const { ctx, layout, decl, declared } = env;
  const out: ComparedItem[] = [];
  if (decl === null || layout === null) return out;
  const homeAfter = env.homeLayout ? ['home.root'] : [];

  // bun.install
  const pin = ctx.pin ?? ctx.source?.pin ?? null;
  const answeredElsewhere = homeLevelsAnsweredElsewhere(env, layout.bunBin);
  // Keyed on the DIRECTORY the judge named (types.ts AncestorProblem), never on its sentence.
  const bunProblems = (declared?.ancestorProblems.get(layout.bunBin) ?? []).filter(problem => !answeredElsewhere.includes(problem.dir)).map(problem => problem.text);
  if (pin === null) out.push(right('bun.install', 'bun', 'Bun', ['no source given: Bun is left as it is']));
  else if (bunProblems.length > 0) {
    out.push(blocked('bun.install', 'bun', 'Bun', [...bunProblems, 'an existing ancestor is never chowned: declare a bun_bin under a root-owned chain']));
  } else if (declared?.bunVersion === pin) {
    out.push(right('bun.install', 'bun', 'Bun', [`${layout.bunBin} is Bun ${pin}`]));
  } else if (ctx.bunArchive === null || ctx.source === null) {
    out.push(blocked('bun.install', 'bun', 'Bun', [`${layout.bunBin} is ${declared?.bunVersion === null || declared === null ? 'missing' : `Bun ${declared.bunVersion}`}, not ${pin}; no verified archive was given`], ['re-run install.sh with --source']));
  } else {
    const asset = basename(ctx.bunArchive).replace(/\.zip$/, '');
    if (!(BUN_ASSETS as readonly string[]).includes(asset)) {
      out.push(blocked('bun.install', 'bun', 'Bun', [`the archive ${ctx.bunArchive} names no known Bun asset (${BUN_ASSETS.join(', ')})`], ['re-run install.sh with --source']));
    } else {
      out.push(
        item('bun.install', 'bun', 'change', `install Bun ${pin} at ${layout.bunBin}`, {
          facts: [`${layout.bunBin} is ${declared?.bunVersion == null ? 'missing' : `Bun ${declared.bunVersion}`}; the archive is checked against .bun-sha256 before anything runs`],
          action: { kind: 'bun_install', archive: ctx.bunArchive, sums: ctx.args.bunSums, asset, pin, table: ctx.source.shaTable, target: layout.bunBin },
          after: [...homeAfter, 'host.tools'],
        }),
      );
    }
  }

  // code.install
  const source = ctx.source;
  const strangers = agentTreeStrangers(env, layout.agentDir);
  if (source === null) out.push(right('code.install', 'code', 'agent code', ['no source given: the installed code is left as it is']));
  else if (strangers.length > 0) {
    out.push(
      blocked(
        'code.install',
        'code',
        'agent code',
        [
          ...strangers.map(stranger => `${stranger.path} exists, owned by uid ${stranger.uid}`),
          'root never removes, renames or runs a code tree another account owns: whoever owns it could steer what root deletes, or what the agent runs',
        ],
        [`as its owner, remove ${strangers.map(stranger => stranger.path).join(' and ')} (or move it out of ${dirname(layout.agentDir)}), then re-run`],
      ),
    );
  } else if (source.missingDependencies.length > 0 || source.devDependenciesPresent.length > 0 || source.testScratchPresent) {
    const why = [
      ...(source.missingDependencies.length > 0 ? [`production dependencies missing under node_modules: ${source.missingDependencies.join(', ')}`] : []),
      ...(source.devDependenciesPresent.length > 0 ? [`development dependencies present: ${source.devDependenciesPresent.join(', ')}`] : []),
      ...(source.testScratchPresent ? ['the source holds publication/host_agent/.test-tmp'] : []),
    ];
    // node_modules afresh (a --production install over a development one keeps the dev packages),
    // and Bun's cache OUTSIDE the tree: an account with no home of its own (the Dédalo service
    // user) makes Bun keep it in node_modules/.cache, absolute links install.sh refuses. The
    // kit builder's own install arguments (the panel's one-machine block no longer installs in a
    // work tree: its verb installs into the verified release stage, RCX-078).
    out.push(
      blocked('code.install', 'code', 'agent code', why, [
        `cd <the work checkout>/publication/host_agent && sudo -u <the checkout's owner> sh -c 'rm -rf node_modules && c=$(mktemp -d) || exit 1; BUN_INSTALL_CACHE_DIR="$c" <the pinned bun> install --frozen-lockfile --production --linker hoisted --ignore-scripts; s=$?; rm -rf "$c"; exit $s'`,
        'then re-run install.sh with --source',
      ]),
    );
  } else if (declared?.agentTreeDigest === source.agentDigest) {
    out.push(right('code.install', 'code', 'agent code', [`${layout.agentDir} matches the source (${source.agentDigest.slice(0, 12)})`]));
  } else {
    out.push(
      item('code.install', 'code', 'change', `install the agent code at ${layout.agentDir}`, {
        facts: [
          `source ${source.agentDigest.slice(0, 12)} (treeDigest of publication/host_agent), installed ${declared?.agentTreeDigest?.slice(0, 12) ?? 'nothing'}`,
          `the whole source was confirmed by digest ${source.digest}`,
        ],
        commands: [`install ${source.agentDir} → ${layout.agentDir} (root-owned, the previous tree kept until the restart succeeds)`],
        action: {
          kind: 'code_install',
          src: source.agentDir,
          dst: layout.agentDir,
          digest: source.agentDigest,
          sharedBy: (declared?.siblings ?? []).filter(row => row.layout.agentDir === layout.agentDir).map(row => row.layout.instance),
        },
        after: homeAfter,
      }),
    );
  }

  // declaration.write
  const body = canonicalDeclaration(decl);
  const existing = env.completion.existing;
  const before = existing === null ? '' : canonicalDeclaration(existing);
  const path = layout.declarationPath;
  const prior = earlier.concat(out).filter(row => /^(account|home|bun|code)\./.test(row.id)).map(row => row.id);
  if (before === body) out.push(right('declaration.write', 'declaration', 'the declaration', [`${path} is up to date`]));
  else {
    const diff = { path, unified: unifiedDiff(path, before, body) };
    const action: InitAction = { kind: 'write_declaration', body };
    out.push(
      existing !== null && ctx.args.draft !== null
        ? item('declaration.write', 'declaration', 'decision', `the draft differs from ${path}`, {
            facts: [
              'the draft given with --draft and the declaration on the host differ: the diff shows what changes',
              'to keep the declaration on the host instead, run init again WITHOUT --draft (it then reads the host\'s own)',
            ],
            diff,
            // No `skip` (owner decision 2026-11-28): skipping a required item refused the whole run.
            options: [
              act(
                'Use the draft',
                `${path} is rewritten with the draft's settings (the differences are shown above) and the rest of this run follows them`,
              ),
              byHand(
                `init does not rewrite ${path}, and does nothing that depends on it: the rest of this run was planned from the draft. To go on with the settings this server already has, run init again without --draft`,
                'Stop and keep the file on this server',
              ),
            ],
            defaultOption: 'act',
            // BLOCKING: every later step (provision apply, the API configuration, the vhost include,
            // the restart, the pairing) was computed from the DRAFT's layout, while provision apply
            // reads the file on the host. Answered "keep the file", a non-blocking item held nothing
            // back and the two mixed on one host (review of 1f882bd3bb); a blocking one holds back
            // everything that runs after it (run.ts heldBackByManual).
            blocking: true,
            action,
            after: prior,
          })
        : item('declaration.write', 'declaration', 'change', existing === null ? `write ${path}` : `update ${path}`, { diff, action, after: prior }),
    );
  }
  return out;
}

/* ── 9-10. provision.apply, provision.restart ─────────────────────────────────────── */

/** A provisioned file whose bytes no longer match its stamp. */
const HAND_EDIT = /edited by hand/;
/** A file at a path the provisioner owns that it did not write (another instance's, or unstamped). */
const FOREIGN_FILE = /not written by this provisioner|is stamped for/;
const SELINUX_REFUSAL = /fcontext|semanage|typed /;

/** What this run may replace under the services: their item, and how the report says it. */
const REPLACED_SOURCES: readonly (readonly [string, string])[] = [
  ['code.install', 'the agent code changes'],
  ['bun.install', 'Bun changes'],
];

function applyItems(env: Env, earlier: readonly ComparedItem[]): ComparedItem[] {
  const { decl, layout, declared } = env;
  if (decl === null || layout === null) return [];
  const out: ComparedItem[] = [];
  const instance = decl.instance;
  const pending = earlier
    .filter(
      (row) => row.list !== 'right' && /^(account|home|bun|code|declaration\.write)/.test(row.id),
    )
    .map((row) => row.title);
  const after = ['declaration.write'];
  const { stop: command, runs } = applyCommands(env, instance);
  const plan = declared?.plan ?? null;
  const pendingFacts = (declared?.selinuxPending ?? []).map(row => `relabel ${row.path}: ${row.from} → ${row.to}`);
  let actions: readonly Action[] = [];
  const replaced = REPLACED_SOURCES.filter(([id]) => earlier.some(row => row.id === id && row.list === 'change'));
  const why: string[] = replaced.map(([, reason]) => reason);
  if (plan === null) {
    out.push(
      item('provision.apply', 'provision', 'change', 'provision apply (after the steps above)', {
        facts: ['the plan is computed once the accounts, code and declaration exist; a refusal then stops the run', ...pendingFacts],
        commands: runs,
        action: { kind: 'provision_apply', instance },
        after,
      }),
    );
  } else if (!Array.isArray(plan)) {
    // The plan reads the declaration alone, which does not name the account that runs Dédalo; init
    // knows it (the work system it found, or the draft's work block): never a placeholder (C6).
    const account = env.completion.workUnit?.user ?? null;
    const reasons = (plan as { readonly reasons: readonly string[] }).reasons.map(reason =>
      account === null ? reason : reason.replaceAll(ENGINE_ACCOUNT_PLACEHOLDER, account),
    );
    const handEdits = reasons.filter(
      (reason) => HAND_EDIT.test(reason) || FOREIGN_FILE.test(reason),
    );
    const selinux = reasons.filter(reason => SELINUX_REFUSAL.test(reason));
    const rest = reasons.filter(reason => !handEdits.includes(reason) && !selinux.includes(reason));
    if (selinux.length > 0) {
      out.push(blocked('provision.apply', 'provision', 'provision apply is refused', reasons, ['semanage fcontext -l -C', 'semanage port -l -C']));
    } else if (rest.length > 0 && pending.length > 0) {
      out.push(
        item('provision.apply', 'provision', 'change', 'provision apply (after the steps above)', {
          facts: [
            `the plan refuses today, before these steps: ${pending.join('; ')}. It is recomputed after them, and a refusal then stops the run`,
            ...reasons,
          ],
          commands: runs,
          action: { kind: 'provision_apply', instance },
          after,
        }),
      );
    } else if (rest.length > 0) {
      out.push(blocked('provision.apply', 'provision', 'provision apply is refused', reasons, [command]));
    } else {
      // BLOCKING (review of 1f882bd3bb): a manual-only item that is not blocking is answered by
      // init itself and holds nothing back — the restart then ran code provision apply had not
      // trusted. blocked() stops the run before anything is done. No `skip` (owner decision
      // 2026-11-28): leaving apply out dropped every item after it.
      const foreign = handEdits.some((reason) => FOREIGN_FILE.test(reason));
      out.push(
        blocked(
          'provision.apply',
          'provision',
          foreign
            ? 'a file is in the way of provision apply'
            : 'a provisioned file was edited by hand',
          [
            ...handEdits,
            foreign
              ? 'a file init did not write sits at a path this install needs: it is never overwritten. Move it aside (or choose another name in the declaration), then run init again'
              : 'a file init wrote was changed afterwards: it is never overwritten. Move it aside to have it written again, or restore it, then run init again',
          ],
          [],
          { after },
        ),
      );
    }
  } else {
    actions = plan;
    // This plan was read over TODAY's agent_dir and Bun; the units run root's copy of them (RCZ-057), which only
    // apply refreshes. New code or a new Bun is therefore always an apply, though today's plan is empty.
    const copied = why.map(reason => `${reason}: root's copy, which the services run, is made again from it`);
    out.push(
      actions.length === 0 && pendingFacts.length === 0 && copied.length === 0
        ? right('provision.apply', 'provision', 'provisioned files', ['provision apply has nothing to do'])
        : item('provision.apply', 'provision', 'change', actions.length === 0 ? 'provision apply (after the steps above)' : `provision apply: ${plural(actions.length, 'step')}`, {
            facts: [
              ...copied,
              ...actions.map(describeAction),
              ...pendingFacts,
            ],
            commands: runs,
            action: { kind: 'provision_apply', instance },
            after: [...after, ...replaced.map(([id]) => id)],
          }),
    );
  }

  // provision.restart
  const unitWrites = actions.filter(
    row => row.op === 'write' && (row.path === layout.agentUnitPath || row.path === layout.v2UnitPath) && !actions.some(other => other.op === 'restart' && other.unit === unitOf(row.path)),
  );
  if (unitWrites.length > 0) why.push('the unit files change');
  if (declared?.agentTreeUnconfirmed === true) why.push(`an earlier run replaced the code at ${layout.agentDir} and stopped before the services ran it: its previous copy goes once they do`);
  if (env.ctx.bunUnconfirmed === true) why.push(`an earlier run replaced the Bun at ${layout.bunBin} and stopped before the restart`);
  out.push(restartItem(env, why, layout, declared));
  return out;
}

/**
 * provision.restart: this instance's units, and — on declaration.shared_code=act — every sibling
 * sharing agent_dir or bun_bin. Each sibling runs root's runtime copy of the shared code and Bun
 * (RCZ-057): a restart alone would start its OLD copy, so its own provision apply runs first and
 * rebuilds the copy from the new source, restarting what runs it (owner ruling 2026-12-17, the Q7
 * invariant on the forward path).
 */
function restartItem(env: Env, why: readonly string[], layout: AgentLayout, declared: DeclaredFacts | null): ComparedItem {
  const siblings = siblingsToApply(env, layout, declared);
  if (why.length === 0 && siblings.length === 0) return right('provision.restart', 'provision', 'restarts', ['nothing to restart']);
  const units = [layout.agentUnitName, ...(declared?.v2Unit.active === true ? [layout.v2.unit] : [])];
  const settles = declared?.agentTreeUnconfirmed === true ? { settles: layout.agentDir } : {};
  if (siblings.length === 0) {
    return item('provision.restart', 'provision', 'change', `restart ${units.join(', ')}`, {
      facts: [...why],
      commands: units.map(unit => `systemctl restart ${unit}.service`),
      action: { kind: 'unit_restart', units, ...settles },
      after: ['provision.apply', 'code.install', 'bun.install'],
    });
  }
  return item('provision.restart', 'provision', 'change', `restart ${units.join(', ')}; provision apply ${siblings.join(', ')}`, {
    facts: [...why, `instances sharing the code: ${siblings.join(', ')} — init runs each one's provision apply (its own declaration) first, which rebuilds its copy of the code and restarts it`],
    commands: units.map(unit => `systemctl restart ${unit}.service`),
    action: { kind: 'unit_restart', units, applyFirst: siblings, ...settles },
    after: ['provision.apply', 'code.install', 'bun.install'],
  });
}

/** The siblings sharing agent_dir or bun_bin whose apply init runs: only on declaration.shared_code=act. */
function siblingsToApply(env: Env, layout: AgentLayout, declared: DeclaredFacts | null): string[] {
  if (declared === null || env.answers.get('declaration.shared_code') !== 'act') return [];
  return siblingsOnChangedCode(env, layout.agentDir, layout.bunBin, declared).map(row => row.layout.instance);
}

/** The siblings whose agent_dir or bun_bin this run changes, or an earlier run changed and never confirmed (the code: RDA-508; the Bun: RDA-1664). */
function siblingsOnChangedCode(env: Env, agentDir: string, bunBin: string, declared: DeclaredFacts): DeclaredFacts['siblings'] {
  const { source, pin } = env.ctx;
  const code = declared.agentTreeUnconfirmed || (source !== null && declared.agentTreeDigest !== source.agentDigest);
  const wanted = pin ?? source?.pin ?? null;
  const bun = env.ctx.bunUnconfirmed === true || (wanted !== null && declared.bunVersion !== wanted);
  return declared.siblings.filter(({ layout }) => (code && layout.agentDir === agentDir) || (bun && layout.bunBin === bunBin));
}

/**
 * The apply command init prints: root's kept install.sh `apply` (Q8), never a bare Bun on agent_dir —
 * and only once a run has kept it (owner ruling 2026-12-17). `stop` is what a refusal names (before
 * a kept copy: the one first run that keeps it, the Q9 rule); `runs` what an item init runs itself
 * shows (before a kept copy: nothing — this run is the one that keeps it).
 */
function applyCommands(env: Env, instance: string): { readonly stop: string; readonly runs: readonly string[] } {
  if ((env.ctx.keptInstall ?? null) === null) return { stop: firstRunInstruction(instance), runs: [] };
  const command = keptApplyCommand(INIT_BASE, instance);
  return { stop: command, runs: [command] };
}

function unitOf(path: string): string {
  return basename(path).replace(/\.service$/, '');
}

/* ── 11. api_config.* (secrets) ───────────────────────────────────────────────────── */
/** The v1 transport: the operator's answer, else discovery's default (a local socket, else TCP). */
function v1Transport(env: Env): 'socket' | 'tcp' {
  const answered = env.answers.get('api_config.v1_db_transport');
  if (answered === 'socket' || answered === 'tcp') return answered;
  return env.facts.mariadb.socket !== null ? 'socket' : 'tcp';
}


/**
 * What the plan says BEFORE the first database question (C5 Debian 13, F5: the questions came with
 * no prior word that the APIs need a MariaDB): that the API reads MariaDB and whether one answers
 * here, that a READ-ONLY account of the APIs' own is asked for, and the databases the work system
 * named in the draft (or that init will ask for them).
 */
function databaseFacts(env: Env, secret: 'v2_env' | 'v1_config', account: AccountSettling): string[] {
  const api = secret === 'v2_env' ? 'v2' : 'v1';
  const socket = env.facts.mariadb.socket;
  const found =
    socket !== null
      ? env.facts.mariadb.socketExpected === true
        ? `one will answer on this server once it runs (its socket file ${socket}, ${socketWhere(true)})`
        : `one answers on this server (its socket file is ${socket})`
      : env.facts.mariadb.tcp3306
        ? 'one answers on this server, on TCP port 3306'
        : 'none was found on this server: install MariaDB first, or have the address of the one the work system publishes to at hand';
  const named = secret === 'v2_env' ? (env.completion.databases?.v2 ?? []) : env.completion.databases?.v1 === undefined ? [] : [env.completion.databases.v1];
  return [
    `the public API ${api} reads the published data from MariaDB, so it needs a MariaDB it can reach: ${found}`,
    named.length > 0
      ? `the work system named, in the draft, the ${named.length === 1 ? 'database' : 'databases'} it reads: ${named.join(', ')}`
      : 'the draft names no database: init asks for the name after you confirm the changes',
    accountFact(account),
  ];
}

/* ── who creates the APIs' MariaDB account (owner decision 2026-11-30) ───────────────── */

/** The item that creates it (ITEM_IDS). */
export const DATABASE_ACCOUNT_ITEM = 'api_config.database_account';

/**
 * How the account the public APIs connect as is settled, for the configuration files this run is
 * to write (run.ts apiAccountPlan reads the same answer from the items):
 *   - `init` — init is the administrator of this server's MariaDB (facts.mariadb.admin) and every
 *     file to write reaches it through the socket file: init settles `user` itself. `hosts`: the
 *     host parts it already has in MariaDB (none: it does not exist, and is created at
 *     'localhost'; some: a decision — keep its password, or a new one on a typed yes). `sibling`:
 *     the other API's configuration file names this account (`accepted`: MariaDB lets it in with
 *     the password that file holds — it is then only given what it lacks). `refused`: what
 *     MariaDB answered when an earlier run sent it the statements;
 *   - `sibling` — the other API's file is on this server and init is NOT the administrator: the
 *     account and password it holds are used when MariaDB still accepts them (run.ts), else asked;
 *   - `by_hand` — asked, with the statements, and `reason` said.
 */
export type AccountSettling =
  | {
      readonly how: 'init';
      readonly user: string;
      readonly socket: string;
      readonly hosts: readonly string[];
      readonly existing: readonly string[];
      readonly sibling: { readonly from: 'v2' | 'v1'; readonly accepted: boolean } | null;
      readonly refused: string | null;
    }
  | { readonly how: 'sibling'; readonly from: 'v2' | 'v1' }
  | { readonly how: 'by_hand'; readonly reason: string };

/** Why init is not MariaDB's administrator here, in the operator's words (types.ts MariadbAdminRefusal). */
export const ADMIN_REFUSAL_WORDS: Readonly<Record<Exclude<HostFacts['mariadb']['admin'], { reachable: true }>['reason'], string>> = Object.freeze({
  no_socket: 'no MariaDB socket file was found on this server (MariaDB is on another machine, or is not installed yet)',
  no_client: 'this server has no MariaDB command-line client (the command mariadb)',
  refused: 'MariaDB did not let root in through its socket file without a password',
  not_administrator:
    'init could not confirm that root, through the socket file, may create databases and accounts and grant SELECT (after a MariaDB upgrade, the command mariadb-upgrade brings its privileges up to date)',
  no_answer: 'MariaDB did not answer through its socket file',
});

/** This server's MariaDB as its administrator: the socket file init reaches it through, and what it holds. */
interface AdministeredMariadb {
  readonly socket: string;
  readonly accounts: readonly MariadbAccountRow[];
  readonly databases: readonly string[];
}

/**
 * The MariaDB init may create the account in — it is its administrator through the socket file
 * and no file to write goes over the network — or why it does not create it.
 */
function administered(env: Env, writes: readonly ('v2' | 'v1')[]): AdministeredMariadb | { readonly reason: string } {
  const { socket, admin } = env.facts.mariadb;
  if (!admin.reachable) return { reason: ADMIN_REFUSAL_WORDS[admin.reason] };
  if (socket === null) return { reason: ADMIN_REFUSAL_WORDS.no_socket };
  const v1OverNetwork = writes.includes('v1') && v1Transport(env) === 'tcp';
  if (v1OverNetwork) return { reason: 'API v1 reaches MariaDB over the network, as decided, and init creates an account only for a MariaDB reached through its socket file' };
  return { socket, accounts: admin.accounts, databases: admin.databases };
}

/**
 * The host parts `user` has in MariaDB — at ANY host, not only 'localhost' (review d85c7665e6 F1:
 * an account at '%' read as absent was shadowed by a new one at 'localhost'). Null when one of
 * them cannot be written in a statement: the account exists, and init cannot name it.
 */
function hostsOf(mariadb: AdministeredMariadb, user: string): readonly string[] | null {
  const hosts = mariadb.accounts.filter(row => row.user === user).map(row => row.host);
  return hosts.includes(null) ? null : (hosts as string[]);
}

/** `user` in the MariaDB init administers, as the settling states it; by hand when a host part of it cannot be named. */
function settledByInit(env: Env, mariadb: AdministeredMariadb, user: string, sibling: { from: 'v2' | 'v1'; accepted: boolean } | null): AccountSettling {
  const hosts = hostsOf(mariadb, user);
  if (hosts === null) return { how: 'by_hand', reason: `the account ${user} exists in this MariaDB at a host part init cannot write in a statement` };
  return { how: 'init', user, socket: mariadb.socket, hosts, existing: mariadb.databases, sibling, refused: env.ctx.account?.refused ?? null };
}

/**
 * The other API's file is already on this server (`from`). Where init is the administrator and
 * the account that file names exists in MariaDB, init settles it (a grant when MariaDB accepts
 * the file's password, the keep-or-reset decision when it does not); otherwise the file's
 * account is used as it is, or asked (run.ts).
 */
function siblingSettling(env: Env, writes: readonly ('v2' | 'v1')[], from: 'v2' | 'v1'): AccountSettling {
  const mariadb = administered(env, writes);
  const held = env.ctx.account?.held[from];
  if ('reason' in mariadb || held === undefined) return { how: 'sibling', from };
  const settled = settledByInit(env, mariadb, held.user, { from, accepted: held.accepted });
  const unknown = settled.how === 'init' && settled.hosts.length === 0;
  return unknown ? { how: 'sibling', from } : settled;
}

/** See AccountSettling. `writes`: the APIs whose file this run writes; `present`: those whose file already exists. */
function accountSettling(env: Env, writes: readonly ('v2' | 'v1')[], present: readonly ('v2' | 'v1')[]): AccountSettling {
  if (present.length > 0) return siblingSettling(env, writes, present[0] as 'v2' | 'v1');
  const mariadb = administered(env, writes);
  if ('reason' in mariadb) return { how: 'by_hand', reason: mariadb.reason };
  const entity = env.completion.entity ?? env.ctx.args.instance;
  const user = proposedAccount(entity);
  if (user === null) return { how: 'by_hand', reason: `the name init would give the account (${entity}_ro) is longer than an account name may be` };
  return settledByInit(env, mariadb, user, null);
}

/** The answer that leaves the statements to the operator, offered once MariaDB refused init's own. */
export const BY_HAND_ANSWER = 'by_hand';

/** MariaDB refused init's statements in an earlier run and the operator chose to create the account by hand: why, as the files' plan says it. */
function chosenByHand(env: Env, account: AccountSettling): string | null {
  if (account.how !== 'init' || account.refused === null) return null;
  if (env.answers.get(DATABASE_ACCOUNT_ITEM) !== BY_HAND_ANSWER) return null;
  return `in an earlier run ${account.refused}, and you chose to create the databases and the account by hand`;
}

/** The settling accepted by MariaDB through another API's file: only a grant is left to init. */
const onlyGrants = (account: AccountSettling): account is Extract<AccountSettling, { how: 'init' }> & { sibling: { from: 'v2' | 'v1'; accepted: true } } =>
  account.how === 'init' && account.sibling?.accepted === true;

/** What the configuration file's action carries of it (types.ts ApiAccountSource): how, never a name. */
function accountSource(account: AccountSettling): ApiAccountSource {
  if (onlyGrants(account)) return { how: 'sibling', from: account.sibling.from };
  if (account.how === 'init') return { how: 'init' };
  return account.how === 'sibling' ? { how: 'sibling', from: account.from } : { how: 'by_hand', reason: account.reason };
}

const SIBLING_FACT = (from: 'v2' | 'v1'): string =>
  `the MariaDB account and its password are taken from API ${from}'s configuration file, already on this server, when MariaDB still accepts them (not asked); otherwise init asks for them after you confirm the changes`;

/** The plan's line about an account init settles itself. */
function initAccountFact(account: Extract<AccountSettling, { how: 'init' }>): string {
  if (onlyGrants(account)) return SIBLING_FACT(account.sibling.from);
  const decided = account.hosts.length > 0 || account.refused !== null;
  return decided
    ? `the MariaDB account the public APIs connect as, ${account.user}: see "${accountTitle(account)}" among the decisions`
    : `init creates the MariaDB account the public APIs connect as, ${account.user}, itself: it can only read, it is never the one the work system uses, and nothing about it is asked`;
}

/** The plan's line about the account, under each configuration file to write. */
function accountFact(account: AccountSettling): string {
  if (account.how === 'init') return initAccountFact(account);
  if (account.how === 'sibling') return SIBLING_FACT(account.from);
  return `after you confirm the changes, init asks for a MariaDB account that can only read, and its password: an account of the public APIs, never the one the work system uses. init does not create it itself here: ${account.reason}`;
}

/** Where the password in the file comes from, and that it is never shown. */
function passwordFact(account: AccountSettling, owner: string, mode: number): string {
  const generated = account.how === 'init' && account.hosts.length === 0 && account.refused === null;
  const read = account.how === 'sibling' || onlyGrants(account);
  const from = generated ? 'the password is generated by init' : read ? 'the password is read from that file, or typed on this terminal' : 'the password is typed on this terminal';
  return `${from}, never shown or logged; the file's owner is ${owner} ${modeText(mode)}`;
}

/** The databases the draft names for both APIs, each once. */
function namedDatabases(env: Env): string[] {
  const { v2, v1 } = env.completion.databases ?? {};
  return [...new Set([...(v2 ?? []), ...(v1 === undefined ? [] : [v1])])];
}

/** `the database a` / `the databases a, b`. */
function databasesWord(names: readonly string[]): string {
  return `${names.length === 1 ? 'the database' : 'the databases'} ${names.join(', ')}`;
}

/** What the plan says about the databases themselves: asked, all there, or which ones init creates. */
function databasesFact(named: readonly string[], missing: readonly string[]): string {
  if (named.length === 0) return 'the draft names no database: init asks for the names after you confirm the changes, and creates each one that is missing';
  const present = named.filter(name => !missing.includes(name));
  if (missing.length === 0) return `${databasesWord(named)} ${existWord(named)} in this MariaDB already (init asked it): nothing is created there`;
  const created = `init creates, empty, ${databasesWord(missing)}: the work system fills ${missing.length === 1 ? 'it' : 'them'} when it publishes`;
  return present.length === 0 ? created : `${created}; ${present.join(', ')} ${existWord(present)} already`;
}

/** `exists` for one name, `exist` for several. */
function existWord(names: readonly string[]): string {
  return names.length === 1 ? 'exists' : 'exist';
}

/** The two answers when the account already exists: keep its password (typed, checked), or a new one (a typed yes). */
function existingAccountOptions(account: Extract<AccountSettling, { how: 'init' }>): ItemOption[] {
  const { user, sibling } = account;
  // init never rewrites a configuration file that exists: a new password leaves that file with the old one.
  const stale = sibling === null ? '' : `. API ${sibling.from}'s configuration file keeps the password MariaDB no longer accepts: init never rewrites a file that exists, so copy the new one into it from the file init writes`;
  return [
    Object.freeze({
      id: 'keep',
      label: 'I know its password: I will type it',
      resolves: 'act' as const,
      effect: `the account keeps its password, and whatever already connects as ${user} goes on working. init asks you for that password after you confirm the changes, checks it against MariaDB, and writes it into the API configuration files`,
    }),
    Object.freeze({
      id: 'reset',
      label: 'Give it a new password',
      resolves: 'act' as const,
      confirm: 'typed' as const,
      effect: `init generates a new password for ${user}, sets it in MariaDB and writes it into the API configuration files. Anything else that connects to MariaDB as ${user} with the old password stops working until you give it the new one${stale}`,
    }),
  ];
}

/** "By hand", offered only once MariaDB refused init's own statements: the way that does not repeat them. */
function byHandOption(): ItemOption {
  return Object.freeze({
    id: BY_HAND_ANSWER,
    label: 'I will create them by hand',
    resolves: 'act' as const,
    effect:
      'init sends MariaDB nothing. After you confirm the changes it shows the statements that create the databases and the account, with a password of your own choosing, and asks for the account and that password',
  });
}

/** The title of the item, by what it is about: the one string the files' plan points at. */
function accountTitle(account: Extract<AccountSettling, { how: 'init' }>): string {
  if (account.hosts.length > 0) return `the MariaDB account ${account.user} already exists`;
  return account.refused === null ? `create the MariaDB account ${account.user}, read-only` : `the MariaDB account ${account.user}: MariaDB refused it in an earlier run`;
}

/** `'u'@'h'`, each host part the account has. */
function accountRows(account: Extract<AccountSettling, { how: 'init' }>): string {
  return account.hosts.map(host => `'${account.user}'@'${host}'`).join(', ');
}

/** What the decision says first: where the account is, and why its password is not known here. */
function existingAccountFact(account: Extract<AccountSettling, { how: 'init' }>): string {
  const where = `the account the public APIs connect as, ${account.user}, is already in this server's MariaDB (${accountRows(account)})`;
  return account.sibling === null
    ? `${where}, and no API configuration on this server holds its password`
    : `${where}, and MariaDB does not accept the password API ${account.sibling.from}'s configuration file on this server holds for it`;
}

const REFUSED_WHY =
  'the public APIs read the published data as a MariaDB account of their own, one that can only read. init tried to create it and MariaDB refused, so sending the same statements again would be refused again unless something changed: a password rule this MariaDB enforces, a read-only server, a full disk. By hand, you choose the password yourself and see what MariaDB says';

/** What an earlier refusal adds to the item: its fact, and "by hand" as the recommended answer. */
function refusalParts(account: Extract<AccountSettling, { how: 'init' }>): { readonly facts: string[]; readonly options: ItemOption[] } {
  if (account.refused === null) return { facts: [], options: [] };
  return { facts: [`in an earlier run ${account.refused}: nothing of the API configuration was written then`], options: [byHandOption()] };
}

/**
 * `api_config.database_account`: what init does in MariaDB before it writes the configuration
 * files.
 *   - the account does not exist → a plain change: created at 'localhost';
 *   - it exists (at any host part) → a decision: its password is somebody's — kept (and typed)
 *     unless the operator types yes to a new one;
 *   - another API's file holds it and MariaDB accepts that → a plain change: only what it lacks;
 *   - MariaDB refused init's statements in an earlier run → a decision that offers "by hand"
 *     first: the same act is never simply repeated.
 */
function databaseAccountItem(env: Env, account: Extract<AccountSettling, { how: 'init' }>, after: readonly string[]): ComparedItem {
  const named = namedDatabases(env);
  const missing = named.filter(name => !account.existing.includes(name));
  // Said as measured: under the facts of a MariaDB still to be installed or started, init is its
  // administrator only once it runs (C11 S1#3: said as a fact while MariaDB was down).
  const reach =
    env.facts.mariadb.socketExpected === true
      ? `once MariaDB runs, init is its administrator (root, through the socket file ${account.socket}, ${socketWhere('expected')}; with no password, as the distribution installs it), so it does this itself instead of asking you to`
      : `init is the administrator of this server's MariaDB (root, through the socket file ${account.socket}, with no password), so it does this itself instead of asking you to`;
  const shared = [reach, databasesFact(named, missing), `the account gets the right to read (SELECT) ${named.length === 0 ? 'the named databases' : named.join(', ')} and nothing else, on nothing else`];
  if (onlyGrants(account)) return grantOnlyItem(account, shared, after);
  const refusal = refusalParts(account);
  if (account.hosts.length > 0) return existingAccountItem(account, [existingAccountFact(account), ...refusal.facts, ...shared], refusal.options, after);
  const created = [...shared, 'its password is generated by init, sent to MariaDB and written into the API configuration files: it is never shown or logged'];
  if (account.refused === null) {
    return item(DATABASE_ACCOUNT_ITEM, 'api_config', 'change', `${accountTitle(account)}${missing.length > 0 ? `, and ${databasesWord(missing)}` : ''}`, { facts: created, action: accountAct(account, 'create'), after: [...after] });
  }
  return item(DATABASE_ACCOUNT_ITEM, 'api_config', 'decision', accountTitle(account), {
    why: REFUSED_WHY,
    facts: [...refusal.facts, ...created],
    options: [
      ...refusal.options,
      Object.freeze({ id: 'retry', label: 'Let init try again', resolves: 'act' as const, effect: 'init sends MariaDB the same statements again, with a newly generated password. Right only when what made MariaDB refuse is gone' }),
    ],
    defaultOption: BY_HAND_ANSWER,
    optionActions: { retry: accountAct(account, 'create') },
    after: [...after],
  });
}

/** The action for one way of settling the account: at 'localhost' when it is created, at every host part it has otherwise. */
function accountAct(account: Extract<AccountSettling, { how: 'init' }>, mode: 'create' | 'reset' | 'keep'): InitAction {
  return { kind: 'mariadb_account', socket: account.socket, account: mode, user: account.user, hosts: mode === 'create' ? ['localhost'] : [...account.hosts] };
}

/** Another API's file holds the account and MariaDB accepts it: init only gives it what the file to write reads. */
function grantOnlyItem(account: Extract<AccountSettling, { how: 'init' }> & { sibling: { from: 'v2' | 'v1' } }, shared: readonly string[], after: readonly string[]): ComparedItem {
  const { from } = account.sibling;
  return item(DATABASE_ACCOUNT_ITEM, 'api_config', 'change', `give the MariaDB account ${account.user} what API ${from === 'v2' ? 'v1' : 'v2'} reads`, {
    facts: [`API ${from}'s configuration file on this server holds this account, and MariaDB accepts its password: nothing about it is asked, and its password is not changed`, ...shared],
    action: accountAct(account, 'keep'),
    after: [...after],
  });
}

/** The decision for an account that exists: keep or reset, and "by hand" beside them once MariaDB refused init. */
function existingAccountItem(account: Extract<AccountSettling, { how: 'init' }>, facts: readonly string[], byHand: readonly ItemOption[], after: readonly string[]): ComparedItem {
  return item(DATABASE_ACCOUNT_ITEM, 'api_config', 'decision', accountTitle(account), {
    facts: [...facts],
    options: [...existingAccountOptions(account), ...byHand],
    defaultOption: 'keep',
    optionActions: { keep: accountAct(account, 'keep'), reset: accountAct(account, 'reset') },
    after: [...after],
  });
}

/** One API configuration file as compare judges it. */
interface ApiConfigRow {
  readonly secret: 'v2_env' | 'v1_config';
  readonly meta: { readonly exists: boolean } | null;
  readonly sample: string | null;
}

/**
 * The account for the configuration files of this run: how it is settled, the item that settles
 * it (none unless init does), and what every file to write then runs after.
 */
function apiAccount(env: Env, rows: readonly ApiConfigRow[]): { readonly account: AccountSettling; readonly items: ComparedItem[]; readonly after: readonly string[] } {
  const apiOf = (row: ApiConfigRow): 'v2' | 'v1' => (row.secret === 'v2_env' ? 'v2' : 'v1');
  const writes = rows.filter(row => row.meta?.exists !== true && row.sample !== null).map(apiOf);
  const account = accountSettling(env, writes, rows.filter(row => row.meta?.exists === true).map(apiOf));
  if (writes.length === 0 || account.how !== 'init') return { account, items: [], after: [] };
  const after = writes.includes('v1') ? ['provision.apply', 'api_config.v1_db_transport'] : ['provision.apply'];
  const byHand = chosenByHand(env, account);
  // Chosen by hand: the files are written from what the operator types; the decision stays, answered.
  const settled: AccountSettling = byHand === null ? account : { how: 'by_hand', reason: byHand };
  return { account: settled, items: [databaseAccountItem(env, account, after)], after: [DATABASE_ACCOUNT_ITEM] };
}

function apiConfigItems(env: Env): ComparedItem[] {
  const { decl, layout, declared, ctx, facts } = env;
  if (decl === null || layout === null) return [];
  const out: ComparedItem[] = [];
  const template = (name: '.env.example' | 'sample.server_config_api.php', sourcePath: string): string | null => {
    // A source without the v1 sample (a kit built from a v2-only draft) gives no v1 template.
    if (ctx.source !== null) return name === 'sample.server_config_api.php' && ctx.source.v1Sample === null ? null : join(ctx.source.dir, sourcePath);
    if (ctx.kept !== null && ctx.kept.files[name] !== undefined) return join(ctx.kept.dir, name);
    return null;
  };
  const uidOf = (name: string) => facts.accounts.users.find(row => row.name === name)?.uid ?? null;
  const gidOf = (name: string) => facts.accounts.groups.find(row => row.name === name)?.gid ?? null;
  const v2Row = {
    id: 'api_config.v2_env',
    secret: 'v2_env' as 'v2_env' | 'v1_config',
    path: v2EnvPath(layout),
    meta: declared?.apiConfig.v2 ?? null,
    uid: 0 as number | null,
    gid: 0,
    mode: MODES.v2Env.mode,
    owner: 'root:root',
    sample: template('.env.example', 'publication/server_api/v2/.env.example'),
    action: (sample: string, path: string, account: ApiAccountSource): InitAction => ({ kind: 'v2_env', sample, path, deploymentMode: layout.web.server, socket: facts.mariadb.socket, account }),
  };
  const rows = [v2Row];
  // The v1 configuration: only for an instance that serves v1 (a v2-only one has no v1 tree).
  const v1 = layout.v1;
  if (v1 !== null) {
    rows.push({
      id: 'api_config.v1_config',
      secret: 'v1_config',
      path: join(v1.dirs.shared, 'server_config_api.php'),
      meta: declared?.apiConfig.v1 ?? null,
      uid: uidOf(v1.user),
      gid: 0,
      mode: MODES.v1Config.mode,
      owner: `${v1.user}:root`,
      sample: template('sample.server_config_api.php', 'publication/server_api/v1/config_api/sample.server_config_api.php'),
      action: (sample: string, path: string, account: ApiAccountSource): InitAction => ({
        kind: 'v1_config',
        sample,
        path,
        owner: v1.user,
        transport: v1Transport(env),
        socket: facts.mariadb.socket,
        account,
      }),
    });
  }
  const { account, items: accountItems, after: afterAccount } = apiAccount(env, rows);
  out.push(...accountItems);
  for (const row of rows) {
    const title = `the ${row.secret === 'v2_env' ? 'v2' : 'v1'} database configuration`;
    const after = [...(row.secret === 'v1_config' ? ['provision.apply', 'api_config.v1_db_transport'] : ['provision.apply']), ...afterAccount];
    if (row.meta?.exists === true) {
      if (row.meta.uid === row.uid && row.meta.gid === row.gid && row.meta.mode === row.mode) {
        out.push(right(row.id, 'api_config', title, [`${row.path} exists (${row.owner} ${modeText(row.mode)}); it is never overwritten`]));
      } else if (row.uid !== null && row.gid !== null) {
        out.push(
          item(row.id, 'api_config', 'change', `fix the owner and mode of ${row.path}`, {
            facts: [`${row.path} is uid ${row.meta.uid} gid ${row.meta.gid} ${modeText(row.meta.mode)}, expected ${row.owner} ${modeText(row.mode)}; its content is kept`],
            commands: [`chown ${row.owner} ${row.path} && chmod ${modeText(row.mode)} ${row.path}`],
            action: { kind: 'path_meta', path: row.path, uid: row.uid, gid: row.gid, mode: row.mode },
            after,
          }),
        );
      } else {
        out.push(blocked(row.id, 'api_config', title, [`${row.path} has the wrong owner or mode and ${row.owner} does not resolve yet`], [`chown ${row.owner} ${row.path} && chmod ${modeText(row.mode)} ${row.path}`]));
      }
    } else if (row.sample === null && ctx.source !== null) {
      out.push(
        blocked(row.id, 'api_config', title, [`${row.path} is missing and the source carries no v1 sample (a kit built from a draft that serves v2 only)`], [
          'on the work host: bun run hostagent:pack -- --draft <a draft that serves v1>, then install that kit',
        ]),
      );
    } else if (row.sample === null) {
      out.push(blocked(row.id, 'api_config', title, [`${row.path} is missing and no template was kept`], ['re-run install.sh with --source']));
    } else {
      out.push(
        item(row.id, 'api_config', 'change', `write ${row.path}`, {
          facts: [...databaseFacts(env, row.secret, account), passwordFact(account, row.owner, row.mode)],
          action: row.action(row.sample, row.path, accountSource(account)),
          secret: row.secret,
          after,
        }),
      );
    }
  }
  return out;
}

/* ── 12-17. web.* ─────────────────────────────────────────────────────────────────── */

/**
 * The work system's own map beside the host map (types.ts InstallerMap): said, never acted on —
 * Dédalo's installer wrote it, includes it by name and puts it back at every rules refresh.
 */
function installerMapFact(map: InstallerMap): string {
  const kept = `the work system's own media map (${map.file}, loaded by ${map.include}, which Dédalo's installer wrote) is left exactly as it is`;
  if (map.hostMap === 'none') return `${kept}; until the first rules push it is the only media map nginx loads`;
  if (map.hostMap === 'same') return `${kept}; it and the host map are the same map, so nginx loading both changes nothing`;
  return `${kept}; it and the host map differ, and nginx uses the one it loads last: ${map.inEffect}`;
}

/**
 * A foreign nginx map (spec §4.3 item 14). GAP (types.ts MapDef is P1's, observe.ts P2's): the seed
 * transaction needs the file's sha, whether it holds only the maps, and whether its three blocks
 * pass parseNginxMap — read here when observe adds them; without the sha the item stays a
 * blocking manual decision (act could not prove the file unchanged).
 */
export interface ForeignMapFacts extends MapDef {
  readonly fileSha?: string;
  /** Who else could swap the file (observe siteFile): reported, never edited. */
  readonly fileTrust?: readonly string[];
  readonly standalone?: boolean;
  readonly parseProblem?: string | null;
  /** `<file>:<line>` of an include that names the map's file without a wildcard: the file stays, only its blocks go. */
  readonly namedBy?: string;
}

/**
 * The site's blocks grouped by FILE: the chosen vhost and its address-family twins (draft.ts
 * vhostTwins), the chosen vhost's file first.
 *
 * THE TRANSACTION CHOICE (spec §5.10): one item — one operator-file transaction (re-read under the
 * TOCTOU sha, backup, configtest, reload, rollback, web_txn.ts editOperatorFile) — per FILE, never
 * one per block and never one across files:
 * - twins in ONE file are ONE edit (vhost_reference `alsoLines`): two items on one file would each
 *   carry the sha discovery read, and the second would always meet "changed since shown".
 * - twins in different files are one item each, run in order. A failure rolls THAT file back and
 *   stops the run (act: the later items are not reached), so what can remain is the include in one
 *   family's block only — a configuration its configtest already passed, never a broken server —
 *   and the next run proposes the rest. One transaction across files would need a multi-file
 *   journal begin and resume (act.ts resumeOpen settles ONE file by its sha), a grammar that does
 *   not exist; it is not invented here for a state that is safe and converges.
 *
 * Each group's id is the sha8 of its LEAD row — the chosen vhost in its own file (the id a
 * one-block site always had), else that file's first twin — so ids are unique (sha8 hashes the realpath).
 */
function siteFiles(primary: Vhost, twins: readonly Vhost[]): { readonly lead: Vhost; readonly rows: readonly Vhost[] }[] {
  const groups = new Map<string, Vhost[]>();
  for (const row of [primary, ...twins]) groups.set(row.realpath, [...(groups.get(row.realpath) ?? []), row]);
  return [...groups.values()].map(rows => {
    const sorted = [...rows].sort((x, y) => x.line - y.line);
    return { lead: rows.includes(primary) ? primary : (sorted[0] as Vhost), rows: sorted };
  });
}

/**
 * web.nginx_manual_map.<sha8>: one file holding the old guide's hand-placed map. Moved into the
 * host map (nginx_map_seed) only onto a host that has none (RCY-262).
 */
function nginxHandMapItem(id: string, file: string, rows: readonly ForeignMapFacts[], hostMap: readonly string[]): ComparedItem {
  const variables = rows.map(row => `$${row.variable.replace(/^\$/, '')} (line ${row.line})`).join(', ');
  const first = rows[0] as ForeignMapFacts;
  const problem = rows.find(row => row.parseProblem)?.parseProblem ?? null;
  const title = `the hand-placed media map in ${file}`;
  const why = `${file} defines ${variables}: nginx would load this map and the host map together and use only the later one, so the two become one; and removing it before the host map is loaded leaves the media includes without their variables — so the switch is one transaction`;
  if (problem !== null) return blocked(id, 'web', title, [why, `it does not parse as the generated map: ${problem}`]);
  if (first.fileTrust !== undefined && first.fileTrust.length > 0) return blocked(id, 'web', title, [why, ...first.fileTrust, 'this file is reported, never edited'], [`remove the three map blocks from ${file} by hand, then re-run`]);
  if (first.fileSha === undefined) return blocked(id, 'web', title, [why, 'discovery did not hash the file, so init cannot prove it unchanged when it acts'], [`remove the three map blocks from ${file} by hand, then re-run`]);
  if (hostMap.length > 0) return blocked(id, 'web', title, [why, `the host map is already there (${hostMap.join(', ')}): init seeds it from a hand map only onto a host that has none — over it, the seed alone would replace what every instance contributes, and a rollback would remove a file that was not its own`], [`remove the three map blocks from ${file} by hand (the host map already defines them), reload nginx, then re-run`]);
  return item(id, 'web', 'decision', `move the media map from ${file} into the host map`, {
      facts: [why, first.standalone === true ? `${file} holds only those maps: it is removed (backed up)` : first.namedBy !== undefined ? `the three map blocks are removed from ${file} (backed up); the file itself stays: ${first.namedBy} includes it by name, and nginx refuses its configuration when a file named that way is missing` : `the three map blocks are removed from ${file} (backed up)`],
      commands: [`one configtest and reload under the host web lock; on failure ${file} is restored`],
      options: [
        actOnYourFile(
          'Move it',
          `in one step init takes the map out of ${file} (a backup is kept), loads the one it manages, tests nginx's configuration and reloads it. On any failure ${file} is put back exactly as it was`,
        ),
        byHand(
          'you take the map out of that file yourself and reload nginx. init does everything else now; run it again afterwards so it can check the result',
        ),
      ],
      defaultOption: 'act',
      action: { kind: 'nginx_map_seed', path: file, beforeSha: first.fileSha, standalone: first.standalone === true },
      operatorFile: true,
      after: ['provision.apply'],
    });
}

function webItems(env: Env): ComparedItem[] {
  const { facts, layout, decl } = env;
  if (decl === null || layout === null || layout.site === null) return [];
  const out: ComparedItem[] = [];
  const server = layout.web.server;
  const vhost = env.vhost;

  // web.modules (apache)
  if (server === 'apache') {
    const present = new Set(facts.web.modules.map(name => name.replace(/_module$/, '').replace(/^mod_/, '')));
    // proxy_fcgi is the v1 handler's (the web include's SetHandler proxy:unix:…): a v2-only instance needs none.
    const wanted = APACHE_MODULES.filter(name => env.v1 || name !== 'proxy_fcgi');
    const missing = wanted.filter(name => !present.has(name));
    if (missing.length === 0) out.push(right('web.modules', 'web', 'Apache modules', [`${wanted.join(', ')} are loaded`]));
    else if (facts.web.flavor !== 'el') {
      out.push(
        item('web.modules', 'web', 'change', `enable ${missing.join(', ')}`, {
          facts: ['a step of its own, before the site file is edited: the configuration is tested, then reloaded; if that test or reload fails the modules are disabled again. If a later step fails they stay enabled, and the end of the run prints the command that disables them'],
          commands: [`a2enmod -q ${missing.join(' ')}`],
          action: { kind: 'apache_modules', mods: missing },
          after: ['provision.apply'],
        }),
      );
    } else {
      const commands: string[] = [];
      const lines: string[] = [];
      for (const name of missing) {
        if (name === 'ssl') {
          commands.push('dnf install mod_ssl');
          continue;
        }
        const row = facts.web.modulesD.find(entry => entry.module === `${name}_module` && entry.commented);
        if (row !== undefined) lines.push(`${row.file}:${row.line} has LoadModule ${name}_module commented out: uncomment it`);
        else if (!commands.includes('dnf reinstall httpd')) commands.push('dnf reinstall httpd');
      }
      out.push(blocked('web.modules', 'web', 'Apache modules', [`missing: ${missing.join(', ')}; init never edits conf.modules.d`, ...lines], commands));
    }
  }

  const groups = vhost === null ? [] : siteFiles(vhost, env.vhostTwins);

  // web.manual_lines.<sha8>: one item per file of the site (the guide's lines may sit in every block)
  // — unless the same file also needs the include: one file is ONE transaction (web.vhost below).
  const manualIds: string[] = [];
  const mergedManual = new Map<string, readonly { readonly line: number; readonly text: string }[]>();
  for (const { lead, rows } of groups) {
    // As shown: a hand-written line may hold a credential under any name (RDA-1551, ./operator_lines).
    const manualLines = shownOperatorLines(rows.flatMap(row => row.manualLines).sort((x, y) => x.line - y.line), server);
    if (manualLines.length === 0) continue;
    if (lead.fileTrust.length === 0 && rows.some(row => !row.ourReference)) {
      mergedManual.set(lead.realpath, manualLines);
      continue;
    }
    const id = `web.manual_lines.${vhostSha8(lead)}`;
    manualIds.push(id);
    out.push(
      lead.fileTrust.length > 0
        ? blocked(id, 'web', `hand-written Dédalo lines in ${lead.realpath}`, [...lead.fileTrust, 'this file is reported, never edited'], manualLines.map(row => `remove line ${row.line}: ${operatorText(row.text)}`))
        : item(id, 'web', 'decision', `remove the hand-written Dédalo lines from ${lead.realpath}`, {
            facts: [`${plural(manualLines.length, 'line')} from the manual guide; the provisioned include replaces them`],
            diff: { path: lead.realpath, unified: lineEditDiff(lead.realpath, { removed: manualLines }) },
              options: [
                actOnYourFile(
                  'Remove them',
                  `init removes those lines from ${lead.realpath} (the change is shown above), keeps a backup, tests the web server's configuration and reloads it. If the test fails the file is put back exactly as it was`,
                ),
                byHand(
                  'you remove the lines yourself and reload the web server. init does everything else now; run it again afterwards so it can check the result',
                ),
              ],
            defaultOption: 'act',
            action: { kind: 'vhost_manual_removal', path: lead.realpath, beforeSha: lead.fileSha, server, edit: 'remove_manual', lines: manualLines.map(row => row.line) },
            operatorFile: true,
            after: ['provision.apply', 'web.modules'],
          }),
    );
  }

  // web.nginx_manual_map.<sha8> (nginx, the host map provisioned)
  const mapIds: string[] = [];
  if (server === 'nginx' && layout.web.nginxMap === 'conf_d') {
    const files = new Map<string, ForeignMapFacts[]>();
    for (const row of facts.web.foreignMaps as readonly ForeignMapFacts[]) {
      if (row.file === layout.host.nginxMapInclude || row.file.startsWith(`${layout.host.nginxMapDir}/`)) continue;
      files.set(row.file, [...(files.get(row.file) ?? []), row]);
    }
    for (const [file, rows] of files) {
      const id = `web.nginx_manual_map.${sha8(file)}`;
      mapIds.push(id);
      out.push(nginxHandMapItem(id, file, rows, env.declared?.hostShared.hostMap ?? []));
    }
  }

  // web.vhost.<sha8>: one item per file of the site (siteFiles: the transaction choice).
  const twinned = groups.length > 1 || (groups[0]?.rows.length ?? 0) > 1;
  for (const { lead, rows } of groups) {
    const id = `web.vhost.${vhostSha8(lead)}`;
    const includePath = join(layout.instanceDir, `web.${server}.conf`);
    const lines =
      server === 'apache'
        ? [referenceComment(decl.instance), `IncludeOptional ${includePath}`]
        : [referenceComment(decl.instance), `include ${join(layout.instanceDir, 'web.nginx.con')}[f];`];
    const where = (row: Vhost) => `${row.realpath}:${row.line} (${row.serverName}, port ${row.port}${row.addresses.length > 0 ? ` on ${row.addresses.join(', ')}` : ''})`;
    const pending = rows.filter(row => !row.ourReference).sort((x, y) => x.line - y.line);
    const twinFact = twinned
      ? [`${[vhost, ...env.vhostTwins].filter((row): row is Vhost => row !== null).map(where).join(' and ')} serve one site on two address families: each block gets the include, one configtest-and-rollback transaction per file`]
      : [];
    if (pending.length === 0) out.push(right(id, 'web', 'the vhost includes the instance', rows.map(row => `${where(row)} holds the reference`)));
    else if (lead.fileTrust.length > 0) out.push(blocked(id, 'web', `the vhost ${lead.realpath}`, [...lead.fileTrust, 'this file is reported, never edited', ...twinFact], lines));
    else {
      const [first, ...also] = pending as [Vhost, ...Vhost[]];
      const opener = server === 'apache' ? '<VirtualHost>' : 'server {';
      // The guide's hand-written lines this file also holds: removed in the SAME edit (one file,
      // one beforeSha, one transaction — a second item would always meet "changed since shown").
      const removedLines = mergedManual.get(lead.realpath) ?? [];
      const alsoRemoved = removedLines.length > 0 ? ` and removes the ${plural(removedLines.length, 'hand-written line')} shown above` : '';
      out.push(
        item(id, 'web', 'decision', `add the instance's include to ${lead.realpath}`, {
          facts: [
            ...pending.map(row => `${where(row)}: two lines after the ${opener} line; a removed instance never breaks the server (zero-match include)`),
            ...(removedLines.length > 0
              ? [`${plural(removedLines.length, 'line')} from the manual guide are removed in the same edit: the provisioned include replaces them`]
              : []),
            ...twinFact,
          ],
          commands: lines,
          diff: {
            path: lead.realpath,
            unified: lineEditDiff(lead.realpath, {
              ...(removedLines.length > 0 ? { removed: removedLines } : {}),
              inserted: pending.map(row => ({ after: row.line, lines })),
            }),
          },
          options: [
            actOnYourFile(
              'Add the two lines',
              `init adds the two lines shown above to ${lead.realpath}${alsoRemoved}, keeps a backup, tests the web server's configuration and reloads it. If the test fails the file is put back exactly as it was`,
            ),
            byHand(
              `you make the change yourself (it is shown above)${removedLines.length > 0 ? ', removing those lines too' : ''} and reload the web server. init does everything else now; run it again afterwards so it can check the result`,
            ),
          ],
          defaultOption: 'act',
          action: {
            kind: 'vhost_reference',
            path: lead.realpath,
            beforeSha: lead.fileSha,
            server,
            edit: 'reference',
            line: first.line,
            ...(also.length > 0 ? { alsoLines: also.map(row => row.line) } : {}),
            ...(removedLines.length > 0 ? { removeLines: removedLines.map(row => row.line) } : {}),
          },
          operatorFile: true,
          after: ['provision.apply', 'web.modules', ...manualIds, ...mapIds],
        }),
      );
    }
  }

  // web.nginx_map (Q1)
  if (server === 'nginx') {
    const shared = 'one map serves every instance on this host; the panel\'s apply_rules pushes it';
    if (layout.web.nginxMap === 'conf_d') out.push(right('web.nginx_map', 'web', 'the host-wide nginx media map', [`provisioned as ${layout.host.nginxMapInclude}; ${shared}`, ...facts.web.installerMaps.map(installerMapFact)]));
    else if (facts.web.confDInHttp === false) {
      out.push(
        item('web.nginx_map', 'web', 'decision', 'the host-wide nginx media map', {
          facts: ['conf.d is not included inside http{}: put the one line there, then re-run (init never edits nginx.conf)', shared],
          commands: [`include ${layout.host.nginxMapInclude};`],
          options: [
            byHand(
              'you add the one line shown to nginx.conf, inside http { }, and run init again. Until then the shared media map is not loaded',
              "I'll add the line",
            ),
            leaveIt(
              'nothing is changed: nginx does not load the shared media map, so media rules applied from the Dédalo panel do not reach this server until it does',
            ),
          ],
          defaultOption: 'manual',
          optional: true,
        }),
      );
    } else
      out.push(
        right('web.nginx_map', 'web', 'the host-wide nginx media map', [
          "the declaration sets the nginx map to 'none': the map you placed by hand stays yours",
        ]),
      );
  }

  // web.logs (home layout; owner decision 1(c)): OUTSIDE the home, in the distribution's log
  // directory, one per site (layout.ts webLogBase). provision apply creates it root's and renders
  // its rotation (render/logrotate.ts); init never edits the vhost's log destinations.
  if (env.homeLayout && vhost !== null) {
    const logsDir = layout.site.webLogsDir;
    // Every block of the site logs somewhere: the twins' logs are judged with the chosen vhost's.
    // "Right" is ROTATED, not merely inside the directory: the stanza globs `<dir>/*.log` one level
    // (render/logrotate.ts rotatedWebLog), so Apache's own `error_log` there grows unrotated.
    // …or rotated by the web server package's OWN rotation, as that file says today (parse/logrotate.ts):
    // a stock vhost logs `/var/log/apache2/<domain>_error.log`, which `/var/log/apache2/*.log` covers.
    // Asking to move those was a question on a false premise, on every run (C6, every OS; C7 on
    // Debian and Ubuntu, whose stock vhost spells it `${APACHE_LOG_DIR}/…`: observe resolves it now).
    const distribution = facts.web.logRotation ?? null;
    const { logOf, notFiles, logs, inSiteDir, byDistribution, unrotated, elsewhere } = judgeSiteLogs(logsDir, [vhost, ...env.vhostTwins], distribution);
    const inHome = unrotated.filter(file => file === layout.site?.home || file.startsWith(`${layout.site?.home}/`));
    const sandboxed = facts.web.unitSandbox !== null && facts.web.unitSandbox.protectHome !== 'no' && facts.web.unitSandbox.protectHome !== '';
    // Only a sandboxed unit with a log under the home cannot run: that alone is required (MANUAL
    // only, blocking). Everything else is a recommendation the operator may skip — and a skippable
    // item is OPTIONAL, or `skip` drops init.keep_ref and refuses the whole run (measured, a Debian
    // site with its vhost logs under the home, 2026-11-28).
    const required = inHome.length > 0 && sandboxed;
    const targets = webLogTargets(logsDir, logs, unrotated);
    out.push(
      unrotated.length === 0
        ? right('web.logs', 'web', 'the site logs', [
            ...(inSiteDir.length > 0 ? [`the vhost logs into ${logsDir}`] : []),
            ...[...byDistribution].map(([file, pattern]) => `${file}: rotated by the distribution's own ${distribution?.file} (${pattern}); it stays where it is`),
            ...notFiles.map(file => `${file}: not a file — the operator's own handling`),
            ...(logs.length === 0 ? ['the vhost names no log file of its own: the site logs with the web server, where its own rotation applies'] : []),
            elsewhere
              ? `no log directory or rotation of this site's own is provisioned: nothing of the site would be written there (site.web_logs is 'elsewhere' in the declaration)`
              : `${layout.logrotatePath} rotates ${logsDir}/*${WEB_LOG_SUFFIX} (the distribution's own rotation reads one level only)`,
          ])
        : item('web.logs', 'web', 'decision', `move the vhost logs to ${logsDir}`, {
            facts: [
              `${logsDir}: root's, created by provision apply; ${layout.logrotatePath} rotates ${logsDir}/*${WEB_LOG_SUFFIX} only; init never edits log destinations`,
              ...unrotated.map(file => `${(logOf.get(file) ?? vhost).realpath}: ${file}${unrotatedReason(logsDir, file)}`),
              ...notFiles.map(file => `${file}: not a file — the operator's own handling, left as it is`),
              ...(inHome.length > 0
                ? [
                    sandboxed
                      ? `${facts.web.unit ?? 'the web server'} runs with ProtectHome=: a log under the home passes the configtest, then the unit cannot start`
                      : 'a log under the home is a file root opens in a directory the site account controls (it can replace it with a link); moving it is recommended, not required: left where it is, the web server still runs',
                  ]
                : []),
            ],
            commands: unrotated.map(file => `${file} → ${targets.get(file)}`),
            options: required
              ? [BY_HAND_ONLY_STOP]
              : [
                  byHand(
                    'you change the log paths in the vhost to the ones shown (init never edits them) and reload the web server. init goes on with the install meanwhile',
                    "I'll move them",
                  ),
                  leaveIt(
                    'nothing is changed: the site keeps logging where it does now, and those files are not covered by the rotation this install sets up',
                    'Leave the logs where they are',
                  ),
                ],
            defaultOption: inHome.length > 0 ? 'manual' : 'skip',
            optional: !required,
            blocking: required,
            after: ['provision.apply'],
          }),
    );
  }
  return out;
}

/** Why a log inside the site directory is not rotated ('' for one outside it: the move says why). */
function unrotatedReason(logsDir: string, file: string): string {
  if (isUnresolvedLog(file)) return ' — where this leads is not known: it holds a variable init could not resolve (not in /etc/apache2/envvars, nor a Define), so init cannot tell whether it is rotated';
  const path = posix.normalize(file);
  if (!path.startsWith(`${posix.normalize(logsDir)}/`)) return '';
  if (posix.dirname(path) !== posix.normalize(logsDir)) return ' — not rotated: the rotation reads the directory itself, not one below it';
  return ` — not rotated: the rotation matches *${WEB_LOG_SUFFIX} names that do not start with a dot`;
}

/**
 * Where each unrotated log goes: `<logsDir>/<name the stanza rotates>` (render/logrotate.ts
 * rotatedWebLogName), never onto a log the site already writes there nor onto another moved log's
 * target — two logs never merge into one file (`-2`, `-3`… before the suffix).
 */
function webLogTargets(logsDir: string, logs: readonly string[], unrotated: readonly string[]): Map<string, string> {
  const taken = new Set(logs.filter(file => !unrotated.includes(file)));
  const out = new Map<string, string>();
  for (const file of unrotated) {
    const name = rotatedWebLogName(basename(file));
    const stem = name.slice(0, -WEB_LOG_SUFFIX.length);
    let target = join(logsDir, name);
    for (let n = 2; taken.has(target); n++) target = join(logsDir, `${stem}-${n}${WEB_LOG_SUFFIX}`);
    taken.add(target);
    out.set(file, target);
  }
  return out;
}

/* ── 18-20. verify.agent, pair.*, init.keep_ref ───────────────────────────────────── */

function tailItems(env: Env, earlier: readonly ComparedItem[]): ComparedItem[] {
  const { layout, ctx, facts } = env;
  if (layout === null) return [];
  const out: ComparedItem[] = [];
  const changes = earlier.some(row => row.list === 'change');
  out.push(
    item('verify.agent', 'verify', changes ? 'change' : 'right', 'the agent answers its health check', {
      facts: [`${layout.agentUnitName} active, then /health with this instance's fingerprint`],
      action: { kind: 'verify_agent' },
      after: ['provision.restart', 'api_config.v2_env', 'api_config.v1_config'],
    }),
  );
  const chosen = env.completion.workUnit?.unit;
  // The socket group this run creates counts as held: the pairing runs after it, never before.
  const planned = { work: facts.work, accounts: accountsAfterEngineGroup(facts.accounts, earlier) };
  const publicUrl = siteOrigin(layout, env.completion.vhost);
  const plan = pairPlan(layout, planned, ctx.args, { ...(chosen === undefined ? {} : { chosenUnit: chosen }), publicUrl });
  const pairing = pairItem(plan, layout);
  out.push(Object.freeze({ ...pairing, after: [...pairing.after, ...(planned.accounts === facts.accounts ? [] : ['account.engine_group'])] }) as ComparedItem);
  // keep_ref runs last, after every item a converged run needs — never after an OPTIONAL one: an
  // optional decision answered `skip` (web.logs's default, a stale pairing package kept) drops what
  // runs after it, and keep_ref is required, so the default answer refused the whole run (measured,
  // Ubuntu 24.04.5 two-machine drill, 2026-10-09: the stock vhost logs into ${APACHE_LOG_DIR}).
  const others = [...earlier, ...out].filter(row => !row.optional).map(row => row.id);
  if (ctx.source === null) out.push(right('init.keep_ref', 'init', 'templates for re-runs', ['no source given: the kept templates stay'], { after: others }));
  else {
    out.push(
      item('init.keep_ref', 'init', 'change', 'keep the templates for re-runs', {
        facts: [`root copies of install.sh (what every re-run runs), .bun-version, .bun-sha256 and ${env.v1 ? 'the two API samples' : "the v2 API's sample"}`],
        action: {
          kind: 'keep_ref',
          files: [
            // Root's own installer for every re-run (RCZ-053): the agent tree's copy is never run as root.
            join(ctx.source.dir, SOURCE_INSTALL_REL),
            join(ctx.source.dir, '.bun-version'),
            join(ctx.source.dir, '.bun-sha256'),
            join(ctx.source.dir, 'publication/server_api/v2/.env.example'),
            // The v1 sample only for an instance that serves v1 (a v2-only one keeps no PHP template).
            ...(env.v1 && ctx.source.v1Sample !== null ? [join(ctx.source.dir, 'publication/server_api/v1/config_api/sample.server_config_api.php')] : []),
          ],
        },
        after: others,
      }),
    );
  }
  return out;
}
