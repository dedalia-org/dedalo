/**
 * DOC EXAMPLE TIPO TRIPWIRE (RCY-340) — every tipo a fenced example in the
 * manual names is a real node of the vendored ontology release, with the model
 * and the section the example claims.
 *
 * THE DEFECT. Readers copy examples straight into their ontology. The
 * identification profile in tool_identify.md named a `component_filter` as its
 * previewComponent and a Mint section's `component_relation_parent` as the
 * coin's weight — a descriptor the parser refuses, so every find_matches on it
 * answered `identify.invalid_profile`. The same class (a real tipo with the
 * wrong model, or in a section that does not hold it) sat in a dozen more pages,
 * and the docs-authoring law that forbids it had no mechanical gate: an earlier
 * review fixed three instances and the rest stayed.
 *
 * THE LAW (`scripts/lib/doc_tipo_census.ts`): in every published page, each
 * innermost object of a fenced block is judged against
 * `install/import/ontology/<release>/*.copy.gz` read offline — `unknown` (a
 * vendored-TLD tipo that is no node), `wrong_model` (a `model` beside the
 * `tipo` that is neither its stored model nor its runtime alias), and
 * `wrong_section` (a component `tipo` / path-step `component_tipo` beside a
 * `section_tipo` that neither owns it nor is a virtual of the section that
 * does). A locator's `component_tipo` (its from-component) is not judged; a
 * TLD the release does not vendor (an install's own, the repo's `test`/`zz*`
 * fixtures) cannot be verified offline and is skipped.
 *
 * THE BANK is shrink-only: findings measured when the gate landed, in pages
 * another lane held uncommitted edits to (so this lane could not correct them
 * in the same commit). A banked entry that stops firing is red too — delete it.
 *
 * HONEST LIMIT: prose and inline code are not read (`set_element_css('oh1_rsc75')`
 * in page.md is not an object), and a `parent` key is not judged. Those are
 * reviewed by the docs-authoring checklist, not this gate.
 */

import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import { docTipoCensus, judgeObject } from '../../scripts/lib/doc_tipo_census.ts';
import { loadVendoredOntology, vendoredTlds } from '../../scripts/lib/vendored_ontology.ts';

const REPO = join(import.meta.dir, '..', '..');

/**
 * `<file>|<detail>` → why it is not corrected yet. SHRINK-ONLY.
 * Measured 2026-12-11; each page had another lane's uncommitted edits.
 */
const BANKED: ReadonlyMap<string, string> = new Map([
	[
		'docs/api/rqo.md|rsc17 is relation_list, the example says component_portal',
		'page dirty in another lane on 2026-12-11; a portal search source needs a real oh1 portal (oh24…)',
	],
	[
		'docs/api/rqo.md|oh37 is component_text_area, the example says component_select',
		'page dirty in another lane on 2026-12-11; oh1 selects are oh21 / oh95',
	],
	[
		'docs/api/sqo.md|rsc85 belongs to rsc75, the example puts it in rsc194',
		'page dirty in another lane on 2026-12-11; rsc194 is a field_varchar, the step needs numisdata159’s target section (4 examples)',
	],
	[
		'docs/core/client/lifecycle.md|rsc110 is section_list, the example says component_input_text',
		'page dirty in another lane on 2026-12-11',
	],
	[
		'docs/core/components/component_info.md|dd1633 belongs to dd73, the example puts it in dd64',
		'page dirty in another lane on 2026-12-11; dd1633 is the Tools section’s json, not a user_activity widget',
	],
	[
		'docs/core/components/component_info_cookbook.md|dd1633 belongs to dd73, the example puts it in dd64',
		'page dirty in another lane on 2026-12-11 (same example as component_info.md)',
	],
	[
		'docs/core/components/component_number.md|numisdata133 belongs to numisdata4, the example puts it in numisdata1',
		'page dirty in another lane on 2026-12-11; numisdata133 is Weight (the page calls it Diameter) under numisdata132',
	],
	[
		'docs/core/request_config_examples.md|numisdata140 belongs to numisdata276, the example puts it in numisdata4',
		'page dirty in another lane on 2026-12-11 (RCY-340 item 5)',
	],
	[
		'docs/core/ui/widgets.md|dd1633 belongs to dd73, the example puts it in dd64',
		'page dirty in another lane on 2026-12-11 (same example as component_info.md)',
	],
	[
		'docs/development/extending/add_a_section.md|rsc198 is exclude_elements, the example says component_portal',
		'page dirty in another lane on 2026-12-11',
	],
	[
		'docs/development/tools/js_lifecycle.md|rsc36 is component_text_area, the example says component_input_text',
		'page dirty in another lane on 2026-12-11 (RCY-340 item 4)',
	],
	[
		'docs/development/tools/js_lifecycle.md|rsc36 belongs to rsc2, the example puts it in rsc197',
		'page dirty in another lane on 2026-12-11 (RCY-340 item 4); a People text field is rsc101…',
	],
]);
/** Shrink-only. */
const BANKED_MAX = 12;

const census = docTipoCensus(REPO);
const nodes = loadVendoredOntology(REPO);
const vendored = vendoredTlds(nodes);
const modelNames = new Set([...nodes.values()].flatMap((node) => node.model ?? []));
const judge = (text: string) =>
	judgeObject(nodes, vendored, modelNames, text).map((finding) => finding.problem);

describe('doc example tipos resolve against the vendored ontology (RCY-340)', () => {
	test('the corpus is real: the release, the published pages, their fenced objects', () => {
		expect(nodes.size).toBeGreaterThan(10_000);
		expect(vendored.size).toBeGreaterThan(100);
		expect(census.pages).toBeGreaterThan(300);
		expect(census.objects).toBeGreaterThan(2_000);
	});

	test('no finding outside the bank, and no banked entry that no longer fires', () => {
		const keys = new Set(census.findings.map((finding) => `${finding.file}|${finding.detail}`));
		const fresh = census.findings
			.filter((finding) => !BANKED.has(`${finding.file}|${finding.detail}`))
			.map((finding) => `${finding.file}:${finding.line} ${finding.problem} — ${finding.detail}`);
		expect(fresh).toEqual([]);
		const stale = [...BANKED.keys()].filter((key) => !keys.has(key));
		expect(stale, 'corrected — delete the bank entry').toEqual([]);
		expect(BANKED.size).toBeLessThanOrEqual(BANKED_MAX);
	});

	test('planted controls: each problem is caught, and the legitimate shapes are not', () => {
		// wrong model: numisdata21 is the coin's component_filter
		expect(judge('{ "tipo": "numisdata21", "model": "component_image" }')).toEqual(['wrong_model']);
		// wrong section: numisdata22 is the Mint's parents, not the coin's
		expect(judge('{ "section_tipo": "numisdata4", "component_tipo": "numisdata22" }')).toEqual([
			'wrong_section',
		]);
		// unknown node of a vendored TLD
		expect(judge("{ tipo: 'numisdata999999', section_tipo: 'numisdata4' }")).toEqual(['unknown']);
		// a runtime alias is the model a payload shows (autocomplete → portal)
		expect(judge('{ "tipo": "ontology6", "model": "component_portal" }')).toEqual([]);
		// a virtual section holds its real section's components (rsc197 → rsc75)
		expect(
			judge("{ tipo: 'rsc85', section_tipo: 'rsc197', model: 'component_input_text' }"),
		).toEqual([]);
		// a locator names the TARGET section and its from-component — not ownership
		expect(judge("{ 'section_tipo':'rsc197','section_id':'2','component_tipo':'oh24' }")).toEqual(
			[],
		);
		expect(judge('{ "section_tipo": "rsc197", "from_component_tipo": "oh24" }')).toEqual([]);
		// a model name that is no model of the release (a tool in an RQO source)
		expect(judge('{ "model": "tool_export", "tipo": "oh1", "section_tipo": "oh1" }')).toEqual([]);
		// the repo's own fixtures are not in the release: not judged
		expect(judge("{ tipo: 'test52', section_tipo: 'test3', model: 'component_date' }")).toEqual([]);
	});
});
