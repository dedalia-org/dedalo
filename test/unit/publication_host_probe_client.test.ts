/**
 * publication_hosts client — the public-URL probe (phase 6). The pure decision (which probe
 * facts a host row shows) is imported and exercised; the render wiring is pinned at the
 * source level (vanilla JS, no DOM here — the DOM behaviour is
 * client/dedalo/test/client/js/test_publication_hosts.js, `bun run test:client`).
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	media_probe_lines,
	probe_facts,
} from '../../client/dedalo/core/area_maintenance/widgets/publication_hosts/js/probe_view.js';
import { isMediaProbe } from '../../src/core/publication_host/agent_client.ts';

const DIR = join(
	import.meta.dir,
	'../../client/dedalo/core/area_maintenance/widgets/publication_hosts/js',
);
const render = readFileSync(join(DIR, 'render_publication_hosts.js'), 'utf8');

describe('public probe client', () => {
	test('probe_facts: when it was probed, and the detail only when there is one', () => {
		const probe = {
			state: 'failed',
			at: '2026-10-05T10:00:00.000Z',
			published_status: 200,
			unpublished_status: 200,
			detail: 'the gate is OPEN',
		};
		expect(probe_facts({ public_probe: probe })).toEqual([
			['publication_hosts_probe_at', 'Last public probe', '2026-10-05T10:00:00.000Z'],
			['publication_hosts_probe_detail', 'Public gate detail', 'the gate is OPEN'],
		]);
		expect(probe_facts({ public_probe: { ...probe, detail: null, at: null } })).toEqual([
			['publication_hosts_probe_at', 'Last public probe', ''],
		]);
		expect(probe_facts({ public_probe: null })).toEqual([]);
		expect(probe_facts({ probe: { published: 'a', unpublished: 'b' } })).toEqual([]);
		expect(probe_facts(null)).toEqual([]);
	});

	test('render shows the facts as TEXT (fact_row) and mounts the button through the ONE action path, no confirm', () => {
		expect(render).toContain("from './probe_view.js'");
		expect(render).toContain('probe_facts(host)');
		expect(render).toContain('render_probe_public(self, host, actions, body_response)');
		const start = render.indexOf('const render_probe_public');
		const block = render.slice(start, render.indexOf('//end render_probe_public', start));
		expect(start).toBeGreaterThan(0);
		expect(block.length).toBeGreaterThan(200);
		expect(block).toContain('run_action(self, {');
		expect(block).toContain("action: 'probe_public'");
		expect(block).toContain('options: { name: host.name }');
		expect(block).toContain('confirm_text: null');
		expect(block).not.toContain('innerHTML');
	});
});

/**
 * The agent's media.probe shape guard (agent_client.ts isMediaProbe). `web_traversable`
 * (T0-6): every dir from the media root to `.publication/pub` has o+x, so the web server
 * can stat a marker — `false` means every published file 404s. REQUIRED: the agent channel
 * has no skew window to carry (TS-era beta, engine + agent ship from one tree — the
 * `served_apis` precedent, WC-2026-10-09-publication-host-v2-only-site).
 */
describe('media.probe shape guard: web_traversable', () => {
	const probe = {
		mode: 'copy',
		root: '/srv/pub_media',
		present: true,
		read_only: false,
		pub_readable: true,
		web_traversable: true,
		web_account: 'www-data',
		publication_dir: true,
		own_filesystem: true,
		pub_markers: 3,
		problems: [],
	};

	test('true, false and null (unmeasured) are accepted', () => {
		for (const web_traversable of [true, false, null]) {
			expect(isMediaProbe({ ...probe, web_traversable })).toBe(true);
		}
	});

	// Review febefad040 F3: the two facts the panel tells "nothing published" from "not mounted" by.
	test('publication_dir and own_filesystem: true, false and null are accepted; absent and a non-boolean are refused', () => {
		for (const field of ['publication_dir', 'own_filesystem'] as const) {
			for (const value of [true, false, null]) {
				expect(isMediaProbe({ ...probe, [field]: value })).toBe(true);
			}
			const { [field]: _absent, ...older } = probe;
			expect(isMediaProbe(older)).toBe(false);
			for (const value of ['yes', 1, 0, {}, undefined]) {
				expect(isMediaProbe({ ...probe, [field]: value })).toBe(false);
			}
		}
	});

	// C10: the account web_traversable was judged for — a string, or null when not measured.
	test('web_account: a string and null are accepted; absent and a non-string are refused', () => {
		for (const web_account of ['www-data', 'apache', null]) {
			expect(isMediaProbe({ ...probe, web_account })).toBe(true);
		}
		const { web_account: _absent, ...older } = probe;
		expect(isMediaProbe(older)).toBe(false);
		for (const web_account of [true, 33, {}, undefined]) {
			expect(isMediaProbe({ ...probe, web_account })).toBe(false);
		}
	});

	test('absent (an agent that predates it) and a non-boolean are refused', () => {
		const { web_traversable: _absent, ...older } = probe;
		expect(isMediaProbe(older)).toBe(false);
		for (const web_traversable of ['yes', 1, 0, {}, undefined]) {
			expect(isMediaProbe({ ...probe, web_traversable })).toBe(false);
		}
	});
});

/**
 * C10 S3 #5 (C9 F8): Probe media printed `{ "host": …, "probe": { … } }` in the panel. It now
 * shows the server's sentence and then one labelled line per fact (media_probe_lines), the
 * problems last — never the JSON.
 */
describe('Probe media result: labelled facts, never raw JSON', () => {
	const probe = {
		mode: 'shared',
		root: '/srv/pub_media',
		present: true,
		read_only: true,
		pub_readable: false,
		web_traversable: false,
		web_account: 'www-data',
		publication_dir: true,
		own_filesystem: null,
		pub_markers: 3,
		problems: ["/srv does not let the web server's account www-data pass", 'second'],
	};

	test('one labelled line per fact, booleans in words, null said as not measured, problems last', () => {
		expect(media_probe_lines(probe, {})).toEqual([
			'Media mode: shared',
			'Media directory on the publication host: /srv/pub_media',
			'Media directory present: yes',
			'Media read-only: yes',
			'Publication folder (.publication) present: yes',
			'A filesystem is mounted on the media directory: not measured',
			'Publication markers readable by the agent: no',
			'Publication markers: 3',
			'Media reachable by the web server: no (www-data)',
			'Problems: 2',
			"- /srv does not let the web server's account www-data pass",
			'- second',
		]);
	});

	test('the catalog labels are used when the dictionary has them', () => {
		const lines = media_probe_lines(
			{ ...probe, problems: [] },
			{
				publication_hosts_check_media_mode: 'Modo de medios',
				publication_hosts_draft_media_shared: 'compartido',
				yes: 'sí',
				no: 'no',
				publication_hosts_probe_not_measured: 'no medido',
				publication_hosts_probe_problems: 'Problemas',
				publication_hosts_probe_no_problems: 'ninguno',
			},
		);
		expect(lines[0]).toBe('Modo de medios: compartido');
		expect(lines[2]).toBe('Media directory present: sí');
		expect(lines[5]).toBe('A filesystem is mounted on the media directory: no medido');
		expect(lines.at(-1)).toBe('Problemas: ninguno');
	});

	test('unmeasured web access names no account; a non-probe value yields no lines', () => {
		const lines = media_probe_lines(
			{ ...probe, web_traversable: null, web_account: null, root: null },
			{},
		);
		expect(lines).toContain('Media reachable by the web server: not measured');
		expect(lines).toContain('Media directory on the publication host: not measured');
		for (const value of [null, undefined, {}, 'x', { probe }])
			expect(media_probe_lines(value, {})).toEqual([]);
	});

	test('the Probe media button shows the sentence + the lines, never a JSON dump', () => {
		const start = render.indexOf('const button_probe = action_button(');
		const block = render.slice(start, render.indexOf('render_rollback(', start));
		expect(start).toBeGreaterThan(0);
		expect(block).toContain("action: 'probe'");
		expect(block).toContain("response_extension(api_response, 'msg')");
		expect(block).toContain('media_probe_lines(response_data(api_response)?.probe, get_label)');
		expect(block).not.toContain('JSON.stringify');
		expect(block).not.toContain('innerHTML');
	});
});
