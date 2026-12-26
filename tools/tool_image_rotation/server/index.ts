/**
 * tool_image_rotation server module — rotate + crop non-original image tiers
 * (the original is never mutated; a rewritten retouched master is backed up to
 * deleted/ and gets a 'NEW VERSION' Activity row, RCX-098). Level>=2 on the record.
 */

import { hostFromClientIp } from '../../../src/core/api/handlers/activity_log.ts';
import { isObjectLike } from '../../../src/core/concepts/guards.ts';
import { DedaloError, ok } from '../../../src/core/errors/index.ts';
import { withAvComponentClaim } from '../../../src/core/media/av_component_claim.ts';
import { resolveMediaToolContext } from '../../../src/core/media/tool_support.ts';
import { reconcileStoredFilesInfo } from '../../../src/core/media/tools/files_info_persist.ts';
import {
	applyRotationCore,
	type RotationTargetEntry,
} from '../../../src/core/media/tools/rotation.ts';
import { getFilesInfoCore } from '../../../src/core/media/tools/versions.ts';
import {
	type ToolActionContext,
	type ToolResponse,
	type ToolServerModule,
	toolRequestId,
} from '../../../src/core/tools/module.ts';

interface CropArea {
	x: number;
	y: number;
	width: number;
	height: number;
}

const ALLOWED_BACKGROUND_COLOR = /^#[0-9a-fA-F]{3,8}$|^(?:none|transparent|white|black)$/i;

function parseRotationDegrees(raw: unknown): number {
	const degrees = Number(raw ?? 0);
	if (!Number.isFinite(degrees)) {
		throw new DedaloError('request.invalid_options', {
			publicMessage: 'rotation_degrees must be a finite number',
		});
	}
	return degrees;
}

function parseRotationBackground(options: Record<string, unknown>): string | undefined {
	if (options.alpha === true) return undefined;
	const value = options.background_color;
	if (typeof value !== 'string' || value === '') return undefined;
	// SEC7-153: strict allowlist on ImageMagick -background value (blocks %[fx:...], @file).
	if (!ALLOWED_BACKGROUND_COLOR.test(value)) {
		throw new DedaloError('request.invalid_options', {
			publicMessage: 'background_color must be a hex color or none/transparent/white/black',
		});
	}
	return value;
}

function isNonNegativeFinite(value: unknown): boolean {
	const n = Number(value);
	return Number.isFinite(n) && n >= 0;
}

function isPositiveFinite(value: unknown): boolean {
	const n = Number(value);
	return Number.isFinite(n) && n > 0;
}

function isValidCropOrigin(candidate: Record<string, unknown>): boolean {
	return isNonNegativeFinite(candidate.x) && isNonNegativeFinite(candidate.y);
}

function isValidCropSize(candidate: Record<string, unknown>): boolean {
	return isPositiveFinite(candidate.width) && isPositiveFinite(candidate.height);
}

/** The crop overlay open with nothing drawn: `{}`, or a click that drew a box of no size. */
function isNoSelection(raw: unknown): boolean {
	if (!isObjectLike(raw)) return false;
	return Object.keys(raw).length === 0 || Number(raw.width) === 0 || Number(raw.height) === 0;
}

function parseCropArea(raw: unknown): CropArea | null {
	if (raw == null || isNoSelection(raw)) return null;
	if (!isObjectLike(raw) || !isValidCropOrigin(raw) || !isValidCropSize(raw)) {
		throw new DedaloError('request.invalid_options', {
			publicMessage: 'crop_area requires finite non-negative x/y and positive width/height',
		});
	}
	return {
		x: Number(raw.x),
		y: Number(raw.y),
		width: Number(raw.width),
		height: Number(raw.height),
	};
}

async function applyRotation(ctx: ToolActionContext): Promise<ToolResponse> {
	const { spec, identity, pathOpts } = await resolveMediaToolContext(ctx.options);
	if (spec.model !== 'component_image') {
		throw new DedaloError('tool.unsupported_target', {
			publicMessage: 'Rotation is image-only',
			coordinates: { model: spec.model },
		});
	}
	// The rewrite AND its write-back hold the component (RCX-094): an upload or a
	// rebuild of the same image cannot interleave with it.
	return withAvComponentClaim(spec, identity, 'rotation', async () => {
		// The tiers to touch come from a LIVE SCAN of THIS identity's files (its
		// language included), UNDER the claim: an upload that landed before the claim is
		// in it. Never the stored files_info: it is a cache, and items[0] was another
		// language's on a translatable image (RCZ-139) — the requested language's retouch
		// was skipped while its derived tiers rotated, so the next rebuild undid it.
		const entries = getFilesInfoCore(spec, identity, pathOpts);
		const degrees = parseRotationDegrees(ctx.options.rotation_degrees);
		const rawBg = parseRotationBackground(ctx.options);
		const normalizedCrop = parseCropArea(ctx.options.crop_area);
		const result = await applyRotationCore(
			spec,
			identity,
			pathOpts,
			entries as RotationTargetEntry[],
			{
				degrees,
				mode: ctx.options.rotation_mode === 'default' ? 'default' : 'expanded',
				// THE CLIENT'S 'Transparent' CHECKBOX IS WHAT DECIDES (2026-08-07).
				// It has always been sent (`alpha`) and was READ NOWHERE — the same
				// config-read-never-honoured shape this whole change exists to end, one
				// layer up. The colour picker ALWAYS sends a value (it defaults to
				// white), so taking it unconditionally made rotation.ts's per-file rule
				// (D10) dead code from the only tool that reaches it.
				//
				//  - ticked  → `undefined`, i.e. PER FILE: an alpha-capable file keeps
				//    transparent corners, and a jpg is still composited onto white —
				//    never a transparent jpg, which is the nondeterministic-background
				//    trap backgroundForTarget documents;
				//  - unticked → the picker's colour for every file: the operator chose a
				//    solid fill and can see it in the preview.
				background: rawBg,
				cropArea: normalizedCrop,
				// the actor of the 'NEW VERSION' row a rewritten master tier gets (RCX-098)
				audit: { userId: ctx.userId, host: hostFromClientIp(ctx.clientIp) },
			},
		);
		const freshFilesInfo = getFilesInfoCore(spec, identity, pathOpts);
		// Refresh the stored files_info cache (rotation changes tier dimensions).
		await reconcileStoredFilesInfo({
			sectionTipo: identity.sectionTipo,
			sectionId: identity.sectionId,
			componentTipo: identity.componentTipo,
			lang: identity.lang,
			freshFilesInfo,
		});
		// Per-file failures do NOT fail the request (the tiers that DID rotate are
		// written): they are payload, reported beside what landed.
		return ok(
			{
				rotated: result.rotated,
				cropped: result.cropped,
				files_info: freshFilesInfo,
				errors: result.errors,
			},
			{ requestId: toolRequestId(ctx) },
		);
	});
}

export const tool: ToolServerModule = {
	name: 'tool_image_rotation',
	apiActions: {
		apply_rotation: { permission: 'record_tipo', minLevel: 2, handler: applyRotation },
	},
};
