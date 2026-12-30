/**
 * Directory pre-flight (PHP installer check_directories). Verifies (and, when
 * `create` is true, creates) the writable directories a running TS server needs:
 * the private config dir, the session store's dir, the media root, and the
 * backups dir. Writability is proven by a write+unlink probe, not `access` bits
 * (PHP dir_is_writable parity — an NFS/ACL mount can lie about the bits); the
 * probe itself lives in `dir_probe.ts`, shared with the media-tree provisioner.
 *
 * THE MEDIA TREE IS PART OF THIS STEP (audit 2026-08_oh1_beta §5.2). PHP's
 * boot-time provisioner (`dd_init_test`) created the whole tree under the media
 * root — quality folders, posterframe, subtitles, upload staging, import. The
 * rewrite created only the ROOT, so `media/av/subtitles` never existed and VTT
 * subtitles could not be produced at all. `media_tree.ts` is the ported
 * declarative description; this step drives it so an install ends with a
 * complete, verified tree at ONE permission mode. The step is NOT the only
 * driver — `provisionMediaTreeAtBoot` runs on every server start, which is what
 * reaches a box that was installed years ago.
 *
 * Response shape: `{ok, dirs:[{label,path,exists,writable}]}`, read by the
 * terminal installer's step table (step_runs.ts / steps.ts) and printed by its
 * plain/TUI front ends as one step-event line. The media tree is ONE row
 * ("Media tree") — thirty rows would drown the progress view — and `msg` carries
 * a ONE-LINE summary, never the list: a step event's message is one line, so
 * embedded newlines would break the progress rendering. The full per-directory
 * detail travels structured, on `mediaTree.problems`.
 */

import { existsSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';
import { config } from '../../config/config.ts';
import { checkHardLinksOf, hardLinksSentence } from '../media/hard_links.ts';
import { assertTestMediaRoot } from '../media/test_media_root.ts';
import { dirIsWritable } from './dir_probe.ts';
import { probeFailureSentence } from './install_probe_failure.ts';
import {
	MEDIA_DIR_MODE,
	type MediaTreeReport,
	provisionMediaTree,
	summarizeMediaTreeReport,
} from './media_tree.ts';
import { installPrivateDir } from './paths.ts';
import { type ProjectMediaPlace, projectMediaAt } from './project_media.ts';
import { refuseInstall } from './refuse.ts';

interface DirReport {
	label: string;
	path: string;
	exists: boolean;
	writable: boolean;
	/** Said beside the row, never a refusal: the media folder's file system has no hard links. */
	warning?: string;
}

export interface CheckDirectoriesOptions {
	/** Create missing directories (the installer's create pass). */
	readonly create: boolean;
	/**
	 * MEDIA ROOT OVERRIDE — the seam that keeps a test out of the live media tree.
	 *
	 * `create:true` provisions the whole media tree, so without this a unit test
	 * exercising this function would mkdir into the REAL configured media root
	 * (which is exactly what happened once). Production callers — the terminal
	 * installer's step table (`install/step_runs.ts`) and `scripts/install.ts` — never pass it, and the
	 * default stays `config.media.rootPath`.
	 */
	readonly mediaRoot?: string;
	/** An existing project's media must be in place first (project_media.ts): refused before any write. */
	readonly projectMedia?: ProjectMediaPlace;
	/** The gates' seam of the hard-link probe (dir_probe.ts probeHardLinks). */
	readonly link?: (from: string, to: string) => void;
}

/** The directories the installer manages, with human labels. */
function targetDirs(mediaRoot: string | null): { label: string; path: string }[] {
	const dir = installPrivateDir();
	const dirs: { label: string; path: string }[] = [
		{ label: 'Private config', path: dir },
		{ label: 'Sessions', path: join(dir, 'sessions') },
		{ label: 'Backups', path: config.ops.backupDir ?? join(dir, 'backups', 'db') },
	];
	if (mediaRoot !== null) {
		dirs.push({ label: 'Media', path: mediaRoot });
	}
	return dirs;
}

/**
 * The absolute paths check_directories manages (private, sessions, backups,
 * the media root when configured) — what the terminal installer records as
 * missing at its preflight, so `--abort` removes only the directories the
 * install itself created (executor.ts).
 */
export function installDirectoryPaths(): string[] {
	return targetDirs(config.media.rootPath).map((dir) => dir.path);
}

export interface CheckDirectoriesResult {
	/** A REPORT flag, not a refusal: the installer prints `dirs` either way (see db_probe_plan.ts). */
	ok: boolean;
	dirs: DirReport[];
	msg: string;
	/**
	 * The media-tree pass, when a media root is configured. Null when it is not
	 * (an install that has not written MEDIA_PATH yet) — never silently absent
	 * on a configured box: a throwing provisioner surfaces as an error row.
	 */
	mediaTree: MediaTreeReport | null;
}

/**
 * A ROOT RESOLVER that mkdirs the media root itself, so it is guarded like the
 * rest (inert outside the test seam — core/media/test_media_root.ts). It is its
 * OWN function rather than two lines inside `checkDirectories` because that one
 * is already at its frozen complexity ceiling.
 */
function resolveCheckedMediaRoot(override: string | undefined): string | null {
	const configured = override ?? config.media.rootPath;
	return configured === null ? null : assertTestMediaRoot(configured, 'checkDirectories');
}

/**
 * HARD LINKS of the media folder: a requirement of Dédalo, asked with the probe the boot
 * uses (media/hard_links.ts). Reported on the folder's own row and in the message, and not
 * a refusal, like the boot. A folder that cannot be written is already its row's verdict.
 */
function noteHardLinks(
	reports: readonly DirReport[],
	notes: string[],
	link: CheckDirectoriesOptions['link'],
): void {
	const media = reports.find((report) => report.label === 'Media' && report.writable);
	if (media === undefined) return;
	const checked = checkHardLinksOf('media', media.path, link);
	if (checked.state === 'ok') return;
	media.warning = hardLinksSentence(checked);
	notes.push(`WARNING: ${media.warning}`);
}

/** The project's own media, under the folder names its configuration gives them. */
function assertProjectMedia(root: string | null, where: ProjectMediaPlace | undefined): void {
	if (where === undefined) return;
	const { image, av, pdf, svg, threeD } = config.media;
	const folders = [image, av, pdf, svg, threeD].map(({ folder }) => folder.replace(/^\/+/, ''));
	const problem = projectMediaAt(where, root, folders);
	if (problem !== null) refuseInstall('install.state_conflict', problem);
}

/** Verify (optionally create) the install directories AND the media tree. */
export function checkDirectories(options: CheckDirectoriesOptions): CheckDirectoriesResult {
	const mediaRoot = resolveCheckedMediaRoot(options.mediaRoot);
	assertProjectMedia(mediaRoot, options.projectMedia);
	const reports: DirReport[] = [];
	const notes: string[] = [];
	for (const { label, path } of targetDirs(mediaRoot)) {
		if (options.create && !existsSync(path)) {
			try {
				// The media root is the media tree's own root: same mode as every
				// directory under it (MEDIA_DIR_MODE === the 0750 PHP used here).
				mkdirSync(path, { recursive: true, mode: MEDIA_DIR_MODE });
			} catch {
				// fall through — the report below records exists:false
			}
		}
		const exists = existsSync(path);
		reports.push({ label, path, exists, writable: exists && dirIsWritable(path) });
	}

	noteHardLinks(reports, notes, options.link);

	// The media tree, driven from the SAME step: the installer creates the root
	// above, the provisioner fills it. A configuration that cannot be provisioned
	// at all (no root, an escaping folder name) throws — it is a refusal, not a
	// row, and the installer must show it rather than advance.
	//
	// PROVISIONING ONLY (`create:true`). PHP's installer check_directories did NOT
	// touch the tree — its BOOT script (dd_init_test) did, on every request. The
	// per-boot equivalent is `provisionMediaTreeAtBoot`, wired in src/server.ts;
	// this step is the fresh-install path, and a plain verify call keeps PHP's
	// installer shape exactly and reports nothing extra.
	//
	// NO `budgetMs`, DELIBERATELY. The boot pass carries a wall-clock budget
	// (MEDIA_TREE_BOOT_BUDGET_MS) because it sits between the process starting and
	// the socket being bound. This one does not: the installer step is an interactive
	// operation an operator is watching, where waiting is the correct behaviour and
	// half a tree behind an "all directories present" panel is worse than a slow
	// answer. Gated in media_tree_provision_native.test.ts ("the INSTALLER pass is
	// deliberately unbounded").
	let mediaTree: MediaTreeReport | null = null;
	if (
		options.create &&
		mediaRoot !== null &&
		reports.some((r) => r.label === 'Media' && r.exists)
	) {
		try {
			mediaTree = provisionMediaTree({ root: mediaRoot, create: true });
			// ONE line: `msg` renders as a single-line pill (see the header). The
			// full per-directory list travels on `mediaTree.problems`, which a
			// legacy install can fill with one mode deviation per pre-existing
			// folder.
			notes.push(summarizeMediaTreeReport(mediaTree));
			reports.push({
				label: 'Media tree',
				path: mediaTree.root,
				exists: mediaTree.result,
				writable: mediaTree.result,
			});
		} catch (error) {
			// The operator's terminal gets the vetted probe sentence (a refusal's own
			// sentence, else class + bounded summary); the full text goes to its log file (P2-23).
			notes.push(`media tree: REFUSED — ${probeFailureSentence('media tree', error)}`);
			reports.push({
				label: 'Media tree',
				path: mediaRoot,
				exists: false,
				writable: false,
			});
		}
	}

	const allGreen = reports.every((report) => report.exists && report.writable);
	const base = allGreen
		? 'All directories present and writable'
		: 'One or more directories need attention';
	return {
		ok: allGreen,
		dirs: reports,
		// Single line, always: joined with ' | ', never '\n' (header).
		msg: notes.length > 0 ? [base, ...notes].join(' | ') : base,
		mediaTree,
	};
}
