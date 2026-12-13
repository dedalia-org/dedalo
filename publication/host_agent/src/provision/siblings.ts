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
 * LOOPBACK PORTS, ONE SET PER INSTANCE (RCY-104, RCY-265): v2.port, its scratch band
 * (render/unit_v2.ts v2ScratchBand: the ports the scratch template may bind and polkit lets the
 * agent start it on) and a loopback TLS agent listener. Two instances' sets never meet, so each
 * unit's own-port bind rule (SocketBindAllow=) never admits a sibling's port.
 *
 * Pure, ZERO-DEPENDENCY (tests/provision_zero_dep.test.ts): the CLI reads and parses the
 * sibling declarations (schema.ts), this module only judges the derived layouts.
 */
import type { AgentLayout, SiteV1Layout } from './layout';
import { isLoopbackListenHost, pathsOverlap, sameListenHost } from './layout';
import { bandPorts, v2ScratchBand } from './render/unit_v2';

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

/** The groups that OPEN an instance: v2.group (reads v2.env) and engine_group (its agent socket). */
function openingGroups(layout: AgentLayout, ids: SiblingIds | null): GroupRef[] {
  const refs = [namedGroup('v2.group', layout.identity.v2Group, ids, false)];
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

/** Every group an instance's side holds: its declared groups and every group of its principals. */
function heldGroups(layout: AgentLayout, ids: SiblingIds | null): GroupRef[] {
  const refs = openingGroups(layout, ids);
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
  ]);
  const unitClash = theirUnits.get(own.v2.unit);
  if (unitClash !== undefined) {
    clash(`v2.unit '${own.v2.unit}' is that instance's ${unitClash}`, 'give each instance its own v2 unit name');
  }
}

/** One loopback port of an instance and what it is. */
interface PortRef {
  readonly port: number;
  readonly what: string;
}

/**
 * An instance's loopback ports: v2.port, its scratch band, and a loopback TLS agent listener
 * (127.0.0.0/8 or ::1 — a v2 service bound to a dual-stack `localhost` holds both).
 */
function loopbackPortRefs(layout: AgentLayout): PortRef[] {
  const band = v2ScratchBand(layout.v2.port);
  const refs: PortRef[] = [{ port: layout.v2.port, what: `v2.port ${layout.v2.port}` }];
  // Worded from v2.port (the declared field that moves the band): the engine's draft form names the field by the first word.
  for (const port of bandPorts(band)) refs.push({ port, what: `v2.port ${layout.v2.port}'s scratch port ${port} (its band ${band.first}-${band.last})` });
  const { listen } = layout;
  if (listen.kind === 'tls' && isLoopbackListenHost(listen.host)) refs.push({ port: listen.port, what: `listen ${listen.host}:${listen.port}` });
  return refs;
}

/** Every loopback port an instance holds: v2.port, its scratch band, a loopback agent listener. */
export function loopbackPorts(layout: AgentLayout): ReadonlySet<number> {
  return new Set(loopbackPortRefs(layout).map(ref => ref.port));
}

/** Every loopback port the given instances hold together: what a port proposer must step past. */
export function heldLoopbackPorts(layouts: readonly AgentLayout[]): ReadonlySet<number> {
  return new Set(layouts.flatMap(layout => [...loopbackPorts(layout)]));
}

/**
 * The ports a v2.port would make an instance hold: itself and its scratch band. A proposer
 * (init's draft, the engine's draft form) offers a v2.port only when NONE of them is held — never
 * the next port up alone, which is in the band of the instance below it.
 */
export function v2PortSet(port: number): number[] {
  return [port, ...bandPorts(v2ScratchBand(port))];
}

/** RCY-104/265: the two instances' loopback port sets never meet — one comparison, both directions. */
function loopbackPortClashes(own: AgentLayout, other: AgentLayout, clash: Clash): void {
  const theirs = new Map(loopbackPortRefs(other).map(ref => [ref.port, ref.what]));
  for (const mine of loopbackPortRefs(own)) {
    const what = theirs.get(mine.port);
    if (what === undefined) continue;
    clash(
      `${mine.what} is that instance's ${what}`,
      "give each instance its own loopback ports (v2.port, the scratch band beside it and a loopback agent listener never meet another instance's)",
    );
  }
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
  }
  return refusals;
}
