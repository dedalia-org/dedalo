/**
 * The publication-host operator pages (docs/install/publication_host*.md, the list in
 * test/helpers/publication_host_docs.ts) state what `provision check` and `release.install`
 * actually enforce: an operator who follows them must not meet a refusal the pages never
 * warned about. And every item init can report has its troubleshooting anchor (clarity plan
 * principle 5), both directions.
 */
import { describe, expect, test } from 'bun:test';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { EXIT } from '../../publication/host_agent/src/provision/cli';
import {
	APACHE_MODULES,
	SELINUX_BOOLEANS,
	SELINUX_READ_ONLY_BOOLEANS,
} from '../../publication/host_agent/src/provision/exec_contract';
import {
	accountHostPart,
	PASSWORD_PLACEHOLDER,
	readOnlyAccountStatements,
} from '../../publication/host_agent/src/provision/init/api_config';
import { INIT_FLAGS } from '../../publication/host_agent/src/provision/init/args';
import {
	ITEM_ID_FAMILIES,
	ITEM_IDS,
} from '../../publication/host_agent/src/provision/init/compare';
import {
	KEPT_DIR_NAME,
	KEPT_INSTALL_NAME,
} from '../../publication/host_agent/src/provision/init/constants';
import {
	DEFAULTS,
	DRAFT_DECISION_IDS,
	draftServesV1,
} from '../../publication/host_agent/src/provision/init/draft';
import { parseDraft } from '../../publication/host_agent/src/provision/init/draft_schema';
import {
	DOCS_BASE,
	helpAnchor,
	helpUrl,
	REFUSAL_IDS,
	TROUBLESHOOTING_URL,
} from '../../publication/host_agent/src/provision/init/help';
import { OS_SUPPORT } from '../../publication/host_agent/src/provision/init/parse/os';
import {
	RECOMMENDED_MARK,
	TYPED_MARK,
} from '../../publication/host_agent/src/provision/init/report';
import {
	PREREQUISITE_STOP_TAIL,
	rerunCommand,
} from '../../publication/host_agent/src/provision/init/run';
import { TYPED_CONFIRM_PROMPT } from '../../publication/host_agent/src/provision/init/tty';
import {
	AUDIT_SCAN_BUDGET_BYTES,
	scanBoundWords,
} from '../../publication/host_agent/src/provision/init/types';
import type { HostDeclaration } from '../../publication/host_agent/src/provision/layout';
import {
	BUN_KERNEL_FLOOR,
	DECLARATION_KEY_ORDER,
	derive,
	FORBIDDEN_V1_USERS,
	fpmLayout,
	HOME_ROOT_MODE,
	INSTANCE_PATTERN,
	LISTEN_HOST_PATTERN,
	layoutPaths,
	listenHostProblem,
	MODES,
	NGINX_MAP_INCLUDE_PATH,
	PUBHOST_GROUP,
	SYSTEM_LAYOUT,
	SYSTEMD_FLOOR,
	V1_PHP_FLOOR,
	v2Sockets,
	webLogBase,
} from '../../publication/host_agent/src/provision/layout';
import { INIT_BASE, LOCK_WAIT_MS } from '../../publication/host_agent/src/provision/lock';
import { AGENT_TREE_WALK_CAP, v2EnvPath } from '../../publication/host_agent/src/provision/plan';
import { fpmPoolBody } from '../../publication/host_agent/src/provision/render/fpm_pool';
import {
	apacheWebInclude,
	PHP_HANDLER_PATTERN,
} from '../../publication/host_agent/src/provision/render/web_include';
import { parseDeclaration } from '../../publication/host_agent/src/provision/schema';
import { selinuxRules } from '../../publication/host_agent/src/provision/selinux';
import {
	selinuxModulePath,
	V2_TREE_TYPE,
} from '../../publication/host_agent/src/provision/selinux_module';
import {
	PUBLICATION_HOST_PAGES,
	publicationHostDocs,
	publicationHostPage,
} from '../helpers/publication_host_docs';

const repoRoot = join(import.meta.dir, '..', '..');
/** Every operator page as one text: a fact is held wherever it lives. */
const page = publicationHostDocs();
const example = JSON.parse(
	readFileSync(
		join(repoRoot, 'publication/host_agent/deploy/examples/instance.example.json'),
		'utf8',
	),
) as { listen: { host: string; port: number } };

/**
 * A changelog fragment's text wherever it lives: changes/unreleased/ until a release is
 * cut, then changes/<version>/ (`bun run changelog release` MOVES it) — a gate that names
 * the unreleased path goes red at every release cut.
 */
function fragmentText(name: string): string {
	const changes = join(repoRoot, 'changes');
	const found = readdirSync(changes, { withFileTypes: true })
		.filter((entry) => entry.isDirectory())
		.map((entry) => join(changes, entry.name, name))
		.filter((path) => existsSync(path));
	expect(found, `exactly one changes/*/${name}`).toHaveLength(1);
	return readFileSync(found[0] as string, 'utf8');
}

/** The text between two markers (the end marker excluded), in `text` (default: every page). */
function section(start: string, end: string, text: string = page): string {
	const from = text.indexOf(start);
	const to = text.indexOf(end, from + 1);
	if (from < 0 || to < 0) throw new Error(`no section ${start} … ${end}`);
	return text.slice(from, to);
}

function stepTwoDeclaration(): HostDeclaration {
	const block = page.match(/### 2\. Declare the instance[\s\S]*?```json\n([\s\S]*?)\n```/);
	if (!block?.[1]) throw new Error('step 2 has no json declaration');
	return JSON.parse(block[1]) as HostDeclaration;
}

/** The fenced block of `lang` that follows `marker`. */
function fenceAfter(marker: string, lang: string): string {
	const at = page.indexOf(marker);
	if (at < 0) throw new Error(`no ${marker}`);
	const open = page.indexOf(`\`\`\`${lang}\n`, at);
	const close = page.indexOf('\n```', open + 4 + lang.length);
	return page.slice(open + 4 + lang.length, close + 1);
}

/** DECLARATION_KEY_ORDER's shape: a key, and the keys inside it. */
type KeyOrder = { readonly [key: string]: KeyOrder | null };

/** Markdown table rows (first cell, every cell) of a section. */
function rows(text: string): string[][] {
	return text
		.split('\n')
		.filter((line) => line.startsWith('| ') && !line.startsWith('| ---'))
		.map((line) => line.slice(2, -2).split(' | '));
}

/**
 * The guided install's text: its reference page, the one-machine path, the concepts it links to
 * (the layouts) and the RHEL page. A fact these gates hold must stay on one of them.
 */
const GUIDED = (['init', 'oneMachine', 'concepts', 'rhel'] as const)
	.map((role) => publicationHostPage(role))
	.join('\n');

describe('publication host operator page', () => {
	test('every agent URL names an IPv4 literal the schema accepts (the cert SAN), never a hostname', () => {
		const hosts = [...page.matchAll(/https:\/\/([^/:\s]+):(\d+)\/publication\/host_agent/g)];
		expect(hosts.length).toBeGreaterThan(0);
		for (const [, host, port] of hosts) {
			expect(LISTEN_HOST_PATTERN.test(host!), `${host} is not a listen.host`).toBe(true);
			expect(`${host}:${port}`).toBe(`${example.listen.host}:${example.listen.port}`);
		}
	});

	test('every bracketed IPv6 agent URL names a listen.host the agent grammar accepts, as written (2026-11-25)', () => {
		// The IPv4 scan above cannot see `https://[fd00:20::2]:8471/…` (its host class stops at the
		// first ':'), so the IPv6 example step 7 shows would go unchecked without this one. The
		// page writes the bracketed form a URL needs; the grammar judges the bare literal inside,
		// canonical spelling included — the doc must show what `listen.host` accepts.
		const hosts = [...page.matchAll(/https:\/\/\[([^\]\s]+)\]:(\d+)\/publication\/host_agent/g)];
		expect(hosts.length, 'step 7 shows the IPv6 health request').toBeGreaterThan(0);
		for (const [, host, port] of hosts) {
			expect(listenHostProblem(host), `${host} is not a listen.host`).toBeNull();
			expect(Number(port)).toBe(example.listen.port);
		}
		// Positive control: the same scan refuses a link-local example (zone-id-only, §2.2 of the spec).
		expect(listenHostProblem('fe80::2')).not.toBeNull();
	});

	test('step 3 says listen.host is an IPv4 address literal, no hostname, no wildcard', () => {
		expect(page).toMatch(/private IPv4\s+address/);
		expect(page).toMatch(/no hostname, no\s+wildcard/);
	});

	test('step 1 states the code-trust preconditions plan.ts refuses on', () => {
		expect(page).toMatch(/every parent directory/);
		expect(page).toMatch(/not a symbolic link/);
		expect(page).toContain('.test-tmp/');
		expect(page).toMatch(/a test scratch tree/);
	});

	test('step 2 declares BEFORE step 3 creates the accounts, and its declaration derives (one and two machines)', () => {
		expect(page.indexOf('### 2. Declare the instance')).toBeGreaterThan(0);
		expect(page.indexOf('### 3. Create the accounts')).toBeGreaterThan(
			page.indexOf('### 2. Declare the instance'),
		);
		const declared = stepTwoDeclaration();
		// Same keys as the committed one-machine example (derive() reads, the schema refuses unknown keys).
		const committed = JSON.parse(
			readFileSync(
				join(
					repoRoot,
					'publication/host_agent/deploy/examples/instance.single_machine.example.json',
				),
				'utf8',
			),
		) as Record<string, unknown>;
		// The manual path declares the optional `site` (decision A: apply writes the v1 pool and
		// the web include); every other key is the committed one-machine example's.
		expect(Object.keys(declared).sort()).toEqual([...Object.keys(committed), 'site'].sort());
		const one = derive(declared);
		const { engine_group: _socketOnly, ...rest } = declared;
		derive({ ...rest, listen: { kind: 'tls', host: '10.20.0.2', port: 8471 } });
		// Step 3's commands name exactly the accounts the declaration does, and the host group.
		const step3 = section('### 3. Create the accounts', '### 4. Provision');
		expect(step3).toContain(`--user-group ${one.identity.agentUser}`);
		expect(step3).toContain(`--user-group ${one.v1?.user}`);
		expect(step3).toContain(`groupadd --system ${one.identity.v2Group}`);
		expect(step3).toContain(`-g ${one.identity.v2Group} ${one.identity.v2User}`);
		expect(step3).toContain(`groupadd --system ${PUBHOST_GROUP}`);
		// v1 runs its own pool (decision A): never the web server's or a catch-all account.
		expect(FORBIDDEN_V1_USERS).not.toContain(one.v1?.user);
		expect(one.v1?.user).toBe(DEFAULTS.v1User(one.instance));
		for (const user of FORBIDDEN_V1_USERS) expect(page).toContain(`\`${user}\``);
	});

	test('the shared API configuration step exists, with its refusal in troubleshooting', () => {
		expect(page).toMatch(/### \d+\. Create the API configuration files/);
		expect(page).toContain(v2EnvPath(derive(stepTwoDeclaration())));
		expect(page).toMatch(/\| an API install is refused: `shared_config_missing` \|/);
	});

	test('the engine bundle step is marked two machines only (a socket listener issues none)', () => {
		expect(page).toMatch(
			/### \d+\. Carry the engine bundle to the work system \(two machines only\)/,
		);
	});

	test('step 3 does not claim the agent calls Bun (no named command runs BUN_BIN)', () => {
		expect(page).not.toMatch(/runtimes the agent calls/);
	});

	test('an unreachable agent is never told its withdrawn files already 404 (marker may remain)', () => {
		// media_copy_apply.ts records the pending marker BEFORE `media.mark false`; an
		// unreachable agent keeps its marker, so its gate still serves the files.
		const rows = page
			.split('\n')
			.filter((line) => line.startsWith('| a pending deletion turns red'));
		const unreachable = rows.find((line) => /could not be reached/.test(line));
		expect(unreachable).toBeDefined();
		expect(unreachable).toMatch(/STILL BE PUBLIC/);
		expect(unreachable).not.toMatch(/already answers "not found"/);
		expect(page).toMatch(
			/cannot be reached the marker stays, and the files are \*\*still public\*\*/,
		);
		const fragment = fragmentText('publication-host-lockstep-copy-probe.md');
		expect(fragment).not.toMatch(/"not found" at once/);
	});

	test('the public check states the probe.ts verdict order: failure beats unknown', () => {
		expect(page).toMatch(/even when the other file could not be checked/);
		const spec = readFileSync(join(repoRoot, 'engineering/PUBLICATION_HOST_SPEC.md'), 'utf8');
		expect(spec).toMatch(
			/is `failed` \(red\), with both statuses recorded,\s+even when the other side is `unknown`/,
		);
	});

	test('the API push is promised after a CODE update/restore only; a database restore sends nothing', () => {
		// post_restore.ts runs publication_apis DRY; only boot_confirm (a code sentinel) pushes.
		const fragment = fragmentText('publication-host-lockstep-copy-probe.md');
		for (const text of [page, fragment]) {
			expect(text).not.toMatch(/after every restore/i);
			expect(text).not.toMatch(/every code update or restore/i);
			expect(text).toMatch(/code update or code restore/);
			expect(text).toMatch(/database restore does not change the code/i);
		}
	});

	test('the agent_dir walk cap the page quotes IS plan.ts AGENT_TREE_WALK_CAP; the README names the constant', () => {
		// The operator sizes agent_dir by this number: a cap change must move the page with it.
		const quoted = [...page.matchAll(/(?:stops at|more than) (\d[\d,]*) entries/g)].map(([, n]) =>
			Number(n!.replaceAll(',', '')),
		);
		expect(quoted.length).toBeGreaterThanOrEqual(2);
		for (const n of quoted) expect(n).toBe(AGENT_TREE_WALK_CAP);
		const readme = readFileSync(join(repoRoot, 'publication/host_agent/README.md'), 'utf8');
		expect(readme).toContain('`AGENT_TREE_WALK_CAP`');
		expect(readme).not.toMatch(/\d{4,} entries/);
	});
});

/** RDA-413/457/473/474: the owner, mode, link and v2 field an administrator copies are the code's, not a retired layout's. */
describe('the ownership the pages give is layout.ts MODES', () => {
	const declared = derive(stepTwoDeclaration());
	const names = {
		root: 'root',
		agent: declared.identity.agentUser,
		v1: declared.v1?.user ?? '',
		v2: declared.identity.v2User,
	};
	/** `<owner>:root <mode>` of a row whose group is root (all the ones a page prints). */
	const printed = (key: keyof typeof MODES, separator = ' ', digits = 4): string => {
		const row = MODES[key];
		expect(row.group, key).toBe('root');
		return `${names[row.owner]}:root${separator}${row.mode.toString(8).padStart(digits, '0')}`;
	};

	test('every managed directory of the ownership table has its MODES row', () => {
		const table = rows(
			section('| Path | Owner and mode |', '\n\n', publicationHostPage('concepts')),
		);
		const managed = new Map(declared.directories.map((dir) => [dir.path, dir.modeKey]));
		const judged = new Map<string, string>();
		for (const [path = '', owner = ''] of table) {
			const code = /`([^`]+)`/.exec(path)?.[1]?.replace(/^…\/dedalo\//, `${declared.state.root}/`);
			const key = managed.get(code?.replace(/\/$/, '') ?? '');
			if (key === undefined) continue;
			judged.set(key, owner);
			expect(owner, code).toContain(`\`${printed(key)}\``);
		}
		// Not vacuous: v1's shared/, where an administrator writes, and API v2's own tree are among them
		// (v2.env, a file, is the next test's).
		expect([...judged.keys()]).toContain('v1Shared');
		expect([...judged.keys()]).toContain('apiRoot');
	});

	test('step 5 creates and checks both configuration files with their MODES row', () => {
		const step = section('### 5. Create the API configuration files', '\n### 6.');
		const files = [
			{ path: v2EnvPath(declared), key: 'v2Env' as const },
			{ path: `${declared.v1?.dirs.shared}/server_config_api.php`, key: 'v1Config' as const },
		];
		for (const { path, key } of files) {
			const [owner, mode] = printed(key).split(' ');
			const [user, group] = (owner ?? '').split(':');
			const command = [...step.matchAll(/^install [\s\S]*?[^\\]$/gm)]
				.map((match) => match[0].replace(/\\\n\s*/g, ''))
				.find((line) => line.endsWith(` ${path}`));
			expect(command, path).toStartWith(`install -o ${user} -g ${group} -m ${mode} `);
			expect(step).toContain(`# ${printed(key, ' ', 3)} …/${path.split('/').pop()}`);
		}
	});

	test('the agent has no group the pages do not say, and v2.env is given to none', () => {
		expect(declared.identity.agentSupplementaryGroups).not.toContain(declared.identity.v2Group);
		expect(page).not.toMatch(/as a supplementary group/);
		expect(page).not.toMatch(/readable by the v2\s+group|group reads `v2\.env`/);
	});

	test('the release tree and the pages name the link the servers read', () => {
		const tree = section(
			'<state root>/publication_api/v1/\n',
			'```',
			publicationHostPage('operations'),
		);
		for (const api of ['v1', 'v2'] as const) {
			const dirs = api === 'v1' ? declared.v1?.dirs : declared.state.apis.v2;
			const link = dirs?.current.slice(dirs.root.length + 1);
			// Each API's own root heads its part of the tree, with the instance as the page writes it.
			const root = (api === 'v1' ? '<state root>/publication_api/v1' : dirs?.root)?.replace(
				declared.instance,
				'<instance>',
			);
			const part = tree.slice(tree.indexOf(`${root}/\n`)).split('\n\n')[0];
			expect(part).toStartWith(`${root}/\n`);
			expect(part).toContain(`${link} → ../releases/`);
		}
		expect(page).not.toMatch(/\bv[12]\/current\b/);
	});

	test('the v2 row of the field table is a v2 block derive() accepts, and gives no port', () => {
		const row = publicationHostPage('manual')
			.split('\n')
			.find((line) => line.startsWith('| `v2` |'));
		const url = /`(https?:\/\/[^`]+)`/.exec(row ?? '')?.[1];
		const base = stepTwoDeclaration();
		expect(url).toBe(base.v2.health_url);
		derive({ ...base, v2: { ...base.v2, health_url: url as string } });
		expect(() =>
			derive({ ...base, v2: { ...base.v2, health_url: 'http://127.0.0.1:3100/health' } }),
		).toThrow();
		expect(page).not.toMatch(/v2 port\b(?! label an earlier)|<port>\/health/);
		// nor a port band for its scratch copies: a socket per slot (RDA-470)
		expect(page).not.toMatch(/four (?:local )?ports/);
	});

	test('the scheduled certificate check is the one the kept installer takes (RDA-525)', () => {
		const operations = publicationHostPage('operations');
		expect(operations).toContain(
			`sh ${INIT_BASE}/${declared.instance}/${KEPT_DIR_NAME}/${KEPT_INSTALL_NAME} ${declared.instance} check --exit-code`,
		);
		expect(page).not.toMatch(/provision check --exit-code/);
	});
});

describe('the guided install (provision init) states what the code does', () => {
	test('the page set IS the files on disk, and the hub links every page (clarity plan P3)', () => {
		const onDisk = readdirSync(join(repoRoot, 'docs/install'))
			.filter((name) => /^publication_host.*\.md$/.test(name))
			.map((name) => `docs/install/${name}`)
			.sort();
		expect(onDisk).toEqual(Object.values(PUBLICATION_HOST_PAGES).sort());
		const hub = publicationHostPage('hub');
		for (const path of Object.values(PUBLICATION_HOST_PAGES).filter(
			(p) => p !== PUBLICATION_HOST_PAGES.hub,
		)) {
			expect(hub, `the hub links ${path}`).toContain(`](${path.replace('docs/install/', '')})`);
		}
		expect(publicationHostPage('init')).toContain('# Guided install reference (`provision init`)');
		expect(publicationHostPage('init')).toContain('Whoever can write the source can become root');
		expect(publicationHostPage('rhel')).toMatch(
			/^# RHEL, Rocky and Alma \(9 and 10\) \{#rhel-rocky-and-alma\}$/m,
		);
	});

	test('the flag table IS INIT_FLAGS (order and value placeholders); --declaration is said to be refused', () => {
		const spelled = INIT_FLAGS.map((f) => (f.value === null ? f.flag : `${f.flag} ${f.value}`));
		const initRows = rows(
			section('| `provision init` flag | Meaning |', 'Pass them after `--`'),
		).slice(1);
		const table = initRows.map((cells) => (cells[0] ?? '').replace(/`/g, ''));
		expect(table).toEqual(spelled);
		// The hand-over flags install.sh passes are said to be its own.
		for (const f of INIT_FLAGS.filter((x) =>
			['--source', '--source-digest-confirmed', '--bun-archive', '--bun-sums'].includes(x.flag),
		)) {
			const row = initRows.find((cells) => (cells[0] ?? '').startsWith(`\`${f.flag} `));
			expect(row?.[1]).toContain('`install.sh` passes');
		}
		expect(GUIDED).toContain('`--declaration` is refused');
	});

	test('the exit-code table names every cli.ts EXIT, busy for check only', () => {
		const exit = rows(
			section('| Exit code | Meaning |\n| --- | --- |\n| 0 | done', '| `provision init` flag'),
		);
		expect(exit.slice(1).map((cells) => Number(cells[0]))).toEqual(
			// numeric: the default sort compares as text, and 130 (Ctrl-C at a question) would land after 1
			Object.values(EXIT).sort((a, b) => a - b),
		);
		expect(exit.find((cells) => cells[0] === String(EXIT.BUSY))?.[1]).toMatch(
			/^`provision check` only/,
		);
	});

	test('the lock waits and the init base the page quotes are lock.ts constants', () => {
		expect(GUIDED).toContain(`${INIT_BASE}/museum_org/`);
		const flat = GUIDED.replace(/\s+/g, ' ');
		expect(flat).toContain(`waits ${LOCK_WAIT_MS.instance / 1000} seconds, then is refused`);
		expect(flat).toContain(
			`waits ${LOCK_WAIT_MS.instance / 1000} seconds, then ends with exit ${EXIT.BUSY}`,
		);
	});

	test('the draft example is a draft parseDraft accepts; the proposed defaults are draft.ts DEFAULTS', () => {
		const block = section('## The draft', '## The report and its lists').match(
			/```json\n([\s\S]*?)\n```/,
		);
		if (!block?.[1]) throw new Error('the draft section has no json');
		const draft = parseDraft(JSON.parse(block[1]), 'the guide');
		expect(INSTANCE_PATTERN.test(draft.instance)).toBe(true);
		// The first draft is the recommended v2-only one; the second asks for v1 too; the third
		// names the databases the public APIs read (names only: no account, no password).
		const drafts = [
			...section('## The draft', '## The report and its lists').matchAll(
				/```json\n([\s\S]*?)\n```/g,
			),
		].map((m) => parseDraft(JSON.parse(m[1] ?? ''), 'the guide'));
		expect(drafts.map((d) => draftServesV1(d))).toEqual([false, true, true]);
		expect(drafts.map((d) => d.databases)).toEqual([
			undefined,
			undefined,
			{ v2: ['web_museum', 'web_shop'], v1: 'web_museum' },
		]);
		for (const name of [DEFAULTS.agentUser, DEFAULTS.v1User, DEFAULTS.v2User, DEFAULTS.v2Unit]) {
			expect(GUIDED).toContain(`\`${name(draft.instance)}\``);
		}
		// RCZ-049: v2 has no port — the guide names the socket init derives from the instance
		expect(GUIDED).toContain(`\`${v2Sockets(draft.instance).live}\``);
		expect(GUIDED).not.toMatch(/v2[^\n]{0,40}on port \d/);
	});

	test('the read-only account: the statements in the guide are EXACTLY what init prints for those names', () => {
		const block = section(
			'### The database account of the public APIs',
			'### Verified release or unreleased build',
		).match(/```sql\n([\s\S]*?)\n```/);
		if (!block?.[1]) throw new Error('the database account section has no sql');
		const printed = readOnlyAccountStatements(
			'museum_ro',
			[accountHostPart({ socket: '/run/mysqld/mysqld.sock', host: 'localhost' })],
			['web_museum', 'web_shop'],
		).map((line) => line.replace(PASSWORD_PLACEHOLDER, '<the password>'));
		expect(block[1].split('\n')).toEqual(printed);
		// and the reasons the owner asked for are on the page
		const text = section(
			'### The database account of the public APIs',
			'### Verified release or unreleased build',
		);
		expect(text).toContain('**not** the one the work system uses');
		expect(text).toContain('**only read**');
		expect(text).toContain('could not change or delete what is published');
		expect(text).toContain("'museum_ro'@'127.0.0.1'");
	});

	// C11 S2#3: init.md said a run that writes no API configuration "asks MariaDB nothing", while
	// one_machine.md (and init: run.ts screenAccounts reads the files root holds) check it on every
	// run. One statement across the pages.
	// C11 S3#1: a converged host whose MariaDB stopped said "everything is already right". The
	// prerequisite now holds on a re-run too (run.ts configuredHere); the page says so.
	// C11 S3#3: the stop's forecast is the next run's questions (run.ts nextRunQuestions, the census),
	// the confirmation and the typed values included; the re-run line is `then re-run:` (C11 S2#5).
	test('refused.action: the forecast names the confirmation and the typed values; the command follows `then re-run:`', () => {
		const text = readFileSync(
			join(repoRoot, 'docs/install/publication_host_troubleshooting.md'),
			'utf8',
		);
		const entry = text.slice(
			text.indexOf('{#init-refused-action}'),
			text.indexOf('{#init-refused-declined}'),
		);
		expect(entry).toMatch(
			/its decisions, the\s+confirmation \(\*Apply these N changes\?\*\) and each value it asks you to type/,
		);
		expect(text).not.toContain('`then run:`'); // no stop prints it (run.ts: `then re-run:`)
		expect(entry).toContain('`then re-run:`');
	});

	// C11 S3#4: an answered decision (kept, --decide) is not under "needs your decision" (report.ts
	// renderLists); C11 S2#5: the prerequisite stop's words as run.ts prerequisiteStopLines prints them.
	test('init.md: an answered decision is shown apart, not counted under "needs your decision"; the stop\'s words are the run\'s', () => {
		const init = readFileSync(join(repoRoot, 'docs/install/publication_host_init.md'), 'utf8');
		expect(init).toMatch(/It is shown under \*answered already — not\s+asked\*/);
		expect(init).not.toContain('do them (the commands are above), then:');
		// C11 review #5: the run's OWN words (one constant, also asserted on the run's screen in
		// init_run.test.ts), never a second spelling of them here.
		expect(init.replace(/\s+/g, ' ')).toContain(
			`${PREREQUISITE_STOP_TAIL}*, followed by \`then re-run:\``,
		);
	});

	// C11 S3#5: the live question shows the change with it (tty.ts choose → decisionLines + itemShownLines).
	test('one_machine.md: a question about a change to your file shows that change with it', () => {
		const one = readFileSync(
			join(repoRoot, 'docs/install/publication_host_one_machine.md'),
			'utf8',
		);
		expect(one).toMatch(
			/shows that change with it, between `Why:` and the options:\s+its diff and its commands/,
		);
	});

	test('host.mariadb: a later run whose MariaDB has stopped stops too — never "already right"', () => {
		const text = readFileSync(
			join(repoRoot, 'docs/install/publication_host_troubleshooting.md'),
			'utf8',
		);
		expect(text).toMatch(/The same stop comes on a later run, when MariaDB has stopped since\./);
		expect(text).toMatch(/never says \*everything is already right\*/);
	});

	test('the read-only check runs on EVERY run, as every page says (never "asks MariaDB nothing")', () => {
		expect(page).not.toMatch(/writes no API configuration asks MariaDB nothing/);
		const init = readFileSync(join(repoRoot, 'docs/install/publication_host_init.md'), 'utf8');
		const one = readFileSync(
			join(repoRoot, 'docs/install/publication_host_one_machine.md'),
			'utf8',
		);
		expect(init).toMatch(
			/The check runs on every run: a later run that writes\s+no API configuration reads the account and its password from the APIs' configuration files/,
		);
		expect(one).toMatch(
			/on every run: a run that typed no\s+account reads it from the APIs' configuration files/,
		);
	});

	test('the two layouts are layout.ts layoutPaths; the home command uses HOME_ROOT_MODE', () => {
		const home = layoutPaths('home', 'museum_org', '/home/museum.org');
		const system = layoutPaths('system', 'museum_org', null);
		const table = rows(
			section('| | `home` (the default) | `system` (the alternative) |', 'Root runs the Bun'),
		);
		const cell = (label: string, column: 1 | 2) =>
			table.find((cells) => cells[0] === label)?.[column];
		expect(cell('state root', 1)).toBe(`\`${home.state_root}\``);
		expect(cell('agent code', 1)).toBe(`\`${home.agent_dir}\``);
		expect(cell("the site's Bun", 1)).toBe(`\`${home.bun_bin}\``);
		// Owner decision 1(c): the site's web logs are OUTSIDE the home (layout.ts webLogBase), never a home path.
		const logs = cell("the site's web server logs", 1) ?? '';
		expect(logs.startsWith(`\`${join(webLogBase('apache', 'debian'), 'museum.org')}\``)).toBe(true);
		expect(logs).toContain(`\`${webLogBase('apache', 'el')}/…\``);
		expect(logs).toContain(`\`${webLogBase('nginx', 'debian')}/…\``);
		expect(logs).not.toContain('/home/');
		expect(cell('state root', 2)).toBe(`\`${system.state_root}\``);
		expect(cell('agent code', 2)).toBe(`\`${system.agent_dir}\``);
		expect(cell("the site's Bun", 2)).toBe(`\`${system.bun_bin}\``);
		const mode = `0${HOME_ROOT_MODE.toString(8)}`;
		expect(GUIDED).toContain(`chown root:root /home/museum.org && chmod ${mode} /home/museum.org`);
		expect(GUIDED.replace(/\s+/g, ' ')).toContain(`with \`${mode}\`, every local account`);
	});

	test('the RHEL FPM table is layout.ts fpmLayout for AppStream and Remi', () => {
		const table = rows(
			section(
				'| | AppStream (`el`, 8.2) | Remi (`remi`, 8.3) |',
				"EL's `/etc/httpd/conf.d/php.conf`",
			),
		);
		const el = fpmLayout('museum_org', 'el', '8.2', 'apache');
		const remi = fpmLayout('museum_org', 'remi', '8.3', 'apache');
		const cell = (label: string, column: 1 | 2) =>
			table.find((cells) => cells[0] === label)?.[column];
		expect([cell('pool file', 1), cell('service', 1), cell('socket', 1)]).toEqual(
			[el.poolFile, el.unit, el.listen].map((v) => `\`${v}\``),
		);
		expect([cell('pool file', 2), cell('service', 2), cell('socket', 2)]).toEqual(
			[remi.poolFile, remi.unit, remi.listen].map((v) => `\`${v}\``),
		);
		expect(GUIDED.replace(/\s+/g, ' ')).toContain(`below the v1 floor of ${V1_PHP_FLOOR}`);
	});

	test('the SELinux table is selinux.ts selinuxRules, row for row (path, -f, type)', () => {
		const declared = stepTwoDeclaration();
		const layout = derive({
			...declared,
			web: { server: 'nginx', unit: 'nginx', nginx_map: 'conf_d' },
			media: { mode: 'copy', root: '/srv/dedalo/media' },
		});
		const rules = selinuxRules(layout);
		const table = rows(section('| Path | `-f` | Type | Why |', '`-f d` is the directory alone'))
			.slice(1)
			.map((cells) =>
				cells
					.slice(0, 3)
					.map((cell) => cell.replace(/`/g, ''))
					.join(' '),
			);
		// The path column is what the rule LABELS: its spec without the escapes and the subtree suffix —
		// the rule's path for every row but the three root copies' Bun rows, whose spec names every
		// version directory's Bun (`<root>/[0-9a-f]{64}/bun`, review finding 7; the rotator and renderer
		// copies switched the same way by coordinator ruling 2026-12-17).
		const labelled = (spec: string) => spec.replace(/\(\/\.\*\)\?$/, '').replace(/\\\./g, '.');
		expect(table).toEqual(
			rules.map((rule) => `${labelled(rule.spec)} ${rule.fileType} ${rule.type}`),
		);
		expect(
			rules.filter((rule) => labelled(rule.spec) !== rule.path).map((rule) => rule.row),
		).toEqual(['P/bun', 'Q/bun', 'T/bun', 'R/bun']);
		// One v2 type on every layout: the module's own table names its type, its rule, and the v2
		// tree of BOTH layouts (the home one is the table above's own row).
		const homeV2 = rules.find((rule) => rule.row === 'S/publication_api/v2');
		expect(homeV2?.type).toBe(V2_TREE_TYPE);
		const system = derive({
			...declared,
			state_root: `${SYSTEM_LAYOUT.stateBase}/${declared.instance}`,
			agent_dir: SYSTEM_LAYOUT.agentDir,
			bun_bin: SYSTEM_LAYOUT.bunBin,
		});
		const v2 = selinuxRules(system).find((rule) => rule.row === 'S/publication_api/v2');
		expect(v2?.type).toBe(V2_TREE_TYPE);
		const moduleRow =
			GUIDED.split('\n').find((line) =>
				line.startsWith(`| \`${V2_TREE_TYPE}\`, the rule \`-f ${v2?.fileType}\` on the v2 tree (`),
			) ?? '';
		expect(moduleRow).toContain(`\`${homeV2?.path}\``);
		expect(moduleRow).toContain(`\`${v2?.path}\``);
		expect(GUIDED).toContain(`\`${selinuxModulePath(system)}\``);
	});

	test('the booleans init may ask for are SELINUX_BOOLEANS minus the read-only one, which is named as read only', () => {
		const table = rows(
			section(
				'| Boolean | When init asks | What it lets httpd do |',
				'`httpd_graceful_shutdown` is read',
			),
		)
			.slice(1)
			.flatMap((cells) => [...(cells[0] ?? '').matchAll(/`([a-z_]+)`/g)].map((m) => m[1]));
		const writable = SELINUX_BOOLEANS.filter((b) => !SELINUX_READ_ONLY_BOOLEANS.includes(b));
		expect(new Set(table)).toEqual(new Set(writable));
		for (const b of SELINUX_READ_ONLY_BOOLEANS)
			expect(GUIDED.replace(/\s+/g, ' ')).toContain(`\`${b}\` is read, never changed`);
	});

	test('the supported family is OS_SUPPORT (EL 9 and 10, never 8); EL 8 is refused with the systemd and kernel floors', () => {
		const el = OS_SUPPORT.filter((row) => row.family === 'el').map((row) => row.version);
		expect(el).toEqual(['9', '10']);
		const flat = GUIDED.replace(/\s+/g, ' ');
		expect(flat).toContain(`RHEL, Rocky and Alma ${el.join(' and ')}.`);
		expect(flat).toContain('**EL 8 is not supported.**');
		expect(flat).toContain(`the units need systemd ${SYSTEMD_FLOOR}`);
		expect(flat).toContain(`Bun documents kernel ${BUN_KERNEL_FLOOR} or newer`);
	});

	test('the decision kinds, the vhost blockers and the re-run command are quoted as the code prints them (2026-11-25)', () => {
		// Spelling-level on purpose: an operator searches the page for the line the terminal shows,
		// so each quoted line must still exist in the module that prints it. The class RULE itself is
		// gated in publication/host_agent/tests/init_decision_class.test.ts.
		const source = (path: string) =>
			readFileSync(join(repoRoot, 'publication/host_agent/src/provision/init', path), 'utf8');
		const run = source('run.ts');
		const draft = source('draft.ts');
		const tty = source('tty.ts');
		const report = source('report.ts');
		// The whole page: the guided-install section AND its troubleshooting rows quote these lines.
		const flat = page.replace(/\s+/g, ' ');
		const quoted: [string, string, string][] = [
			// The numbered prompt of the clarity plan's P2 (2026-11-28), quoted by the one-machine
			// page's "How a decision is asked" and its troubleshooting rows (P3, 2026-11-29).
			['Your choice [', tty, 'tty.ts numbered prompt'],
			['no option is recommended', tty, 'tty.ts enterRefusedLine'],
			['not confirmed: nothing was chosen', tty, 'tty.ts typed answer declined'],
			['everything is already right: nothing is left to do', report, 'report.ts leftLine'],
			['to answer it without being asked: --decide', report, 'report.ts decideHint'],
			['these need your decision before anything is done', run, 'run.ts blocking open refusal'],
			['init cannot do this for you', run, 'run.ts manual-only refusal'],
			['auto: the only option —', run, 'run.ts auto line'],
			['need your action before anything is done', run, 'run.ts blocking needs-action refusal'],
			[
				'only redirects claim it: the vhost they send to (the TLS one) is missing',
				draft,
				'draft.ts chooseVhost',
			],
			['different vhosts claiming ServerName', draft, 'draft.ts crowded'],
		];
		for (const [text, code, where] of quoted) {
			expect(flat, `the page quotes ${where}`).toContain(text);
			expect(code, `${where} still prints it`).toContain(text);
		}
		// The marks and the typed confirmation are the modules' own constants, as the page shows
		// them; the example prompt is the one tty.ts builds for two options, the first recommended.
		expect(flat).toContain(`(${RECOMMENDED_MARK})`);
		expect(flat).toContain(`(${TYPED_MARK})`);
		expect(flat).toContain(`${TYPED_CONFIRM_PROMPT}:`);
		expect(flat).toContain('Your choice [1-2, Enter = 1]:');
		// The re-run command the page shows is rerunCommand's, for the page's own example names:
		// root's own kept copy of install.sh (owner ruling 2026-12-16, RCZ-053), never agent_dir's.
		const kept = join(INIT_BASE, 'museum_org', KEPT_DIR_NAME, KEPT_INSTALL_NAME);
		expect(flat).toContain(`\`${rerunCommand('museum_org', kept)}\``.replace(/\s+/g, ' '));
		// agent_dir's install.sh is named only for the manual install's one `--keep` (owner ruling
		// 2026-12-17, Q10) — never for a re-run or an apply.
		expect(flat.replaceAll('host_agent/deploy/install.sh museum_org --keep', '')).not.toContain(
			'host_agent/deploy/install.sh museum_org',
		);
		// apply on a host is the kept copy's `apply` (Q8): the pages show it.
		expect(flat).toContain(`sh ${kept} museum_org apply`);
	});
});

describe('the manual path follows decision A (the v1 pool) and the host map (Q1)', () => {
	const layout = derive(stepTwoDeclaration());

	test('step 9 shows the web include EXACTLY as render/web_include.ts writes it for step 2', () => {
		expect(fenceAfter('**What the include holds**', 'apache')).toBe(
			`${apacheWebInclude(layout).trimEnd()}\n`,
		);
		expect(apacheWebInclude(layout)).toContain(`<FilesMatch "${PHP_HANDLER_PATTERN}">`);
		expect(apacheWebInclude(layout)).toContain('<If "-f %{REQUEST_FILENAME}">');
	});

	test('step 9 shows the v1 pool EXACTLY as render/fpm_pool.ts writes it, at its derived path', () => {
		expect(fenceAfter('**The v1 pool** that `apply` wrote', 'ini')).toBe(
			`${fpmPoolBody(layout).trimEnd()}\n`,
		);
		expect(page).toContain(
			`**The v1 pool** that \`apply\` wrote, \`${layout.site?.v1?.fpm.poolFile}\``,
		);
	});

	test('step 9 references the include by its derived path, and enables exactly APACHE_MODULES', () => {
		const step9 = section("### 9. Map the APIs into the site's virtual host", '### 10. First use');
		expect(step9).toContain(`IncludeOptional ${layout.instanceDir}/web.apache.conf`);
		const a2enmod = step9.match(/^a2enmod (.+)$/m)?.[1]?.split(' ') ?? [];
		expect(new Set(a2enmod)).toEqual(new Set(APACHE_MODULES));
		// review5: the EL sentence ('`httpd -M` must list …') is a second copy of the list — the same set
		const elSentence = step9.match(/`httpd -M` must list ([\s\S]+?):/)?.[1] ?? '';
		const listed = [...elSentence.matchAll(/`(\w+_module)`/g)].map((m) => m[1]);
		expect(new Set(listed)).toEqual(new Set(APACHE_MODULES.map((m) => `${m}_module`)));
		expect(listed.length).toBe(APACHE_MODULES.length);
		expect(step9).toContain(NGINX_MAP_INCLUDE_PATH);
	});

	test('the declaration table names every key a declaration may hold (RDA-992)', () => {
		const table = rows(section('### 2. Declare the instance', '### 3.'));
		/** `<key>` and the keys inside it, each to be named in the row(s) of the top-level key. */
		const inside = (order: KeyOrder): string[] =>
			Object.entries(order).flatMap(([key, below]) => [
				key,
				...(below === null ? [] : inside(below)),
			]);
		const unnamed = Object.entries(DECLARATION_KEY_ORDER as KeyOrder)
			// paths: test-only overrides, which its row tells the reader to leave out.
			.filter(([key]) => key !== 'paths')
			.flatMap(([key, below]) => {
				const text = table
					.filter(([field]) => field === `\`${key}\`` || field?.startsWith(`\`${key}.`))
					.map((row) => row.join(' '))
					.join(' ');
				if (text === '') return [key];
				return (below === null ? [] : inside(below))
					.filter((name) => !new RegExp(`\\b${name}\\b`).test(text))
					.map((name) => `${key}.${name}`);
			});
		expect(unnamed).toEqual([]);
	});

	test('the media block for an installer-made work system on Apache is accepted, and proxies to its backend (RDA-992)', () => {
		const block = fenceAfter('On Apache, when the **installer** installed the work system', 'json');
		const { media } = JSON.parse(`{${block.trim().replace(/,$/, '')}}`) as Pick<
			HostDeclaration,
			'media'
		>;
		const { layout } = parseDeclaration({ ...stepTwoDeclaration(), media }, 'the manual');
		expect(layout.media.backend?.unit).toBe('dedalo-web@museum');
		expect(apacheWebInclude(layout)).toContain(`127.0.0.1:${media.backend?.port}`);
	});

	test('the v2-only declaration (the recommended shape) derives with no v1, and its include is EXACTLY the v2 proxy', () => {
		const v2Only = JSON.parse(fenceAfter('**A v2-only declaration**', 'json')) as HostDeclaration;
		const { v1: _v1, php_bin: _php, site, ...rest } = stepTwoDeclaration();
		const { site: v2Site, ...v2Rest } = v2Only;
		// The same declaration as step 2, minus the three v1 keys, plus site.os_family.
		expect(v2Rest).toEqual(rest);
		expect(v2Site).toEqual({ domain: site?.domain ?? '(no site)', os_family: 'debian' });
		const derived = derive(v2Only);
		expect(derived.v1).toBeNull();
		expect(derived.servedApis).toEqual(['v2']);
		expect(fenceAfter('**On a v2-only site the include holds**', 'apache')).toBe(
			`${apacheWebInclude(derived).trimEnd()}\n`,
		);
		expect(apacheWebInclude(derived)).not.toContain('SetHandler');
	});

	test('sentences that became false are gone', () => {
		expect(page).not.toContain('The provisioner never creates accounts');
		expect(page).not.toMatch(/kept\. `apply` never reloads the web server\./);
		expect(page).not.toContain('The one-time `http{}` map\n  include stays manual');
		expect(page).not.toContain('gpg --verify SHASUMS256.txt.asc SHASUMS256.txt');
		expect(page).not.toMatch(/runs the site's PHP-FPM pool, and so the v1 API/);
	});
});

describe('every page that describes the hand-placed nginx map says when NOT to place it (spec §10)', () => {
	const flat = (path: string) => readFileSync(join(repoRoot, path), 'utf8').replace(/\s+/g, ' ');
	test.each([
		'docs/core/system/media_protection.md',
		'docs/administration/configuration/media_protection.md',
		'docs/install/troubleshooting.md',
		'docs/install/reverse_proxy.md',
	])('%s', (path) => {
		expect(flat(path)).toContain(
			'On a publication host provisioned with `provision init`, the `http{}` map is pushed by **Apply media rules** into the host-wide include and must not be placed by hand',
		);
	});

	test('engineering/MEDIA_PROTECTION.md, with the root renderer in its renderer list', () => {
		const text = flat('engineering/MEDIA_PROTECTION.md');
		expect(text).toContain(
			'on a publication host provisioned with `provision init`, the http{} map is pushed by apply_rules into the host-wide include and must not be placed by hand',
		);
		expect(text).toContain('`publication/host_agent/src/rules/host_map_main.ts`');
		expect(text).toContain(NGINX_MAP_INCLUDE_PATH);
	});
});

describe('every item init can report has its troubleshooting anchor, and no anchor is stale (clarity plan principle 5)', () => {
	const trouble = publicationHostPage('troubleshooting');
	/**
	 * The anchor of an id: `init-` + the id, `.` and `_` as `-`; a family drops its trailing dot.
	 * init's OWN function (init/help.ts helpAnchor): the address it prints under a decision and
	 * at the end of a refusal is built with it, so the page is held to what is printed.
	 */
	const anchorOf = helpAnchor;
	/** The grouping headings of the section carry `init-items…`, never an item. */
	const GROUP = /^init-items(?:-|$)/;
	/** Every `{#init-…}` heading anchor: [anchor, the heading text before it]. */
	const headings = [...trouble.matchAll(/^#{2,4} (.*?) \{#(init-[a-z0-9-]+)\}$/gm)].map(
		(m) => [m[2] as string, m[1] as string] as const,
	);
	const itemAnchors = headings.filter(([anchor]) => !GROUP.test(anchor));
	// Items, per-file families, the draft's own decisions — and the refusals (why init stopped).
	const ids = [...ITEM_IDS, ...ITEM_ID_FAMILIES, ...DRAFT_DECISION_IDS, ...REFUSAL_IDS];

	test('the census is not vacuous, and two ids never share an anchor', () => {
		expect(ITEM_IDS.length).toBeGreaterThan(50);
		expect(ITEM_ID_FAMILIES.length).toBeGreaterThan(0);
		const unique = new Set(ids);
		expect(new Set([...unique].map(anchorOf)).size).toBe(unique.size);
		expect(itemAnchors.length).toBeGreaterThan(50);
	});

	test('ids → anchors: every id init can emit has one (missing = red)', () => {
		const declared = new Set(itemAnchors.map(([anchor]) => anchor));
		const missing = [...new Set(ids)].filter((id) => !declared.has(anchorOf(id)));
		expect(missing, 'add a troubleshooting entry for each').toEqual([]);
	});

	test('anchors → ids: every init anchor names a live id, once, in its heading (stale = red)', () => {
		const byAnchor = new Map([...new Set(ids)].map((id) => [anchorOf(id), id]));
		const stale = itemAnchors.filter(([anchor]) => !byAnchor.has(anchor)).map(([a]) => a);
		expect(stale, 'an anchor whose id init no longer emits').toEqual([]);
		const counts = new Map<string, number>();
		for (const [anchor] of itemAnchors) counts.set(anchor, (counts.get(anchor) ?? 0) + 1);
		expect([...counts].filter(([, n]) => n > 1)).toEqual([]);
		for (const [anchor, heading] of itemAnchors) {
			const id = byAnchor.get(anchor) as string;
			const shown = id.endsWith('.') ? `\`${id}<sha8>\`` : `\`${id}\``;
			expect(heading, `${anchor} is headed by its id`).toBe(shown);
		}
	});

	test('every refusal id has its entry, in the refusals group; a per-file id resolves to its family', () => {
		expect(REFUSAL_IDS.length).toBeGreaterThanOrEqual(15);
		const group = trouble.slice(
			trouble.indexOf('{#init-items-refused}'),
			trouble.indexOf('\n## Guided install'),
		);
		expect(group.length).toBeGreaterThan(1000);
		for (const id of REFUSAL_IDS) expect(group, id).toContain(`{#${helpAnchor(id)}}`);
		for (const family of ITEM_ID_FAMILIES) {
			expect(helpAnchor(`${family}0123abcd`), family).toBe(helpAnchor(family));
		}
	});

	test("the address init prints is the published page: the manual's site_url, directory URLs, that anchor", () => {
		const siteUrl = /^site_url: (\S+)$/m.exec(
			readFileSync(join(import.meta.dir, '..', '..', 'mkdocs.yml'), 'utf8'),
		)?.[1];
		expect(DOCS_BASE).toBe(siteUrl as string);
		expect(TROUBLESHOOTING_URL).toBe(
			`${siteUrl}${PUBLICATION_HOST_PAGES.troubleshooting.replace(/^docs\//, '').replace(/\.md$/, '/')}`,
		);
		expect(helpUrl('host.os')).toBe(`${TROUBLESHOOTING_URL}#init-host-os`);
		// the page tells the reader init prints it
		expect(publicationHostPage('init')).toContain(helpUrl('refused.locked'));
		expect(publicationHostPage('init')).toContain(helpUrl('web.vhost.5e816c0f'));
	});

	test('the anchor rule the page states is the rule this gate applies', () => {
		expect(trouble).toContain('at the anchor `#init-<id>` with every `.` and `_` written `-`');
		expect(anchorOf('host.os')).toBe('init-host-os');
		expect(trouble).toContain('(`host.os` is\n`#init-host-os`)');
	});
});

// Review C9-2 #2: the bound init reads the audit trail to is ONE constant; the manual names it by the
// same words init prints (scanBoundWords), so raising the constant without the doc is red.
describe('the audit-trail read bound in the manual is the engine constant', () => {
	test('#init-pair-package names scanBoundWords(AUDIT_SCAN_BUDGET_BYTES)', () => {
		const trouble = publicationHostPage('troubleshooting');
		// The section: from its anchor to the NEXT `{#init-` anchor — both found, start before end.
		const start = trouble.indexOf('{#init-pair-package}');
		const end = trouble.indexOf('{#init-', start + 1);
		expect(start).toBeGreaterThan(-1);
		expect(end).toBeGreaterThan(start);
		const section = trouble.slice(start, end);
		expect(section.replace(/\s+/g, ' ')).toContain(
			`init reads at most ${scanBoundWords(AUDIT_SCAN_BUDGET_BYTES)}`,
		);
	});
});
