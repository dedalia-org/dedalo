/**
 * TRIPWIRE — every record-authored URL passes ONE scheme allowlist
 * (P2-6 / CARRY-02, XSS-04).
 *
 * A record's value reaches `href`, `src` and — newly found by the deep audit —
 * `window.open(input_iri.value)`, with no scheme check anywhere. A
 * `javascript:` URL in `window.open` EXECUTES in the window this page opens,
 * and the app CSP does not reach it: a contributor who can write an IRI could
 * run script in a curator's session by getting them to click the link button.
 *
 * XSS-04's scheme allowlist was PRESCRIBED on 2026-07-28 and never shipped.
 * What changed since is that the now-enforcing APP_CSP makes injected script
 * non-executing in-app, which is why this class is S3 today rather than S2 —
 * and a CSP is one header away from being the only control. Defence in depth is
 * the entire point.
 *
 * ALLOWLIST, NEVER A BLOCKLIST. `javascript:` has too many spellings to deny:
 * the URL parser strips leading control characters and whitespace, the scheme
 * is case-insensitive, and HTML entities decode before the URL is read. Naming
 * what is PERMITTED needs none of that.
 *
 * AT THE SINK, NOT AT THE CALLERS. The audit found a FOURTH sink in this class;
 * checking at each caller is exactly how the third and fourth were missed.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { browserSources } from '../helpers/browser_corpus.ts';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const read = (rel: string): string => readFileSync(join(REPO_ROOT, rel), 'utf8');

const UTIL = 'client/dedalo/core/common/js/utils/util.js';
const UI = 'client/dedalo/core/common/js/ui.js';
const IRI = 'client/dedalo/core/component_iri/js/render_edit_component_iri.js';

/** Load the real `safe_url` out of the browser module, without a DOM. */
function loadSafeUrl(): (value: unknown) => string | null {
	const source = read(UTIL);
	const start = source.indexOf('export const safe_url');
	const body = source.slice(start, source.indexOf('}//end safe_url') + 1);
	const factory = new Function(
		'window',
		'URL',
		`return ${body.slice(body.indexOf('function(value)'))}`,
	);
	return factory({ location: { origin: 'https://example.org' } }, URL) as (
		value: unknown,
	) => string | null;
}

describe('one scheme allowlist, at the URL sinks', () => {
	const safeUrl = loadSafeUrl();

	test('every javascript: spelling is refused', () => {
		// The spellings a BLOCKLIST would have to enumerate, and why one is not
		// used: the parser normalizes all of these before the scheme is read.
		const TAB = String.fromCharCode(9);
		const NEWLINE = String.fromCharCode(10);
		for (const hostile of [
			'javascript:alert(1)',
			'JaVaScRiPt:alert(1)',
			`java${TAB}script:alert(1)`,
			`java${NEWLINE}script:alert(1)`,
			' javascript:alert(1)',
			'vbscript:msgbox(1)',
			'data:text/html,<script>alert(1)</script>',
		]) {
			expect(safeUrl(hostile), `${JSON.stringify(hostile)} was permitted`).toBeNull();
		}
	});

	test('the URLs an archive actually uses are permitted', () => {
		// A gate that refuses everything is not a gate — and this one guards the
		// link button a curator presses on ordinary catalogue records.
		for (const legitimate of [
			'https://viaf.org/viaf/12345',
			'http://example.org/x?y=1#frag',
			'mailto:archivist@example.org',
			'/dedalo/core/page/?tipo=test3',
			'ftp://files.example.org/scan.tif',
		]) {
			expect(safeUrl(legitimate), `${legitimate} was refused`).toBe(legitimate);
		}
	});

	test('non-strings and empties are refused, not coerced', () => {
		for (const junk of [null, undefined, 42, {}, '', '   ']) {
			expect(safeUrl(junk)).toBeNull();
		}
	});

	test('the IRI link button goes through the allowlist', () => {
		const source = read(IRI);
		expect(
			source,
			'window.open on a record-authored value with no scheme check — a javascript: URL ' +
				'executes there and the CSP does not reach it',
		).not.toMatch(/window\.open\(\s*input_iri\.value/);
		expect(source).toContain('safe_url(input_iri.value)');
	});

	test('the shared DOM builder guards href AND src', () => {
		const source = read(UI);
		// Both sinks, at the ONE place every caller shares.
		expect(source).toMatch(/const href = safe_url\(options\.href\)/);
		expect(source).toMatch(/const src = safe_url\(options\.src\)/);
		expect(source, 'a raw assignment bypasses the allowlist').not.toMatch(
			/element\.href = options\.href/,
		);
		expect(source).not.toMatch(/element\.src = options\.src/);
	});

	test('the allowlist is an allowlist (anti-vacuity on the rule itself)', () => {
		// If this ever becomes a blocklist, every assertion above still passes
		// while the guarantee is gone — a denied-list is only as good as its
		// enumeration, which is the thing that cannot be got right.
		const source = read(UTIL);
		const fn = source.slice(source.indexOf('export const safe_url'));
		expect(fn.slice(0, 2500)).toMatch(/allowed\s*=\s*\[/);
		expect(fn.slice(0, 2500)).toMatch(/allowed\.includes\(/);
	});
});

/**
 * THE RAW URL SINK CENSUS (RC deep audit RCX-164, 2026-12-06).
 *
 * The fourth sink of the class (component_iri's LIST view: `link_node.href =
 * entries[i].iri`) was missed because the checks above read named files only.
 * This census reads EVERY client module (client/dedalo/core, tools/STAR/js) and
 * counts the URL sinks whose value is neither a plain string literal nor a
 * `safe_url(…)` call: `.href =`, `.src =`, `setAttribute('href'|'src', …)`,
 * `window.open(…)`, `.location =`, `.location.assign|replace(…)`. Comments are
 * stripped first.
 *
 * The per-file counts are an EXACT, shrink-only ratchet banked as the census
 * found them on 2026-12-06 (the bulk are server-built media/page/object URLs;
 * they were NOT individually re-audited when banked — the ratchet's job is that
 * no NEW raw sink lands unseen). Routing a sink through `safe_url` or the
 * `ui.create_dom_element` href/src factory lowers its file's count; the census
 * then demands the lower number. A file that carries RECORD-AUTHORED URLs by
 * design (component_iri) is pinned explicitly below.
 */
const RAW_URL_SINK =
	/(?:\.(?:href|src)\s*=(?!=)\s*|\.setAttribute\(\s*['"](?:href|src)['"]\s*,\s*|window\.open\(\s*|\.location\s*=(?!=)\s*|\.location\.(?:assign|replace)\(\s*)([^\n]*)/g;

function stripComments(src: string): string {
	return src
		.replace(/\/\*[\s\S]*?\*\//g, (block) => block.replace(/[^\n]/g, ' '))
		.split('\n')
		.map((line) => line.replace(/^\s*\/\/.*$/, ''))
		.join('\n');
}

/** Raw (unallowlisted) URL sinks in one module's source. */
function countRawUrlSinks(source: string): number {
	let count = 0;
	for (const match of stripComments(source).matchAll(RAW_URL_SINK)) {
		const rhs = (match[1] ?? '').trim();
		if (/^(['"])[^'"]*\1\s*[,;)]?/.test(rhs) && !rhs.includes('+')) continue; // a literal
		if (rhs.startsWith('safe_url(')) continue;
		count++;
	}
	return count;
}

/** The scanned files: the shared browser corpus (git's view; vendored lib/ and
 * .min.js skipped), narrowed to the app core and the tool clients. */
function urlSinkCorpus(): string[] {
	return browserSources().filter(
		(file) => file.startsWith('client/dedalo/core/') || /^tools\/[^/]+\/js\//.test(file),
	);
}

function censusRawUrlSinks(files: readonly string[]): Record<string, number> {
	const out: Record<string, number> = {};
	for (const file of files) {
		const count = countRawUrlSinks(read(file));
		if (count > 0) out[file] = count;
	}
	return out;
}

/** Banked 2026-12-06 — exact, shrink-only (see the header above). */
const RAW_URL_SINK_RATCHET: Readonly<Record<string, number>> = {
	// the one sink: `window.open(url, …)` where url = safe_url(input_iri.value)
	// two lines above — pinned by 'the IRI link button goes through the allowlist'
	'client/dedalo/core/area_common/js/dashboard.js': 2,
	'client/dedalo/core/area_maintenance/widgets/build_database_version/js/render_build_database_version.js': 1,
	'client/dedalo/core/area_maintenance/widgets/environment/js/render_environment.js': 1,
	'client/dedalo/core/area_maintenance/widgets/error_reports/js/render_error_reports.js': 2,
	'client/dedalo/core/area_maintenance/widgets/export_hierarchy/js/render_export_hierarchy.js': 1,
	'client/dedalo/core/area_maintenance/widgets/publication_api/js/render_publication_api.js': 2,
	'client/dedalo/core/area_maintenance/widgets/publication_hosts/js/publication_hosts.js': 1,
	'client/dedalo/core/area_maintenance/widgets/unit_test/js/render_unit_test.js': 1,
	'client/dedalo/core/common/js/data_manager.js': 2,
	'client/dedalo/core/common/js/ui.js': 3,
	'client/dedalo/core/common/js/utils/util.js': 5,
	'client/dedalo/core/component_3d/js/view_default_edit_3d.js': 4,
	'client/dedalo/core/component_3d/js/view_default_list_3d.js': 2,
	'client/dedalo/core/component_3d/js/view_mini_list_3d.js': 2,
	'client/dedalo/core/component_3d/js/view_text_list_3d.js': 2,
	'client/dedalo/core/component_av/js/view_default_edit_av.js': 4,
	'client/dedalo/core/component_av/js/view_default_list_av.js': 2,
	'client/dedalo/core/component_av/js/view_mini_list_av.js': 2,
	'client/dedalo/core/component_av/js/view_player_edit_av.js': 3,
	'client/dedalo/core/component_av/js/view_text_list_av.js': 2,
	'client/dedalo/core/component_av/js/view_viewer_edit_av.js': 2,
	'client/dedalo/core/component_email/js/component_email.js': 1,
	'client/dedalo/core/component_email/js/render_edit_component_email.js': 2,
	'client/dedalo/core/component_geolocation/js/component_geolocation.js': 1,
	'client/dedalo/core/component_image/js/component_image.js': 2,
	'client/dedalo/core/component_image/js/vector_editor.js': 4,
	'client/dedalo/core/component_image/js/view_default_edit_image.js': 1,
	'client/dedalo/core/component_image/js/view_default_list_image.js': 2,
	'client/dedalo/core/component_image/js/view_mini_image.js': 2,
	'client/dedalo/core/component_image/js/view_mosaic_list_image.js': 2,
	'client/dedalo/core/component_image/js/view_text_list_image.js': 2,
	'client/dedalo/core/component_image/js/view_viewer_image.js': 2,
	'client/dedalo/core/component_iri/js/render_edit_component_iri.js': 1,
	'client/dedalo/core/component_json/js/view_collapse_list_json.js': 1,
	'client/dedalo/core/component_json/js/view_default_edit_json.js': 1,
	'client/dedalo/core/component_media_common/js/media_url.js': 1,
	'client/dedalo/core/component_pdf/js/view_default_edit_pdf.js': 2,
	'client/dedalo/core/component_pdf/js/view_text_list_pdf.js': 1,
	'client/dedalo/core/component_svg/js/view_default_edit_svg.js': 2,
	'client/dedalo/core/component_svg/js/view_text_list_svg.js': 2,
	'client/dedalo/core/dd_grid/js/render_list_dd_grid.js': 4,
	'client/dedalo/core/dd_grid/js/view_table_dd_grid.js': 4,
	'client/dedalo/core/inspector/js/render_inspector.js': 2,
	'client/dedalo/core/login/js/login.js': 5,
	'client/dedalo/core/login/js/render_login.js': 1,
	'client/dedalo/core/login/saml/js/saml.js': 1,
	'client/dedalo/core/menu/js/render_menu_tree.js': 2,
	'client/dedalo/core/menu/js/view_default_edit_menu.js': 1,
	'client/dedalo/core/page/js/index.js': 1,
	'client/dedalo/core/page/js/job_tray.js': 1,
	'client/dedalo/core/page/js/page.js': 2,
	'client/dedalo/core/services/service_ckeditor/js/service_ckeditor.js': 2,
	'client/dedalo/core/services/service_upload/js/render_edit_service_upload_queue.js': 3,
	'client/dedalo/core/ts_object/js/ts_object.js': 1,
	'client/dedalo/core/widgets/dd/user_activity/js/render_user_activity.js': 1,
	'tools/tool_diffusion/js/render_tool_diffusion.js': 3,
	'tools/tool_error_report/js/render_tool_error_report.js': 2,
	'tools/tool_export/js/flat_table.js': 2,
	'tools/tool_export/js/render_tool_export.js': 1,
	'tools/tool_identify/js/render_tool_identify.js': 1,
	'tools/tool_image_rotation/js/render_tool_image_rotation.js': 3,
	'tools/tool_posterframe/js/render_tool_posterframe.js': 3,
	'tools/tool_qr/js/render_tool_qr.js': 1,
	'tools/tool_sitebuilder/js/sitebuilder_controller.js': 2,
};

describe('every client URL sink is accounted for (RCX-164)', () => {
	const corpus = urlSinkCorpus();
	const census = censusRawUrlSinks(corpus);

	test('the census sees what it must (anti-vacuity)', () => {
		expect(countRawUrlSinks('link_node.href = entries[i].iri')).toBe(1);
		expect(countRawUrlSinks("a.setAttribute('href', value)")).toBe(1);
		expect(countRawUrlSinks('window.open(url, "_blank")')).toBe(1);
		expect(countRawUrlSinks('img.src = safe_url(x)')).toBe(0);
		expect(countRawUrlSinks("a.href = 'https://dedalo.dev/'")).toBe(0);
		expect(countRawUrlSinks('// link.href = x')).toBe(0);
		expect(corpus.length).toBeGreaterThan(500);
		expect(Object.keys(census).length).toBeGreaterThan(20);
	});

	test('the component_iri LIST view has no raw sink (record-authored IRIs)', () => {
		expect(census['client/dedalo/core/component_iri/js/render_list_component_iri.js'] ?? 0).toBe(0);
		expect(read('client/dedalo/core/component_iri/js/render_list_component_iri.js')).toContain(
			'safe_url(entries[i].iri)',
		);
	});

	test('the raw sink counts equal the ratchet, file by file (exact, shrink-only)', () => {
		const drift: string[] = [];
		for (const file of new Set([...Object.keys(census), ...Object.keys(RAW_URL_SINK_RATCHET)])) {
			const seen = census[file] ?? 0;
			const allowed = RAW_URL_SINK_RATCHET[file] ?? 0;
			if (seen > allowed) {
				drift.push(
					`${file}: ${seen} raw URL sinks, ratchet ${allowed} — route the new one through safe_url / the ui href|src factory`,
				);
			} else if (seen < allowed) {
				drift.push(
					`${file}: ${seen} raw URL sinks, ratchet ${allowed} — lower it (shrink-only, exact)`,
				);
			}
		}
		expect(drift).toEqual([]);
	});
});
