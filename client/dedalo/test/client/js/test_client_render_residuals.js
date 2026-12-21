// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*global it, describe, assert */
/*eslint no-undef: "error"*/

/**
 * TEST_CLIENT_RENDER_RESIDUALS
 * Two render sinks the 2026-12-19 audit found still building markup from text
 * the page does not own (P3-2, P3-10).
 *
 *  - P3-2 — the shared chat/site-builder MARKDOWN renderer
 *    (`core/common/js/utils/markdown.js`, Q6.4). Its NUL sentinels were restored INTO a
 *    link href: `[a](https://x/`y`)` emitted `href="https://x/<code class="…`, the
 *    first quote of the renderer's own markup closing the attribute; a bold/italic
 *    pass wrote `<strong>` into it too; a source NUL forged a sentinel.
 *  - P3-10 — the graph LIST view grouped records on a DataItem `value` field the
 *    wire does not carry (a DataItem holds `entries`): every record fell into ONE
 *    group labelled "undefined", and the label went into the page as markup.
 *
 * WHY THESE ASSERTIONS. Each case renders the shipped function's output into a
 * real DOM and asserts the OUTCOME: the attributes an anchor ends up with, the
 * elements that exist, the exact text. Every hostile case is red on the code
 * before the fix (the href carried `<code`, the label parsed into an <img>).
 * Backend-free: no request leaves the page.
 */

import {
	get_content_data,
	group_records_by_field,
	render_grouper_block,
} from '../../../core/section/js/view_graph_list_section.js';
import { markdown } from '../../../core/common/js/utils/markdown.js';

// the rendered markdown, parsed the way its callers insert it (innerHTML)
const parse = (renderer, src) => {
	const host = document.createElement('div');
	host.innerHTML = renderer.render(src);
	return host;
};

describe('CLIENT RENDER RESIDUALS', () => {
	describe('P3-2 / Q6.4 shared markdown renderer', () => {
		it('a link whose URL holds inline code is no link: the code never lands in an href', () => {
			const host = parse(markdown, 'see [a](https://x.org/`y`) ok');
			assert.equal(host.querySelector('a'), null, 'no anchor was emitted');
			const code = host.querySelector('code');
			assert.ok(code, 'the inline code still renders');
			assert.equal(code.textContent, 'y');
			for (const el of host.querySelectorAll('*')) {
				for (const attr of el.attributes) {
					assert.notInclude(attr.value, '<', `no markup inside ${el.localName}[${attr.name}]`);
				}
			}
		});

		it('bold/italic markers inside a URL stay characters of the href', () => {
			const host = parse(markdown, '[a](https://x.org/**b**) and [c](https://x.org/*d*)');
			const hrefs = [...host.querySelectorAll('a')].map((a) => a.getAttribute('href'));
			assert.deepEqual(hrefs, ['https://x.org/**b**', 'https://x.org/*d*']);
			assert.equal(host.querySelector('strong'), null);
			assert.equal(host.querySelector('em'), null);
		});

		it('a NUL in the source cannot forge a sentinel', () => {
			const host = parse(markdown, 'x \u0000INLINECODE0\u0000 `c` \u0000URL0\u0000');
			assert.equal(host.querySelectorAll('code').length, 1, 'only the real inline code');
			assert.include(host.textContent, 'INLINECODE0', 'the forged token reads as text');
		});

		it('a quote in a URL stays inside the attribute', () => {
			const host = parse(markdown, '[l](https://e.org/?a=1&b="2"onmouseover=x)');
			const a = host.querySelector('a');
			assert.ok(a, 'the link renders');
			assert.equal(a.getAttribute('href'), 'https://e.org/?a=1&b="2"onmouseover=x');
			assert.equal(a.getAttribute('onmouseover'), null);
			assert.deepEqual([...a.attributes].map((attr) => attr.name).sort(), [
				'href',
				'rel',
				'target',
			]);
		});

		it('CONTROL: a plain link, code and emphasis render', () => {
			const host = parse(markdown, '**b** [t](https://a.b/c) `k`');
			assert.equal(host.querySelector('a')?.getAttribute('href'), 'https://a.b/c');
			assert.equal(host.querySelector('a')?.textContent, 't');
			assert.equal(host.querySelector('strong')?.textContent, 'b');
			assert.equal(host.querySelector('code')?.textContent, 'k');
		});

		it('refuses javascript: links', () => {
			const host = parse(markdown, '[click](javascript:alert(1))');
			assert.equal(host.querySelector('a'), null, 'no anchor for javascript: URL');
			assert.include(host.textContent, 'javascript:alert(1)');
		});

		it('refuses data: links', () => {
			const host = parse(markdown, '[click](data:text/html,<script>alert(1)</script>)');
			assert.equal(host.querySelector('a'), null, 'no anchor for data: URL');
			assert.equal(host.querySelector('script'), null, 'no script element emitted');
		});

		it('escapes raw HTML in plain text', () => {
			const host = parse(markdown, 'hello <img src=x onerror=alert(1)> & <b>tag</b>');
			assert.equal(host.querySelector('img'), null, 'no img element emitted');
			assert.equal(host.querySelector('b'), null, 'no raw b element emitted');
			assert.equal(host.textContent, 'hello <img src=x onerror=alert(1)> & <b>tag</b>');
		});

		it('escapes raw HTML inside fenced code blocks', () => {
			const host = parse(markdown, '```html\n<script>alert(1)</script>\n```');
			const code = host.querySelector('pre code');
			assert.ok(code, 'fenced code block renders');
			assert.equal(host.querySelector('script'), null, 'no script element emitted');
			assert.equal(code.textContent, '<script>alert(1)</script>\n');
		});

		it('returns empty string for empty or non-string input', () => {
			assert.equal(markdown.render(''), '');
			assert.equal(markdown.render(null), '');
			assert.equal(markdown.render(undefined), '');
		});
	});

	describe('P3-10 graph list groups', () => {
		const section_entries = [
			{ section_tipo: 'test3', section_id: 1 },
			{ section_tipo: 'test3', section_id: 2 },
			{ section_tipo: 'test3', section_id: 3 },
		];
		// the group_by component's DataItems, as the wire carries them: `entries`
		const item = (section_id, value) => ({
			tipo: 'test52',
			section_tipo: 'test3',
			section_id,
			entries: [{ id: 1, value }],
		});

		it('groups by the text of the DataItem entries, never "undefined"', () => {
			const groups = group_records_by_field(
				[item(1, 'Gold'), item(2, 'Silver'), item(3, 'Gold')],
				section_entries,
			);
			assert.deepEqual(
				groups.map((g) => g.label),
				['Gold', 'Silver'],
			);
			assert.deepEqual(
				groups[0].entries.map((e) => e.section_id),
				[1, 3],
			);
			assert.deepEqual(
				groups[1].entries.map((e) => e.section_id),
				[2],
			);
		});

		it('an item whose record the section does not list is left out (no undefined locator)', () => {
			const groups = group_records_by_field([item(1, 'Gold'), item(9, 'Gold')], section_entries);
			assert.deepEqual(
				groups.map((g) => g.entries.length),
				[1],
			);
			assert.ok(groups[0].entries.every(Boolean));
		});

		it('the view groups through the entries: each block renders ITS records only', async () => {
			// the REAL get_content_data over a minimal list section: the grouping
			// is the entries' text, and each group builds section_records for its
			// own locators (an unknown get_section_records option used to fall back
			// to every entry of the section, in every group)
			const self = {
				model: 'section',
				type: 'section',
				tipo: 'test3',
				section_tipo: 'test3',
				mode: 'list',
				view: 'graph',
				lang: page_globals.dedalo_data_lang,
				context: { properties: { view_config: { group_by: 'test52' } }, request_config: [] },
				columns_map: [],
				datum: { context: [], data: [item(1, 'Gold'), item(2, 'Silver'), item(3, 'Gold')] },
				data: { entries: section_entries },
				ar_instances: [],
			};
			const content_data = await get_content_data(self);
			try {
				const blocks = [...content_data.querySelectorAll('.grouper_block')];
				assert.deepEqual(
					blocks.map((b) => b.querySelector('.group_label').textContent),
					['Gold', 'Silver'],
				);
				assert.deepEqual(
					self.ar_instances.map((i) => i.section_id),
					[1, 3, 2],
					'Gold builds records 1 and 3, Silver record 2 — never the whole section per group',
				);
			} finally {
				for (const instance of self.ar_instances) await instance.destroy?.(true, true, true);
			}
		});

		it('a hostile value is the group label as TEXT', async () => {
			// extract_text reads a stored value as TEXT (markup stripped, entities
			// decoded): an escaped tag in the record IS the characters `<img …>`,
			// and the sink must keep them characters
			const [group] = group_records_by_field(
				[item(1, 'a &lt;img src=x onerror="window.__p310=1"&gt;')],
				section_entries,
			);
			assert.equal(group.label, 'a <img src=x onerror="window.__p310=1">');
			const row = { render: async () => document.createElement('div') };
			const fragment = await render_grouper_block({}, group.label, [row]);
			const label = fragment.querySelector('.group_label');
			assert.equal(label.querySelector('img'), null, 'no element came out of the value');
			assert.equal(label.textContent, group.label);
			assert.equal(fragment.querySelectorAll('.group_content > div').length, 1, 'the row renders');
		});
	});
});

// @license-end
