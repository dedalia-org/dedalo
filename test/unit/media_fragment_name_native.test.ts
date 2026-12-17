/**
 * RCZ-033 — a fragment's NAME never parses to a record under the media-protection
 * grammar, so Rule B can never serve one anonymously.
 *
 * `fragment_<identifier>_<tag_id>.<ext>`: Rule B keys on the last two `_` tokens as
 * `{section_tipo}_{section_id}` (MEDIA_FILENAME_GRAMMAR) and serves the file when a
 * `.publication/pub/<tipo>_<id>` marker exists. The tag id is the CALLER's: with the
 * old `[A-Za-z0-9_-]` grammar, tag `test3_1` made `…_test3_1.mp4` — an unpublished
 * record's AV served under test3/1's marker. Measured here at the name: every refused
 * tag, and for accepted (digit) tags the Rule B capture is never a valid tipo.
 * Pure: no DB, no file.
 */
import { describe, expect, test } from 'bun:test';
import { isValidTipo } from '../../src/core/concepts/ontology.ts';
import type { MediaIdentity } from '../../src/core/media/path.ts';
import { MEDIA_FILENAME_GRAMMAR } from '../../src/core/media/protection.ts';
import { fragmentFileName } from '../../src/core/media/tools/fragment.ts';
import { refusalOf } from '../helpers/refusal.ts';

const RULE_B = new RegExp(MEDIA_FILENAME_GRAMMAR);
const identities: MediaIdentity[] = [
	{ componentTipo: 'test94', sectionTipo: 'test3', sectionId: 5, lang: null },
	{ componentTipo: 'test94', sectionTipo: 'test3', sectionId: 5, lang: 'lg-spa' },
];

describe('RCZ-033 fragment names', () => {
	test('a tag that would name a record is refused (media.invalid_identifier)', async () => {
		for (const tag of ['test3_1', 'x_test3_1', 'test3', 'a-b', '17_test3_1', '', '1'.repeat(19)]) {
			const refused = await refusalOf(
				Promise.resolve().then(() => fragmentFileName(identities[0] as MediaIdentity, tag, 'mp4')),
			);
			expect(refused.code, tag).toBe('media.invalid_identifier');
		}
	});

	test('an index tag number names a file Rule B can only key on (section_id, tag) — never a tipo', () => {
		for (const identity of identities) {
			for (const tag of ['0', '1', '17', '123456789012345678']) {
				const name = fragmentFileName(identity, tag, 'mp4');
				const match = RULE_B.exec(name);
				// whatever the grammar captures, it is not a section tipo: no marker can exist
				if (match !== null) expect(isValidTipo(match[1] ?? ''), name).toBe(false);
			}
		}
	});
});
