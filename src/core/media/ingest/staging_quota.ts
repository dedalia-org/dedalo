/**
 * THE UPLOAD STAGING QUOTA (RCY-115 / RCX-091) — how many bytes one user may hold
 * staged at once.
 *
 * Before it, MEDIA-03's cap bounded ONE transfer (`assembledCap` per `.up_<id>`), but
 * key_dir is any safe segment, upload_id is client-chosen and a staged name is
 * allocated per proposal, so nothing bounded a user's TOTAL: any session holder
 * could fill the media volume. Every byte a user stages lives under
 * `<staging base>/<user id>/` (add_file.ts stagingDir), so the quota is a sum over
 * that one subtree: completed staged files, in-flight parts, quarantined
 * transfers, name records — everything that occupies the volume on the user's
 * behalf. It is checked BEFORE a part (or a single-shot body) is written
 * (upload.ts receiveUpload), refused `media.upload_rejected` (400: the upload
 * client fails the transfer and shows why — a 429 would be retried by it).
 *
 * The quota is `config.media.upload.stagingQuotaBytes`
 * (DEDALO_UPLOAD_STAGING_QUOTA_BYTES); 0 switches it off; a value below the
 * per-file ceiling acts as that ceiling, so one maximum-size file always fits.
 *
 * WHY NO GRANT CHECK ON THE UPLOAD DOOR (the third leg RCX-091 proposed): every
 * account may write its OWN user image (dd522 is self-editable, permissions.ts
 * SELF_EDITABLE_COMPONENTS), so "may write some media component" admits every
 * session — the check would refuse nobody. The upload request names no target
 * record (the target is judged later, by the ingest door, through
 * authorizeRecordAccess); what bounds a session holder here is this quota.
 *
 * Best effort against a RACE (two parts of one user summed concurrently both
 * fit): the overshoot is at most one part per concurrent request, which the
 * per-request cap already bounds.
 */
import { readdirSync, statSync } from 'node:fs';
import { resolve } from 'node:path';
import { config } from '../../../config/config.ts';
import { DedaloError } from '../../errors/index.ts';
import { stagingBase } from './staging_gc.ts';

/** The effective quota in bytes, or null when switched off. */
export function stagingQuotaBytes(
	quota: number = config.media.upload.stagingQuotaBytes,
	maxFileBytes: number = config.media.upload.maxSizeBytes,
): number | null {
	if (!(quota > 0)) return null;
	return Math.max(quota, maxFileBytes);
}

/** Bytes a user holds under their staging subtree (0 when there is none). */
export function stagedBytesOfUser(userId: number, mediaRoot?: string): number {
	return treeBytes(resolve(stagingBase(mediaRoot), String(userId)));
}

/** Sum of regular-file sizes under `path`; unreadable entries count 0. */
function treeBytes(path: string): number {
	let stat: ReturnType<typeof statSync>;
	try {
		stat = statSync(path);
	} catch {
		return 0; // vanished (a join or a sweep raced us) or never created
	}
	if (!stat.isDirectory()) return stat.isFile() ? stat.size : 0;
	let entries: string[];
	try {
		entries = readdirSync(path);
	} catch {
		return 0;
	}
	let total = 0;
	for (const entry of entries) total += treeBytes(resolve(path, entry));
	return total;
}

/**
 * Refuse `incoming` more bytes for `userId` when they would take the user past
 * the quota. `quota` overrides the configured value for gates (never a wire field).
 */
export function assertStagingQuota(
	userId: number,
	incoming: number,
	mediaRoot?: string,
	quota?: number,
): void {
	const limit = stagingQuotaBytes(quota ?? config.media.upload.stagingQuotaBytes);
	if (limit === null) return;
	const held = stagedBytesOfUser(userId, mediaRoot);
	if (held + incoming <= limit) return;
	const why = `your upload area is full (${formatBytes(held)} staged, quota ${formatBytes(limit)}) — import or remove staged files, or cancel unfinished uploads, and try again`;
	throw new DedaloError('media.upload_rejected', {
		message: `upload: staging quota of user ${String(userId)} exceeded (${String(held)} + ${String(incoming)} > ${String(limit)})`,
		publicMessage: `upload: ${why}`,
		coordinates: { quota_bytes: limit },
	});
}

/** A human byte count (GiB / MiB), for the refusal sentence. */
function formatBytes(bytes: number): string {
	const gib = bytes / 1024 ** 3;
	return gib >= 1 ? `${gib.toFixed(1)} GiB` : `${(bytes / 1024 ** 2).toFixed(1)} MiB`;
}
