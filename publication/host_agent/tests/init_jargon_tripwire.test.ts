/**
 * INTERNAL WORDS STAY INTERNAL (clarity plan §3.4) — the gate of the closed list itself
 * (tests/fixtures/init_jargon.ts), and its census over what the item censuses of
 * tests/init_compare.test.ts and tests/init_run.test.ts do not build: every pairing item, the
 * shared option wording, and a decision as the report and the terminal render it.
 *
 * Proved by planted mutations: each entry of the list catches a sentence `provision init` really
 * printed before 2026-11-28, and lets the plain rewrite through.
 */
import { describe, expect, test } from 'bun:test';
import { explainProblems } from '../src/provision/init/item_rules';
import {
	BY_HAND,
	BY_HAND_ONLY,
	BY_HAND_ONLY_STOP,
	leaveIt,
	WHY_KEYS,
	whyOf,
} from '../src/provision/init/item_text';
import {
	PACKAGE_REMOVE,
	pairItem,
	pairOneMachine,
	pairPlan,
	pairPortResult,
	writtenPackageItem,
} from '../src/provision/init/pair';
import {
	decideHint,
	decisionLines,
	leftLine,
	renderLists,
	renderNeedsAction,
} from '../src/provision/init/report';
import type { HostFacts, Item, WorkUnit } from '../src/provision/init/types';
import { derive } from '../src/provision/layout';
import { itemJargon, JARGON, jargonIn } from './fixtures/init_jargon';
import { tlsDeclaration, unixDeclaration } from './fixtures/provision_declaration';

/* ── the list itself ─────────────────────────────────────────────────────────────── */

/** Sentences init printed before P2 (each a real line of compare.ts, draft.ts, pair.ts or run.ts). */
const WAS_PRINTED: readonly string[] = [
	'skipping leaves required items undone: web.logs, init.keep_ref',
	'the agent check (B4) did not run',
	'pairing (B5) refused',
	'no PHP-FPM is installed: v1 runs in its own PHP-FPM pool (decision A)',
	'where this instance lives (decision B)',
	'SELinux enforcing, policy targeted: labels will be managed (S9)',
	'create it on a terminal or by hand (guide §5)',
	"fapolicyd's trust has no 'file' backend — add it, then answer manual",
	'they run after provision.apply, answered manual: do it',
	'this name is already registered: answer replace, skip or manual',
	'recommended, not required: skip keeps it and the web server still runs',
	'option boolean: httpd_enable_homedirs lets httpd search every home directory',
	'option connect: httpd_can_network_connect lets httpd connect to any port (host-wide)',
	'socket: the MariaDB unix socket; tcp: host and port',
	"type the option you want ('act', 'manual')",
	'draft.work.service reads an EnvironmentFile init never reads',
	'INIT_BASE /var/lib/dedalo_publication_host_init is on /var (ext4), mounted noexec',
	'proxy_fcgi must be loaded; web.modules checks it',
	'then /home/x is made root:root (home.root)',
	'proposed (host.web is open)',
	'1 item(s) need your decision before anything is done: declaration.vhost',
	'still open: web.vhost.5e816c0f',
];

/** What the same things say now: none may be caught. */
const PLAIN: readonly string[] = [
	'the agent check did not run',
	'the manual guide applies',
	'you add the two lines yourself (they are shown above) and reload the web server',
	'init does not do this one and shows you the commands',
	'if MariaDB is on another host, choose TCP and type its host and port',
	'Leave the logs where they are',
	"the draft's work block reads an EnvironmentFile init never reads",
	'dedalo-ts@museum.service reads an EnvironmentFile init never reads',
	'provision apply is refused',
	'web.nginx_map = conf_d (nginx -T: conf.d is included inside http{})',
	'to answer it without being asked: --decide web.vhost.5e816c0f=<act | manual>',
	'without a terminal it stays open until: --decide declaration.vhost=manual',
	'a new one (new passphrase), if a work host must pair again: --decide pair.package=again',
	'skip the kernel upgrade and the host stays unsupported',
	'the socket is 0660; type the password twice',
];

describe('the closed list', () => {
	test.each(WAS_PRINTED)('catches %p', (line) => {
		expect(jargonIn(line).length).toBeGreaterThan(0);
	});

	test.each(PLAIN)('lets %p through', (line) => {
		expect(jargonIn(line)).toEqual([]);
	});

	test('every entry of the list catches at least one of the old lines (no dead pattern)', () => {
		for (const row of JARGON)
			expect(
				WAS_PRINTED.some((line) => row.pattern.test(line)),
				row.what,
			).toBe(true);
	});
});

/* ── the shared wording and the pairing items ────────────────────────────────────── */

const UNIX = derive(unixDeclaration());
const TLS = derive(tlsDeclaration());
const ACCOUNTS: HostFacts['accounts'] = {
	users: [
		{ name: 'dedalo', uid: 1001, gid: 1001, home: '/opt/dedalo', shell: '/usr/sbin/nologin' },
		{ name: 'other', uid: 1002, gid: 1002, home: '/home/other', shell: '/bin/sh' },
	],
	groups: [
		{ name: 'dedalo', gid: 1001, members: [] },
		{ name: 'other', gid: 1002, members: [] },
	],
};
function unit(over: Partial<WorkUnit> = {}): WorkUnit {
	return {
		unit: 'dedalo-ts',
		user: 'dedalo',
		group: 'dedalo',
		checkout: '/opt/dedalo/master_dedalo',
		bun: '/opt/dedalo/.bun/bin/bun',
		env: { DEDALO_PRIVATE_DIR: '/opt/dedalo/private' },
		privateDir: '/opt/dedalo/private',
		privateUid: 1001,
		fragmentPending: false,
		...over,
	};
}
const ARGS = { pairName: 'museum_org', noPair: false };
const facts = (work: WorkUnit[]) => ({ work, accounts: ACCOUNTS });

/** One pairing item per branch of pair.ts (pairItem's five plans, the written package's three states). */
function pairingItems(): Item[] {
	const draftUnit = unit({ unit: 'draft.work', origin: 'draft' } as Partial<WorkUnit>);
	const planned = pairItem(pairPlan(TLS, facts([]), ARGS), TLS);
	const path = '/var/lib/dedalo_publication_host_init/x/museum_org.pairing';
	return [
		pairItem(pairPlan(UNIX, facts([unit()]), ARGS), UNIX),
		pairItem(pairPlan(UNIX, facts([draftUnit]), ARGS), UNIX),
		pairItem(pairPlan(UNIX, facts([]), ARGS), UNIX),
		pairItem(pairPlan(UNIX, facts([unit()]), { ...ARGS, noPair: true }), UNIX),
		planned,
		pairItem(pairPlan(UNIX, facts([unit({ fragmentPending: true })]), ARGS), UNIX),
		pairItem(pairPlan(UNIX, facts([unit({ user: 'other', privateUid: 1002 })]), ARGS), UNIX),
		pairItem(pairPlan(UNIX, facts([{ ...draftUnit, user: 'root' }]), ARGS), UNIX),
		pairItem(
			pairPlan(UNIX, facts([unit()]), ARGS, {
				environmentFiles: new Map([['dedalo-ts', ['/opt/dedalo/private/.env']]]),
			}),
			UNIX,
		),
		pairItem(
			pairPlan(UNIX, facts([draftUnit]), ARGS, {
				environmentFiles: new Map([['draft.work', ['/x/.env']]]),
			}),
			UNIX,
		),
		writtenPackageItem(planned, path, { present: false, contact: null, removeAsked: false }),
		writtenPackageItem(planned, path, { present: true, contact: null, removeAsked: false }),
		writtenPackageItem(planned, path, { present: true, contact: null, removeAsked: true }),
		writtenPackageItem(planned, path, {
			present: true,
			contact: { action: 'apply_rules', ts: '2026-11-28T10:00:00.000Z' },
			removeAsked: false,
		}),
	];
}

describe('the pairing items and the shared wording', () => {
	test('every pairing item explains itself and holds no word of the list', () => {
		const items = pairingItems();
		expect(new Set(items.map((item) => `${item.id}/${item.list}`)).size).toBeGreaterThanOrEqual(6);
		expect(
			items.flatMap((item) => explainProblems(item).map((problem) => `${item.id}: ${problem}`)),
		).toEqual([]);
		expect(items.flatMap(itemJargon)).toEqual([]);
		// The one pairing decision that recommends nothing says why, and Enter takes nothing there.
		const open = items.filter(
			(item) => item.list === 'decision' && item.noRecommendation !== undefined,
		);
		expect(open.map((item) => item.id)).toEqual(['pair.engine', 'pair.engine']);
		// The draft's work block is never called a unit: no `.service` on a name that is not one.
		expect(items.map((item) => item.title).filter((title) => title.includes('draft.work'))).toEqual(
			[],
		);
		expect(
			items.some((item) => item.title.includes("the draft's work block reads an EnvironmentFile")),
		).toBe(true);
		// The removal of the package — a secret — is the pairing's one typed confirmation.
		const remove = items
			.flatMap((item) => item.options ?? [])
			.filter((option) => option.confirm === 'typed');
		expect([...new Set(remove.map((option) => option.id))]).toEqual([PACKAGE_REMOVE]);
	});

	test('the pairing why keys are proved here (tests/init_compare.test.ts names them as not reached there)', () => {
		const whys = new Set(
			pairingItems()
				.filter((item) => item.list === 'decision')
				.map((item) => item.why),
		);
		for (const key of ['pair.engine', 'pair.instructions', 'pair.package'])
			expect(whys.has(whyOf(key)), key).toBe(true);
		expect(
			WHY_KEYS.every(
				(key) => (whyOf(key.endsWith('.') ? `${key}0123abcd` : key) ?? '').length > 30,
			),
		).toBe(true);
	});

	test('the answers the pairing command itself brings back (already registered, registered under another name)', () => {
		const invocation = {
			user: 'dedalo',
			bun: '/b/bun',
			checkout: '/c',
			verb: 'add' as const,
			name: 'museum_org',
			fragment: '/f',
			dryRun: false,
			env: {},
			publicUrl: null,
		};
		const ports = (stderr: string) => ({
			exec: { pairAsEngine: () => ({ code: 3, stdout: '', stderr }) },
			io: { readRootFile: () => 'pair-token-not-a-secret-0123456789abcdefghijk' },
			sanitize: (line: string) => line,
		});
		const outcomes = [
			pairOneMachine(
				invocation,
				UNIX,
				ports("publication host 'museum_org' is already registered. Use `replace`"),
			),
			pairOneMachine(invocation, UNIX, ports("this agent is already registered as 'old_name'")),
		];
		const options = outcomes.flatMap((outcome) =>
			outcome.kind === 'decision' ? outcome.options : [],
		);
		expect(options.map((option) => option.id).sort()).toEqual([
			'manual',
			'manual',
			'replace',
			'skip',
			'skip',
		]);
		expect(options.flatMap((option) => [option.label, option.effect]).flatMap(jargonIn)).toEqual(
			[],
		);
		for (const option of options) expect(option.effect.length).toBeGreaterThan(30);
		expect(outcomes.flatMap((outcome) => jargonIn(pairPortResult(outcome).reason ?? ''))).toEqual(
			[],
		);
	});

	test('the shared options: each says what it does, in words', () => {
		const shared = [
			BY_HAND,
			BY_HAND_ONLY,
			BY_HAND_ONLY_STOP,
			leaveIt('nothing is changed and the install goes on'),
		];
		expect(shared.flatMap((option) => [option.label, option.effect]).flatMap(jargonIn)).toEqual([]);
		// The three by-hand answers differ in what happens to the REST of the run: they must say so.
		expect(BY_HAND.effect).toContain('goes on with everything that does not depend on it');
		expect(BY_HAND_ONLY_STOP.effect).toContain('changes nothing on this server until it is done');
		expect(BY_HAND_ONLY.effect).toContain('finishes everything else');
	});
});

/* ── what the report and the terminal add around an item ─────────────────────────── */

describe('the rendering adds no internal word', () => {
	const items = pairingItems().filter((item) => item.list === 'decision');

	test('a decision block, the summary line and the needs-action list: an id only in the --decide hint', () => {
		expect(items.length).toBeGreaterThan(3);
		for (const interactive of [true, false]) {
			const lines = renderLists(items, { interactive });
			expect(lines.flatMap(jargonIn)).toEqual([]);
			// Each decision names its id exactly once, in its hint.
			for (const item of new Set(items.map((row) => row.id))) {
				expect(
					lines
						.filter((line) => line.includes(item))
						.every((line) => line.includes(`--decide ${item}=`)),
				).toBe(true);
			}
			expect(jargonIn(leftLine(items, interactive))).toEqual([]);
		}
		expect(renderNeedsAction(items, 'sh install.sh x').flatMap(jargonIn)).toEqual([]);
		for (const item of items) {
			expect(decisionLines(item, '  ').flatMap(jargonIn)).toEqual([]);
			expect(decideHint(item)).toContain(`--decide ${item.id}=`);
		}
	});

	test('planted: an id or a code leaking into the rendering is caught', () => {
		const item = items[0] as Item;
		expect(jargonIn(`  [${item.id}] ${item.title}`).length).toBeGreaterThan(0);
		expect(jargonIn(`      manual: ${item.options?.[0]?.label}`).length).toBeGreaterThan(0);
	});
});
