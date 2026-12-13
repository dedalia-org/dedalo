/**
 * GATE — AN SVG GLYPH IS A READ OF ITS RECORD, ASKED OF THE READER FIRST
 * (RCY-063; WC-2026-12-13-svg-glyph-reader-gated).
 *
 * A text's `[svg-…-data:{locator}:data]` mark renders to an `<img src>` built
 * from the NAMED record's own values (`image_id` stem, `additional_path`
 * folder). RCX-133 put the record read door on the tag ENDPOINT only; the
 * served list read (emit → servedTextPreview → renderTagsWithResolvedSvg →
 * resolveTagLocatorMediaPath) resolved any locator an editor typed, for any
 * reader — one glyph per record, 64 per text, each src disclosing a record of
 * another project.
 *
 * Pinned (the ACL identity fixture's reader: test3 = 1, NOT the image pair
 * test3.test99; root is the non-vacuity control):
 *   R. THE RESOLVER cannot be called unasked: a refusing access → null and the
 *      record's path options are never read; an allowing one → the path.
 *   E. THE LIST EMIT (textAreaEmitHook, the served audience): root → the glyph's
 *      media path; the reader without the pair → `src=""`; no principal →
 *      `src=""` (fail closed).
 *   M. THE MEMO never answers for a refused reader: a memo filled by root,
 *      reused under the refused reader's gate → `src=""` (asked BEFORE the memo).
 *
 * Mutants (each red, run 2026-12-13):
 *   - resolver without the `mayRead` ask → R red;
 *   - textLocatorPath without the access ask (memo first) → M red;
 *   - emit hands an allow-all reader → E red;
 *   - readerTagLocatorAccess(undefined) allows → E red (no principal leg);
 *   - mayReadLocatorRecord answers true without the door → E red.
 */

import { afterAll, beforeAll, describe, expect, spyOn, test } from 'bun:test';
import { textAreaEmitHook } from '../../src/core/components/component_text_area/emit.ts';
import {
	createSvgTagPathMemo,
	renderTagsWithResolvedSvg,
} from '../../src/core/components/component_text_area/tag_html.ts';
import { readerTagLocatorAccess } from '../../src/core/components/component_text_area/tag_locator_access.ts';
import type { EmitHookContext } from '../../src/core/components/emit_hooks.ts';
import * as ontologyPath from '../../src/core/media/ontology_path.ts';
import { resolveTagLocatorMediaPath } from '../../src/core/media/tag_locator.ts';
import { EmissionContext } from '../../src/core/resolve/component_data.ts';
import { type Principal, resolvePrincipal } from '../../src/core/security/permissions.ts';
import { assertTestDatabase } from '../../src/core/test_data/test_database_marker.ts';
import {
	ACL_NON_ADMIN_USER_ID,
	installAclIdentityFixture,
	removeAclIdentityFixture,
} from '../helpers/acl_identity_fixture.ts';

/** test3/1's component_image (test99): its path is built from the record. */
const LOCATOR = { section_tipo: 'test3', section_id: '1', component_tipo: 'test99' };
const GLYPH_TAIL = 'test99_test3_1';
const MARK = `<p>[svg-n-1-glyph-data:{'section_tipo':'test3','section_id':'1','component_tipo':'test99'}:data]</p>`;
const DOOR = 'svg_glyph_reader_gated_native';

let root: Principal;
let reader: Principal;

/** The one rendered svg <img src> of a served html. */
function glyphSrc(html: string): string {
	const img = /<img[^>]*class="svg"[^>]*>/.exec(html);
	if (img === null) throw new Error(`no svg <img> rendered: ${html}`);
	const src = /src="([^"]*)"/.exec(img[0]);
	if (src === null) throw new Error(`svg <img> without src: ${img[0]}`);
	return src[1] as string;
}

/** The text_area LIST emit for one value, as `principal` reads it. */
async function listEmit(principal: Principal | undefined): Promise<string> {
	const context = {
		ddoMode: 'list',
		emission: new EmissionContext(),
		principal,
	} as unknown as EmitHookContext;
	const out = (await textAreaEmitHook.transformValue?.([{ value: MARK }], context)) as {
		value: string;
	}[];
	return (out[0] as { value: string }).value;
}

beforeAll(async () => {
	await assertTestDatabase('svg_glyph_reader_gated_native');
	await installAclIdentityFixture();
	root = await resolvePrincipal(-1);
	reader = await resolvePrincipal(ACL_NON_ADMIN_USER_ID);
	expect(reader.isGlobalAdmin).toBe(false);
}, 60_000);

afterAll(async () => {
	await removeAclIdentityFixture();
});

describe('RCY-063 — an svg glyph is a read of its record, asked of the reader first', () => {
	test('R. the resolver: refused → null, the record never read; allowed → the path', async () => {
		const options = spyOn(ontologyPath, 'resolveMediaPathOptions');
		try {
			const asked: string[] = [];
			const refused = await resolveTagLocatorMediaPath(LOCATOR, async (identity) => {
				asked.push(`${identity.sectionTipo}/${identity.sectionId}/${identity.componentTipo}`);
				return false;
			});
			expect(refused).toBe(null);
			expect(asked).toEqual(['test3/1/test99']);
			expect(options).toHaveBeenCalledTimes(0);
			const allowed = await resolveTagLocatorMediaPath(LOCATOR, async () => true);
			expect(allowed ?? '').toContain(GLYPH_TAIL);
			expect(options.mock.calls.length).toBeGreaterThan(0);
		} finally {
			options.mockRestore();
		}
	});

	test('E. the list emit: root gets the path; the reader without the pair and no principal get src=""', async () => {
		expect(glyphSrc(await listEmit(root))).toContain(GLYPH_TAIL);
		expect(glyphSrc(await listEmit(reader))).toBe('');
		expect(glyphSrc(await listEmit(undefined))).toBe('');
	});

	test('M. a memo filled for root never answers for the refused reader', async () => {
		const memo = createSvgTagPathMemo();
		const asRoot = await renderTagsWithResolvedSvg(
			MARK,
			{ audience: 'served', reader: readerTagLocatorAccess(root, DOOR) },
			memo,
		);
		expect(glyphSrc(asRoot)).toContain(GLYPH_TAIL);
		expect(memo.paths.size).toBe(1);
		const asReader = await renderTagsWithResolvedSvg(
			MARK,
			{ audience: 'served', reader: readerTagLocatorAccess(reader, DOOR) },
			memo,
		);
		expect(glyphSrc(asReader)).toBe('');
	});
});
