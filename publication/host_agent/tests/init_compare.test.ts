/**
 * init/compare.ts — the item list (spec §4, B2). ONE ROW PER §4.3 BRANCH: each row builds its
 * situation from literal facts (tests/fixtures/init_drafts.ts), runs the real completeDraft →
 * compare, and pins the branch's list, flags and options. Then the laws over every item every
 * row produced: fixed ids that round-trip through `--decide` (parseInitArgs), `after` naming only
 * earlier items, the --yes law (a hostWide or operatorFile item is never a plain change), vhost
 * edits as {path, beforeSha, edit}, the declaration body = canonicalDeclaration.
 */

import { describe, expect, test } from 'bun:test';
import { fapolicydRulesCover, judgeRuntimeDir, type RootOnlyRuntime, renderFapolicydRules } from '../src/provision/fapolicyd_rules';
import { stamp } from '../src/provision/hash';
import { answerFingerprint, withKeptAnswer } from '../src/provision/init/answers_kept';
import { parseInitArgs } from '../src/provision/init/args';
import type { ComparedItem } from '../src/provision/init/compare';
import {
  accountsAfterEngineGroup,
  compare,
  engineGroupNeed,
  ITEM_ID_FAMILIES,
  ITEM_IDS,
  isKnownItemId,
  shellWord,
  unknownAnswers,
} from '../src/provision/init/compare';
import {
  classifyDecision,
  TYPED_ACTION_KINDS,
  typedMarkProblems,
} from '../src/provision/init/decision_class';
import type { DraftDeclaration } from '../src/provision/init/draft';
import { completeDraft, vhostSha8 } from '../src/provision/init/draft';
import {
  assertExplained,
  assertNoSkipTrap,
  explainProblems,
  skipTrapChains,
} from '../src/provision/init/item_rules';
import { BY_HAND, WHY_KEYS, whyOf } from '../src/provision/init/item_text';
import { pairDeniedReason } from '../src/provision/init/pair';
import type { CompareCtx, DeclaredFacts, HostFacts, InitAction } from '../src/provision/init/types';
import { insertApacheReference, insertNginxReference } from '../src/provision/init/web_edit';
import type { HostDeclaration } from '../src/provision/layout';
import { HOME_ROOT_MODE } from '../src/provision/layout';
import type { HostState } from '../src/provision/plan';
import { canonicalDeclaration } from '../src/provision/schema';
import type { SelinuxModuleObserved } from '../src/provision/selinux_module';
import { renderSelinuxModule, SELINUX_MODULE_KIND } from '../src/provision/selinux_module';
import {
  appStreamFpm,
  args,
  bunLevels,
  compareCtx,
  DOMAIN,
  debianFpm,
  debianHost,
  declaredConverged,
  declaredFresh,
  draft,
  elHost,
  HOME,
  INSTANCE,
  PIN,
  remiFpm,
  stagedSource,
  v2Draft,
  vhost,
  withInstanceAccounts,
  workUnit,
} from './fixtures/init_drafts';
import { itemJargon, jargonIn } from './fixtures/init_jargon';

/* ── the harness ─────────────────────────────────────────────────────────────────────── */

interface Scn {
  readonly facts?: HostFacts;
  readonly draft?: DraftDeclaration;
  /** `null` = no second pass; a function receives the completion's layout. */
  readonly declared?: DeclaredFacts | null | ((layout: NonNullable<ReturnType<typeof completeDraft>['layout']>) => DeclaredFacts);
  readonly ctx?: Partial<CompareCtx>;
  readonly existing?: HostDeclaration | null;
  readonly answers?: Readonly<Record<string, string>>;
}

const ALL: ComparedItem[] = [];
/**
 * The item_text.ts WHY keys no scenario of this file reaches as a decision using the table's
 * sentence (shrink-only: a new scenario that reaches one removes it here). The pairing keys are
 * proved in tests/init_pair.test.ts.
 */
const UNPROVED_WHY: readonly string[] = ['account.v2_user', 'pair.package'];
/** A host whose MariaDB lets root in through its socket file as the administrator: its accounts (`user`, at 'localhost', or `user@host`) and its databases. */
function mariadbAdmin(accounts: readonly string[] = [], databases: readonly string[] = []): HostFacts {
  const rows = accounts.map(account => {
    const [user, host] = account.split('@') as [string, string | undefined];
    return { user, host: host === undefined ? 'localhost' : host === '?' ? null : host };
  });
  return { ...debianHost(), mariadb: { socket: '/run/mysqld/mysqld.sock', tcp3306: true, admin: { reachable: true, accounts: rows, databases } } };
}
/** Only API v2's configuration file is on the server (v1's is to be written). */
const V2_CONFIGURED: DeclaredFacts = { ...declaredFresh(), apiConfig: { v2: { exists: true, uid: 0, gid: 0, mode: 0o600 }, v1: null } };
/** What run.ts learned before comparing: an earlier refusal by MariaDB, the account another API's file holds. */
const known = (patch: Partial<NonNullable<CompareCtx['account']>>): Partial<CompareCtx> => ({ account: { refused: null, held: {}, ...patch } });
const REFUSED = 'MariaDB answered ERROR 1819 at line 2';
/** Every list compare returned, whole (the cross-item laws read a list, not a pile of items). */
const LISTS: ComparedItem[][] = [];

/** declaredFresh() whose observed host holds this policy module (selinux.v2_policy). */
function withModule(module: SelinuxModuleObserved): DeclaredFacts {
  return { ...declaredFresh(), hostState: { selinux: { module } } as unknown as HostState };
}

/** The campaign's finding (media_access.ts): blocked at the 0750 home above the shared media root. */
const MEDIA_BLOCKED = {
  root: '/home/dedalo/media',
  levels: [
    { path: '/home', need: 'search' as const },
    { path: '/home/dedalo', need: 'search' as const },
    { path: '/home/dedalo/media', need: 'list' as const },
  ],
  blocked: { path: '/home/dedalo', need: 'search' as const, uid: 1000, gid: 1000, mode: 0o750 },
  judgedBy: 'mode' as const,
  grant: [{ path: '/home/dedalo', need: 'search' as const }],
};

/** `facts` with no trace of a MariaDB (no socket file, nothing on 3306) and what systemd says of its unit. */
const noMariadb = (facts: HostFacts, server: 'absent' | 'stopped'): HostFacts => ({ ...facts, mariadb: { socket: null, tcp3306: false, admin: { reachable: false, reason: 'no_socket' }, server } });

/**
 * One refusal of the ancestor judge AS A RECORD (types.ts AncestorProblem). The sentence is this
 * file's own on purpose — not observe.ts's wording: compare keys on `dir`, and a row that forged the
 * producer's spelling would keep passing after the producer changed it.
 */
const judged = (dir: string, what = 'is not root\'s alone'): { dir: string; text: string } => ({ dir, text: `the judge on ${dir}: ${what}` });

function run(scn: Scn = {}) {
  const facts = scn.facts ?? debianHost();
  const answers = new Map(Object.entries(scn.answers ?? {}));
  const options = { existing: scn.existing ?? null, answers };
  let declared: DeclaredFacts | null;
  if (typeof scn.declared === 'function') {
    const first = completeDraft(scn.draft ?? draft(), facts, options);
    if (first.layout === null) throw new Error(`no layout: ${first.layoutError} ${JSON.stringify(first.unfilled)}`);
    declared = scn.declared(first.layout);
  } else declared = scn.declared === undefined ? declaredFresh() : scn.declared;
  const completion = completeDraft(scn.draft ?? draft(), facts, { ...options, declared });
  const items = compare(facts, completion, declared, compareCtx(scn.ctx));
  ALL.push(...items);
  LISTS.push(items);
  return { items, completion, get: (id: string) => items.find(row => row.id === id) };
}

const nginx = (patch: Partial<HostFacts['web']> = {}): HostFacts => {
  const base = debianHost();
  return {
    ...base,
    web: {
      ...base.web,
      candidates: ['nginx'],
      server: 'nginx',
      unit: 'nginx',
      configtestBin: '/usr/sbin/nginx',
      dumpBin: '/usr/sbin/nginx',
      version: '1.22.1',
      runUser: 'www-data',
      modules: [],
      confDInHttp: true,
      vhosts: [vhost({ file: '/etc/nginx/sites-enabled/example.org', realpath: '/etc/nginx/sites-available/example.org', fpmHandler: null })],
      ...patch,
    },
  };
};

/** `facts` whose group `name` has exactly these supplementary members (the group added when absent, gid 986). */
const withGroup = (facts: HostFacts, name: string, members: readonly string[]): HostFacts => ({
  ...facts,
  accounts: {
    users: facts.accounts.users,
    groups: [...facts.accounts.groups.filter(row => row.name !== name), { name, gid: facts.accounts.groups.find(row => row.name === name)?.gid ?? 986, members: [...members] }],
  },
});

const withSelinux = (facts: HostFacts, patch: Partial<HostFacts['selinux']>): HostFacts => ({ ...facts, selinux: { ...facts.selinux, ...patch } });
const booleans = (patch: Record<string, boolean>) => ({ ...elHost().selinux.booleans, ...patch });
const SANDBOX = { protectHome: 'no', protectSystem: 'no', inaccessible: [] as string[], readOnly: [] as string[], tmpfs: [] as string[] };

/** A host where everything already converged (the second run of spec §9 init_run case 1). */
function converged(facts = withInstanceAccounts(debianHost()), extra: Partial<DeclaredFacts> = {}): Scn {
  const first = completeDraft(draft(), facts);
  if (first.declaration === null || first.layout === null) throw new Error('fixture does not complete');
  const settled = {
    ...facts,
    web: { ...facts.web, vhosts: facts.web.vhosts.map(row => ({ ...row, ourReference: true })) },
    work: [workUnit({ fragmentPending: false })],
  };
  return {
    facts: settled,
    draft: first.declaration,
    existing: first.declaration,
    declared: declaredConverged(first.layout, extra),
    ctx: { source: null, bunArchive: null, args: args({ draft: null, source: null, sourceDigestConfirmed: null, bunArchive: null }) },
  };
}

/* ── one row per §4.3 branch ─────────────────────────────────────────────────────────── */

interface Expect {
  readonly list?: ComparedItem['list'];
  readonly blocking?: boolean;
  readonly hostWide?: boolean;
  readonly operatorFile?: boolean;
  readonly optional?: boolean;
  readonly options?: readonly string[];
  readonly defaultOption?: string;
  readonly fact?: RegExp;
  readonly command?: RegExp;
  /** No command of the row matches. */
  readonly noCommand?: RegExp;
  readonly action?: InitAction['kind'] | null;
  readonly after?: readonly string[];
  readonly absent?: true;
}

/** /opt/dedalo/bun judged on a host where it is root's alone (what a rule file already written names). */
const ROOT_RUNTIME = ((): RootOnlyRuntime => {
  const verdict = judgeRuntimeDir('/opt/dedalo/bun', () => ({ type: 'dir', uid: 0, mode: 0o755 }));
  if (!verdict.ok) throw new Error(verdict.reason);
  return verdict.runtime;
})();
/** fapolicyd installed and running, allow_filesystem_mark = 1 (the one key init judges). */
const FAPOLICYD: HostFacts['fapolicyd'] = { active: true, installed: true, conf: { trust: ['rpmdb', 'file'], integrity: 'sha256', filesystemMark: true } };

/** EL 10: the EL 9 facts on the EL 10 row (no dnf modules; AppStream PHP 8.3). */
function el10Host(): HostFacts {
  const el = elHost();
  const support = el.os.support as NonNullable<HostFacts['os']['support']>;
  return { ...el, os: { ...el.os, versionId: '10.2', support: { ...support, version: '10', dnfModules: false, appStreamPhp: '8.3' } }, fpm: [appStreamFpm('8.3')] };
}

const ROWS: readonly (readonly [string, () => Scn, string, Expect])[] = [
  // host.os
  ['os supported', () => ({}), 'host.os', { list: 'right' }],
  ['os ubuntu 22.04', () => ({ facts: { ...debianHost(), os: { ...debianHost().os, id: 'ubuntu', versionId: '22.04', supported: false, support: null } } }), 'host.os', { list: 'decision', blocking: true, fact: /polkit 0\.105/ }],
  ['os el 10', () => ({ facts: el10Host() }), 'host.os', { list: 'right', fact: /rocky 10\.2: supported/ }],
  ['os el 8', () => ({ facts: { ...elHost(), os: { ...elHost().os, id: 'rocky', versionId: '8.10', supported: false, support: null } } }), 'host.os', { blocking: true, fact: /EL 8 \(systemd 239, kernel 4\.18\).*upgrade to RHEL, Rocky or Alma 9 or 10/ }],
  ['os centos stream', () => ({ facts: { ...elHost(), os: { ...elHost().os, id: 'centos', versionId: '10', supported: false, support: null } } }), 'host.os', { blocking: true, fact: /is not supported \(RHEL, Rocky and Alma 9 and 10 are\)/ }],
  ['os other', () => ({ facts: { ...debianHost(), os: { ...debianHost().os, id: 'arch', versionId: 'rolling', family: 'other', supported: false, support: null } } }), 'host.os', { blocking: true, fact: /not supported \(Debian 12\/13, Ubuntu 24\.04\/26\.04, RHEL\/Rocky\/Alma 9 and 10\)/ }],
  // host.panel
  ['no panel', () => ({}), 'host.panel', { list: 'right' }],
  ['panel', () => ({ facts: { ...debianHost(), panel: 'plesk' } }), 'host.panel', { blocking: true, options: ['manual'], fact: /plesk/ }],
  // host.systemd
  ['systemd full', () => ({}), 'host.systemd', { list: 'right', fact: /≥ 249/ }],
  ['systemd below the floor (EL 8 239)', () => ({ facts: { ...debianHost(), systemd: 239 } }), 'host.systemd', { blocking: true, fact: /systemd 239: below 249/ }],
  ['systemd too old', () => ({ facts: { ...debianHost(), systemd: 237 } }), 'host.systemd', { blocking: true }],
  ['systemd unknown', () => ({ facts: { ...debianHost(), systemd: null } }), 'host.systemd', { blocking: true }],
  // host.polkit
  ['polkit missing debian', () => ({ facts: { ...debianHost(), polkit: { version: null, state: 'not_activatable' } } }), 'host.polkit', { blocking: true, command: /^apt install polkitd$/ }],
  // host.mariadb (C7 S3 F5): a MariaDB this server does not have is a prerequisite, said before any question.
  ['mariadb not installed, debian', () => ({ facts: noMariadb(debianHost(), 'absent') }), 'host.mariadb', { list: 'decision', blocking: true, optional: false, options: ['manual', 'elsewhere'], defaultOption: 'manual', action: null, command: /^apt install mariadb-server$/, fact: /^MariaDB is not installed on this server: no socket file, nothing listening on port 3306, and systemd knows no unit of a MariaDB or MySQL server \(mariadb\.service, mysql\.service, mysqld\.service, or an instance of one\)\na MariaDB that is reachable elsewhere instead \(another machine, a container, a socket file or a port of its own\): run init again with --decide host\.mariadb=elsewhere, and it asks where — its socket file, or its host and port\. The answer is remembered$/ }],
  ['mariadb not installed, el', () => ({ facts: noMariadb(elHost(), 'absent') }), 'host.mariadb', { blocking: true, command: /^dnf install mariadb-server$/ }],
  ['mariadb installed, not running', () => ({ facts: noMariadb(debianHost(), 'stopped') }), 'host.mariadb', { blocking: true, command: /^systemctl enable --now mariadb$/, fact: /^MariaDB is installed on this server \(mariadb\.service\) but is not running/ }],
  // Review febefad040 F8: the unit that is there and stopped is the one named and started, whatever its name.
  ['mariadb installed under another unit name, not running', () => ({ facts: { ...noMariadb(elHost(), 'stopped'), mariadb: { ...noMariadb(elHost(), 'stopped').mariadb, serverUnit: 'mysqld' } } }), 'host.mariadb', { blocking: true, command: /^systemctl enable --now mysqld$/, fact: /^MariaDB is installed on this server \(mysqld\.service\) but is not running/ }],
  ['mariadb elsewhere, as answered: a fact, no stop', () => ({ facts: noMariadb(debianHost(), 'absent'), answers: { 'host.mariadb': 'elsewhere' } }), 'host.mariadb', { list: 'right', fact: /^MariaDB is reachable elsewhere, as you said \(another machine, a container, or a socket file or port of its own\): init asks where it is and the account of the public APIs\. To take it back: --decide host\.mariadb=manual$/ }],
  ['mariadb found (a socket file): no item', () => ({}), 'host.mariadb', { absent: true }],
  ['mariadb: systemd does not tell (no socket, no port): no item — never guessed', () => ({ facts: { ...debianHost(), mariadb: { socket: null, tcp3306: false, admin: { reachable: false, reason: 'no_socket' } } } }), 'host.mariadb', { absent: true }],
  ['mariadb not installed, v2 already configured, v2 only: nothing this run writes needs it', () => ({ facts: noMariadb(debianHost(), 'absent'), declared: V2_CONFIGURED, draft: v2Draft() }), 'host.mariadb', { absent: true }],
  ['mariadb not installed, v2 configured, v1 still to write: needed', () => ({ facts: noMariadb(debianHost(), 'absent'), declared: V2_CONFIGURED }), 'host.mariadb', { blocking: true }],
  ['mariadb not installed, v2 configured, v1 over the network as decided: not needed here', () => ({ facts: noMariadb(debianHost(), 'absent'), declared: V2_CONFIGURED, answers: { 'api_config.v1_db_transport': 'tcp' } }), 'host.mariadb', { absent: true }],
  ['mariadb not installed, nothing configured, v1 over the network: v2 still needs it', () => ({ facts: noMariadb(debianHost(), 'absent'), answers: { 'api_config.v1_db_transport': 'tcp' } }), 'host.mariadb', { blocking: true }],
  ['polkit missing el', () => ({ facts: { ...elHost(), polkit: { version: null, state: 'not_activatable' } } }), 'host.polkit', { blocking: true, command: /^dnf install polkit$/ }],
  ['polkit 0.105', () => ({ facts: { ...debianHost(), polkit: { version: 105, state: 'running' } } }), 'host.polkit', { blocking: true, fact: /0\.105/ }],
  // D-Bus-activated: an idle host's polkit is not running, and that is right (the drill's Debian 13 / Ubuntu 26.04 case).
  ['polkit activatable', () => ({ facts: { ...debianHost(), polkit: { version: 126, state: 'activatable' } } }), 'host.polkit', { list: 'right', fact: /started on demand by the system bus/ }],
  ['polkit masked', () => ({ facts: { ...debianHost(), polkit: { version: 126, state: 'masked' } } }), 'host.polkit', { blocking: true, command: /^systemctl unmask polkit\.service$/ }],
  ['polkit not activatable', () => ({ facts: { ...debianHost(), polkit: { version: 122, state: 'not_activatable' } } }), 'host.polkit', { blocking: true, fact: /system bus cannot start it/, command: /^apt reinstall polkitd$/ }],
  ['polkit right', () => ({}), 'host.polkit', { list: 'right' }],
  // SEC7-042/044: the agent holds no sudo grant, so no state of the host's sudo may stop or advise an install.
  ['sudo absent', () => ({ facts: { ...debianHost(), sudo: { present: false, includedir: false, flavor: 'sudo', policyFile: '/etc/sudoers', skipped: [] } } }), 'host.sudo', { absent: true }],
  ['sudo no includedir', () => ({ facts: { ...debianHost(), sudo: { present: true, includedir: false, flavor: 'sudo', policyFile: '/etc/sudoers', skipped: [] } } }), 'host.sudo', { absent: true }],
  ['sudo-rs no includedir', () => ({ facts: { ...debianHost(), sudo: { present: true, includedir: false, flavor: 'sudo-rs', policyFile: '/etc/sudoers-rs', skipped: [] } } }), 'host.sudo', { absent: true }],
  ['sudo-rs right', () => ({ facts: { ...debianHost(), sudo: { present: true, includedir: true, flavor: 'sudo-rs', policyFile: '/etc/sudoers-rs', skipped: [] } } }), 'host.sudo', { absent: true }],
  ['sudo skipped include', () => ({ facts: { ...debianHost(), sudo: { present: true, includedir: false, flavor: 'sudo', policyFile: '/etc/sudoers', skipped: ['/etc/sudoers.local: mode 0666 is group- or world-writable — sudo does not read it'] } } }), 'host.sudo', { absent: true }],
  ['sudo right', () => ({}), 'host.sudo', { absent: true }],
  // host.web
  ['web none', () => ({ facts: { ...debianHost(), web: { ...debianHost().web, candidates: [] } } }), 'host.web', { blocking: true }],
  ['web both', () => ({ facts: nginx({ candidates: ['apache', 'nginx'] }) }), 'host.web', { list: 'decision', options: ['apache', 'nginx'], defaultOption: 'nginx', blocking: false }],
  ['web one', () => ({}), 'host.web', { list: 'right' }],
  // host.php_mode
  ['php mode debian mod_php', () => ({ facts: { ...debianHost(), web: { ...debianHost().web, phpModule: true } } }), 'host.php_mode', { list: 'right', fact: /alongside mod_php/ }],
  ['php mode el php.conf', () => ({ facts: elHost() }), 'host.php_mode', { list: 'right', fact: /inside <If>/ }],
  ['php mode el prefork', () => ({ facts: { ...elHost(), web: { ...elHost().web, phpModuleOnly: true, globalPhpHandler: null } } }), 'host.php_mode', { list: 'right', fact: /prefork/ }],
  ['php mode none', () => ({}), 'host.php_mode', { list: 'right', fact: /no server-wide PHP handler/ }],
  ['php mode nginx: absent', () => ({ facts: nginx() }), 'host.php_mode', { absent: true }],
  // host.fpm_install
  ['fpm none', () => ({ facts: { ...debianHost(), fpm: [] } }), 'host.fpm_install', { blocking: true, command: /php-fpm/ }],
  ['fpm only below the floor (el 9 AppStream 8.0: a module stream)', () => ({ facts: { ...elHost(), fpm: [appStreamFpm('8.0')] } }), 'host.fpm_install', { blocking: true, fact: /below the v1 floor/, command: /dnf module reset php && dnf module enable php:8\.1/ }],
  ['fpm only below the floor on el 10: no module stream', () => ({ facts: { ...el10Host(), fpm: [appStreamFpm('8.0')] } }), 'host.fpm_install', { blocking: true, command: /^dnf install php-fpm php-cli$/ }],
  ['fpm declared el missing (el 9: module stream)', () => ({ draft: draft({ site: { domain: DOMAIN, fpm: { flavor: 'el', version: '8.2' } } }), facts: elHost() }), 'host.fpm_install', { blocking: true, command: /^dnf module reset php && dnf module enable php:8\.2 && dnf install php-fpm php-cli$/ }],
  ['fpm none on el 9: the module stream (the default AppStream 8.0 is below the floor)', () => ({ facts: { ...elHost(), fpm: [] } }), 'host.fpm_install', { blocking: true, command: /^dnf module reset php && dnf module enable php:8\.1 && dnf install php-fpm php-cli$/ }],
  ['fpm none on el 10: AppStream (8.3, no module)', () => ({ facts: { ...el10Host(), fpm: [] } }), 'host.fpm_install', { blocking: true, command: /^dnf install php-fpm php-cli$/ }],
  ['fpm declared el missing (el 10: the AppStream version)', () => ({ draft: draft({ site: { domain: DOMAIN, fpm: { flavor: 'el', version: '8.3' } } }), facts: { ...el10Host(), fpm: [remiFpm('8.4')] } }), 'host.fpm_install', { blocking: true, command: /^dnf install php-fpm php-cli$/ }],
  // Measured RHEL 10.2: AppStream ships php8.4-fpm as an alternative to its default php-fpm 8.3 (same paths, flavor
  // 'el', Conflicts: php-fpm < 8.4), so over the installed 8.3 only `--allowerasing` installs it.
  ['fpm declared el missing (el 10: the alternative package over the installed default)', () => ({ draft: draft({ site: { domain: DOMAIN, fpm: { flavor: 'el', version: '8.4' } } }), facts: el10Host() }), 'host.fpm_install', { blocking: true, fact: /replaces the installed el PHP 8\.3/, command: /^dnf install --allowerasing php8\.4-fpm php8\.4-cli /}],
  ['fpm declared el missing (el 10: the alternative package, nothing to replace)', () => ({ draft: draft({ site: { domain: DOMAIN, fpm: { flavor: 'el', version: '8.4' } } }), facts: { ...el10Host(), fpm: [remiFpm('8.2')] } }), 'host.fpm_install', { blocking: true, fact: /alternative package php8\.4-fpm \(the same paths, flavor 'el'\)/, command: /^dnf install php8\.4-fpm php8\.4-cli /}],
  ['fpm declared el missing (el 10: Remi stays an alternative)', () => ({ draft: draft({ site: { domain: DOMAIN, fpm: { flavor: 'el', version: '8.4' } } }), facts: el10Host() }), 'host.fpm_install', { blocking: true, command: /^dnf install php84-php-fpm php84-php-cli .*"flavor": "remi"/ }],
  ['fpm declared missing', () => ({ draft: draft({ site: { domain: DOMAIN, fpm: { flavor: 'debian', version: '8.4' } } }) }), 'host.fpm_install', { blocking: true, command: /apt install php8\.4-fpm/ }],
  ['fpm right, below-floor listed', () => ({ facts: elHost() }), 'host.fpm_install', { list: 'right', fact: /el PHP 8\.0 .*below the v1 floor/ }],
  ['fpm without a site: absent', () => ({ draft: draft({ site: undefined }) }), 'host.fpm_install', { absent: true }],
  // host.web_version
  ['nginx too old', () => ({ facts: nginx({ version: '1.12.2' }) }), 'host.web_version', { blocking: true, fact: /below 1\.14/ }],
  ['nginx too old el', () => ({ facts: { ...nginx({ version: '1.12.2' }), os: elHost().os } }), 'host.web_version', { blocking: true, command: /dnf module reset nginx/ }],
  ['nginx too old el 10', () => ({ facts: { ...nginx({ version: '1.12.2' }), os: el10Host().os } }), 'host.web_version', { blocking: true, command: /^dnf upgrade nginx$/ }],
  ['web version unread', () => ({ facts: { ...debianHost(), web: { ...debianHost().web, version: null } } }), 'host.web_version', { blocking: true }],
  ['web version right', () => ({}), 'host.web_version', { list: 'right' }],
  // host.kernel
  ['kernel right', () => ({}), 'host.kernel', { list: 'right' }],
  ['kernel below the floor', () => ({ facts: { ...elHost(), kernel: { release: '4.18.0-553.el8_10.x86_64', meetsFloor: false } } }), 'host.kernel', { blocking: true, fact: /below Bun's documented floor 5\.1/ }],
  // host.noexec
  ['noexec /opt under system', () => ({ draft: draft({ layout: 'system' }), facts: { ...debianHost(), mounts: [...debianHost().mounts, { mountPoint: '/opt', fsType: 'ext4', readOnly: false, noexec: true, seclabel: false, context: null }] } }), 'host.noexec', { blocking: true, fact: /noexec/, command: /findmnt -T/ }],
  [
    'noexec INIT_BASE',
    () => ({
      facts: {
        ...debianHost(),
        mounts: [
          ...debianHost().mounts,
          {
            mountPoint: '/var',
            fsType: 'ext4',
            readOnly: false,
            noexec: true,
            seclabel: false,
            context: null,
          },
        ],
      },
    }),
    'host.noexec',
    { blocking: true, fact: /init's own directory \/var\/lib/ },
  ],
  ['noexec home under home layout: a layout reason, not this item', () => ({ draft: draft({ layout: 'home' }), facts: { ...debianHost(), mounts: [...debianHost().mounts, { mountPoint: '/home', fsType: 'ext4', readOnly: false, noexec: true, seclabel: false, context: null }] } }), 'host.noexec', { list: 'right' }],
  ['noexec home → layout system/manual', () => ({ facts: { ...debianHost(), mounts: [...debianHost().mounts, { mountPoint: '/home', fsType: 'ext4', readOnly: false, noexec: true, seclabel: false, context: null }] } }), 'declaration.layout', { list: 'decision', blocking: true, options: ['system', 'manual'] }],
  // host.fapolicyd (C7 campaign 2026-11-30): AUTOMATIC — provision apply writes the instance's rule
  // file (by directory, no trust entry) and loads it; init asks nothing about it.
  ['fapolicyd not installed', () => ({}), 'host.fapolicyd', { list: 'right', fact: /fapolicyd is not installed/ }],
  ['fapolicyd installed: nothing by hand — the instance rule file, by directory, nothing in the trust database', () => ({ facts: { ...elHost(), fapolicyd: FAPOLICYD } }), 'host.fapolicyd', { list: 'right', fact: /nothing to run by hand: provision apply writes \/etc\/fapolicyd\/rules\.d\/40-dedalo-pubhost-demo\.rules .* by directory .* no file is added to fapolicyd's trust database/ }],
  // The trust backends and the integrity mode decide nothing for Dédalo any more (C7 S4): neither is asked, whatever they are.
  ['fapolicyd without the file backend, integrity none: still right, nothing asked', () => ({ facts: { ...elHost(), fapolicyd: { ...FAPOLICYD, conf: { trust: ['rpmdb'], integrity: 'none', filesystemMark: false } } } }), 'host.fapolicyd', { list: 'right', fact: /nothing to run by hand/ }],
  ['the retired integrity question is never emitted', () => ({ facts: { ...elHost(), fapolicyd: { ...FAPOLICYD, conf: { trust: ['rpmdb', 'file'], integrity: 'none', filesystemMark: false } } } }), 'host.fapolicyd_integrity' as never, { absent: true }],
  ['fapolicyd installed but stopped: still automatic', () => ({ facts: { ...elHost(), fapolicyd: { ...FAPOLICYD, active: false } } }), 'host.fapolicyd', { list: 'right', fact: /not running/ }],
  ['fapolicyd.conf unreadable: said as a fact, not a stop (only allow_filesystem_mark was read from it)', () => ({ facts: { ...elHost(), fapolicyd: { ...FAPOLICYD, conf: null } } }), 'host.fapolicyd', { list: 'right', fact: /could not be read: allow_filesystem_mark is not judged/ }],
  ['fapolicyd.conf unreadable: no mounts item', () => ({ facts: { ...elHost(), fapolicyd: { ...FAPOLICYD, conf: null } } }), 'host.fapolicyd_mounts', { absent: true }],
  // host.fapolicyd_mounts (C6 campaign 2026-11-30, S4): 0 is RIGHT; 1 makes fapolicyd check the
  // sandboxed web server, which is then denied the untrusted .js it serves (403) — set it back.
  ['allow_filesystem_mark = 0 (the default): right — 1 is not recommended', () => ({ facts: { ...elHost(), fapolicyd: { ...FAPOLICYD, conf: { trust: ['rpmdb', 'file'], integrity: 'sha256', filesystemMark: false } } } }), 'host.fapolicyd_mounts', { list: 'right', fact: /answered 403 .* keep 0/ }],
  ['allow_filesystem_mark = 1: an optional host-wide warning recommending 0 — the web server is denied what it serves', () => ({ facts: { ...elHost(), fapolicyd: FAPOLICYD } }), 'host.fapolicyd_mounts', { list: 'decision', blocking: false, optional: true, hostWide: true, options: ['manual', 'skip'], defaultOption: 'manual', fact: /answered 403/, command: /allow_filesystem_mark = 0/ }],
  // host.fapolicyd_work (C6 S4): the pairing runs the work system's Bun as its account.
  ['work system here, no Dédalo rule for its Bun: the rule file to write, by directory, recommended by hand', () => ({ facts: { ...elHost(), fapolicyd: FAPOLICYD } }), 'host.fapolicyd_work', { list: 'decision', blocking: false, optional: true, hostWide: true, options: ['manual', 'skip'], defaultOption: 'manual', fact: /EPERM/, command: /40-dedalo-work-dedalo\.rules <<'DEDALO_FAPOLICYD_RULES'\n[\s\S]*allow perm=open dir=\/opt\/dedalo\/bun\/bin\/ : dir=\/opt\/dedalo\/master_dedalo\// }],
  ['work system here, a Dédalo rule covers its Bun and checkout: right', () => ({ facts: { ...elHost(), fapolicyd: { ...FAPOLICYD, rules: [renderFapolicydRules({ name: 'instance-x', writer: 't', runtimes: [ROOT_RUNTIME], trees: ['/opt/dedalo'] })] } } }), 'host.fapolicyd_work', { list: 'right', fact: /lets the work system's Bun run and open its checkout/ }],
  ['work system here, an operator file (no marker) is not ours: still the rule to write', () => ({ facts: { ...elHost(), fapolicyd: { ...FAPOLICYD, rules: [renderFapolicydRules({ name: 'instance-x', writer: 't', runtimes: [ROOT_RUNTIME], trees: ['/opt/dedalo'] }).split('\n').slice(1).join('\n')] } } }), 'host.fapolicyd_work', { list: 'decision' }],
  ['no work system here: no work item', () => ({ facts: { ...elHost(), fapolicyd: FAPOLICYD, work: [] } }), 'host.fapolicyd_work', { absent: true }],
  ['fapolicyd not installed: no work item', () => ({}), 'host.fapolicyd_work', { absent: true }],
  ['fapolicyd not installed: no mounts item', () => ({}), 'host.fapolicyd_mounts', { absent: true }],
  // host.unit_sandbox
  ['web unit hides the system state root', () => ({ draft: draft({ layout: 'system' }), facts: { ...debianHost(), web: { ...debianHost().web, unitSandbox: { ...SANDBOX, inaccessible: ['/srv'] } } } }), 'host.unit_sandbox', { blocking: true, fact: /apache2: InaccessiblePaths=\/srv/, command: /systemctl edit apache2/ }],
  ['fpm unit read-only on v1Var', () => ({ facts: { ...debianHost(), fpm: [debianFpm('8.2', { unitSandbox: { ...SANDBOX, readOnly: ['/var/lib'] } })] } }), 'host.unit_sandbox', { blocking: true, fact: /php8\.2-fpm: ReadOnlyPaths=\/var\/lib/ }],
  ['ProtectHome under home: the layout item, not this one', () => ({ facts: { ...debianHost(), web: { ...debianHost().web, unitSandbox: { ...SANDBOX, protectHome: 'yes' } } } }), 'declaration.layout', { blocking: true, options: ['system', 'manual'] }],
  ['ProtectHome with home insisted: reported once, by the layout', () => ({ draft: draft({ layout: 'home' }), facts: { ...debianHost(), web: { ...debianHost().web, unitSandbox: { ...SANDBOX, protectHome: 'yes' } } } }), 'host.unit_sandbox', { list: 'right' }],
  ['unit sandbox right', () => ({}), 'host.unit_sandbox', { list: 'right' }],
  // host.remi_label
  ['remi label broken', () => ({ facts: { ...elHost(), fpm: [appStreamFpm(), remiFpm('8.4', { socketDirLabel: 'var_t' })] } }), 'host.remi_label', { blocking: true, command: /restorecon -Rv \/var\/opt\/remi\/php84\/run/ }],
  ['remi label right', () => ({ facts: elHost() }), 'host.remi_label', { list: 'right' }],
  ['remi label not on debian', () => ({}), 'host.remi_label', { absent: true }],
  // host.fpm_config_test: a refused PHP-FPM configuration is a stop with its fix, never an abort
  ['fpm config test passes', () => ({}), 'host.fpm_config_test', { list: 'right', fact: /-tt passes/ }],
  ['fpm config test: our own pool lost its directories', () => ({ facts: { ...debianHost(), fpm: [debianFpm('8.2', { pools: [], configTestFailure: { exit: 78, errors: ["ERROR: [pool dedalo_demo_v1] the chdir path '/home/example.org/dedalo/publication_api/v1' does not exist or is not a directory"], missingChdirs: [{ pool: 'dedalo_demo_v1', path: '/home/example.org/dedalo/publication_api/v1' }] } } as never)] } }), 'host.fpm_config_test', { list: 'decision', blocking: true, options: ['manual'], fact: /THIS instance's own v1 pool, left by an earlier run/, command: /^install -d -o root -g root -m 0755 \/home\/example\.org\/dedalo\/publication_api\/v1$/ }],
  ['fpm config test: a foreign broken pool', () => ({ facts: { ...debianHost(), fpm: [debianFpm('8.2', { pools: [], configTestFailure: { exit: 78, errors: ["ERROR: [/etc/php/8.2/fpm/pool.d/x.conf:3] unknown entry 'usr'"], missingChdirs: [] } } as never)] } }), 'host.fpm_config_test', { blocking: true, fact: /unknown entry 'usr'/, command: /-t$/ }],
  ['fpm config test: v2 only, no PHP', () => ({ draft: draft({ apis: 'v2_only' }) }), 'host.fpm_config_test', { absent: true }],
  // host.fpm_cli
  ['fpm cli missing', () => ({ facts: { ...debianHost(), fpm: [debianFpm('8.2', { cli: null })] } }), 'host.fpm_cli', { blocking: true, command: /apt install php8\.2-cli/ }],
  ['fpm cli missing remi', () => ({ facts: { ...elHost(), fpm: [remiFpm('8.4', { cli: null })] } }), 'host.fpm_cli', { blocking: true, command: /dnf install php84-php-cli/ }],
  ['fpm cli right', () => ({}), 'host.fpm_cli', { list: 'right' }],
  // host.cpu
  ['cpu musl', () => ({ facts: { ...debianHost(), cpu: { arch: 'x64', avx2: true, musl: true } } }), 'host.cpu', { blocking: true, fact: /musl/ }],
  ['cpu other', () => ({ facts: { ...debianHost(), cpu: { arch: 'other', avx2: false, musl: false } } }), 'host.cpu', { blocking: true }],
  ['cpu baseline', () => ({ facts: { ...debianHost(), cpu: { arch: 'x64', avx2: false, musl: false } } }), 'host.cpu', { list: 'right', fact: /baseline/ }],
  // host.tools
  ['unzip missing, Bun to install', () => ({ facts: { ...debianHost(), tools: { unzip: false, chattr: true, setfacl: true } } }), 'host.tools', { blocking: true, command: /apt install unzip/ }],
  // A slim image without e2fsprogs: apply's chattr +a on the audit trail failed late (the Debian drill, exit 127).
  ['chattr missing', () => ({ facts: { ...debianHost(), tools: { unzip: true, chattr: false, setfacl: true } } }), 'host.chattr', { blocking: true, command: /^apt install e2fsprogs$/ }],
  ['chattr missing el', () => ({ facts: { ...elHost(), tools: { unzip: true, chattr: false, setfacl: true } } }), 'host.chattr', { blocking: true, command: /^dnf install e2fsprogs$/ }],
  ['chattr present', () => ({}), 'host.chattr', { list: 'right' }],
  ['unzip missing, nothing needs it', () => ({ facts: { ...debianHost(), tools: { unzip: false, chattr: true, setfacl: true } }, ctx: { bunArchive: null } }), 'host.tools', { list: 'right', fact: /nothing needs it/ }],
  ['bun.install waits for host.tools', () => ({}), 'bun.install', { list: 'change', after: ['home.root', 'host.tools'] }],
  // host.nss
  ['nss files', () => ({}), 'host.nss', { list: 'right', fact: /local files/ }],
  ['nss directory: engine group by hand', () => ({ facts: { ...debianHost(), nss: { passwdFilesOnly: false, groupFilesOnly: true, sssDomains: true } } }), 'account.engine_group', { blocking: true, fact: /directory service/, command: /getent group dedalo/ }],
  // host.selinux / tools / root context
  ['selinux absent', () => ({}), 'host.selinux', { list: 'right', fact: /no labels needed/ }],
  ['selinux disabled with the store', () => ({ facts: withSelinux(elHost(), { mode: 'disabled' }) }), 'host.selinux', { list: 'right', fact: /registered for a later enable/ }],
  [
    'selinux enforcing el',
    () => ({ facts: elHost() }),
    'host.selinux',
    { list: 'right', fact: /init manages the labels/ },
  ],
  ['selinux enforcing debian', () => ({ facts: withSelinux(debianHost(), { mode: 'enforcing', policy: 'default' }) }), 'host.selinux', { blocking: true, fact: /debian system: not supported/ }],
  ['selinux mls', () => ({ facts: withSelinux(elHost(), { policy: 'mls' }) }), 'host.selinux', { blocking: true, fact: /mls/ }],
  ['selinux tools missing', () => ({ facts: withSelinux(elHost(), { tools: { semanage: false, restorecon: false, getsebool: true } }) }), 'host.selinux_tools', { blocking: true, command: /policycoreutils-python-utils/ }],
  ['selinux tools right', () => ({ facts: elHost() }), 'host.selinux_tools', { list: 'right' }],
  ['root context sysadm', () => ({ facts: withSelinux(elHost(), { rootContext: 'staff_u:sysadm_r:sysadm_t:s0' }) }), 'host.root_context', { blocking: true, fact: /unconfined/ }],
  ['root context right', () => ({ facts: elHost() }), 'host.root_context', { list: 'right' }],
  ['root context without selinux: absent', () => ({}), 'host.root_context', { absent: true }],
  // declaration.*
  ['fields right', () => ({}), 'declaration.fields', { list: 'right', fact: /web\.server = apache/ }],
  ['fields unfilled', () => ({ facts: { ...debianHost(), work: [] } }), 'declaration.fields', { blocking: true, fact: /engine_group/ }],
  ['fields layout error', () => ({ draft: draft({ media: { mode: 'shared' } }) }), 'declaration.fields', { blocking: true, fact: /media\.root/ }],
  ['layout proposed', () => ({}), 'declaration.layout', { list: 'decision', options: ['home', 'system'], defaultOption: 'home', blocking: false }],
  ['layout named', () => ({ draft: draft({ layout: 'home' }) }), 'declaration.layout', { list: 'right', fact: /named by the draft/ }],
  ['layout no site', () => ({ draft: draft({ site: undefined }) }), 'declaration.layout', { list: 'right', fact: /no site/ }],
  ['layout: symlinked home seen by the second pass', () => ({ draft: draft({ layout: 'home' }), declared: { ...declaredFresh(), home: { ...declaredFresh().home, facts: { type: 'symlink', uid: 1002, gid: 1002, mode: 0o777 } } } }), 'declaration.layout', { blocking: true, options: ['system', 'manual'], fact: /symlink/ }],
  ['fpm several', () => ({ facts: { ...elHost(), fpm: [appStreamFpm('8.1'), remiFpm('8.4')] } }), 'declaration.fpm', { list: 'decision', options: ['el-8-1', 'remi-8-4'], defaultOption: 'remi-8-4' }],
  ['fpm one', () => ({}), 'declaration.fpm', { list: 'right' }],
  ['vhost alias only', () => ({ facts: { ...debianHost(), web: { ...debianHost().web, vhosts: [vhost({ matchedBy: 'alias', serverName: 'www.example.org' })] } } }), 'declaration.vhost', { blocking: true, options: ['manual'], fact: /only by alias/ }],
  ['vhost right', () => ({}), 'declaration.vhost', { list: 'right' }],
  ['work unit several', () => ({ facts: { ...debianHost(), work: [workUnit(), workUnit({ unit: 'dedalo-ts@b', group: 'dedalo' })] } }), 'declaration.work_unit', { list: 'decision', options: ['dedalo-ts', 'dedalo-ts_b'] }],
  ['work unit none (unix)', () => ({ facts: { ...debianHost(), work: [] } }), 'declaration.work_unit', { blocking: true }],
  ['work unit tls: absent', () => ({ draft: draft({ listen: { kind: 'tls', host: '10.8.0.2', port: 7443 } }) }), 'declaration.work_unit', { absent: true }],
  ['home shared with another vhost', () => ({ facts: { ...debianHost(), web: { ...debianHost().web, otherSites: [{ serverName: 'other.example.org', file: '/etc/apache2/sites-available/other.conf', documentRoot: `${HOME}/other` }] } } }), 'declaration.home', { blocking: true, fact: /other\.example\.org/ }],
  ['home shared, the site already installed there', () => {
    const facts = withInstanceAccounts(debianHost());
    return converged({ ...facts, web: { ...facts.web, otherSites: [{ serverName: 'other.example.org', file: '/etc/apache2/sites-available/other.conf', documentRoot: `${HOME}/other` }] } });
  }, 'declaration.home', { list: 'right', fact: /other\.example\.org/ }],
  ['home documentroot elsewhere', () => ({ facts: { ...debianHost(), web: { ...debianHost().web, vhosts: [vhost({ documentRoot: '/var/www/example' })] } } }), 'declaration.home', { list: 'right', fact: /outside/ }],
  ['home forbidden', () => ({ draft: draft({ site: { domain: DOMAIN, home: '/srv' }, layout: 'system' }) }), 'declaration.home', { blocking: true, fact: /holds other sites/ }],
  ['v1 user www-data', () => ({ draft: draft({ v1: { user: 'www-data' } }) }), 'declaration.v1_user', { blocking: true, options: ['act', 'manual'] }],
  [
    'v1 user right',
    () => ({}),
    'declaration.v1_user',
    { list: 'right', fact: /in its own PHP-FPM pool/ },
  ],
  ['state root foreign (home)', () => ({ draft: draft({ layout: 'home' }), declared: { ...declaredFresh(), stateRoot: 'foreign' } }), 'declaration.state_root', { blocking: true, options: ['relocate', 'manual'], defaultOption: 'relocate', fact: /dedalo_publication/ }],
  ['state root foreign (system)', () => ({ draft: draft({ layout: 'system' }), declared: { ...declaredFresh(), stateRoot: 'foreign' } }), 'declaration.state_root', { blocking: true, options: ['manual'] }],
  ['state root right', () => ({}), 'declaration.state_root', { list: 'right' }],
  ['layout dirs foreign .bun', () => ({ draft: draft({ layout: 'home' }), declared: { ...declaredFresh(), home: { ...declaredFresh().home, layoutDirs: { ...declaredFresh().home.layoutDirs, '.bun': { type: 'dir', uid: 1002, gid: 1002, mode: 0o755 } } } } }), 'declaration.layout_dirs', { blocking: true, options: ['relocate', 'manual'], fact: /\.dedalo_bun/ }],
  ['layout dirs relocated: right', () => ({ draft: draft({ layout: 'home' }), answers: { 'declaration.layout_dirs': 'relocate' }, declared: { ...declaredFresh(), home: { ...declaredFresh().home, layoutDirs: { ...declaredFresh().home.layoutDirs, '.bun': { type: 'dir', uid: 1002, gid: 1002, mode: 0o755 } } } } }), 'declaration.layout_dirs', { list: 'right' }],
  [
    'shared code',
    () => ({
      draft: draft({ layout: 'system' }),
      declared: layout => ({ ...declaredFresh(), siblings: [{ source: '/etc/dedalo_publication_host/other.json', layout: { ...layout, instance: 'other', agentUnitName: 'dedalo-publication-host-other' } }] }),
    }),
    'declaration.shared_code',
    { list: 'decision', options: ['act', 'manual'], defaultOption: 'manual', fact: /dedalo-publication-host-other/ },
  ],
  // account.*
  ['pubhost group missing', () => ({}), 'account.pubhost_group', { list: 'change', action: 'group_add', command: /groupadd --system dedalo_pubhost/ }],
  ['pubhost group not a system group', () => ({ facts: { ...debianHost(), accounts: { ...debianHost().accounts, groups: [...debianHost().accounts.groups, { name: 'dedalo_pubhost', gid: 1500, members: [] }] } } }), 'account.pubhost_group', { blocking: true }],
  ['pubhost group right', () => ({ facts: withInstanceAccounts(debianHost()) }), 'account.pubhost_group', { list: 'right' }],
  ['v2 group missing', () => ({}), 'account.v2_group', { list: 'change', action: 'group_add' }],
  ['agent user missing', () => ({}), 'account.agent_user', { list: 'change', action: 'user_add_own', command: /useradd --system --no-create-home --shell \/usr\/sbin\/nologin --user-group demo_agent/ }],
  ['agent user missing, its group name taken (RDA-840: useradd --user-group exits 9 every time)', () => ({ facts: { ...debianHost(), accounts: { ...debianHost().accounts, groups: [...debianHost().accounts.groups, { name: 'demo_agent', gid: 987, members: [] }] } } }), 'account.agent_user', { list: 'decision', blocking: true, options: ['manual'], action: null, fact: /a group demo_agent does \(gid 987\)/, command: /^groupdel demo_agent /m }],
  ['v2 user in its group', () => ({}), 'account.v2_user', { list: 'change', action: 'user_add_in', after: ['account.v2_group'] }],
  ['v1 user wrong shell', () => ({ facts: (() => { const f = withInstanceAccounts(debianHost()); return { ...f, accounts: { ...f.accounts, users: f.accounts.users.map(u => (u.name === 'demo_v1' ? { ...u, shell: '/bin/bash' } : u)) } }; })() }), 'account.v1_user', { blocking: true, fact: /never modified/ }],
  ['v1 user right', () => ({ facts: withInstanceAccounts(debianHost()) }), 'account.v1_user', { list: 'right' }],
  // account.engine_group (owner decision 2026-11-29): the dedicated group is init's to create; any other is judged, never changed.
  ['engine group absent, not the dedicated one: never created', () => ({ draft: draft({ engine_group: 'nosuch' }) }), 'account.engine_group', { blocking: true, options: ['manual'], action: null, fact: /put 'dedalo_pubagent' in the draft as engine_group/ }],
  ['dedicated group absent: init creates it', () => ({ draft: draft({ engine_group: 'dedalo_pubagent' }) }), 'account.engine_group', { list: 'decision', blocking: true, options: ['act', 'manual'], defaultOption: 'act', action: 'engine_group', command: /^groupadd --system dedalo_pubagent$/, fact: /no group named 'dedalo_pubagent' exists yet/ }],
  ['dedicated group empty: init adds the one account', () => ({ draft: draft({ engine_group: 'dedalo_pubagent' }), facts: withGroup(debianHost(), 'dedalo_pubagent', []) }), 'account.engine_group', { list: 'decision', options: ['act', 'manual'], defaultOption: 'act', action: 'engine_group', command: /^usermod -aG dedalo_pubagent dedalo$/, fact: /is not in it yet/ }],
  ['dedicated group right', () => ({ draft: draft({ engine_group: 'dedalo_pubagent' }), facts: withGroup(debianHost(), 'dedalo_pubagent', ['dedalo']) }), 'account.engine_group', { list: 'right', action: null, fact: /only dedalo, the account that runs Dédalo, is in it/ }],
  ['dedicated group right, the running Dédalo started before it: a restart', () => ({ draft: draft({ engine_group: 'dedalo_pubagent' }), facts: { ...withGroup(debianHost(), 'dedalo_pubagent', ['dedalo']), work: [workUnit({ processGroups: [1001] })] } }), 'account.engine_group', { list: 'decision', options: ['act', 'manual'], action: 'engine_group', command: /^systemctl restart dedalo-ts$/, fact: /was started before that/ }],
  // systemd gives a process started with Group=<other> that group INSTEAD of the account's own: a restart would change nothing.
  ["the account's own group, alone, but the service sets Group= to another: never a restart", () => ({ draft: draft({ engine_group: 'dedalo' }), facts: { ...debianHost(), work: [workUnit({ group: 'www-data', processGroups: [33] })] } }), 'account.engine_group', { blocking: true, options: ['manual'], action: null, fact: /is started with the group 'www-data'[\s\S]*remove the Group= line/, command: /^systemctl cat dedalo-ts$/ }],
  ['dedicated group right, the running Dédalo has it', () => ({ draft: draft({ engine_group: 'dedalo_pubagent' }), facts: { ...withGroup(debianHost(), 'dedalo_pubagent', ['dedalo']), work: [workUnit({ processGroups: [1001, 986] })] } }), 'account.engine_group', { list: 'right' }],
  // Measured, Debian 13 (C5 2026-11-28): the work system's installer put www-data in the account's own group.
  ['engine group shared with www-data: refused, the dedicated one named', () => ({ draft: draft({ engine_group: 'dedalo' }), facts: withGroup(debianHost(), 'dedalo', ['www-data']) }), 'account.engine_group', { blocking: true, options: ['manual'], action: null, fact: /also held by 'www-data'[\s\S]*put 'dedalo_pubagent' in the draft as engine_group/ }],
  ['dedicated group with a foreign member: refused, never removed', () => ({ draft: draft({ engine_group: 'dedalo_pubagent' }), facts: withGroup(debianHost(), 'dedalo_pubagent', ['dedalo', 'www-data']) }), 'account.engine_group', { blocking: true, options: ['manual'], action: null, fact: /also held by 'www-data'[\s\S]*never takes an account out of a group/, command: /^gpasswd -d <account> dedalo_pubagent$/ }],
  ['a group without the account, not the dedicated one: never filled', () => ({ draft: draft({ engine_group: 'site' }), facts: { ...debianHost(), accounts: { ...debianHost().accounts, users: debianHost().accounts.users.filter(user => user.name !== 'site') } } }), 'account.engine_group', { blocking: true, options: ['manual'], action: null, fact: /dedalo, the account that runs Dédalo, is not in the group 'site'/ }],
  ['no draft group, the work system group shared: init proposes the dedicated one and creates it', () => ({ facts: withGroup(debianHost(), 'dedalo', ['www-data']) }), 'account.engine_group', { list: 'decision', options: ['act', 'manual'], action: 'engine_group', fact: /the web server account stays exactly where it is/ }],
  ['engine group holds our account', () => ({ draft: draft({ engine_group: 'dedalo' }), facts: (() => { const f = withInstanceAccounts(debianHost()); return { ...f, accounts: { ...f.accounts, groups: f.accounts.groups.map(g => (g.name === 'dedalo' ? { ...g, members: ['demo_agent'] } : g)) } }; })() }), 'account.engine_group', { blocking: true, fact: /demo_agent is in 'dedalo'/ }],
  ['engine group right', () => ({}), 'account.engine_group', { list: 'right' }],
  ['engine group absent and no Dédalo known: not created for nobody', () => ({ draft: draft({ engine_group: 'x_pubagent' }), facts: { ...debianHost(), work: [] } }), 'account.engine_group', { blocking: true, options: ['manual'], action: null, fact: /found no Dédalo here/ }],
  ['engine group tls: absent', () => ({ draft: draft({ listen: { kind: 'tls', host: '10.8.0.2', port: 7443 } }) }), 'account.engine_group', { absent: true }],
  // home.*
  ["home read from the vhost's DocumentRoot (the draft names none): said, not asked", () => ({ facts: { ...debianHost(), web: { ...debianHost().web, vhosts: [vhost({ documentRoot: '/home/www/vhosts/example.org/httpdocs' })] } } }), 'declaration.home', { list: 'right', fact: /^home \/home\/www\/vhosts\/example\.org: where the site's own vhost serves it from \(DocumentRoot \/home\/www\/vhosts\/example\.org\/httpdocs\); the draft names no home, so it is read, not asked/ }],
  ['home missing', () => ({ declared: { ...declaredFresh(), home: { ...declaredFresh().home, facts: null } } }), 'home.root', { list: 'change', action: 'mkdir', command: /^mkdir -m 0755 \/home\/example\.org$/ }],
  // C6 (every OS): a home that exists and is somebody's is NEVER given to root inside "Apply these N changes?": a decision, typed.
  ['home 0700 of the site account: a typed decision, never a plain change', () => ({}), 'home.root', { list: 'decision', blocking: true, optional: false, options: ['act', 'manual'], defaultOption: 'act', action: 'path_meta', command: /^chown root:root \/home\/example\.org && chmod 0755 \/home\/example\.org$/, fact: /widens from 0700 to 0755/ }],
  ['home root-owned but group-writable', () => ({ declared: { ...declaredFresh(), home: { ...declaredFresh().home, facts: { type: 'dir', uid: 0, gid: 1002, mode: 0o775 } } } }), 'home.root', { list: 'change', action: 'path_meta' }],
  ['home root-owned 0700 (a re-run after tightening): not traversable, a change', () => ({ declared: { ...declaredFresh(), home: { ...declaredFresh().home, facts: { type: 'dir', uid: 0, gid: 0, mode: 0o700 } } } }), 'home.root', { list: 'change', action: 'path_meta', command: /^chown root:root \/home\/example\.org && chmod 0755 \/home\/example\.org$/, fact: /cannot traverse it/ }],
  ['home root right',() => ({ declared: { ...declaredFresh(), home: { ...declaredFresh().home, facts: { type: 'dir', uid: 0, gid: 0, mode: 0o711 } } } }), 'home.root', { list: 'right' }],
  ['home under system: absent', () => ({ draft: draft({ layout: 'system' }) }), 'home.root', { absent: true }],
  ['home on nfs4: no home.root', () => ({ facts: { ...debianHost(), mounts: [...debianHost().mounts, { mountPoint: '/home', fsType: 'nfs4', readOnly: false, noexec: false, seclabel: false, context: null }] } }), 'home.root', { absent: true }],
  // selinux.*
  ['home traverse: the exact rule, a change', () => ({ facts: elHost() }), 'selinux.home_traverse', { list: 'change', blocking: true, hostWide: false, options: ['act', 'boolean', 'relocate'], defaultOption: 'act', command: /^semanage fcontext -a -f d -t home_root_t '\/home\/example\\\.org'$/ }],
  ['home traverse right (label)', () => ({ facts: elHost(), declared: { ...declaredFresh(), home: { ...declaredFresh().home, traversable: true } } }), 'selinux.home_traverse', { list: 'right' }],
  ['home traverse right (boolean)', () => ({ facts: withSelinux(elHost(), { booleans: booleans({ httpd_enable_homedirs: true }) }) }), 'selinux.home_traverse', { list: 'right', fact: /httpd_enable_homedirs/ }],
  ['home traverse not on debian', () => ({}), 'selinux.home_traverse', { absent: true }],
  // C6: a socket file found on this server IS the answer — said, not asked; --decide still brings the decision.
  ['db transport known: a local socket is said, not asked', () => ({}), 'api_config.v1_db_transport', { list: 'right', fact: /through the local socket file \/run\/mysqld\/mysqld\.sock, found on this server[\s\S]*--decide api_config\.v1_db_transport=tcp/ }],
  ['db transport decided over tcp beside a local socket: the decision, answered', () => ({ answers: { 'api_config.v1_db_transport': 'tcp' } }), 'api_config.v1_db_transport', { list: 'decision', options: ['socket', 'tcp'], defaultOption: 'socket' }],
  // B4: no local socket → TCP 127.0.0.1:3306 is the default, still a decision; the default drives what follows.
  ['db transport no socket', () => ({ facts: { ...debianHost(), mariadb: { socket: null, tcp3306: false, admin: { reachable: false, reason: 'no_socket' } } } }), 'api_config.v1_db_transport', { list: 'decision', defaultOption: 'tcp', fact: /no local MariaDB socket .*default is TCP 127\.0\.0\.1:3306[\s\S]*nothing listens on TCP 3306/ }],
  ['db transport socket named', () => ({ answers: { 'api_config.v1_db_transport': 'socket' } }), 'api_config.v1_db_transport', { fact: /a local MariaDB socket: \/run\/mysqld\/mysqld\.sock/ }],
  ['db connect by the tcp default', () => ({ facts: { ...elHost(), mariadb: { socket: null, tcp3306: true, admin: { reachable: false, reason: 'no_socket' } } } }), 'selinux.db_connect', { list: 'decision', hostWide: true, action: 'sebool' }],
  ['db connect not asked with a socket default', () => ({ facts: elHost() }), 'selinux.db_connect', { absent: true }],
  ['db transport not asked once v1 exists', () => converged(), 'api_config.v1_db_transport', { absent: true }],
  ['db connect over tcp', () => ({ facts: elHost(), answers: { 'api_config.v1_db_transport': 'tcp' } }), 'selinux.db_connect', { list: 'decision', hostWide: true, action: 'sebool', after: ['api_config.v1_db_transport'] }],
  ['db connect right', () => ({ facts: withSelinux(elHost(), { booleans: booleans({ httpd_can_network_connect_db: true }) }), answers: { 'api_config.v1_db_transport': 'tcp' } }), 'selinux.db_connect', { list: 'right' }],
  ['db connect socket: absent', () => ({ facts: elHost() }), 'selinux.db_connect', { absent: true }],
  // selinux.v2_policy (spec §9.8): the v2 tree of every layout, typed by the provisioner's module
  ['v2 policy: system layout, no module yet', () => ({ facts: elHost(), draft: draft({ layout: 'system' }) }), 'selinux.v2_policy', { list: 'change', hostWide: false, command: /^semodule -X 400 -i \/var\/lib\/dedalo_publication_host\/_host\/dedalo_publication_host\.cil$/, fact: /holds the code of the API v2 service/ }],
  ['v2 policy: an older module of ours', () => ({ facts: elHost(), draft: draft({ layout: 'system' }), declared: withModule({ listed: [{ priority: 400, lang: 'cil', disabled: false }], source: stamp(SELINUX_MODULE_KIND, '_host', '; older\n', ';') }) }), 'selinux.v2_policy', { list: 'change', fact: /older version/ }],
  ['v2 policy right (ours, current)', () => ({ facts: elHost(), draft: draft({ layout: 'system' }), declared: withModule({ listed: [{ priority: 400, lang: 'cil', disabled: false }], source: renderSelinuxModule() }) }), 'selinux.v2_policy', { list: 'right', fact: /installed and current/ }],
  ['v2 policy: a foreign module blocks', () => ({ facts: elHost(), draft: draft({ layout: 'system' }), declared: withModule({ listed: [{ priority: 100, lang: 'pp', disabled: false }], source: null }) }), 'selinux.v2_policy', { blocking: true, fact: /priority 100/, command: /semodule --list-modules=full/ }],
  // One v2 type on every layout (2026-10-09): the home layout lists it too, naming the home's own type.
  ['v2 policy: home layout, no module yet', () => ({ facts: elHost() }), 'selinux.v2_policy', { list: 'change', hostWide: false, command: /^semodule -X 400 -i \/var\/lib\/dedalo_publication_host\/_host\/dedalo_publication_host\.cil$/, fact: /holds the code of the API v2 service/ }],
  ['v2 policy right on the home layout (ours, current)', () => ({ facts: elHost(), declared: withModule({ listed: [{ priority: 400, lang: 'cil', disabled: false }], source: renderSelinuxModule() }) }), 'selinux.v2_policy', { list: 'right', fact: /installed and current/ }],
  ['v2 policy: no SELinux, none', () => ({ draft: draft({ layout: 'system' }) }), 'selinux.v2_policy', { absent: true }],
  ['media on nfs4: mount option default', () => ({ facts: { ...elHost(), mounts: [...elHost().mounts, { mountPoint: '/mnt/dedalo_media', fsType: 'nfs4', readOnly: true, noexec: false, seclabel: false, context: null }] } }), 'selinux.media_access', { list: 'decision', hostWide: true, options: ['mount', 'boolean'], defaultOption: 'mount', command: /context="system_u:object_r:httpd_sys_content_t:s0"/ }],
  ['media on cifs with the boolean', () => ({ facts: { ...withSelinux(elHost(), { booleans: booleans({ httpd_use_cifs: true }) }), mounts: [...elHost().mounts, { mountPoint: '/mnt/dedalo_media', fsType: 'cifs', readOnly: true, noexec: false, seclabel: false, context: null }] } }), 'selinux.media_access', { list: 'right' }],
  ['media mount context=', () => ({ facts: { ...elHost(), mounts: [...elHost().mounts, { mountPoint: '/mnt/dedalo_media', fsType: 'nfs4', readOnly: true, noexec: false, seclabel: false, context: '"system_u:object_r:httpd_sys_content_t:s0"' }] } }), 'selinux.media_access', { list: 'right' }],
  ['media local shared unlabelled', () => ({ facts: elHost() }), 'selinux.media_access', { list: 'decision', hostWide: true, operatorFile: true, options: ['act', 'manual'] }],
  ['media local labelled', () => ({ facts: withSelinux(elHost(), { labels: new Map([['/mnt/dedalo_media', 'httpd_sys_content_t']]) }) }), 'selinux.media_access', { list: 'right' }],
  // RDA-1631: another type the web server reads is right as it is, and an unknown one is never called unreadable.
  ...['httpd_sys_rw_content_t', 'public_content_t'].flatMap((type): (typeof ROWS)[number][] => [
    [`media local labelled ${type}`, () => ({ facts: withSelinux(elHost(), { labels: new Map([['/mnt/dedalo_media', type]]) }) }), 'selinux.media_access', { list: 'right' }],
    [`media mount context=${type}`, () => ({ facts: { ...elHost(), mounts: [...elHost().mounts, { mountPoint: '/mnt/dedalo_media', fsType: 'nfs4', readOnly: true, noexec: false, seclabel: false, context: `"system_u:object_r:${type}:s0"` }] } }), 'selinux.media_access', { list: 'right' }],
  ]),
  ['media local with a type init does not know', () => ({ facts: withSelinux(elHost(), { labels: new Map([['/mnt/dedalo_media', 'samba_share_t']]) }) }), 'selinux.media_access', { list: 'decision', options: ['act', 'manual'], defaultOption: 'manual', fact: /init does not know whether/ }],
  ['media local with the default type', () => ({ facts: withSelinux(elHost(), { labels: new Map([['/mnt/dedalo_media', 'mnt_t']]) }) }), 'selinux.media_access', { list: 'decision', defaultOption: 'act', fact: /labelled mnt_t: the web server cannot read it/ }],
  // The consent folds into the declaration (media.selinux_label), so provision apply labels it.
  ['media local shared, answered act: the consent is declared', () => ({ facts: elHost(), answers: { 'selinux.media_access': 'act' } }), 'selinux.media_access', { list: 'right', fact: /media\.selinux_label/ }],
  ['media local shared, consent in the draft', () => ({ facts: elHost(), draft: draft({ media: { mode: 'shared', root: '/mnt/dedalo_media', selinux_label: true } }) }), 'selinux.media_access', { list: 'right', fact: /provision apply registers/ }],
  // C6 (every OS): the shared media root under a 0750 home — the agent could not stat it and init said nothing.
  // C8 S2 F1: no setfacl line for an account that does not exist yet (setfacl: "Invalid argument").
  ['agent account not created yet: the ACL lines are not printed, and when they come is said', () => ({ declared: { ...declaredFresh(), mediaAccess: MEDIA_BLOCKED } }), 'account.media_access', { list: 'decision', optional: true, blocking: false, options: ['manual'], noCommand: /setfacl/, fact: /the account demo_agent does not exist yet: this install creates it\. The setfacl lines [\s\S]*at the end of the run that creates it/ }],
  ['agent cannot pass a 0750 directory above the shared media root: yours to grant, the exact ACL lines, never blocking', () => ({ facts: withInstanceAccounts(debianHost()), declared: { ...declaredFresh(), mediaAccess: MEDIA_BLOCKED } }), 'account.media_access', { list: 'decision', optional: true, blocking: false, options: ['manual'], defaultOption: 'manual', command: /^setfacl -m u:demo_agent:x \/home\/dedalo$/, fact: /\/home\/dedalo is uid 1000:gid 1000 0750: the agent's account demo_agent is neither its owner nor in its group, so it cannot pass through it[\s\S]*the agent cannot check that directory for the work system[\s\S]*usermod -aG gid 1000 demo_agent/ }],
  ['agent reaches the shared media root: right', () => ({ declared: { ...declaredFresh(), mediaAccess: { ...MEDIA_BLOCKED, blocked: null, judgedBy: 'kernel' as const, grant: [] } } }), 'account.media_access', { list: 'right', fact: /asked of the system as that account: an access list counts/ }],
  // C7 S1 F4: the WEB SERVER's account serves the media and stats the markers — judged as the agent's is, for that account.
  ['web server cannot pass a 0750 directory above the shared media root: the exact ACL lines for ITS account, never blocking', () => ({ declared: { ...declaredFresh(), mediaWebAccess: { ...MEDIA_BLOCKED, user: 'www-data' } } }), 'account.media_web_access', { list: 'decision', optional: true, blocking: false, options: ['manual'], defaultOption: 'manual', command: /^setfacl -m u:www-data:x \/home\/dedalo$/, fact: /\/home\/dedalo is uid 1000:gid 1000 0750: the web server's account www-data is neither its owner nor in its group, so it cannot pass through it[\s\S]*every media file answers 404, published or not[\s\S]*usermod -aG gid 1000 www-data/ }],
  ['web server reaches the shared media root: right, and what is NOT judged is said', () => ({ declared: { ...declaredFresh(), mediaWebAccess: { ...MEDIA_BLOCKED, user: 'www-data', blocked: null, judgedBy: 'kernel' as const, grant: [] } } }), 'account.media_web_access', { list: 'right', fact: /the web server's account www-data passes every directory down to[\s\S]*whether each media file is readable by it is not checked here/ }],
  ['web server: a level that could not be judged is said as not known, with the same lines', () => ({ declared: { ...declaredFresh(), mediaWebAccess: { ...MEDIA_BLOCKED, user: 'www-data', blocked: null, unjudged: { ...MEDIA_BLOCKED.blocked, why: 'the path holds a space' } } } }), 'account.media_web_access', { list: 'decision', optional: true, command: /^setfacl -m u:www-data:x /, fact: /init cannot tell whether the web server's account www-data can pass through it[\s\S]*the path holds a space/ }],
  ['web server account not known: nothing to judge', () => ({}), 'account.media_web_access', { absent: true }],
  // C7 S1 F6 / S2 F4: setfacl absent — the package is the FIRST command, and a fact says so.
  ['agent blocked, setfacl not installed: the first line installs acl', () => ({ facts: { ...debianHost(), tools: { unzip: true, chattr: true, setfacl: false } }, declared: { ...declaredFresh(), mediaAccess: MEDIA_BLOCKED } }), 'account.media_access', { list: 'decision', command: /^apt install acl$/, fact: /setfacl is not installed on this server \(the package acl\): the first line below installs it/ }],
  ['web server blocked, setfacl not installed, EL: dnf', () => ({ facts: { ...elHost(), tools: { unzip: true, chattr: true, setfacl: false } }, declared: { ...declaredFresh(), mediaWebAccess: { ...MEDIA_BLOCKED, user: 'apache' } } }), 'account.media_web_access', { list: 'decision', command: /^dnf install acl$/, fact: /setfacl is not installed on this server/ }],
  ['no shared media root that resolves: nothing to judge', () => ({}), 'account.media_access', { absent: true }],
  ['media copy local: the provisioner labels it', () => ({ facts: elHost(), draft: draft({ media: { mode: 'copy', root: '/srv/dedalo_media' } }) }), 'selinux.media_access', { absent: true }],
  // bun.install
  ['bun change', () => ({}), 'bun.install', { list: 'change', action: 'bun_install' }],
  ['bun right', () => ({ declared: { ...declaredFresh(), bunVersion: PIN } }), 'bun.install', { list: 'right' }],
  ['bun no source', () => ({ ctx: { source: null, pin: null } }), 'bun.install', { list: 'right', fact: /no source/ }],
  ['bun no archive', () => ({ ctx: { bunArchive: null } }), 'bun.install', { blocking: true, command: /--source/ }],
  ['bun unknown asset', () => ({ ctx: { bunArchive: '/stage/bun/bun-darwin.zip' } }), 'bun.install', { blocking: true, fact: /no known Bun asset/ }],
  ['bun system ancestor problem', () => ({ draft: draft({ layout: 'system' }), declared: { ...declaredFresh(), ancestorProblems: new Map([['/opt/dedalo_publication_host/bun/bin/bun', [judged('/opt/dedalo_publication_host')]]]) } }), 'bun.install', { blocking: true, fact: /never chowned/ }],
  // RCX-112: in the home layout only the HOME ITSELF is home.root's to fix. A level below it that an account owns —
  // the relocated `.dedalo_bun`, which declaration.layout_dirs never looks at — blocks: root installs and runs Bun there.
  ['bun home layout, the home itself not root\'s yet: home.root fixes it, the install is planned', () => ({ draft: draft({ layout: 'home' }), declared: { ...declaredFresh(), ancestorProblems: new Map([[`${HOME}/.bun/bin/bun`, [judged(`${HOME}`, 'is owned by uid 1002, not root')]]]) } }), 'bun.install', { list: 'change', action: 'bun_install' }],
  ['bun home layout, relocated .dedalo_bun owned by the site account: blocked', () => ({ draft: draft({ layout: 'home' }), answers: { 'declaration.layout_dirs': 'relocate' }, declared: { ...declaredFresh(), home: { ...declaredFresh().home, layoutDirs: { ...declaredFresh().home.layoutDirs, '.bun': { type: 'dir', uid: 1002, gid: 1002, mode: 0o755 } } }, ancestorProblems: new Map([[`${HOME}/.dedalo_bun/bin/bun`, [judged(`${HOME}`, 'is owned by uid 1002, not root'), judged(`${HOME}/.dedalo_bun`, 'is owned by uid 1002, not root')]]]) } }), 'bun.install', { blocking: true, fact: /the judge on \S+\/\.dedalo_bun: is owned by uid 1002, not root/ }],
  ['bun home layout, the standard .bun is another account\'s: declaration.layout_dirs answers for it (relocate), bun.install is not a second stop', () => ({ draft: draft({ layout: 'home' }), declared: { ...declaredFresh(), home: { ...declaredFresh().home, layoutDirs: { ...declaredFresh().home.layoutDirs, '.bun': { type: 'dir', uid: 1002, gid: 1002, mode: 0o755 } } }, ancestorProblems: new Map([[`${HOME}/.bun/bin/bun`, [judged(`${HOME}/.bun`, 'is owned by uid 1002, not root')]]]) } }), 'bun.install', { list: 'change', action: 'bun_install' }],
  ['bun home layout, the standard .bun is root\'s but group-writable: layout_dirs does not answer for that, blocked', () => ({ draft: draft({ layout: 'home' }), declared: { ...declaredFresh(), home: { ...declaredFresh().home, layoutDirs: { ...declaredFresh().home.layoutDirs, '.bun': { type: 'dir', uid: 0, gid: 0, mode: 0o775 } } }, ancestorProblems: new Map([[`${HOME}/.bun/bin/bun`, [judged(`${HOME}/.bun`, 'is group- or world-writable (mode 775)')]]]) } }), 'bun.install', { blocking: true, fact: /never chowned/ }],
  ['bun home layout, a directory under the standard .bun is group-writable: blocked', () => ({ draft: draft({ layout: 'home' }), declared: { ...declaredFresh(), ancestorProblems: new Map([[`${HOME}/.bun/bin/bun`, [judged(`${HOME}/.bun/bin`, 'is group- or world-writable (mode 775)')]]]) } }), 'bun.install', { blocking: true, fact: /never chowned/ }],
  // code.install
  ['code change', () => ({}), 'code.install', { list: 'change', action: 'code_install', fact: /treeDigest/ }],
  ['code right', () => ({ declared: { ...declaredFresh(), agentTreeDigest: 'd'.repeat(64) } }), 'code.install', { list: 'right' }],
  ['code differs', () => ({ declared: { ...declaredFresh(), agentTreeDigest: 'e'.repeat(64) } }), 'code.install', { list: 'change', action: 'code_install', fact: /installed eeeeeeeeeeee/ }],
  ['code no source', () => ({ ctx: { source: null } }), 'code.install', { list: 'right' }],
  // RCY-102: a code-tree name another account owns (the account that held the home before init planted it) is
  // never removed, renamed or run by root — blocked, never acted on; the digest of a planted copy decides nothing.
  ['code home layout, an account-owned host_agent.dedalo-init.new: blocked', () => ({ draft: draft({ layout: 'home' }), declared: { ...declaredFresh(), agentTreeStrangers: [{ path: `${HOME}/host_agent.dedalo-init.new`, uid: 1002 }] } }), 'code.install', { blocking: true, fact: /host_agent\.dedalo-init\.new exists, owned by uid 1002/, command: /^as its owner, remove \S+host_agent\.dedalo-init\.new /, action: null }],
  ['code home layout, an account-owned host_agent.dedalo-init.prev: blocked', () => ({ draft: draft({ layout: 'home' }), declared: { ...declaredFresh(), agentTreeStrangers: [{ path: `${HOME}/host_agent.dedalo-init.prev`, uid: 1002 }] } }), 'code.install', { blocking: true, fact: /host_agent\.dedalo-init\.prev exists, owned by uid 1002/, action: null }],
  ['code home layout, the relocated dedalo_host_agent planted by the account (its digest the source\'s): blocked, not right', () => ({ draft: draft({ layout: 'home' }), answers: { 'declaration.layout_dirs': 'relocate' }, declared: { ...declaredFresh(), agentTreeDigest: 'd'.repeat(64), home: { ...declaredFresh().home, layoutDirs: { ...declaredFresh().home.layoutDirs, host_agent: { type: 'dir', uid: 1002, gid: 1002, mode: 0o755 } } }, agentTreeStrangers: [{ path: `${HOME}/dedalo_host_agent`, uid: 1002 }] } }), 'code.install', { blocking: true, fact: /dedalo_host_agent exists, owned by uid 1002/, action: null }],
  ['code home layout, the standard host_agent is another account\'s: declaration.layout_dirs answers for it (relocate), code.install is not a second stop', () => ({ draft: draft({ layout: 'home' }), declared: { ...declaredFresh(), home: { ...declaredFresh().home, layoutDirs: { ...declaredFresh().home.layoutDirs, host_agent: { type: 'dir', uid: 1002, gid: 1002, mode: 0o755 } } }, agentTreeStrangers: [{ path: `${HOME}/host_agent`, uid: 1002 }] } }), 'code.install', { list: 'change', action: 'code_install' }],
  ['code system layout, an account-owned agent_dir: blocked', () => ({ draft: draft({ layout: 'system' }), declared: { ...declaredFresh(), agentTreeStrangers: [{ path: '/opt/dedalo_publication_host/host_agent', uid: 1002 }] } }), 'code.install', { blocking: true, fact: /host_agent exists, owned by uid 1002/, action: null }],
  ['code dev deps', () => ({ ctx: { source: stagedSource({ devDependenciesPresent: ['typescript'] }) } }), 'code.install', { blocking: true, command: /sudo -u .* sh -c 'rm -rf node_modules && c=\$\(mktemp -d\) \|\| exit 1; BUN_INSTALL_CACHE_DIR="\$c" <the pinned bun> install --frozen-lockfile --production --linker hoisted --ignore-scripts; s=\$\?; rm -rf "\$c"; exit \$s'/ }],
  // the same line for missing deps: node_modules afresh, Bun's cache never inside the tree
  ['code missing deps', () => ({ ctx: { source: stagedSource({ missingDependencies: ['zod'] }) } }), 'code.install', { blocking: true, fact: /zod/, command: /rm -rf node_modules && c=\$\(mktemp -d\).*BUN_INSTALL_CACHE_DIR="\$c"/ }],
  // declaration.write
  ['declaration new', () => ({}), 'declaration.write', { list: 'change', action: 'write_declaration' }],
  ['declaration up to date', () => converged(), 'declaration.write', { list: 'right' }],
  [
    'declaration draft differs from the host',
    () => ({
      existing: {
        ...(completeDraft(draft(), debianHost()).declaration as HostDeclaration),
        releases_retained: 5,
      },
    }),
    'declaration.write',
    {
      list: 'decision',
      options: ['act', 'manual'],
      blocking: true,
      action: 'write_declaration',
      fact: /run init again WITHOUT --draft/,
    },
  ],
  ['declaration changed without a draft', () => ({ existing: { ...(completeDraft(draft(), debianHost()).declaration as HostDeclaration), releases_retained: 5 }, ctx: { args: args({ draft: null }) } }), 'declaration.write', { list: 'change' }],
  // provision.apply
  ['apply pending', () => ({}), 'provision.apply', { list: 'change', action: 'provision_apply', after: ['declaration.write'] }],
  ['apply nothing to do', () => converged(), 'provision.apply', { list: 'right' }],
  // G3-R6-publication#1-1: the plan is read over the OLD code; the services run root's copy, which only apply refreshes.
  ['apply after new agent code on a converged host', () => ({ ...converged(undefined, { agentTreeDigest: 'e'.repeat(64) }), ctx: {} }), 'provision.apply', { list: 'change', action: 'provision_apply', after: ['declaration.write', 'code.install'], fact: /^the agent code changes: root's copy/ }],
  ['apply after a new Bun on a converged host', () => ({ ...converged(undefined, { bunVersion: '1.0.0' }), ctx: {} }), 'provision.apply', { list: 'change', action: 'provision_apply', after: ['declaration.write', 'bun.install'], fact: /^Bun changes: root's copy/ }],
  ['apply steps', () => ({ declared: { ...declaredFresh(), plan: [{ op: 'daemon-reload' }, { op: 'restart', unit: 'x' }], selinuxPending: [{ path: '/a', from: 'var_t', to: 'usr_t' }] } }), 'provision.apply', { list: 'change', fact: /relabel \/a: var_t → usr_t/ }],
  [
    'apply hand-edited artifact',
    () => ({
      declared: {
        ...declaredFresh(),
        plan: {
          reasons: [
            "'/etc/x' (web_include) was edited by hand since the provisioner wrote it — move it aside or restore it",
          ],
        } as never,
      },
    }),
    'provision.apply',
    {
      list: 'decision',
      options: ['manual'],
      blocking: true,
      fact: /a file init wrote was changed afterwards/,
    },
  ],
  [
    'apply: a file that is not ours in the way',
    () => ({
      declared: {
        ...declaredFresh(),
        plan: {
          reasons: [
            "'/etc/x' exists and was not written by this provisioner (no stamp) — move it aside",
          ],
        } as never,
      },
    }),
    'provision.apply',
    {
      list: 'decision',
      options: ['manual'],
      blocking: true,
      fact: /a file init did not write sits at a path this install needs/,
    },
  ],
  ['apply selinux refusal', () => ({ declared: { ...declaredFresh(), plan: { reasons: ["an operator fcontext rule on '/x' has type var_t"] } as never } }), 'provision.apply', { blocking: true, command: /semanage fcontext -l -C/ }],
  ['apply refusal before the accounts', () => ({ declared: { ...declaredFresh(), plan: { reasons: ["user 'demo_agent' does not exist"] } as never } }), 'provision.apply', { list: 'change', fact: /recomputed after/ }],
  // C6 (Ubuntu 24.04 F7, Debian 13 F10): the report printed `usermod -aG dedalo_pubagent <that account>` — init knew the account.
  ['apply refusal naming the account that runs Dédalo: init fills it in, never a placeholder', () => converged(undefined, { plan: { reasons: ["group 'x' (engine_group) does not exist — provision init creates it (<that account>_pubagent); by hand: usermod -aG x <that account>, then restart Dédalo"] } as never }), 'provision.apply', { blocking: true, fact: /creates it \(dedalo_pubagent\); by hand: usermod -aG x dedalo, then restart Dédalo$/ }],
  ['apply refusal on a converged host', () => converged(undefined, { plan: { reasons: ['something else'] } as never }), 'provision.apply', { blocking: true }],
  // provision.restart
  ['restart after code', () => ({}), 'provision.restart', { list: 'change', action: 'unit_restart', after: ['provision.apply', 'code.install', 'bun.install'] }],
  ['restart nothing', () => converged(), 'provision.restart', { list: 'right' }],
  // Owner ruling 2026-12-17: a sibling runs its own runtime copy — its apply runs, never a bare restart.
  [
    'siblings on act: their apply runs before the restart, no restart of theirs',
    () => ({
      draft: draft({ layout: 'system' }),
      answers: { 'declaration.shared_code': 'act' },
      declared: layout => ({ ...declaredFresh(), siblings: [{ source: '/etc/dedalo_publication_host/other.json', layout: { ...layout, instance: 'other', agentUnitName: 'dedalo-publication-host-other' } }] }),
    }),
    'provision.restart',
    { list: 'change', fact: /instances sharing the code: other — init runs each one's provision apply/ },
  ],
  [
    'restart for a rewritten unit file the plan does not restart',
    () => ({
      declared: layout => ({ ...declaredFresh(), agentTreeDigest: 'd'.repeat(64), bunVersion: PIN, plan: [{ op: 'write', path: layout.agentUnitPath } as never] }),
    }),
    'provision.restart',
    { list: 'change', fact: /unit files change/ },
  ],
  // api_config.*
  ['v2 env missing', () => ({}), 'api_config.v2_env', { list: 'change', action: 'v2_env', after: ['provision.apply'] }],
  ['v2 env right', () => converged(), 'api_config.v2_env', { list: 'right' }],
  ['v2 env metadata', () => converged(undefined, { apiConfig: { v2: { exists: true, uid: 0, gid: 0, mode: 0o644 }, v1: { exists: true, uid: 2001, gid: 0, mode: 0o400 } } }), 'api_config.v2_env', { list: 'change', action: 'path_meta' }],
  ['v1 config metadata, owner unknown', () => ({ declared: { ...declaredFresh(), apiConfig: { v2: null, v1: { exists: true, uid: 0, gid: 0, mode: 0o644 } } } }), 'api_config.v1_config', { blocking: true }],
  ['v2 env no template', () => ({ ctx: { source: null, kept: null } }), 'api_config.v2_env', { blocking: true, command: /--source/ }],
  ['v2 env from kept', () => ({ ctx: { source: null, kept: { dir: '/var/lib/dedalo_publication_host_init/demo/kept', files: { '.env.example': 'e'.repeat(64) } } } }), 'api_config.v2_env', { list: 'change' }],
  ['v1 config missing', () => ({}), 'api_config.v1_config', { list: 'change', action: 'v1_config', after: ['provision.apply', 'api_config.v1_db_transport'] }],
  ['v1 config right', () => converged(), 'api_config.v1_config', { list: 'right' }],
  ['v1 config, source without the v1 sample (a v2-only kit)', () => ({ ctx: { source: stagedSource({ v1Sample: null }) } }), 'api_config.v1_config', { blocking: true, fact: /carries no v1 sample/, command: /hostagent:pack -- --draft/ }],
  ['v2 env, source without the v1 sample (a v2-only kit)', () => ({ draft: v2Draft(), ctx: { source: stagedSource({ v1Sample: null }) } }), 'api_config.v2_env', { list: 'change', action: 'v2_env' }],
  // api_config.database_account (owner decision 2026-11-30): init creates the databases and the APIs' account itself where it is MariaDB's administrator.
  ['database account: root is not let into MariaDB → no item (by hand)', () => ({}), 'api_config.database_account', { absent: true }],
  ['database account: by hand says WHY init does not create it', () => ({}), 'api_config.v2_env', { after: ['provision.apply'], fact: /init asks for a MariaDB account that can only read[\s\S]*init does not create it itself here: MariaDB did not let root in through its socket file without a password[\s\S]*the password is typed on this terminal/ }],
  ['database account: no socket file → by hand, said', () => ({ facts: { ...debianHost(), mariadb: { socket: null, tcp3306: true, admin: { reachable: false, reason: 'no_socket' } } } }), 'api_config.v2_env', { fact: /init does not create it itself here: no MariaDB socket file was found on this server/ }],
  ['database account: administrator, the account absent → a plain change, nothing named is missing', () => ({ facts: mariadbAdmin([], ['web_db']), draft: draft({ databases: { v2: ['web_db'], v1: 'web_db' } }) }), 'api_config.database_account', { list: 'change', action: 'mariadb_account', after: ['provision.apply', 'api_config.v1_db_transport'], fact: /init is the administrator of this server's MariaDB \(root, through the socket file \/run\/mysqld\/mysqld\.sock, with no password\)[\s\S]*the database web_db exists in this MariaDB already[\s\S]*SELECT\) web_db and nothing else[\s\S]*never shown or logged/ }],
  ['database account: a named database that is missing is created, said in the title', () => ({ facts: mariadbAdmin([], ['web_a']), draft: draft({ databases: { v2: ['web_a', 'web_b'] } }) }), 'api_config.database_account', { list: 'change', fact: /init creates, empty, the database web_b[\s\S]*; web_a exists already/ }],
  ['database account: the configuration files run AFTER it, and say nothing is asked', () => ({ facts: mariadbAdmin() }), 'api_config.v2_env', { list: 'change', after: ['provision.apply', 'api_config.database_account'], fact: /init creates the MariaDB account the public APIs connect as, demo_ro, itself[\s\S]*the password is generated by init, never shown or logged/ }],
  ['database account: …v1 too', () => ({ facts: mariadbAdmin() }), 'api_config.v1_config', { after: ['provision.apply', 'api_config.v1_db_transport', 'api_config.database_account'] }],
  ['database account: it already exists → a decision: keep its password (recommended) or a new one', () => ({ facts: mariadbAdmin(['demo_ro']) }), 'api_config.database_account', { list: 'decision', blocking: false, optional: false, options: ['keep', 'reset'], defaultOption: 'keep', action: null, fact: /demo_ro, is already in this server's MariaDB \('demo_ro'@'localhost'\), and no API configuration on this server holds its password/ }],
  // review d85c7665e6 F1: an account at ANOTHER host part is an account that exists — never "absent", never a new row beside it.
  ["database account: it exists at '%' only → the SAME decision, naming where it is", () => ({ facts: mariadbAdmin(['demo_ro@%']) }), 'api_config.database_account', { list: 'decision', options: ['keep', 'reset'], defaultOption: 'keep', fact: /already in this server's MariaDB \('demo_ro'@'%'\)/ }],
  ['database account: it exists at a host part init cannot write → by hand, said; no item', () => ({ facts: mariadbAdmin(['demo_ro@?']) }), 'api_config.database_account', { absent: true }],
  ['database account: …said under the file', () => ({ facts: mariadbAdmin(['demo_ro@?']) }), 'api_config.v2_env', { after: ['provision.apply'], fact: /init does not create it itself here: the account demo_ro exists in this MariaDB at a host part init cannot write in a statement/ }],
  ["database account: another account's rows are not this one's", () => ({ facts: mariadbAdmin(['demo_rox@%', 'other']) }), 'api_config.database_account', { list: 'change', action: 'mariadb_account' }],
  ['database account: v1 decided over the network → by hand, said', () => ({ facts: mariadbAdmin(), answers: { 'api_config.v1_db_transport': 'tcp' } }), 'api_config.database_account', { absent: true }],
  ['database account: …and the file says why', () => ({ facts: mariadbAdmin(), answers: { 'api_config.v1_db_transport': 'tcp' } }), 'api_config.v1_config', { fact: /init does not create it itself here: API v1 reaches MariaDB over the network, as decided/ }],
  // review d85c7665e6 F7: the reason says what init could not confirm, and the remedy.
  ['database account: privileges init cannot confirm → by hand, with the remedy', () => ({ facts: { ...debianHost(), mariadb: { socket: '/run/mysqld/mysqld.sock', tcp3306: true, admin: { reachable: false, reason: 'not_administrator' } } } }), 'api_config.v2_env', { fact: /init could not confirm that root, through the socket file, may create databases and accounts and grant SELECT \(after a MariaDB upgrade, the command mariadb-upgrade/ }],
  // One API already configured (review d85c7665e6 F3).
  ['other API configured, init not the administrator → no item; its account is used or asked', () => ({ declared: V2_CONFIGURED, ctx: known({ held: { v2: { user: 'web_ro', accepted: true } } }) }), 'api_config.database_account', { absent: true }],
  ['other API configured, its file unreadable as an account → no item', () => ({ facts: mariadbAdmin(['demo_ro']), declared: V2_CONFIGURED }), 'api_config.database_account', { absent: true }],
  ['other API configured: …said under the file still to write', () => ({ facts: mariadbAdmin(['demo_ro']), declared: V2_CONFIGURED }), 'api_config.v1_config', { after: ['provision.apply', 'api_config.v1_db_transport'], fact: /taken from API v2's configuration file, already on this server, when MariaDB still accepts them \(not asked\)/ }],
  ["other API configured, MariaDB accepts its account, init the administrator → init gives THAT account what the new file reads; its password untouched", () => ({ facts: mariadbAdmin(['web_ro@%'], ['web_a']), draft: draft({ databases: { v2: ['web_a'], v1: 'web_b' } }), declared: V2_CONFIGURED, ctx: known({ held: { v2: { user: 'web_ro', accepted: true } } }) }), 'api_config.database_account', { list: 'change', action: 'mariadb_account', after: ['provision.apply', 'api_config.v1_db_transport'], fact: /API v2's configuration file on this server holds this account, and MariaDB accepts its password: nothing about it is asked, and its password is not changed[\s\S]*init creates, empty, the database web_b/ }],
  ['other API configured, accepted: the new file waits for that step, and reads the password from the other file', () => ({ facts: mariadbAdmin(['web_ro']), declared: V2_CONFIGURED, ctx: known({ held: { v2: { user: 'web_ro', accepted: true } } }) }), 'api_config.v1_config', { after: ['provision.apply', 'api_config.v1_db_transport', 'api_config.database_account'], fact: /taken from API v2's configuration file[\s\S]*the password is read from that file, or typed on this terminal/ }],
  ["other API configured, MariaDB REFUSES its file's password, init the administrator → the keep-or-reset decision (never the whole by-hand path)", () => ({ facts: mariadbAdmin(['web_ro']), declared: V2_CONFIGURED, ctx: known({ held: { v2: { user: 'web_ro', accepted: false } } }) }), 'api_config.database_account', { list: 'decision', options: ['keep', 'reset'], defaultOption: 'keep', fact: /web_ro, is already in this server's MariaDB \('web_ro'@'localhost'\), and MariaDB does not accept the password API v2's configuration file on this server holds for it/ }],
  ['other API configured, its account is not in this MariaDB at all → no item (asked)', () => ({ facts: mariadbAdmin(['demo_ro']), declared: V2_CONFIGURED, ctx: known({ held: { v2: { user: 'gone_ro', accepted: false } } }) }), 'api_config.database_account', { absent: true }],
  ['database account: both files written → nothing to create', () => converged(withInstanceAccounts(mariadbAdmin(['demo_ro']))), 'api_config.database_account', { absent: true }],
  // review d85c7665e6 F2: MariaDB refused init's statements in an earlier run — the same act is not simply repeated.
  ['MariaDB refused it last time → a decision: by hand first, or try again', () => ({ facts: mariadbAdmin(), ctx: known({ refused: REFUSED }) }), 'api_config.database_account', { list: 'decision', blocking: false, options: ['by_hand', 'retry'], defaultOption: 'by_hand', action: null, fact: /in an earlier run MariaDB answered ERROR 1819 at line 2: nothing of the API configuration was written then/ }],
  ['…unanswered, the files still wait for it', () => ({ facts: mariadbAdmin(), ctx: known({ refused: REFUSED }) }), 'api_config.v2_env', { after: ['provision.apply', 'api_config.database_account'], fact: /see "the MariaDB account demo_ro: MariaDB refused it in an earlier run" among the decisions/ }],
  ['…answered by hand: the files are written from what the operator types, and say why', () => ({ facts: mariadbAdmin(), ctx: known({ refused: REFUSED }), answers: { 'api_config.database_account': 'by_hand' } }), 'api_config.v2_env', { fact: /init does not create it itself here: in an earlier run MariaDB answered ERROR 1819 at line 2, and you chose to create the databases and the account by hand[\s\S]*the password is typed on this terminal/ }],
  ['…and an account that exists after a refusal gets "by hand" beside keep and reset', () => ({ facts: mariadbAdmin(['demo_ro']), ctx: known({ refused: REFUSED }) }), 'api_config.database_account', { list: 'decision', options: ['keep', 'reset', 'by_hand'], defaultOption: 'keep' }],
  ['no refusal on record: "by hand" is not an answer (a plain change)', () => ({ facts: mariadbAdmin(), answers: { 'api_config.database_account': 'by_hand' } }), 'api_config.database_account', { list: 'change', action: 'mariadb_account' }],
  // web.modules
  ['modules debian missing', () => ({ facts: { ...debianHost(), web: { ...debianHost().web, modules: ['ssl_module', 'proxy_module'] } } }), 'web.modules', { list: 'change', action: 'apache_modules', command: /^a2enmod -q alias proxy_http proxy_fcgi headers rewrite$/ }],
  ['modules el ssl', () => ({ facts: { ...elHost(), web: { ...elHost().web, modules: ['proxy_module', 'proxy_http_module', 'proxy_fcgi_module', 'headers_module', 'rewrite_module'] } } }), 'web.modules', { blocking: true, command: /^dnf install mod_ssl$/ }],
  ['modules el commented', () => ({ facts: { ...elHost(), web: { ...elHost().web, modules: ['ssl_module', 'proxy_module', 'proxy_http_module', 'headers_module', 'rewrite_module'], modulesD: [{ file: '/etc/httpd/conf.modules.d/00-proxy.conf', line: 9, module: 'proxy_fcgi_module', commented: true }] } } }), 'web.modules', { blocking: true, fact: /00-proxy\.conf:9/ }],
  ['modules el gone', () => ({ facts: { ...elHost(), web: { ...elHost().web, modules: ['ssl_module'] } } }), 'web.modules', { blocking: true, command: /dnf reinstall httpd/ }],
  ['modules right', () => ({}), 'web.modules', { list: 'right' }],
  ['modules nginx: absent', () => ({ facts: nginx() }), 'web.modules', { absent: true }],
  // web.manual_lines / nginx_manual_map / vhost
  ['manual lines', () => ({ facts: { ...debianHost(), web: { ...debianHost().web, vhosts: [vhost({ manualLines: [{ line: 7, text: '  Alias /dedalo/publication/server_api/v1 /x' }], ourReference: true })] } } }), `web.manual_lines.${vhostSha8(vhost())}`, { list: 'decision', operatorFile: true, options: ['act', 'manual'], action: 'vhost_manual_removal' }],
  ['manual lines in a file that also needs the include: ONE item (the vhost edit), never two on one file', () => ({ facts: { ...debianHost(), web: { ...debianHost().web, vhosts: [vhost({ manualLines: [{ line: 7, text: '  Alias /dedalo/publication/server_api/v1 /x' }] })] } } }), `web.manual_lines.${vhostSha8(vhost())}`, { absent: true }],
  ['manual lines untrusted', () => ({ facts: { ...debianHost(), web: { ...debianHost().web, vhosts: [vhost({ manualLines: [{ line: 7, text: 'x' }], fileTrust: ['/etc/apache2/sites-available is group-writable'] })] } } }), `web.manual_lines.${vhostSha8(vhost())}`, { blocking: true, fact: /never edited/ }],
  ['nginx hand map, hashed', () => ({ facts: nginx({ foreignMaps: [{ file: '/etc/nginx/conf.d/dedalo_map.conf', line: 1, variable: 'dedalo_auth_key', fileSha: 'b'.repeat(64), standalone: true } as never] }) }), `web.nginx_manual_map.${sha8('/etc/nginx/conf.d/dedalo_map.conf')}`, { list: 'decision', operatorFile: true, options: ['act', 'manual'], action: 'nginx_map_seed' }],
  // RCY-262: onto a host whose host map is already there, the seed is never offered — its render is the seed alone.
  ['nginx hand map, the live host map already there', () => ({ facts: nginx({ foreignMaps: [{ file: '/etc/nginx/conf.d/dedalo_map.conf', line: 1, variable: 'dedalo_auth_key', fileSha: 'b'.repeat(64), standalone: true } as never] }), declared: { ...declaredFresh(), hostShared: { ...declaredFresh().hostShared, hostMap: ['/var/lib/dedalo_publication_host/_host/nginx_map/dedalo_media_map.nginx.conf'] } } }), `web.nginx_manual_map.${sha8('/etc/nginx/conf.d/dedalo_map.conf')}`, { blocking: true, options: ['manual'], fact: /the host map is already there \(\/var\/lib\/dedalo_publication_host\/_host\/nginx_map\/dedalo_media_map\.nginx\.conf\): init seeds it from a hand map only onto a host that has none/, command: /^remove the three map blocks from \/etc\/nginx\/conf\.d\/dedalo_map\.conf by hand/ }],
  ['nginx hand map, only a _seed.json there', () => ({ facts: nginx({ foreignMaps: [{ file: '/etc/nginx/conf.d/dedalo_map.conf', line: 1, variable: 'dedalo_auth_key', fileSha: 'b'.repeat(64), standalone: true } as never] }), declared: { ...declaredFresh(), hostShared: { ...declaredFresh().hostShared, hostMap: ['/var/lib/dedalo_publication_host/_host/nginx_map/contrib/_seed.json'] } } }), `web.nginx_manual_map.${sha8('/etc/nginx/conf.d/dedalo_map.conf')}`, { blocking: true, options: ['manual'] }],
  ['nginx hand map, not hashed', () => ({ facts: nginx({ foreignMaps: [{ file: '/etc/nginx/nginx.conf', line: 30, variable: 'dedalo_svg_csp' }] }) }), `web.nginx_manual_map.${sha8('/etc/nginx/nginx.conf')}`, { blocking: true, fact: /did not hash/ }],
  ['nginx hand map, unparsable', () => ({ facts: nginx({ foreignMaps: [{ file: '/etc/nginx/nginx.conf', line: 30, variable: 'dedalo_svg_csp', fileSha: 'b'.repeat(64), parseProblem: 'a fourth map' } as never] }) }), `web.nginx_manual_map.${sha8('/etc/nginx/nginx.conf')}`, { blocking: true, fact: /a fourth map/ }],
  ['nginx our own map file is not foreign', () => ({ facts: nginx({ foreignMaps: [{ file: '/etc/nginx/conf.d/dedalo_media_map.conf', line: 1, variable: 'dedalo_auth_key' }] }) }), `web.nginx_manual_map.${sha8('/etc/nginx/conf.d/dedalo_media_map.conf')}`, { absent: true }],
  ['vhost reference', () => ({}), `web.vhost.${vhostSha8(vhost())}`, { list: 'decision', operatorFile: true, options: ['act', 'manual'], action: 'vhost_reference', command: /^IncludeOptional \/etc\/dedalo_publication_host\/demo\/web\.apache\.conf$/ }],
  ['vhost reference nginx', () => ({ facts: nginx() }), `web.vhost.${vhostSha8(nginx().web.vhosts[0] as never)}`, { command: /^include \/etc\/dedalo_publication_host\/demo\/web\.nginx\.con\[f\];$/ }],
  ['vhost present', () => converged(), `web.vhost.${vhostSha8(vhost())}`, { list: 'right' }],
  ['vhost untrusted', () => ({ facts: { ...debianHost(), web: { ...debianHost().web, vhosts: [vhost({ fileTrust: ['owned by uid 1002'] })] } } }), `web.vhost.${vhostSha8(vhost())}`, { blocking: true }],
  // web.nginx_map / web.logs
  ['nginx map conf_d', () => ({ facts: nginx() }), 'web.nginx_map', { list: 'right', fact: /one map serves every instance/ }],
  // The work system's own map (Dédalo's installer placed it, C7 S3 F2): said on the host map's row, never a decision.
  ['nginx installer map, before the first push', () => ({ facts: nginx({ installerMaps: [{ file: '/etc/nginx/dedalo/museo/media_protection_map.conf', include: '/etc/nginx/conf.d/dedalo-00-media-map.conf', hostMap: 'none' }] }) }), 'web.nginx_map', { list: 'right', action: null, fact: /the work system's own media map \(\/etc\/nginx\/dedalo\/museo\/media_protection_map\.conf, loaded by \/etc\/nginx\/conf\.d\/dedalo-00-media-map\.conf, which Dédalo's installer wrote\) is left exactly as it is; until the first rules push it is the only media map nginx loads$/ }],
  ['nginx installer map, the same as the host map', () => ({ facts: nginx({ installerMaps: [{ file: '/etc/nginx/dedalo/museo/media_protection_map.conf', include: '/etc/nginx/conf.d/dedalo-00-media-map.conf', hostMap: 'same' }] }) }), 'web.nginx_map', { list: 'right', fact: /is left exactly as it is; it and the host map are the same map, so nginx loading both changes nothing$/ }],
  ['nginx installer map, differing', () => ({ facts: nginx({ installerMaps: [{ file: '/etc/nginx/dedalo/museo/media_protection_map.conf', include: '/etc/nginx/conf.d/dedalo-00-media-map.conf', hostMap: 'differs', inEffect: '/var/lib/x/live.conf' }] }) }), 'web.nginx_map', { list: 'right', fact: /is left exactly as it is; it and the host map differ, and nginx uses the one it loads last: \/var\/lib\/x\/live\.conf$/ }],
  ['nginx installer map is no hand map', () => ({ facts: nginx({ installerMaps: [{ file: '/etc/nginx/dedalo/museo/media_protection_map.conf', include: '/etc/nginx/conf.d/dedalo-00-media-map.conf', hostMap: 'none' }] }) }), `web.nginx_manual_map.${sha8('/etc/nginx/dedalo/museo/media_protection_map.conf')}`, { absent: true }],
  ['nginx hand map an include names: only its blocks go', () => ({ facts: nginx({ foreignMaps: [{ file: '/etc/nginx/maps/dedalo.conf', line: 4, variable: 'dedalo_auth_key', fileSha: 'b'.repeat(64), standalone: false, namedBy: '/etc/nginx/nginx.conf:31' } as never] }) }), `web.nginx_manual_map.${sha8('/etc/nginx/maps/dedalo.conf')}`, { list: 'decision', action: 'nginx_map_seed', fact: /the three map blocks are removed from \/etc\/nginx\/maps\/dedalo\.conf \(backed up\); the file itself stays: \/etc\/nginx\/nginx\.conf:31 includes it by name, and nginx refuses its configuration when a file named that way is missing$/ }],
  ['nginx hand map: why the two become one (what nginx really does)', () => ({ facts: nginx({ foreignMaps: [{ file: '/etc/nginx/conf.d/dedalo_map.conf', line: 1, variable: 'dedalo_auth_key', fileSha: 'b'.repeat(64), standalone: true } as never] }) }), `web.nginx_manual_map.${sha8('/etc/nginx/conf.d/dedalo_map.conf')}`, { fact: /nginx would load this map and the host map together and use only the later one[^\n]*\n\/etc\/nginx\/conf\.d\/dedalo_map\.conf holds only those maps: it is removed \(backed up\)$/ }],
  ['nginx map none', () => ({ facts: nginx({ confDInHttp: false }) }), 'web.nginx_map', { list: 'decision', optional: true, blocking: false, command: /^include \/etc\/nginx\/conf\.d\/dedalo_media_map\.conf;$/ }],
  [
    'nginx map none by choice',
    () => ({ facts: nginx(), draft: draft({ web: { nginx_map: 'none' } }) }),
    'web.nginx_map',
    { list: 'right', fact: /stays yours/ },
  ],
  ['logs outside', () => ({ facts: { ...debianHost(), web: { ...debianHost().web, vhosts: [vhost({ errorLog: '/var/log/apache2/example.err' })] } } }), 'web.logs', { list: 'decision', optional: true, after: ['provision.apply'] }],
  // C6 (every OS): a stock vhost logs into the distribution's log directory, which the web server package's own rotation covers.
  ['logs rotated by the distribution: right, not asked', () => ({ facts: { ...debianHost(), web: { ...debianHost().web, logRotation: { file: '/etc/logrotate.d/apache2', patterns: ['/var/log/apache2/*.log'] }, vhosts: [vhost({ errorLog: '/var/log/apache2/example.org_error.log', accessLogs: ['/var/log/apache2/example.org_access.log'] })] } } }), 'web.logs', { list: 'right', fact: /\/var\/log\/apache2\/example\.org_error\.log: rotated by the distribution's own \/etc\/logrotate\.d\/apache2 \(\/var\/log\/apache2\/\*\.log\); it stays where it is[\s\S]*no log directory or rotation of this site's own is provisioned/ }],
  ['logs in the distribution directory under a name its rotation does NOT match: still asked', () => ({ facts: { ...debianHost(), web: { ...debianHost().web, logRotation: { file: '/etc/logrotate.d/apache2', patterns: ['/var/log/apache2/*.log'] }, vhosts: [vhost({ errorLog: '/var/log/apache2/example.err' })] } } }), 'web.logs', { list: 'decision', optional: true }],
  ['logs in the distribution directory, no package rotation file read: still asked (never assumed)', () => ({ facts: { ...debianHost(), web: { ...debianHost().web, logRotation: null, vhosts: [vhost({ errorLog: '/var/log/apache2/example.org_error.log' })] } } }), 'web.logs', { list: 'decision', optional: true }],
  ['logs: a ${VARIABLE} init could not resolve — asked, and said NOT KNOWN (never "nothing rotates it")', () => ({ facts: { ...debianHost(), web: { ...debianHost().web, logRotation: { file: '/etc/logrotate.d/apache2', patterns: ['/var/log/apache2/*.log'] }, vhosts: [vhost({ errorLog: '${APACHE_LOG_DIR}/example.org_error.log' })] } } }), 'web.logs', { list: 'decision', fact: /\$\{APACHE_LOG_DIR\}\/example\.org_error\.log — where this leads is not known: it holds a variable init could not resolve/ }],
  ['logs: the vhost names none of its own — right, and no directory of the site is provisioned', () => ({ facts: { ...debianHost(), web: { ...debianHost().web, vhosts: [vhost({ errorLog: null, accessLogs: [] })] } } }), 'web.logs', { list: 'right', fact: /the vhost names no log file of its own: the site logs with the web server[\s\S]*no log directory or rotation of this site's own is provisioned/ }],
  ['logs right', () => ({}), 'web.logs', { list: 'right', fact: /logrotate\.d\/dedalo_demo_web rotates \/var\/log\/apache2\/example\.org/ }],
  // owner decision 1(c): a log under the home is never the default; under a sandboxed unit (Ubuntu 26.04's
  // ProtectHome=read-only apache2.service) the unit cannot start, so nothing can be skipped.
  // Not sandboxed, the server runs: a recommendation, so OPTIONAL — `skip` must never drop init.keep_ref
  // (a skippable required item refused the whole run, measured 2026-11-28).
  ['logs in the home', () => ({ facts: { ...debianHost(), web: { ...debianHost().web, vhosts: [vhost({ errorLog: `${HOME}/logs/error.log` })] } } }), 'web.logs', { list: 'decision', optional: true, blocking: false, defaultOption: 'manual', options: ['manual', 'skip'], fact: /site account controls.*recommended, not required/ }],
  // Every target is a name the stanza's `*.log` glob rotates: Apache's `error_log` becomes `error.log`.
  ['logs in the home, apache names', () => ({ facts: { ...debianHost(), web: { ...debianHost().web, vhosts: [vhost({ errorLog: `${HOME}/logs/error_log`, accessLogs: [`${HOME}/logs/access_log`] })] } } }), 'web.logs', { command: /^\/home\/example\.org\/logs\/error_log → \/var\/log\/apache2\/example\.org\/error\.log$/ }],
  // Inside the site directory under a name the glob misses: not rotated, so not right.
  ['logs in the dir, unrotated name', () => ({ facts: { ...debianHost(), web: { ...debianHost().web, vhosts: [vhost({ errorLog: '/var/log/apache2/example.org/error_log' })] } } }), 'web.logs', { list: 'decision', optional: true, defaultOption: 'skip', fact: /error_log — not rotated/, command: /^\/var\/log\/apache2\/example\.org\/error_log → \/var\/log\/apache2\/example\.org\/error\.log$/ }],
  ['logs in a subdirectory of the dir', () => ({ facts: { ...debianHost(), web: { ...debianHost().web, vhosts: [vhost({ errorLog: '/var/log/apache2/example.org/old/error.log' })] } } }), 'web.logs', { list: 'decision', fact: /not one below it/, command: /→ \/var\/log\/apache2\/example\.org\/error\.log$/ }],
  ['logs piped and to syslog: not files, never moved', () => ({ facts: { ...debianHost(), web: { ...debianHost().web, vhosts: [vhost({ errorLog: 'syslog:local1', accessLogs: ['/var/log/apache2/example.org/access.log', '|/usr/bin/rotatelogs /x/%Y.log 86400'] })] } } }), 'web.logs', { list: 'right', fact: /syslog:local1: not a file/ }],
  ['logs normalized path', () => ({ facts: { ...debianHost(), web: { ...debianHost().web, vhosts: [vhost({ errorLog: '/var/log/apache2/example.org//error.log' })] } } }), 'web.logs', { list: 'right' }],
  ['logs in the home, sandboxed unit', () => ({ facts: { ...debianHost(), web: { ...debianHost().web, unitSandbox: { ...SANDBOX, protectHome: 'read-only' }, vhosts: [vhost({ errorLog: `${HOME}/logs/error.log` })] } } }), 'web.logs', { list: 'decision', blocking: true, options: ['manual'], fact: /ProtectHome=.*cannot start/ }],
  // verify / pair / keep_ref
  ['verify after changes', () => ({}), 'verify.agent', { list: 'change', action: 'verify_agent' }],
  ['verify converged', () => converged(), 'verify.agent', { list: 'right', action: 'verify_agent' }],
  ['pair instructions', () => ({ ctx: { args: args({ noPair: true }) } }), 'pair.instructions', { list: 'decision' }],
  ['pair engine', () => converged(), 'pair.engine', { list: 'change', action: 'pair' }],
  ['keep ref', () => ({}), 'init.keep_ref', { list: 'change', action: 'keep_ref' }],
  ['keep ref no source', () => ({ ctx: { source: null } }), 'init.keep_ref', { list: 'right' }],
  // v2-only (no v1 block in the draft, or apis 'v2_only'): no PHP item at all.
  ['apis v1+v2', () => ({}), 'declaration.apis', { list: 'right', fact: /^v1 and v2: the Publication API v1 \(legacy/ }],
  ['apis v2 only', () => ({ draft: v2Draft() }), 'declaration.apis', { list: 'right', fact: /^v2 only: no PHP anywhere/ }],
  ['apis v2 only, said by apis', () => ({ draft: v2Draft({ apis: 'v2_only' }) }), 'declaration.apis', { list: 'right', fact: /^v2 only/ }],
  ['v2 only: no php mode', () => ({ draft: v2Draft() }), 'host.php_mode', { absent: true }],
  ['v2 only: no fpm install, even with none installed', () => ({ facts: { ...debianHost(), fpm: [] }, draft: v2Draft() }), 'host.fpm_install', { absent: true }],
  ['v2 only: no fpm cli', () => ({ draft: v2Draft() }), 'host.fpm_cli', { absent: true }],
  ['v2 only: no remi label', () => ({ facts: elHost(), draft: v2Draft() }), 'host.remi_label', { absent: true }],
  ['v2 only: no fpm decision with several installs', () => ({ facts: { ...elHost(), fpm: [remiFpm('8.2'), remiFpm('8.4')] }, draft: v2Draft() }), 'declaration.fpm', { absent: true }],
  ['v2 only: no v1 account decision', () => ({ draft: v2Draft() }), 'declaration.v1_user', { absent: true }],
  ['v2 only: no v1 account', () => ({ draft: v2Draft() }), 'account.v1_user', { absent: true }],
  ['v2 only: no v1 db transport', () => ({ facts: { ...elHost(), mariadb: { socket: null, tcp3306: true, admin: { reachable: false, reason: 'no_socket' } } }, draft: v2Draft() }), 'api_config.v1_db_transport', { absent: true }],
  ['v2 only: no v1 db connect boolean', () => ({ facts: { ...elHost(), mariadb: { socket: null, tcp3306: true, admin: { reachable: false, reason: 'no_socket' } } }, draft: v2Draft() }), 'selinux.db_connect', { absent: true }],
  ['v2 only: no v1 config', () => ({ draft: v2Draft() }), 'api_config.v1_config', { absent: true }],
  ['v2 only: the v2 env stays', () => ({ draft: v2Draft() }), 'api_config.v2_env', { list: 'change', action: 'v2_env' }],
  ['v2 only: proxy_fcgi is not needed', () => ({ facts: { ...debianHost(), web: { ...debianHost().web, modules: ['ssl_module', 'alias_module', 'proxy_module', 'proxy_http_module', 'headers_module', 'rewrite_module'] } }, draft: v2Draft() }), 'web.modules', { list: 'right', fact: /^ssl, alias, proxy, proxy_http, headers, rewrite are loaded$/ }],
  ['v1: proxy_fcgi is needed', () => ({ facts: { ...debianHost(), web: { ...debianHost().web, modules: ['ssl_module', 'alias_module', 'proxy_module', 'proxy_http_module', 'headers_module', 'rewrite_module'] } } }), 'web.modules', { list: 'change', command: /^a2enmod -q proxy_fcgi$/ }],
  ['v2 only: keeps no v1 sample', () => ({ draft: v2Draft() }), 'init.keep_ref', { list: 'change', fact: /the v2 API's sample/ }],
];

function sha8(text: string): string {
  return new Bun.CryptoHasher('sha256').update(text).digest('hex').slice(0, 8);
}

describe('compare: one row per §4.3 branch', () => {
  for (const [name, scn, id, want] of ROWS) {
    test(`${id}: ${name}`, () => {
      const { get } = run(scn());
      const row = get(id);
      if (want.absent) {
        expect(row).toBeUndefined();
        return;
      }
      if (row === undefined) throw new Error(`${id} not emitted`);
      if (want.list !== undefined) expect(row.list).toBe(want.list);
      if (want.blocking !== undefined) expect(row.blocking).toBe(want.blocking);
      if (want.hostWide !== undefined) expect(row.hostWide).toBe(want.hostWide);
      if (want.operatorFile !== undefined) expect(row.operatorFile).toBe(want.operatorFile);
      if (want.optional !== undefined) expect(row.optional).toBe(want.optional);
      if (want.options !== undefined) expect(row.options?.map(option => option.id)).toEqual([...want.options]);
      if (want.defaultOption !== undefined) expect(row.defaultOption).toBe(want.defaultOption);
      if (want.fact !== undefined) expect(row.facts.join('\n')).toMatch(want.fact);
      if (want.command !== undefined) expect(row.commands.some(command => (want.command as RegExp).test(command))).toBe(true);
      if (want.noCommand !== undefined) expect(row.commands.filter(command => (want.noCommand as RegExp).test(command))).toEqual([]);
      if (want.action !== undefined) expect(row.action?.kind ?? null).toBe(want.action);
      if (want.after !== undefined) expect([...row.after].sort()).toEqual([...want.after].sort());
      if (row.blocking) expect(row.list).not.toBe('right');
    });
  }
});

/* ── laws over every item ────────────────────────────────────────────────────────────── */

describe('compare: a dual-stack site (address-family twins, draft.ts vhostTwins)', () => {
  const V6 = '/etc/apache2/sites-available/example.org-v6.conf';
  const v4 = (patch: Parameters<typeof vhost>[0] = {}) => vhost({ addresses: ['0.0.0.0'], ...patch });
  const v6 = (patch: Parameters<typeof vhost>[0] = {}) => vhost({ addresses: ['[::]'], realpath: V6, file: V6, fileSha: 'b'.repeat(64), ...patch });
  const site = (...vhosts: ReturnType<typeof vhost>[]): Scn => ({ facts: { ...debianHost(), web: { ...debianHost().web, vhosts } } });

  test('twins in TWO files: one web.vhost item per file — its own path, sha, opener, transaction; the ids differ', () => {
    const { get, items, completion } = run(site(v4(), v6()));
    expect(completion.decisions.find(row => row.id === 'declaration.vhost')).toBeUndefined();
    const ids = items.filter(row => row.id.startsWith('web.vhost.')).map(row => row.id);
    expect(ids).toEqual([`web.vhost.${vhostSha8(v4())}`, `web.vhost.${vhostSha8(v6())}`]);
    const first = get(ids[0] as string);
    const second = get(ids[1] as string);
    expect(first?.action).toEqual({ kind: 'vhost_reference', path: v4().realpath, beforeSha: 'a'.repeat(64), server: 'apache', edit: 'reference', line: 2 });
    expect(second?.action).toEqual({ kind: 'vhost_reference', path: V6, beforeSha: 'b'.repeat(64), server: 'apache', edit: 'reference', line: 2 });
    for (const row of [first, second]) {
      expect(row).toMatchObject({ list: 'decision', operatorFile: true, defaultOption: 'act' });
      expect(row?.facts.join('\n')).toContain('serve one site on two address families: each block gets the include, one configtest-and-rollback transaction per file');
    }
    // The report names both blocks, every address.
    expect(get('declaration.vhost')?.facts[0]).toBe(`${v4().realpath}:2 port 443 on 0.0.0.0 (TLS) + ${V6}:2 port 443 on [::] (TLS)`);
  });

  test('twins in ONE file: ONE item, both openers (alsoLines), a diff with both insertions; the reference text is what web_edit inserts at each', () => {
    const { items, get } = run(site(vhost({ addresses: ['*'], line: 2 }), vhost({ addresses: ['[::]'], line: 20 })));
    expect(items.filter(row => row.id.startsWith('web.vhost.')).map(row => row.id)).toEqual([`web.vhost.${vhostSha8(vhost())}`]);
    const row = get(`web.vhost.${vhostSha8(vhost())}`);
    expect(row?.action).toEqual({ kind: 'vhost_reference', path: vhost().realpath, beforeSha: 'a'.repeat(64), server: 'apache', edit: 'reference', line: 2, alsoLines: [20] });
    const hunks = (row?.diff?.unified ?? '').split('\n').filter(line => line.startsWith('@@'));
    expect(hunks).toEqual(['@@ -2,0 +3,2 @@', '@@ -20,0 +23,2 @@']);
    const text = ['<VirtualHost *:443>', '  ServerName example.org', '</VirtualHost>', '<VirtualHost [::]:443>', '  ServerName example.org', '</VirtualHost>', ''].join('\n');
    const both = insertApacheReference(insertApacheReference(text, INSTANCE, '/etc/dedalo_publication_host/demo/web.apache.conf', 4), INSTANCE, '/etc/dedalo_publication_host/demo/web.apache.conf', 1);
    expect(both.split('\n').filter(line => line.trim() === row?.commands?.[1])).toHaveLength(2);
  });

  test('a twin that already holds the reference: right for it, the item only for the other (in its file, or alone in a shared file)', () => {
    const split = run(site(v4({ ourReference: true }), v6()));
    expect(split.get(`web.vhost.${vhostSha8(v4())}`)?.list).toBe('right');
    expect(split.get(`web.vhost.${vhostSha8(v6())}`)?.list).toBe('decision');
    const shared = run(site(vhost({ addresses: ['*'], ourReference: true }), vhost({ addresses: ['[::]'], line: 20 })));
    expect(shared.get(`web.vhost.${vhostSha8(vhost())}`)?.action).toEqual({ kind: 'vhost_reference', path: vhost().realpath, beforeSha: 'a'.repeat(64), server: 'apache', edit: 'reference', line: 20 });
    const done = run(site(v4({ ourReference: true }), v6({ ourReference: true })));
    expect([done.get(`web.vhost.${vhostSha8(v4())}`)?.list, done.get(`web.vhost.${vhostSha8(v6())}`)?.list]).toEqual(['right', 'right']);
  });

  test("a twin's own hand-written lines, an untrusted twin file, and a twin's logs are judged like the chosen vhost's", () => {
    // One file, one transaction: the twin's own lines go in the SAME edit as its include.
    const manual = run(site(v4(), v6({ manualLines: [{ line: 5, text: '  Alias /dedalo/publication/server_api/v1 /x' }] })));
    expect(manual.get(`web.manual_lines.${vhostSha8(v6())}`)).toBeUndefined();
    expect(manual.get(`web.vhost.${vhostSha8(v6())}`)?.action).toEqual({ kind: 'vhost_reference', path: V6, beforeSha: 'b'.repeat(64), server: 'apache', edit: 'reference', line: 2, removeLines: [5] });
    expect(manual.get(`web.vhost.${vhostSha8(v6())}`)?.diff?.unified).toContain('-  Alias /dedalo/publication/server_api/v1 /x');
    // The same lines in a file whose include is already there: the removal is its own item.
    const alone = run(site(v4(), v6({ ourReference: true, manualLines: [{ line: 5, text: '  Alias /dedalo/publication/server_api/v1 /x' }] })));
    expect(alone.get(`web.manual_lines.${vhostSha8(v6())}`)?.action).toEqual({ kind: 'vhost_manual_removal', path: V6, beforeSha: 'b'.repeat(64), server: 'apache', edit: 'remove_manual', lines: [5] });
    const untrusted = run(site(v4(), v6({ fileTrust: ['owned by uid 1002'] })));
    expect(untrusted.get(`web.vhost.${vhostSha8(v6())}`)).toMatchObject({ blocking: true });
    expect(untrusted.get(`web.vhost.${vhostSha8(v4())}`)?.list).toBe('decision');
    const logs = run(site(v4(), v6({ errorLog: '/var/log/apache2/example.err' }))).get('web.logs');
    expect(logs?.list).toBe('decision');
    expect(logs?.facts).toContain(`${V6}: /var/log/apache2/example.err`);
  });

  test('web.logs: moved logs never merge — not with each other, not with a log the site already writes there', () => {
    const scn = (errorLog: string, accessLogs: string[]) => ({ facts: { ...debianHost(), web: { ...debianHost().web, vhosts: [vhost({ errorLog, accessLogs })] } } });
    const both = run(scn(`${HOME}/logs/error_log`, [`${HOME}/logs/error.log`])).get('web.logs');
    expect(both?.commands).toEqual([`${HOME}/logs/error_log → /var/log/apache2/example.org/error.log`, `${HOME}/logs/error.log → /var/log/apache2/example.org/error-2.log`]);
    const kept = run(scn(`${HOME}/logs/error_log`, ['/var/log/apache2/example.org/error.log'])).get('web.logs');
    expect(kept?.commands).toEqual([`${HOME}/logs/error_log → /var/log/apache2/example.org/error-2.log`]);
    // A name with no log suffix at all gets one.
    const bare = run(scn('/var/log/apache2/example.err', [])).get('web.logs');
    expect(bare?.commands).toEqual(['/var/log/apache2/example.err → /var/log/apache2/example.org/example.err.log']);
  });

  test('a :80 redirect-only block beside the site gets nothing', () => {
    const redirect = vhost({ port: 80, ssl: false, redirectOnly: true, addresses: ['*', '[::]'], realpath: '/etc/apache2/sites-available/example.org.conf' });
    const { items } = run(site(redirect, vhost({ addresses: ['*', '[::]'] })));
    expect(items.filter(row => row.id.startsWith('web.vhost.')).map(row => row.id)).toEqual([`web.vhost.${vhostSha8(vhost())}`]);
  });
});

describe('compare: no trap answer', () => {
  test('a required item offering skip is refused where it is built; an optional one may offer it', () => {
    const skip = {
      id: 'skip',
      label: 'leave it',
      resolves: 'skip' as const,
      effect: 'what choosing it does',
    };
    expect(() => assertNoSkipTrap('web.logs', [skip], false)).toThrow(/required yet offers 'skip'/);
    expect(() => assertNoSkipTrap('web.logs', [skip], true)).not.toThrow();
    expect(() =>
      assertNoSkipTrap(
        'x.y',
        [{ id: 'keep', label: 'keep', resolves: 'skip', effect: 'what choosing it does' }],
        false,
      ),
    ).toThrow(/'keep'/);
  });
  test('over every scenario of this file: no required item offers an option that resolves skip', () => {
    const traps = ALL.filter(row => !row.optional && (row.options ?? []).some(option => option.resolves === 'skip')).map(row => row.id);
    expect(ALL.length).toBeGreaterThan(100); // the census is not vacuous
    expect([...new Set(traps)]).toEqual([]);
  });
});

describe('compare: no trap answer, across items (review of 1f882bd3bb)', () => {
  const skip = {
    id: 'skip',
    label: 'leave it',
    resolves: 'skip' as const,
    effect: 'nothing is changed',
  };
  const row = (
    id: string,
    optional: boolean,
    after: string[] = [],
    options: readonly (typeof BY_HAND)[] = [BY_HAND],
  ) => ({ id, optional, after, options });

  test('a required item running after a skippable optional one is a trap — directly or through another item', () => {
    const logs = row('web.logs', true, [], [BY_HAND, skip]);
    expect(skipTrapChains([logs, row('init.keep_ref', false, ['web.logs'])])).toEqual([
      "required 'init.keep_ref' runs after optional 'web.logs', which may be skipped: skipping it would refuse the whole run",
    ]);
    // Through an optional item that is not itself skippable: run.ts drops it too, and the required one after it.
    expect(
      skipTrapChains([
        logs,
        row('pair.engine', true, ['web.logs']),
        row('init.keep_ref', false, ['pair.engine']),
      ]),
    ).toHaveLength(1);
    // Not a trap: an optional item after it; a required item after an optional one that cannot be skipped.
    expect(skipTrapChains([logs, row('pair.engine', true, ['web.logs'])])).toEqual([]);
    expect(
      skipTrapChains([row('pair.engine', true), row('init.keep_ref', false, ['pair.engine'])]),
    ).toEqual([]);
  });

  test('over every list of this file: no required item runs after a skippable one (and skippable items ARE emitted)', () => {
    expect(LISTS.length).toBeGreaterThan(100);
    expect([...new Set(LISTS.flatMap((list) => skipTrapChains(list)))]).toEqual([]);
    const skippable = new Set(
      ALL.filter(
        (item) =>
          item.optional && (item.options ?? []).some((option) => option.resolves === 'skip'),
      ).map((item) => item.id),
    );
    for (const id of ['web.logs', 'host.fapolicyd_mounts', 'web.nginx_map'])
      expect(skippable).toContain(id);
  });
});

describe('compare: every question explains itself (clarity plan §3.2)', () => {
  const decisions = () => ALL.filter((row) => row.list === 'decision');

  test('where an item is built: a decision without a why, an option without an effect, or no recommended option is refused', () => {
    const option = { id: 'act', label: 'Do it', resolves: 'act' as const, effect: 'init does it' };
    const ok = {
      id: 'x.y',
      list: 'decision' as const,
      title: 'a thing to settle',
      why: 'it matters because',
      options: [option],
      defaultOption: 'act',
    };
    expect(explainProblems(ok)).toEqual([]);
    expect(() => assertExplained(ok)).not.toThrow();
    expect(() => assertExplained({ ...ok, why: undefined })).toThrow(
      /'x\.y' does not explain itself: a decision must say why it matters/,
    );
    expect(() => assertExplained({ ...ok, why: '  ' })).toThrow(/why it matters/);
    expect(() => assertExplained({ ...ok, why: 'A thing to settle' })).toThrow(
      /only repeats its title/,
    );
    expect(() => assertExplained({ ...ok, options: [{ ...option, effect: '' }] })).toThrow(
      /option 'act' does not say what choosing it does/,
    );
    expect(() => assertExplained({ ...ok, options: [{ ...option, effect: 'do it' }] })).toThrow(
      /only repeats its label/,
    );
    expect(() => assertExplained({ ...ok, defaultOption: undefined })).toThrow(
      /marks no recommended option and does not say why/,
    );
    expect(() => assertExplained({ ...ok, defaultOption: 'other' })).toThrow(
      /'other' is not one of its options/,
    );
    expect(() => assertExplained({ ...ok, noRecommendation: 'init cannot tell' })).toThrow(
      /both recommends an option and says it recommends none/,
    );
    expect(() =>
      assertExplained({ ...ok, defaultOption: undefined, noRecommendation: 'init cannot tell' }),
    ).not.toThrow();
    // An option on a `change` item explains itself too; a `right` item needs no why.
    expect(() =>
      assertExplained({
        ...ok,
        list: 'change',
        why: undefined,
        options: [{ ...option, effect: ' ' }],
      }),
    ).toThrow(/effect/);
    expect(() => assertExplained({ id: 'x.y', list: 'right', title: 't' })).not.toThrow();
  });

  test('compare REFUSES to build a list holding a question that does not explain itself (the rule runs where items are built, not only in this census)', () => {
    const facts = debianHost();
    const completion = completeDraft(draft(), facts, {
      existing: null,
      answers: new Map(),
      declared: declaredFresh(),
    });
    const port = {
      id: 'declaration.fpm' as const,
      area: 'declaration' as const,
      title: 'the PHP-FPM',
      facts: [],
      commands: [],
      blocking: false,
    };
    const option = {
      id: 'port-3101',
      label: 'Use port 3101',
      resolves: 'act' as const,
      effect: 'v2 listens on 3101',
    };
    const withDecision = (decision: object) => () =>
      compare(
        facts,
        { ...completion, decisions: [decision as never] },
        declaredFresh(),
        compareCtx(),
      );
    expect(withDecision({ ...port, options: [option], defaultOption: 'port-3101' })).not.toThrow();
    expect(
      withDecision({ ...port, options: [{ ...option, effect: '' }], defaultOption: 'port-3101' }),
    ).toThrow(
      /'declaration\.fpm' does not explain itself: option 'port-3101' does not say what choosing it does/,
    );
    expect(withDecision({ ...port, options: [option] })).toThrow(
      /marks no recommended option and does not say why/,
    );
    expect(
      withDecision({ ...port, why: ' ', options: [option], defaultOption: 'port-3101' }),
    ).toThrow(/a decision must say why it matters/);
  });

  test('over every scenario of this file: every decision has its why, every option its effect, and exactly one recommended option or the reason there is none', () => {
    expect(decisions().length).toBeGreaterThan(150); // the census is not vacuous
    expect([
      ...new Set(
        ALL.flatMap((row) => explainProblems(row).map((problem) => `${row.id}: ${problem}`)),
      ),
    ]).toEqual([]);
    // What the contract MEANS, measured on the items themselves (not through explainProblems):
    for (const row of decisions()) {
      expect((row.why ?? '').length, `${row.id} why`).toBeGreaterThan(30);
      for (const option of row.options ?? [])
        expect(option.effect.length, `${row.id}=${option.id} effect`).toBeGreaterThan(30);
      const recommended = (row.options ?? []).filter((option) => option.id === row.defaultOption);
      expect(
        recommended.length + (row.noRecommendation === undefined ? 0 : 1),
        `${row.id} recommended`,
      ).toBe(1);
    }
    // The only decision that recommends nothing: several vhosts and no single TLS one to prefer.
    const twoTls = run({
      facts: {
        ...debianHost(),
        web: {
          ...debianHost().web,
          vhosts: [
            vhost(),
            vhost({ port: 8443, realpath: '/etc/apache2/sites-enabled/other.conf' }),
          ],
        },
      },
    }).get('declaration.vhost');
    expect(twoTls).toMatchObject({
      list: 'decision',
      noRecommendation:
        'init cannot tell which of these blocks is the public site: several of them use TLS',
    });
    expect(twoTls?.defaultOption).toBeUndefined();
    expect(classifyDecision(twoTls as ComparedItem)).toEqual({ kind: 'choose', enter: null });
    expect([
      ...new Set(
        decisions()
          .filter((row) => row.noRecommendation !== undefined)
          .map((row) => row.id),
      ),
    ]).toEqual(['declaration.vhost']);
    // Every kind of answer is exercised: an acting choice, by hand, leave it, a typed confirmation.
    const options = decisions().flatMap((row) => row.options ?? []);
    for (const resolves of ['act', 'manual', 'skip', 'relocate', 'replace'])
      expect(
        options.some((option) => option.resolves === resolves),
        resolves,
      ).toBe(true);
    expect(options.some((option) => option.confirm === 'typed')).toBe(true);
  });

  test('the why table has no stale key, and every decision this file produced found its why there or stated its own', () => {
    for (const key of WHY_KEYS) {
      const known = key.endsWith('.')
        ? (ITEM_ID_FAMILIES as readonly string[]).includes(key)
        : (ITEM_IDS as readonly string[]).includes(key);
      expect(known, `item_text.ts WHY key '${key}'`).toBe(true);
    }
    const used = new Set(
      decisions()
        .filter((row) => row.why === whyOf(row.id))
        .map((row) => ITEM_ID_FAMILIES.find((prefix) => row.id.startsWith(prefix)) ?? row.id),
    );
    // A key no scenario reaches as a decision is not proved by this census: name them, shrink-only.
    const unproved = WHY_KEYS.filter((key) => !used.has(key)).sort();
    expect(unproved).toEqual([...UNPROVED_WHY]);
  });

  test('the MariaDB account that already exists: the answer that resets its password is the ONLY typed one, and the only one that may alter (owner decision 2026-11-30)', () => {
    const decision = run({ facts: mariadbAdmin(['demo_ro']) }).get('api_config.database_account');
    if (decision === undefined) throw new Error('api_config.database_account not emitted');
    expect(decision.options?.map(option => [option.id, option.resolves, option.confirm ?? null])).toEqual([['keep', 'act', null], ['reset', 'act', 'typed']]);
    expect(decision.defaultOption).toBe('keep');
    // Enter alone never settles it (a typed answer is among the options); no option leaves it undone.
    expect(classifyDecision(decision)).toEqual({ kind: 'typed', enter: null });
    expect(decision.options?.some(option => option.resolves === 'skip' || option.resolves === 'manual')).toBe(false);
    expect(typedMarkProblems(decision)).toEqual([]);
    // MUTATION: the same decision with the mark taken off `reset` is refused by the producers' gate…
    const unmarked = { ...decision, options: decision.options?.map(({ confirm: _confirm, ...option }) => option) };
    expect(typedMarkProblems(unmarked)).toEqual(["api_config.database_account=reset is not marked confirm: 'typed' (it replaces the password of a MariaDB account that already exists)"]);
    // …and a mark on the answer that keeps the password would be one too many.
    const overmarked = { ...decision, options: decision.options?.map(option => ({ ...option, confirm: 'typed' as const })) };
    expect(typedMarkProblems(overmarked)).toHaveLength(1);
    // The two answers send different things: only `reset` may alter the account.
    const at = { kind: 'mariadb_account' as const, socket: '/run/mysqld/mysqld.sock', user: 'demo_ro', hosts: ['localhost'] };
    expect(decision.action).toBeUndefined();
    expect(decision.optionActions).toEqual({ keep: { ...at, account: 'keep' }, reset: { ...at, account: 'reset' } });
    // An account that exists elsewhere is named where it IS — both answers, every row of it (review d85c7665e6 F1).
    const elsewhere = run({ facts: mariadbAdmin(['demo_ro@%', 'demo_ro@10.0.0.%']) }).get('api_config.database_account');
    expect(Object.values(elsewhere?.optionActions ?? {}).map(action => (action.kind === 'mariadb_account' ? action.hosts : null))).toEqual([['%', '10.0.0.%'], ['%', '10.0.0.%']]);
    // What a new password breaks is said where it is chosen; the why says when it is the right answer.
    expect(decision.options?.[1]?.effect).toContain('Anything else that connects to MariaDB as demo_ro with the old password stops working');
    expect(decision.why).toContain('init never changes the password of an account it did not just create unless you say so');
    // The account that does not exist is created without a question: a plain change, one action.
    const created = run({ facts: mariadbAdmin() }).get('api_config.database_account');
    expect([created?.list, created?.options, created?.action]).toEqual(['change', undefined, { ...at, account: 'create' }]);
  });

  test('MariaDB refused init in an earlier run (review d85c7665e6 F2): "by hand" is recommended and sends nothing; "try again" is the only answer that acts; nothing is typed-confirmed', () => {
    const decision = run({ facts: mariadbAdmin(), ctx: known({ refused: REFUSED }) }).get('api_config.database_account');
    if (decision === undefined) throw new Error('api_config.database_account not emitted');
    expect(decision.options?.map(option => [option.id, option.resolves, option.confirm ?? null])).toEqual([['by_hand', 'act', null], ['retry', 'act', null]]);
    expect(classifyDecision(decision)).toEqual({ kind: 'choose', enter: 'by_hand' });
    expect(decision.action).toBeUndefined();
    expect(Object.keys(decision.optionActions ?? {})).toEqual(['retry']);
    expect(typedMarkProblems(decision)).toEqual([]);
    expect(decision.why).toContain('sending the same statements again would be refused again unless something changed');
    // Answered by hand: the decision stays (the answer still names one of its options), and the files no longer wait for init's own statements.
    const answered = run({ facts: mariadbAdmin(), ctx: known({ refused: REFUSED }), answers: { 'api_config.database_account': 'by_hand' } });
    expect(answered.get('api_config.database_account')?.list).toBe('decision');
    expect(answered.get('api_config.v2_env')?.action).toMatchObject({ account: { how: 'by_hand' } });
    // Answered "try again": the files are written with the account init creates.
    const retried = run({ facts: mariadbAdmin(), ctx: known({ refused: REFUSED }), answers: { 'api_config.database_account': 'retry' } });
    expect(retried.get('api_config.v2_env')?.action).toMatchObject({ account: { how: 'init' } });
  });

  test("the group question (measured 2026-11-28: \"engine_group 'x' does not exist\" — a new group? the work system's? must I create it?)", () => {
    const missing = run({ draft: draft({ engine_group: 'nosuch' }) }).get('account.engine_group');
    if (missing === undefined) throw new Error('account.engine_group not emitted');
    const text = [missing.title, missing.why, ...missing.facts].join('\n');
    // Which group it is, who must be in it, and what to put in the draft so that init creates it.
    expect(missing.title).toBe('the group that may reach the publication agent (nosuch)');
    expect(text).toContain('it must hold the account that runs Dédalo and nobody else');
    expect(text).toContain("no group of that name exists on this server");
    expect(text).toContain(`put '${workUnit().user}_pubagent' in the draft as engine_group and run install.sh again. init creates it, with ${workUnit().user} alone in it`);
    expect(missing.commands).toContain(`id -nG ${workUnit().user}`);
    // …and it is a stop init cannot settle: one by-hand answer, saying nothing is changed meanwhile.
    expect(missing.options?.map((option) => option.id)).toEqual(['manual']);
    expect(missing.options?.[0]?.effect).toContain(
      'changes nothing on this server until it is done',
    );
  });
});

describe("compare: the agent's socket group on one machine (owner decision 2026-11-29)", () => {
  const dedicated = draft({ engine_group: 'dedalo_pubagent' });
  /** This install's own accounts (agent, v1, v2): the action carries them to the exec door. */
  const OURS = ['demo_agent', 'demo_v1', 'demo_v2'];
  const item = (scn: Scn) => {
    const row = run(scn).get('account.engine_group');
    if (row === undefined) throw new Error('account.engine_group not emitted');
    return row;
  };

  test('the Debian 13 host (www-data in the account\'s own group): ONE numbered choice, recommended, saying exactly what init does and that www-data is untouched', () => {
    const row = item({ draft: dedicated, facts: withGroup(debianHost(), 'dedalo', ['www-data']) });
    expect(row.action).toEqual({ kind: 'engine_group', group: 'dedalo_pubagent', user: 'dedalo', unit: 'dedalo-ts', installAccounts: OURS });
    expect(row.commands).toEqual(['groupadd --system dedalo_pubagent', 'usermod -aG dedalo_pubagent dedalo', 'systemctl restart dedalo-ts']);
    const [create, byHand] = row.options ?? [];
    expect(create).toMatchObject({ id: 'act', label: 'Create dedalo_pubagent', resolves: 'act' });
    expect(create?.effect).toBe(
      'init creates the group dedalo_pubagent, then adds dedalo to it, and no other account, then restarts dedalo-ts so that the running Dédalo has the group. Dédalo does not answer for a few seconds while it restarts',
    );
    expect(create?.confirm).toBeUndefined(); // a numbered choice, never a typed one
    expect(byHand?.id).toBe('manual');
    expect(row.why).toBe(whyOf('account.engine_group'));
    expect(row.why).toContain('never changes the web server account');
    expect(explainProblems(row)).toEqual([]);
    expect(typedMarkProblems(row)).toEqual([]);
  });

  test('each need asks for exactly its steps: create+add+restart, add+restart, restart alone', () => {
    const commands = (facts: HostFacts) => item({ draft: dedicated, facts }).commands;
    expect(commands(debianHost())).toEqual(['groupadd --system dedalo_pubagent', 'usermod -aG dedalo_pubagent dedalo', 'systemctl restart dedalo-ts']);
    expect(commands(withGroup(debianHost(), 'dedalo_pubagent', []))).toEqual(['usermod -aG dedalo_pubagent dedalo', 'systemctl restart dedalo-ts']);
    const stale = { ...withGroup(debianHost(), 'dedalo_pubagent', ['dedalo']), work: [workUnit({ processGroups: [1001] })] };
    expect(commands(stale)).toEqual(['systemctl restart dedalo-ts']);
    expect(item({ draft: dedicated, facts: stale }).options?.[0]).toMatchObject({ label: 'Restart Dédalo', effect: 'init restarts dedalo-ts so that the running Dédalo has the group. Dédalo does not answer for a few seconds while it restarts' });
  });

  test('no service runs Dédalo (the draft names it): init creates and adds, and says the operator restarts it — no restart command it cannot know', () => {
    const fromDraft = workUnit({ unit: 'draft.work', origin: 'draft' });
    const row = item({ draft: dedicated, facts: { ...debianHost(), work: [fromDraft] } });
    expect(row.action).toEqual({ kind: 'engine_group', group: 'dedalo_pubagent', user: 'dedalo', unit: null, installAccounts: OURS });
    expect(row.commands).toEqual(['groupadd --system dedalo_pubagent', 'usermod -aG dedalo_pubagent dedalo']);
    expect(row.options?.[0]?.effect).toContain('It cannot restart Dédalo here (no service runs it), and until Dédalo runs with the group the work system\'s panel shows this host as unreachable. Afterwards: Dédalo has the group only once it is started again FROM A NEW LOGIN of dedalo: stop it, log out and in again (an open shell, or a tmux or screen session, keeps the groups it had), check that the command id names dedalo_pubagent, then start Dédalo the way you start it. To start it without logging in again, give your start command, in quotes, to: sg dedalo_pubagent -c');
    expect(itemJargon(row)).toEqual([]);
  });

  test("MUTATION: the draft names one of this install's own accounts as the account that runs Dédalo — blocked, naming it", () => {
    for (const own of OURS) {
      const row = item({ draft: dedicated, facts: { ...debianHost(), work: [workUnit({ unit: 'draft.work', origin: 'draft', user: own })] } });
      expect(row, own).toMatchObject({ list: 'decision', blocking: true });
      expect(row.action, own).toBeUndefined();
      expect(row.options?.map(option => option.id), own).toEqual(['manual']);
      expect(row.facts.join(' '), own).toContain(`the draft names ${own} as the account that runs Dédalo, but ${own} is one of the accounts of this install (${OURS.join(', ')})`);
    }
  });

  test('engineGroupNeed: the whole table', () => {
    const accounts = (name: string, members: readonly string[]) => withGroup(debianHost(), name, members).accounts;
    const work = workUnit();
    expect(engineGroupNeed('dedalo_pubagent', work, debianHost().accounts)).toEqual({ kind: 'act', create: true, join: true });
    expect(engineGroupNeed('dedalo_pubagent', work, accounts('dedalo_pubagent', []))).toEqual({ kind: 'act', create: false, join: true });
    expect(engineGroupNeed('dedalo_pubagent', work, accounts('dedalo_pubagent', ['dedalo']))).toEqual({ kind: 'ready' });
    expect(engineGroupNeed('dedalo_pubagent', { ...work, processGroups: null }, accounts('dedalo_pubagent', ['dedalo']))).toEqual({ kind: 'ready' });
    expect(engineGroupNeed('dedalo_pubagent', { ...work, processGroups: [1001, 33] }, accounts('dedalo_pubagent', ['dedalo']))).toEqual({ kind: 'act', create: false, join: false });
    expect(engineGroupNeed('dedalo_pubagent', { ...work, processGroups: [986] }, accounts('dedalo_pubagent', ['dedalo']))).toEqual({ kind: 'ready' });
    expect(engineGroupNeed('dedalo_pubagent', work, accounts('dedalo_pubagent', ['www-data', 'dedalo', 'site']))).toEqual({ kind: 'shared', others: ['site', 'www-data'] });
    // The account's own primary group, alone: ready. With www-data in it: shared (never grown, never emptied).
    expect(engineGroupNeed('dedalo', work, debianHost().accounts)).toEqual({ kind: 'ready' });
    expect(engineGroupNeed('dedalo', work, accounts('dedalo', ['www-data']))).toEqual({ kind: 'shared', others: ['www-data'] });
    // Any other name is never created and never filled.
    expect(engineGroupNeed('nosuch', work, debianHost().accounts)).toEqual({ kind: 'not_ours', exists: false });
    expect(engineGroupNeed('other_pubagent', work, accounts('other_pubagent', []))).toEqual({ kind: 'not_ours', exists: true });
    // Another account's primary group: shared, by name.
    expect(engineGroupNeed('www-data', work, debianHost().accounts)).toEqual({ kind: 'shared', others: ['www-data'] });
  });

  test("MUTATION: the pairing carries the site's origin as init judged it from the vhost (a vhost on 8443 is not https://<domain>)", () => {
    const settled = converged();
    const facts = settled.facts as HostFacts;
    for (const [port, ssl, origin] of [[443, true, 'https://example.org'], [8443, true, 'https://example.org:8443']] as const) {
      const vhosts = facts.web.vhosts.map(row => ({ ...row, port, ssl }));
      const row = run({ ...settled, facts: { ...facts, web: { ...facts.web, vhosts } } }).get('pair.engine');
      expect(row?.action?.kind, String(port)).toBe('pair');
      expect(row?.action?.kind === 'pair' ? row.action.invocation.publicUrl : null, String(port)).toBe(origin);
      expect(row?.commands[0], String(port)).toEndWith(`--public-url ${origin}`);
    }
  });

  test('the pairing is planned with the group this run creates: never "is not in the group", and it runs after that item', () => {
    const { get, items } = run({ draft: dedicated, facts: withGroup(debianHost(), 'dedalo', ['www-data']) });
    const pairing = get('pair.engine');
    expect(pairing?.facts.join('\n')).not.toContain('is not in the group');
    expect(pairing?.after).toContain('account.engine_group');
    expect(accountsAfterEngineGroup(debianHost().accounts, items).groups.find(row => row.name === 'dedalo_pubagent')).toEqual({ name: 'dedalo_pubagent', gid: -1, members: ['dedalo'] });
    // A refused group plans nothing: the pairing names the missing membership.
    const refused = run({ draft: draft({ engine_group: 'nosuch' }) });
    expect(refused.get('pair.engine')?.facts.join('\n')).toContain("is not in the group 'nosuch'");
    const observed = debianHost().accounts;
    expect(accountsAfterEngineGroup(observed, refused.items)).toBe(observed);
  });
});

describe('compare: internal words stay internal (clarity plan §3.4)', () => {
  test('over every scenario of this file: no title, fact, why, option label or effect holds a word of the closed list', () => {
    expect(ALL.length).toBeGreaterThan(100);
    expect([...new Set(ALL.flatMap(itemJargon))]).toEqual([]);
  });

  test('a planted word goes red in each place an operator reads (the gate is not blind to any field)', () => {
    const vhostItem = run().get(`web.vhost.${vhostSha8(vhost())}`);
    if (vhostItem === undefined || vhostItem.options === undefined)
      throw new Error('web.vhost not emitted');
    expect(itemJargon(vhostItem)).toEqual([]);
    const first = vhostItem.options[0] as NonNullable<typeof vhostItem.options>[number];
    const planted: ComparedItem[] = [
      { ...vhostItem, title: `${vhostItem.title} (init.keep_ref)` },
      { ...vhostItem, facts: [...vhostItem.facts, 'recommended, not required: skip keeps it'] },
      { ...vhostItem, why: `${vhostItem.why} (decision A)` },
      {
        ...vhostItem,
        options: [{ ...first, label: "answer 'act'" }, ...vhostItem.options.slice(1)],
      },
      {
        ...vhostItem,
        options: [
          { ...first, effect: `${first.effect}; then answer manual` },
          ...vhostItem.options.slice(1),
        ],
      },
      { ...vhostItem, noRecommendation: 'see B5' },
    ];
    for (const item of planted)
      expect(itemJargon(item).length, JSON.stringify(item).slice(0, 80)).toBeGreaterThan(0);
    // The one place an id and a code belong is left alone.
    expect(
      jargonIn(`to answer it without being asked: --decide ${vhostItem.id}=<act | manual>`),
    ).toEqual([]);
    expect(
      jargonIn('remove it once the work host is paired: --decide pair.package=remove'),
    ).toEqual([]);
  });
});

describe('compare: the review of 1f882bd3bb', () => {
  const existing = () => ({
    ...(completeDraft(draft(), debianHost()).declaration as HostDeclaration),
    releases_retained: 5,
  });

  test('declaration.write, draft ≠ host: BLOCKING, so "keep the file" holds back everything planned from the draft; no prose printed as a command', () => {
    const { items, get } = run({ existing: existing() });
    const write = get('declaration.write');
    expect(write).toMatchObject({
      list: 'decision',
      blocking: true,
      optional: false,
      defaultOption: 'act',
      commands: [],
    });
    expect(write?.options?.find((option) => option.id === 'manual')?.effect).toContain(
      'does nothing that depends on it',
    );
    // What waits for it (transitively): provision apply and every step computed from the draft.
    const waiting = new Set(['declaration.write']);
    for (const row of items) if (row.after.some((id) => waiting.has(id))) waiting.add(row.id);
    for (const id of [
      'provision.apply',
      'api_config.v2_env',
      `web.vhost.${vhostSha8(vhost())}`,
      'provision.restart',
      'verify.agent',
      'pair.engine',
    ])
      expect(waiting, id).toContain(id);
  });

  test('provision.apply: a hand-edited or foreign file is BLOCKING (init never answers it for the operator and goes on); a fresh host never lands there', () => {
    const fresh = run().get('provision.apply');
    expect(fresh).toMatchObject({ list: 'change', blocking: false });
    for (const [reason, title] of [
      [
        "'/etc/x' (web_include) was edited by hand since the provisioner wrote it — move it aside or restore it",
        'a provisioned file was edited by hand',
      ],
      [
        "'/etc/x' exists and was not written by this provisioner (no stamp) — move it aside",
        'a file is in the way of provision apply',
      ],
      ["'/etc/x' is stamped for instance 'other'", 'a file is in the way of provision apply'],
    ] as const) {
      const row = run({
        declared: { ...declaredFresh(), plan: { reasons: [reason] } as never },
      }).get('provision.apply');
      expect(row).toMatchObject({
        list: 'decision',
        blocking: true,
        optional: false,
        title,
        commands: [],
      });
      expect(row?.options?.map((option) => option.id)).toEqual(['manual']);
      expect(classifyDecision(row as ComparedItem).kind).toBe('needs_action');
      expect(row?.facts[0]).toBe(reason);
    }
  });

  test('host.fpm_config_test: a missing directory is printed as ONE shell word; a path with a control character is never printed as a command', () => {
    expect(shellWord('/home/example.org/dedalo/v1')).toBe('/home/example.org/dedalo/v1');
    expect(shellWord('/srv/my site/v1')).toBe("'/srv/my site/v1'");
    expect(shellWord("/srv/it's; rm -rf $HOME/v1")).toBe("'/srv/it'\\''s; rm -rf $HOME/v1'");
    expect(shellWord('/srv/a\x1b[2Jb')).toBeNull();
    expect(shellWord('/srv/a\tb')).toBeNull();
    const failing = (paths: string[]) =>
      run({
        facts: {
          ...debianHost(),
          fpm: [
            debianFpm('8.2', {
              pools: [],
              configTestFailure: {
                exit: 78,
                errors: ['ERROR: FPM initialization failed'],
                missingChdirs: paths.map((path) => ({ pool: 'dedalo_demo_v1', path })),
              },
            } as never),
          ],
        },
      }).get('host.fpm_config_test');
    const row = failing(['/srv/my site; touch /tmp/x', '/srv/ok', '/srv/bad\x1b[31m']);
    expect(row).toMatchObject({ list: 'decision', blocking: true });
    expect(row?.commands).toEqual([
      "install -d -o root -g root -m 0755 '/srv/my site; touch /tmp/x'",
      'install -d -o root -g root -m 0755 /srv/ok',
      '/usr/sbin/php-fpm8.2 -t',
    ]);
    expect(row?.commands.join('\n')).not.toContain('\x1b');
    expect(row?.facts.join('\n')).toContain(
      '1 missing directory cannot be shown as a command (its path holds control characters)',
    );
  });

  test('host.fpm_config_test with no PHP-FPM chosen: every failing install is named, and none of them stops the run by itself', () => {
    const broken = (version: string) =>
      debianFpm(version, {
        pools: [],
        configTestFailure: {
          exit: 78,
          errors: [`ERROR: pool of ${version} is broken`],
          missingChdirs: [],
        },
      } as never);
    // The draft declares 8.4, which is not installed: nothing is chosen (host.fpm_install says so and stops).
    const { get } = run({
      facts: { ...debianHost(), fpm: [broken('8.2'), broken('8.3')] },
      draft: draft({ site: { domain: DOMAIN, fpm: { flavor: 'debian', version: '8.4' } } }),
    });
    expect(get('host.fpm_install')).toMatchObject({ list: 'decision', blocking: true });
    const row = get('host.fpm_config_test');
    expect(row).toMatchObject({ list: 'right', blocking: false });
    expect(
      row?.facts.filter((fact) => fact.includes('-tt refuses its configuration')),
    ).toHaveLength(2);
    expect(row?.facts.join('\n')).toContain('pool of 8.2 is broken');
    expect(row?.facts.join('\n')).toContain('pool of 8.3 is broken');
    expect(row?.facts.at(-1)).toContain('only if a failing one is the one chosen');
  });
});

describe('compare: code.install names who else runs the code (owner ruling 2026-12-17, Q7)', () => {
  test('a sibling sharing agent_dir is carried in sharedBy (its apply re-runs after a restore); one sharing only Bun is not', () => {
    const { get } = run({
      draft: draft({ layout: 'system' }),
      declared: layout => ({
        ...declaredFresh(),
        siblings: [
          { source: '/etc/dedalo_publication_host/other.json', layout: { ...layout, instance: 'other' } },
          { source: '/etc/dedalo_publication_host/bun_only.json', layout: { ...layout, instance: 'bun_only', agentDir: '/srv/elsewhere/host_agent' } },
        ],
      }),
    });
    expect(get('code.install')?.action).toMatchObject({ kind: 'code_install', sharedBy: ['other'] });
  });

  test("shared_code=act: provision.restart applies every sibling sharing agent_dir OR bun_bin first, and restarts only this instance's units", () => {
    const { get } = run({
      draft: draft({ layout: 'system' }),
      answers: { 'declaration.shared_code': 'act' },
      declared: layout => ({
        ...declaredFresh(),
        siblings: [
          { source: '/etc/dedalo_publication_host/other.json', layout: { ...layout, instance: 'other', agentUnitName: 'dedalo-publication-host-other' } },
          { source: '/etc/dedalo_publication_host/bun_only.json', layout: { ...layout, instance: 'bun_only', agentUnitName: 'dedalo-publication-host-bun_only', agentDir: '/srv/elsewhere/host_agent' } },
        ],
      }),
    });
    const action = get('provision.restart')?.action as { units: readonly string[]; applyFirst?: readonly string[] };
    expect(action.applyFirst).toEqual(['other', 'bun_only']);
    expect(action.units.some(unit => unit.includes('other') || unit.includes('bun_only'))).toBe(false);
    expect(get('declaration.shared_code')?.options?.find(o => o.id === 'act')?.effect).toContain("runs each other install's provision apply");
  });
});

describe('compare: laws', () => {
  test('a converged host compares all right (the second run of init_run case 1), except the pairing call', () => {
    const { items } = run(converged());
    const open = items.filter(row => row.list !== 'right').map(row => row.id);
    expect(open).toEqual(['pair.engine']);
  });

  test('every emitted id is in the catalog, in catalog order, unique', () => {
    const fresh = run().items;
    const ids = fresh.map(row => row.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const id of ids) expect(isKnownItemId(id)).toBe(true);
    const order = ids.filter(id => (ITEM_IDS as readonly string[]).includes(id)).map(id => (ITEM_IDS as readonly string[]).indexOf(id));
    expect(order).toEqual([...order].sort((a, b) => a - b));
    expect(isKnownItemId('web.vhost.0123abcd')).toBe(true);
    expect(isKnownItemId('web.vhost.xyz')).toBe(false);
    expect(isKnownItemId('host.nothing')).toBe(false);
  });

  test('every id and option any row produced round-trips through --decide; every catalog id too', () => {
    expect(ALL.length).toBeGreaterThan(ROWS.length * 20);
    const seen = new Set<string>();
    for (const row of ALL) {
      for (const option of row.options ?? [{ id: 'manual' }]) {
        const key = `${row.id}=${option.id}`;
        if (seen.has(key)) continue;
        seen.add(key);
        const parsed = parseInitArgs([INSTANCE, '--decide', key]);
        if ('error' in parsed) throw new Error(`${key}: ${parsed.error}`);
        expect(parsed.decide.get(row.id)).toBe(option.id);
      }
    }
    for (const id of ITEM_IDS) expect('error' in parseInitArgs([INSTANCE, '--decide', `${id}=manual`])).toBe(false);
  });

  test("`after` names only items emitted EARLIER in the same list (dependency order)", () => {
    for (const [, scn] of ROWS) {
      const items = run(scn()).items;
      items.forEach((row, index) => {
        for (const dep of row.after) {
          const at = items.findIndex(other => other.id === dep);
          expect(at).toBeGreaterThanOrEqual(0);
          expect(at).toBeLessThan(index);
        }
      });
    }
  });

  test('the --yes law: a hostWide or operatorFile item is never a plain change; a decision offers options; a default is one of them', () => {
    for (const row of ALL) {
      if (row.hostWide || row.operatorFile) expect(row.list).not.toBe('change');
      if (row.list === 'decision') expect((row.options ?? []).length).toBeGreaterThan(0);
      if (row.defaultOption !== undefined) expect(row.options?.map(option => option.id)).toContain(row.defaultOption);
      for (const option of Object.keys(row.optionActions ?? {})) expect(row.options?.map(choice => choice.id)).toContain(option);
    }
  });

  test('P2 typed law: every acting option that edits an operator file is marked typed AT THE PRODUCER, and nothing else is (an SELinux boolean is a numbered choice)', () => {
    const problems = [...new Set(ALL.flatMap(row => typedMarkProblems(row)))];
    expect(problems).toEqual([]);
    // Anti-vacuity: the scenarios really emit each compare-side typed kind as a decision option.
    const seen = new Set<string>();
    for (const row of ALL) {
      for (const option of row.options ?? []) {
        const action = row.optionActions?.[option.id] ?? (option.resolves === 'act' ? row.action : undefined);
        if (action !== undefined && option.confirm === 'typed') seen.add(action.kind);
      }
    }
    for (const kind of TYPED_ACTION_KINDS.filter(kind => kind !== 'pair_package_remove')) expect(seen).toContain(kind);
    // An SELinux boolean IS offered (the narrowing is measured, not vacuous) and carries no mark.
    const booleans = ALL.flatMap((row) =>
      (row.options ?? []).filter(
        (option) =>
          (row.optionActions?.[option.id] ?? row.action)?.kind === 'sebool' &&
          option.resolves === 'act',
      ),
    );
    expect(booleans.length).toBeGreaterThan(0);
    expect(booleans.filter((option) => option.confirm === 'typed')).toEqual([]);
    // And such a decision is never resolved by Enter nor as "the only option".
    for (const row of ALL.filter(row => row.list === 'decision' && (row.options ?? []).some(option => option.confirm === 'typed'))) {
      const kind = classifyDecision(row).kind;
      expect(kind === 'typed' || kind === 'needs_action').toBe(true);
    }
  });

  test('operator-file edits carry {path, beforeSha, edit}, never the new bytes', () => {
    const edits = ALL.map(row => row.action).filter((action): action is Extract<InitAction, { kind: 'vhost_reference' | 'vhost_manual_removal' | 'nginx_map_seed' }> =>
      action !== undefined && ['vhost_reference', 'vhost_manual_removal', 'nginx_map_seed'].includes(action.kind),
    );
    expect(new Set(edits.map(action => action.kind)).size).toBe(3);
    for (const action of edits) {
      expect(action.beforeSha).toMatch(/^[0-9a-f]{64}$/);
      expect(action.path.startsWith('/')).toBe(true);
      expect(Object.keys(action).sort()).not.toContain('after');
    }
    const reference = run().get(`web.vhost.${vhostSha8(vhost())}`);
    expect(reference?.action).toEqual({ kind: 'vhost_reference', path: vhost().realpath, beforeSha: vhost().fileSha, server: 'apache', edit: 'reference', line: vhost().line });
    expect(reference?.diff?.unified).toContain('+IncludeOptional /etc/dedalo_publication_host/demo/web.apache.conf');
    const removal = run(ROWS.find(([name]) => name === 'manual lines')?.[1]()).get(`web.manual_lines.${vhostSha8(vhost())}`);
    expect(removal?.action).toEqual({ kind: 'vhost_manual_removal', path: vhost().realpath, beforeSha: vhost().fileSha, server: 'apache', edit: 'remove_manual', lines: [7] });
    expect(removal?.diff?.unified).toContain('-  Alias /dedalo/publication/server_api/v1 /x');
  });

  test('the reference lines shown are exactly the lines web_edit.ts inserts (apache and nginx)', () => {
    const apache = run().get(`web.vhost.${vhostSha8(vhost())}`);
    const text = '<VirtualHost *:443>\n  ServerName example.org\n</VirtualHost>\n';
    const edited = insertApacheReference(text, INSTANCE, '/etc/dedalo_publication_host/demo/web.apache.conf', 1);
    expect(edited.split('\n').slice(1, 3).map(line => line.trim())).toEqual([...(apache?.commands ?? [])]);
    const host = nginx();
    const nginxItem = run({ facts: host }).get(`web.vhost.${vhostSha8(host.web.vhosts[0] as never)}`);
    const block = 'server {\n  server_name example.org;\n}\n';
    const nginxEdited = insertNginxReference(block, INSTANCE, '/etc/dedalo_publication_host/demo/web.nginx.conf', 1);
    expect(nginxEdited.split('\n').slice(1, 3).map(line => line.trim())).toEqual([...(nginxItem?.commands ?? [])]);
  });

  test('write_declaration carries canonicalDeclaration(the completed declaration); its diff is against the existing one', () => {
    const fresh = run();
    const write = fresh.get('declaration.write');
    const body = canonicalDeclaration(fresh.completion.declaration as HostDeclaration);
    expect(write?.action).toEqual({ kind: 'write_declaration', body });
    expect(write?.diff?.path).toBe('/etc/dedalo_publication_host/demo.json');
    expect(write?.diff?.unified).toContain('+  "instance": "demo",');
    const existing = { ...(fresh.completion.declaration as HostDeclaration), releases_retained: 5 };
    const changed = run({ existing, ctx: { args: args({ draft: null }) } }).get('declaration.write');
    expect(changed?.diff?.unified).toContain('-  "releases_retained": 5');
  });

  test('option-specific actions: the second option of a boolean decision acts differently', () => {
    const home = run({ facts: elHost() }).get('selinux.home_traverse');
    expect(home?.action).toBeUndefined();
    expect(home?.optionActions?.boolean).toEqual({ kind: 'sebool', name: 'httpd_enable_homedirs', value: true, previous: false });
    expect(home?.optionCommands?.boolean).toEqual(['setsebool -P httpd_enable_homedirs on']);
  });

  test('home.root states the widening, the world-readable files, the other owners and the dotfile consequence', () => {
    const declared = declaredFresh();
    const many = Array.from({ length: 25 }, (_, i) => `public_html/f${i}.html`);
    const item = run({ declared: { ...declared, home: { ...declared.home, worldReadable: many.slice(0, 20), worldReadableCount: 25, poolRefs: ['/etc/php/8.2/fpm/pool.d/site.conf: chdir = /home/example.org'] } } }).get('home.root');
    const text = item?.facts.join('\n') ?? '';
    expect(text).toMatch(/gain r-x/);
    expect(text).toMatch(/f19\.html … and 5 more/);
    expect(text).toMatch(/public_html \(site\)/);
    expect(text).toMatch(/\.bash_history, \.cache, \.config, \.ssh/);
    expect(text).toMatch(/pool\.d\/site\.conf/);
    expect(item?.action).toEqual({ kind: 'path_meta', path: HOME, uid: 0, gid: 0, mode: HOME_ROOT_MODE });
    // A 0755 home owned by the user: ownership changes, no widening.
    const same = run({ declared: { ...declared, home: { ...declared.home, facts: { type: 'dir', uid: 1002, gid: 1002, mode: 0o755 } } } }).get('home.root');
    expect(same?.list).toBe('decision');
    expect(same?.facts.join('\n')).not.toMatch(/widens/);
    // Its owner changes only on a typed yes; the by-hand answer names how to leave the home alone.
    expect(same?.options?.map(option => [option.id, option.confirm ?? null])).toEqual([['act', 'typed'], ['manual', null]]);
    expect(same?.options?.[0]?.effect).toContain('nothing inside it: every file and directory in it keeps its owner');
    expect(same?.options?.[1]?.effect).toContain('"layout": "system"');
    expect(same?.why).toContain('init never changes the owner of a directory of yours without asking');
    // Root's own directory with a short mode is root's to fix: a plain change, as before.
    const roots = run({ declared: { ...declared, home: { ...declared.home, facts: { type: 'dir', uid: 0, gid: 0, mode: 0o700 } } } }).get('home.root');
    expect([roots?.list, roots?.options]).toEqual(['change', undefined]);
  });

  test('without a valid declaration only what can be judged is emitted (no account/home/apply items)', () => {
    const { items } = run({ facts: { ...debianHost(), work: [] }, declared: null });
    const areas = new Set(items.map(row => row.area));
    expect(areas.has('account')).toBe(false);
    expect(areas.has('provision')).toBe(false);
    expect(items.find(row => row.id === 'declaration.fields')?.blocking).toBe(true);
  });

  test('unknownAnswers: an unknown id or an unoffered option is USAGE; a stale answer to a settled item is not', () => {
    const { items } = run();
    expect(unknownAnswers(items, new Map([['declaration.layout', 'home']]))).toEqual([]);
    expect(unknownAnswers(items, new Map([['host.nothing', 'act']]))[0]).toMatch(/no such item/);
    expect(unknownAnswers(items, new Map([['declaration.layout', 'cloud']]))[0]).toMatch(/the options are home, system/);
    expect(unknownAnswers(items, new Map([['declaration.layout_dirs', 'relocate']]))).toEqual([]);
    expect(unknownAnswers(items, new Map([['web.vhost.zzzzzzzz', 'act']]))[0]).toMatch(/no such item/);
  });

  test('a recompute shows the answered decision again, so the answer stays valid', () => {
    const { items } = run({ answers: { 'declaration.layout': 'system' } });
    expect(items.find(row => row.id === 'declaration.layout')?.options?.map(option => option.id)).toEqual(['home', 'system']);
    expect(items.some(row => row.area === 'home')).toBe(false);
  });

  test('EL fresh host, enforcing: the SELinux items appear in §4.3 order before bun/code', () => {
    const ids = run({ facts: elHost() }).items.map(row => row.id);
    const at = (id: string) => ids.indexOf(id);
    expect(at('selinux.home_traverse')).toBeGreaterThan(at('home.root'));
    expect(at('selinux.media_access')).toBeLessThan(at('bun.install'));
    expect(at('api_config.v1_db_transport')).toBeLessThan(at('api_config.v1_config'));
    expect(ids).toContain('host.remi_label');
  });

  test('two FPM installs on EL: the AppStream one below the floor is not an option', () => {
    const { get } = run({ facts: { ...elHost(), fpm: [appStreamFpm('8.0'), remiFpm('8.2'), remiFpm('8.4')] } });
    expect(get('declaration.fpm')?.options?.map(option => option.id)).toEqual(['remi-8-2', 'remi-8-4']);
  });
});

describe('host.fapolicyd_work: which rule file is printed, and for which Bun (review 2c8d3d9bb9 F2, F9)', () => {
  const work = (units: ReturnType<typeof workUnit>[], rules: string[] = []) =>
    run({ facts: { ...elHost(), fapolicyd: { ...FAPOLICYD, rules }, work: units } }).get('host.fapolicyd_work') as ComparedItem;
  /** The rule files the printed commands would write, by path (the heredoc bodies). */
  const written = (row: ComparedItem): Map<string, string> =>
    new Map(row.commands.flatMap(command => {
      const match = /cat > (\S+) <<'DEDALO_FAPOLICYD_RULES'\n([\s\S]*)DEDALO_FAPOLICYD_RULES\n\)$/.exec(command);
      return match === null ? [] : [[match[1] as string, match[2] as string] as const];
    }));
  const OWN_BUN = '/home/dedalo/.bun/bin/bun';
  const ownLevels = bunLevels(OWN_BUN, {
    '/home/dedalo': { type: 'dir', uid: 1001, gid: 1001, mode: 0o750 },
    '/home/dedalo/.bun': { type: 'dir', uid: 1001, gid: 1001, mode: 0o755 },
    '/home/dedalo/.bun/bin': { type: 'dir', uid: 1001, gid: 1001, mode: 0o755 },
  });

  test("a Bun under the account's own home: NO execute rule is printed — the item says where Bun belongs", () => {
    const row = work([workUnit({ bun: OWN_BUN, bunLevels: ownLevels })]);
    expect(row.list).toBe('decision');
    expect(row.commands).toEqual([]);
    expect(row.commands.join('\n')).not.toMatch(/allow perm=execute/);
    expect(row.facts.join('\n')).toMatch(/no rule is printed for the Bun at \/home\/dedalo\/\.bun\/bin\/bun: \/home\/dedalo is not root's \(uid 1001\)/);
    expect(row.facts.join('\n')).toContain('/opt/dedalo/bun/<version>/');
    expect(row.facts.join('\n')).not.toMatch(/the commands write/);
    expect(row.options?.find(option => option.id === 'manual')?.effect).toMatch(/there is no command to run/);
  });

  // RCY-123: root's alone is not enough — the rule names the directory WHOLE (the one door,
  // fapolicyd_instance.ts executeRuleRuntime, as for the agent's own rule and the install's Bun).
  test('a Bun in a root-owned directory that holds other programs (/usr/local/bin/bun): NO rule, the strangers and where Bun belongs named', () => {
    const SHARED = '/usr/local/bin/bun';
    const row = work([workUnit({ bun: SHARED, bunLevels: bunLevels(SHARED), bunDirNames: ['bun', 'bunx', 'node', 'composer'] })]);
    expect(row.list).toBe('decision');
    expect(row.commands).toEqual([]);
    expect(row.commands.join('\n')).not.toContain('dir=/usr/local/bin/');
    const facts = row.facts.join('\n');
    expect(facts).toContain('no rule is printed for the Bun at /usr/local/bin/bun: /usr/local/bin also holds composer, node, which the same rule would let every account run');
    expect(facts).toContain('/opt/dedalo/bun/<version>/');
    // A directory that could not be listed is refused too: what else it holds is unknown.
    const unlisted = work([workUnit({ bun: SHARED, bunLevels: bunLevels(SHARED), bunDirNames: null })]);
    expect(unlisted.commands).toEqual([]);
    expect(unlisted.facts.join('\n')).toContain('/usr/local/bin could not be listed (what else it holds is unknown)');
    expect(work([workUnit({ bun: SHARED, bunLevels: bunLevels(SHARED), bunDirNames: undefined })]).commands).toEqual([]);
    // The control: the same directory holding the Bun alone gets its file.
    expect(written(work([workUnit({ bun: SHARED, bunLevels: bunLevels(SHARED), bunDirNames: ['bun', 'bunx'] })])).size).toBe(1);
  });

  test('every way a runtime directory is not root\'s alone prints no rule; levels never read print none either', () => {
    const cases: Record<string, Parameters<typeof bunLevels>[1]> = {
      'group-writable directory': { '/opt/dedalo/bun/bin': { type: 'dir', uid: 0, gid: 0, mode: 0o775 } },
      'other-writable ancestor': { '/opt': { type: 'dir', uid: 0, gid: 0, mode: 0o777 } },
      'a symbolic link above': { '/opt/dedalo': { type: 'symlink', uid: 0, gid: 0, mode: 0o777 } },
      'user-owned ancestor': { '/opt/dedalo': { type: 'dir', uid: 1001, gid: 1001, mode: 0o755 } },
    };
    for (const [label, rows] of Object.entries(cases)) {
      const row = work([workUnit({ bunLevels: bunLevels('/opt/dedalo/bun/bin/bun', rows) })]);
      expect(row.commands, label).toEqual([]);
    }
    expect(work([workUnit({ bunLevels: undefined })]).commands).toEqual([]);
    // The control: the same unit on a root-owned tree does get its file.
    expect(written(work([workUnit()])).size).toBe(1);
  });

  test('two work units under ONE account: one file carrying both runtimes and both trees, in a fixed order', () => {
    const a = workUnit({ unit: 'dedalo-ts@a', checkout: '/srv/dedalo/a/dedalo', bun: '/opt/dedalo/bun/1.4.3/bun' });
    const b = workUnit({ unit: 'dedalo-ts@b', checkout: '/srv/dedalo/b/dedalo', bun: '/opt/dedalo/bun/1.4.5/bun' });
    const row = work([b, a]);
    const files = written(row);
    expect([...files.keys()]).toEqual(['/etc/fapolicyd/rules.d/40-dedalo-work-dedalo.rules']);
    const text = [...files.values()][0] as string;
    expect(text.split('\n').filter(line => line.startsWith('allow '))).toEqual([
      'allow perm=execute all : dir=/opt/dedalo/bun/1.4.3/',
      'allow perm=execute all : dir=/opt/dedalo/bun/1.4.5/',
      'allow perm=open dir=/opt/dedalo/bun/1.4.3/ : dir=/srv/dedalo/a/dedalo/',
      'allow perm=open dir=/opt/dedalo/bun/1.4.3/ : dir=/srv/dedalo/b/dedalo/',
      'allow perm=open dir=/opt/dedalo/bun/1.4.5/ : dir=/srv/dedalo/a/dedalo/',
      'allow perm=open dir=/opt/dedalo/bun/1.4.5/ : dir=/srv/dedalo/b/dedalo/',
    ]);
    // Following the screen covers BOTH units (before: the second file overwrote the first).
    for (const unit of [a, b]) expect(fapolicydRulesCover([text], unit.bun, `${unit.checkout}/scripts/publication_host_pair.ts`)).toBe(true);
    expect(row.commands.filter(command => command === 'fagenrules --load')).toHaveLength(1);
    // Stable: the units in the other order print the same bytes; the written file makes the item right.
    expect(work([a, b]).commands).toEqual(row.commands);
    expect(work([a, b], [text]).list).toBe('right');
  });

  test('one unit already covered by the account\'s file, a second one added: the new file keeps the first', () => {
    const a = workUnit({ unit: 'dedalo-ts@a', checkout: '/srv/dedalo/a/dedalo' });
    const first = [...written(work([a])).values()][0] as string;
    const b = workUnit({ unit: 'dedalo-ts@b', checkout: '/srv/dedalo/b/dedalo' });
    const second = [...written(work([a, b], [first])).values()][0] as string;
    for (const unit of [a, b]) expect(fapolicydRulesCover([second], unit.bun, `${unit.checkout}/scripts/publication_host_pair.ts`)).toBe(true);
  });

  test('two accounts: a file each, sorted; an account whose Bun is its own gets none while the other does', () => {
    const one = workUnit({ unit: 'dedalo-ts@a', user: 'museum_b', checkout: '/srv/dedalo/b/dedalo' });
    const two = workUnit({ unit: 'dedalo-ts@b', user: 'museum_a', checkout: '/srv/dedalo/a/dedalo' });
    expect([...written(work([one, two])).keys()]).toEqual([
      '/etc/fapolicyd/rules.d/40-dedalo-work-museum_a.rules',
      '/etc/fapolicyd/rules.d/40-dedalo-work-museum_b.rules',
    ]);
    const mixed = work([one, workUnit({ unit: 'dedalo-ts@c', user: 'museum_c', bun: OWN_BUN, bunLevels: ownLevels })]);
    expect([...written(mixed).keys()]).toEqual(['/etc/fapolicyd/rules.d/40-dedalo-work-museum_b.rules']);
    expect([...written(mixed).values()].join('')).not.toContain('/home/dedalo');
    expect(mixed.facts.join('\n')).toMatch(/no rule is printed for the Bun at \/home\/dedalo/);
  });
});

// Review 2c8d3d9bb9 F6: the operator answered "leave it" to host.fapolicyd_work; the pairing then
// failed with EPERM and init said "…with the commands of the item host.fapolicyd_work (run
// provision init again to see them)" — and the re-run showed the item as right with NO command.
describe('a kept "leave it" still shows the commands a later message sends the operator back for (review 2c8d3d9bb9 F6)', () => {
  const asked = () => run({ facts: { ...elHost(), fapolicyd: FAPOLICYD } }).get('host.fapolicyd_work') as ComparedItem;
  const keptAs = (row: ComparedItem, option: string) => withKeptAnswer(row, new Map([[row.id, { option, fingerprint: answerFingerprint(row) }]]));

  test('host.fapolicyd_work left as it is: listed as right, nothing asked — and every command is still there, said to be for reference', () => {
    const row = asked();
    expect(row.commands.length).toBeGreaterThan(0);
    const kept = keptAs(row, 'skip') as ComparedItem;
    expect([kept.list, kept.options, kept.defaultOption, kept.blocking]).toEqual(['right', undefined, undefined, false]);
    expect(kept.commands).toEqual(row.commands);
    expect(kept.facts.at(-1)).toMatch(/shown for reference, not asked, and init runs none of them/);
    expect(kept.facts.join('\n')).toContain('--decide host.fapolicyd_work=<manual | skip>');
    // What the pairing's denial tells the operator to look for IS on the re-run's screen.
    const reason = pairDeniedReason('error: EPERM reading x', { bun: '/opt/dedalo/bun/bin/bun', checkout: '/opt/dedalo/master_dedalo', user: 'dedalo' }, true) as string;
    expect(reason).toContain('the commands of the item host.fapolicyd_work (run provision init again to see them');
    const file = /Write (\S+) with the commands/.exec(reason)?.[1] as string;
    expect(kept.commands.some(command => command.includes(`cat > ${file} <<`))).toBe(true);
    expect(reason).toContain('--decide host.fapolicyd_work=manual');
  });

  test('every optional decision that offers "leave it" keeps its commands when kept; an item without commands gains no line about them', () => {
    const { items } = run({ facts: { ...elHost(), fapolicyd: FAPOLICYD } });
    const skippable = items.filter(row => row.list === 'decision' && row.optional && (row.options ?? []).some(option => option.resolves === 'skip'));
    expect(skippable.length).toBeGreaterThan(1);
    for (const row of skippable) {
      const kept = keptAs(row, 'skip') as ComparedItem;
      expect(kept.commands, row.id).toEqual(row.commands);
      expect(kept.facts.some(fact => fact.includes('shown for reference')), row.id).toBe(row.commands.length > 0);
    }
    // Never kept: a by-hand answer, a changed decision.
    const row = asked();
    expect(keptAs(row, 'manual')).toBeNull();
    expect(withKeptAnswer(row, new Map([[row.id, { option: 'skip', fingerprint: 'another' }]]))).toBeNull();
  });
});
