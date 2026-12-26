/**
 * THE LAYOUT — every path, owner and mode of ONE publication-host agent instance, DERIVED
 * from its declaration (`/etc/dedalo_publication_host/<instance>.json`). Nothing on the
 * host is spelled anywhere else: renderers, plan, apply and the CLI read it from here.
 *
 * Shape copied from publication/site_builder/src/provision/layout.ts (INSTANCE_PATTERN, the
 * MODES matrix, derive()), reduced to one agent and no fleet (D10). Nothing is imported
 * from there: separate deployables.
 *
 * The state-root marker, the state tree's role names and WHO OWNS EACH PART of it are
 * src/instance/roots.ts's (the agent's boot preflight reads the same exports): imported
 * here, never restated. The configtest binaries are defined HERE, once (a closed list per
 * server); src/exec.ts re-exports it, so the agent's sudo argv, the plan's trust check and the
 * sudoers rule all name one path from that list — the one derive() picked for this host.
 *
 * ZERO-DEPENDENCY (Global Constraints): root-repo tests import this module. node: builtins
 * and ../instance/roots only (itself builtins + one type-only import);
 * tests/provision_zero_dep.test.ts holds both. Written to compile under the engine's
 * `noUncheckedIndexedAccess`.
 */
import { createHash } from 'node:crypto';
import { isIPv4, isIPv6 } from 'node:net';
import { basename, dirname, join, normalize } from 'node:path';
import {
  AUDIT_DIR,
  AUDIT_FILE_NAME,
  INSTANCE_MARKER,
  markerContent,
  PUBLICATION_API_DIR,
  RULES_DIR,
  RULES_STAGING_DIR,
  STATE_TREE_OWNERSHIP,
} from '../instance/roots';

export { INSTANCE_MARKER, markerContent };

/* ── grammars ─────────────────────────────────────────────────────────────────────── */

/** Same grammar as AgentConfig.INSTANCE (src/config.ts). Pinned equal by tests/provision_layout.test.ts. */
export const INSTANCE_PATTERN = /^[a-z][a-z0-9_]{1,31}$/;
export const UNIX_NAME_PATTERN = /^[a-z_][a-z0-9_-]{0,31}$/;
/**
 * THE AGENT'S SOCKET GROUP ON ONE MACHINE (owner decision 2026-11-29). The socket is 0660
 * <agent>:<engine_group>, so that group must hold the account that runs Dédalo and nobody else.
 * The work system's installer puts the web server's account in that account's own group
 * (measured, Debian 13: www-data in ded_museo), so the account's group can never be it: it gets a
 * group of its own, `<account>_pubagent`, which `provision init` creates. ONE spelling: the work
 * system's panel proposes it (src/core/publication_host), init's draft completion fills it, and
 * the exec door (src/exec.ts) admits no other name.
 */
export const ENGINE_GROUP_SUFFIX = '_pubagent';
/** A group name is at most 32 characters: what is left for the account's part. */
const ENGINE_GROUP_STEM_MAX = 32 - ENGINE_GROUP_SUFFIX.length;
/** Hex characters of sha256(account) a shortened stem ends with. */
const ENGINE_GROUP_HASH_LENGTH = 6;

/**
 * The account's part of the group name: the account itself when it fits; else its start plus a
 * short hash of the WHOLE name, so two long accounts that share a start never get one group (a
 * plain cut would put both in it, and each could then reach the other's agent).
 */
function engineGroupStem(account: string): string {
  if (account.length <= ENGINE_GROUP_STEM_MAX) return account;
  const digest = createHash('sha256').update(account).digest('hex').slice(0, ENGINE_GROUP_HASH_LENGTH);
  return `${account.slice(0, ENGINE_GROUP_STEM_MAX - ENGINE_GROUP_HASH_LENGTH - 1)}_${digest}`;
}

/**
 * THE v2 SOCKET'S GROUP (owner ruling 2026-12-17, Q5/RCZ-049): `<instance>_v2sock`, one per
 * instance, derived — never declared, so two instances never name one. Its members are exactly
 * the two that must CONNECT to the instance's v2 socket: the web server's account (it proxies v2:
 * `usermod -aG`, provision apply) and the agent (its health probe and identity proof: the agent
 * unit's SupplementaryGroups=, no account change). The v2 units run with it as Group=, so systemd
 * creates their RuntimeDirectory= v2-owned with this group (MODES.v2Runtime) and v2's socket
 * (0660) carries it. DAC only: no ACL. A long instance is shortened like engineGroupStem.
 */
export const V2_SOCKET_GROUP_SUFFIX = '_v2sock';
const V2_SOCKET_GROUP_STEM_MAX = 32 - V2_SOCKET_GROUP_SUFFIX.length;

export function v2SocketGroup(instance: string): string {
  if (instance.length <= V2_SOCKET_GROUP_STEM_MAX) return `${instance}${V2_SOCKET_GROUP_SUFFIX}`;
  const digest = createHash('sha256').update(instance).digest('hex').slice(0, ENGINE_GROUP_HASH_LENGTH);
  return `${instance.slice(0, V2_SOCKET_GROUP_STEM_MAX - ENGINE_GROUP_HASH_LENGTH - 1)}_${digest}${V2_SOCKET_GROUP_SUFFIX}`;
}

/** `<account>_pubagent` (a long account shortened, see engineGroupStem), or null when `account` is not a unix account name (or is root). */
export function dedicatedEngineGroup(account: string): string | null {
  if (!UNIX_NAME_PATTERN.test(account) || account === 'root') return null;
  return `${engineGroupStem(account)}${ENGINE_GROUP_SUFFIX}`;
}
/** A systemd unit name WITHOUT the `.service` suffix. Same grammar as AgentConfig's UNIT_PATTERN
 *  (WEB_UNIT/V2_UNIT, src/config.ts), pinned equal by tests/provision_layout.test.ts: a unit
 *  derive() accepts is always one the agent's config resolves. */
export const UNIT_NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9@._-]{0,63}$/;
/**
 * A unit name THIS PACKAGE composes, without `.service` (a timer keeps its `.timer`). Longer than a
 * declared one: a prefix and a suffix go around the instance, and an instance name of 22 characters
 * already passes 64 in the audit timer's (75 for the longest instance). systemd itself takes 255.
 * exec.ts runs systemctl on these, and uninstall_plan.ts takes away the same ones: one pattern, so what
 * apply enables is what uninstall stops.
 */
export const PLANNED_UNIT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9@._-]{0,127}$/;
/** Absolute, conservative character set: every path lands unquoted in a unit or sudoers line. */
export const ABSOLUTE_PATH_PATTERN = /^\/[A-Za-z0-9._/-]*$/;
/** The IPv4 half of the listen-host grammar: a canonical, non-zero dotted quad (no DNS name, no
 *  leading zeros) — it becomes the server certificate's SAN and the agent's TLS_HOST, which
 *  refuses anything else (spec §2.2). The whole grammar (IPv4 OR a private IPv6) is
 *  listenHostProblem(); this pattern stays exported for the IPv4 examples the docs carry. */
export const LISTEN_HOST_PATTERN =
  /^(?!0\.0\.0\.0$)(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;

/* ── the listen host: IPv4 or a private IPv6 (spec §2.2) ──────────────────────────── */

/**
 * The RFC 5952 canonical text of an IPv6 literal (lower case, no leading zeros, the FIRST
 * longest run of two or more zero hextets compressed to `::`), or null when `text` is not a
 * bare IPv6 literal. A zone id (`fe80::1%eth0`) or brackets are NOT a bare literal: neither a
 * certificate SAN nor an https URL authority can carry a zone, so it has no canonical form here.
 *
 * WHATWG URL's IPv6 serializer IS RFC 5952 §4 (minus §5's dotted tail for IPv4-mapped forms,
 * which the listen grammar refuses anyway): one standard algorithm, the same in Bun, Node and
 * every browser, instead of a second hand-written compressor. `node:net` isIPv6 gates the input
 * first, so the URL parser only ever sees a literal.
 */
export function canonicalIpv6(text: string): string | null {
  if (!isIPv6(text) || text.includes('%')) return null;
  try {
    const host = new URL(`http://[${text}]/`).hostname;
    return host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : null;
  } catch {
    return null;
  }
}

/** The 16 bytes of a CANONICAL IPv6 literal (canonicalIpv6's output: hex hextets, at most one `::`). */
function ipv6Bytes(canonical: string): number[] {
  const [head = '', tail] = canonical.split('::');
  const hextets = (part: string): number[] => (part === '' ? [] : part.split(':').map(h => Number.parseInt(h, 16)));
  const left = hextets(head);
  const right = tail === undefined ? [] : hextets(tail);
  const all = tail === undefined ? left : [...left, ...new Array<number>(8 - left.length - right.length).fill(0), ...right];
  return all.flatMap(h => [h >> 8, h & 0xff]);
}

/**
 * Why an IPv6 listen host cannot be the channel's, or null. The channel binds ONE PRIVATE
 * interface (spec §2.2), so the IPv6 universe is closed to:
 *   - a unique local address, fc00::/7 (RFC 4193; in practice fd00::/8): the private network
 *     a WireGuard peer or a LAN segment gives two machines;
 *   - the loopback ::1, the IPv6 twin of the 127.0.0.0/8 the IPv4 grammar admits (one host).
 * Refused, each by name:
 *   - link-local fe80::/10: binding it needs a zone id (fe80::1%eth0) the certificate SAN, the
 *     engine's https URL and the registry cannot carry, and the address is ambiguous without
 *     one — use a ULA on the private link instead;
 *   - the unspecified ::, and multicast ff00::/8: never one interface;
 *   - an IPv4-mapped (::ffff:0:0/96) or IPv4-compatible (::/96) form: write the IPv4 itself;
 *   - every other address (global unicast, documentation, 6to4, Teredo, the retired site-local
 *     fec0::/10): not a private interface.
 * `canonical` is canonicalIpv6()'s output.
 */
function ipv6ListenProblem(canonical: string): string | null {
  const bytes = ipv6Bytes(canonical);
  const first = bytes[0] ?? 0;
  const second = bytes[1] ?? 0;
  if (canonical === '::1') return null;
  if ((first & 0xfe) === 0xfc) return null;
  if (canonical === '::') return 'is the unspecified address (every interface), never one private interface';
  if (first === 0xfe && (second & 0xc0) === 0x80) {
    return (
      'is a link-local address: binding it needs a zone id (fe80::1%eth0) that neither the certificate ' +
      "SAN nor the engine's https URL can carry. Use a unique local address (fd00::/8) on the private network"
    );
  }
  if (first === 0xff) return 'is a multicast address, never one interface';
  const top80Zero = bytes.slice(0, 10).every(b => b === 0);
  if (top80Zero && bytes[10] === 0xff && bytes[11] === 0xff) return 'is an IPv4-mapped IPv6 address: write the IPv4 address itself';
  if (top80Zero && bytes[10] === 0 && bytes[11] === 0) return 'is an IPv4-compatible IPv6 address: write the IPv4 address itself';
  return (
    'is not a private IPv6 address: the channel binds one private interface (spec §2.2) — a unique local ' +
    'address (fc00::/7, e.g. fd00::/8) or ::1'
  );
}

/**
 * THE LISTEN-HOST GRAMMAR (spec §2.2): why `value` is not a TLS listen host, or null. A host is
 * EITHER a canonical non-zero IPv4 dotted quad (LISTEN_HOST_PATTERN) OR a private IPv6 literal
 * (ipv6ListenProblem) written in its RFC 5952 canonical form — a non-canonical spelling is
 * refused WITH the canonical one (only once the address itself is admissible: a refused
 * family is named first), because the declared text is compared verbatim downstream
 * (the sibling check, the engine's draft ↔ registry ↔ pairing-fragment binding) and must have
 * exactly one spelling. Never a DNS name, a wildcard, brackets or a zone id.
 */
export function listenHostProblem(value: unknown): string | null {
  if (typeof value !== 'string' || value === '') return 'must be an IP address literal';
  if (LISTEN_HOST_PATTERN.test(value)) return null;
  if (isIPv4(value) || /^[0-9.]+$/.test(value)) {
    return 'must be a canonical non-zero IPv4 dotted quad (no leading zeros, not 0.0.0.0)';
  }
  if (value.startsWith('[') || value.includes('%')) {
    return 'must be a bare IPv6 literal: no brackets, no zone id (fe80::1%eth0 cannot be bound by the channel)';
  }
  const canonical = canonicalIpv6(value);
  if (canonical === null) {
    return 'must be an IP address literal (a private IPv4 or a unique local IPv6), never a hostname or wildcard';
  }
  // The FAMILY refusal wins over the SPELLING one: an address that can never be a listen
  // host (IPv4-mapped `::ffff:10.0.0.2`, link-local, global…) must be refused for what it
  // IS, not told to rewrite itself into a canonical form the next run refuses anyway.
  const familyProblem = ipv6ListenProblem(canonical);
  if (familyProblem !== null) return familyProblem;
  if (canonical !== value) return `must be written in its canonical form (RFC 5952): '${canonical}'`;
  return null;
}

/**
 * The ONE spelling of a host for a COMPARISON: an IPv6 literal (bracketed or bare) → its RFC 5952
 * canonical text; anything else (an IPv4, a DNS name) unchanged. Every place two listen hosts
 * are compared goes through this — the sibling check here, the engine's same-machine, paired-
 * record, pairing-binding and registry-slot checks — so `FD00:0::1` and `fd00::1` are one machine
 * even where a hand-written file did not use the canonical form.
 */
export function comparableHost(host: string): string {
  const bare = host.startsWith('[') && host.endsWith(']') ? host.slice(1, -1) : host;
  return canonicalIpv6(bare) ?? host;
}

/** Are two listen hosts the same address (comparableHost on both sides)? */
export function sameListenHost(a: string, b: string): boolean {
  return comparableHost(a) === comparableHost(b);
}

/** A loopback listen host (127.0.0.0/8 or ::1): it shares the loopback with every sibling's loopback agent. */
export function isLoopbackListenHost(host: string): boolean {
  return host.startsWith('127.') || comparableHost(host) === '::1';
}
export const ENV_KEY_PATTERN = /^[A-Z][A-Z0-9_]{0,63}$/;
/** An env key that names a credential. The env file may never carry one (render/env.ts). */
export const SECRET_LOOKING_KEY = /(TOKEN|SECRET|PASSWORD|PASSPHRASE|CREDENTIAL|_KEY)$/;

/* ── constants ────────────────────────────────────────────────────────────────────── */

/** The systemd credential id the agent reads at $CREDENTIALS_DIRECTORY/SERVICE_TOKEN. */
export const SERVICE_TOKEN_CREDENTIAL = 'SERVICE_TOKEN';
/** 32 random bytes → 43 base64url chars (AgentConfig demands ≥ 32). */
export const SERVICE_TOKEN_BYTES = 32;

export const RELEASES_RETAINED_DEFAULT = 3;
export const RELEASES_RETAINED_MIN = 2;
export const RELEASES_RETAINED_MAX = 20;

/**
 * The audit trail's rotated segments are KEPT (heritage audit trail, owner ruling 2026-12-06 #5):
 * `audit_retention_months` absent = keep all. Declared, a segment sealed that many months ago or
 * more is deleted, leaving a tombstone (audit_chain.ts pruneSegments). The floor keeps a year.
 */
export const AUDIT_RETENTION_MONTHS_MIN = 12;
export const AUDIT_RETENTION_MONTHS_MAX = 1200;

export type WebServer = 'apache' | 'nginx';
export type MediaMode = 'shared' | 'copy' | 'none';
export type ProvisionApi = 'v1' | 'v2';

/**
 * THE configtest binaries per server — the one definition, a CLOSED list in preference
 * order. The agent runs `sudo -n <bin> -t` (src/exec.ts re-exports it), the plan requires
 * it root-owned with a root-owned, non-writable ancestry, and the sudoers rule (render/)
 * grants exactly it. One path cannot serve every distribution: Debian/Ubuntu ship the real
 * `apache2ctl` (it sources /etc/apache2/envvars; `apachectl` is only a symlink to it), RHEL
 * and upstream ship a real `apachectl`. derive() picks the first candidate that is a real
 * file on the host (pickConfigtestBinary) and renders it into BOTH the sudoers rule and the
 * agent env (WEB_CONFIGTEST_BIN), so the two can never disagree. It is never declared: a
 * free path would widen what root runs; the list is the whole universe.
 */
export const WEB_CONFIGTEST_CANDIDATES: Readonly<Record<WebServer, readonly string[]>> = Object.freeze({
  apache: Object.freeze(['/usr/sbin/apache2ctl', '/usr/sbin/apachectl']),
  nginx: Object.freeze(['/usr/sbin/nginx']),
});

export function isConfigtestBinary(server: WebServer, bin: string): boolean {
  return WEB_CONFIGTEST_CANDIDATES[server].includes(bin);
}

/**
 * THE MEDIA SERVED BY THE WORK INSTANCE'S OWN BACKEND (owner pick (a), 2026-12-13). On ONE machine
 * whose work system runs on Apache, every instance runs its own backend httpd `dedalo-web@<i>`, as
 * an account whose only group is the instance's (the work installer's owner ruling E4): the host
 * Apache reads no instance file, so it cannot serve a `shared` media root. The publication vhost
 * then PROXIES its media to that backend (render/web_include.ts), and the agent's media include is
 * loaded by the BACKEND — in its rules directory, tested with `<httpd> -t -f <backend.conf>` and
 * reloaded as `dedalo-web@<i>.service`. The backend's binaries, one per family (the work
 * installer's os rows: Debian/Ubuntu apache2, the RHEL family httpd).
 */
export const BACKEND_HTTPD_CANDIDATES: readonly string[] = Object.freeze(['/usr/sbin/apache2', '/usr/sbin/httpd']);

/** The work installer's backend unit template (src/core/install/host/web/apache_backend.ts backendUnit). */
export const BACKEND_UNIT_PATTERN = /^dedalo-web@[a-z][a-z0-9_]{1,31}$/;

/** The backend's configuration file name, and the agent's directory beside it (apache_backend.ts backendFiles). */
export const BACKEND_CONFIG_NAME = 'backend.conf';
export const BACKEND_RULES_DIR_NAME = 'publication';

export function isBackendHttpd(bin: string): boolean {
  return BACKEND_HTTPD_CANDIDATES.includes(bin);
}

/**
 * The first candidate `isRealFile` accepts (an lstat regular file, never a symlink), else the
 * first candidate: the plan then refuses it by name, listing every candidate. Without a probe
 * (render, examples, tests) the first candidate stands.
 */
export function pickConfigtestBinary(server: WebServer, isRealFile?: (path: string) => boolean): string {
  const candidates = WEB_CONFIGTEST_CANDIDATES[server];
  const found = isRealFile ? candidates.find(path => isRealFile(path)) : undefined;
  const picked = found ?? candidates[0];
  if (picked === undefined) throw new Error(`layout: no configtest candidate for '${server}'`);
  return picked;
}

/**
 * The binaries `-S`/`-M`/`-t -D DUMP_INCLUDES`/`-v` run against (spec §2.2): Debian's real
 * `apache2ctl`, and on EL `httpd` itself — EL's `apachectl` is a reduced script that is fine for
 * `-t` but not relied on for the dumps.
 */
export const APACHE_DUMP_CANDIDATES: readonly string[] = Object.freeze(['/usr/sbin/apache2ctl', '/usr/sbin/httpd']);

/** The dump binary this host has, or null. Never web.configtestBin: on EL that is `apachectl`, which the exec door refuses for a dump. */
export function pickApacheDumpBinary(isRealFile: (path: string) => boolean): string | null {
  return APACHE_DUMP_CANDIDATES.find(path => isRealFile(path)) ?? null;
}

/** A PHP-FPM master: Debian `php-fpm<v>`, EL AppStream `php-fpm`, Remi SCL `php<NN>` (spec S5). */
export const FPM_BIN_PATTERN = /^(\/usr\/sbin\/php-fpm(\d+\.\d+)?|\/opt\/remi\/php\d{2}\/root\/usr\/sbin\/php-fpm)$/;
/** A PHP CLI, after realpath: Debian `php<v>`, EL `php`, Remi `php<NN>`'s (spec S5). */
export const PHP_CLI_PATTERN = /^(\/usr\/bin\/php(\d+\.\d+)?|\/opt\/remi\/php\d{2}\/root\/usr\/bin\/php)$/;

/**
 * HOST-WIDE STATE (spec S11): what several instances on one host share. An instance name cannot
 * start with '_' (INSTANCE_PATTERN), so `_host` never collides with an instance's own directory
 * under V1_VAR_BASE. The `paths.host_base` override repoints the whole tree (scratch gates only).
 */
export const V1_VAR_BASE = '/var/lib/dedalo_publication_host';
export const HOST_BASE = '/var/lib/dedalo_publication_host/_host';
export const HOST_LOCKS_DIR = `${HOST_BASE}/locks`;
export const HOST_NGINX_MAP_DIR = `${HOST_BASE}/nginx_map`;
export const HOST_NGINX_CONTRIB_DIR = `${HOST_NGINX_MAP_DIR}/contrib`;
/**
 * The host map renderer's REAL directory (root 0755): `identities.json` (rewritten on every apply,
 * read here by the renderer), the `current` link and the version directories it switches between
 * (ROOT COPIES SWITCHED WHOLE: agent_runtime.ts) — the unit runs `<dir>/current/…`.
 */
export const HOST_MAP_RENDERER_DIR = `${HOST_BASE}/map_renderer`;
/** The audit-rotator copies' directory name under host_base (one subdirectory per instance). */
export const AUDIT_ROTATOR_DIR = 'audit_rotator';
export const RULES_APPLIER_DIR = 'rules_applier';
export const RULES_UNIT_PREFIX = 'dedalo-pubhost-rules-';
/**
 * The agent runtime copies' directory name under host_base (one subdirectory per instance: owner
 * ruling 2026-12-16, RCZ-057, provision/agent_runtime.ts). A name of its own, never `<host_base>/<i>`
 * itself: an instance may be called `locks`, `nginx_map`, `map_renderer` or `audit_rotator`
 * (INSTANCE_PATTERN admits them), which would land the copy inside another host-wide directory.
 */
export const AGENT_RUNTIME_DIR = 'runtime';
/**
 * The stable name in each of root's code copies' real directories (the agent runtime's, the audit
 * rotator's, the host map renderer's) that every unit names (agentRuntimeDir, auditRotatorDir,
 * mapRendererDir): a root-owned symbolic link to the version directory serving now, `<digest>/`
 * beside it — switched by rename once a new version is whole (review finding 7; coordinator ruling
 * 2026-12-17 for the rotator and the renderer; agent_runtime.ts header).
 */
export const AGENT_RUNTIME_CURRENT = 'current';
/** The root oneshot that renders the host-wide nginx map (spec §13.5), a bare unit name. */
export const HOST_MAP_UNIT = 'dedalo-pubhost-map';
/**
 * FAPOLICYD (spec §9.11; C7 campaign 2026-11-30, S4). On a host where fapolicyd is INSTALLED (its
 * CLI is a real file: derive()'s DeriveHost.fapolicyd, the one host probe) each instance gets ONE
 * RULE FILE, `/etc/fapolicyd/rules.d/40-dedalo-pubhost-<instance>.rules`, root-written by
 * `provision apply` (fapolicyd_instance.ts renders it through the one renderer, fapolicyd_rules.ts):
 * the agent's pinned Bun directory may run, and open the agent's code and the releases — BY
 * DIRECTORY. Nothing is added to fapolicyd's trust database: the trust file this instance used to
 * get (`trust.d/dedalo_<instance>`, one line per file of every release) reached 40 713 lines for
 * ONE v2 release and overflowed the database (`MDB_MAP_FULL`, default 15 MiB) — the release was
 * refused `trust_failed` at the first push. That file, the root oneshot that rewrote it
 * (`dedalo-pubhost-trust-<instance>.service`) and its result record are RETIRED: the provision
 * record names the first two (retire.ts), the plan removes the third (LEGACY_TRUST_RESULT_NAME).
 */
export const FAPOLICYD_CLI = '/usr/sbin/fapolicyd-cli';
/** fapolicyd's rule compiler: `--load` compiles rules.d and has a running daemon read the result. */
export const FAGENRULES = '/usr/sbin/fagenrules';
export const FAPOLICYD_CONF = '/etc/fapolicyd/fapolicyd.conf';
export const FAPOLICYD_UNIT = 'fapolicyd.service';
/** fapolicyd's own group: the group its package gives the files under /etc/fapolicyd (root:fapolicyd). */
export const FAPOLICYD_GROUP = 'fapolicyd';
/** The retired trust oneshot's record in `<config_base>/<instance>/`: removed by the plan when found. */
export const LEGACY_TRUST_RESULT_NAME = 'fapolicyd_trust.json';
/**
 * WHAT FAPOLICYD LOADED, AS THE PROVISIONER KNOWS IT (review febefad040 F1): `<config_base>/<instance>/
 * fapolicyd_rules.loaded` holds the sha256 of the rule file's bytes at the last `fagenrules --load`
 * that exited 0 — written by apply AFTER that exit, never before. The plan loads whenever a running
 * daemon's record is not the digest of the file as rendered: a file written by a run whose load
 * failed (or whose earlier action failed, the load being in the tail) is loaded by the next run.
 */
export const FAPOLICYD_LOADED_NAME = 'fapolicyd_rules.loaded';
/** The rule set's name (fapolicyd_rules.ts FAPOLICYD_RULES_NAME): the file is `40-dedalo-pubhost-<instance>.rules`. */
export function fapolicydRulesName(instance: string): string {
  return `pubhost-${instance}`;
}
/**
 * The rule set of the guided install's own staged Bun (deploy/install.sh `fapolicyd_gate`): the file is
 * `40-dedalo-pubhost-init-<instance>.rules`, written by install.sh, removed by init with the stage.
 */
export function initFapolicydRulesName(instance: string): string {
  return `pubhost-init-${instance}`;
}
/**
 * Where that rule set lives. Spelled here, not imported: fapolicyd_rules.ts is the renderer's
 * module and this file is in root's host-map renderer closure (host_map_renderer.ts), which must
 * not grow by it. tests/provision_fapolicyd.test.ts holds this EQUAL to fapolicydRulesPath().
 */
export function instanceFapolicydRulesPath(instance: string): string {
  return `/etc/fapolicyd/rules.d/40-dedalo-${fapolicydRulesName(instance)}.rules`;
}
/** The group every agent unit gets through SupplementaryGroups= (spec S11). Created only by init (D2). */
export const PUBHOST_GROUP = 'dedalo_pubhost';
export const DEFAULT_NGINX_CONF_D = '/etc/nginx/conf.d';
export const NGINX_MAP_INCLUDE_NAME = 'dedalo_media_map.conf';
export const NGINX_MAP_INCLUDE_PATH = `${DEFAULT_NGINX_CONF_D}/${NGINX_MAP_INCLUDE_NAME}`;
/** The lock files in HOST_LOCKS_DIR (spec S12, §7): root-created, flocked, never removed. */
export const HOST_LOCK_FILES = Object.freeze({ provision: 'provision.lock', web: 'web.lock' } as const);
export type HostLockName = keyof typeof HOST_LOCK_FILES;

/**
 * The per-site home made root-owned by init (decision B). 0755 as decided; owner question 1 asks
 * for 0711 (search without listing). One constant: changing it changes init and the guide together.
 */
export const HOME_ROOT_MODE = 0o755;
/** The Linux kernel floor Bun documents for the pinned version (spec S8); moves with `.bun-version`. */
export const BUN_KERNEL_FLOOR = '5.1';
/** The lowest PHP the v1 API runs on — provisional, measured by the EL drill (spec S5). */
export const V1_PHP_FLOOR = '8.1';
/** The lowest nginx the rendered include and map parse on — provisional, measured by the drills. */
export const NGINX_FLOOR = '1.14';
/**
 * The oldest systemd the rendered units run on (spec S10): SocketBindAllow=/SocketBindDeny= are
 * 249 (a second fence: v2 listens on a unix socket whatever systemd does with them, and a systemd
 * built without its BPF framework ignores them — render/unit_v2.ts); LoadCredential= and
 * ProtectProc= 247. ONE profile — every supported OS ships more (Debian 12 and EL 9: 252, Ubuntu 24.04: 255,
 * Debian 13 and EL 10: 257, Ubuntu 26.04: 259); below it `host.systemd` blocks init and plan
 * refuses.
 */
export const SYSTEMD_FLOOR = 249;

/** A site's domain (spec S6). Lower case: it names a home directory and a pool. */
export const DOMAIN_PATTERN = /^(?=.{1,253}$)([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z]{2,63}$/;
/** A declared PHP version, `<major>.<minor>` (spec S6). */
export const FPM_VERSION_PATTERN = /^\d+\.\d+$/;
/** A URL path the web include serves an API under (spec S6). No `..`, no trailing '/' (checked apart). */
export const API_PATH_PATTERN = /^\/[A-Za-z0-9._/-]+$/;
/**
 * `media.url_dir` / `media.image_folder`: ONE folder name, exactly what the map's envelope grammar
 * takes as a segment (rules/directives.ts envelopeProblem; tests/provision_schema.test.ts holds the two).
 */
export const MEDIA_SEGMENT_PATTERN = /^(?!\.{1,2}$)[A-Za-z0-9._-]{1,64}$/;
/** The work system's defaults (DEDALO_MEDIA_DIR, the image component's folder): what an absent key means. */
export const DEFAULT_MEDIA_URL_DIR = 'media';
export const DEFAULT_MEDIA_IMAGE_FOLDER = 'image';
export const DEFAULT_API_PATHS = Object.freeze({
  v1: '/dedalo/publication/server_api/v1',
  v2: '/dedalo/publication/server_api/v2',
});
/** A site home may never be one of these: they hold other sites (spec S6). */
export const FORBIDDEN_HOMES: readonly string[] = Object.freeze(['/', '/home', '/var/www', '/var/www/html', '/srv']);
/** v1 runs as its own account, never a web or catch-all one (spec S5, decision A). */
export const FORBIDDEN_V1_USERS: readonly string[] = Object.freeze(['www-data', 'apache', 'nginx', 'www', 'nobody']);

export type FpmFlavor = 'debian' | 'el' | 'remi';
export const FPM_FLAVORS: readonly FpmFlavor[] = Object.freeze(['debian', 'el', 'remi']);
/** Where each flavour keeps its pools (`<v>` = the version, `<NN>` = it without its dot). */
export const FPM_POOL_DIRS: Readonly<Record<FpmFlavor, string>> = Object.freeze({
  debian: '/etc/php/<v>/fpm/pool.d',
  el: '/etc/php-fpm.d',
  remi: '/etc/opt/remi/php<NN>/php-fpm.d',
});

export type LayoutKind = 'home' | 'system';
/** The directory names of the per-site home layout (decision B), and their relocations (S6). */
export const HOME_LAYOUT_NAMES = Object.freeze({ stateRoot: 'dedalo', agentDir: 'host_agent', bunDir: '.bun' });

/**
 * How a plan refusal names the account that runs Dédalo: the declaration does not carry it.
 * `provision init` knows the account and puts its name there (init/compare.ts applyItems).
 */
export const ENGINE_ACCOUNT_PLACEHOLDER = '<that account>';

/**
 * THE SITE'S WEB SERVER LOGS (owner decision 1(c), 2026-10-09): OUTSIDE the home, in the
 * distribution's own log directory, one subdirectory per site — `/var/log/apache2/<domain>`
 * (Debian, Ubuntu), `/var/log/httpd/<domain>` (EL), `/var/log/nginx/<domain>` (every family).
 * Ubuntu 26.04's apache2.service is sandboxed (ProtectHome=read-only, ProtectSystem=full,
 * ReadWritePaths=/var/log/apache2): a log under /home passes `apache2ctl -t` but the unit cannot
 * start. The distribution's directory is writable by every web server unit, labelled httpd_log_t by
 * the policy's own `/var/log/(httpd|nginx)(/.*)?` rule on EL (no rule of ours), and root's.
 * `paths.web_log_base` repoints the base (scratch gates only).
 */
export function webLogBase(server: WebServer, family: OsFamily): string {
  if (server === 'nginx') return '/var/log/nginx';
  return family === 'debian' ? '/var/log/apache2' : '/var/log/httpd';
}

/**
 * THE SITE'S DISTRIBUTION FAMILY (spec S6): what the site's web logs and their rotation depend on
 * (webLogBase, render/logrotate.ts's log group). A v1 site gets it from its FPM flavour (Remi is
 * an EL repository); a v2-only site — no PHP anywhere — declares it (`site.os_family`). Declared
 * beside an FPM flavour, the two must agree.
 */
export type OsFamily = 'debian' | 'el';
export const OS_FAMILIES: readonly OsFamily[] = Object.freeze(['debian', 'el']);
export function familyOfFlavor(flavor: FpmFlavor): OsFamily {
  return flavor === 'debian' ? 'debian' : 'el';
}
export const HOME_RELOCATED_NAMES = Object.freeze({
  stateRoot: 'dedalo_publication',
  agentDir: 'dedalo_host_agent',
  bunDir: '.dedalo_bun',
});
export const SYSTEM_LAYOUT = Object.freeze({
  stateBase: '/srv/dedalo_publication_host',
  agentDir: '/opt/dedalo_publication_host/host_agent',
  bunBin: '/opt/dedalo_publication_host/bun/bin/bun',
});

export const DEFAULT_PATHS = Object.freeze({
  configBase: '/etc/dedalo_publication_host',
  unitDir: '/etc/systemd/system',
  sudoersDir: '/etc/sudoers.d',
  polkitRulesDir: '/etc/polkit-1/rules.d',
  /** The per-site web log rotation (render/logrotate.ts): the distribution's own files glob /var/log/<server>/*.log only. */
  logrotateDir: '/etc/logrotate.d',
  runtimeBase: '/run/dedalo_publication_host',
  hostBase: HOST_BASE,
  nginxConfD: DEFAULT_NGINX_CONF_D,
  v1VarBase: V1_VAR_BASE,
});

export const AGENT_UNIT_PREFIX = 'dedalo-publication-host-';
/**
 * The v2 scratch boot's TEMPLATE unit is `<v2.unit>-scratch@.service`; an
 * instance is `<v2.unit>-scratch@<slot>.service` (render/unit_v2.ts, the polkit start/stop grant).
 */
export const V2_SCRATCH_TEMPLATE_SUFFIX = '-scratch@';

/**
 * v2 LISTENS ON A UNIX SOCKET, ONE PER UNIT (owner ruling 2026-12-16, RCZ-049): no loopback port
 * exists for another local process to bind, take in a restart gap, or answer on. Every path below
 * is derived from the INSTANCE NAME alone — never declared — so two instances' sockets are
 * disjoint by construction (siblings.ts still judges it, as a gate):
 *
 *   /run/dedalo_publication_v2/                  root 0755 (systemd: a RuntimeDirectory= parent)
 *   /run/dedalo_publication_v2/<instance>/       root 0755 (idem; never removed while the host runs)
 *     live/v2.sock                               the v2 unit's     (RuntimeDirectory=…/live)
 *     scratch<slot>/v2.sock                      a scratch boot's  (RuntimeDirectory=…/scratch%i)
 *
 * WHY /run AND RuntimeDirectory= (not a directory of the state tree): systemd creates each
 * innermost directory for the unit that starts, owned by its User=/Group= with
 * RuntimeDirectoryMode=, and REMOVES it when that unit stops — so a killed process never leaves a
 * stale socket for the next start, and no provisioned directory has to be kept right by apply. It
 * is also outside the state tree, whose ownership law (instance/roots.ts) admits no v2-owned
 * directory. ONE directory per unit (live, each slot): a stop of one never removes another's socket.
 * The instance name has no '/' and no '.', so `<instance>` is one segment no sibling shares.
 */
export const V2_RUNTIME_BASE = '/run/dedalo_publication_v2';
/** The socket's name inside its unit's runtime directory. */
export const V2_SOCKET_NAME = 'v2.sock';
/** The live unit's runtime directory name, under `<V2_RUNTIME_BASE>/<instance>/`. */
export const V2_LIVE_DIR_NAME = 'live';
/** A scratch slot's runtime directory is `scratch<slot>`; the slot is the template's `%i`. */
export const V2_SCRATCH_DIR_PREFIX = 'scratch';
/** How many scratch slots an instance has (one scratch is live at a time: the per-API lock). */
export const V2_SCRATCH_SLOTS = 4;
/** A slot as the unit instance spells it: one digit 0..V2_SCRATCH_SLOTS-1 (polkit's grant, the template's %i). */
export const V2_SCRATCH_SLOT_PATTERN = /^[0-3]$/;

/** The v2 sockets of one instance (all derived from its name). */
export interface V2Sockets {
  /** `<V2_RUNTIME_BASE>/<instance>`: the parent of every unit's runtime directory (root's). */
  readonly instanceDir: string;
  /** The live unit's socket, `<instanceDir>/live/v2.sock`. */
  readonly live: string;
  /** The live unit's RuntimeDirectory= (relative to /run). */
  readonly liveRuntimeDirectory: string;
  /** The scratch template's RuntimeDirectory= with the slot as `%i` (relative to /run). */
  readonly scratchRuntimeDirectory: string;
}

/** The instance's v2 sockets (V2_RUNTIME_BASE's header). */
export function v2Sockets(instance: string): V2Sockets {
  const relative = `${basename(V2_RUNTIME_BASE)}/${instance}`;
  const instanceDir = join(V2_RUNTIME_BASE, instance);
  return Object.freeze({
    instanceDir,
    live: join(instanceDir, V2_LIVE_DIR_NAME, V2_SOCKET_NAME),
    liveRuntimeDirectory: `${relative}/${V2_LIVE_DIR_NAME}`,
    scratchRuntimeDirectory: `${relative}/${V2_SCRATCH_DIR_PREFIX}%i`,
  });
}

/**
 * A scratch slot's socket, from the LIVE socket's path (the agent knows that one: V2_SOCKET):
 * `<live>/../../scratch<slot>/v2.sock`. The agent and the template agree because both derive from
 * v2Sockets; tests/v2_socket.test.ts holds the two equal.
 */
export function v2ScratchSocket(liveSocket: string, slot: number): string {
  if (!V2_SCRATCH_SLOT_PATTERN.test(String(slot))) throw new Error(`v2ScratchSocket: slot '${slot}' is not 0-${V2_SCRATCH_SLOTS - 1}`);
  return join(dirname(dirname(liveSocket)), `${V2_SCRATCH_DIR_PREFIX}${slot}`, V2_SOCKET_NAME);
}

/**
 * THE REFUSAL OF A RETIRED `v2.port` (owner ruling 2026-12-16, RCZ-049): v7 is pre-stable, so no
 * shim reads it — but a declaration still carrying it is refused by name, never silently ignored.
 * schema.ts and derive() both say this.
 */
export const V2_PORT_RETIRED =
  'v2 no longer listens on a TCP port (owner ruling 2026-12-16, RCZ-049): it listens on its own unix socket, ' +
  `${V2_RUNTIME_BASE}/<instance>/${V2_LIVE_DIR_NAME}/${V2_SOCKET_NAME}, which the web server proxies to. ` +
  "Remove 'v2.port' from the declaration and write 'v2.health_url' without a port (http://localhost/health), then run provision apply";

/* ── the declaration (validated structurally by schema.ts, semantically by derive) ── */

export type DeclaredListen =
  | { readonly kind: 'unix' }
  | { readonly kind: 'tls'; readonly host: string; readonly port: number };

export interface HostDeclaration {
  readonly instance: string;
  readonly listen: DeclaredListen;
  readonly agent_user: string;
  /** Required for a unix listener (socket group, spec §1.1); refused for tls. */
  readonly engine_group?: string;
  /** The checkout of publication/host_agent on this host (the unit's WorkingDirectory). */
  readonly agent_dir: string;
  readonly web: {
    readonly server: WebServer;
    readonly unit: string;
    /**
     * nginx only: who defines the host-wide http{} media map (spec §13.6). `conf_d`: the
     * provisioned include + the root map renderer; `none` (default): the operator's hand map.
     */
    readonly nginx_map?: NginxMapMode;
    /** Every directory of a declared vhost log path (spec §5.9): the agent's `nginx -t` opens them. */
    readonly log_dirs?: readonly string[];
  };
  /**
   * The website this instance serves under (spec S6). Optional: a declaration without it keeps
   * its bytes and its meaning; every site renderer applies only when it is present.
   */
  readonly site?: DeclaredSite;
  /**
   * THE PUBLICATION API v1 — OPTIONAL (legacy: v6-era websites). A declaration WITHOUT it is a
   * v2-only instance with no PHP anywhere: no php_bin, no site.fpm, no v1 pool, no v1 tree, no v1
   * web handler, no v1 log rotation; the agent refuses a v1 release (no PHP_BIN). The v1-only keys
   * (php_bin, site.fpm, site.api_paths.v1, paths.fpm_pool_dir, paths.v1_var_base) are refused
   * without it, by name, and php_bin (+ site.fpm with a site) is required with it.
   *
   * `user`: the USER the Publication API v1 runs as — the user of v1's OWN dedicated PHP-FPM pool
   * (decision A, spec S5: with `site` the provisioner renders that pool; never the website's
   * pool, never a web or catch-all account — FORBIDDEN_V1_USERS). It
   * OWNS the v1 configuration (shared/server_config_api.php, mode 0400/0600): the group
   * cannot separate sites that share it, the owner can. The agent never reads that file — it
   * stats and links it — so v1/shared is root:root 0711 and the agent joins no v1 group.
   * releases/install.ts refuses a configuration readable by group or others.
   */
  readonly v1?: {
    readonly user: string;
  };
  readonly state_root: string;
  /**
   * `selinux_label` (shared mode only): the operator's consent that `provision apply` labels their
   * shared media directory `httpd_sys_content_t` (the S9 `M(/.*)?` rule + `restorecon -R`). It is
   * `provision init`'s `selinux.media_access=act` answer, kept where apply and check read it; copy
   * mode is the agent's own tree and is always labelled. Ignored on a host without SELinux.
   */
  readonly media: {
    readonly mode: MediaMode;
    readonly root?: string;
    /**
     * The two folder names of the work system's media URLs, `/dedalo/<url_dir>/<image_folder>/…`:
     * its DEDALO_MEDIA_DIR and its image folder. Absent = `media` and `image`. ROOT's word on which
     * image envelope this instance may put in the host-wide nginx map (SEC7-202): `provision apply`
     * writes it into identities.json, and stops when the map is already bound to another one.
     */
    readonly url_dir?: string;
    readonly image_folder?: string;
    readonly selinux_label?: true;
    /**
     * `shared` media on ONE machine whose work system runs on Apache: the work instance's own
     * backend httpd serves it (BACKEND_HTTPD_CANDIDATES' doc). Written by provision init from the
     * work installer's record of that instance; absent on every other host.
     */
    readonly backend?: MediaBackendDeclaration;
  };
  /** The PHP CLI the agent lints a v1 release with. Only with `v1` (and then required). */
  readonly php_bin?: string;
  readonly bun_bin: string;
  readonly v2: {
    readonly unit: string;
    readonly user: string;
    readonly group: string;
    /** `http://localhost<path>`: the request the agent sends over v2's socket. No port (V2_PORT_RETIRED). */
    readonly health_url: string;
  };
  readonly releases_retained?: number;
  /** Absent: every sealed audit segment is kept. Declared: deleted after this many months (tombstoned). */
  readonly audit_retention_months?: number;
  /** Host-directory overrides. Production omits it; the scratch-root tests use it. */
  readonly paths?: {
    readonly config_base?: string;
    readonly unit_dir?: string;
    readonly sudoers_dir?: string;
    readonly polkit_rules_dir?: string;
    /** HOST_BASE (spec §2.2 scratch-root override; `provision check` prints a set one as a fact). */
    readonly host_base?: string;
    /** nginx's conf.d, where NGINX_MAP_INCLUDE_NAME lands. */
    readonly nginx_conf_d?: string;
    /** Replaces the FPM flavour's pool directory. */
    readonly fpm_pool_dir?: string;
    /** V1_VAR_BASE (`<v1_var_base>/<instance>/v1`). */
    readonly v1_var_base?: string;
    /** Replaces webLogBase() (the site's log directory is `<web_log_base>/<domain>`). */
    readonly web_log_base?: string;
    /** DEFAULT_PATHS.logrotateDir. */
    readonly logrotate_dir?: string;
  };
}

export type NginxMapMode = 'conf_d' | 'none';

export interface DeclaredSite {
  readonly domain: string;
  /** Default `/home/<domain>`. */
  readonly home?: string;
  /** Required for a v2-only site (no FPM flavour to derive it from); else it must agree with site.fpm.flavor. */
  readonly os_family?: OsFamily;
  /**
   * WHERE THE SITE'S WEB SERVER LOGS ARE ROTATED (home layout; C7 campaign 2026-11-30). Absent:
   * provision apply creates the site's own log directory (`<web_log_base>/<domain>`) and renders
   * its rotation — for a vhost that logs there, or that should (init's `web.logs` offers the
   * move). `'elsewhere'`: every log file the vhost names is already rotated by another rotation
   * (the web server package's own, `/var/log/apache2/*.log`), or the vhost names none of its
   * own — so NEITHER is provisioned: an empty directory and a stanza that matches nothing were
   * what every stock host got. A STATED fact, not read by apply: apply never parses the
   * operator's vhost (init does, and writes what it read here: init/web_logs.ts).
   */
  readonly web_logs?: 'elsewhere';
  /** Default DEFAULT_API_PATHS. `v1` only with the v1 block. */
  readonly api_paths?: { readonly v1?: string; readonly v2: string };
  /** The FPM install the dedicated v1 pool runs in. Required with `v1`, refused without it. */
  readonly fpm?: { readonly flavor: FpmFlavor; readonly version: string };
}

/* ── the modes matrix: a renderer or the plan names a ROW, never an owner or a number ── */

export type ModeOwner = 'root' | 'agent' | 'v1' | 'v2';
export type ModeGroup = 'root' | 'v2Group' | 'engineGroup' | 'pubhost' | 'backendGroup' | 'v2SocketGroup';

export interface ArtifactMode {
  readonly owner: ModeOwner;
  readonly group: ModeGroup;
  readonly mode: number;
}

function row(owner: ModeOwner, group: ModeGroup, mode: number): ArtifactMode {
  return Object.freeze({ owner, group, mode });
}

/**
 * The state-tree rows take their OWNER from STATE_TREE_OWNERSHIP (instance/roots.ts): the
 * agent's preflight and this matrix cannot disagree about who owns what. No row inside the
 * state tree is group- or world-writable (the preflight refuses that).
 */
export const MODES = Object.freeze({
  configBase: row('root', 'root', 0o755),
  instanceDir: row('root', 'root', 0o755),
  credentialsDir: row('root', 'root', 0o700),
  credential: row('root', 'root', 0o600),
  envFile: row('root', 'root', 0o644),
  tlsDir: row('root', 'root', 0o755),
  tlsPublic: row('root', 'root', 0o644),
  tlsCaKey: row('root', 'root', 0o600),
  tlsServerKey: row('agent', 'root', 0o400),
  engineBundleDir: row('root', 'root', 0o700),
  engineBundleFile: row('root', 'root', 0o600),
  engineFragment: row('root', 'root', 0o644),
  unitFile: row('root', 'root', 0o644),
  sudoers: row('root', 'root', 0o440),
  polkit: row('root', 'root', 0o644),
  stateRoot: row(STATE_TREE_OWNERSHIP.stateRoot, 'root', 0o755),
  marker: row('root', 'root', 0o644),
  publicationApi: row(STATE_TREE_OWNERSHIP.publicationApi, 'root', 0o755),
  apiRoot: row('root', 'root', 0o755),
  apiLinks: row('agent', 'root', 0o755),
  releases: row('agent', 'root', 0o755),
  staging: row('agent', 'root', 0o700),
  // Traverse only: the agent stats and links its files, the v1 pool user reads the one it owns.
  v1Shared: row('root', 'root', 0o711),
  rules: row(STATE_TREE_OWNERSHIP.rules, 'root', 0o755),
  rulesStaging: row(STATE_TREE_OWNERSHIP.rulesStaging, 'root', 0o700),
  rulesApplier: row('root', 'root', 0o755),
  audit: row(STATE_TREE_OWNERSHIP.audit, 'root', 0o755),
  // The audit contract (instance/roots.ts): agent-owned 0600, then append-only (chattr +a — plan.ts/apply.ts).
  auditFile: row(STATE_TREE_OWNERSHIP.auditFile, 'root', 0o600),
  mediaCopy: row('agent', 'root', 0o755),
  /**
   * The media backend's `publication/` directory (BACKEND_HTTPD_CANDIDATES' doc): root writes the
   * validated include there (rules_apply_main.ts), the backend (the instance group) reads it.
   */
  rulesBackend: row('root', 'backendGroup', 0o2750),
  // ── provision init, step 1 (spec §2.2, §5, §7, §13.2) ──
  /**
   * `<config_base>/<instance>/v2.env`: systemd reads it as root (EnvironmentFile=). Root's file in root's
   * directory, never under the site's home (owner decision 2026-12-23, item 15).
   */
  v2Env: row('root', 'root', 0o600),
  /** v1/shared/server_config_api.php: owned by the v1 pool's user (decision A), never group-readable. */
  v1Config: row('v1', 'root', 0o400),
  /** `<configBase>/<instance>/web.<server>.conf`, the stamped web include (spec S4). */
  webInclude: row('root', 'root', 0o644),
  /** The dedicated v1 pool (spec S5). */
  fpmPool: row('root', 'root', 0o644),
  /** `<webLogBase>/<domain>`: the server's master writes it as root (layout.ts webLogBase). */
  webLogs: row('root', 'root', 0o755),
  /** `<logrotate_dir>/dedalo_<instance>_web` and `…_v1` (render/logrotate.ts). */
  logrotate: row('root', 'root', 0o644),
  /** NGINX_MAP_INCLUDE_PATH, host-wide (spec §13.6). */
  nginxMapInclude: row('root', 'root', 0o644),
  /** `<v1_var_base>/<instance>/v1`: traverse only. */
  v1Var: row('root', 'root', 0o711),
  /** `<v1Var>/tmp` and `<v1Var>/log`: the v1 pool's own. */
  v1VarWork: row('v1', 'root', 0o700),
  hostBase: row('root', 'root', 0o755),
  /** SEC7-063: root-only — rules_apply runs as root; agents must never flock web.lock. */
  hostLocks: row('root', 'root', 0o700),
  hostProvisionLock: row('root', 'root', 0o600),
  hostWebLock: row('root', 'root', 0o600),
  /** The live host map: root-written only (spec §13.5). */
  hostNginxMap: row('root', 'root', 0o755),
  /** Sticky + setgid: an agent replaces or removes only its own contribution. */
  hostNginxContrib: row('root', 'pubhost', 0o3770),
  /**
   * `contrib/<instance>.json`, PRE-CREATED empty by root for its own agent (RCZ-200): the final
   * name is never free, so no sibling can squat it before the instance's first rules.map (the
   * sticky bit then protects the agent's file, not the squatter's). The agent replaces it by rename.
   */
  hostNginxContribution: row('agent', 'pubhost', 0o640),
  hostMapRenderer: row('root', 'root', 0o755),
  /** `<host_base>/audit_rotator` and each instance's copy below it (RCY-100): root's, read-only to all. */
  auditRotator: row('root', 'root', 0o755),
  /**
   * `<host_base>/runtime` and each instance's agent runtime copy below it (RCZ-057): root's, read
   * and run by the agent and v2 accounts, written by nobody else.
   */
  agentRuntime: row('root', 'root', 0o755),
  /** `<host_base>/api_v2`: every instance's v2 tree below it (apiV2Root); each instance's own root is `apiRoot`. */
  apiV2Base: row('root', 'root', 0o755),
  /**
   * Each v2 unit's RuntimeDirectory= (layout.ts V2_RUNTIME_BASE; owner ruling 2026-12-17, Q5/RCZ-049):
   * systemd creates it at the start from the unit's User=/Group= and RuntimeDirectoryMode= (render/
   * unit_v2.ts renders THIS row), never provision apply. Owner rwx (binds, unlinks its socket); the
   * socket group (web account + agent) traverse only — the socket inside is 0660; others nothing.
   */
  v2Runtime: row('v2', 'v2SocketGroup', 0o710),
  /** `<INIT_BASE>` and `<INIT_BASE>/<instance>` (spec §7). */
  initState: row('root', 'root', 0o700),
  journal: row('root', 'root', 0o600),
  /** `<INIT_BASE>/<instance>/init.lock` (+ its owner record), spec §7. */
  initLock: row('root', 'root', 0o600),
  /** `<config_base>/<instance>/provisioned.json`: what apply provisioned that a later declaration may retire (retire.ts). */
  provisionRecord: row('root', 'root', 0o644),
});

export type ModeKey = keyof typeof MODES;

export interface DirSpec {
  readonly path: string;
  readonly modeKey: ModeKey;
}

/* ── the derived layout ───────────────────────────────────────────────────────────── */

export interface ApiDirs {
  readonly root: string;
  readonly releases: string;
  /**
   * The directory that holds this API's configuration: v1 its own `shared/`; v2 the instance's
   * directory under config_base (root's, outside the site's home), where its `v2.env` is.
   */
  readonly shared: string;
  readonly staging: string;
  /** Agent-owned directory holding `current` and `scratch` symlinks (keeps `apiRoot` root-owned). */
  readonly links: string;
  /** The `current` symlink. Created by the agent (store.ts promote), never by the provisioner. */
  readonly current: string;
  /**
   * The `scratch` symlink the v2 scratch template unit runs from. Repointed by the agent before
   * each scratch boot (a release under test), never created by the provisioner.
   */
  readonly scratch: string;
}

export interface UnixListenLayout {
  readonly kind: 'unix';
  /** For the unit's RuntimeDirectory= (relative to /run). */
  readonly runtimeDirectory: string;
  readonly runtimeDir: string;
  readonly socketPath: string;
}

export interface TlsListenLayout {
  readonly kind: 'tls';
  readonly host: string;
  readonly port: number;
}

export interface TlsPaths {
  readonly dir: string;
  readonly caCert: string;
  readonly caKey: string;
  readonly serverCert: string;
  readonly serverKey: string;
  /** The agent pins its OWN CA as the only client CA (D2). */
  readonly clientCa: string;
}

/** The derived FPM install the dedicated v1 pool runs in (spec S5 table). */
export interface FpmLayout {
  readonly flavor: FpmFlavor;
  readonly version: string;
  /** `dedalo_<instance>_v1`. */
  readonly pool: string;
  readonly poolFile: string;
  /** Bare unit name (no `.service`). */
  readonly unit: string;
  readonly bin: string;
  readonly cli: string;
  /** The pool's unix socket. */
  readonly listen: string;
  /** listen.owner / listen.group: the web server's user (derived, never discovered at render time). */
  readonly webUser: string;
}

/** The v1 half of a site: present exactly when the declaration has `v1` (spec S5). */
export interface SiteV1Layout {
  readonly apiPath: string;
  readonly fpm: FpmLayout;
  /** `<v1_var_base>/<instance>/v1` and its pool-owned `tmp/`, `log/`. */
  readonly var: { readonly root: string; readonly tmp: string; readonly log: string };
}

export interface SiteLayout {
  readonly domain: string;
  readonly home: string;
  /** site.os_family, or the FPM flavour's family (familyOfFlavor). */
  readonly family: OsFamily;
  /**
   * The site's web server log directory, `<webLogBase()>/<domain>` (root:root, MODES.webLogs):
   * created by provision apply in the home layout, rotated by render/logrotate.ts. Never under the home.
   */
  readonly webLogsDir: string;
  /**
   * `site_dir`: webLogsDir and its rotation are provisioned (home layout). `elsewhere`
   * (site.web_logs): they are not — the vhost's logs are rotated by another rotation.
   */
  readonly webLogs: 'site_dir' | 'elsewhere';
  readonly v2ApiPath: string;
  /** null on a v2-only instance. */
  readonly v1: SiteV1Layout | null;
}

/** THE PUBLICATION API v1 of this instance — null on a v2-only one (no PHP anywhere). */
export interface V1Layout {
  /** HostDeclaration.v1.user: owns the v1 configuration and runs the v1 pool. */
  readonly user: string;
  /** HostDeclaration.php_bin: the agent's PHP_BIN (`php -l` of a v1 release). */
  readonly phpBin: string;
  /** `<publication_api>/v1`. */
  readonly dirs: ApiDirs;
  /** `<logrotate_dir>/dedalo_<instance>_v1`: the rotation of site.v1.var.log (render/logrotate.ts; every site). */
  readonly logrotatePath: string;
}

export interface HostPaths {
  readonly base: string;
  readonly locksDir: string;
  readonly provisionLock: string;
  readonly webLock: string;
  readonly nginxMapDir: string;
  readonly nginxContribDir: string;
  /** `<host_base>/map_renderer` (HOST_MAP_RENDERER_DIR): identities.json, `current`, the version directories. */
  readonly mapRendererRoot: string;
  /** `<mapRendererRoot>/current`: the renderer copy the host map unit runs (a whole version, switched). */
  readonly mapRendererDir: string;
  /** `<host_base>/audit_rotator`: the parent of every instance's audit-rotator copy (audit_rotator.ts). */
  readonly auditRotatorBase: string;
  /** `<host_base>/rules_applier`: the parent of every instance's rules-applier copy (rules_applier.ts). */
  readonly rulesApplierBase: string;
  /** `<host_base>/runtime`: the parent of every instance's agent runtime copy (agent_runtime.ts). */
  readonly agentRuntimeBase: string;
  /** `<base>/api_v2`: every instance's API v2 tree below it (apiV2Root). */
  readonly apiV2Base: string;
  readonly nginxConfD: string;
  readonly nginxMapInclude: string;
}

/** What an instance on a fapolicyd host owns of it (layout.ts FAPOLICYD_*). */
export interface FapolicydLayout {
  /** `pubhost-<instance>` (fapolicydRulesName). */
  readonly rulesName: string;
  /** `/etc/fapolicyd/rules.d/40-dedalo-pubhost-<instance>.rules`. */
  readonly rules: string;
  /** `<config_base>/<instance>/fapolicyd_trust.json`: the retired trust oneshot's record, removed when found. */
  readonly legacyResult: string;
  /** `<config_base>/<instance>/fapolicyd_rules.loaded`: the digest of the rule file fapolicyd last loaded through apply (FAPOLICYD_LOADED_NAME). */
  readonly loaded: string;
}

export interface AgentLayout {
  readonly instance: string;
  readonly declarationPath: string;
  readonly listen: UnixListenLayout | TlsListenLayout;
  readonly identity: {
    readonly agentUser: string;
    readonly engineGroup: string | null;
    readonly v2User: string;
    readonly v2Group: string;
    /**
     * The agent unit's SupplementaryGroups= (render/unit_agent.ts renders exactly this): the socket
     * group alone. Neither shared/ needs one (root:root 0711: the agent only stats and links there).
     */
    readonly agentSupplementaryGroups: readonly string[];
  };
  readonly web: {
    readonly server: WebServer;
    readonly unit: string;
    readonly configtestBin: string;
    /** Always 'none' on apache. */
    readonly nginxMap: NginxMapMode;
    readonly logDirs: readonly string[];
  };
  /** null when the declaration has no `site` block (no site renderer applies). */
  readonly site: SiteLayout | null;
  /**
   * The HOST-WIDE ProtectHome= value every agent unit renders (spec S10): `read-only` when this
   * declaration or ANY sibling (DeriveHost.anyHomeBound) has a path under a home tree, else `yes`.
   */
  readonly protectHome: 'read-only' | 'yes';
  /** True when this declaration's own paths lie under a home tree (siblings read it for protectHome). */
  readonly homeBound: boolean;
  /** Host-wide paths (spec S11, §13.2), from `paths.host_base` / `paths.nginx_conf_d`. */
  readonly host: HostPaths;
  /**
   * `<host_base>/audit_rotator/<instance>`: the instance's own real directory (root 0755) of root's
   * audit-rotator copies — `current` and the version directories it switches between. What the
   * fapolicyd and SELinux rules name (both match the resolved path).
   */
  readonly auditRotatorRoot: string;
  /**
   * `<auditRotatorRoot>/current`: root's copy of the audit rotator the instance's audit-rotate unit
   * runs (provision/audit_rotator.ts, RCY-100) — never bun_bin or agent_dir; a whole version, switched.
   */
  readonly auditRotatorDir: string;
  readonly rulesApplierRoot: string;
  readonly rulesApplierDir: string;
  readonly rulesUnitName: string;
  readonly rulesUnitPath: string;
  /**
   * `<host_base>/runtime/<instance>`: the instance's own real directory (root 0755) of root's runtime
   * copies — the `current` link and the version directories `<digest>/` it switches between
   * (agent_runtime.ts). What the fapolicyd and SELinux rules name: both match the RESOLVED path.
   */
  readonly agentRuntimeRoot: string;
  /**
   * `<agentRuntimeRoot>/current`: root's copy of the Bun and the agent's code tree the agent unit
   * and both v2 units run (provision/agent_runtime.ts; owner ruling 2026-12-16, RCZ-057), through the
   * link a whole new version replaces by rename (review finding 7) — agent_dir and bun_bin are
   * SOURCES only: no unit names either.
   */
  readonly agentRuntimeDir: string;
  readonly agentDir: string;
  readonly agentEntry: string;
  readonly bunBin: string;
  /** null on a v2-only instance (the declaration has no `v1`). */
  readonly v1: V1Layout | null;
  /** The APIs this instance serves, in ['v1', 'v2'] order: ['v2'] on a v2-only instance. */
  readonly servedApis: readonly ProvisionApi[];
  /** `selinuxLabel`: the declaration's `media.selinux_label` (shared mode only; false otherwise). */
  readonly media: {
    readonly mode: MediaMode;
    readonly root: string | null;
    readonly selinuxLabel: boolean;
    /** The declaration's `media.url_dir` (absent: the backend's folder, else `media`) and `media.image_folder`. */
    readonly urlDir: string;
    readonly imageFolder: string;
    /** The work instance's backend that serves the media (BACKEND_HTTPD_CANDIDATES' doc); null = the web server. */
    readonly backend: MediaBackendLayout | null;
  };
  /**
   * What the AGENT tests and reloads after a media include (its env, sudoers and polkit grants):
   * the web server, or the media backend (`configtestConfig` = its configuration, `-t -f`).
   */
  readonly agentWeb: { readonly unit: string; readonly configtestBin: string; readonly configtestConfig: string | null };
  /**
   * `sockets`: where the units listen (v2Sockets: derived from the instance, never declared).
   * `socketGroup`: the sockets' group (v2SocketGroup). `webAccount`: the account of the web server
   * that proxies v2 — the SITE's (its include holds the v2 proxy; a media backend serves media only,
   * never v2), webUserFor(site.family, web.server); null without a site (no include: the operator's
   * own proxy, whose account the declaration does not name — planReport says so).
   */
  readonly v2: {
    readonly unit: string;
    readonly healthUrl: string;
    readonly sockets: V2Sockets;
    readonly socketGroup: string;
    readonly webAccount: string | null;
  };
  readonly releasesRetained: number;
  /** The declared audit retention; null = keep every sealed segment (the default). */
  readonly auditRetentionMonths: number | null;
  readonly configBase: string;
  readonly instanceDir: string;
  readonly credentialsDir: string;
  readonly serviceTokenPath: string;
  readonly envFile: string;
  readonly tls: TlsPaths | null;
  readonly engineBundleDir: string;
  /** The engine's client cert + key + CA, one root 0600 file the operator carries (tls.ts). */
  readonly engineBundlePath: string;
  /** What the engine will need to pair (render/engine_fragment.ts); secret-free. */
  readonly engineFragmentPath: string;
  readonly agentUnitName: string;
  readonly agentUnitPath: string;
  readonly v2UnitPath: string;
  /** The v2 scratch boot's template unit, `<v2.unit>-scratch@.service` (render/unit_v2.ts). */
  readonly v2ScratchUnitPath: string;
  readonly sudoersPath: string;
  readonly polkitPath: string;
  /** `<logrotate_dir>/dedalo_<instance>_web`: the rotation of site.webLogsDir (render/logrotate.ts; home layout only). */
  readonly logrotatePath: string;
  readonly state: {
    readonly root: string;
    readonly marker: string;
    readonly publicationApi: string;
    /** v2 only: the v1 tree is layout.v1.dirs (absent on a v2-only instance). */
    readonly apis: { readonly v2: ApiDirs };
    readonly rules: string;
    readonly rulesStaging: string;
    readonly audit: string;
    /** The agent's append-only trail: created empty, agent-owned, never rewritten. */
    readonly auditFile: string;
  };
  /**
   * fapolicyd is installed on this host (DeriveHost.fapolicyd): the instance's rule file.
   * null = no fapolicyd: nothing of it is rendered (and a rule file an earlier apply wrote is retired).
   */
  readonly fapolicyd: FapolicydLayout | null;
  /** Every directory the plan ensures, sorted so a parent precedes its children. */
  readonly directories: readonly DirSpec[];
  /** The agent's env file (src/config.ts's env-file keys only), rendered by render/env.ts. */
  readonly envVars: Readonly<Record<string, string>>;
}

/* ── errors + helpers ─────────────────────────────────────────────────────────────── */

export class LayoutError extends Error {
  readonly field: string;
  /** The refusal sentence alone (without `layout: <field>:`): what a form shows beside the field. */
  readonly reason: string;
  constructor(field: string, message: string) {
    super(`layout: ${field}: ${message}`);
    this.name = 'LayoutError';
    this.field = field;
    this.reason = message;
  }
}

function matches(pattern: RegExp, field: string, value: unknown): string {
  if (typeof value !== 'string' || !pattern.test(value)) {
    throw new LayoutError(field, `'${String(value)}' must match ${pattern.source}`);
  }
  return value;
}

/** Absolute, no `.`/`..` segment, no `//`, no trailing slash (except `/` itself). */
export function cleanAbsolute(field: string, value: unknown): string {
  const path = matches(ABSOLUTE_PATH_PATTERN, field, value);
  const segments = path.split('/');
  if (segments.includes('..') || segments.includes('.')) {
    throw new LayoutError(field, `'${path}' must not contain '.' or '..' segments`);
  }
  const tidy = path.length > 1 ? path.replace(/\/+$/, '') : path;
  if (normalize(tidy) !== tidy) {
    throw new LayoutError(field, `'${path}' is not in normal form (repeated '/')`);
  }
  return tidy;
}

export function pathsOverlap(a: string, b: string): boolean {
  if (a === '/' || b === '/') return true;
  return a === b || a.startsWith(`${b}/`) || b.startsWith(`${a}/`);
}

/** The declaration's `media.backend` (BACKEND_HTTPD_CANDIDATES' doc). */
export interface MediaBackendDeclaration {
  /** `dedalo-web@<i>` (no `.service`). */
  readonly unit: string;
  /** The account it runs as (`dw_<i>`) and its only group (the work instance's). */
  readonly user: string;
  readonly group: string;
  /** Its 127.0.0.1 port. */
  readonly port: number;
  /** `<rules dir>/backend.conf`. */
  readonly config: string;
  /** Its httpd (BACKEND_HTTPD_CANDIDATES). */
  readonly httpd: string;
  /** The media URL path both sites serve (`/dedalo/<mediaDir>` — the engine's media URL). */
  readonly path: string;
}

export interface MediaBackendLayout extends MediaBackendDeclaration {
  /** `<dirname(config)>/publication`: the agent's include lives there (modes row rulesBackend). */
  readonly rulesDir: string;
}

/**
 * The work instance's backend that serves `shared` media (BACKEND_HTTPD_CANDIDATES' doc): only on
 * Apache, only in `shared` mode; its httpd one of the family binaries, its unit the backend
 * template's, the agent's directory beside its configuration.
 */
function deriveMediaBackend(decl: MediaBackendDeclaration, mode: MediaMode, server: WebServer, root: string | null): MediaBackendLayout {
  if (server !== 'apache') throw new LayoutError('media.backend', 'a media backend is an Apache instance backend (web.server apache)');
  if (mode !== 'shared') throw new LayoutError('media.backend', "a media backend serves the work tree itself: media.mode must be 'shared'");
  const unit = matches(BACKEND_UNIT_PATTERN, 'media.backend.unit', decl.unit);
  const httpd = cleanAbsolute('media.backend.httpd', decl.httpd);
  if (!isBackendHttpd(httpd)) {
    throw new LayoutError('media.backend.httpd', `'${httpd}' must be one of ${BACKEND_HTTPD_CANDIDATES.join(', ')}`);
  }
  const config = cleanAbsolute('media.backend.config', decl.config);
  if (basename(config) !== BACKEND_CONFIG_NAME) {
    throw new LayoutError('media.backend.config', `'${config}' must name the backend's ${BACKEND_CONFIG_NAME}`);
  }
  const path = matches(API_PATH_PATTERN, 'media.backend.path', decl.path);
  if (path.endsWith('/')) throw new LayoutError('media.backend.path', `'${path}' must not end with '/'`);
  // ONE instance's backend, serving THAT root: the work installer's names all carry the instance
  // (apache_backend.ts backendUnit/backendUser/backendFiles), and its URL path is the root's name.
  const instance = unit.slice(unit.indexOf('@') + 1);
  const user = matches(UNIX_NAME_PATTERN, 'media.backend.user', decl.user);
  if (user !== `dw_${instance}` || basename(dirname(config)) !== instance) {
    throw new LayoutError('media.backend', `unit, user and config must name one instance ('${instance}': dw_${instance}, <rules dir>/${instance}/${BACKEND_CONFIG_NAME})`);
  }
  if (root !== null && path !== `/dedalo/${basename(root)}`) {
    throw new LayoutError('media.backend.path', `'${path}' is not the media root's path (/dedalo/${basename(root)})`);
  }
  return Object.freeze({
    unit,
    user,
    group: matches(UNIX_NAME_PATTERN, 'media.backend.group', decl.group),
    port: tcpPort('media.backend.port', decl.port),
    config,
    httpd,
    path,
    rulesDir: join(dirname(config), BACKEND_RULES_DIR_NAME),
  });
}

/** `media.url_dir` and `media.image_folder` with their defaults; a backend serves one folder, so the two must agree. */
function deriveMediaFolders(decl: HostDeclaration['media'], backend: MediaBackendLayout | null): { urlDir: string; imageFolder: string } {
  const served = backend === null ? DEFAULT_MEDIA_URL_DIR : basename(backend.path);
  const urlDir = matches(MEDIA_SEGMENT_PATTERN, 'media.url_dir', decl.url_dir ?? served);
  if (backend !== null && urlDir !== served) {
    throw new LayoutError('media.url_dir', `'${urlDir}' is not the folder media.backend serves (${backend.path})`);
  }
  return { urlDir, imageFolder: matches(MEDIA_SEGMENT_PATTERN, 'media.image_folder', decl.image_folder ?? DEFAULT_MEDIA_IMAGE_FOLDER) };
}

function unitName(field: string, value: unknown): string {
  const unit = matches(UNIT_NAME_PATTERN, field, value);
  if (unit.endsWith('.service')) {
    throw new LayoutError(field, `'${unit}': name the unit without the '.service' suffix`);
  }
  return unit;
}

/** `listen.host` through the one grammar (listenHostProblem): IPv4, or a private canonical IPv6. */
function listenHost(value: unknown): string {
  const problem = listenHostProblem(value);
  if (problem !== null) throw new LayoutError('listen.host', `'${String(value)}' ${problem}`);
  return value as string;
}

function tcpPort(field: string, value: unknown): number {
  if (typeof value !== 'number' || !Number.isInteger(value) || value < 1 || value > 65535) {
    throw new LayoutError(field, `'${String(value)}' must be an integer port 1-65535`);
  }
  return value;
}

/** The health URL's one host: the request goes over the unit's socket, so the name is only the Host header. */
export const V2_HEALTH_HOST = 'localhost';

function parsedUrl(field: string, value: unknown): URL {
  if (typeof value !== 'string') throw new LayoutError(field, 'must be a string');
  try {
    return new URL(value);
  } catch {
    throw new LayoutError(field, `'${value}' is not a URL`);
  }
}

/**
 * `v2.health_url`: `http://localhost<path>`, sent over v2's own socket (RCZ-049). A port is refused by
 * name (V2_PORT_RETIRED): it would read as a TCP listener that no longer exists.
 */
function healthUrl(value: unknown): string {
  const url = parsedUrl('v2.health_url', value);
  if (url.protocol !== 'http:') {
    throw new LayoutError('v2.health_url', 'must be http: — the agent sends it over v2\'s unix socket');
  }
  if (url.port !== '') throw new LayoutError('v2.health_url', `carries port ${url.port}: ${V2_PORT_RETIRED}`);
  if (url.hostname !== V2_HEALTH_HOST) {
    throw new LayoutError('v2.health_url', `host '${url.hostname}': write http://${V2_HEALTH_HOST}<path> — the request goes over v2's unix socket, the host is only its Host header`);
  }
  if (url.username !== '' || url.password !== '' || url.search !== '' || url.hash !== '') {
    throw new LayoutError('v2.health_url', 'must carry no userinfo, query or fragment');
  }
  return url.href;
}

/** v2's environment, in the instance's directory under config_base. */
export const V2_ENV_FILE_NAME = 'v2.env';
/** The directory of every instance's API v2 tree, below the host-wide state directory. */
export const API_V2_DIR = 'api_v2';

/**
 * ONE INSTANCE'S API v2 TREE: `<host_base>/api_v2/<instance>` (releases/, staging/, links/), in EVERY
 * layout (owner decision 2026-12-23, item 15). Under state_root it sat in the site's home in the home
 * layout, so whoever is given that home back could rename the tree away and put other code where the
 * always-restarted v2 service starts. Every directory above it is root's. The agent (its config
 * derives this same path: src/config.ts V2_ROOT) owns only the leaves it installs releases into.
 */
export function apiV2Root(hostBase: string, instance: string): string {
  return join(hostBase, API_V2_DIR, instance);
}

function apiDirs(root: string, shared: string): ApiDirs {
  const links = join(root, 'links');
  return Object.freeze({
    root,
    releases: join(root, 'releases'),
    shared,
    staging: join(root, 'staging'),
    links,
    current: join(links, 'current'),
    scratch: join(links, 'scratch'),
  });
}

export function ownerName(layout: AgentLayout, owner: ModeOwner): string {
  switch (owner) {
    case 'root':
      return 'root';
    case 'agent':
      return layout.identity.agentUser;
    case 'v1':
      if (layout.v1 === null) {
        throw new LayoutError('v1', 'a v2-only instance has no v1 user; no artifact may name that row');
      }
      return layout.v1.user;
    case 'v2':
      return layout.identity.v2User;
    default: {
      const unreachable: never = owner;
      throw new Error(`layout: unknown mode owner '${String(unreachable)}'`);
    }
  }
}

export function groupName(layout: AgentLayout, group: ModeGroup): string {
  switch (group) {
    case 'root':
      return 'root';
    case 'pubhost':
      return PUBHOST_GROUP;
    case 'v2Group':
      return layout.identity.v2Group;
    case 'backendGroup':
      if (layout.media.backend === null) {
        throw new LayoutError('media.backend', 'no media backend; no artifact may name that row');
      }
      return layout.media.backend.group;
    case 'engineGroup':
      if (layout.identity.engineGroup === null) {
        throw new LayoutError('engine_group', 'a tls instance has no engine group; no artifact may name that row');
      }
      return layout.identity.engineGroup;
    case 'v2SocketGroup':
      return layout.v2.socketGroup;
    default: {
      const unreachable: never = group;
      throw new Error(`layout: unknown mode group '${String(unreachable)}'`);
    }
  }
}

/* ── site, FPM and layout helpers (spec S5, S6) ───────────────────────────────────── */

/** Every account webUserFor() names: the only accounts provision apply puts in a v2 socket group (Q5). */
export const WEB_SERVER_ACCOUNTS: readonly string[] = Object.freeze(['www-data', 'apache', 'nginx']);

/** The FPM pool's listen owner (spec S5): Debian's www-data; on EL the server's own account. */
export function webUserFor(flavor: FpmFlavor, server: WebServer): string {
  if (flavor === 'debian') return 'www-data';
  return server === 'apache' ? 'apache' : 'nginx';
}

/** The trees systemd's ProtectHome= governs (render/unit_agent.ts reads layout.protectHome). */
export const HOME_TREES = /^\/(home|root|run\/user)(\/|$)/;

function versionAtLeast(version: string, floor: string): boolean {
  const [major = 0, minor = 0] = version.split('.').map(Number);
  const [floorMajor = 0, floorMinor = 0] = floor.split('.').map(Number);
  return major > floorMajor || (major === floorMajor && minor >= floorMinor);
}

/**
 * The S5 table, one row per flavour. Two PHP versions that can run side by side never share a socket
 * path: the pool of one would find the other's still listening there and its FPM would not start, so a
 * version change could never be applied (RDA-622). EL has one FPM, whatever its version. `poolDir`
 * replaces the flavour's directory (the scratch override).
 */
export function fpmLayout(
  instance: string,
  flavor: FpmFlavor,
  version: string,
  server: WebServer,
  poolDir?: string,
): FpmLayout {
  const nn = version.replace('.', '');
  const pool = `dedalo_${instance}_v1`;
  const socket = `dedalo-${instance}-v1.sock`;
  const dir = poolDir ?? FPM_POOL_DIRS[flavor].replace('<v>', version).replace('<NN>', nn);
  const rows: Record<FpmFlavor, Omit<FpmLayout, 'flavor' | 'version' | 'pool' | 'poolFile' | 'webUser'>> = {
    debian: { unit: `php${version}-fpm`, bin: `/usr/sbin/php-fpm${version}`, cli: `/usr/bin/php${version}`, listen: `/run/php/dedalo-${instance}-v1-php${version}.sock` },
    el: { unit: 'php-fpm', bin: '/usr/sbin/php-fpm', cli: '/usr/bin/php', listen: `/run/php-fpm/${socket}` },
    remi: {
      unit: `php${nn}-php-fpm`,
      bin: `/opt/remi/php${nn}/root/usr/sbin/php-fpm`,
      cli: `/opt/remi/php${nn}/root/usr/bin/php`,
      listen: `/var/opt/remi/php${nn}/run/php-fpm/${socket}`,
    },
  };
  return Object.freeze({
    flavor,
    version,
    pool,
    poolFile: join(dir, `${pool}.conf`),
    ...rows[flavor],
    webUser: webUserFor(flavor, server),
  });
}

/** The paths a layout kind gives (spec S6 table). `home` needs the site's home. */
export function layoutPaths(
  kind: LayoutKind,
  instance: string,
  home: string | null,
): { readonly state_root: string; readonly agent_dir: string; readonly bun_bin: string } {
  if (kind === 'home') {
    if (home === null) throw new LayoutError('layout', "the 'home' layout needs a site (no domain, no home path)");
    return Object.freeze({
      state_root: join(home, HOME_LAYOUT_NAMES.stateRoot),
      agent_dir: join(home, HOME_LAYOUT_NAMES.agentDir),
      bun_bin: join(home, HOME_LAYOUT_NAMES.bunDir, 'bin', 'bun'),
    });
  }
  return Object.freeze({
    state_root: join(SYSTEM_LAYOUT.stateBase, instance),
    agent_dir: SYSTEM_LAYOUT.agentDir,
    bun_bin: SYSTEM_LAYOUT.bunBin,
  });
}

/** `site.home`, or its default `/home/<domain>`. */
export function siteHome(site: DeclaredSite): string {
  return site.home ?? join('/home', site.domain);
}

/**
 * Which layout a declaration was built with (spec S6, used on a re-run by draft, compare and
 * plan): `home` when state_root, agent_dir and bun_bin each equal the home column for the site's
 * home — or its relocated name (S6 `declaration.layout_dirs`, `declaration.state_root`) — else
 * `system`. A declaration without `site` is `system`.
 */
export function inferLayout(decl: HostDeclaration): LayoutKind {
  if (decl.site === undefined) return 'system';
  const home = siteHome(decl.site);
  const states = [HOME_LAYOUT_NAMES.stateRoot, HOME_RELOCATED_NAMES.stateRoot].map(name => join(home, name));
  const agents = [HOME_LAYOUT_NAMES.agentDir, HOME_RELOCATED_NAMES.agentDir].map(name => join(home, name));
  const buns = [HOME_LAYOUT_NAMES.bunDir, HOME_RELOCATED_NAMES.bunDir].map(name => join(home, name, 'bin', 'bun'));
  return states.includes(decl.state_root) && agents.includes(decl.agent_dir) && buns.includes(decl.bun_bin)
    ? 'home'
    : 'system';
}

/**
 * THE KEY ORDER of a declaration file — the one body writer's (canonicalDeclaration) and the
 * schema's (schema.ts declares its zod shapes in this order; tests/provision_schema.test.ts holds
 * the two equal, recursively). A nested object names its own order; anything else is a leaf.
 */
type KeyOrder = { readonly [key: string]: KeyOrder | null };
export const DECLARATION_KEY_ORDER: KeyOrder = Object.freeze({
  instance: null,
  listen: Object.freeze({ kind: null, host: null, port: null }),
  agent_user: null,
  engine_group: null,
  agent_dir: null,
  web: Object.freeze({ server: null, unit: null, nginx_map: null, log_dirs: null }),
  site: Object.freeze({
    domain: null,
    home: null,
    os_family: null,
    web_logs: null,
    api_paths: Object.freeze({ v1: null, v2: null }),
    fpm: Object.freeze({ flavor: null, version: null }),
  }),
  v1: Object.freeze({ user: null }),
  state_root: null,
  media: Object.freeze({
    mode: null,
    root: null,
    url_dir: null,
    image_folder: null,
    selinux_label: null,
    backend: Object.freeze({ unit: null, user: null, group: null, port: null, config: null, httpd: null, path: null }),
  }),
  php_bin: null,
  bun_bin: null,
  v2: Object.freeze({ unit: null, user: null, group: null, health_url: null }),
  releases_retained: null,
  audit_retention_months: null,
  paths: Object.freeze({
    config_base: null,
    unit_dir: null,
    sudoers_dir: null,
    polkit_rules_dir: null,
    host_base: null,
    nginx_conf_d: null,
    fpm_pool_dir: null,
    v1_var_base: null,
    web_log_base: null,
    logrotate_dir: null,
  }),
});

function ordered(value: unknown, order: KeyOrder | null, at: string): unknown {
  if (order === null || value === null || typeof value !== 'object' || Array.isArray(value)) return value;
  const source = value as Record<string, unknown>;
  for (const key of Object.keys(source)) {
    if (!(key in order)) throw new LayoutError(at === '' ? key : `${at}.${key}`, 'is not a declaration key');
  }
  const out: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(order)) {
    if (source[key] !== undefined) out[key] = ordered(source[key], child, at === '' ? key : `${at}.${key}`);
  }
  return out;
}

/**
 * THE ONE declaration body writer (spec §2.2): two-space JSON, keys in DECLARATION_KEY_ORDER,
 * a trailing newline. `write_declaration`, the examples and compare's diff all use it, so a
 * re-run that changes nothing writes the same bytes. An unknown key throws (never dropped).
 */
export function canonicalDeclaration(decl: HostDeclaration): string {
  return `${JSON.stringify(ordered(decl, DECLARATION_KEY_ORDER, ''), null, 2)}\n`;
}

/* ── derive ───────────────────────────────────────────────────────────────────────── */

/** Host facts derive() may consult. Only the configtest pick, the host-wide ProtectHome fact and fapolicyd's presence depend on the host. */
export interface DeriveHost {
  /** lstat regular file (never a symlink) — chooses among WEB_CONFIGTEST_CANDIDATES. */
  readonly isRealFile?: (path: string) => boolean;
  /**
   * Whether ANY sibling declaration in the config base is home-bound (spec S10): the agent's
   * configtest runs in its mount namespace, so a hidden /home would test a different config.
   * The plan and the CLI pass it; without it only this declaration's own paths count.
   */
  readonly anyHomeBound?: boolean;
  /**
   * fapolicyd is INSTALLED (FAPOLICYD_CLI is a real file; active or not): the instance gets its
   * rule file (AgentLayout.fapolicyd). The CLI and init pass it; absent = no fapolicyd.
   */
  readonly fapolicyd?: boolean;
}

/**
 * The ONE check of an API mount path. The v2 path becomes v2's BASE_PATH (render/unit_v2.ts), and
 * v2 refuses at boot anything outside its own grammar (server_api/v2 basePathSchema): every path
 * accepted here must be accepted there, so no empty, `.` or `..` segment (`/a//b`, `/a/./b`), no
 * trailing '/'. Gate: server_api/v2/tests/docs-mount-path.test.ts holds the two grammars together.
 */
export function apiPathProblem(path: string): string | null {
  if (!API_PATH_PATTERN.test(path)) return 'must be /segment[/segment…] of letters, digits, . _ -';
  if (path.endsWith('/')) return 'must not end with \'/\'';
  const segments = path.slice(1).split('/');
  if (segments.includes('..')) return "must not contain '..'";
  if (segments.some(segment => segment === '' || segment === '.')) return "must not contain an empty or '.' segment";
  return null;
}

function apiPath(field: string, value: unknown): string {
  const path = matches(API_PATH_PATTERN, field, value);
  const problem = apiPathProblem(path);
  if (problem !== null) throw new LayoutError(field, `'${path}' ${problem}`);
  return path;
}

function deriveSite(
  site: DeclaredSite,
  instance: string,
  server: WebServer,
  v1Declared: boolean,
  paths: { readonly fpm_pool_dir?: string; readonly web_log_base?: string },
  v1VarBase: string,
): SiteLayout {
  const domain = matches(DOMAIN_PATTERN, 'site.domain', site.domain);
  const home = cleanAbsolute('site.home', site.home ?? join('/home', domain));
  if (FORBIDDEN_HOMES.includes(home)) {
    throw new LayoutError('site.home', `'${home}' holds other sites; a site home is its own directory (e.g. /home/${domain})`);
  }
  const v2ApiPath = apiPath('site.api_paths.v2', site.api_paths?.v2 ?? DEFAULT_API_PATHS.v2);
  const declaredFamily = site.os_family;
  if (declaredFamily !== undefined && !OS_FAMILIES.includes(declaredFamily)) {
    throw new LayoutError('site.os_family', `'${String(declaredFamily)}' must be one of ${OS_FAMILIES.join(', ')}`);
  }
  let v1: SiteV1Layout | null = null;
  let family: OsFamily;
  if (!v1Declared) {
    // A v2-only site: no PHP anywhere — every v1-only key is refused by name, never ignored.
    if (site.fpm !== undefined) throw new LayoutError('site.fpm', V1_ONLY('the FPM install of the v1 pool'));
    if (site.api_paths?.v1 !== undefined) throw new LayoutError('site.api_paths.v1', V1_ONLY('the v1 URL path'));
    if (paths.fpm_pool_dir !== undefined) throw new LayoutError('paths.fpm_pool_dir', V1_ONLY('the v1 pool directory'));
    if (declaredFamily === undefined) {
      throw new LayoutError(
        'site.os_family',
        "required for a v2-only site (no site.fpm to derive it from): 'debian' (Debian, Ubuntu) or 'el' (RHEL, Rocky, Alma) — it places the site's web logs",
      );
    }
    family = declaredFamily;
  } else {
    if (site.fpm === undefined) {
      throw new LayoutError('site.fpm', 'required with the v1 block: the FPM install the dedicated v1 pool runs in (spec S5)');
    }
    const v1Path = apiPath('site.api_paths.v1', site.api_paths?.v1 ?? DEFAULT_API_PATHS.v1);
    if (pathsOverlap(v1Path, v2ApiPath)) {
      throw new LayoutError('site.api_paths.v2', `'${v2ApiPath}' overlaps site.api_paths.v1 '${v1Path}'`);
    }
    const flavor = site.fpm.flavor;
    if (!FPM_FLAVORS.includes(flavor)) {
      throw new LayoutError('site.fpm.flavor', `'${String(flavor)}' must be one of ${FPM_FLAVORS.join(', ')}`);
    }
    const version = matches(FPM_VERSION_PATTERN, 'site.fpm.version', site.fpm.version);
    if (!versionAtLeast(version, V1_PHP_FLOOR)) {
      throw new LayoutError('site.fpm.version', `PHP ${version} is below the v1 floor ${V1_PHP_FLOOR}`);
    }
    family = familyOfFlavor(flavor);
    if (declaredFamily !== undefined && declaredFamily !== family) {
      throw new LayoutError('site.os_family', `'${declaredFamily}' disagrees with site.fpm.flavor '${flavor}' (a ${family} install)`);
    }
    const poolDir = paths.fpm_pool_dir === undefined ? undefined : cleanAbsolute('paths.fpm_pool_dir', paths.fpm_pool_dir);
    const fpm = fpmLayout(instance, flavor, version, server, poolDir);
    if (!FPM_BIN_PATTERN.test(fpm.bin) || !PHP_CLI_PATTERN.test(fpm.cli)) {
      throw new LayoutError('site.fpm.version', `'${version}' gives no ${flavor} PHP-FPM install path (${fpm.bin})`);
    }
    // v1.user is never the web user: every webUserFor() value is in FORBIDDEN_V1_USERS, which
    // derive() refuses for any declaration (tests/provision_layout.test.ts holds the inclusion).
    const v1VarRoot = join(v1VarBase, instance, 'v1');
    v1 = Object.freeze({
      apiPath: v1Path,
      fpm,
      var: Object.freeze({ root: v1VarRoot, tmp: join(v1VarRoot, 'tmp'), log: join(v1VarRoot, 'log') }),
    });
  }
  const logBase = cleanAbsolute('paths.web_log_base', paths.web_log_base ?? webLogBase(server, family));
  if (logBase === '/') throw new LayoutError('paths.web_log_base', 'must not be /');
  return Object.freeze({
    domain,
    home,
    family,
    webLogsDir: join(logBase, domain),
    webLogs: site.web_logs === 'elsewhere' ? 'elsewhere' : 'site_dir',
    v2ApiPath,
    v1,
  });
}

/** The refusal of a v1-only key in a declaration without the v1 block. */
const V1_ONLY = (what: string): string =>
  `${what} is a Publication API v1 key, and the declaration has no v1 block (a v2-only instance has no PHP anywhere): remove it, or declare v1`;

/**
 * RCZ-171: a group that OPENS an instance (v2.group reads v2.env, engine_group opens the agent
 * socket) is never the host-wide PUBHOST_GROUP: EVERY agent unit holds it (SupplementaryGroups=,
 * render/unit_agent.ts), so it would open this instance to every sibling's agent — and the account
 * database (`id -G`) never shows a group systemd grants at run time.
 */
function notHostWideGroup(field: string, group: string): string {
  if (group === PUBHOST_GROUP) {
    throw new LayoutError(field, `'${PUBHOST_GROUP}' is the host-wide group every agent holds — give this instance its own group`);
  }
  return group;
}

/**
 * The instance's v2 socket group (v2SocketGroup), never one of its declared groups: v2.group reads
 * v2.env (the web account must not), engine_group opens the agent's socket (the web account must
 * not) — a declaration naming the derived name for either would merge what Q5 keeps apart.
 */
function ownSocketGroup(instance: string, v2Group: string, engineGroup: string | null): string {
  const group = v2SocketGroup(instance);
  for (const [field, declared] of [['v2.group', v2Group], ['engine_group', engineGroup]] as const) {
    if (declared === group) throw new LayoutError(field, `'${group}' is this instance's v2 socket group (the web server's account joins it): name another group`);
  }
  return group;
}

export function derive(decl: HostDeclaration, host: DeriveHost = {}): AgentLayout {
  const instance = matches(INSTANCE_PATTERN, 'instance', decl.instance);
  const agentUser = matches(UNIX_NAME_PATTERN, 'agent_user', decl.agent_user);
  const v1User = decl.v1 === undefined ? null : matches(UNIX_NAME_PATTERN, 'v1.user', decl.v1.user);
  const v2User = matches(UNIX_NAME_PATTERN, 'v2.user', decl.v2.user);
  const v2Group = notHostWideGroup('v2.group', matches(UNIX_NAME_PATTERN, 'v2.group', decl.v2.group));
  // Three principals, three users (two on a v2-only instance): the agent holds the sudo/polkit
  // grants, the TLS key and the token; v1 (the site's pool) and v2 run code the work system pushed.
  // One shared user would hand the pushed code what the agent holds (spec §2.5), and root would
  // hand it everything.
  const principals: [string, string][] = [['agent_user', agentUser]];
  if (v1User !== null) principals.push(['v1.user', v1User]);
  principals.push(['v2.user', v2User]);
  for (const [index, [field, user]] of principals.entries()) {
    if (user === 'root') throw new LayoutError(field, 'must not be root');
    for (const [otherField, other] of principals.slice(index + 1)) {
      if (user === other) throw new LayoutError(otherField, `must differ from ${field} ('${user}')`);
    }
  }

  if (v1User !== null && FORBIDDEN_V1_USERS.includes(v1User)) {
    throw new LayoutError(
      'v1.user',
      `'${v1User}' is a web or catch-all account — v1 runs in its own pool under its own account (e.g. ${instance}_v1)`,
    );
  }

  const server = decl.web.server;
  if (server !== 'apache' && server !== 'nginx') {
    throw new LayoutError('web.server', `'${String(server)}' must be apache or nginx`);
  }
  const webUnit = unitName('web.unit', decl.web.unit);
  const configtestBin = pickConfigtestBinary(server, host.isRealFile);
  const nginxMap = decl.web.nginx_map ?? 'none';
  if (nginxMap !== 'conf_d' && nginxMap !== 'none') {
    throw new LayoutError('web.nginx_map', `'${String(nginxMap)}' must be conf_d or none`);
  }
  if (nginxMap === 'conf_d' && server !== 'nginx') {
    throw new LayoutError('web.nginx_map', "'conf_d' is the nginx http{} map; an apache host has none");
  }
  const logDirs = (decl.web.log_dirs ?? []).map((dir, index) => cleanAbsolute(`web.log_dirs.${index}`, dir));
  if (new Set(logDirs).size !== logDirs.length) throw new LayoutError('web.log_dirs', 'lists a directory twice');
  if (logDirs.includes('/')) throw new LayoutError('web.log_dirs', "'/' is not a log directory");

  const agentDir = cleanAbsolute('agent_dir', decl.agent_dir);
  let phpBin: string | null = null;
  if (decl.v1 === undefined) {
    if (decl.php_bin !== undefined) throw new LayoutError('php_bin', V1_ONLY('the PHP CLI that lints a v1 release'));
  } else {
    if (decl.php_bin === undefined) {
      throw new LayoutError('php_bin', 'required with the v1 block: the PHP CLI the agent lints a v1 release with (php -l)');
    }
    phpBin = cleanAbsolute('php_bin', decl.php_bin);
  }
  const bunBin = cleanAbsolute('bun_bin', decl.bun_bin);
  const stateRoot = cleanAbsolute('state_root', decl.state_root);
  if (stateRoot === '/') throw new LayoutError('state_root', 'must not be /');

  const paths = decl.paths ?? {};
  const configBase = cleanAbsolute('paths.config_base', paths.config_base ?? DEFAULT_PATHS.configBase);
  const unitDir = cleanAbsolute('paths.unit_dir', paths.unit_dir ?? DEFAULT_PATHS.unitDir);
  const sudoersDir = cleanAbsolute('paths.sudoers_dir', paths.sudoers_dir ?? DEFAULT_PATHS.sudoersDir);
  const polkitRulesDir = cleanAbsolute(
    'paths.polkit_rules_dir',
    paths.polkit_rules_dir ?? DEFAULT_PATHS.polkitRulesDir,
  );
  const hostBase = cleanAbsolute('paths.host_base', paths.host_base ?? DEFAULT_PATHS.hostBase);
  const logrotateDir = cleanAbsolute('paths.logrotate_dir', paths.logrotate_dir ?? DEFAULT_PATHS.logrotateDir);
  const nginxConfD = cleanAbsolute('paths.nginx_conf_d', paths.nginx_conf_d ?? DEFAULT_PATHS.nginxConfD);
  if (decl.v1 === undefined && paths.v1_var_base !== undefined) {
    throw new LayoutError('paths.v1_var_base', V1_ONLY('the v1 pool directory base'));
  }
  const v1VarBase = cleanAbsolute('paths.v1_var_base', paths.v1_var_base ?? DEFAULT_PATHS.v1VarBase);
  for (const [field, path] of [['paths.host_base', hostBase], ['paths.v1_var_base', v1VarBase]] as const) {
    if (path === '/') throw new LayoutError(field, 'must not be /');
  }
  const site =
    decl.site === undefined ? null : deriveSite(decl.site, instance, server, decl.v1 !== undefined, paths, v1VarBase);
  const locksDir = join(hostBase, 'locks');
  const nginxMapDir = join(hostBase, 'nginx_map');
  const hostPaths: HostPaths = Object.freeze({
    base: hostBase,
    locksDir,
    provisionLock: join(locksDir, HOST_LOCK_FILES.provision),
    webLock: join(locksDir, HOST_LOCK_FILES.web),
    nginxMapDir,
    nginxContribDir: join(nginxMapDir, 'contrib'),
    mapRendererRoot: join(hostBase, 'map_renderer'),
    mapRendererDir: join(hostBase, 'map_renderer', AGENT_RUNTIME_CURRENT),
    auditRotatorBase: join(hostBase, AUDIT_ROTATOR_DIR),
    rulesApplierBase: join(hostBase, RULES_APPLIER_DIR),
    agentRuntimeBase: join(hostBase, AGENT_RUNTIME_DIR),
    apiV2Base: join(hostBase, API_V2_DIR),
    nginxConfD,
    nginxMapInclude: join(nginxConfD, NGINX_MAP_INCLUDE_NAME),
  });

  let listen: UnixListenLayout | TlsListenLayout;
  let engineGroup: string | null;
  if (decl.listen.kind === 'unix') {
    if (decl.engine_group === undefined) {
      throw new LayoutError('engine_group', 'required for a unix listener — the socket is 0660 with this group');
    }
    engineGroup = notHostWideGroup('engine_group', matches(UNIX_NAME_PATTERN, 'engine_group', decl.engine_group));
    const runtimeDir = join(DEFAULT_PATHS.runtimeBase, instance);
    listen = Object.freeze({
      kind: 'unix',
      runtimeDirectory: `dedalo_publication_host/${instance}`,
      runtimeDir,
      socketPath: join(runtimeDir, 'agent.sock'),
    });
  } else if (decl.listen.kind === 'tls') {
    if (decl.engine_group !== undefined) {
      throw new LayoutError(
        'engine_group',
        'only a unix listener has an engine group; over mTLS the engine is its client certificate',
      );
    }
    engineGroup = null;
    listen = Object.freeze({
      kind: 'tls',
      host: listenHost(decl.listen.host),
      port: tcpPort('listen.port', decl.listen.port),
    });
  } else {
    throw new LayoutError('listen.kind', `'${String((decl.listen as { kind?: unknown }).kind)}' must be unix or tls`);
  }

  const mediaMode = decl.media.mode;
  if (mediaMode !== 'shared' && mediaMode !== 'copy' && mediaMode !== 'none') {
    throw new LayoutError('media.mode', `'${String(mediaMode)}' must be shared, copy or none`);
  }
  let mediaRoot: string | null = null;
  if (mediaMode === 'none') {
    if (decl.media.root !== undefined) throw new LayoutError('media.root', "must be absent when media.mode is 'none'");
  } else {
    if (decl.media.root === undefined) throw new LayoutError('media.root', `required when media.mode is '${mediaMode}'`);
    mediaRoot = cleanAbsolute('media.root', decl.media.root);
  }
  const selinuxLabel = decl.media.selinux_label;
  if (selinuxLabel !== undefined && selinuxLabel !== true) throw new LayoutError('media.selinux_label', 'must be true or absent');
  if (selinuxLabel === true && mediaMode !== 'shared') {
    throw new LayoutError('media.selinux_label', `only for media.mode 'shared' (${mediaMode === 'copy' ? 'copy mode is always labelled' : 'there is no media root'})`);
  }
  const mediaBackend = decl.media.backend === undefined ? null : deriveMediaBackend(decl.media.backend, mediaMode, server, mediaRoot);
  const mediaFolders = deriveMediaFolders(decl.media, mediaBackend);

  const v2Unit = unitName('v2.unit', decl.v2.unit);
  const socketGroup = ownSocketGroup(instance, v2Group, engineGroup);
  if (v2Unit === webUnit) throw new LayoutError('v2.unit', 'must differ from web.unit');
  // SEC7-200: prevent v2.unit from shadowing host-wide unit.
  if (v2Unit === HOST_MAP_UNIT) throw new LayoutError('v2.unit', `must differ from host unit '${HOST_MAP_UNIT}'`);
  if (v2Unit.includes('@')) {
    throw new LayoutError('v2.unit', `'${v2Unit}': no '@' — the scratch boot's template unit is '<v2.unit>-scratch@.service'`);
  }
  // A declaration from before the socket ruling: refused by name, never silently ignored.
  if ((decl.v2 as { port?: unknown }).port !== undefined) throw new LayoutError('v2.port', V2_PORT_RETIRED);
  const v2HealthUrl = healthUrl(decl.v2.health_url);
  // On a site v2 runs with BASE_PATH = the site's v2 path (render/unit_v2.ts): it answers its own
  // `/health` and `<v2 path>/health`, nothing else. A health path under another prefix (v2.env's
  // old default, `/publication/server_api/v2/health`) answered before and 404s after the next
  // apply, failing every release install: refused here, with the two that work.
  if (site !== null) {
    const healthPath = new URL(v2HealthUrl).pathname;
    if (healthPath !== '/health' && healthPath !== `${site.v2ApiPath}/health`) {
      throw new LayoutError(
        'v2.health_url',
        `path '${healthPath}' is not served: v2 runs under site.api_paths.v2 '${site.v2ApiPath}', so use http://${V2_HEALTH_HOST}/health or http://${V2_HEALTH_HOST}${site.v2ApiPath}/health`,
      );
    }
  }

  const releasesRetained = decl.releases_retained ?? RELEASES_RETAINED_DEFAULT;
  if (
    !Number.isInteger(releasesRetained) ||
    releasesRetained < RELEASES_RETAINED_MIN ||
    releasesRetained > RELEASES_RETAINED_MAX
  ) {
    throw new LayoutError(
      'releases_retained',
      `'${String(releasesRetained)}' must be an integer ${RELEASES_RETAINED_MIN}-${RELEASES_RETAINED_MAX}`,
    );
  }

  const auditRetentionMonths = decl.audit_retention_months ?? null;
  if (
    auditRetentionMonths !== null &&
    (!Number.isInteger(auditRetentionMonths) || auditRetentionMonths < AUDIT_RETENTION_MONTHS_MIN || auditRetentionMonths > AUDIT_RETENTION_MONTHS_MAX)
  ) {
    throw new LayoutError(
      'audit_retention_months',
      `'${String(auditRetentionMonths)}' must be an integer ${AUDIT_RETENTION_MONTHS_MIN}-${AUDIT_RETENTION_MONTHS_MAX} (omit it to keep every sealed segment)`,
    );
  }

  // One root, one owner: no declared tree may contain another.
  const claims: [string, string][] = [
    ['state_root', stateRoot],
    ['paths.config_base', configBase],
    ['agent_dir', agentDir],
    ['paths.unit_dir', unitDir],
    ['paths.sudoers_dir', sudoersDir],
    ['paths.polkit_rules_dir', polkitRulesDir],
  ];
  if (mediaRoot !== null) claims.push(['media.root', mediaRoot]);
  if (mediaBackend !== null) claims.push(['media.backend.config', mediaBackend.rulesDir]);
  // Host-wide state and the v1 pool's own directories belong to no declared tree.
  claims.push(['paths.host_base', hostBase]);
  if (site?.v1 != null) claims.push(['site.v1Var', site.v1.var.root]);
  for (let i = 0; i < claims.length; i += 1) {
    for (let j = i + 1; j < claims.length; j += 1) {
      const [fieldA, pathA] = claims[i] as [string, string];
      const [fieldB, pathB] = claims[j] as [string, string];
      if (pathsOverlap(pathA, pathB)) {
        throw new LayoutError(fieldB, `'${pathB}' overlaps ${fieldA} '${pathA}'`);
      }
    }
  }

  const instanceDir = join(configBase, instance);
  const credentialsDir = join(instanceDir, 'credentials');
  const engineBundleDir = join(instanceDir, 'engine_bundle');
  const tlsDir = join(instanceDir, 'tls');
  const tls: TlsPaths | null =
    listen.kind === 'tls'
      ? Object.freeze({
          dir: tlsDir,
          caCert: join(tlsDir, 'ca.pem'),
          caKey: join(tlsDir, 'ca.key'),
          serverCert: join(tlsDir, 'server.pem'),
          serverKey: join(tlsDir, 'server.key'),
          clientCa: join(tlsDir, 'ca.pem'),
        })
      : null;

  const publicationApi = join(stateRoot, PUBLICATION_API_DIR);
  const v1Root = join(publicationApi, 'v1');
  const v1Dirs = v1User === null ? null : apiDirs(v1Root, join(v1Root, 'shared'));
  const apis = Object.freeze({ v2: apiDirs(apiV2Root(hostBase, instance), instanceDir) });
  const rules = join(stateRoot, RULES_DIR);
  const rulesStaging = join(stateRoot, RULES_STAGING_DIR);
  const audit = join(stateRoot, AUDIT_DIR);

  const directories: DirSpec[] = [
    { path: configBase, modeKey: 'configBase' },
    { path: instanceDir, modeKey: 'instanceDir' },
    { path: credentialsDir, modeKey: 'credentialsDir' },
    { path: engineBundleDir, modeKey: 'engineBundleDir' },
    { path: stateRoot, modeKey: 'stateRoot' },
    { path: publicationApi, modeKey: 'publicationApi' },
    { path: rules, modeKey: 'rules' },
    { path: rulesStaging, modeKey: 'rulesStaging' },
    { path: audit, modeKey: 'audit' },
  ];
  if (tls !== null) directories.push({ path: tls.dir, modeKey: 'tlsDir' });
  if (v1Dirs !== null) directories.push({ path: v1Dirs.shared, modeKey: 'v1Shared' });
  for (const dirs of [v1Dirs, apis.v2]) {
    if (dirs === null) continue;
    directories.push(
      { path: dirs.root, modeKey: 'apiRoot' },
      { path: dirs.releases, modeKey: 'releases' },
      { path: dirs.staging, modeKey: 'staging' },
      { path: dirs.links, modeKey: 'apiLinks' },
    );
  }
  if (mediaMode === 'copy' && mediaRoot !== null) directories.push({ path: mediaRoot, modeKey: 'mediaCopy' });
  if (mediaBackend !== null) directories.push({ path: mediaBackend.rulesDir, modeKey: 'rulesBackend' });
  directories.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));

  // The env-file keys (src/config.ts KNOWN_KEYS): the instance key is
  // INSTANCE (= config.INSTANCE); any other spelling is refused as unknown (KNOWN_KEYS).
  const envVars: Record<string, string> = {
    INSTANCE: instance,
    NODE_ENV: 'production',
    LISTEN_KIND: listen.kind,
    STATE_ROOT: stateRoot,
    WEB_SERVER: server,
    WEB_UNIT: mediaBackend?.unit ?? webUnit,
    WEB_CONFIGTEST_BIN: mediaBackend?.httpd ?? configtestBin,
    MEDIA_MODE: mediaMode,
    V2_UNIT: v2Unit,
    V2_HEALTH_URL: v2HealthUrl,
    V2_SOCKET: v2Sockets(instance).live,
    RELEASES_RETAINED: String(releasesRetained),
  };
  if (listen.kind === 'unix') {
    envVars.SOCKET_PATH = listen.socketPath;
  } else if (tls !== null) {
    envVars.TLS_HOST = listen.host;
    envVars.TLS_PORT = String(listen.port);
    envVars.TLS_CERT_FILE = tls.serverCert;
    envVars.TLS_KEY_FILE = tls.serverKey;
    envVars.TLS_CLIENT_CA_FILE = tls.clientCa;
  }
  if (mediaRoot !== null) envVars.MEDIA_ROOT = mediaRoot;
  if (mediaBackend !== null) {
    envVars.MEDIA_WEB_CONFIG = mediaBackend.config;
    envVars.MEDIA_WEB_ACCOUNT = mediaBackend.user;
    envVars.RULES_DIR = mediaBackend.rulesDir;
  }
  // No PHP_BIN on a v2-only instance: the agent then serves v2 only and refuses a v1 release.
  if (phpBin !== null) envVars.PHP_BIN = phpBin;
  for (const key of Object.keys(envVars)) {
    if (!ENV_KEY_PATTERN.test(key) || SECRET_LOOKING_KEY.test(key)) {
      throw new Error(`layout: env key '${key}' is not a non-credential AgentConfig key`);
    }
  }

  const agentUnitName = `${AGENT_UNIT_PREFIX}${instance}`;
  const rulesUnitName = `${RULES_UNIT_PREFIX}${instance}`;
  // SEC7-200: prevent v2.unit from shadowing own agent/rules/audit-rotate units.
  if (
    v2Unit === agentUnitName ||
    v2Unit === rulesUnitName ||
    v2Unit === `${agentUnitName}-audit-rotate`
  ) {
    throw new LayoutError('v2.unit', `must differ from instance unit '${v2Unit}'`);
  }
  const homeBound = [stateRoot, agentDir, bunBin, mediaRoot ?? ''].some(path => HOME_TREES.test(path));
  return Object.freeze({
    instance,
    declarationPath: join(configBase, `${instance}.json`),
    listen,
    identity: Object.freeze({
      agentUser,
      engineGroup,
      v2User,
      v2Group,
      // Spec S11 adds PUBHOST_GROUP here; it lands in ONE change with the regenerated examples, the
      // plan's missing-group refusal and the FakeHost's group (P6/P4), so no gate is red in between.
      // SEC7-170: drop v2Group — systemd reads v2.env as root; agent only checks existsSync.
      agentSupplementaryGroups: Object.freeze([socketGroup]),
    }),
    web: Object.freeze({ server, unit: webUnit, configtestBin, nginxMap, logDirs: Object.freeze(logDirs) }),
    site,
    protectHome: homeBound || host.anyHomeBound === true ? 'read-only' : 'yes',
    homeBound,
    host: hostPaths,
    auditRotatorRoot: join(hostPaths.auditRotatorBase, instance),
    auditRotatorDir: join(hostPaths.auditRotatorBase, instance, AGENT_RUNTIME_CURRENT),
    rulesApplierRoot: join(hostPaths.rulesApplierBase, instance),
    rulesApplierDir: join(hostPaths.rulesApplierBase, instance, AGENT_RUNTIME_CURRENT),
    rulesUnitName,
    rulesUnitPath: join(unitDir, `${rulesUnitName}.service`),
    agentRuntimeRoot: join(hostPaths.agentRuntimeBase, instance),
    agentRuntimeDir: join(hostPaths.agentRuntimeBase, instance, AGENT_RUNTIME_CURRENT),
    agentDir,
    agentEntry: join(agentDir, 'src', 'index.ts'),
    bunBin,
    v1:
      v1User === null || phpBin === null || v1Dirs === null
        ? null
        : Object.freeze({
            user: v1User,
            phpBin,
            dirs: v1Dirs,
            logrotatePath: join(logrotateDir, `dedalo_${instance}_v1`),
          }),
    servedApis: Object.freeze(v1User === null ? (['v2'] as const) : (['v1', 'v2'] as const)),
    media: Object.freeze({ mode: mediaMode, root: mediaRoot, selinuxLabel: selinuxLabel === true, ...mediaFolders, backend: mediaBackend }),
    agentWeb: Object.freeze(
      mediaBackend === null
        ? { unit: webUnit, configtestBin, configtestConfig: null }
        : { unit: mediaBackend.unit, configtestBin: mediaBackend.httpd, configtestConfig: mediaBackend.config },
    ),
    v2: Object.freeze({
      unit: v2Unit,
      healthUrl: v2HealthUrl,
      sockets: v2Sockets(instance),
      socketGroup,
      webAccount: site === null ? null : webUserFor(site.family, server),
    }),
    releasesRetained,
    auditRetentionMonths,
    configBase,
    instanceDir,
    credentialsDir,
    serviceTokenPath: join(credentialsDir, SERVICE_TOKEN_CREDENTIAL),
    envFile: join(instanceDir, 'agent.env'),
    tls,
    engineBundleDir,
    engineBundlePath: join(engineBundleDir, 'engine_bundle.pem'),
    engineFragmentPath: join(instanceDir, 'engine.env.fragment'),
    agentUnitName,
    agentUnitPath: join(unitDir, `${agentUnitName}.service`),
    v2UnitPath: join(unitDir, `${v2Unit}.service`),
    v2ScratchUnitPath: join(unitDir, `${v2Unit}${V2_SCRATCH_TEMPLATE_SUFFIX}.service`),
    sudoersPath: join(sudoersDir, `dedalo_publication_host_${instance}`),
    polkitPath: join(polkitRulesDir, `60-dedalo-publication-host-${instance}.rules`),
    logrotatePath: join(logrotateDir, `dedalo_${instance}_web`),
    state: Object.freeze({
      root: stateRoot,
      marker: join(stateRoot, INSTANCE_MARKER),
      publicationApi,
      apis,
      rules,
      rulesStaging,
      audit,
      auditFile: join(audit, AUDIT_FILE_NAME),
    }),
    directories: Object.freeze(directories.map(d => Object.freeze(d))),
    envVars: Object.freeze(envVars),
    fapolicyd:
      host.fapolicyd === true
        ? Object.freeze({
            rulesName: fapolicydRulesName(instance),
            rules: instanceFapolicydRulesPath(instance),
            legacyResult: join(instanceDir, LEGACY_TRUST_RESULT_NAME),
            loaded: join(instanceDir, FAPOLICYD_LOADED_NAME),
          })
        : null,
  });
}
