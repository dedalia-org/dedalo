/**
 * publication_hosts CLIENT LABELS: the keys the publication_hosts widget resolves
 * DYNAMICALLY. labels_tripwire scans only static `get_label.x` /
 * `get_label['x']` references, so these keys are invisible to it:
 *   - `publication_hosts_check_<id>` through check_row(…, 'publication_hosts') — for every
 *     fixed check id AND every decorator check id (phase 5: media_copy);
 *   - `publication_hosts_lead` through the System Map's map_tool_desc;
 *   - the phase-6 probe fact labels through probe_view.js probe_facts (its own keys,
 *     read off a full probe — never copied here);
 *   - the Probe media lines through probe_view.js media_probe_lines (C10 S3 #5: every key it
 *     asks for, recorded off probes covering each branch — never copied here).
 * Each key must be defined in master.json and translated in every catalog except
 * the master-source lang. CHECK_IDS IS host_status.ts HOST_CHECK_IDS (imported, never
 * copied): a new id ships red here until its label exists.
 */
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import {
	media_probe_lines,
	probe_facts,
} from '../../client/dedalo/core/area_maintenance/widgets/publication_hosts/js/probe_view.js';
import { MASTER_SOURCE_LANG } from '../../src/core/labels/catalog.ts';
import {
	DECORATOR_CHECK_IDS,
	HOST_CHECK_IDS,
} from '../../src/core/publication_host/host_status.ts';

const LABELS_DIR = resolve(import.meta.dir, '../../src/core/labels');

// THE engine's lists, imported: a new HostCheck id without its label reds this gate.
const CHECK_IDS = [...HOST_CHECK_IDS, ...DECORATOR_CHECK_IDS];
/**
 * The checks that carry a note (read through check_row as `publication_hosts_note_<id>`): the
 * Bun pin; why a one-machine agent is unreachable after its install, and why its media
 * directory reads `absent` (C6 campaign: both rows were red with no word of the fix).
 */
const NOTE_CHECK_IDS = ['bun_version', 'media_mount', 'reachable'] as const;
/**
 * Notes keyed by STATE (check_row's `<prefix>_note_<id>_<state>`): a public gate that is unknown is
 * unexplained otherwise (C7/C8: "UNKNOWN unproven" on every fresh host).
 */
const STATE_NOTE_KEYS = [
	'publication_hosts_note_public_gate_unknown',
	// C8 S1 F1 / C10: unknown = a fact the agent could not read, and what proves it then
	'publication_hosts_note_media_web_traversable_unknown',
	// C10: blocked = a level closed to the web server's account, and where the setfacl line is
	'publication_hosts_note_media_web_traversable_blocked',
] as const;
const PROBE_FACT_KEYS = probe_facts({
	public_probe: { state: 'failed', at: 'x', detail: 'y' },
}).map(([key]) => key);
/** Every key media_probe_lines asks the dictionary for, over probes that take each branch. */
const MEDIA_PROBE_KEYS = (() => {
	const asked = new Set<string>();
	const labels = new Proxy({} as Record<string, string>, {
		get: (_target, key) => {
			if (typeof key === 'string') asked.add(key);
			return undefined;
		},
	});
	const base = {
		mode: 'shared',
		root: '/srv/m',
		present: true,
		read_only: true,
		pub_readable: true,
		web_traversable: true,
		web_account: 'www-data',
		publication_dir: true,
		own_filesystem: true,
		pub_markers: 1,
		problems: ['x'],
	};
	for (const probe of [
		base,
		{ ...base, mode: 'copy', present: false, problems: [] },
		{ ...base, mode: 'none', root: null, pub_markers: null, web_traversable: null },
	])
		media_probe_lines(probe, labels);
	return [...asked].sort();
})();
const DYNAMIC_KEYS = [
	...CHECK_IDS.map((id) => `publication_hosts_check_${id}`),
	'publication_hosts_lead',
	...PROBE_FACT_KEYS,
	// check_row's `<prefix>_note_<id>`: what a row that is not ok says under its state.
	...NOTE_CHECK_IDS.map((id) => `publication_hosts_note_${id}`),
	...STATE_NOTE_KEYS,
];
/** What the coverage loops read: the list above plus the Probe media keys (some are shared). */
const RESOLVED_KEYS = [
	...new Set([
		...DYNAMIC_KEYS,
		// `yes` / `no` are the generic words, catalogued with the rest of the program
		...MEDIA_PROBE_KEYS.filter((key) => key !== 'yes' && key !== 'no'),
	]),
];

const readJson = (path: string): Record<string, string> =>
	JSON.parse(readFileSync(path, 'utf8')) as Record<string, string>;

describe('publication_hosts client labels', () => {
	const master = readJson(join(LABELS_DIR, 'master.json'));

	test('every dynamically resolved key is defined in the master', () => {
		// corpus floor: at least the 11 phase-3 check ids + media_copy + the lead, so an emptied list cannot pass vacuously
		expect(CHECK_IDS.length).toBeGreaterThanOrEqual(12);
		expect(CHECK_IDS).toContain('media_copy');
		expect(PROBE_FACT_KEYS).toHaveLength(2);
		expect(DYNAMIC_KEYS).toHaveLength(
			CHECK_IDS.length +
				1 +
				PROBE_FACT_KEYS.length +
				NOTE_CHECK_IDS.length +
				STATE_NOTE_KEYS.length,
		);
		for (const id of NOTE_CHECK_IDS) expect(CHECK_IDS as readonly string[]).toContain(id);
		// each note names where its fix is explained
		expect(master.publication_hosts_note_media_mount).toContain(
			'publication_host_troubleshooting/#init-account-media-access',
		);
		expect(master.publication_hosts_note_reachable).toContain(
			'publication_host_troubleshooting/#panel-reachable-group',
		);
		// the Probe media lines ask for 17 keys, own or shared (probes covering every branch)
		expect(MEDIA_PROBE_KEYS.length).toBeGreaterThanOrEqual(17);
		expect(RESOLVED_KEYS.filter((key) => master[key] === undefined)).toEqual([]);
	});

	// C6 RHEL 10 F11: with no host paired the panel said "Pair one on this server with
	// <command>" — a command with no arguments — beside a draft whose install pairs by itself.
	test('the empty panel names the install that pairs by itself BEFORE the hand command, in every language', () => {
		let read = 0;
		for (const name of ['master.json', ...readdirSync(join(LABELS_DIR, 'catalog')).sort()]) {
			const catalog = readJson(
				name === 'master.json' ? join(LABELS_DIR, name) : join(LABELS_DIR, 'catalog', name),
			);
			const note = catalog.publication_hosts_none;
			if (note === undefined) continue; // the master-source lang: a sparse override
			read += 1;
			const button = catalog.publication_hosts_new_title ?? master.publication_hosts_new_title;
			expect(button, name).toBeTruthy();
			const at = note.indexOf(button as string);
			const command = note.indexOf('${command}');
			expect(at, `${name}: the note names its own "${button}"`).toBeGreaterThanOrEqual(0);
			expect(command, name).toBeGreaterThan(at);
			// the command is explained (something follows it): never the note's last word
			expect(note.length - (command + '${command}'.length), name).toBeGreaterThan(10);
			expect(catalog.publication_hosts_lead, name).toContain(button as string);
		}
		expect(read).toBeGreaterThanOrEqual(18);
		expect(master.publication_hosts_none).not.toContain('Pair one on this server with');
		expect(master.publication_hosts_lead).not.toContain('paired on the command line');
	});

	// C10 (C9 F4): the agent now computes the web server's access (ACL, groups); the unknown note may no
	// longer say it reads only the permission bits, and the blocked note points at the setfacl line.
	test('media_web_traversable notes: unknown no longer claims bits-only; blocked names setfacl, in every language', () => {
		expect(master.publication_hosts_note_media_web_traversable_unknown).not.toContain(
			'permission bits, which do not show',
		);
		expect(master.publication_hosts_note_media_web_traversable_unknown).toContain('access list');
		let read = 0;
		for (const name of ['master.json', ...readdirSync(join(LABELS_DIR, 'catalog')).sort()]) {
			const catalog = readJson(
				name === 'master.json' ? join(LABELS_DIR, name) : join(LABELS_DIR, 'catalog', name),
			);
			const blocked = catalog.publication_hosts_note_media_web_traversable_blocked;
			if (blocked === undefined) continue; // the master-source lang: a sparse override
			read += 1;
			expect(blocked, name).toContain('setfacl');
			expect(catalog.publication_hosts_note_media_web_traversable_unknown, name).not.toContain(
				'setfacl)',
			);
		}
		expect(read).toBeGreaterThanOrEqual(18);
	});

	test('every dynamically resolved key is translated in every non-master catalog', () => {
		const gaps: string[] = [];
		const scanned: string[] = [];
		for (const name of readdirSync(join(LABELS_DIR, 'catalog')).sort()) {
			const lang = name.replace('.json', '');
			if (lang === MASTER_SOURCE_LANG) continue;
			const catalog = readJson(join(LABELS_DIR, 'catalog', name));
			scanned.push(lang);
			for (const key of RESOLVED_KEYS) {
				if (catalog[key] === undefined) gaps.push(`${lang}:${key}`);
			}
		}
		// corpus floor: the 17 non-master catalogs exist and were read
		expect(scanned.length).toBeGreaterThanOrEqual(17);
		expect(gaps).toEqual([]);
	});

	/**
	 * Owner decision 2026-11-30: the guided install CREATES the APIs' read-only account. The draft
	 * form's help under "Databases" went on saying that it ASKS for one (C7 campaign, every run).
	 * Held where it can drift: the master sentence, the widget's own fallback (the same sentence, or
	 * a server without the catalog says the old thing), and each catalog — none may still carry the
	 * sentence it had when the install asked.
	 */
	test("the draft form's database help says the guided install CREATES the read-only account, in every language", () => {
		const KEY = 'publication_hosts_draft_databases_help';
		const master = JSON.parse(readFileSync(join(LABELS_DIR, 'master.json'), 'utf8')) as Record<
			string,
			string
		>;
		expect(master[KEY]).toContain(
			'the guided install creates, on the publication server, a read-only account of its own, never the one Dédalo uses',
		);
		expect(master[KEY]).not.toMatch(/asks,? (on the publication server,? )?for a read-only/);
		const widget = readFileSync(
			resolve(
				import.meta.dir,
				'../../client/dedalo/core/area_maintenance/widgets/publication_hosts/js/render_new_host.js',
			),
			'utf8',
		);
		expect(widget).toContain(`'${(master[KEY] as string).replace(/'/g, "\\'")}'`);
		const ASKED: Record<string, string> = {
			'lg-ara': 'يطلب، على خادم النشر',
			'lg-ben': 'অ্যাকাউন্ট চায়',
			'lg-cat': 'demana, al servidor',
			'lg-chi': '要求一个专用的只读账户',
			'lg-deu': 'fragt auf dem Veröffentlichungsserver nach',
			'lg-ell': 'ζητά, στον διακομιστή',
			'lg-eus': 'kontu propio bat eskatzen du',
			'lg-fra': 'demande, sur le serveur',
			'lg-hin': 'खाता माँगता है',
			'lg-ita': 'chiede, sul server',
			'lg-jpn': 'アカウントを尋ねます',
			'lg-kor': '계정을 요청하며',
			'lg-nep': 'खाता माग्छ',
			'lg-por': 'pede, no servidor',
			'lg-rus': 'запрашивает на сервере публикации',
			'lg-spa': 'pide, en el servidor',
			'lg-urd': 'اکاؤنٹ مانگتی ہے',
		};
		const catalogs = readdirSync(join(LABELS_DIR, 'catalog'))
			.filter((file) => file.endsWith('.json'))
			.map((file) => file.replace(/\.json$/, ''))
			.filter((lang) => lang !== MASTER_SOURCE_LANG);
		// every catalog is judged: a language added later must be added here too
		expect(catalogs.sort()).toEqual(Object.keys(ASKED).sort());
		for (const lang of catalogs) {
			const text = (
				JSON.parse(readFileSync(join(LABELS_DIR, 'catalog', `${lang}.json`), 'utf8')) as Record<
					string,
					string
				>
			)[KEY];
			expect([lang, typeof text, text?.includes(ASKED[lang] as string)]).toEqual([
				lang,
				'string',
				false,
			]);
		}
	});

	test('the widget resolves check labels through the publication_hosts prefix (anti-vacuity)', () => {
		const area = resolve(import.meta.dir, '../../client/dedalo/core/area_maintenance');
		const render = readFileSync(
			join(area, 'widgets/publication_hosts/js/render_publication_hosts.js'),
			'utf8',
		);
		expect(render).toContain("check_row(facts, check, 'publication_hosts')");
		const shared = readFileSync(
			join(area, 'widgets/update_code/js/render_update_status.js'),
			'utf8',
		);
		expect(shared).toContain("get_label[label_prefix + '_check_' + check.id]");
	});

	test('the System Map resolves the lead through map_tool_desc', () => {
		const map = readFileSync(
			resolve(
				import.meta.dir,
				'../../client/dedalo/core/area_maintenance/js/render_area_maintenance.js',
			),
			'utf8',
		);
		expect(map).toMatch(/publication_hosts\s*:\s*get_label\.publication_hosts_lead\b/);
	});
});
