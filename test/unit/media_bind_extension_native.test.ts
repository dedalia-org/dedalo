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
 *  D. the dd655 containment attack, through BOTH media context builders, each
 *     with its in-section control: the component-API builder in READ posture
 *     (resolveMediaActionContext minLevel 1 — the write door's membership step is
 *     not asked on a read, so the builder's own containment answers
 *     request.invalid_tipo), the media TOOL door (tool_request →
 *     tool_media_versions → resolveMediaToolContext → request.invalid_tipo), and
 *     a WRITE action (move_file_to_dir): the preset's OWNER now holds no grant
 *     on a foreign tipo at all (E1, rule containment) → perm.denied at the write
 *     door's step 3; a global admin, who passes steps 2-4, meets step 4b
 *     (membership) → request.invalid_data.
 *  E. an off-list DEDALO_AV_POSTERFRAME_EXTENSION STOPS THE BOOT (config import
 *     throws, naming the key) — it never reaches the read path, where every av/3d
 *     emit builds the posterframe URL. The in-process backstop in
 *     mediaSegmentExtension is unreachable by construction (config is frozen and
 *     was validated at load) and answers internal.invariant if it ever is.
 *
 * Mutants (each red): containment call removed from resolveMediaToolContext (D2);
 * from media_action_context (D1, the read-posture leg); `choices` dropped from the catalog entry or
 * ignored by readString (E).
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import * as fs from 'node:fs';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { config } from '../../src/config/config.ts';
import type { ApiRequestContext } from '../../src/core/api/handler_context.ts';
import { component3dApiActions } from '../../src/core/api/handlers/dd_component_3d_api.ts';
import { toolsApiActions } from '../../src/core/api/handlers/dd_tools_api.ts';
import { resolveMediaActionContext } from '../../src/core/api/handlers/media_action_context.ts';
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
	segmentExtensionFor,
} from '../../src/core/media/path.ts';
import {
	assertMediaComponentOfSection,
	resolveMediaToolContext,
} from '../../src/core/media/tool_support.ts';
import { moveUploadedToMediaDir } from '../../src/core/media/tools/posterframe.ts';
import { getMatrixTableFromTipo } from '../../src/core/ontology/resolver.ts';
import { createSectionRecord } from '../../src/core/section/record/create_record.ts';
import { type Principal, resolvePrincipal } from '../../src/core/security/permissions.ts';
import type { Session } from '../../src/core/security/session_store.ts';
import { countRecordActivityRows, sweepRecordActivityRows } from '../helpers/activity_rows.ts';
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
import { jpegBytes } from '../helpers/geo_icon_fixture.ts';
import { resetMediaRoot } from '../helpers/media_scratch_root.ts';
import { refusalOf } from '../helpers/refusal.ts';
import { removeScratchDir, scratchDir } from '../helpers/scratch_dir.ts';

const ROOT = resetMediaRoot(scratchDir('media_bind_extension'));
afterAll(() => removeScratchDir(ROOT));
const REPO = resolve(import.meta.dir, '../..');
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

describe('B2. a REPLACED posterframe goes to deleted/ (RCY-218, the No-hard-delete law)', () => {
	const spec3d = mustGet(mediaTypeOf('component_3d'), 'spec component_3d');
	const ctx = () => ({ spec: spec3d, identity, pathOpts });
	const ext = mediaSegmentExtension('posterframe');

	test('binding a second posterframe keeps the first one, byte-exact, in deleted/', async () => {
		resetMediaRoot(ROOT);
		// a header + the EOI marker the content verifier requires at the end
		const jpeg = (w: number) => new Uint8Array([...jpegBytes(w, w), 0xff, 0xd9]);
		const first = jpeg(10);
		const second = jpeg(20);
		const target = buildMediaSegmentLocation(
			spec3d,
			identity,
			'posterframe',
			pathOpts,
		).absolutePath;
		for (const [name, bytes] of [
			[`one.${ext}`, first],
			[`two.${ext}`, second],
		] as const) {
			stage('3d', name, bytes);
			expect(
				await moveUploadedToMediaDir({
					ctx: ctx(),
					userId: USER,
					keyDir: '3d',
					tmpName: name,
					targetDir: 'posterframe',
				}),
			).toBe(true);
		}
		expect(new Uint8Array(readFileSync(target))).toEqual(new Uint8Array(second));
		const deletedDir = `${dirname(target)}/deleted`;
		const kept = readdirSync(deletedDir);
		expect(kept).toHaveLength(1);
		expect(new Uint8Array(readFileSync(`${deletedDir}/${String(kept[0])}`))).toEqual(
			new Uint8Array(first),
		);
	});

	test('a final rename that FAILS puts the previous posterframe back and the bytes back in staging (C5 review)', async () => {
		resetMediaRoot(ROOT);
		const jpeg = (w: number) => new Uint8Array([...jpegBytes(w, w), 0xff, 0xd9]);
		const first = jpeg(10);
		const target = buildMediaSegmentLocation(
			spec3d,
			identity,
			'posterframe',
			pathOpts,
		).absolutePath;
		stage('3d', `one.${ext}`, first);
		const bind = (tmpName: string) =>
			moveUploadedToMediaDir({
				ctx: ctx(),
				userId: USER,
				keyDir: '3d',
				tmpName,
				targetDir: 'posterframe',
			});
		expect(await bind(`one.${ext}`)).toBe(true);
		const staged = stage('3d', `two.${ext}`, jpeg(20));
		const real = fs.renameSync;
		const rename = spyOn(fs, 'renameSync').mockImplementation((from, to) => {
			if (String(from).includes('.tmp.') && String(to) === target) {
				throw Object.assign(new Error('forced EIO'), { code: 'EIO' });
			}
			return real(from, to);
		});
		try {
			await expect(bind(`two.${ext}`)).rejects.toThrow('forced EIO');
		} finally {
			rename.mockRestore();
		}
		// never an empty posterframe path; the operator's upload is still staged
		expect(new Uint8Array(readFileSync(target))).toEqual(new Uint8Array(first));
		const deletedDir = `${dirname(target)}/deleted`;
		expect(existsSync(deletedDir) ? readdirSync(deletedDir) : []).toEqual([]);
		expect(existsSync(staged)).toBe(true);
	});

	/** A bound posterframe + a second staged upload: the replace situation (review round 2). */
	async function replaceSituation() {
		resetMediaRoot(ROOT);
		const jpeg = (w: number) => new Uint8Array([...jpegBytes(w, w), 0xff, 0xd9]);
		const first = jpeg(10);
		const target = buildMediaSegmentLocation(
			spec3d,
			identity,
			'posterframe',
			pathOpts,
		).absolutePath;
		const bind = (tmpName: string) =>
			moveUploadedToMediaDir({
				ctx: ctx(),
				userId: USER,
				keyDir: '3d',
				tmpName,
				targetDir: 'posterframe',
			});
		stage('3d', `one.${ext}`, first);
		expect(await bind(`one.${ext}`)).toBe(true);
		const staged = stage('3d', `two.${ext}`, jpeg(20));
		return { first, target, staged, bind, tierDir: dirname(target) };
	}

	test('a BACKUP that throws (deleted/ unusable) returns the staged bytes, no temp left in the tier (C5 review)', async () => {
		const s = await replaceSituation();
		// a FILE where deleted/ must be: the backup's rename into it fails for real
		writeFileSync(`${s.tierDir}/deleted`, 'not a dir');
		try {
			await expect(s.bind(`two.${ext}`)).rejects.toThrow();
		} finally {
			rmSync(`${s.tierDir}/deleted`, { force: true });
		}
		expect(new Uint8Array(readFileSync(s.target))).toEqual(new Uint8Array(s.first));
		expect(existsSync(s.staged)).toBe(true);
		expect(readdirSync(s.tierDir).filter((name) => name.includes('.tmp.'))).toEqual([]);
	});

	test('a staged → tier move that fails (EXDEV) happens BEFORE any backup: the live posterframe never moves (C5 review)', async () => {
		const s = await replaceSituation();
		const real = fs.renameSync;
		const rename = spyOn(fs, 'renameSync').mockImplementation((from, to) => {
			if (String(from) === s.staged) {
				throw Object.assign(new Error('forced EXDEV'), { code: 'EXDEV' });
			}
			return real(from, to);
		});
		try {
			await expect(s.bind(`two.${ext}`)).rejects.toThrow('forced EXDEV');
		} finally {
			rename.mockRestore();
		}
		expect(new Uint8Array(readFileSync(s.target))).toEqual(new Uint8Array(s.first));
		const deletedDir = `${s.tierDir}/deleted`;
		expect(existsSync(deletedDir) ? readdirSync(deletedDir) : []).toEqual([]);
		expect(existsSync(s.staged)).toBe(true);
	});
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
		let ownId = 0;
		const PRESET_SECTION = 'dd655';

		beforeAll(async () => {
			await installAuthzDoorFixture();
			ids = await resolveAuthzIdentities();
			// The attacker's OWN preset record: dd655 is owner-bound (RULE_EDIT for
			// any tipo on a record the caller created).
			presetId = await createSectionRecord(PRESET_SECTION, ids.sectionOnly.userId);
			// The control: a record of the component's own section.
			ownId = await createSectionRecord(AUTHZ_SECTION, -1);
		}, 120_000);
		/**
		 * Remove both scratch records — matrix row, TM rows AND the activity rows the
		 * create (and the tool call) logged, addressed by misc->'dd551' — and return
		 * what is LEFT of them. Idempotent: the last test asserts zero, afterAll repeats.
		 */
		async function sweepScratchRecords(): Promise<number> {
			const table = mustGet(await getMatrixTableFromTipo(AUTHZ_SECTION), 'test3 table');
			const records: [string, string, number][] = [
				['matrix_list', PRESET_SECTION, presetId],
				[table, AUTHZ_SECTION, ownId],
			];
			let left = 0;
			for (const [matrix, sectionTipo, id] of records) {
				if (id <= 0) continue;
				await deleteMatrixRecord(matrix, sectionTipo, id).catch(() => 0);
				await sql.unsafe(
					'DELETE FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2',
					[sectionTipo, id],
				);
				await sweepRecordActivityRows(sectionTipo, [id]);
				const rows = (await sql.unsafe(
					`SELECT (SELECT count(*) FROM "${matrix}" WHERE section_tipo = $1 AND section_id = $2)
					      + (SELECT count(*) FROM matrix_time_machine WHERE section_tipo = $1 AND section_id = $2) AS n`,
					[sectionTipo, id],
				)) as { n: number }[];
				left += Number(rows[0]?.n ?? 0) + (await countRecordActivityRows(sectionTipo, [id]));
			}
			return left;
		}

		afterAll(async () => {
			await sweepScratchRecords();
			await removeAuthzDoorFixture();
		}, 120_000);

		test('D2. the media TOOL door: tool_request on the dd655 preset with a foreign media tipo → request.invalid_tipo; the in-section record resolves', async () => {
			// The superuser holds every active tool and passes every record gate, so
			// containment is the ONLY thing that can refuse here — remove the call
			// and this answers ok.
			const principal: Principal = await resolvePrincipal(-1);
			const context: ApiRequestContext = {
				requestId: 'media-bind-tool',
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
			const toolRequest = mustGet(toolsApiActions.tool_request, 'tool_request');
			const call = (sectionTipo: string, sectionId: number) =>
				toolRequest(
					{
						action: 'tool_request',
						source: { model: 'tool_media_versions', action: 'get_files_info' },
						options: { tipo: AUTHZ_3D, section_tipo: sectionTipo, section_id: sectionId },
					} as unknown as Rqo,
					context,
				);
			const refusal = await refusalOf(call(PRESET_SECTION, presetId));
			expect(refusal.code).toBe('request.invalid_tipo');
			// Control: the same door, the component's own section — resolves.
			const answer = await call(AUTHZ_SECTION, ownId);
			expect(answer.status).toBe(200);
			// And the builder itself, directly.
			const direct = await refusalOf(
				resolveMediaToolContext({
					tipo: AUTHZ_3D,
					section_tipo: PRESET_SECTION,
					section_id: presetId,
				}),
			);
			expect(direct.code).toBe('request.invalid_tipo');
			const ok = await resolveMediaToolContext({
				tipo: AUTHZ_3D,
				section_tipo: AUTHZ_SECTION,
				section_id: ownId,
			});
			expect(ok.identity.sectionTipo).toBe(AUTHZ_SECTION);
		});

		test('assertMediaComponentOfSection: own section passes, a foreign one throws', async () => {
			await assertMediaComponentOfSection(AUTHZ_3D, AUTHZ_SECTION);
			const refusal = await refusalOf(assertMediaComponentOfSection(AUTHZ_3D, PRESET_SECTION));
			expect(refusal.code).toBe('request.invalid_tipo');
		});

		test('D1. the component-API builder in READ posture (minLevel 1 — write door step 4b not asked): the dd655 preset with a foreign component_3d → request.invalid_tipo; the in-section record resolves', async () => {
			// The superuser passes every record gate and a read never asks the
			// membership law, so media_action_context's OWN containment is the only
			// thing that can refuse here — remove that call and this resolves.
			const principal: Principal = await resolvePrincipal(-1);
			const context = {
				requestId: 'media-bind-read',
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
			} as ApiRequestContext;
			const resolveFor = (sectionTipo: string, sectionId: number) =>
				resolveMediaActionContext(
					{
						action: 'get_media_streams',
						source: { section_tipo: sectionTipo, tipo: AUTHZ_3D, section_id: sectionId },
					} as unknown as Rqo,
					context,
					1,
					'component_3d',
					'media-bind-read',
				);
			const refusal = await refusalOf(resolveFor(PRESET_SECTION, presetId));
			expect(refusal.code).toBe('request.invalid_tipo');
			const resolved = await resolveFor(AUTHZ_SECTION, ownId);
			expect(resolved.grant.componentTipo).toBe(AUTHZ_3D);
			expect(resolved.grant.mode).toBe('read');
		});

		/** move_file_to_dir on the dd655 preset with a foreign component_3d, as `principal`. */
		async function moveForeignOnPreset(principal: Principal): Promise<unknown> {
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
			return move(rqo, context);
		}

		// E1 (rule containment, b39086af2c): the dd655 rule grants the preset's
		// owner only dd655's OWN elements, so a foreign tipo has no grant at the
		// write door's step 3 — refused before membership (step 4b) is asked, by
		// design (a caller without the grant never learns the ontology's shape).
		test('move_file_to_dir on the caller’s own dd655 preset with a foreign component_3d → perm.denied (E1: no rule grant on a foreign tipo)', async () => {
			const refusal = await refusalOf(moveForeignOnPreset(ids.sectionOnly));
			expect(refusal.code).toBe('perm.denied');
			expect(refusal.coordinates).toMatchObject({ section_tipo: PRESET_SECTION, tipo: AUTHZ_3D });
		});

		// The record write door's step 4b (the section-membership law) answers a
		// caller who DOES pass steps 2-4 — a global admin holds every grant and
		// every record — before the media door's own containment
		// (media_action_context) is reached; that check stays as depth.
		test('move_file_to_dir as a global admin on the dd655 preset with a foreign component_3d → request.invalid_data (write door membership)', async () => {
			const refusal = await refusalOf(moveForeignOnPreset(await resolvePrincipal(-1)));
			expect(refusal.code).toBe('request.invalid_data');
			expect(refusal.publicMessage).toBe(
				`'${AUTHZ_3D}' is not a component of section '${PRESET_SECTION}'`,
			);
		});

		test('zero residue: no matrix, TM or activity row of either scratch record survives', async () => {
			expect(presetId).toBeGreaterThan(0);
			expect(ownId).toBeGreaterThan(0);
			expect(await sweepScratchRecords()).toBe(0);
		});
	},
);

// --- E. the configured posterframe extension is a closed set, refused at BOOT ---

describe('E. DEDALO_AV_POSTERFRAME_EXTENSION — off-list stops the boot, never a read-path 400', () => {
	// config is frozen at import: the boot is a child process importing it.
	const boot = (value: string) =>
		Bun.spawnSync(
			[
				process.execPath,
				'-e',
				"const { config } = await import('./src/config/config.ts'); console.log('EXT=' + config.media.avExtras.posterframeExtension);",
			],
			{
				cwd: REPO,
				env: { ...process.env, DEDALO_AV_POSTERFRAME_EXTENSION: value } as Record<string, string>,
				stdout: 'pipe',
				stderr: 'pipe',
			},
		);

	for (const value of ['svgz', 'svg', 'gif', 'rdf', '']) {
		test(`'${value}' refuses the boot, naming the key and the allowed set`, () => {
			const child = boot(value);
			expect(child.exitCode).not.toBe(0);
			const stderr = child.stderr.toString();
			expect(stderr).toContain('DEDALO_AV_POSTERFRAME_EXTENSION');
			expect(stderr).toContain([...POSTERFRAME_EXTENSIONS].join(', '));
			expect(child.stdout.toString()).not.toContain('EXT=');
		}, 60_000);
	}

	test('the refusal is the TYPED ConfigValueRefusal, carrying the key and the closed set', () => {
		const child = Bun.spawnSync(
			[
				process.execPath,
				'-e',
				"try { await import('./src/config/config.ts'); console.log('BOOTED'); } catch (e) { const { ConfigValueRefusal } = await import('./src/config/readers.ts'); console.log('REFUSAL=' + JSON.stringify({ typed: e instanceof ConfigValueRefusal, name: e.name, key: e.key, choices: e.choices })); }",
			],
			{
				cwd: REPO,
				env: { ...process.env, DEDALO_AV_POSTERFRAME_EXTENSION: 'svgz' } as Record<string, string>,
				stdout: 'pipe',
				stderr: 'pipe',
			},
		);
		const line = child.stdout
			.toString()
			.split('\n')
			.find((l) => l.startsWith('REFUSAL='));
		expect(JSON.parse(mustGet(line, 'refusal line').slice('REFUSAL='.length))).toEqual({
			typed: true,
			name: 'ConfigValueRefusal',
			key: 'DEDALO_AV_POSTERFRAME_EXTENSION',
			choices: [...POSTERFRAME_EXTENSIONS],
		});
	}, 60_000);

	test("an allowed value boots, normalized ('  PNG ' → png)", () => {
		const child = boot('  PNG ');
		expect(child.exitCode).toBe(0);
		expect(child.stdout.toString()).toContain('EXT=png');
	}, 60_000);

	test('the in-process BACKSTOP answers internal.invariant for an off-list value, never a caller error', async () => {
		for (const value of ['svgz', 'gif', '']) {
			const refusal = await refusalOf(
				Promise.resolve().then(() => segmentExtensionFor('posterframe', value)),
			);
			expect(refusal.code).toBe('internal.invariant');
		}
		expect(segmentExtensionFor('posterframe', '.PNG')).toBe('png');
		expect(mediaSegmentExtension('posterframe')).toBe(
			segmentExtensionFor('posterframe', config.media.avExtras.posterframeExtension),
		);
	});

	test('the allowed set is the raster four, read from the ONE catalog entry', () => {
		expect([...POSTERFRAME_EXTENSIONS].sort()).toEqual(['jpeg', 'jpg', 'png', 'webp']);
	});
});
