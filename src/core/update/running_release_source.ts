/**
 * WHERE THE RUNNING RELEASE CAN BE DOWNLOADED — the archive of the version this engine runs, on
 * the code server it updates from (owner decision 2026-12-29).
 *
 * The operator who installs a publication host needs the archive of THIS version, and cannot
 * know its name or its server: this engine knows both. The name is the RELEASE IDENTITY
 * (`<identity>.zip`, code_manifest.ts releaseArchiveNameOf); the server is a configured
 * CODE_SERVERS entry — the first, in the operator's order, that really publishes that archive.
 * No server name is written here: moving an instance from beta7 to master7 is its configuration.
 *
 * "Publishes" is ASKED, not assumed: the `.sha256` beside the archive is read from every
 * configured server, bounded, and a link is offered only where it answered a digest. A release a
 * server has not published yet is an ordinary state (a release candidate on master7), told apart
 * from a server that did not answer. The digest itself is never passed on: root reads it from
 * the server, not from this engine.
 *
 * ADDRESS POLICY of the fetch (outbound_fetch_tripwire): `assertConfiguredMasterUrl` on the
 * entry, and the asked URL is built on that entry's origin.
 */

import { config } from '../../config/config.ts';
import { isOfficialUpdateUrl } from '../../config/update_hosts.ts';
import { isDedaloError } from '../errors/dedalo_error.ts';
import { assertConfiguredMasterUrl } from '../ontology/ontology_manifest.ts';
import { isValidName } from '../security/name_grammar.ts';
import { fetchBoundedText } from '../security/ssrf_guard.ts';
import { RELEASE_IDENTITY } from './build_stamp.ts';
import { codeReleaseUrl, releaseArchiveNameOf } from './code_manifest.ts';
import { CODE_RELEASE_URL_PREFIX } from './code_serving.ts';

/** The panel waits for this answer: a server that is slower is told as not answering. */
const SIDECAR_TIMEOUT_MS = 4000;
const SIDECAR_MAX_BYTES = 4096;

/** What one configured server said of the running release's archive. */
interface CheckedCodeServer {
	host: string;
	/** `refused`: it answered, with an error that is no 404. `not_https`: root's download takes https only (a development master). */
	outcome: 'published' | 'not_published' | 'refused' | 'no_answer' | 'not_https';
}

/** The running release's archive on the server that publishes it. */
interface RunningReleaseArchive {
	url: string;
	host: string;
	/** An official Dédalo server; any other is named to the operator before the download. */
	official: boolean;
}

/** The running release, where it can be downloaded (null: nowhere), and what every server said. */
export interface RunningReleaseSource {
	version: string;
	/** A developer build: its archive is replaced at every build, so it may be newer than this code. */
	dev: boolean;
	archive: RunningReleaseArchive | null;
	checked: CheckedCodeServer[];
}

/** What the lookup reads: the identity, the configured servers and the transport. */
export interface RunningReleaseDeps {
	version: string;
	servers: readonly { url: string }[];
	fetchText: typeof fetchBoundedText;
}

/** What a failed ask says: no such file, another HTTP answer, or no answer at all. */
function failedOutcome(error: unknown): 'not_published' | 'refused' | 'no_answer' {
	const status = isDedaloError(error) ? error.coordinates?.status : undefined;
	if (status === 404) return 'not_published';
	return status === undefined ? 'no_answer' : 'refused';
}

async function askServer(
	server: { url: string },
	path: { triple: string; file: string },
	deps: RunningReleaseDeps,
): Promise<CheckedCodeServer & { url: string }> {
	assertConfiguredMasterUrl(server.url, deps.servers);
	const { origin, host, protocol } = new URL(server.url);
	const url = codeReleaseUrl(
		`${origin}${CODE_RELEASE_URL_PREFIX.replace(/\/$/, '')}`,
		path.triple,
		path.file,
	);
	if (protocol !== 'https:') return { host, url, outcome: 'not_https' };
	try {
		const sidecar = await deps.fetchText(`${url}.sha256`, {
			timeoutMs: SIDECAR_TIMEOUT_MS,
			maxBytes: SIDECAR_MAX_BYTES,
		});
		const digest = sidecar.trim().split(/\s+/)[0] ?? '';
		return { host, url, outcome: isValidName('sha256Hex', digest) ? 'published' : 'not_published' };
	} catch (error) {
		const outcome = failedOutcome(error);
		if (outcome !== 'not_published') {
			console.warn(`[running_release] ${host} ${outcome} for ${path.file}`, error);
		}
		return { host, url, outcome };
	}
}

/** The running release's archive on the first configured code server that publishes it. */
export async function runningReleaseSource(
	deps: RunningReleaseDeps = {
		version: RELEASE_IDENTITY.version,
		servers: config.update.codeServers,
		fetchText: fetchBoundedText,
	},
): Promise<RunningReleaseSource> {
	const { version } = deps;
	const name = releaseArchiveNameOf(`${version}.zip`);
	const path = name === null ? null : { triple: name.triple, file: `${version}.zip` };
	const answers =
		path === null
			? []
			: await Promise.all(deps.servers.map((server) => askServer(server, path, deps)));
	const found = answers.find((answer) => answer.outcome === 'published');
	return {
		version,
		dev: name?.kind === 'dev',
		archive:
			found === undefined
				? null
				: { url: found.url, host: found.host, official: isOfficialUpdateUrl(found.url) },
		checked: answers.map(({ host, outcome }) => ({ host, outcome })),
	};
}
