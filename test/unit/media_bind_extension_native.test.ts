/**
 * RCX-003 (S1) + RCX-252 — a staged file is bound into the media tree under an
 * extension the SERVER owns and the BYTES verify as, never one a client chose.
 *
 * WHAT WAS WRONG (audit 0b8b88f8e0):
 *  - dd_component_3d_api:move_file_to_dir named the posterframe by the suffix of
 *    the client's `file_data.name`, charset-checked only: `a.svgz` / `a.rdf` /
 *    `a.atom` bound a staged SVG/XML as an inline active document in the media
 *    tree (same-origin script, outside every serving denylist);
 *  - and the door never asked whether the component belonged to the record's
 *    section, so a rule-granted section (dd655 presets: RULE_EDIT on the
 *    caller's own record, any tipo) carried any component_3d tipo with no grant
 *    on it;
 *  - the master ingest archived under a SECOND client field
 *    (`file_data.extension`) never compared with the staged name the receiver
 *    verified: `{tmp_name:'x.fbx', extension:'jpg'}` archived unverified bytes
 *    as `<id>.jpg`.
 *
 * THE DOORS NOW:
 *  - path.ts buildMediaSegmentLocation takes NO extension (type-level): the
 *    segment's extension is mediaSegmentExtension(), a raster allowlist;
 *  - posterframe.ts moveUploadedToMediaDir verifies the staged bytes AS that
 *    extension before anything moves;
 *  - tool_support.ts assertMediaComponentOfSection — the containment law both
 *    media context builders call;
 *  - add_file.ts stagedFileExtension: the staged name's suffix — the one the
 *    receiver verified the bytes against — is THE extension, and a contradicting
 *    declaration is refused.
 *
 * Legs (each was red before the fix — see the mutation notes in the commit):
 *  A. the extension matrix: every media model × {staged suffix, declared}.
 *  B. the posterframe bind refuses non-raster bytes under any name; nothing lands.
 *  C. the ingest refuses a declaration contradicting the staged name; the
 *     staged file stays put.
 *  D. the dd655 containment attack through the real handler → request.invalid_tipo.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readdirSync, writeFileSync } from 'node:fs';
import { config } from '../../src/config/config.ts';
import type { ApiRequestContext } from '../../src/core/api/handler_context.ts';
import { component3dApiActions } from '../../src/core/api/handlers/dd_component_3d_api.ts';
import { isMediaModel, type MediaModel, mediaTypeOf } from '../../src/core/concepts/media.ts';
import type { Rqo } from '../../src/core/concepts/rqo.ts';
import { deleteMatrixRecord } from '../../src/core/db/matrix_write.ts';
import { sql } from '../../src/core/db/postgres.ts';
import { addFile, stagedFileExtension, stagingDir } from '../../src/core/media/ingest/add_file.ts';
import {
	buildMediaSegmentLocation,
	mediaSegmentExtension,
	POSTERFRAME_EXTENSIONS,
	posterframeLocation,
} from '../../src/core/media/path.ts';
import { assertMediaComponentOfSection } from '../../src/core/media/tool_support.ts';
import { moveUploadedToMediaDir } from '../../src/core/media/tools/posterframe.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import type { Session } from '../../src/core/security/session_store.ts';
import { mustGet } from '../helpers/assert.ts';
import {
	AUTHZ_3D,
	AUTHZ_SECTION,
	type AuthzIdentities,
	installAuthzDoorFixture,
	removeAuthzDoorFixture,
	resolveAuthzIdentities,
} from '../helpers/authz_door_fixture.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import { resetMediaRoot } from '../helpers/media_scratch_root.ts';
import { refusalOf } from '../helpers/refusal.ts';
import { scratchDir } from '../helpers/scratch_dir.ts';

const ROOT = resetMediaRoot(scratchDir('media_bind_extension'));
const USER = 42;
const identity = { componentTipo: AUTHZ_3D, sectionTipo: AUTHZ_SECTION, sectionId: 8, lang: null };
const pathOpts = { initialMediaPath: '', maxItemsFolder: null, mediaRoot: ROOT };
const SVG_SCRIPT =
	'<svg xmlns="http://www.w3.org/2000/svg"><script>alert(document.cookie)</script></svg>';

function stage(keyDir: string, name: string, bytes: string | Uint8Array): string {
	const dir = stagingDir(USER, keyDir, ROOT);
	mkdirSync(dir, { recursive: true });
	writeFileSync(`${dir}/${name}`, bytes);
	return `${dir}/${name}`;
}

function filesUnder(dir: string): string[] {
	if (!existsSync(dir)) return [];
	return readdirSync(dir, { recursive: true, withFileTypes: true })
		.filter((entry) => entry.isFile())
		.map((entry) => entry.name);
}

// --- A. the extension matrix ------------------------------------------------

describe('A. stagedFileExtension — the staged suffix IS the extension (every media model)', () => {
	// Exhaustive BY TYPE: a sixth MediaModel fails to compile until it is listed.
	const EVERY_MODEL: Record<MediaModel, true> = {
		component_3d: true,
		component_av: true,
		component_image: true,
		component_pdf: true,
		component_svg: true,
	};
	const models = Object.keys(EVERY_MODEL) as MediaModel[];

	test('every listed model is a media model', () => {
		expect(models.every(isMediaModel)).toBe(true);
	});

	for (const model of models) {
		const spec = mustGet(mediaTypeOf(model), `spec ${model}`);
		const allowed = mustGet(spec.allowedExtensions[0], `${model} allowlist`);
		const other = spec.allowedExtensions.find((ext) => ext !== allowed) ?? 'svgz';

		test(`${model}: staged '.${allowed}', declared '' or the same → '${allowed}'`, () => {
			expect(stagedFileExtension(spec, `x.${allowed}`, '')).toBe(allowed);
			expect(stagedFileExtension(spec, `x.${allowed.toUpperCase()}`, allowed)).toBe(allowed);
		});

		test(`${model}: a declaration contradicting the staged name is REFUSED`, async () => {
			const refusal = await refusalOf(
				Promise.resolve().then(() => stagedFileExtension(spec, `x.${allowed}`, other)),
			);
			expect(refusal.code).toBe('media.invalid_extension');
		});

		test(`${model}: a staged suffix outside the model allowlist is REFUSED whatever is declared`, async () => {
			for (const evil of ['svgz', 'rdf', 'atom', 'html', 'xml']) {
				if (spec.allowedExtensions.includes(evil)) continue;
				const refusal = await refusalOf(
					Promise.resolve().then(() => stagedFileExtension(spec, `x.${evil}`, '')),
				);
				expect(refusal.code).toBe('media.invalid_extension');
			}
		});
	}
});

// --- B. the posterframe bind --------------------------------------------------

describe('B. the posterframe segment — server-owned raster extension, bytes verified', () => {
	const spec3d = mustGet(mediaTypeOf('component_3d'), 'spec component_3d');
	const ctx = () => ({ spec: spec3d, identity, pathOpts });

	test('the segment extension is the configured one and it is a raster', () => {
		const ext = mediaSegmentExtension('posterframe');
		expect(POSTERFRAME_EXTENSIONS.has(ext)).toBe(true);
		expect(ext).toBe(String(config.media.avExtras.posterframeExtension).toLowerCase());
		const location = buildMediaSegmentLocation(spec3d, identity, 'posterframe', pathOpts);
		expect(location.relativePath.endsWith(`.${ext}`)).toBe(true);
		expect(posterframeLocation(spec3d, identity, pathOpts)?.absolutePath).toBe(
			location.absolutePath,
		);
	});

	for (const stagedName of ['a.svg', 'a.jpg', 'a.svgz', 'a.rdf']) {
		test(`SVG bytes staged as '${stagedName}' are refused; nothing reaches the media tree`, async () => {
			resetMediaRoot(ROOT);
			const staged = stage('3d', stagedName, SVG_SCRIPT);
			const refusal = await refusalOf(
				moveUploadedToMediaDir({
					ctx: ctx(),
					userId: USER,
					keyDir: '3d',
					tmpName: stagedName,
					targetDir: 'posterframe',
				}),
			);
			expect(refusal.code).toBe('media.upload_rejected');
			expect(existsSync(staged)).toBe(true);
			expect(filesUnder(`${ROOT}/3d`)).toEqual([]);
		});
	}
});

// --- C. the master ingest ---------------------------------------------------

describe('C. addFile — a contradicting declaration never renames a master', () => {
	const specImage = mustGet(mediaTypeOf('component_image'), 'spec component_image');
	const imageIdentity = { ...identity, componentTipo: 'test99' };
	const input = (tmpName: string, extension: string) => ({
		spec: specImage,
		identity: imageIdentity,
		pathOpts,
		userId: USER,
		keyDir: 'web',
		tmpName,
		extension,
	});

	test("{tmp_name:'x.fbx', extension:'jpg'} is refused; the staged file stays", async () => {
		resetMediaRoot(ROOT);
		const staged = stage('web', 'x.fbx', '<div>not a jpeg</div>');
		const refusal = await refusalOf(Promise.resolve().then(() => addFile(input('x.fbx', 'jpg'))));
		expect(refusal.code).toBe('media.invalid_extension');
		expect(existsSync(staged)).toBe(true);
		expect(filesUnder(`${ROOT}/image`)).toEqual([]);
	});
});

// --- D. containment ---------------------------------------------------------

describe.if(DB_READY)(
	'D. containment — a media door carries only a component OF the section',
	() => {
		let ids: AuthzIdentities;
		let presetId = 0;
		const PRESET_SECTION = 'dd655';

		beforeAll(async () => {
			await installAuthzDoorFixture();
			ids = await resolveAuthzIdentities();
			// The attacker's OWN preset record: dd655 is owner-bound (RULE_EDIT for
			// any tipo on a record the caller created).
			presetId = await createSectionRecord(PRESET_SECTION, ids.sectionOnly.userId);
		}, 120_000);
		afterAll(async () => {
			if (presetId > 0) {
				await deleteMatrixRecord('matrix_list', PRESET_SECTION, presetId).catch(() => 0);
				await sql.unsafe(
					'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
					[PRESET_SECTION, presetId],
				);
			}
			await removeAuthzDoorFixture();
		}, 120_000);

		test('assertMediaComponentOfSection: own section passes, a foreign one throws', async () => {
			await assertMediaComponentOfSection(AUTHZ_3D, AUTHZ_SECTION);
			const refusal = await refusalOf(assertMediaComponentOfSection(AUTHZ_3D, PRESET_SECTION));
			expect(refusal.code).toBe('request.invalid_tipo');
		});

		test('move_file_to_dir on the caller’s own dd655 preset with a foreign component_3d → request.invalid_tipo', async () => {
			const principal: Principal = ids.sectionOnly;
			const context: ApiRequestContext = {
				requestId: 'media-bind',
				clientIp: '127.0.0.1',
				session: {
					userId: principal.userId,
					username: `zzauthz_${principal.userId}`,
					isGlobalAdmin: principal.isGlobalAdmin,
					csrfToken: 'x',
					applicationLang: null,
					dataLang: null,
				} as Session,
				csrfCandidate: null,
				principal,
			};
			const move = mustGet(component3dApiActions.move_file_to_dir, 'move_file_to_dir');
			const rqo = {
				action: 'move_file_to_dir',
				source: { section_tipo: PRESET_SECTION, tipo: AUTHZ_3D, section_id: presetId },
				options: {
					target_dir: 'posterframe',
					file_data: { name: 'a.svgz', key_dir: '3d', tmp_name: 'nope.svg' },
				},
			} as unknown as Rqo;
			const refusal = await refusalOf(move(rqo, context));
			expect(refusal.code).toBe('request.invalid_tipo');
		});
	},
);
