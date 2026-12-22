/**
 * MEDIA URL VERSION — the ONE `?dv=<mtime ms>-<size>` token every server-emitted
 * media URL carries (WC-2026-10-29-posterframe-url-version): versioned by the
 * FILE, not the render, so the browser reuses its HTTP cache across renders and
 * a re-published file (every producer publishes by atomic rename) gets a new
 * URL. Size too: some media mounts keep mtime to the second only.
 * Key `dv`, never `v`: Apache mod_h264_streaming reads `?v=` as a trim parameter
 * and serves a seconds-long clip (WC-2026-11-19-media-url-version-key).
 *
 * The client builds the same token for files_info entries
 * (client/dedalo/core/component_media_common/js/media_url.js); this side covers
 * the URLs files_info does not carry: av/3d `posterframe_url`, image
 * `base_svg_url`, the indexation grid's media cells.
 */
import { statSync } from 'node:fs';
import { stat } from 'node:fs/promises';
import { config } from '../../config/config.ts';
import { absoluteFromRelative } from './path.ts';

/**
 * `<mtime ms>-<size>` of the file, or null when it cannot be stat'd. ANY stat
 * error (missing, EACCES, ENOTDIR, a flaky mount) is "no file": one unreadable
 * file must never fail a whole read.
 */
export function fileVersionToken(absolutePath: string): string | null {
	try {
		const s = statSync(absolutePath);
		return `${Math.trunc(s.mtimeMs)}-${s.size}`;
	} catch {
		// swallow:probe missing or unreadable media file has no version token
		return null;
	}
}

/** Async sibling of {@link fileVersionToken} (SEC7-146: avoids sync statSync on read paths). */
export async function fileVersionTokenAsync(absolutePath: string): Promise<string | null> {
	try {
		const s = await stat(absolutePath);
		return `${Math.trunc(s.mtimeMs)}-${s.size}`;
	} catch {
		// swallow:probe missing or unreadable media file has no version token
		return null;
	}
}

function tryAbsoluteFromRelative(relative: string): string | null {
	try {
		return absoluteFromRelative(relative);
	} catch {
		// swallow:probe unresolvable or escaping media path returns null
		return null;
	}
}

/**
 * A media web URL + `?dv=<token>` of the file it names; returned bare when it
 * names no readable file inside the media root (no file, no media root, a path
 * escaping the root, or not a media-web-base URL at all).
 */
export function versionedMediaUrl(url: string): string {
	const base = config.media.webBase;
	if (!url.startsWith(base)) return url;
	const absolutePath = tryAbsoluteFromRelative(url.slice(base.length));
	if (absolutePath === null) return url;
	const token = fileVersionToken(absolutePath);
	return token === null ? url : `${url}?dv=${token}`;
}

/** Async sibling of {@link versionedMediaUrl} (SEC7-146: avoids sync statSync on read paths). */
export async function versionedMediaUrlAsync(url: string): Promise<string> {
	const base = config.media.webBase;
	if (!url.startsWith(base)) return url;
	const absolutePath = tryAbsoluteFromRelative(url.slice(base.length));
	if (absolutePath === null) return url;
	const token = await fileVersionTokenAsync(absolutePath);
	return token === null ? url : `${url}?dv=${token}`;
}
