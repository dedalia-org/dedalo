/**
 * Wave S3-9 (B07_client_xss) regression tests: SEC7-158..168
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { safe_tag_label } from '../../client/dedalo/core/component_text_area/js/tag_label.js';
import { resolveClientLibPath, serveClientLibRequest } from '../../src/core/client_libs/serving.ts';
import { withholdRefusedTagAddresses } from '../../src/core/components/component_text_area/tag_html.ts';

const ROOT = join(import.meta.dir, '../..');
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');

describe('SEC7-158: withholdRefusedTagAddresses inspects optional locator-carrying families', () => {
	test('withholds unreachable locator payloads in draw/geo/page/index while keeping benign payloads', async () => {
		const reachable = async (sectionTipo: string, sectionId: number) =>
			sectionTipo === 'test3' && sectionId === 1;

		const text = [
			`[draw-n-1-d1-data:{'section_tipo':'test3','section_id':999}:data]`,
			`[geo-n-2-g1-data:{'section_tipo':'test3','section_id':999}:data]`,
			`[page-n-3-p1-data:{'section_tipo':'test3','section_id':1}:data]`,
			`[page-n-4-p2-data:{'page':3}:data]`,
			`[geo-n-5-g2-data:{'lat':40.4,'lon':-3.7}:data]`,
			`[index-n-6-i1-data:{'section_tipo':'test3','section_id':999}:data]`,
			`[draw-n-7-d2-data:{'section_tipo':'test3','section_id':'bad'}:data]`,
		].join(' ');

		const out = await withholdRefusedTagAddresses(text, reachable);
		expect(out).toContain('[draw-n-1-d1-data::data]');
		expect(out).toContain('[geo-n-2-g1-data::data]');
		expect(out).toContain("[page-n-3-p1-data:{'section_tipo':'test3','section_id':1}:data]");
		expect(out).toContain("[page-n-4-p2-data:{'page':3}:data]");
		expect(out).toContain("[geo-n-5-g2-data:{'lat':40.4,'lon':-3.7}:data]");
		expect(out).toContain('[index-n-6-i1-data::data]');
		expect(out).toContain('[draw-n-7-d2-data::data]');
	});
});

describe('SEC7-162: safe_tag_label strips HTML metacharacters', () => {
	test('strips <, >, &, quotes while preserving hyphen sanitization and code-point slicing', () => {
		expect(safe_tag_label('A<img src=x>B')).toBe('Aimg src=xB');
		expect(safe_tag_label('Al-Andalus&"x"\'')).toBe('Al_Andalusx');
	});
});

describe('SEC7-165: PDF.js QuickJS scripting assets and direct viewer navigation are blocked', () => {
	test('resolveClientLibPath refuses pdf.sandbox and quickjs-eval assets', () => {
		expect(resolveClientLibPath('pdfjs', 'build/pdf.sandbox.mjs')).toBeNull();
		expect(resolveClientLibPath('pdfjs', 'web/wasm/quickjs-eval.wasm')).toBeNull();
		expect(resolveClientLibPath('pdfjs', 'web/wasm/quickjs-eval.js')).toBeNull();
	});

	test('serveClientLibRequest refuses top-level Sec-Fetch-Dest: document on viewer.html', async () => {
		const docRes = await serveClientLibRequest(
			'/dedalo/lib/pdfjs/web/viewer.html',
			new Request('https://example.test/dedalo/lib/pdfjs/web/viewer.html', {
				headers: { 'Sec-Fetch-Dest': 'document' },
			}),
		);
		expect(docRes?.status).toBe(403);

		const iframeRes = await serveClientLibRequest(
			'/dedalo/lib/pdfjs/web/viewer.html',
			new Request('https://example.test/dedalo/lib/pdfjs/web/viewer.html', {
				headers: { 'Sec-Fetch-Dest': 'iframe' },
			}),
		);
		expect(iframeRes?.status).toBe(200);
	});
});

describe('SEC7-159..168: client DOM/XSS and tool UI contracts', () => {
	test('data_manager same-origin CSRF gate, css sink escaping, dynamic import validation, tool_print clamp, text_content sinks', () => {
		const dm = read('client/dedalo/core/common/js/data_manager.js');
		expect(dm).toContain('is_same_origin_url');
		expect(dm).toContain('same_origin && json && typeof json.csrf_token');

		expect(read('client/dedalo/core/page/js/css.js')).toContain('css_string_text(value)');
		expect(
			read('client/dedalo/core/section_record/js/view_default_list_section_record.js'),
		).not.toContain('css_string_text(label)');
		expect(read('client/dedalo/core/common/js/instances.js')).toContain('/^[a-z][a-z0-9_]*$/');
		expect(read('client/dedalo/core/search/js/search.js')).toContain('/^component_[a-z0-9_]+$/');
		expect(
			read('client/dedalo/core/component_text_area/js/view_default_edit_text_area.js'),
		).not.toContain("insertAdjacentHTML('afterbegin', html_tag)");
		expect(read('client/dedalo/core/section/js/view_default_list_section.js')).not.toContain(
			'inner_html\t\t: current_button.label',
		);
		expect(read('client/dedalo/core/section/js/view_graph_list_section.js')).not.toContain(
			'inner_html\t\t: current_button.label',
		);
		expect(read('client/dedalo/core/section_record/js/view_mini_section_record.js')).not.toContain(
			'inner_html\t\t: self.context.fields_separator',
		);
		expect(read('client/dedalo/core/section_record/js/view_text_section_record.js')).not.toContain(
			'inner_html\t\t: separator',
		);
		expect(read('tools/tool_print/js/canvas_tool_print.js')).toContain('clamp_page_mm');
		expect(read('tools/tool_print/js/render_tool_print.js')).toContain(
			"getElementById('tool_print_page_style')",
		);
		expect(read('tools/tool_print/js/tool_print.js')).toContain(
			"getElementById('tool_print_page_style')",
		);
		expect(read('tools/tool_transcription/js/tool_transcription.js')).toContain(
			'header\t\t: modal_header',
		);
	});
});
