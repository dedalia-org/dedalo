/**
 * media_control widget — the media-protection dashboard and mode switch.
 *
 * ENGINE-NATIVE since 2026-07-12 (closes audit MEDIA-01 / DECISION 1 option B). It was a
 * reporting shell that hardcoded its own answers and refused `set_media_access_mode` as
 * "run it from the PHP maintenance dashboard" — which no longer exists. Now every field
 * is resolved from `core/media/protection.ts`, the module that actually owns the mode,
 * the auth markers and the generated web-server rules.
 *
 * The mode switch is ROOT-ONLY: it writes the runtime override to ts_state.json,
 * regenerates BOTH rule files with the EXPLICIT new mode, and re-lays the auth markers so
 * users who are already logged in keep media access without re-authenticating.
 *
 * WHAT THE WEB SERVER SERVES (RCZ-029). On an installer instance neither web server reads
 * the engine's rule files: nginx (RCX-087) and Apache (RCX-245, E4) both include a
 * ROOT-OWNED COPY, and a mode change reaches the gate only when root refreshes that copy.
 * So the widget reports BOTH copies (`rules.<server>.served_copy`), and the success
 * message names the refresh while a copy is behind — never "applies immediately". A host
 * with no installer record (the single-unit set) includes root's copy too, but the engine
 * cannot see it, so the message always names the refresh (RDA-876). Only an old hand-written
 * site reads the engine's files directly. Definition of the subsystem: engineering/MEDIA_PROTECTION.md.
 */

import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { readEnv } from '../../../config/env.ts';
import { unitsRefreshClause, unitsRefreshCommand } from '../../../config/units_refresh_command.ts';
import { MANUAL_STAMP, parseWritableRootsManifest } from '../../install/writable_roots.ts';
// TYPE-only: the module itself stays a dynamic import (the widget is loaded on a
// request path and protection.ts pulls the rule generators in with it).
import type { MediaAccessMode } from '../../media/protection.ts';
import type { ServedApacheRulesState, ServedRulesState } from '../../media/served_rule_copies.ts';
import type { Principal } from '../../security/permissions.ts';
import { isProductImage } from '../../update/channel.ts';
import { requireDoorSuperuser } from '../../update/door_class.ts';
import { failAction, refuseAction, type WidgetModule, type WidgetResponse } from './support.ts';

/** One web server's root-owned copy, as the widget judges it (both servers, one shape). */
export type ServedCopyView =
	| { readonly kind: 'none' }
	| {
			readonly kind: 'checked';
			readonly instance: string;
			readonly stale: boolean;
			readonly paths: readonly string[];
			/** Installed from the by-hand page: no install record, so the refresh verb refuses it (RDA-1047). */
			readonly byHand?: boolean;
	  };

/** The copies each web server serves on an installer instance. */
export interface ServedCopies {
	readonly nginx: ServedCopyView;
	readonly apache: ServedCopyView;
}

/** nginx's two copies (server block + http{} map) as one view (RCX-087). */
export function nginxCopyView(served: ServedRulesState): ServedCopyView {
	if (served.kind === 'none') return { kind: 'none' };
	return {
		kind: 'checked',
		instance: served.instance,
		stale: served.stale,
		paths: [served.server.path, served.map.path],
	};
}

/** Apache's one copy as a view (RCX-245). */
export function apacheCopyView(served: ServedApacheRulesState): ServedCopyView {
	if (served.kind === 'none') return { kind: 'none' };
	return {
		kind: 'checked',
		instance: served.instance,
		stale: served.stale,
		paths: [served.conf.path],
	};
}

/** True when the writable-roots manifest at `path` was written from the by-hand page. */
async function manifestStampedByHand(
	path: string | undefined = readEnv('DEDALO_WRITABLE_ROOTS_MANIFEST'),
): Promise<boolean> {
	if (path === undefined || path.trim() === '') return false;
	return (await manifestStampAt(path)) === MANUAL_STAMP;
}

/** The stamp the manifest at `path` carries; null when it cannot be read or parsed. */
async function manifestStampAt(path: string): Promise<string | null> {
	try {
		const manifest = parseWritableRootsManifest(await readFile(path, 'utf8'));
		return typeof manifest === 'string' ? null : manifest.stamp;
	} catch {
		// swallow:probe an unreadable manifest names no instance either: no copy is judged, nothing is offered
		return null;
	}
}

/** Both copies, judged now (a mode change reads them AFTER it wrote the engine's rules). */
async function readServedCopies(): Promise<ServedCopies> {
	const { manifestInstance, servedApacheRulesState, servedRulesState } = await import(
		'../../media/served_rule_copies.ts'
	);
	const instance = manifestInstance();
	const byHand = await manifestStampedByHand();
	return {
		nginx: withOrigin(nginxCopyView(servedRulesState(instance)), byHand),
		apache: withOrigin(apacheCopyView(servedApacheRulesState(instance)), byHand),
	};
}

function withOrigin(view: ServedCopyView, byHand: boolean): ServedCopyView {
	return view.kind === 'none' ? view : { ...view, byHand };
}

/**
 * A hand install's refresh, in words: the verb reads an install record it does not have and
 * refuses it, and its paths are the operator's own — so the manual's command is named, not built.
 */
const BY_HAND_REFRESH =
	"run dedalo-media-rules.sh as the manual prints it ('Production' > 'Changing the media access mode') — this instance was installed by hand, the installer's refresh command does not work on it";

/**
 * The served copy for the widget: `none` (no installer copy), or its verdict and —
 * when stale — what root runs to copy the rules again (RCX-087, RCZ-029): the ONE
 * command, or on a hand install the manual's, named.
 */
export function servedCopyPayload(view: ServedCopyView): Record<string, unknown> {
	if (view.kind === 'none') return { kind: 'none' };
	return {
		kind: 'checked',
		up_to_date: !view.stale,
		paths: [...view.paths],
		...(view.stale
			? { refresh_command: view.byHand ? BY_HAND_REFRESH : unitsRefreshCommand(view.instance) }
			: {}),
	};
}

/**
 * A marker folder's files, bounded (RDA-1233): `pub/` holds one per published record.
 * null = missing or unlistable, never 0; `capped` = that many or more.
 */
type MarkerCount = { count: number | null; capped: boolean };

/** The marker store as the panel shows it: where it is and how many markers each folder holds. */
function markersPayload(
	basePath: string | null,
	countFiles: (dir: string) => { count: number; capped: boolean } | string,
): Record<string, unknown> {
	const count = (folder: string): MarkerCount => {
		const counted = basePath === null ? 'no store' : countFiles(join(basePath, folder));
		return typeof counted === 'string' ? { count: null, capped: false } : counted;
	};
	const pub = count('pub');
	const auth = count('auth');
	return {
		base_path: basePath,
		base_exists: basePath !== null && existsSync(basePath),
		pub_count: pub.count,
		pub_count_capped: pub.capped,
		auth_count: auth.count,
		auth_count_capped: auth.capped,
	};
}

/**
 * COVERAGE-EXEMPT (coverage plan §5.1; reason registered in
 * engineering/crap_coverage_exempt.json): a field-by-field projection of
 * core/media/protection.ts, whose mode resolution, rule generation and marker
 * store are gated in the media-protection suite.
 *
 * THE ONE DECISION THIS EXEMPTION HIDES, named rather than denied:
 * `markersPayload` counts NULL — not 0 — when the folder is missing or cannot be
 * listed, and null-vs-0 is a USER-VISIBLE difference in the panel ("unknown"
 * versus "no markers"). This is not "no decisions"; it is one decision judged
 * not worth executing the whole projection for.
 */
async function mediaControlGetValue(
	_options: Record<string, unknown>,
	principal: Principal,
): Promise<WidgetResponse> {
	const protection = await import('../../media/protection.ts');

	const mediaPath = protection.mediaRoot();

	const markers = markersPayload(protection.markerStoreBase(), (dir) =>
		protection.countRegularFilesBounded(dir, protection.MARKER_COUNT_CAP),
	);

	// The generated rule files. `up_to_date` is a REAL answer now (a config-hash compare),
	// where the shell always reported null.
	const rules = protection.getRulesStatus();
	// What the web server ACTUALLY serves on an installer instance: root's copies —
	// nginx's (RCX-087) and Apache's (RCX-245, RCZ-029).
	const served = await readServedCopies();
	// The override AS STORED (RCZ-029 / Z5 RCZ-254): ts_state.json is hand-editable,
	// and a value the one grammar in protection.ts does not admit (a typo, `true`) is read
	// as the fail-closed 'publication'. The operator sees the raw value beside what is in
	// force, never only the reading — judged by that grammar, not a copy of it here.
	const storedOverride = protection.storedOverrideState();

	// NATIVE media-index status (the only source since the cutover retired the old-engine
	// socket). An unregistered store reports unreachable with the same envelope shape.
	const { getNativeMediaIndexOps } = await import('../../diffusion_bridge/diffusion_delete.ts');
	const nativeOps = getNativeMediaIndexOps();
	let engine: {
		reachable: boolean;
		media_index_enabled: boolean | null;
		media_path: string | null;
		pub_markers: number | null;
		pub_markers_capped: boolean;
		databases: string[];
		msg: string | null;
	};
	if (nativeOps !== null) {
		const status = await nativeOps.getStatus();
		engine = {
			reachable: true, // in-process: "the engine" is this server
			media_index_enabled: status.enabled,
			media_path: status.base,
			pub_markers: status.pub_markers,
			pub_markers_capped: status.pub_markers_capped,
			databases: status.databases,
			msg: status.enabled ? null : 'MEDIA_PATH is not configured (media index off)',
		};
	} else {
		engine = {
			reachable: false,
			media_index_enabled: null,
			media_path: null,
			pub_markers: null,
			pub_markers_capped: false,
			databases: [],
			msg: 'Native media index is not registered (boot registration failed — see server log)',
		};
	}

	return {
		data: {
			mode: protection.resolveMediaAccessMode(),
			mode_source: protection.resolveModeSource(),
			// WHICH LAYER decided, as a token rather than the prose above. Since the
			// default became fail-closed (2026-08-24) 'default' is a state an operator
			// must be able to act on: the mode is in force, nobody chose it, and on
			// nginx it is not actually applied until the includes are wired and reloaded.
			// The prose string is for reading; this is for the widget to branch on.
			mode_decided_by: protection.resolveMediaAccessModeDetail().source,
			custom_override: protection.getStateOverride(),
			...(storedOverride.valid ? {} : { custom_override_stored: storedOverride.raw }),
			config_mode: protection.getConfigFileMode(),
			// What "use the config file value" resolves to, and which layer decides it
			// ('env' | 'legacy' | 'default' — 'default' is UNCONFIGURED: nobody chose,
			// the fail-closed default applies). The widget labels the option from this,
			// never by re-deriving it from the raw keys (WC-2026-12-12-media-control-config-layer).
			config_layer: protection.resolveConfigLayerMode(),
			legacy_protect: protection.getLegacyProtectFlag(),
			cookie_name: protection.MEDIA_AUTH_COOKIE,
			// DERIVED from this install's quality catalog, never hardcoded: an install that
			// renamed a quality must see the folders its own rules actually allow.
			public_qualities: protection.getPublicQualities(),
			default_public_qualities: protection.getDefaultPublicQualities(),
			media_path: mediaPath,
			// The client reads `htaccess` (PHP shape). `rules` carries both artifacts —
			// the client ignores unknown keys, so this is additive.
			htaccess: rules.htaccess,
			rules: {
				apache: { ...rules.htaccess, served_copy: servedCopyPayload(served.apache) },
				nginx: {
					...rules.nginx,
					// A site with no installer copy: nginx reads its include at RELOAD, so
					// stale-on-disk rules keep serving until the operator reloads.
					reload_required: rules.nginx.exists && rules.nginx.up_to_date === false,
					served_copy: servedCopyPayload(served.nginx),
				},
			},
			markers,
			engine,
			is_root: principal.userId === -1,
		},
	};
}

/**
 * Change the media access mode (PHP media_control::set_media_access_mode). Root-only.
 * The engine's rules are written in the same request; what the web server serves follows
 * when root refreshes its copy (installer instances, see the header).
 *
 * The client posts one of `config | off | private | publication` (render_media_control.js
 * build_mode_selector): 'config' REMOVES the override and falls back to the .env value.
 */
/**
 * What an operator must DO after a mode change, in the order they must do it.
 *
 * Extracted from the action rather than inlined: the action already carries the whole
 * permission/validation/persist/write-rules chain, and every note added a branch to the
 * one function in this widget that can least afford another (the complexity ratchet
 * refuses a raised number, correctly — this is the split it asks for).
 */
export function accessModeNotes(
	effective: 'private' | 'publication' | false,
	status: {
		nginx: { exists: boolean };
		nginx_map: { exists: boolean; up_to_date: boolean | null };
	},
	served: ServedCopies,
	inDockerStack: boolean = isProductImage(),
): string[] {
	const notes: string[] = [];
	if (effective !== false) {
		notes.push(
			'Live sessions were re-keyed; anyone without a media auth cookie receives one on their next request.',
		);
	}
	if (effective === 'publication') {
		notes.push("If this instance has existing publications, run 'Rebuild media index' once.");
	}
	const installer = served.nginx.kind === 'checked' || served.apache.kind === 'checked';
	if (installer) notes.push(...servedCopyNotes(served));
	else notes.push(...(inDockerStack ? DOCKER_NOTES : directRuleNotes(status)));
	return notes;
}

/**
 * The full Docker stack: the nginx container copies the rules and reloads by itself when
 * they change (deploy/dedalo-media-rules.sh --container) — nothing to run, one line to check.
 */
const DOCKER_NOTES: readonly string[] = [
	'Docker: the nginx container picks the new rules up by itself, within seconds. To check: `docker compose logs nginx` ends with "nginx reloaded with the current media rules"; a refused copy is named there, and nginx then keeps the previous rules.',
];

/**
 * An INSTALLER instance (RCZ-029): each web server serves root's copy, so the change
 * reaches the gate only when root refreshes it — named per stale copy, with the one
 * command; nothing here says "reload" or "immediately", neither of which applies it.
 */
function servedCopyNotes(served: ServedCopies): string[] {
	const notes: string[] = [];
	for (const [server, view] of [
		['nginx', served.nginx],
		['Apache', served.apache],
	] as const) {
		if (view.kind !== 'checked' || !view.stale) continue;
		notes.push(
			`${server}: STILL SERVING THE PREVIOUS MODE — it serves root's copy of the rules, which is now behind. Refresh it as root: ${view.byHand ? BY_HAND_REFRESH : unitsRefreshClause(view.instance)}`,
		);
	}
	return notes;
}

/**
 * A native host the engine has NO copy record of (the single-unit set): its shipped sites include
 * root's copy, so the refresh comes first — a reload alone reads the PREVIOUS rules again and
 * succeeds, with the media still open after 'off' (RDA-876). Only a site written to read the
 * engine's own files is served by a reload (nginx) or by the next request (.htaccess).
 */
function directRuleNotes(status: {
	nginx: { exists: boolean };
	nginx_map: { exists: boolean; up_to_date: boolean | null };
}): string[] {
	const notes: string[] = [];
	if (status.nginx.exists) {
		notes.push(
			"THE WEB SERVER MAY STILL SERVE THE PREVIOUS MODE. A site that includes root's copy of the media rules (the shipped nginx and Apache sites do) needs that copy rendered again, as root, with dedalo-media-rules.sh --require-source --reload; a reload alone applies nothing. The full command: manual, 'Production' > 'Changing the media access mode'.",
			"Only a site that reads the engine's own files in the media directory applies the change without it: nginx at its next reload (nginx -t && nginx -s reload), Apache with AllowOverride on the next request.",
		);
	}
	// The map is not cosmetic staleness: the server block references variables only a
	// current map defines, so an out-of-date map makes `nginx -t` FAIL outright. An
	// operator who reloads without re-including it loses the gate, not a header.
	if (status.nginx_map.exists && status.nginx_map.up_to_date === false) {
		notes.push(
			"nginx: the http{} map file was REGENERATED — it must be refreshed with the rules (root's copy renders both), or nginx will refuse to start (unknown $dedalo_svg_csp).",
		);
	}
	return notes;
}

/** The four tokens the widget accepts; `config` means "clear the override". */
type MediaAccessToken = 'config' | 'off' | 'private' | 'publication';

/**
 * EVERY REFUSAL A MODE CHANGE CAN CARRY, before anything is written. Split out of
 * mediaControlSetAccessMode (2026-09-21) because that function crossed the
 * complexity ratchet's cap for this file; the guards are one phase and they
 * answer one question — may this change proceed, and with which token.
 *
 * Each `refuseAction`/`throw` below returns `never`, so a caller that gets a
 * value back has passed all four.
 */
async function assertAccessModeChangeAllowed(
	options: Record<string, unknown>,
	principal: Principal,
): Promise<MediaAccessToken> {
	// GATE: ROOT, not merely global-admin: a profile-admin who can set the mode to 'off'
	// opens the entire media tree to the world. The DOOR is declared superuser_state
	// (door_class.ts — the rendered table says so, RCY-399) and enterDoor refuses first;
	// this is the handler's defence in depth, in the one form the census admits.
	requireDoorSuperuser('media_control.set_media_access_mode', principal);

	const value = options.value;
	if (value !== 'config' && value !== 'off' && value !== 'private' && value !== 'publication') {
		refuseAction('Error. Invalid value. Allowed: config | off | private | publication');
	}

	const { isStateWritable } = await import('../../resolve/server_state.ts');
	if (!isStateWritable()) {
		refuseAction('Error. Request failed. The TS state file is not writable');
	}

	const protection = await import('../../media/protection.ts');
	if (protection.mediaRoot() === null && value !== 'off' && value !== 'config') {
		refuseAction(
			'Error. Request failed. MEDIA_PATH is not configured — there is no media root to write the gate into',
		);
	}

	return value;
}

/**
 * The RULE-FILE half of a mode change, and the two ways it can go wrong. Split
 * out for the same reason as the guards above; the comments that were load-bearing
 * at the call site travel WITH the code they explain.
 */
async function writeModeRuleFiles(effective: MediaAccessMode): Promise<void> {
	const protection = await import('../../media/protection.ts');

	// Regenerate BOTH rule files with the EXPLICIT mode.
	//
	// (!) The explicit argument is LOAD-BEARING. The .env layer of the mode lives in
	// `config`, a frozen module-level const evaluated once at import — in a Bun process
	// that lives for weeks. Anything that re-derives the mode from a cached layer here
	// risks writing rules for the OLD mode while reporting success; if the old mode was
	// 'off', protection never actually turns on and the operator believes it did.
	//
	// (!) 'off' WRITES the hardening-only template — it must never unlink the files. The
	// media root is full of user-uploaded files, and an .htaccess-less media dir is one
	// where Apache will happily execute an uploaded .php (SEC-088).
	//
	// (!) The RETURN VALUE is load-bearing too, since 2026-09-06: writeRuleFiles no
	// longer throws when the media tree is ABSENT (an unmounted volume — the web server
	// serves nothing from it, so there is nothing to fail loud about and login must not
	// break). It answers `false` instead. Ignoring that answer would make this widget
	// report "mode applied" over a gate that was never written, and the operator would
	// discover it when the volume came back carrying the PREVIOUS mode's rules.
	let written: boolean;
	try {
		written = protection.writeRuleFiles(effective === false ? 'off' : effective);
	} catch (error) {
		// The mode IS saved, but the gate on disk still carries the old rules. Surface the
		// mismatch rather than rolling back — a rollback would leave rules for a mode the
		// state no longer claims.
		console.error('[media_protection] rule-file write failed after a mode change:', error);
		failAction(
			'Error. The mode was saved, but the media rule files could not be written, so the ' +
				'gate on disk still enforces the PREVIOUS mode. Check write permissions on the ' +
				'media root, then re-apply.',
			{ cause: error },
		);
	}

	// A root that is UNSET is not this failure: the widget refused that above for every
	// value that needs a gate, and 'off'/'config' on an install with no MEDIA_PATH have
	// nothing to write by definition.
	if (written === false && protection.mediaRoot() !== null) {
		failAction(
			'Error. The mode was saved, but the media rule files were NOT written: the media ' +
				'root is not reachable (an unmounted volume, a dropped share, or MEDIA_PATH ' +
				'pointing at a path that does not exist). Nothing is served from it while it is ' +
				'gone — but re-apply the mode once it is back, or the gate will carry the ' +
				'PREVIOUS rules. See the server log for the exact path.',
		);
	}
}

async function mediaControlSetAccessMode(
	options: Record<string, unknown>,
	principal: Principal,
): Promise<WidgetResponse> {
	const value = await assertAccessModeChangeAllowed(options, principal);

	const { setServerState } = await import('../../resolve/server_state.ts');
	const protection = await import('../../media/protection.ts');

	// UI token → stored override. 'config' clears it (null = "no override").
	const override = value === 'config' ? null : value === 'off' ? false : value;
	setServerState({ media_access_mode: override });

	// The EFFECTIVE mode after the change. resolveMediaAccessMode() would also be correct
	// here (getServerState re-reads the file on every call), but the mode is resolved and
	// threaded EXPLICITLY on purpose — see writeModeRuleFiles().
	const effective = override !== null ? override : protection.resolveMediaAccessMode();

	await writeModeRuleFiles(effective);

	// Re-enabling: re-lay the auth markers for every LIVE SESSION, so editors who are
	// already logged in keep media access instead of 404ing until their next login. This
	// used to read the persisted day-global store; since the credential became
	// per-session (2026-08-24) the sessions table IS the source of truth, and this same
	// call collects the orphan markers THIS store issued (an unclean shutdown) and those
	// that record THIS instance as owner — a REPLACED/restored store's included (RCZ-261,
	// marker_owner.ts); another instance's and ownerless ones wait out the session cap.
	if (effective !== false) {
		const { reconcileStoreMarkers } = await import('../../security/session_media.ts');
		reconcileStoreMarkers();
	}

	const status = protection.getRulesStatus();
	const label = effective === false ? 'off (media is world-readable)' : effective;
	const notes = accessModeNotes(effective, status, await readServedCopies());

	return {
		data: true,
		msg: `OK. Media access mode applied: ${label}. ${notes.join(' ')}`.trim(),
	};
}

export const widget: WidgetModule = {
	spec: {
		id: 'media_control',
		category: 'integrity',
		label: { kind: 'label', key: 'media_control' },
	},
	apiActions: {
		get_value: mediaControlGetValue,
		// Full marker resync from the publication databases (native since the cutover).
		// The rebuild THROWS on failure and answers with a report payload; the
		// keys render_media_control.js reads stay at top level.
		rebuild_media_index: async () => {
			const { rebuildMediaIndex } = await import('../../diffusion_bridge/diffusion_delete.ts');
			const report = await rebuildMediaIndex();
			return {
				data: true,
				msg: report.msg,
				...(report.errors.length === 0 ? {} : { errors: report.errors }),
				extend: { markers: report.markers, targets: report.targets },
			};
		},
		set_media_access_mode: mediaControlSetAccessMode,
	},
	getValue: mediaControlGetValue,
};

/** For the gate only. */
export const __test = { manifestStampedByHand };
