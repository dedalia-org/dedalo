/**
 * host_units — THE INSTANCE'S SYSTEMD UNITS (terminal installer phase 4,
 * 2026-10-12): the shared template units (deploy/systemd/*@*, one copy per
 * host) and this instance's drop-ins (systemd/render.ts), then
 * `daemon-reload` and `enable dedalo-ts@<i>.service` — WITHOUT --now (the
 * first boot is its own step) and WITHOUT the watchdog (armed only after the
 * first boot completed — host_watchdog) or the backup timer (enabled only
 * after a verified first backup — host_backup_verify, critique A7).
 *
 * A template that already exists with OTHER bytes is judged by the SHIPPED
 * DIGEST LEDGER (owner ruling C33, 2026-11-13; systemd/shipped_digests.ts):
 * bytes an EARLIER RELEASE shipped are the installer's own and are UPGRADED
 * in place (every instance on this host runs the new template at its next
 * restart — a release's unit, not a stranger's); bytes no release ever shipped
 * (another installer's, an operator's edit, a single-instance unit of the same
 * name) are REFUSED — never overwritten. Templates are removed on --abort only
 * when no other instance still uses them (the registry's refcount — whichever
 * instance wrote them); an upgraded template that stays is a shipped one.
 *
 * THE SIBLING LAW (C32/C33 review gap, 2026-11-14): a template's render is
 * PAIRED with each instance's drop-ins (`ProtectSystem=strict` relies on the
 * drop-in's `ReadWritePaths=`), so a shipped template is upgraded only once
 * every OTHER instance on the host runs this release's drop-ins; otherwise the
 * upgrade is DEFERRED and the earlier template kept — `siblingUnitsBlockers`,
 * `templateUpgradeDecision`. A shared-template upgrade can never make a sibling
 * read-only at its next restart. Each blocker's REMEDY is judged on that
 * sibling's TREE (`siblingTreeVerdict`): its own re-render command (the
 * installer's verb, RCD-04) when the tree is this release; "update that
 * instance first" when it is an earlier one — the verb refuses an archive that
 * is not the release the instance runs, and an earlier release renders its own
 * drop-ins, never this one's.
 * A sibling whose record cannot be read blocks (fail closed) — EXCEPT a
 * hand-installed one (RCD-34: no record + server drop-in stamped 'manual',
 * `isManualSibling`): it is judged by its BYTES against this release's page
 * render (`manualSiblingBlocker`, manual_sibling.ts) — equal = ready.
 * The law covers an ABSENT template too (RCY-208): one is written only when no
 * sibling that is not ready holds a drop-in of it — otherwise it is DEFERRED
 * like an upgrade (never written under another release's drop-ins).
 *
 * A LATER RELEASE'S TEMPLATE (RCY-208). The ledger knows every earlier render,
 * never a later one. Every template write is therefore recorded host-wide with
 * its writer (release_provenance.ts TEMPLATE_PROVENANCE_PATH): a template whose
 * bytes are its recorded writer's, a writer that orders AFTER the release being
 * rendered — or an absent template such a writer last wrote — is `newer`, and
 * the decision REFUSES with "this instance runs an older release than the
 * host's templates — update it first", never "remove it". A deliberate rollback
 * (`--allow-downgrade`, the verb only) writes them back and re-records them,
 * unless another instance runs a later release (downgradeBlockers).
 *
 * ONE CRITICAL SECTION (review A #18): judgement → writes → record → registry
 * flag, and the last instance's removal, run under the host-wide template lock
 * (release_provenance.ts TEMPLATE_LOCK_DIR) — the verb's re-render takes it too.
 */

import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { unitsRefreshClause } from '../../../../config/units_refresh_command.ts';
import { BUILD_INFO_PATH, parseBuildInfo } from '../../../update/release_identity.ts';
import type {
	HostCommand,
	HostCtx,
	HostPlanCtx,
	HostStepDefinition,
	WriteCommand,
} from '../contract.ts';
import { executeCommands } from '../execute.ts';
import { planBodyCaps } from '../facts.ts';
import { type HostFs, sha256Text } from '../fs.ts';
import { instancePaths } from '../layout.ts';
import { hostRefuse } from '../refuse.ts';
import { type InstanceEntry, otherEntries, updateEntry } from '../registry.ts';
import {
	dropinPath,
	instanceDropins,
	instanceManifests,
	renderTemplate,
	SYSTEMD_DIR,
	UNIT_TEMPLATES,
	type UnitTemplate,
	unitsRefreshCommand,
} from '../systemd/render.ts';
import {
	isShippedDigest,
	readShippedDigests,
	type ShippedDigests,
} from '../systemd/shipped_digests.ts';
import { exec, probe, probeOk, ran, remember, stampOf, systemctl, verdictOf } from './common.ts';
import { type RecordReader, readRecordVia, recordedSiblingContext } from './instance_record.ts';
import { isManualSibling, manualSiblingBlocker } from './manual_sibling.ts';
import {
	ALLOW_DOWNGRADE_FLAG,
	forgetTemplateWriters,
	isLaterWriter,
	provenancePath,
	type ReleaseProvenance,
	readProvenanceRecord,
	readTemplateWriters,
	recordTemplateWriters,
	TEMPLATE_PROVENANCE_PATH,
	type TemplateWriter,
	type TemplateWriters,
	takeTemplateLock,
	templateLockSentence,
	writerName,
} from './release_provenance.ts';
import { stagedProvenance } from './runtime.ts';

/** The template writes (0644 root). */
export function templateWrites(ctx: HostPlanCtx): WriteCommand[] {
	return UNIT_TEMPLATES.map((name) => ({
		kind: 'write',
		path: `${SYSTEMD_DIR}/${name}`,
		mode: 0o644,
		owner: 'root',
		group: 'root',
		content: renderTemplate(name, ctx.row, ctx.source),
		label: `template unit ${name}`,
	}));
}

/** The drop-in writes (0644 root) — and the writable-roots manifest beside the server's (C32). */
export function dropinWrites(ctx: HostPlanCtx): WriteCommand[] {
	const stamp = stampOf(ctx);
	return [
		...instanceDropins(ctx.paths, ctx.row, ctx.answers, stamp, planBodyCaps(ctx.facts)).map(
			(dropin): WriteCommand => ({
				kind: 'write',
				path: dropin.path,
				mode: 0o644,
				owner: 'root',
				group: 'root',
				content: dropin.content,
				label: `drop-in ${dropin.path.slice(SYSTEMD_DIR.length + 1)}`,
			}),
		),
		...instanceManifests(ctx.paths, ctx.answers, stamp).map(
			(manifest): WriteCommand => ({
				kind: 'write',
				path: manifest.path,
				mode: 0o644,
				owner: 'root',
				group: 'root',
				content: manifest.content,
				label: `writable-roots manifest ${manifest.path.slice(SYSTEMD_DIR.length + 1)}`,
			}),
		),
	];
}

/** The server unit of the instance. */
export function serverUnit(ctx: HostPlanCtx): string {
	return `dedalo-ts@${ctx.paths.instance}.service`;
}

/** The step's commands as the Review lists them: every template, the drop-ins, reload, enable. */
export function unitCommands(ctx: HostPlanCtx): HostCommand[] {
	return unitCommandsWriting(ctx, templateWrites(ctx));
}

/** The run's commands under a decision: only the templates it writes (a deferred one is kept). */
export function unitCommandsFor(
	ctx: HostPlanCtx,
	decision: TemplateUpgradeDecision,
): HostCommand[] {
	const written = new Set(decision.write.map((verdict) => verdict.path));
	return unitCommandsWriting(
		ctx,
		templateWrites(ctx).filter((write) => written.has(write.path)),
	);
}

function unitCommandsWriting(ctx: HostPlanCtx, templates: WriteCommand[]): HostCommand[] {
	return [
		...templates,
		...dropinWrites(ctx),
		systemctl(ctx, 'daemon-reload', [], 'reload systemd'),
		systemctl(
			ctx,
			'enable',
			[serverUnit(ctx)],
			`enable ${serverUnit(ctx)} (started by the first-boot step)`,
		),
	];
}

/** What the host holds at a template's path, judged against this release's render and the shipped ledger. */
export interface TemplateVerdict {
	readonly name: UnitTemplate;
	readonly path: string;
	/**
	 * absent: nothing there; current: byte-equal to this release's render; shipped:
	 * an EARLIER release's render (its digest in deploy/systemd/shipped_digests.json —
	 * the installer's own, upgraded in place); foreign: bytes no release shipped
	 * (another installer's, a hand edit — refused, never overwritten); newer: a
	 * LATER release's render (its recorded writer orders after this release — or
	 * an absent template such a writer last wrote): refused, "update it first".
	 */
	readonly verdict: 'absent' | 'current' | 'shipped' | 'foreign' | 'newer';
	/** The recorded writer of a `newer` template. */
	readonly writer?: TemplateWriter;
}

/** What judging the templates needs besides the ledger: who wrote what, and who renders now. */
export interface TemplateProvenance {
	readonly writers: TemplateWriters;
	readonly staged: ReleaseProvenance;
}

/** The host's record and this render's provenance (the stage's identity + build). */
function hostTemplateProvenance(ctx: HostPlanCtx, fs: HostFs): TemplateProvenance {
	return { writers: readTemplateWriters(fs), staged: stagedProvenance(ctx.source) };
}

/** The recorded writer of `name` when it orders after this render and wrote `digest` (null digest: absent). */
function laterWriterOf(
	name: UnitTemplate,
	digest: string | null,
	provenance: TemplateProvenance,
): TemplateWriter | null {
	const writer = provenance.writers[name];
	if (writer === undefined || !isLaterWriter(writer, provenance.staged)) return null;
	return digest === null || writer.digest === digest ? writer : null;
}

/** One template's verdict (see TemplateVerdict). */
function verdictOfTemplate(
	write: WriteCommand,
	name: UnitTemplate,
	text: string | null,
	ledger: ShippedDigests,
	provenance: TemplateProvenance,
): TemplateVerdict {
	const at = { name, path: write.path };
	if (text === write.content) return { ...at, verdict: 'current' };
	const digest = text === null ? null : sha256Text(text);
	const later = laterWriterOf(name, digest, provenance);
	if (later !== null) return { ...at, verdict: 'newer', writer: later };
	if (digest === null) return { ...at, verdict: 'absent' };
	return { ...at, verdict: isShippedDigest(ledger, name, digest) ? 'shipped' : 'foreign' };
}

/**
 * Every template's verdict on this host (the `fs` seam: a gate's scratch root,
 * the refresh CLI's real one; the ledger is the SOURCE tree's — the release
 * being installed remembers what the earlier ones wrote).
 */
export function templateVerdicts(
	ctx: HostPlanCtx,
	fs: HostFs,
	ledger: ShippedDigests = readShippedDigests(ctx.source),
	provenance: TemplateProvenance = hostTemplateProvenance(ctx, fs),
): TemplateVerdict[] {
	return templateWrites(ctx).map((write, index) =>
		verdictOfTemplate(
			write,
			UNIT_TEMPLATES[index] as UnitTemplate,
			fs.readText(write.path),
			ledger,
			provenance,
		),
	);
}

/**
 * The refusal sentence for templates no release up to this one shipped (host_units
 * and the refresh share it). It may also be a LATER release's render written before
 * the host recorded template writers (RCY-208): never "just remove it" — a template
 * is shared, and another instance may run it.
 */
export function foreignTemplateSentence(paths: readonly string[]): string {
	return `${paths.join(', ')} already exist(s) with other content than any release shipped up to this one — another installer's, an edited copy, or the render of a LATER release than this one; the installer never overwrites it. If another instance on this host runs a later release, update this instance to it first; otherwise compare it with deploy/systemd/ and remove it only if no instance on this host runs it`;
}

/**
 * The refusal sentence for a LATER release's templates (RCY-208): this instance is
 * the one behind — update it, never remove what the newer instances run.
 */
export function newerTemplateSentence(
	newer: readonly TemplateVerdict[],
	ctx: HostPlanCtx,
	downgradeRefused: readonly SiblingBlocker[] | null = null,
): string {
	const which = newer
		.map((v) => `${v.path} (${v.writer === undefined ? 'a later release' : writerName(v.writer)})`)
		.join(', ');
	const back =
		downgradeRefused === null
			? `Only to take the host's templates back to this release on purpose (no other instance on this host runs a later one): the same re-render with ${ALLOW_DOWNGRADE_FLAG}`
			: `${ALLOW_DOWNGRADE_FLAG} cannot take them back: ${downgradeRefused.map((b) => `${b.instance} (${b.reason})`).join('; ')}`;
	return `this instance runs an older release (${writerName(stagedProvenance(ctx.source))}) than the host's templates: ${which} — written by a later release (${TEMPLATE_PROVENANCE_PATH}). Update this instance to that release (or a later one) first — its Maintenance panel — then re-render it from that release's archive: ${unitsRefreshClause(ctx.paths.instance)}. Never remove a template: the other instances on this host run it. ${back}. Nothing was written`;
}

/**
 * A DELIBERATE DOWNGRADE (review A #10, `--allow-downgrade`): the later writer's
 * templates go back to this release's render only when no OTHER instance on the
 * host runs a release later than this one (it runs those templates), nor one whose
 * release record root cannot read (`.release` in its bin dir, runtime.ts — a
 * hand-installed instance has none: its release is unknown, never guessed).
 */
function downgradeBlockers(ctx: HostPlanCtx, fs: HostFs): SiblingBlocker[] {
	const staged = stagedProvenance(ctx.source);
	return otherEntries(fs, ctx.paths).flatMap((entry) => {
		const binDir = instancePaths({ ...ctx.answers, instance: entry.instance }, '').binDir;
		const runs = readProvenanceRecord(fs, binDir);
		if (runs === null || runs === 'unreadable') {
			const reason = `it has no release record root can read (${provenancePath(binDir)})`;
			return [{ instance: entry.instance, reason }];
		}
		if (!isLaterWriter(runs, staged)) return [];
		return [{ instance: entry.instance, reason: `it runs a later release (${writerName(runs)})` }];
	});
}

/**
 * With `--allow-downgrade` and no blocker, a `newer` template is this render's to
 * write again — `absent` when gone, else counted with the upgrades (`shipped`) —
 * then judged by the sibling law and re-recorded like any other write.
 */
function downgradedVerdicts(
	ctx: HostPlanCtx,
	fs: HostFs,
	verdicts: TemplateVerdict[],
	allowDowngrade: boolean,
): TemplateVerdict[] {
	if (!allowDowngrade || !verdicts.some((v) => v.verdict === 'newer')) return verdicts;
	if (downgradeBlockers(ctx, fs).length > 0) return verdicts;
	return verdicts.map((v) =>
		v.verdict !== 'newer'
			? v
			: { name: v.name, path: v.path, verdict: fs.exists(v.path) ? 'shipped' : 'absent' },
	);
}

/** Why another instance on this host is not ready for this release's shared templates. */
export interface SiblingBlocker {
	readonly instance: string;
	readonly reason: string;
	/** That instance's own root re-render command (absent when its record cannot be read). */
	readonly refresh?: string;
	/**
	 * What brings it to this release's render, as a sentence: the command alone
	 * when its tree IS this release; `update … first, then …` when its tree is an
	 * earlier release (the verb refuses an archive of another release than the
	 * instance runs, and an earlier release renders ITS OWN drop-ins, which never
	 * byte-equal this render).
	 */
	readonly remedy?: string;
}

/** What a sibling's TREE is, judged for the remedy (siblingTreeVerdict). */
export type SiblingTreeVerdict =
	/** Both build stamps read and equal: the same source, the same render. */
	| 'same_release'
	/** Both build stamps read and differ: another release. */
	| 'other_release'
	/** A stamp missing or unexpanded (a checkout, no tree at all): the trees cannot be compared. */
	| 'unknown';

/** This tree's build sha (build_info.txt), or null on a checkout / a tree without the stamp. */
function sourceBuildSha(source: string): string | null {
	try {
		return parseBuildInfo(readFileSync(join(source, BUILD_INFO_PATH), 'utf8')).sha;
	} catch {
		return null;
	}
}

/** Bytes a build_info.txt can honestly hold — a larger file is no stamp. */
const BUILD_INFO_MAX_BYTES = 4096;

/**
 * An instance tree's build stamp, as root reads it (RCX-244): the service user
 * owns that file, so it is read through the bounded no-follow door — a FIFO, a
 * /dev/zero link or a huge file is "no stamp", never a hang.
 */
export function instanceBuildInfo(fs: HostFs, tree: string): ReturnType<typeof parseBuildInfo> {
	return parseBuildInfo(
		fs.readUntrustedText(`${tree}/${BUILD_INFO_PATH}`, BUILD_INFO_MAX_BYTES) ?? '',
	);
}

/**
 * Judge another instance's tree (through the host fs — a scratch root in a
 * gate) against this source tree: is it the SAME SOURCE (the archive's commit sha in build_info.txt — the one
 * per-source identity both a release and a dev-channel build carry; a checkout
 * holds the placeholder and compares with nothing).
 */
export function siblingTreeVerdict(fs: HostFs, tree: string, source: string): SiblingTreeVerdict {
	const sibling = instanceBuildInfo(fs, tree).sha;
	const ours = sourceBuildSha(source);
	if (sibling === null || ours === null) return 'unknown';
	return sibling === ours ? 'same_release' : 'other_release';
}

/** The remedy sentence for a stale sibling, by its tree's verdict. */
function siblingRemedy(verdict: SiblingTreeVerdict, tree: string, refresh: string): string {
	switch (verdict) {
		case 'same_release':
			return `re-render it as root: ${refresh}`;
		case 'unknown':
			return `make sure ${tree} runs this release (its build cannot be compared with this tree's: no build stamp), then re-render it as root: ${refresh}`;
		case 'other_release':
			return `its tree ${tree} is another release's build (an earlier release renders its own drop-ins, never this release's) — update that instance to this release first (its Maintenance panel), then re-render it as root: ${refresh}`;
	}
}

/**
 * THE SIBLING LAW (see the header). Every OTHER registered instance that uses
 * the templates (`templates: true`) is rendered from its own frozen record
 * (instance_record.ts — the same derivation its refresh uses) and is READY when
 * each of its drop-ins and its manifest is byte-equal on disk. Not ready: a
 * stale or absent instance file (an earlier release's drop-in, a pre-C32 one
 * without `ReadWritePaths=`), or a record that cannot be read (fail closed —
 * nothing is known about its drop-ins; a reader that THROWS on a corrupt file
 * is caught HERE, so the refreshing instance's own files are still rewritten
 * and the sibling is named, never the exception's text). Each blocker carries
 * that instance's own re-render command AND the remedy that makes it apply:
 * the command alone when its tree is this release; an update of that instance
 * first when its tree is an earlier one (the verb refuses an archive of another
 * release, and its own refresh renders ITS release's drop-ins). Running the remedies
 * judges the others in turn, so the LAST instance brought to this release
 * upgrades the template.
 */
export function siblingUnitsBlockers(
	ctx: HostPlanCtx,
	fs: HostFs,
	readRecord: RecordReader = readRecordVia(fs),
): SiblingBlocker[] {
	const blockers: SiblingBlocker[] = [];
	for (const entry of otherEntries(fs, ctx.paths)) {
		if (!entry.templates) continue;
		const blocker = siblingBlocker(entry, ctx, fs, readRecord);
		if (blocker !== null) blockers.push(blocker);
	}
	return blockers;
}

/**
 * ONE sibling's judgment: null = ready (its instance files are this release's
 * render). No install record + the hand-install stamp: an instance
 * manual_install.md built, judged by its bytes (manual_sibling.ts, RCD-34).
 */
function siblingBlocker(
	entry: InstanceEntry,
	ctx: HostPlanCtx,
	fs: HostFs,
	readRecord: RecordReader,
): SiblingBlocker | null {
	const instance = entry.instance;
	// Classified BEFORE the render, so the blocker's reason is this module's own
	// sentence (never an exception's text): no record, or no measured facts.
	const record = readRecordOrNull(readRecord, instance);
	if (record === null && isManualSibling(fs, instance)) {
		return manualSiblingBlocker(entry, ctx, fs);
	}
	const unjudgeable = recordBlocker(instance, record);
	if (unjudgeable !== null) return unjudgeable;
	const sibling = recordedSiblingContext(instance, { fs, readRecord, source: ctx.source });
	const stale = dropinWrites(sibling)
		.filter((write) => fs.readText(write.path) !== write.content)
		.map((write) => write.path.slice(SYSTEMD_DIR.length + 1));
	if (stale.length === 0) return null;
	const refresh = unitsRefreshCommand(sibling.paths);
	return {
		instance,
		reason: `its units are not this release's render (${stale.join(', ')})`,
		refresh,
		remedy: siblingRemedy(
			siblingTreeVerdict(fs, sibling.paths.tree, ctx.source),
			sibling.paths.tree,
			unitsRefreshClause(instance),
		),
	};
}

/** A record the render cannot use (none, or no measured facts): the blocker; null = usable. */
function recordBlocker(instance: string, record: ReturnType<RecordReader>): SiblingBlocker | null {
	if (record === null) {
		return {
			instance,
			reason: `its install record cannot be read (/var/lib/dedalo-install/${instance}/) — finish or abort that install first (its own units refresh reads that record)`,
		};
	}
	const facts = record.state?.preflight.host?.facts;
	if (facts !== undefined && facts.os !== null) return null;
	return {
		instance,
		reason: `its install record holds no measured host facts (the System check never ran to completion) — finish or abort that install first`,
	};
}

/**
 * A sibling's record through ANY reader: the CLI's (host_executor.ts
 * readHostRecord — THROWS `install.state_conflict` on a corrupt or other-schema
 * file) and the gate's alike. Unreadable is "no record" here: a sibling check
 * fails closed on that sibling, never out of the refreshing instance's own
 * refresh (its drop-ins would stay un-rendered and the engine unbootable).
 */
function readRecordOrNull(readRecord: RecordReader, instance: string): ReturnType<RecordReader> {
	try {
		return readRecord(instance);
	} catch {
		return null;
	}
}

/** What host_units / the refresh do with each template: write it, keep it (deferred), or refuse (foreign / newer). */
export interface TemplateUpgradeDecision {
	readonly verdicts: TemplateVerdict[];
	/** Templates no release up to this one shipped: the caller refuses, nothing is written. */
	readonly foreign: TemplateVerdict[];
	/** A LATER release's templates: templateUpgradeDecision refuses ("update it first"). */
	readonly newer: TemplateVerdict[];
	/** Templates written now: absent and shipped ones the sibling law lets through. */
	readonly write: TemplateVerdict[];
	/**
	 * Templates NOT written — `blockers` are not ready: shipped ones KEPT at the
	 * earlier render, absent ones a blocker holds a drop-in of (never written under it).
	 */
	readonly deferred: TemplateVerdict[];
	readonly blockers: SiblingBlocker[];
}

/** Does `instance` hold a drop-in of `template` (would it run the template's render)? */
function holdsDropin(fs: HostFs, template: UnitTemplate, instance: string): boolean {
	return fs.exists(dropinPath(template, instance));
}

/** The write / defer split under the sibling law's blockers. */
function splitBySiblings(
	absent: TemplateVerdict[],
	shipped: TemplateVerdict[],
	blockers: SiblingBlocker[],
	fs: HostFs,
): Pick<TemplateUpgradeDecision, 'write' | 'deferred'> {
	if (blockers.length === 0) return { write: [...absent, ...shipped], deferred: [] };
	const held = (v: TemplateVerdict) => blockers.some((b) => holdsDropin(fs, v.name, b.instance));
	return {
		write: absent.filter((v) => !held(v)),
		deferred: [...shipped, ...absent.filter(held)],
	};
}

/**
 * Judge the templates and apply the sibling law, never refusing (the verify reads
 * it too). The sibling check runs when a template is to be WRITTEN — upgraded or
 * absent — and none refuses: a host whose templates are all current reads no
 * other instance's record.
 */
function judgeTemplates(
	ctx: HostPlanCtx,
	fs: HostFs,
	readRecord: RecordReader,
	ledger?: ShippedDigests,
	allowDowngrade = false,
): TemplateUpgradeDecision {
	const verdicts = downgradedVerdicts(ctx, fs, templateVerdicts(ctx, fs, ledger), allowDowngrade);
	const of = (kind: TemplateVerdict['verdict']) => verdicts.filter((v) => v.verdict === kind);
	const [foreign, newer, absent, shipped] = [
		of('foreign'),
		of('newer'),
		of('absent'),
		of('shipped'),
	];
	const none = { write: [], deferred: [], blockers: [] };
	if (foreign.length > 0 || newer.length > 0) return { verdicts, foreign, newer, ...none };
	const toWrite = absent.length + shipped.length;
	const blockers = toWrite === 0 ? [] : siblingUnitsBlockers(ctx, fs, readRecord);
	return { verdicts, foreign, newer, blockers, ...splitBySiblings(absent, shipped, blockers, fs) };
}

/**
 * Judge the templates and decide the upgrade by the sibling law. A LATER release's
 * template REFUSES here, before any write (RCY-208 — every caller writes nothing
 * on it) unless `allowDowngrade` (the verb's --allow-downgrade) and no other
 * instance runs a later release (downgradeBlockers); a foreign one is the
 * caller's refusal (its sentence names its own scope).
 */
export function templateUpgradeDecision(
	ctx: HostPlanCtx,
	fs: HostFs,
	readRecord: RecordReader = readRecordVia(fs),
	ledger?: ShippedDigests,
	allowDowngrade = false,
): TemplateUpgradeDecision {
	const decision = judgeTemplates(ctx, fs, readRecord, ledger, allowDowngrade);
	if (decision.newer.length > 0) {
		const refused = allowDowngrade ? downgradeBlockers(ctx, fs) : null;
		hostRefuse('install.state_conflict', newerTemplateSentence(decision.newer, ctx, refused));
	}
	return decision;
}

/** The deferred templates, named: shipped ones KEPT, absent ones NOT WRITTEN. */
function deferredNames(decision: TemplateUpgradeDecision): string {
	const named = (kind: TemplateVerdict['verdict']) =>
		decision.deferred.filter((v) => v.verdict === kind).map((v) => v.name);
	const kept = named('shipped');
	const held = named('absent');
	return [
		kept.length === 0
			? ''
			: `${kept.length} template(s) of an earlier release KEPT (${kept.join(', ')})`,
		held.length === 0 ? '' : `${held.length} absent template(s) NOT WRITTEN (${held.join(', ')})`,
	]
		.filter((part) => part !== '')
		.join(' and ');
}

/** The sentence a deferred upgrade is reported with (host_units' line and the refresh's `next`). */
export function deferredTemplateSentence(
	decision: TemplateUpgradeDecision,
	ctx: HostPlanCtx,
): string {
	const who = decision.blockers
		.map((b) => `${b.instance}: ${b.reason}${b.remedy === undefined ? '' : ` — ${b.remedy}`}`)
		.join('; ');
	return `${deferredNames(decision)}: a shared template is written or upgraded only once every instance on this host that runs it runs this release's drop-ins, and these do not — ${who}. The last instance brought to this release upgrades the template; then re-render this one: ${unitsRefreshClause(ctx.paths.instance)}`;
}

/**
 * RECORD WHO WROTE THE TEMPLATES (RCY-208) — after the decision's writes: each
 * template written, and each CURRENT one the record does not describe yet (a
 * host whose templates predate the record — never one a later writer's entry
 * names: equal bytes, and the later writer stays the newest).
 */
export function recordTemplateWrites(
	ctx: HostPlanCtx,
	fs: HostFs,
	decision: TemplateUpgradeDecision,
): void {
	const writers = readTemplateWriters(fs);
	const contents = new Map(templateWrites(ctx).map((write) => [write.path, write.content]));
	const digestOf = (v: TemplateVerdict) => sha256Text(contents.get(v.path) ?? '');
	const undescribed = decision.verdicts.filter(
		(v) => v.verdict === 'current' && writers[v.name]?.digest !== digestOf(v),
	);
	recordTemplateWriters(
		fs,
		[...decision.write, ...undescribed].map((v) => ({ name: v.name, digest: digestOf(v) })),
		stagedProvenance(ctx.source),
	);
}

/** The step's decision; a template present with bytes no release shipped is someone else's: refused, never overwritten. */
function decideTemplates(ctx: HostCtx): TemplateUpgradeDecision {
	const decision = templateUpgradeDecision(ctx, ctx.fs);
	if (decision.foreign.length > 0) {
		hostRefuse(
			'install.state_conflict',
			foreignTemplateSentence(decision.foreign.map((v) => v.path)),
		);
	}
	return decision;
}

/**
 * The verify's template checks: current, or a render the sibling law keeps
 * (deferred); a foreign one, or a LATER release's, is drift — judged without
 * refusing (a verify reports, it never throws).
 */
function templateChecks(ctx: HostCtx): [boolean, string][] {
	const decision = judgeTemplates(ctx, ctx.fs, readRecordVia(ctx.fs));
	const deferred = new Set(decision.deferred.map((v) => v.path));
	return templateWrites(ctx).map((write): [boolean, string] => [
		ctx.fs.readText(write.path) === write.content || deferred.has(write.path),
		`${write.path} differs from its render`,
	]);
}

/**
 * Remove the templates when no other instance still uses them — decided by the
 * REGISTRY's refcount, not by who wrote them: the instance that wrote them may
 * have been aborted first, and the last user must still clean them up. Only a
 * template byte-equal to this release's render goes (an installer's own file,
 * whichever instance wrote it); another byte content is someone else's.
 */
async function removeTemplates(ctx: HostCtx): Promise<string> {
	return withHostTemplateLock(ctx, async () => removeUnusedTemplates(ctx));
}

/** removeTemplates' body, under the host-wide template lock. */
function removeUnusedTemplates(ctx: HostCtx): string {
	if (otherEntries(ctx.fs, ctx.paths).some((entry) => entry.templates)) {
		return 'templates kept (another instance uses them)';
	}
	const ours = templateWrites(ctx).filter((write) => ctx.fs.readText(write.path) === write.content);
	for (const write of ours) ctx.fs.remove(write.path);
	forgetTemplateWriters(
		ctx.fs,
		ours.map((write) => write.path.slice(SYSTEMD_DIR.length + 1)),
	);
	if (ours.length === 0) return 'no installer template left to remove';
	return `${ours.length} template(s) removed (no instance uses them)`;
}

/**
 * Hold the host-wide template lock (release_provenance.ts) around `work`: waits
 * for a live holder (at most TEMPLATE_LOCK_WAIT_MS — an install's step), reclaims
 * a dead one.
 */
const TEMPLATE_LOCK_WAIT_MS = 300_000;
async function withHostTemplateLock<T>(ctx: HostCtx, work: () => Promise<T>): Promise<T> {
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

export const host_units: HostStepDefinition = {
	id: 'host_units',
	privilege: 'root',
	kind: 'action',
	needs: [],
	label: (plan) =>
		`systemd units: dedalo-ts@${String(plan.answers.instance)} and its backup/watchdog templates`,
	commands: unitCommands,
	verify: async (ctx) =>
		verdictOf(
			[
				// A template kept at an earlier shipped render under the sibling law is
				// what the run meant: judged again here (read-only), it is not drift.
				...templateChecks(ctx),
				...dropinWrites(ctx).map((write): [boolean, string] => [
					ctx.fs.readText(write.path) === write.content,
					`${write.path} differs from its render`,
				]),
				[
					await probeOk(ctx, probe(ctx, 'systemctl', ['is-enabled', serverUnit(ctx)], 'enabled')),
					`${serverUnit(ctx)} is not enabled`,
				],
			],
			`${UNIT_TEMPLATES.length} templates, the drop-ins, ${serverUnit(ctx)} enabled`,
		),
	run: async (ctx) => {
		// An earlier release's template is upgraded by the same write (C33) — unless
		// a sibling instance is not ready for it (the sibling law: kept, said); a
		// foreign one refuses the step.
		// The judgement, the writes, the record and the registry flag are ONE host-wide
		// critical section (review A #18, release_provenance.ts TEMPLATE_LOCK_DIR).
		const decision = await withHostTemplateLock(ctx, async () => {
			const judged = decideTemplates(ctx);
			await executeCommands(unitCommandsFor(ctx, judged), ctx);
			recordTemplateWrites(ctx, ctx.fs, judged);
			updateEntry(ctx.fs, ctx.paths, { templates: true });
			return judged;
		});
		const upgraded = decision.write.filter((v) => v.verdict === 'shipped');
		const notes = [
			upgraded.length === 0
				? ''
				: `; ${upgraded.length} template(s) of an earlier release upgraded to this one (${upgraded.map((v) => v.name).join(', ')} — the other instances on this host run it at their next restart)`,
			decision.deferred.length === 0 ? '' : `; ${deferredTemplateSentence(decision, ctx)}`,
		];
		return ran(`${serverUnit(ctx)} enabled (not started yet)${notes.join('')}`);
	},
	intent: (ctx) => {
		for (const write of templateWrites(ctx))
			if (!ctx.fs.exists(write.path)) remember(ctx.created.units, write.path);
		for (const write of dropinWrites(ctx)) remember(ctx.created.dropins, write.path);
		remember(ctx.created.enabled, serverUnit(ctx));
	},
	undo: async (ctx) => {
		const i = ctx.paths.instance;
		await executeCommands(
			[
				exec(
					ctx,
					'systemctl',
					[
						'disable',
						'--now',
						serverUnit(ctx),
						`dedalo-ts-watchdog@${i}.timer`,
						`dedalo-backup@${i}.timer`,
					],
					'stop and disable the instance units',
					{ okExit: [0, 1, 5] },
				),
			],
			ctx,
		);
		for (const path of ctx.created.dropins) {
			ctx.fs.remove(path);
			ctx.fs.rmdirIfEmpty(path.slice(0, path.lastIndexOf('/')));
		}
		updateEntry(ctx.fs, ctx.paths, { templates: false });
		const templates = await removeTemplates(ctx);
		await executeCommands([systemctl(ctx, 'daemon-reload', [], 'reload systemd')], ctx);
		return `units disabled, drop-ins removed; ${templates}`;
	},
};
