/**
 * RCX-246 — THE RELEASE ROOT LAST STAGED INTO AN INSTANCE'S bin/, RECORDED BY ROOT.
 *
 * The `--refresh-units` verb picks which genuine release it accepts by the
 * instance tree's build stamp, and the service user can write that file: a
 * compromised `ded_<i>` could show the operator an OLDER release's stamp and have
 * root re-stage that release's root-run scripts and drop-ins (losing every later
 * fix to a script root runs on a timer). Every stage of the root-run scripts —
 * the install's runtime step and the verb — now also writes
 * `/opt/dedalo/instances/<i>/bin/.release` (root:root 0644, in the root-owned bin
 * dir the service user cannot write), and refuses a stage whose release identity
 * orders BEFORE the one recorded there (compareReleaseIdentities, the semver §11
 * order), unless the operator says `--allow-downgrade`. The tree's stamp stays a
 * hint for the message only.
 *
 * ONE IDENTITY, TWO BUILDS (W8b #10). The developer channel installs a
 * `<v>-dev` build over the SAME identity, so the identity order cannot tell an
 * older build from a later one — the commit does. The record therefore carries
 * the build's commit sha AND its commit date (build_info.txt's `%cI`, read from
 * the stage, which the verb has verified). For one identity whose recorded and
 * staged commits are both known and differ, the stage passes only when its
 * commit date is STRICTLY LATER than the recorded one. Equal dates, or a record
 * without a date (written before this rule), leave the order undecidable — a
 * sha alone has no order — and undecidable is refused like a downgrade (the
 * same bias as a garbled record), naming both commits; `--allow-downgrade` says
 * the operator knows. An unstamped side (a checkout, sha null) has no build to
 * compare: the identity order alone judges it, as before.
 *
 * No file yet (an instance staged before this rule): no floor, and the stage
 * writes the first one. A file that cannot be read as a provenance record is
 * refused like a downgrade: root wrote it, so a garbled one is damage, and
 * guessing an order for garbage is how a downgrade gets waved through.
 */

import { compareReleaseIdentities, parseReleaseVersion } from '../../../update/release_identity.ts';
import {
	acquireRunLock,
	type LockInfo,
	type LockNotes,
	releaseRunLock,
} from '../../run_files_core.ts';
import type { HostCtx } from '../contract.ts';
import type { HostFs } from '../fs.ts';
import { INSTALL_STATE_ROOT } from '../layout.ts';
import { hostRefuse } from '../refuse.ts';

/** The file's name inside the instance's bin dir. */
export const RELEASE_PROVENANCE_FILE = '.release';

/** The verb's opt-out flag (install_plan.ts parses it; only with --refresh-units). */
export const ALLOW_DOWNGRADE_FLAG = '--allow-downgrade';

const SCHEMA = 'dedalo.install.release_provenance/1';

export interface ReleaseProvenance {
	/** The release identity of the stage (installerIdentity().version). */
	readonly release: string;
	/** Its build commit, when the stage carries a stamp. */
	readonly build_sha: string | null;
	/** Its commit's ISO date (build_info.txt `%cI`), when stamped; absent on a pre-W8b-#10 record. */
	readonly build_date?: string | null;
}

export function provenancePath(binDir: string): string {
	return `${binDir}/${RELEASE_PROVENANCE_FILE}`;
}

/** The bytes root writes. */
export function renderProvenance(provenance: ReleaseProvenance): string {
	return `${JSON.stringify({ schema: SCHEMA, ...provenance }, null, '\t')}\n`;
}

/** The recorded identity: null = no file; 'unreadable' = a file that is no record. */
export function readProvenance(fs: HostFs, binDir: string): string | null | 'unreadable' {
	const record = readProvenanceRecord(fs, binDir);
	return record === null || record === 'unreadable' ? record : record.release;
}

/** The whole record (identity + build): null = no file; 'unreadable' = a file that is no record. */
export function readProvenanceRecord(
	fs: HostFs,
	binDir: string,
): ReleaseProvenance | null | 'unreadable' {
	const text = fs.readText(provenancePath(binDir));
	if (text === null) return null;
	try {
		return recordFrom(JSON.parse(text)) ?? 'unreadable';
	} catch {
		return 'unreadable'; // not JSON
	}
}

/** A parsed file as a record, or null when it is none (wrong schema, no parseable release). */
function recordFrom(value: unknown): ReleaseProvenance | null {
	const parsed = (value ?? {}) as Record<string, unknown>;
	if (parsed.schema !== SCHEMA || typeof parsed.release !== 'string') return null;
	if (parseReleaseVersion(parsed.release) === null) return null;
	return {
		release: parsed.release,
		build_sha: stringOrNull(parsed.build_sha),
		build_date: stringOrNull(parsed.build_date),
	};
}

const stringOrNull = (value: unknown): string | null => (typeof value === 'string' ? value : null);

/**
 * Two builds of ONE identity: is the staged one provably LATER? Only a strictly
 * later commit date proves it; equal dates or a missing date cannot be ordered.
 */
function laterBuild(staged: ReleaseProvenance, recorded: ReleaseProvenance): boolean {
	const stagedAt = Date.parse(staged.build_date ?? '');
	const recordedAt = Date.parse(recorded.build_date ?? '');
	return Number.isFinite(stagedAt) && Number.isFinite(recordedAt) && stagedAt > recordedAt;
}

const buildName = (provenance: ReleaseProvenance): string =>
	`${provenance.release} at ${(provenance.build_sha ?? '').slice(0, 12)}${provenance.build_date ? ` (${provenance.build_date})` : ''}`;

/** What a refusal names: whose record it is and what an older stage would bring back. */
export interface DowngradeWording {
	/** Where root staged the recorded release ("this instance"). */
	readonly place: string;
	/** Whose release the operator must know ("this instance's root-run scripts"). */
	readonly owner: string;
	/** What an older stage would put back ("root-run scripts and units"). */
	readonly payload: string;
	/** Which release to stage instead ("the instance runs"). */
	readonly runs: string;
}

/** The instance's bin/ record (install, --refresh-units). */
export const INSTANCE_DOWNGRADE_WORDING: DowngradeWording = {
	place: 'this instance',
	owner: "this instance's root-run scripts",
	payload: 'root-run scripts and units',
	runs: 'the instance runs',
};

/**
 * Refuse a stage of `staged` over a bin dir that recorded a LATER release — or
 * a different build of the same identity not provably later — or an unreadable
 * record, unless `allowDowngrade`. Before any write.
 */
export function assertNotDowngrade(
	fs: HostFs,
	binDir: string,
	staged: ReleaseProvenance,
	allowDowngrade: boolean,
	wording: DowngradeWording = INSTANCE_DOWNGRADE_WORDING,
): void {
	if (allowDowngrade) return;
	const recorded = readProvenanceRecord(fs, binDir);
	if (recorded === null) return;
	const path = provenancePath(binDir);
	if (recorded === 'unreadable') {
		hostRefuse(
			'install.state_conflict',
			`${path} is not a release record root wrote — nothing was written; if you know which release ${wording.owner} must be, run again with ${ALLOW_DOWNGRADE_FLAG} to stage this one (${staged.release}) over it`,
		);
	}
	assertIdentityNotOlder(staged, recorded, path, wording);
	assertBuildNotOlder(staged, recorded, path, wording);
}

/** The identity order (semver §11): an earlier identity is refused. */
function assertIdentityNotOlder(
	staged: ReleaseProvenance,
	recorded: ReleaseProvenance,
	path: string,
	wording: DowngradeWording,
): void {
	if (compareReleaseIdentities(staged.release, recorded.release) >= 0) return;
	hostRefuse(
		'install.state_conflict',
		`the staged release ${staged.release} is OLDER than the one root last staged into ${wording.place} (${recorded.release}, ${path}) — nothing was written: its ${wording.payload} would undo later fixes. Stage the release ${wording.runs} (or a newer one); only if you mean to go back, run again with ${ALLOW_DOWNGRADE_FLAG}`,
	);
}

/** Both sides stamped, with different commits (an unstamped side has no build to compare). */
function differentBuilds(staged: ReleaseProvenance, recorded: ReleaseProvenance): boolean {
	return (
		staged.build_sha !== null &&
		recorded.build_sha !== null &&
		staged.build_sha !== recorded.build_sha
	);
}

/** One identity, two builds: refused unless the staged one is provably later (W8b #10). */
function assertBuildNotOlder(
	staged: ReleaseProvenance,
	recorded: ReleaseProvenance,
	path: string,
	wording: DowngradeWording,
): void {
	if (compareReleaseIdentities(staged.release, recorded.release) !== 0) return;
	if (!differentBuilds(staged, recorded) || laterBuild(staged, recorded)) return;
	hostRefuse(
		'install.state_conflict',
		`the staged build ${buildName(staged)} is not provably LATER than the build of the same release root last staged into ${wording.place} (${buildName(recorded)}, ${path}) — nothing was written: an older build's ${wording.payload} would undo later fixes, and two builds of one release are ordered only by a strictly later commit date. Stage the build ${wording.runs} (or a later one); only if you mean this build, run again with ${ALLOW_DOWNGRADE_FLAG}`,
	);
}

/*
 * RCY-208 — THE NEWEST RELEASE THAT WROTE EACH SHARED UNIT TEMPLATE, RECORDED BY ROOT.
 *
 * The unit templates (/etc/systemd/system/dedalo-*@.service|.timer) are ONE copy
 * per host, judged against the shipped-digest ledger of the release being
 * rendered (systemd/shipped_digests.ts). That ledger knows every EARLIER render,
 * never a LATER one: after a newer sibling upgraded a template, an instance still
 * on the older release judged the newer render 'foreign' — "another installer's or
 * an edited copy … remove it" — and an operator who removed it let the older
 * release write its older template back under the newer sibling.
 *
 * So every template write (host_units, the --refresh-units verb) records here
 * WHO wrote it: the digest of the bytes and the stage's release identity + build
 * (the same ReleaseProvenance as bin/.release). A template whose bytes are not in
 * the ledger but ARE the recorded writer's, and whose writer orders AFTER the
 * release being rendered (isLaterWriter — the semver §11 order, then a strictly
 * later commit date between two builds of one identity, undecidable counted as
 * later), is a LATER RELEASE'S render: refused with "update this instance first",
 * never "remove it" (units.ts templateVerdicts 'newer'). An ABSENT template the
 * record names a later writer for is refused the same way: the older release
 * never writes its template where a newer one stood.
 *
 * `/var/lib/dedalo-install/template_provenance.json`, root:root 0644 under root's
 * state dir. A file that is no record reads as no record: the bytes are then
 * judged by the ledger alone (a later render stays 'foreign' — refused, never
 * overwritten), and the next template write starts a fresh record.
 */

/** Root's host-wide record of the newest writer of each template. */
export const TEMPLATE_PROVENANCE_PATH = `${INSTALL_STATE_ROOT}/template_provenance.json`;

const TEMPLATE_SCHEMA = 'dedalo.install.template_provenance/1';

/** Who wrote a template's bytes on this host. */
export interface TemplateWriter extends ReleaseProvenance {
	/** sha256 hex of the bytes it wrote. */
	readonly digest: string;
}

/** template name → its recorded writer. */
export type TemplateWriters = Readonly<Record<string, TemplateWriter>>;

/** One parsed entry as a writer, or null. */
function writerFrom(value: unknown): TemplateWriter | null {
	const record = recordFrom({ schema: SCHEMA, ...((value ?? {}) as object) });
	const digest = (value as { digest?: unknown } | null)?.digest;
	if (record === null || typeof digest !== 'string' || !/^[0-9a-f]{64}$/.test(digest)) return null;
	return { ...record, digest };
}

/** The record file parsed as JSON, or null (no file, not JSON). */
function parsedTemplateRecord(fs: HostFs): { schema?: unknown; templates?: unknown } | null {
	try {
		return JSON.parse(fs.readText(TEMPLATE_PROVENANCE_PATH) ?? 'null');
	} catch {
		return null;
	}
}

/** The record's `templates` map when the file IS the record, else none. */
function templateEntries(fs: HostFs): [string, unknown][] {
	const parsed = parsedTemplateRecord(fs);
	if (parsed?.schema !== TEMPLATE_SCHEMA) return [];
	const templates = parsed.templates;
	return templates !== null && typeof templates === 'object' ? Object.entries(templates) : [];
}

/** The recorded writers (none: no file, or a file that is no record — see the note above). */
export function readTemplateWriters(fs: HostFs): TemplateWriters {
	const writers: Record<string, TemplateWriter> = {};
	for (const [name, value] of templateEntries(fs)) {
		const writer = writerFrom(value);
		if (writer !== null) writers[name] = writer;
	}
	return writers;
}

/** Write the record (root:root 0644). */
function writeTemplateWriters(fs: HostFs, writers: TemplateWriters): void {
	fs.write(
		TEMPLATE_PROVENANCE_PATH,
		`${JSON.stringify({ schema: TEMPLATE_SCHEMA, templates: writers }, null, '\t')}\n`,
		0o644,
		'root',
		'root',
	);
}

/**
 * Record the templates just written by `staged` (each name with the digest of
 * its bytes). Called after the writes: a template written is the newest render
 * on the host by construction (a later writer's is refused before any write).
 */
export function recordTemplateWriters(
	fs: HostFs,
	written: readonly { name: string; digest: string }[],
	staged: ReleaseProvenance,
): void {
	if (written.length === 0) return;
	const writers: Record<string, TemplateWriter> = { ...readTemplateWriters(fs) };
	for (const { name, digest } of written) writers[name] = { ...staged, digest };
	writeTemplateWriters(fs, writers);
}

/** Forget the writers of templates removed from the host (the last instance's --abort). */
export function forgetTemplateWriters(fs: HostFs, names: readonly string[]): void {
	const writers: Record<string, TemplateWriter> = { ...readTemplateWriters(fs) };
	const kept = Object.fromEntries(
		Object.entries(writers).filter(([name]) => !names.includes(name)),
	);
	if (Object.keys(kept).length === Object.keys(writers).length) return;
	if (Object.keys(kept).length === 0) fs.remove(TEMPLATE_PROVENANCE_PATH);
	else writeTemplateWriters(fs, kept);
}

/**
 * Does `writer` order AFTER `staged`? A later identity; or, for one identity, a
 * different build the stage is not provably later than (two builds of one
 * release order only by a strictly later commit date — undecidable is counted
 * as later, the same bias as assertNotDowngrade: never overwrite on a guess).
 */
export function isLaterWriter(writer: ReleaseProvenance, staged: ReleaseProvenance): boolean {
	const order = compareReleaseIdentities(writer.release, staged.release);
	if (order !== 0) return order > 0;
	return differentBuilds(staged, writer) && !laterBuild(staged, writer);
}

/** A writer's name for a sentence (identity, commit, date). */
export function writerName(writer: ReleaseProvenance): string {
	return writer.build_sha === null ? writer.release : buildName(writer);
}

/**
 * THE HOST-WIDE TEMPLATE LOCK (review A #18). The shared templates and their
 * writer record are ONE host-wide state, read-modify-written by an install
 * (host_units), its --abort and the --refresh-units verb. Each holds this lock
 * from the template judgement through the writes to the record: an older
 * re-render that judged before a later one wrote would otherwise write its render
 * over the later one and record itself as its writer, and two record updates
 * would lose one. `template-lock`: a hyphen no instance name can spell
 * (INSTANCE_PATTERN), so this dir never shares a name with an instance (RCX-241).
 */
export const TEMPLATE_LOCK_DIR = `${INSTALL_STATE_ROOT}/template-lock`;

/** Taken (release it), or held by another live process on this host. */
export type TemplateLock = { ok: true; release: () => void } | { ok: false; holder: LockInfo };

/** Try the lock once (a dead holder's lock is reclaimed, said through `notes`). */
export function takeTemplateLock(fs: HostFs, notes: LockNotes): TemplateLock {
	fs.mkdir(TEMPLATE_LOCK_DIR, 0o700, 'root', 'root');
	const dir = fs.real(TEMPLATE_LOCK_DIR);
	const lock = acquireRunLock('fresh', notes, dir);
	return lock.ok ? { ok: true, release: () => releaseRunLock(dir) } : lock;
}

/** The refusal when another process holds the lock. */
export function templateLockSentence(holder: LockInfo): string {
	return `another install, --abort or re-render on this host holds the host-wide template lock (${TEMPLATE_LOCK_DIR}: pid ${holder.pid}, since ${holder.started_at}) — no shared template was written or removed; let it finish, then run this again`;
}

/** Run `work` holding the lock; a live holder refuses at once (the synchronous re-render). */
export function withTemplateLock<T>(fs: HostFs, notes: LockNotes, work: () => T): T {
	const lock = takeTemplateLock(fs, notes);
	if (!lock.ok) hostRefuse('install.state_conflict', templateLockSentence(lock.holder));
	try {
		return work();
	} finally {
		lock.release();
	}
}

/**
 * Hold the host-wide template lock (release_provenance.ts) around `work`: waits
 * for a live holder (at most TEMPLATE_LOCK_WAIT_MS — an install's step), reclaims
 * a dead one.
 */
const TEMPLATE_LOCK_WAIT_MS = 300_000;
export async function withHostTemplateLock<T>(ctx: HostCtx, work: () => Promise<T>): Promise<T> {
	const notes = {
		note: (line: string) => ctx.say(`  ${line}`),
		warn: (line: string) => ctx.warn(`  ⚠ ${line}`),
	};
	const started = ctx.now();
	for (;;) {
		const lock = takeTemplateLock(ctx.fs, notes);
		if (lock.ok) {
			try {
				return await work();
			} finally {
				lock.release();
			}
		}
		if (ctx.now() - started > TEMPLATE_LOCK_WAIT_MS) {
			hostRefuse('install.state_conflict', templateLockSentence(lock.holder));
		}
		await ctx.sleep(500);
	}
}
