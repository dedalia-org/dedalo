/**
 * WHICH WEB SERVER SERVES THIS WORK SYSTEM (publication-host panel, C7 S3 F3).
 *
 * A one-machine publication host is another site of the web server this work system already
 * runs behind, so the panel's proposed draft names THAT server — measured 2026-11-30: on an nginx
 * host the proposal said Apache, and an operator who trusted it got a draft the guided install
 * then had to refuse.
 *
 * The engine holds no setting for it (it listens on a unix socket and never learns who proxies
 * to it). What knows is the install: Dédalo's installer — and the by-hand page, which renders the
 * same bytes — writes ONE site file for the instance, in the web server's own directory, with the
 * instance's stamp on its first line. So:
 *   1. the instance: the writable-roots manifest the server drop-in names
 *      (DEDALO_WRITABLE_ROOTS_MANIFEST), else the `dedalo-ts@<i>` unit this process runs as;
 *   2. the site file of that instance: `# dedalo-install <i> …` under nginx's conf.d or under
 *      Apache's site directory (Debian layout or RHEL layout).
 * Exactly one server's file → that server. None (a developer checkout, docker, a hand-deployed
 * unit) or BOTH (a host moved from one server to the other, the old file left) → null: never
 * guessed, and the caller keeps its fallback.
 *
 * WHY THE PATHS ARE SPELLED HERE: src/core/install/host/ is the root installer's and is kept off
 * the server's import closure (install_host_privilege_tripwire). WORK_SITE_FILES is held equal
 * to the installer's OS rows by test/unit/publication_host_work_web_server_native.test.ts.
 * The files are root's, 0644, no secret: the service account reads them.
 */

import { readFile } from 'node:fs/promises';
import { readEnv } from '../../config/env.ts';
import { parseWritableRootsManifest } from '../../config/writable_roots.ts';
import { installerInstance, runningUnit } from '../update/run/host_units.ts';

export type WorkWebServer = 'apache' | 'nginx';

/** The installer's site file of an instance, per web server (`<i>` = the instance). */
export const WORK_SITE_FILES: Readonly<Record<WorkWebServer, readonly string[]>> = Object.freeze({
	nginx: Object.freeze(['/etc/nginx/conf.d/dedalo-<i>.conf']),
	apache: Object.freeze([
		'/etc/apache2/sites-available/dedalo-<i>.conf',
		'/etc/httpd/conf.d/dedalo-<i>.conf',
	]),
});

/** The seams: the manifest path and the host's file reads (a gate replaces both). */
export interface WorkWebServerReads {
	manifestPath?: string | undefined;
	/** A host file's text, or null when it is not there or cannot be read. */
	readText?: (path: string) => Promise<string | null>;
}

async function readTextOrNull(path: string): Promise<string | null> {
	try {
		return await readFile(path, 'utf8');
	} catch {
		return null;
	}
}

/** The instance the manifest names, or null: no manifest named, unreadable, or not one. */
async function manifestInstance(
	manifestPath: string | undefined,
	readText: (path: string) => Promise<string | null>,
): Promise<string | null> {
	if (manifestPath === undefined || manifestPath === '') return null;
	const text = await readText(manifestPath);
	const manifest = text === null ? null : parseWritableRootsManifest(text);
	return manifest === null || typeof manifest === 'string' ? null : manifest.instance;
}

/** The instance this process is: the manifest's, else the running installer unit's, else null. */
async function ownInstance(
	manifestPath: string | undefined,
	readText: (path: string) => Promise<string | null>,
): Promise<string | null> {
	const named = await manifestInstance(manifestPath, readText);
	if (named !== null) return named;
	const unit = await runningUnit(readText);
	return unit === null ? null : installerInstance(unit);
}

/** Does one of `server`'s site files carry `instance`'s stamp on its first line? */
async function hasSite(
	server: WorkWebServer,
	instance: string,
	readText: (path: string) => Promise<string | null>,
): Promise<boolean> {
	for (const pattern of WORK_SITE_FILES[server]) {
		const text = await readText(pattern.replace('<i>', instance));
		if (text?.startsWith(`# dedalo-install ${instance} `) === true) return true;
	}
	return false;
}

/**
 * The instance Dédalo's installer made this work system as (its manifest, else the installer's
 * unit it runs as), or null: a checkout started by hand, docker, a hand-made unit. An installer
 * instance lives in the SYSTEM directories (/opt/dedalo, /srv/dedalo/<i>, a service account) —
 * what the panel's proposed layout reads (drafts.ts proposedLayout).
 */
export async function workInstallInstance(reads: WorkWebServerReads = {}): Promise<string | null> {
	const manifestPath =
		'manifestPath' in reads ? reads.manifestPath : readEnv('DEDALO_WRITABLE_ROOTS_MANIFEST');
	return ownInstance(manifestPath, reads.readText ?? readTextOrNull);
}

/** The web server Dédalo's installer set this work system up behind, or null when the host does not tell (see the header). */
export async function workWebServer(reads: WorkWebServerReads = {}): Promise<WorkWebServer | null> {
	const readText = reads.readText ?? readTextOrNull;
	const manifestPath =
		'manifestPath' in reads ? reads.manifestPath : readEnv('DEDALO_WRITABLE_ROOTS_MANIFEST');
	const instance = await ownInstance(manifestPath, readText);
	if (instance === null) return null;
	const nginx = await hasSite('nginx', instance, readText);
	const apache = await hasSite('apache', instance, readText);
	if (nginx === apache) return null;
	return nginx ? 'nginx' : 'apache';
}
