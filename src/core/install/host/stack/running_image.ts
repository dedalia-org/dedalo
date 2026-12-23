/**
 * THE IMAGE THE STACK RUNS, once the image updater moved it past the one this install
 * pulled (RDA-090).
 *
 * `deploy/dedalo-image-update.sh` rewrites DEDALO_VERSION in `.dedalo.env` — the one line
 * of it that is the updater's — and puts the new image's render of the nginx site in
 * place. In pull mode the checkout stays at the release that installed the stack, so a
 * `--resume` after a live `--abort` compared both files with the old release's render,
 * called them drift and refused, with the site already down. Its advice ("put that back")
 * would have started the old engine on a database the newer release had migrated.
 *
 * So the steps a resume checks again judge the stack by the version its env file pins,
 * when that is a LATER release than the install's: an earlier one, or no version at all,
 * is still drift.
 */

import { compareReleaseIdentities, identityOfImageTag } from '../../../update/release_identity.ts';
import type { HostCtx } from '../contract.ts';
import { envFileValue, inCheckout } from './common.ts';
import { ENV_FILE, imageVersionOf, OVERRIDE_FILE, stackFileOf } from './layout.ts';

/** The later version `.dedalo.env` pins, or null: the stack runs the image this install pulled. */
export function updatedVersion(ctx: HostCtx): string | null {
	const pinned = envFileValue(ctx.fs.readText(inCheckout(ctx, ENV_FILE)), 'DEDALO_VERSION');
	const installed = imageVersionOf(ctx.answers);
	if (identityOfImageTag(pinned) === null || identityOfImageTag(installed) === null) return null;
	return compareReleaseIdentities(pinned, installed) > 0 ? pinned : null;
}

/** `ctx` with the image version the stack runs (itself when the updater never moved it). */
export function runningImageCtx(ctx: HostCtx): HostCtx {
	const version = updatedVersion(ctx);
	return version === null ? ctx : { ...ctx, answers: { ...ctx.answers, image_version: version } };
}

/** What a refusal over an updated stack adds: never the old version back, and what starts it ('' otherwise). */
export function updatedStackNote(ctx: HostCtx): string {
	const version = updatedVersion(ctx);
	if (version === null) return '';
	return `; the image updater moved this stack to ${version}: do not pin an older DEDALO_VERSION, its database may already be the newer release's — docker compose -f ${stackFileOf(ctx.answers)} -f ${OVERRIDE_FILE} --env-file ${ENV_FILE} up -d starts it as it is`;
}
