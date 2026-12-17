/**
 * WHOSE IS A MEDIA AUTH MARKER (RCZ-261, coordinator ruling 2026-12-17, owner-delegated).
 *
 * The marker dir lives in the MEDIA ROOT, which several instances may serve
 * (engineering/PRODUCTION.md §8.1), and a marker's FILENAME is the credential (the web
 * server tests `-f auth/<cookie>`). Its CONTENT names its owner: `<instance id> <store id>`.
 *
 *  - The STORE id is minted when a session store is created and kept inside that store
 *    (session_store.ts `store_identity`): a replaced or restored store has another one.
 *  - The INSTANCE id is the install's stable identity: a sidecar beside the session store
 *    (`<store path>.instance`), created once and kept when the store file is replaced or
 *    restored. Processes sharing one store share it; peer instances on one media tree each
 *    have their own store path, so their own id.
 *
 * The WRITERS (stampMarker, readOrCreateInstanceId) live in protection.ts, the module
 * that owns the marker dir; this module is the grammar and the bounded readers.
 *
 * A reconcile collects any marker of THIS instance that no live session of the current
 * store holds — whatever store laid it — so a replaced store reaps its own instance's
 * orphans; another instance's markers and ownerless (pre-RCZ-261) ones wait out the
 * absolute session cap as before (protection.ts markerMinAgeMs).
 */
import { closeSync, constants, fstatSync, openSync, readSync } from 'node:fs';
import { DedaloError } from '../errors/dedalo_error.ts';

/** The owner a marker records. */
export interface MarkerOwner {
	readonly instanceId: string;
	readonly storeId: string;
}

const UUID = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
/** An instance id as the sidecar holds it. */
export const INSTANCE_ID_REGEX = new RegExp(`^${UUID}$`);
const OWNER_LINE = new RegExp(`^(${UUID}) (${UUID})\\n?$`);
/** A marker's content is one short line; anything longer is not an owner record. */
const OWNER_MAX_BYTES = 128;

/** The marker content for `owner` (`''` = ownerless). */
export function markerOwnerText(owner: MarkerOwner | null): string {
	return owner === null ? '' : `${owner.instanceId} ${owner.storeId}\n`;
}

/** Parse a marker's content; null when it records no (valid) owner. */
export function parseMarkerOwner(text: string): MarkerOwner | null {
	const match = OWNER_LINE.exec(text);
	return match === null ? null : { instanceId: match[1] as string, storeId: match[2] as string };
}

/**
 * Open `path` for reading only when it IS a regular file: never through a symlink
 * (O_NOFOLLOW), never blocking on a FIFO (O_NONBLOCK), and a non-file refused after the
 * open — an entry an operator or another process put in auth/ must not stall the event
 * loop or redirect a read (review-6 of RCZ-261).
 */
export function openRegularForRead(path: string): number {
	const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
	if (!fstatSync(fd).isFile()) {
		closeSync(fd);
		throw new DedaloError('media.invalid_path', { message: `not a regular file: ${path}` });
	}
	return fd;
}

/** At most `limit` bytes of `path` (a short identity file), as text. */
export function readBounded(path: string, limit: number): string {
	const fd = openRegularForRead(path);
	try {
		const bytes = Buffer.alloc(limit);
		return bytes.subarray(0, readSync(fd, bytes, 0, limit, 0)).toString('utf8');
	} finally {
		closeSync(fd);
	}
}

/** The owner a marker on disk records; null when ownerless, unreadable or gone. */
export function readMarkerOwner(marker: string): MarkerOwner | null {
	let fd: number;
	try {
		fd = openRegularForRead(marker);
	} catch {
		return null;
	}
	try {
		const bytes = Buffer.alloc(OWNER_MAX_BYTES + 1);
		const read = readSync(fd, bytes, 0, bytes.length, 0);
		return read > OWNER_MAX_BYTES
			? null
			: parseMarkerOwner(bytes.subarray(0, read).toString('utf8'));
	} catch {
		return null;
	} finally {
		closeSync(fd);
	}
}
