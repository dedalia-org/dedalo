/**
 * WHERE THE SITE LOGS, AND WHAT ROTATES IT (C6 and C7 campaigns) — the one judgement behind
 * init's `web.logs` item (compare.ts) and the declaration's `site.web_logs` (draft.ts), so the
 * question asked and what provision apply provisions can never disagree.
 *
 * Read from the vhost blocks of the site (the chosen one and its twins) and from the web server
 * package's own rotation file (parse/logrotate.ts), never assumed:
 *   - notFiles: a pipe, syslog, nginx's stderr or memory buffer — the operator's own handling;
 *   - inSiteDir: a file the instance's own stanza rotates (`<logsDir>/*.log`, one level);
 *   - byDistribution: a file the package's rotation covers (`/var/log/apache2/*.log`), with the
 *     pattern that matches it;
 *   - unresolved: a path that still holds a `${VARIABLE}` Apache expands and init could not
 *     (parse/apache.ts expandApacheVariables): where it logs is not known, so nothing is said
 *     about its rotation;
 *   - unrotated: every other file — what `web.logs` offers to move into logsDir.
 *
 * `elsewhere` (the declaration's `site.web_logs`): nothing of the site needs the instance's own
 * log directory — no file in it, none to move into it. provision apply then creates neither the
 * directory nor its rotation (layout.ts DeclaredSite.web_logs).
 *
 * PURE, ZERO-DEPENDENCY.
 */
import { rotatedWebLog } from '../render/logrotate';
import { rotatingPattern } from './parse/logrotate';
import type { HostFacts, Vhost } from './types';

export interface SiteLogs {
	/** Every log destination of the site, with the first block that names it. */
	readonly logOf: ReadonlyMap<string, Vhost>;
	readonly notFiles: readonly string[];
	/** The destinations that are files. */
	readonly logs: readonly string[];
	readonly inSiteDir: readonly string[];
	/** file → the pattern of the distribution's rotation that covers it. */
	readonly byDistribution: ReadonlyMap<string, string>;
	readonly unresolved: readonly string[];
	/** Files no rotation covers, the unresolved ones included (they are listed with why). */
	readonly unrotated: readonly string[];
	readonly elsewhere: boolean;
}

/** A log destination that is a file path: not a pipe, syslog, nginx's stderr or memory buffer. */
export function isLogFile(destination: string): boolean {
	return !/^(\||syslog(:|$)|stderr$|memory:)/.test(destination.trim());
}

/** A path Apache would still expand: where it leads is not known. */
export function isUnresolvedLog(file: string): boolean {
	return file.includes('${');
}

/** Every log destination of the blocks, with the first block that names it. */
function destinationsOf(vhosts: readonly Vhost[]): Map<string, Vhost> {
	const logOf = new Map<string, Vhost>();
	for (const row of vhosts) {
		for (const file of [row.errorLog, ...row.accessLogs])
			if (file !== null && !logOf.has(file)) logOf.set(file, row);
	}
	return logOf;
}

/** file → the pattern of the distribution's rotation that covers it (never an unresolved path). */
function coveredByDistribution(
	logs: readonly string[],
	distribution: HostFacts['web']['logRotation'],
): Map<string, string> {
	const covered = new Map<string, string>();
	if (distribution == null) return covered;
	for (const file of logs.filter((log) => !isUnresolvedLog(log))) {
		const pattern = rotatingPattern(distribution.patterns, file);
		if (pattern !== null) covered.set(file, pattern);
	}
	return covered;
}

export function judgeSiteLogs(
	logsDir: string,
	vhosts: readonly Vhost[],
	distribution: HostFacts['web']['logRotation'],
): SiteLogs {
	const logOf = destinationsOf(vhosts);
	const notFiles = [...logOf.keys()].filter((file) => !isLogFile(file));
	const logs = [...logOf.keys()].filter(isLogFile);
	const byDistribution = coveredByDistribution(logs, distribution);
	const inSiteDir = logs.filter((file) => rotatedWebLog(logsDir, file));
	const unrotated = logs.filter(
		(file) => !rotatedWebLog(logsDir, file) && !byDistribution.has(file),
	);
	return {
		logOf,
		notFiles,
		logs,
		inSiteDir,
		byDistribution,
		unresolved: logs.filter(isUnresolvedLog),
		unrotated,
		elsewhere: inSiteDir.length === 0 && unrotated.length === 0,
	};
}
