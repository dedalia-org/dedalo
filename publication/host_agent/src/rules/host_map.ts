/**
 * THE HOST-WIDE NGINX MAP — the pure half of root's renderer (spec §13.3, §13.5).
 *
 * nginx's http{}-level map defines three variables ONCE per host, and several instances
 * share the host. Each instance's agent writes only its own CONTRIBUTION
 * (`contrib/<instance>.json`: one envelope, its engine's config-hash, its pin set); root's
 * oneshot (./host_map_main.ts) re-validates every contribution, decides which to keep
 * (`planHostMap`), and renders ONE file from them (`renderHostMap`):
 *   - the auth-key map, identical for everyone (pinned);
 *   - in each SVG map one envelope entry per distinct envelope (sorted, each once), then the
 *     quarantine entry, then `default`;
 *   - the header values of the NEWEST admitted pin set among the contributions.
 * When every instance contributes the same map (same engine version, same media dir) the
 * file is BYTE-IDENTICAL to the engine's buildNginxMap() (test/unit/publication_host_nginx_map_native.test.ts).
 *
 * WHAT ROOT TRUSTS: nothing a contribution says about itself. A file is kept only when its
 * name is `_seed` and root owns it, or its name is an instance in `identities.json` (root-written
 * by `provision apply`) and its lstat uid is that instance's agent uid; then its JSON must pass
 * judgeContribution (./directives.ts). A grammar or pin set this code does not know is judged PER
 * INSTANCE (RCY-258): that instance is refused (`map_contribution_newer`) and its PREVIOUS entry
 * keeps being served (never dropped: dropping would take a newer instance's envelope off the host
 * file), while every sibling still renders — one instance's contribution can never freeze the
 * others' (a fabricated pin id is no different from a newer one).
 *
 * WHO OWNS AN ENVELOPE (SEC7-202, owner decision 17): root's word, never the contribution's.
 * `identities.json` carries, beside the uid, the ONE envelope the instance's declaration names
 * (`media.url_dir`, `media.image_folder`); any other is refused (`map_envelope_undeclared`) and what
 * was served goes on. Two instances may declare the same one. An entry with the uid alone (an apply
 * older than the declaration, or a declaration that contradicts the binding) declares nothing: the
 * envelope the instance is BOUND to (`bindings.json`, its first accepted one) goes on, any other is
 * refused. A binding that differs from the declaration is refused as `map_envelope_rebind`, the
 * bound one served: `provision apply` stops on it (plan.ts bindingRefusal) and never clears it.
 *
 * WHAT ROOT RECORDS (RCY-264): a refusal names an instance only when the entry is exactly
 * `<instance>.json` (or `_seed.json`) — any other name is counted `invalid`, never recorded, so no
 * file a sibling plants can speak for another instance; and refusals for UNDECLARED names are
 * capped (UNDECLARED_REFUSALS_CAP) whatever the entry's type (RCZ-170: a planted symlink, dir or
 * FIFO is undeclared first, foreign never), so result.json stays far below what root reads back:
 * uncapped refusals can only name DECLARED instances (at most one each).
 *
 * ZERO-DEPENDENCY (it is part of root's renderer copy, src/provision/host_map_renderer.ts):
 * node: builtins and ./directives.
 */

import { createHash } from 'node:crypto';
import {
  CONTRIBUTION_INSTANCE,
  envelopeProblem,
  judgeContribution,
  MAP_AUTH_COOKIE,
  MAP_AUTH_INVALID,
  MAP_AUTH_PATTERN,
  type MapContribution,
  NGINX_MAP_PINS,
  type NginxMapPins,
  pinsById,
  SEED_CONTRIBUTION,
} from './directives';

/** The live file in HOST_NGINX_MAP_DIR the provisioned include (render/nginx_map_include.ts) loads. */
export const HOST_MAP_FILE = 'dedalo_media_map.nginx.conf';
export const HOST_MAP_RESULT_FILE = 'result.json';
export const HOST_MAP_BINDINGS_FILE = 'bindings.json';
export const HOST_MAP_CONTRIB_DIR = 'contrib';
/** `identities.json` in HOST_MAP_RENDERER_DIR (provision apply rewrites it on every apply). */
export const IDENTITIES_FILE = 'identities.json';
/** The largest contribution file root reads (and an agent writes). */
export const MAX_CONTRIBUTION_BYTES = 64 * 1024;
/** Owner-valid contributions read per render (RCX-265: skipped/foreign entries never count); the rest are counted invalid unread. */
export const CONTRIB_SCAN_CAP = 256;
/**
 * Refusals recorded for names identities.json does not declare (RCY-264): any agent can create
 * entries in contrib/, so their number is not bounded by the host's instances; past the cap they
 * are counted `invalid` only. Declared names (one entry each) are always recorded.
 */
export const UNDECLARED_REFUSALS_CAP = 16;
const HOST_HASH_DOMAIN = 'dedalo-host-map\n';

/* ── rendering ────────────────────────────────────────────────────────────────────── */

/** What renderHostMap needs of each kept contribution. */
export type RenderableContribution = Pick<MapContribution, 'hash' | 'envelope' | 'pinsId'>;

/** The host file's own hash: the contributions' when they share one, else a digest of the distinct ones. */
export function hostMapHash(contributions: readonly Pick<MapContribution, 'hash'>[]): string {
  const hashes = [...new Set(contributions.map(c => c.hash))].sort();
  if (hashes.length === 1) return hashes[0] as string;
  return createHash('sha256').update(`${HOST_HASH_DOMAIN}${hashes.join('\n')}`).digest('hex');
}

/**
 * The canonical host file, with the comment lines of buildNginxMap() (src/core/media/protection.ts;
 * the native gate holds the single-contribution render byte-equal to it). Throws on an empty
 * list or an unknown pin id: callers render only judged contributions.
 */
export function renderHostMap(
  contributions: readonly RenderableContribution[],
  pinsTable: readonly NginxMapPins[] = NGINX_MAP_PINS,
): { text: string; hash: string } {
  if (contributions.length === 0) throw new Error('renderHostMap: no contribution to render');
  let newest = -1;
  for (const contribution of contributions) {
    const index = pinsTable.findIndex(pins => pins.id === contribution.pinsId);
    if (index === -1) throw new Error(`renderHostMap: unknown pin set '${contribution.pinsId}'`);
    newest = Math.max(newest, index);
  }
  // NEWEST = latest in the append-only table (`pinsTable` is a parameter only so a gate can hold two sets).
  const pins = pinsTable[newest] as NginxMapPins;
  const envelopes = [...new Set(contributions.map(c => c.envelope))].sort();
  const hash = hostMapHash(contributions);
  const distinct = [...new Set(contributions.map(c => c.hash))].sort();
  const lead = [
    '# Dédalo media access control — GENERATED by src/core/media/protection.ts.',
    '# Include this in the http{} context (a map cannot live inside server{}).',
    `# config-hash: ${hash}`,
    ...(distinct.length > 1 ? [`# contributions: ${contributions.length} ${distinct.join(' ')}`] : []),
    '# It sanitizes the auth cookie to hex-only before it is used in a file path,',
    '# and classifies the URI for the MEDIA-03 response headers.',
  ];
  const text = [
    ...lead,
    `map $cookie_${MAP_AUTH_COOKIE} $dedalo_auth_key {`,
    `\t"${MAP_AUTH_PATTERN}"  $h;`,
    `\tdefault                   "${MAP_AUTH_INVALID}";`,
    '}',
    '',
    '# MEDIA-03: the ENVELOPE pattern must come FIRST — nginx map regexes are tested in',
    '# order and an envelope is also an `.svg`. Getting this order wrong sends every',
    '# server-generated envelope down the attachment branch and blanks the edit view.',
    'map $uri $dedalo_svg_disposition {',
    ...envelopes.map(envelope => `\t"~*${envelope}"  "";`),
    `\t"~*${pins.quarantine}"  "${pins.disposition}";`,
    '\tdefault                    "";',
    '}',
    '',
    'map $uri $dedalo_svg_csp {',
    ...envelopes.map(envelope => `\t"~*${envelope}"  "${pins.envelopeCsp}";`),
    `\t"~*${pins.quarantine}"  "${pins.quarantineCsp}";`,
    '\tdefault                    "";',
    '}',
    '',
  ].join('\n');
  return { text, hash };
}

/* ── the records root writes ──────────────────────────────────────────────────────── */

/** The reasons root records against one contribution (the agent maps each to its wire reason). */
export type HostMapRefusalReason =
  | 'map_contribution_foreign'
  | 'map_refused'
  | 'map_envelope_rebind'
  | 'map_envelope_undeclared'
  | 'map_contribution_newer'
  | 'undeclared';

export interface HostMapRefusal {
  readonly instance: string;
  readonly reason: HostMapRefusalReason;
  /** map_contribution_newer: the grammar / pin set this renderer does not know. */
  readonly grammar?: number;
  readonly pins_id?: string;
}

export interface HostMapEntry {
  readonly instance: string;
  readonly hash: string;
  readonly grammar: number;
  readonly pins_id: string;
  readonly envelope: string;
}

/** Every way one render ends. `empty` = nothing to render (the live file is left as it is). */
export const HOST_MAP_OUTCOMES = [
  'applied',
  'unchanged',
  'empty',
  'configtest_failed',
  'reload_failed',
  'host_busy',
  'lock_missing',
  // Written only by a renderer older than RCY-258 (it refused the whole render); still parsed.
  'map_contribution_newer',
  'identities_invalid',
] as const;
export type HostMapOutcome = (typeof HOST_MAP_OUTCOMES)[number];

/** `result.json` (root:root 0644): the agents answer from it, `GET /v1/status` reads it. */
export interface HostMapResult {
  readonly v: 1;
  readonly seq: number;
  readonly at: string;
  readonly outcome: HostMapOutcome;
  /** The `# config-hash:` of the LOADED host file, or null (absent, or a reload pending). */
  readonly host_hash: string | null;
  readonly contributions: readonly HostMapEntry[];
  readonly refused: readonly HostMapRefusal[];
  readonly invalid: number;
  /** reload_failed only: nginx died at the reload and the map was rolled back (RDA-411); `active`: nginx is up again on it. */
  readonly rolled_back?: { readonly restored: 'previous' | 'removed'; readonly active: boolean };
}

const HEX64 = /^[0-9a-f]{64}$/;

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isEntry(value: unknown): value is HostMapEntry {
  return (
    isRecord(value) &&
    typeof value.instance === 'string' &&
    typeof value.hash === 'string' &&
    HEX64.test(value.hash) &&
    Number.isSafeInteger(value.grammar) &&
    typeof value.pins_id === 'string' &&
    typeof value.envelope === 'string'
  );
}

function isRefusal(value: unknown): value is HostMapRefusal {
  return isRecord(value) && typeof value.instance === 'string' && typeof value.reason === 'string';
}

/** A result.json, or null when the text is not one (never a throw: the agent reads it too). */
export function parseHostMapResult(text: string | null): HostMapResult | null {
  if (text === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(value) || value.v !== 1 || !Number.isSafeInteger(value.seq) || typeof value.at !== 'string') return null;
  if (!(HOST_MAP_OUTCOMES as readonly unknown[]).includes(value.outcome)) return null;
  if (value.host_hash !== null && !(typeof value.host_hash === 'string' && HEX64.test(value.host_hash))) return null;
  if (!Array.isArray(value.contributions) || !value.contributions.every(isEntry)) return null;
  if (!Array.isArray(value.refused) || !value.refused.every(isRefusal)) return null;
  if (!Number.isSafeInteger(value.invalid)) return null;
  return value as unknown as HostMapResult;
}

/** What root declares of one instance: its agent's uid, and the one envelope it may contribute (null: not declared). */
export interface HostMapIdentity {
  readonly uid: number;
  readonly envelope: string | null;
}
export type HostMapIdentities = Readonly<Record<string, HostMapIdentity>>;

function isUid(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

/** One entry: `{uid, envelope}`, or the uid alone (no envelope declared: see the header). */
function parseIdentity(value: unknown): HostMapIdentity | null {
  if (isUid(value)) return { uid: value, envelope: null };
  if (!isRecord(value) || !isUid(value.uid) || typeof value.envelope !== 'string') return null;
  return envelopeProblem(value.envelope) === null ? { uid: value.uid, envelope: value.envelope } : null;
}

/** `identities.json` (root 0644, provision apply): every nginx conf_d declaration's HostMapIdentity. */
export function parseIdentities(text: string | null): HostMapIdentities | null {
  if (text === null) return null;
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return null;
  }
  if (!isRecord(value)) return null;
  const out: Record<string, HostMapIdentity> = {};
  for (const [instance, entry] of Object.entries(value)) {
    const identity = parseIdentity(entry);
    if (!CONTRIBUTION_INSTANCE.test(instance) || identity === null) return null;
    out[instance] = identity;
  }
  return Object.freeze(out);
}

/** `bindings.json` (root 0644, this renderer): `{<instance>: <envelope>}`; an unreadable file binds nothing new over. */
export function parseBindings(text: string | null): Record<string, string> {
  if (text === null) return {};
  try {
    const value: unknown = JSON.parse(text);
    if (!isRecord(value)) return {};
    const out: Record<string, string> = {};
    for (const [instance, envelope] of Object.entries(value)) {
      if (CONTRIBUTION_INSTANCE.test(instance) && typeof envelope === 'string') out[instance] = envelope;
    }
    return out;
  } catch {
    return {};
  }
}

/**
 * `bindings.json` without the bindings of `instances` — what `provision apply` writes under the host
 * web lock for names no declaration carries any more (spec §13.5; provision/plan.ts mapUnbind). Null when there was nothing to clear (no write needed).
 */
export function withoutBindings(text: string | null, instances: readonly string[]): string | null {
  const bindings = parseBindings(text);
  const kept = Object.entries(bindings).filter(([name]) => !instances.includes(name));
  return kept.length === Object.keys(bindings).length ? null : canonicalRecord(Object.fromEntries(kept));
}

/** Canonical JSON for the root-written records: sorted keys at the top level, trailing newline. */
export function canonicalRecord(value: Readonly<Record<string, unknown>>): string {
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) sorted[key] = value[key];
  return `${JSON.stringify(sorted, null, 2)}\n`;
}

/* ── the decision ─────────────────────────────────────────────────────────────────── */

/** One directory entry of `contrib/`, as root observed it (lstat never followed; JSON read O_NOFOLLOW). */
export interface ContribEntry {
  readonly name: string;
  readonly facts: { readonly type: 'file' | 'dir' | 'symlink' | 'other'; readonly uid: number; readonly size: number } | null;
  /** The parsed JSON; `undefined` = unreadable or not JSON. Only read for a name/owner that passed. */
  readonly json?: unknown;
}

export interface HostMapPlan {
  readonly kind: 'render';
  /** In instance order; the seed alone when no real contribution was kept. */
  readonly kept: readonly HostMapEntry[];
  /** A seed file is present and a real contribution exists: remove it after a successful render. */
  readonly dropSeed: boolean;
  readonly bindings: Readonly<Record<string, string>>;
  readonly bindingsChanged: boolean;
  readonly refused: readonly HostMapRefusal[];
  readonly invalid: number;
}

/** The instance (or `_seed`) a directory entry speaks for: only an exact `<instance>.json` name, else null. */
export function contributionStem(name: string): string | null {
  if (!name.endsWith('.json')) return null;
  const stem = name.slice(0, -'.json'.length);
  return CONTRIBUTION_INSTANCE.test(stem) || stem === SEED_CONTRIBUTION ? stem : null;
}

/** The uid that may own `stem`'s contribution (root for the seed); undefined = not declared. */
function ownerUid(stem: string, identities: HostMapIdentities): number | undefined {
  if (stem === SEED_CONTRIBUTION) return 0;
  return Object.hasOwn(identities, stem) ? identities[stem]?.uid : undefined;
}

/**
 * Which name/owner pair may carry a contribution; null = keep reading it, `invalid` = counted,
 * never recorded (not a contribution name), else the refusal recorded under the instance. The
 * owner is judged before the size: a sibling's oversized file in a victim's name is `foreign`.
 */
export function ownerProblem(
  entry: ContribEntry,
  identities: HostMapIdentities,
): HostMapRefusalReason | 'skip' | 'invalid' | null {
  if (entry.name.startsWith('.')) return 'skip'; // an agent's own `.<instance>.json.<random>.tmp` mid-write
  const stem = contributionStem(entry.name);
  if (stem === null) return 'invalid';
  // facts null: removed between readdir and lstat
  return entry.facts === null ? 'skip' : factsProblem(entry.facts, ownerUid(stem, identities));
}

/**
 * RCZ-200: an EMPTY owner-valid regular file is root's reservation of the name for that agent
 * (provision apply pre-creates it, plan.ts reserveOwnContribution): no contribution yet — neither
 * kept nor refused, exactly as if the agent had not pushed. Judged on the facts judgeEntries holds,
 * which on disk are the OPENED file's (host_map_main.ts readJudged, RCY-106), never the lstat's.
 */
function isReservation(entry: ContribEntry): boolean {
  return entry.facts !== null && entry.facts.type === 'file' && entry.facts.size === 0;
}

/** A contribution-named entry's facts against the uid that may own it (undefined: not declared). */
function factsProblem(facts: NonNullable<ContribEntry['facts']>, uid: number | undefined): HostMapRefusalReason | null {
  // RCZ-170: DECLARATION is judged before TYPE. An undeclared name is `undeclared` whatever it is
  // (file, symlink, dir, FIFO), so it falls under UNDECLARED_REFUSALS_CAP; judging type first
  // recorded every planted non-file as an uncapped `foreign`, and ~10k symlinks pushed result.json
  // past ROOT_RECORD_MAX (seq reset to 1, every sibling's rules.map 'recorded no result').
  if (uid === undefined) return 'undeclared';
  if (facts.type !== 'file') return 'map_contribution_foreign';
  if (facts.uid !== uid) return 'map_contribution_foreign';
  return facts.size > MAX_CONTRIBUTION_BYTES ? 'map_refused' : null;
}

function entryOf(contribution: MapContribution): HostMapEntry {
  return {
    instance: contribution.instance,
    hash: contribution.hash,
    grammar: contribution.grammar,
    pins_id: contribution.pinsId,
    envelope: contribution.envelope,
  };
}

/**
 * The bound envelope's entry when `instance` is refused another one: its entry from the
 * previous result when that one carried the bound envelope, else the bound envelope under the
 * refused contribution's hash and pins (the binding outlived the result that recorded it).
 */
function boundEntry(instance: string, envelope: string, rejected: MapContribution, previous: HostMapResult | null): HostMapEntry {
  const before = previous?.contributions.find(entry => entry.instance === instance && entry.envelope === envelope);
  if (before !== undefined && pinsById(before.pins_id) !== null) return before;
  return { instance, hash: rejected.hash, grammar: rejected.grammar, pins_id: rejected.pinsId, envelope };
}

/**
 * An instance whose contribution is `newer` keeps its PREVIOUS entry (RCY-258): the one the last
 * result served, when its pin set is known here and it carries the envelope the instance is bound to.
 */
function heldEntry(instance: string, bindings: Readonly<Record<string, string>>, previous: HostMapResult | null): HostMapEntry | null {
  const before = previous?.contributions.find(entry => entry.instance === instance);
  if (before === undefined || pinsById(before.pins_id) === null) return null;
  const bound = Object.hasOwn(bindings, instance) ? bindings[instance] : undefined;
  return bound === undefined || bound === before.envelope ? before : null;
}

/** One verdict per read entry, in name order. */
type Judged =
  | { readonly kind: 'accepted'; readonly contribution: MapContribution }
  | { readonly kind: 'held'; readonly instance: string };

/** The refusals and the invalid count of one listing (RCY-264: undeclared names recorded up to a cap). */
class Ledger {
  readonly refused: HostMapRefusal[] = [];
  invalid = 0;
  private undeclared = 0;

  reject(stem: string | null, reason: HostMapRefusalReason | 'invalid', extra: Partial<HostMapRefusal> = {}): void {
    this.invalid++;
    if (stem === null || reason === 'invalid') return;
    if (reason === 'undeclared' && this.undeclared++ >= UNDECLARED_REFUSALS_CAP) return;
    this.refused.push({ instance: stem, reason, ...extra });
  }
}

/** Steps 1–2 of planHostMap: judge each entry by name/owner, then (capped) by its JSON. */
function judgeEntries(entries: readonly ContribEntry[], identities: HostMapIdentities, ledger: Ledger) {
  const judged: Judged[] = [];
  let seed: MapContribution | null = null;
  // RCX-265: the cap bounds the contributions READ, so it counts only entries that passed the
  // name/owner judgement (at most one per declared instance, plus the seed). Counting every
  // entry let one agent plant 256 dotfiles or foreign names that sorted first and pushed every
  // sibling's real contribution past the cap.
  let read = 0;
  for (const entry of [...entries].sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))) {
    const owner = ownerProblem(entry, identities);
    if (owner === 'skip') continue;
    const stem = contributionStem(entry.name);
    if (owner !== null) ledger.reject(stem, owner);
    else if (isReservation(entry)) continue;
    else if (read++ >= CONTRIB_SCAN_CAP) ledger.invalid++;
    else seed = judgeRead(entry, stem as string, ledger, judged) ?? seed;
  }
  return { judged, seed };
}

/** One owner-valid entry's JSON: accepted, held (newer: RCY-258) or refused; returns the seed's contribution. */
function judgeRead(entry: ContribEntry, stem: string, ledger: Ledger, judged: Judged[]): MapContribution | null {
  const verdict = judgeContribution(entry.json, stem);
  if (verdict.ok) {
    if (stem === SEED_CONTRIBUTION) return verdict.contribution;
    judged.push({ kind: 'accepted', contribution: verdict.contribution });
  } else if (verdict.newer) {
    ledger.reject(stem, 'map_contribution_newer', { grammar: verdict.grammar, pins_id: verdict.pinsId });
    if (stem !== SEED_CONTRIBUTION) judged.push({ kind: 'held', instance: stem });
  } else {
    ledger.reject(stem, 'map_refused');
  }
  return null;
}

/** Root's decision over one directory listing (pure: every fact is an input). */
export function planHostMap(input: {
  readonly entries: readonly ContribEntry[];
  readonly identities: HostMapIdentities;
  readonly bindings: Readonly<Record<string, string>>;
  readonly previous: HostMapResult | null;
}): HostMapPlan {
  const ledger = new Ledger();
  const { judged, seed } = judgeEntries(input.entries, input.identities, ledger);
  // One entry per declared nginx instance (names are unique per directory, and only declared
  // names reach here), so this can only fail if identities were read wrongly.
  if (judged.length > Object.keys(input.identities).length) {
    throw new Error('planHostMap: more contributions than declared nginx instances');
  }
  const bindings: Record<string, string> = { ...input.bindings };
  const before = JSON.stringify(bindings);
  const kept = keptEntries(judged, input, bindings, ledger);
  const common = { kind: 'render' as const, bindings, bindingsChanged: JSON.stringify(bindings) !== before, refused: ledger.refused, invalid: ledger.invalid };
  if (kept.length === 0 && seed !== null) return { ...common, kept: [entryOf(seed)], dropSeed: false };
  return { ...common, kept, dropSeed: seed !== null };
}

/** The entries the host file serves, in instance order (an accepted contribution, or a newer one's held entry). */
function keptEntries(
  judged: readonly Judged[],
  input: { readonly identities: HostMapIdentities; readonly bindings: Readonly<Record<string, string>>; readonly previous: HostMapResult | null },
  bindings: Record<string, string>,
  ledger: Ledger,
): HostMapEntry[] {
  const kept: HostMapEntry[] = [];
  for (const item of judged) {
    const entry = item.kind === 'held' ? heldEntry(item.instance, input.bindings, input.previous) : keptEntry(item.contribution, input, bindings, ledger);
    if (entry !== null) kept.push(entry);
  }
  return kept;
}

/** Why `envelope` may not be `instance`'s, or null: root's declaration first, then the binding (the header's WHO OWNS). */
function envelopeRefusal(envelope: string, declared: string | null, bound: string | undefined): HostMapRefusalReason | null {
  if (declared !== null && envelope !== declared) return 'map_envelope_undeclared';
  if (bound !== undefined) return envelope === bound ? null : 'map_envelope_rebind';
  return declared === null ? 'map_envelope_undeclared' : null;
}

/** A well-formed contribution against root's declaration and its binding; refused, what the instance was served goes on. */
function keptEntry(
  contribution: MapContribution,
  input: { readonly identities: HostMapIdentities; readonly previous: HostMapResult | null },
  bindings: Record<string, string>,
  ledger: Ledger,
): HostMapEntry | null {
  const { instance, envelope } = contribution;
  const bound = Object.hasOwn(bindings, instance) ? bindings[instance] : undefined;
  const reason = envelopeRefusal(envelope, input.identities[instance]?.envelope ?? null, bound);
  if (reason === null) {
    bindings[instance] = envelope;
    return entryOf(contribution);
  }
  ledger.refused.push({ instance, reason });
  return bound === undefined ? heldEntry(instance, bindings, input.previous) : boundEntry(instance, bound, contribution, input.previous);
}

/** renderHostMap over plan entries. */
export function renderEntries(entries: readonly HostMapEntry[]): { text: string; hash: string } {
  return renderHostMap(entries.map(entry => ({ hash: entry.hash, envelope: entry.envelope, pinsId: entry.pins_id })));
}
