/**
 * SEVERAL INSTANCES ON ONE HOST — what one instance may never share with another.
 *
 * derive() namespaces every path it owns by instance (config dir, agent unit, socket, sudoers
 * and polkit files), and the state-root marker refuses another instance's tree. What it cannot
 * see is the OTHER declarations: the principals, the v2 unit and the ports are the operator's
 * choice, and a collision there is either a silent failure (two v2 services on one port) or an
 * isolation hole. The hole is the users: polkit grants by subject.user and each state root is
 * owned by its agent user, so two instances sharing an agent user can each write the other's
 * media include (parsed by root at configtest) and API releases — one compromise is both.
 *
 * The v1 configuration (DB credentials included) is guarded by its OWNER, the v1 user (the
 * site's PHP-FPM pool user): behind one web server every pool shares the web server's group,
 * so the v1 user is a principal like the others — disjoint across instances.
 *
 * GROUPS, BY gid AND BOTH WAYS (RCY-271): a group that OPENS an instance — v2.group reads
 * v2/shared/v2.env (its database credentials), engine_group opens its agent socket — must not be
 * held by the other instance's side: its v2.group or engine_group, or any group (primary or
 * supplementary) its agent, v1 and v2 users hold. Compared by gid through SiblingIds (a primary
 * group has no name in a declaration), by name where a group does not resolve, and judged in BOTH
 * directions at every apply — the instance applied second is refused, never only the first one at
 * its next apply. One engine_group shared by two instances is the normal case (one work system).
 *
 * v2 SOCKETS, ONE TREE PER INSTANCE (RCY-104; owner ruling 2026-12-16, RCZ-049): v2 has no port.
 * Its live socket and every scratch slot's live in `<V2_RUNTIME_BASE>/<instance>/` (layout.ts
 * v2Sockets, derived from the instance name, which holds no '/'): two trees overlap only when the
 * instance names are equal — refused first below (one declaration per instance). So no grant of
 * one (polkit's slots, the units' RuntimeDirectory=) reaches the other's; held by
 * tests/provision_siblings.test.ts (every socket path of one never inside the other's tree).
 *
 * LOOPBACK PORTS (RCY-265): only a loopback TLS agent listener holds one now; two instances never
 * share it.
 *
 * Pure, ZERO-DEPENDENCY (tests/provision_zero_dep.test.ts): the CLI reads and parses the
 * sibling declarations (schema.ts), this module only judges the derived layouts.
 */
import type { AgentLayout, SiteV1Layout } from './layout';
import { isLoopbackListenHost, pathsOverlap, sameListenHost } from './layout';
import { agentUnitGroups } from './render/unit_agent';
import { v2UnitGroups } from './render/unit_v2';

export interface Sibling {
  /** The declaration file, named in every refusal. */
  readonly source: string;
  readonly layout: AgentLayout;
}

/** derive()'s own normal-form overlap (segment-wise: '/srv/a' vs '/srv/ab' and '/srv/a/..x' right). */
const overlap = pathsOverlap;

/** The users that run code for an instance. Disjoint across instances. */
function principals(layout: AgentLayout): ReadonlyMap<string, string> {
  const users = new Map([[layout.identity.agentUser, 'agent_user']]);
  // A v2-only instance has no v1 principal.
  if (layout.v1 !== null) users.set(layout.v1.user, 'v1.user');
  users.set(layout.identity.v2User, 'v2.user');
  return users;
}

/** The directories an instance WRITES (its state root; a copy-mode media root). */
function writtenRoots(layout: AgentLayout): readonly [string, string][] {
  const roots: [string, string][] = [['state_root', layout.state.root]];
  if (layout.media.mode === 'copy' && layout.media.root !== null) roots.push(['media.root (copy)', layout.media.root]);
  return roots;
}

/**
 * The host-wide ProtectHome= fact (spec S10): true when any sibling is home-bound. The caller
 * passes it to derive() (DeriveHost.anyHomeBound) so every agent unit renders the same value.
 */
export function anySiblingHomeBound(siblings: readonly Sibling[]): boolean {
  return siblings.some(sibling => sibling.layout.homeBound);
}

/** The account and group ids siblingRefusals compares groups by (the CLI resolves them on the host). */
export interface SiblingIds {
  /** The gid of a group name; null = no such group here. */
  groupId(name: string): number | null;
  /** An account's primary gid and every gid it holds; null = no such account here. */
  userGroups(user: string): { readonly primary: number; readonly all: readonly number[] } | null;
}

type Clash = (what: string, fix: string) => void;

/** One group of an instance's side: named (a declared group) or a principal's gid. */
interface GroupRef {
  readonly what: string;
  readonly name: string | null;
  readonly gid: number | null;
  /** engine_group: shared by two instances of one work system without a clash. */
  readonly engine: boolean;
}

function namedGroup(what: string, name: string, ids: SiblingIds | null, engine: boolean): GroupRef {
  return { what, name, gid: ids?.groupId(name) ?? null, engine };
}

/**
 * The groups that OPEN an instance: v2.group (reads v2.env), engine_group (its agent socket) and the
 * v2 socket group (connects to v2: owner ruling 2026-12-17, Q5 — the web account and the agent only,
 * so a sibling's account holding it is a refusal like any other).
 */
function openingGroups(layout: AgentLayout, ids: SiblingIds | null): GroupRef[] {
  const refs = [
    namedGroup('v2.group', layout.identity.v2Group, ids, false),
    namedGroup('the v2 socket group', layout.v2.socketGroup, ids, false),
  ];
  const engine = layout.identity.engineGroup;
  if (engine !== null) refs.push(namedGroup('engine_group', engine, ids, true));
  return refs;
}

/** Every group of one principal, by gid (primary first). */
function principalGroups(user: string, field: string, ids: SiblingIds): GroupRef[] {
  const found = ids.userGroups(user);
  if (found === null) return [];
  const others = found.all.filter(gid => gid !== found.primary);
  return [
    { what: `${field} '${user}''s primary group`, name: null, gid: found.primary, engine: false },
    ...others.map(gid => ({ what: `a group ${field} '${user}' holds`, name: null, gid, engine: false })),
  ];
}

/**
 * RCZ-171: the groups systemd GRANTS an instance's units at run time (Group=/SupplementaryGroups= of
 * the agent and v2 units) — the account database (`id -G`) never shows them, yet the process holds them.
 */
function unitGrantedGroups(layout: AgentLayout, ids: SiblingIds | null): GroupRef[] {
  const named: [string, string][] = [];
  for (const [unit, groups] of [['agent unit', agentUnitGroups(layout)], ['v2 unit', v2UnitGroups(layout)]] as const) {
    if (groups.group !== null) named.push([`the ${unit}'s Group=`, groups.group]);
    for (const group of groups.supplementary) named.push([`a group the ${unit} holds (SupplementaryGroups=)`, group]);
  }
  // The declared ones (v2.group, engine_group) are already held through openingGroups, with the
  // engine_group's shared-by-design exemption: only the groups no declaration field names remain.
  const declared = new Set([layout.identity.v2Group, layout.identity.engineGroup, layout.v2.socketGroup]);
  return named.filter(([, name]) => !declared.has(name)).map(([what, name]) => namedGroup(what, name, ids, false));
}

/** Every group an instance's side holds: its declared groups, its units' run-time groups and every group of its principals. */
function heldGroups(layout: AgentLayout, ids: SiblingIds | null): GroupRef[] {
  const refs = [...openingGroups(layout, ids), ...unitGrantedGroups(layout, ids)];
  if (ids === null) return refs;
  for (const [user, field] of principals(layout)) refs.push(...principalGroups(user, field, ids));
  return refs;
}

/** One group: by gid when both resolve, by name otherwise (an unresolved declared group). */
function sameGroup(a: GroupRef, b: GroupRef): boolean {
  if (a.gid !== null && b.gid !== null) return a.gid === b.gid;
  return a.name !== null && a.name === b.name;
}

function groupFix(a: GroupRef, b: GroupRef): string {
  return a.engine || b.engine
    ? 'use a group that holds the account that runs Dédalo and nobody else (<account>_pubagent), never a web or API group'
    : "give each instance its own v2 group, held by none of the other instance's accounts";
}

/** Which side opens and which holds: a meeting's key names both, so one found from each side is one. */
interface Sides {
  readonly opener: 'own' | 'other';
  readonly holder: 'own' | 'other';
  readonly say: (open: GroupRef, holds: GroupRef) => string;
}

/** Opening groups held by the other side's groups; engine_group vs engine_group is not a meeting. */
function groupMeetings(opened: readonly GroupRef[], held: readonly GroupRef[], sides: Sides): { key: string; what: string; fix: string }[] {
  const out: { key: string; what: string; fix: string }[] = [];
  for (const open of opened) {
    for (const holds of held.filter(ref => sameGroup(open, ref) && !(open.engine && ref.engine))) {
      const key = [`${sides.opener}:${open.what}`, `${sides.holder}:${holds.what}`].sort().join('|');
      out.push({ key, what: sides.say(open, holds), fix: groupFix(open, holds) });
    }
  }
  return out;
}

/** RCY-271: both directions, one line per meeting (v2.group = v2.group is found from both sides once). */
function groupClashes(own: AgentLayout, other: AgentLayout, clash: Clash, ids: SiblingIds | null): void {
  const seen = new Set<string>();
  const meetings = [
    ...groupMeetings(openingGroups(own, ids), heldGroups(other, ids), {
      opener: 'own',
      holder: 'other',
      say: (o, h) => `${o.what} '${o.name}' is that instance's ${h.what}`,
    }),
    ...groupMeetings(openingGroups(other, ids), heldGroups(own, ids), {
      opener: 'other',
      holder: 'own',
      say: (o, h) => `${h.name === null ? h.what : `${h.what} '${h.name}'`} is that instance's ${o.what} '${o.name}'`,
    }),
  ];
  for (const meeting of meetings) {
    if (seen.has(meeting.key)) continue;
    seen.add(meeting.key);
    clash(meeting.what, meeting.fix);
  }
}

function principalClashes(own: AgentLayout, other: AgentLayout, clash: Clash): void {
  const otherPrincipals = principals(other);
  for (const [user, field] of principals(own)) {
    const theirs = otherPrincipals.get(user);
    if (theirs === undefined) continue;
    clash(
      `${field} '${user}' is that instance's ${theirs}`,
      field === 'v1.user' || theirs === 'v1.user'
        ? "run each site's v1 API in its own PHP-FPM pool, under its own user, and declare that user as v1.user"
        : 'give each instance its own users (one compromised instance must not reach the other)',
    );
  }
}

/** Our v2 unit file is written to the unit dir and its restart granted by polkit: named like ANY of their units it would shadow (or one day control) that unit. */
function unitClash(own: AgentLayout, other: AgentLayout, clash: Clash): void {
  const theirUnits = new Map([
    [other.v2.unit, 'v2.unit'],
    [other.web.unit, 'web.unit'],
    [other.agentUnitName, 'agent unit'],
    // SEC7-200: include sibling rules and audit-rotate units in collision check.
    [other.rulesUnitName, 'rules unit'],
    [`${other.agentUnitName}-audit-rotate`, 'audit-rotate unit'],
  ]);
  const unitClash = theirUnits.get(own.v2.unit);
  if (unitClash !== undefined) {
    clash(`v2.unit '${own.v2.unit}' is that instance's ${unitClash}`, 'give each instance its own v2 unit name');
  }
}

/** An instance's loopback TLS agent listener port (127.0.0.0/8 or ::1), or null: v2 holds none (RCZ-049). */
function loopbackListenerPort(layout: AgentLayout): number | null {
  const { listen } = layout;
  return listen.kind === 'tls' && isLoopbackListenHost(listen.host) ? listen.port : null;
}

/** Every loopback port an instance holds: its loopback agent listener, if any. */
export function loopbackPorts(layout: AgentLayout): ReadonlySet<number> {
  const port = loopbackListenerPort(layout);
  return new Set(port === null ? [] : [port]);
}

/** Every loopback port the given instances hold together: what a port proposer must step past. */
export function heldLoopbackPorts(layouts: readonly AgentLayout[]): ReadonlySet<number> {
  return new Set(layouts.flatMap(layout => [...loopbackPorts(layout)]));
}

/** RCY-265: two loopback agent listeners on one port — one comparison, both directions. */
function loopbackPortClashes(own: AgentLayout, other: AgentLayout, clash: Clash): void {
  const mine = loopbackListenerPort(own);
  if (mine === null || mine !== loopbackListenerPort(other)) return;
  clash(`listen port ${mine} is that instance's loopback agent listener port`, 'give each instance its own listener port');
}

/**
 * Two tls listeners on one (non-loopback: loopbackPortClashes holds those) address and port. One
 * address, one spelling: compared canonically (RFC 5952).
 */
function listenClash(own: AgentLayout, other: AgentLayout, clash: Clash): void {
  if (own.listen.kind !== 'tls' || other.listen.kind !== 'tls' || isLoopbackListenHost(own.listen.host)) return;
  if (sameListenHost(own.listen.host, other.listen.host) && own.listen.port === other.listen.port) {
    clash(`listen ${own.listen.host}:${own.listen.port}`, 'give each instance its own port (or address)');
  }
}

/** The v1 pool's own paths: only between two instances that both serve v1. */
function poolClashes(ownV1: SiteV1Layout, otherV1: SiteV1Layout, clash: Clash): void {
  if (ownV1.var.root === otherV1.var.root) {
    clash(`the v1 pool directory '${ownV1.var.root}'`, 'give each instance its own paths.v1_var_base');
  }
  if (ownV1.fpm.listen === otherV1.fpm.listen) {
    clash(`the v1 pool socket '${ownV1.fpm.listen}'`, 'each instance runs its own pool on its own socket');
  }
  if (ownV1.fpm.poolFile === otherV1.fpm.poolFile) {
    clash(`the v1 pool file '${ownV1.fpm.poolFile}'`, 'each instance renders its own pool file');
  }
}


/** One website, one instance (spec S6): two would fight over its vhost reference, its home and its pool. */
function siteClashes(own: AgentLayout, other: AgentLayout, clash: Clash): void {
  if (own.site === null || other.site === null) return;
  if (own.site.domain === other.site.domain) {
    clash(`site.domain '${own.site.domain}'`, 'one instance serves one site; declare the site once');
  }
  if (own.site.v1 !== null && other.site.v1 !== null) poolClashes(own.site.v1, other.site.v1, clash);
}

/** A root we write overlapping one they write or read; a shared (read-only) media root of ours under a tree THEY write. */
function rootClashes(own: AgentLayout, other: AgentLayout, clash: Clash): void {
  const theirsWritten = writtenRoots(other);
  const theirsRead = other.media.root !== null ? [...theirsWritten, ['media.root', other.media.root] as [string, string]] : theirsWritten;
  for (const [field, path] of writtenRoots(own)) {
    for (const [otherField, otherPath] of theirsRead.filter(([, otherPath]) => overlap(path, otherPath))) {
      clash(`${field} '${path}' overlaps that instance's ${otherField} '${otherPath}'`, 'use separate directories');
    }
  }
  if (own.media.mode !== 'shared' || own.media.root === null) return;
  for (const [otherField, otherPath] of theirsWritten) {
    if (overlap(own.media.root, otherPath)) {
      clash(`media.root '${own.media.root}' overlaps that instance's ${otherField} '${otherPath}'`, 'use separate directories');
    }
  }
}

/**
 * RCZ-054: ONE media backend, ONE publication instance. The backend loads exactly one include
 * (`<rulesDir>/dedalo_media_publication.apache.conf`, no instance in the name) from a directory
 * each instance's apply chowns to ITS agent — two instances on one backend ping-pong that
 * ownership and each agent overwrites the other's include (parsed by root at configtest). Judged
 * on the unit and on the rules directory, both directions (the check is symmetric).
 */
function backendClash(own: AgentLayout, other: AgentLayout, clash: Clash): void {
  const mine = own.media.backend;
  const theirs = other.media.backend;
  if (mine === null || theirs === null) return;
  if (mine.unit !== theirs.unit && !overlap(mine.rulesDir, theirs.rulesDir)) return;
  clash(
    `media.backend.unit '${mine.unit}' (rules directory '${mine.rulesDir}') is that instance's media backend`,
    "one work instance's media backend serves one publication instance (it loads one include): publish the other site with its own media mode",
  );
}

/**
 * Every reason `own` cannot coexist with the given siblings; empty = isolated. `ids` resolves the
 * host's groups and accounts (the CLI's hostIds); null compares declared group NAMES only. Every
 * line starts with OUR declared field (src/core/publication_host/drafts.ts names the form field by
 * the first word).
 */
export function siblingRefusals(own: AgentLayout, siblings: readonly Sibling[], ids: SiblingIds | null = null): string[] {
  const refusals: string[] = [];
  for (const { source, layout: other } of siblings) {
    if (other.instance === own.instance) {
      refusals.push(`${source} declares instance '${own.instance}' too — one declaration per instance; remove one`);
      continue;
    }
    const clash: Clash = (what, fix) => refusals.push(`${what} — also used by instance '${other.instance}' (${source}); ${fix}`);
    principalClashes(own, other, clash);
    groupClashes(own, other, clash, ids);
    unitClash(own, other, clash);
    loopbackPortClashes(own, other, clash);
    siteClashes(own, other, clash);
    listenClash(own, other, clash);
    rootClashes(own, other, clash);
    backendClash(own, other, clash);
  }
  return refusals;
}
