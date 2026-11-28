/**
 * RCD-37 residual — `media.stem_in_use` names its holder WITH ITS SECTION on
 * the wire. The stem rule refuses a stem another record holds at the same media
 * address, whatever its section (a virtual and its real section, two sections
 * sharing a folder), and throws `details: {section_tipo, section_id}`. The ONE
 * converter (`toErrorBody`) keeps only the registry's `details_keys`, and the
 * client renders the label `error_media_stem_in_use` filled from those details
 * (render_api_error.js: label over message). So:
 *
 *  W1 the wire body carries BOTH keys — a holder of another section is
 *     identifiable (was: `section_id` only, the section dropped).
 *  W2 the label, in master and in EVERY lang catalog that carries it, names the
 *     holder as `<section_tipo>/<section_id>` once filled, with no placeholder
 *     left (was: "record ${section_id} of this section" — false for a
 *     cross-section holder).
 *
 * Pure: no DB, no media root. Fill = the client's `format_label` rule
 * (`${key}` → details[key], unknown left as is).
 */

import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { toErrorBody } from '../../src/core/errors/convert.ts';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';

const LABELS_DIR = join(import.meta.dir, '..', '..', 'src', 'core', 'labels');
const LABEL_KEY = 'error_media_stem_in_use';
const HOLDER = { section_tipo: 'zzsiu1', section_id: 7 } as const;

/** The client's format_label (client/dedalo/core/common/js/common.js), verbatim rule. */
function fillLabel(template: string, values: Record<string, unknown>): string {
	return template.replace(/\$\{(\w+)\}/g, (match, key: string) =>
		key in values ? String(values[key]) : match,
	);
}

function readCatalog(path: string): Record<string, string> {
	return JSON.parse(readFileSync(path, 'utf8')) as Record<string, string>;
}

/** [name, text] for master + every lang catalog carrying the key. */
function labelTexts(): Array<[string, string]> {
	const out: Array<[string, string]> = [];
	const master = readCatalog(join(LABELS_DIR, 'master.json'))[LABEL_KEY];
	if (master !== undefined) out.push(['master', master]);
	const catalogDir = join(LABELS_DIR, 'catalog');
	for (const file of readdirSync(catalogDir)
		.filter((f) => f.endsWith('.json'))
		.sort()) {
		const text = readCatalog(join(catalogDir, file))[LABEL_KEY];
		if (text !== undefined) out.push([file, text]);
	}
	return out;
}

function wireDetailsOf(details: Record<string, unknown>): Record<string, unknown> | undefined {
	const body = toErrorBody(
		new DedaloError('media.stem_in_use', {
			message: 'probe',
			publicMessage: 'probe sentence',
			details: details as never,
		}),
	);
	expect(body.code).toBe('media.stem_in_use');
	expect(body.label_key).toBe(LABEL_KEY);
	return body.details as Record<string, unknown> | undefined;
}

describe('RCD-37 residual: media.stem_in_use names the holder with its section', () => {
	test('W1 the wire details carry section_tipo AND section_id', () => {
		expect(wireDetailsOf({ ...HOLDER })).toEqual({ ...HOLDER });
		// control: an undeclared key never rides along (the closed key set still bites)
		expect(wireDetailsOf({ ...HOLDER, stem: 'inv001' })).toEqual({ ...HOLDER });
	});

	test('W2 master + every lang label, filled from the wire, names <section_tipo>/<section_id>', () => {
		const details = wireDetailsOf({ ...HOLDER }) ?? {};
		const texts = labelTexts();
		// master + the 17 translated langs (lg-eng falls back to master)
		expect(texts.length).toBeGreaterThanOrEqual(18);
		expect(texts[0]?.[0]).toBe('master');
		for (const [name, text] of texts) {
			const filled = fillLabel(text, details);
			expect({
				name,
				named: filled.includes(`${HOLDER.section_tipo}/${HOLDER.section_id}`),
			}).toEqual({
				name,
				named: true,
			});
			expect({ name, unresolved: /\$\{\w+\}/.test(filled) }).toEqual({ name, unresolved: false });
		}
	});
});
