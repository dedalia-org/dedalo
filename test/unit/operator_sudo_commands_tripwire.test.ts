/**
 * OPERATOR `sudo` COMMANDS NEVER RUN THE INSTANCE'S OWN FILES AS ROOT (RCD-04,
 * owner ruling 2026-11-28 option 1).
 *
 * The instance dir (`<install_dir>`, the tree inside it) is the SERVICE USER's
 * to write. Every `sudo …` the engine or the installer tells an operator to run
 * as root must resolve OUTSIDE it — or a code execution as `ded_<i>` (an engine
 * RCE, a compromised tool) edits the named file and waits for the operator to
 * run it (the old `sudo <bun> run <tree>/scripts/ops/host_units_refresh.ts`).
 * The units re-render is the installer's verb, run from a sha-verified,
 * root-owned staged release (src/config/units_refresh_command.ts).
 *
 * MEASURED, NOT SPELLED: the commands are COLLECTED from the real emitters —
 *   (a) a whole production install on a scratch host (transcript, told,
 *       show-once lines, every file it wrote: the writable-roots manifest);
 *   (b) the root units refresh with a stale sibling (its `next`, the blockers'
 *       command and remedy — the sibling law);
 *   (c) the update run's host_units post-verify for every state that names the
 *       re-render, over a REAL tree inside a scratch install folder, the manifest
 *       carrying an OLD in-tree `refresh` (what hosts rendered before RCD-04 hold);
 *   (d) the engine's boot refusal for every manifest failure that names it, and
 *       the verb's own refusal;
 *   (e) the operator docs (docs/, engineering/PRODUCTION.md, engineering/TRIPWIRES.md)
 *       and (g) every shipped deploy/ file + install.sh.
 * Each `sudo` command is cut out of the text (`\` continuations joined); an
 * absolute operand must lie outside every instance dir of the scene, a RELATIVE
 * one is resolved against the `cd` before it (no `cd` said: an offence — the
 * operator may stand in the tree); a command run as another user (`sudo -u
 * <user>`) is not root's. Every emitter that offers a
 * re-render names THE VERB, and an offered command IS the verb.
 * (f) Completeness: the files whose text holds a `sudo ` are exactly the
 * enrolled emitters above plus named exemptions (each with why it cannot name
 * an instance file) — a new emitter fails here until enrolled.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join, normalize, relative } from 'node:path';
import { unitsRefreshCommand } from '../../src/config/units_refresh_command.ts';
import {
	type ConfiguredWritablePath,
	pathUnderRoot,
	writableRootsRefusal,
} from '../../src/config/writable_roots.ts';
import { hostFs } from '../../src/core/install/host/fs.ts';
import { instancePaths } from '../../src/core/install/host/layout.ts';
import { recordedPlanContext } from '../../src/core/install/host/production/instance_record.ts';
import {
	refreshUnitsVerb,
	VERIFIED_STAGE_ROOT,
} from '../../src/core/install/host/production/refresh_units_verb.ts';
import { refreshInstanceUnits } from '../../src/core/install/host/production/units_refresh.ts';
import { writableRoots } from '../../src/core/install/host/systemd/render.ts';
import { productionIdentityDefaults } from '../../src/core/install/install_plan.ts';
import type { HostUnitsState } from '../../src/core/update/run/host_units.ts';
import { readHostUnitsState } from '../../src/core/update/run/host_units.ts';
import type { RunJournal } from '../../src/core/update/run/journal.ts';
import { RUN_VERIFY_PREDICATES, type VerifyReads } from '../../src/core/update/run/verify.ts';
import {
	BUN_PIN,
	freshRequest,
	INSTANCE,
	productionPlan,
	REPO_ROOT,
	runHost,
	SCRATCH_DIR,
	scratchFilePaths,
} from '../helpers/install_host_scratch.ts';
import {
	plantEarlierShipped,
	plantStaleSibling,
	readRecordOver,
	SCENE_VARIANT,
	sceneHost,
} from '../helpers/refresh_units_scene.ts';

const VARIANT = SCENE_VARIANT;
const SIBLING = 'zzother';
const base = mkdtempSync(join(tmpdir(), 'dedalo_operator_sudo_'));
afterAll(() => rmSync(base, { recursive: true, force: true }));

/** THE VERB, as an offered command must be exactly (any instance name, or the `<i>` placeholder). */
const VERB =
	/^sudo sh install\.sh --release "\$URL" --release-sha256 "\$SHA" -- --route production --instance (?:[a-z][a-z0-9_]*|<i>) --refresh-units$/;

// ── cutting the commands out of the text ─────────────────────────────────────

/** The tokens of the `sudo …` command `line` starts with (to the end of its clause). */
function cutCommand(line: string): string[] {
	const tokens: string[] = [];
	// a placeholder with a space (`<install folder>`) is one token
	const joined = line.replace(/<[a-z][^<>\n]*>/g, (placeholder) =>
		placeholder.replace(/ /g, '\u00a0'),
	);
	for (const raw of joined.split(/[ \t]+/)) {
		if (raw === '—' || raw === '…' || raw === 'then' || raw === '#' || raw.startsWith('(')) break;
		const token = raw.replace(/[`),.;:]+$/, '');
		if (token !== '') tokens.push(token);
		if (token !== raw) break;
	}
	return tokens;
}

/** A `sudo` command and the directory the text last `cd`-ed into before it (null: none said). */
interface SudoCommand {
	tokens: string[];
	cwd: string | null;
}

const SUDO_AT = /(?:^|[\s`'"(])sudo\s/g;
/**
 * A directory change: `cd`/`pushd <dir>` sets it as written; a bare `cd` is the
 * operator's HOME (`~`, never a safe root); `popd` returns to a place the text
 * does not say (null).
 */
const CD = /(?:^|[;&|(]\s*|\s)(cd|pushd|popd)(?:\s+("[^"]+"|'[^']+'|[^\s;&|)]+))?(?=$|[\s;&|)])/g;

/**
 * Every `sudo …` command in `text`, with its working directory. Shell `\`
 * continuations are joined first (a path on the next line is still the
 * command's); a `cd <dir>` sets the directory for what follows it in the same
 * code block (a fence resets it) — so a relative `deploy/x.sh` is judged where
 * the operator is standing.
 */
function sudoCommandsIn(text: string): SudoCommand[] {
	const commands: SudoCommand[] = [];
	let cwd: string | null = null;
	for (const line of text.replace(/\\\n\s*/g, ' ').split('\n')) {
		if (/^\s*```/.test(line)) cwd = null;
		const events: { at: number; cd?: string | null }[] = [
			...[...line.matchAll(CD)].map((m) => ({
				at: m.index ?? 0,
				cd: m[1] === 'popd' ? null : (m[2] ?? '~').replace(/^["']|["']$/g, ''),
			})),
			...[...line.matchAll(SUDO_AT)].map((m) => ({ at: (m.index ?? 0) + m[0].indexOf('sudo') })),
		].sort((x, y) => x.at - y.at);
		for (const event of events) {
			if (event.cd !== undefined) cwd = event.cd;
			else commands.push({ tokens: cutCommand(line.slice(event.at)), cwd });
		}
	}
	return commands;
}

/** A flag, a redirection (`>/dev/null`, `2>…`), a URL, a port list (`80,443/tcp`). */
const NOT_A_PATH = /^(?:-|\d*>|[a-z]+:\/\/|\d)/;

/** The tokens after `sudo` that may name a file: `grep`'s first operand is its PATTERN, not a path. */
function operands(tokens: readonly string[]): string[] {
	const rest = tokens.slice(1);
	if (rest[0] !== 'grep') return rest;
	const at = rest.findIndex((token, i) => i > 0 && (!token.startsWith('-') || token === '--'));
	const pattern = rest[at] === '--' ? at + 1 : at;
	return at < 0 ? rest : rest.filter((_, i) => i !== pattern);
}

/** Every `sudo …` command in `text`, as its tokens (to the end of the clause it sits in). */
function sudoCommands(text: string): string[][] {
	return sudoCommandsIn(text).map(({ tokens }) => tokens);
}

/**
 * The paths a command's tokens name (`--flag=/path` included), quotes stripped:
 * an absolute one as it is; a RELATIVE one (a `/` in it) joined to the `cd`
 * before it — or, when the text said no `cd`, `?<token>`: the operator's
 * directory is unknown (it may be the instance's tree), so it cannot be shown
 * outside the instance dir and is an offence. Variables and placeholders
 * (`$X/…`, `<x>/…`, `@@X@@/…`) stay as written: the docs leg judges them.
 */
function namedPaths({ tokens, cwd }: SudoCommand): string[] {
	return operands(tokens)
		.map((token) =>
			token
				.replace(/\u00a0/g, ' ')
				.replace(/^[^=/]*=/, '')
				.replace(/\)+$/, '')
				// shell quoting is no part of the path: `"$SRC"/deploy/x` is `$SRC/deploy/x`
				.replace(/["']/g, ''),
		)
		.filter((token) => token.includes('/') && !NOT_A_PATH.test(token))
		.map((token) => {
			if (token.startsWith('/')) return normalize(token);
			if (/^(?:[$<@~]|[A-Z][A-Z0-9_]*(?:\/|$))/.test(token)) return token;
			if (cwd === null) return `?${token}`;
			const joined = `${cwd.replace(/\/+$/, '')}/${token}`;
			return joined.startsWith('/') ? normalize(joined) : joined;
		});
}

/**
 * Does it act as root on what it names? `sudo -u <user>` / `--user=<user>` and
 * `sudo runuser -u <user> --` run as that user (root only when named root); an
 * INSPECTION program (`ls`, `stat`) names a path without opening its content or
 * running it — a link there shows as a link, never followed into root's reach.
 */
function runsAsRoot(tokens: readonly string[]): boolean {
	const asUser = (at: number) =>
		tokens[at] === '-u' ? tokens[at + 1] : /^--user=(.+)$/.exec(tokens[at] ?? '')?.[1];
	const user = tokens[1] === 'runuser' ? asUser(2) : asUser(1);
	if (user !== undefined) return user === 'root' || user === '0';
	return !INSPECTION_ONLY.has(tokens[1] ?? '');
}

/** Programs that report on a path without reading its content or executing it. */
const INSPECTION_ONLY: ReadonlySet<string> = new Set(['ls', 'stat']);

interface Emitted {
	emitter: string;
	text: string;
}

/** The root-run commands of the emitted texts that name a path inside one of `instanceDirs`. */
function offending(
	emitted: readonly Emitted[],
	instanceDirs: readonly string[],
): { emitter: string; command: string; path: string }[] {
	const found: { emitter: string; command: string; path: string }[] = [];
	for (const { emitter, text } of emitted) {
		for (const command of sudoCommandsIn(text)) {
			if (!runsAsRoot(command.tokens)) continue;
			for (const path of namedPaths(command)) {
				if (path.startsWith('?') || instanceDirs.some((dir) => pathUnderRoot(path, dir))) {
					found.push({ emitter, command: command.tokens.join(' '), path });
				}
			}
		}
	}
	return found;
}

// ── (c) the update run's host_units over a real tree in a scratch install folder

const INSTALL_FOLDER = join(base, 'home', 'ded_zzupd');
const TREE = join(INSTALL_FOLDER, 'dedalo');
const OLD_REFRESH = `sudo /opt/dedalo/bun/${BUN_PIN}/bun run ${TREE}/scripts/ops/host_units_refresh.ts --instance zzupd`;

function plantTree(): string[] {
	mkdirSync(join(TREE, 'deploy/systemd'), { recursive: true });
	const names = readdirSync(join(REPO_ROOT, 'deploy/systemd')).filter(
		(name) => name.endsWith('.service') || name.endsWith('.timer'),
	);
	for (const name of names) {
		writeFileSync(
			join(TREE, 'deploy/systemd', name),
			readFileSync(join(REPO_ROOT, 'deploy/systemd', name), 'utf8'),
		);
	}
	return names;
}

function manifest(over: Record<string, unknown> = {}): string {
	return JSON.stringify({
		format: 1,
		instance: 'zzupd',
		stamp: 'abcdef0123456789',
		read_write_paths: [INSTALL_FOLDER, '/srv/dedalo/zzupd', '/run/dedalo-zzupd', '/tmp'],
		refresh: OLD_REFRESH,
		planned: {
			MEDIA_PATH: '/srv/dedalo/zzupd/dedalo/media',
			DEDALO_BACKUP_DIR: `${INSTALL_FOLDER}/backups`,
			SERVER_UNIX_SOCKET: '/run/dedalo-zzupd/dedalo_ts.sock',
		},
		...over,
	});
}

/** The host_units verdict (detail + offer) of one real host read. */
async function hostUnitsEmitted(
	state: HostUnitsState,
): Promise<{ detail: string; offer?: string }> {
	const predicate = RUN_VERIFY_PREDICATES.find((p) => p.id === 'host_units');
	if (predicate === undefined) throw new Error('no host_units predicate');
	const verdict = await predicate.check(
		{} as RunJournal,
		{
			hostUnits: async () => state,
		} as unknown as VerifyReads,
	);
	return verdict as { detail: string; offer?: string };
}

// ── (f) the census ───────────────────────────────────────────────────────────

/** The files whose text names a sudo command, enrolled above (each leg collects them). */
const ENROLLED: readonly string[] = [
	'src/config/units_refresh_command.ts',
	'src/core/install/host/production/engine_delegate.ts',
	'src/core/install/host/production/refresh_units_verb.ts',
	'src/core/install/host/production/units_refresh.ts',
];

/** Files that name `sudo` for something else — none can name an instance file. */
const EXEMPT: Readonly<Record<string, string>> = {
	'src/core/publication_host/pair_flow.ts':
		'the publication machine (another host): `sudo cat <credential>` of its own agent',
	'src/core/publication_host/agent_client.ts':
		'`sudo -u <engine user>` — runs as the engine user, never root',
	'src/core/area_maintenance/widgets/publication_hosts.ts':
		'`sudo -u <engine user>` — runs as the engine user, never root',
	'client/dedalo/core/area_maintenance/widgets/publication_hosts/js/render_publication_hosts.js':
		'`sudo -u <engine user>` — runs as the engine user, never root',
	'client/dedalo/core/area_maintenance/widgets/update_code/js/render_update_status.js':
		"the docker route: `./deploy/dedalo-image-updater.sh` in the OPERATOR's checkout (no service user owns it)",
	'src/core/install/dev_trust.ts': 'developer route: the system CA tools (no instance dir exists)',
	'src/core/install/dev_certificate.ts':
		'developer route: the system CA tools (no instance dir exists)',
	'src/core/install/dev_serve.ts': 'developer route: `sudo … --resume` of the installer',
	'src/core/install/probes.ts': '`sudo sh install.sh` — the installer the operator started',
	'src/core/install/screen_text.ts': '`sudo sh install.sh` — the installer the operator started',
	'src/core/install/screen_model.ts': '`sudo sh install.sh` — the installer the operator started',
	'src/core/install/install_probe_client.ts': 'a comment on a sudo-run installer (no command)',
	'src/core/install/host/host_executor.ts':
		'`sudo sh install.sh` — the installer the operator started',
	'src/core/install/host/production/preflight.ts':
		'`sudo sh install.sh …` — the installer the operator started',
	'src/core/install/host/production/tls.ts':
		'the system CA tools (update-ca-certificates / update-ca-trust)',
	'src/core/install/host/tls_trust.ts':
		'the system CA tools (update-ca-certificates / update-ca-trust)',
	'src/core/install/host/stack/preflight.ts': 'docker route: systemctl / usermod of docker',
	'src/core/install/host/stack/up.ts': 'docker route: `sudo ss -tlnp`',
	'src/core/install/host/stack/health.ts': 'docker route: the system CA tools',
	'src/core/install/install_plan.ts':
		"`sudo sh install.sh --release <archive> …` — the verb's own usage sentence (the bootstrap form)",
	'src/config/install_state.ts': '`sudo sh install.sh … --resume` — the installer',
	'src/core/install/host/production/refresh_units_cli.ts':
		'`sudo sh install.sh …` — the root refusal of the verb the operator started',
	'scripts/ci/instance_tier.sh': 'a comment on the drill runner (no sudo reaches a host)',
	'scripts/install_main.ts': '`sudo sh install.sh` — the installer the operator started',
	'scripts/publication_host_init_drill.ts': 'a drill on a scratch publication machine',
	'scripts/publication_host_pair.ts': 'the publication machine pairing (`sudo -u`)',
	'scripts/site_builder_pair.ts': 'the site-builder pairing (`sudo -u`)',
	'scripts/publication_host_agent_drill.ts': 'a drill on a scratch publication machine',
	'scripts/publication_host_engine_drill.ts': 'a drill on a scratch publication machine',
	'scripts/lib/publication_host_agent_scene.ts': 'a drill on a scratch publication machine',
	'scripts/lib/publication_host_agent_drill_kit.ts': 'a drill on a scratch publication machine',
};

const CENSUS_ROOTS = ['src', 'scripts', 'tools', 'client/dedalo/core'];

function censusFiles(): string[] {
	const found: string[] = [];
	for (const root of CENSUS_ROOTS) {
		for (const entry of readdirSync(join(REPO_ROOT, root), {
			recursive: true,
			withFileTypes: true,
		})) {
			if (!entry.isFile() || !/\.(ts|js|sh)$/.test(entry.name)) continue;
			const path = join(entry.parentPath, entry.name);
			if (path.includes('/node_modules/')) continue;
			if (/(?:^|[\s`'"(])sudo\s/.test(readFileSync(path, 'utf8'))) {
				found.push(relative(REPO_ROOT, path));
			}
		}
	}
	return found.sort();
}

// ── the gate ─────────────────────────────────────────────────────────────────

/**
 * EVERY PLACE THE SERVICE ACCOUNT CAN WRITE, DERIVED, never spelled — a root
 * command may name none of them (it would run, read or write what the account
 * can replace):
 *   - the installer's own render (render.ts writableRoots over a production plan:
 *     the install folder, the backup dir, the web/media root, the client publish
 *     dir, the socket dir…), each with the plan's instance name as a wildcard, plus
 *     the default install folder's prefix (productionIdentityDefaults);
 *   - the manual's own layout tables (manual_install.md): the install folder, an
 *     account-owned parent ("(the account's)"), the release tree, MEDIA_PATH, and
 *     the single-unit set's instance directory, code and MEDIA_PATH.
 * The shared temp dirs (`/tmp`, `/var/tmp`) and the PostgreSQL socket dir are in
 * the render too: every account can write them, so they are judged the same way.
 */
const PROBE = 'zzprobe';
const DEFAULT_FOLDER_PREFIX = productionIdentityDefaults(PROBE).install_dir.slice(0, -PROBE.length);

/** The render's writable roots, the instance name a wildcard: `^<root>(/|$)`. */
function renderedWritable(): RegExp[] {
	const { plan } = productionPlan(VARIANT);
	const instance = plan.answers.instance;
	return writableRoots(instancePaths(plan.answers, BUN_PIN), plan.answers).map((root) => {
		const parts = root.split(instance).map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
		return new RegExp(`^${parts.join('[a-z][a-z0-9_]*')}(?:/|$)`);
	});
}

/** The manual's layout-table rows that name a place the account owns (labels as the tables write them). */
const ACCOUNT_ROWS = [
	'install folder `DIR`',
	'its parent',
	'the release tree',
	'`MEDIA_PATH`',
	"instance directory (service user's)",
	'the code',
];

/**
 * The account-owned places of the manual's layout tables. FAILS CLOSED: a label of
 * ACCOUNT_ROWS the page no longer spells is a throw, never a narrower judged set;
 * so is a parent row with no account-owned cell, or a row naming no path.
 */
function manualWritableOf(page: string): string[] {
	const folders: string[] = [];
	const seen = new Set<string>();
	for (const line of page.split('\n')) {
		const cells = line
			.trim()
			.split('|')
			.map((cell) => cell.trim());
		const label = cells[1] ?? '';
		if (!ACCOUNT_ROWS.includes(label)) continue;
		const before = folders.length;
		for (const cell of cells.slice(2)) {
			// a parent counts only where the table says the account owns it
			if (label === 'its parent' && !cell.includes("(the account's)")) continue;
			for (const m of cell.matchAll(/`(\/[^`]+)`/g))
				folders.push((m[1] as string).replace(/\/+$/, ''));
		}
		if (folders.length === before)
			throw new Error(`manual_install.md: the row '${label}' names no account-owned path`);
		seen.add(label);
	}
	const missing = ACCOUNT_ROWS.filter((label) => !seen.has(label));
	if (missing.length > 0) {
		throw new Error(
			`manual_install.md no longer spells the layout row(s) ${missing.join(', ')}: rename ACCOUNT_ROWS with it`,
		);
	}
	return [...new Set(folders)];
}

function manualWritable(): string[] {
	return manualWritableOf(readFileSync(join(REPO_ROOT, 'docs/install/manual_install.md'), 'utf8'));
}

interface AccountWritable {
	patterns: RegExp[];
	folders: string[];
}

let derived: AccountWritable | null = null;

/** Derived once per run (the plan build is not free). */
function accountWritable(): AccountWritable {
	derived ??= { patterns: renderedWritable(), folders: manualWritable() };
	return derived;
}

function underAccountWritable(path: string, judged: AccountWritable): boolean {
	return (
		path.startsWith(DEFAULT_FOLDER_PREFIX) ||
		judged.patterns.some((pattern) => pattern.test(path)) ||
		judged.folders.some((dir) => pathUnderRoot(path, dir))
	);
}

/**
 * The ONLY non-absolute roots a root operand may start from (an ALLOWLIST: any other
 * variable, placeholder or `~` form is an offence, as an unknown directory is) —
 * each bound by the pages to a root-owned place.
 */
const SAFE_ROOTS: Readonly<Record<string, string>> = {
	$SRC: 'the release copy verified against its sha256, root-owned (manual_install.md host_runtime)',
	ROOT_BIN_DIR:
		"the root bin directory (root's, outside the instance directory — the single-unit table)",
	$ROOT_BIN_DIR: 'the same, as the render block binds it',
};

/**
 * A safe root is trusted only through what the pages BIND it to, and a binding
 * is trusted only as one of these EXACT spellings — compared byte for byte after
 * whitespace runs fold to one blank, no shell parsed. Any other binding of a
 * bound key (`KEY=`, `KEY+=`, a quoted assignment, `read … KEY`, `for KEY in`,
 * `printf -v KEY`) is red, sound or not: fail closed. A listed spelling no page
 * uses is red too (stale). `I` (the instance name REL embeds) is judged on every
 * page that binds REL.
 */
const BOUND_KEYS = ['SRC', 'REL', 'ROOT_BIN_DIR'] as const;
type BindingKey = (typeof BOUND_KEYS)[number] | 'I';

const BINDING_SPELLINGS: readonly { spelling: string; reason: string }[] = [
	{
		spelling: 'I=prado',
		reason:
			"the manual's example instance name: a bare word, so REL stays one directory under the state root",
	},
	{
		spelling: 'REL=/var/lib/dedalo-install/release-$I',
		reason:
			"the root-owned hand-over directory, under the installer's state root (manual_install.md host_runtime)",
	},
	{
		spelling:
			'SRC=$(dirname "$(dirname "$(ls "$REL"/tree/scripts/install.ts "$REL"/tree/*/scripts/install.ts 2>/dev/null)")")',
		reason:
			'the release tree unpacked in $REL after its sha256 check: the directory holding scripts/install.ts',
	},
	{
		spelling: 'ROOT_BIN_DIR=/opt/dedalo/bin',
		reason:
			"root's bin directory, outside every instance directory (the single-unit table; PRODUCTION.md)",
	},
];

const KEY = '(SRC|REL|ROOT_BIN_DIR|I)';
/** Every form that binds a key: an assignment (no identifier char before it), `read`, `for`, `printf -v`. */
const BINDING_FORMS = new RegExp(
	[
		`(?<![A-Za-z0-9_$\\{])${KEY}\\+?=`,
		`(?:^|[;&|(]\\s*)read(?:\\s+-\\S+)*(?:\\s+[A-Za-z_][A-Za-z0-9_]*)*?\\s+${KEY}\\b`,
		`(?:^|[;&|(]\\s*)for\\s+${KEY}\\s+in\\b`,
		`\\bprintf\\s+-v\\s+${KEY}\\b`,
	].join('|'),
	'gm',
);

interface Binding {
	key: BindingKey;
	value: string;
	spelling: string | null;
	offence: string | null;
}

/** Every binding of a key in `text`: the listed spelling it IS (byte-exact, then a blank/backtick/end), or an offence. */
function bindingsIn(text: string): Binding[] {
	const joined = text.replace(/\\\n\s*/g, ' ');
	const found: Binding[] = [];
	for (const m of joined.matchAll(BINDING_FORMS)) {
		const key = (m[1] ?? m[2] ?? m[3] ?? m[4]) as BindingKey;
		const at = (m.index ?? 0) + m[0].lastIndexOf(key);
		const rest = (joined.slice(at).split('\n')[0] as string).replace(/\s+/g, ' ').trimEnd();
		const value = rest.length > 160 ? `${rest.slice(0, 160)}…` : rest;
		const quoted = /["']/.test(joined[at - 1] ?? '');
		const assignment = m[1] !== undefined && !quoted;
		const listed = assignment
			? BINDING_SPELLINGS.find(
					({ spelling }) =>
						rest.startsWith(spelling) && /^(?:$|[ `])/.test(rest.slice(spelling.length)),
				)
			: undefined;
		found.push({
			key,
			value,
			spelling: listed?.spelling ?? null,
			offence: listed === undefined ? `${key} bound by an unlisted spelling` : null,
		});
	}
	return found;
}

/** The listed spellings no binding in `bindings` uses (each one is a stale entry). */
function staleSpellings(bindings: readonly Binding[]): string[] {
	const used = new Set(bindings.map(({ spelling }) => spelling));
	return BINDING_SPELLINGS.map(({ spelling }) => spelling).filter(
		(spelling) => !used.has(spelling),
	);
}

/** A page's judged bindings: SRC / REL / ROOT_BIN_DIR always, `I` where the page binds REL. */
function judgedBindings(text: string): Binding[] {
	const all = bindingsIn(text);
	const bindsRel = all.some(({ key }) => key === 'REL');
	return all.filter(({ key }) => key !== 'I' || bindsRel);
}

/** The root a non-absolute operand starts from: `$X`, exactly `${X}` → `$X`, else its first segment. */
function operandRoot(path: string): string {
	const braced = /^\$\{([A-Za-z_][A-Za-z0-9_]*)\}/.exec(path);
	if (braced !== null) return `$${braced[1]}`;
	return path.split('/')[0] as string;
}

/**
 * One operand's offence, or null: unknown directory; inside an account-writable
 * place; an unlisted root; or, after a listed root, a `..` segment (it climbs out)
 * or any further expansion (`${X:-…}`, `$(…)`, `$Y`, a backtick — its value is
 * not the root's).
 */
function operandOffence(path: string, judged: AccountWritable): string | null {
	if (path.startsWith('?')) return `${path.slice(1)} (no cd said)`;
	if (path.startsWith('/')) return underAccountWritable(path, judged) ? path : null;
	const root = operandRoot(path);
	if (!(root in SAFE_ROOTS)) return `${path} (root ${root} is not a root-owned place)`;
	const after = path.slice(path.startsWith('${') ? root.length + 2 : root.length);
	if (after.split('/').includes('..')) return `${path} (climbs out of ${root})`;
	if (/[$`]/.test(after)) return `${path} (an expansion after ${root})`;
	return null;
}

/**
 * Docs commands that name such a path as root but no PRODUCTION instance folder —
 * each EXACT command (an operand added to one is judged again) with why. A listed
 * command no page holds is red too (stale exemption).
 */
const DOCS_EXEMPT: readonly { commands: readonly string[]; reason: string }[] = [
	{
		commands: [
			'sudo ./deploy/dedalo-image-updater.sh install-units',
			'sudo ./deploy/dedalo-image-updater.sh uninstall-units',
			'sudo ./deploy/dedalo-image-updater.sh',
		],
		reason:
			'the docker route: run from the stack checkout, the operator account that owns it (its units run User=<that owner>); no instance service account exists on that route',
	},
	{
		commands: [
			'sudo deploy/dedalo-image-updater.sh install-units [--stack-dir DIR] [--user NAME]',
			'sudo deploy/dedalo-image-updater.sh uninstall-units',
		],
		reason: "the same docker-route command, in the script's own usage header (leg g)",
	},
	{
		commands: [
			'sudo cp apache/dedalo_api.conf /etc/apache2/conf-available/',
			'sudo cp nginx/dedalo_api.conf /etc/nginx/conf.d/',
		],
		reason:
			'the publication API v2 checkout (publication/server_api/v2/), a web-server config copied from its own deployment — no Dédalo instance folder',
	},
	{
		commands: ['sudo chown -R _dedalo_user:_dedalo_user /srv/dedalo/media'],
		reason:
			'the v6 migration hands the media root TO the service account (chown -R does not follow links: -P is its default) — nothing in it is opened or run',
	},
	{
		commands: ['sudo find / /tmp /var/tmp -xdev -user <user> -print -quit'],
		reason:
			'inspection before removing an account: lists the first file it still owns (no -exec, no -delete) — nothing is opened or run',
	},
	{
		commands: [
			'sudo install -d -o dedalo -g dedalo -m 0750 /opt/dedalo/app',
			'sudo mv /opt/dedalo/master_dedalo /opt/dedalo/private /opt/dedalo/backups /opt/dedalo/app/',
		],
		reason:
			'the one-time move INTO the hand layout: root creates the empty instance folder and renames the old root-owned tree into it, before the service user owns anything in it — nothing in it is opened or run',
	},
];

/** A page's root `sudo` commands that name an instance folder, a path it cannot place, or the retired script. */
function docsOffences(page: string, text: string, used: Set<string> = new Set()): string[] {
	const found = text.includes('host_units_refresh') ? [`${page}: host_units_refresh`] : [];
	const judged = accountWritable();
	for (const command of sudoCommandsIn(text)) {
		if (!runsAsRoot(command.tokens)) continue;
		const joined = command.tokens.join(' ');
		if (DOCS_EXEMPT.some(({ commands }) => commands.includes(joined))) {
			used.add(joined);
			continue;
		}
		const bad = namedPaths(command)
			.map((path) => operandOffence(path, judged))
			.filter((offence) => offence !== null);
		if (bad.length > 0) found.push(`${page}: ${joined} [${bad.join(', ')}]`);
	}
	return found;
}

describe('RCD-04: no operator sudo command runs a file of the instance dir as root', () => {
	test('the cutter: a clause, a quoted command, `sudo -u`, an absolute path inside the dir', () => {
		expect(
			sudoCommands('re-render: sudo /x/bun run /home/ded_a/dedalo/s.ts --instance a (then)'),
		).toEqual([['sudo', '/x/bun', 'run', '/home/ded_a/dedalo/s.ts', '--instance', 'a']]);
		expect(sudoCommands(unitsRefreshCommand('a'))[0]?.join(' ')).toMatch(VERB);
		expect(runsAsRoot(['sudo', '-u', 'ded_a', 'grep'])).toBe(false);
		expect(runsAsRoot(['sudo', 'grep'])).toBe(true);
		expect(runsAsRoot(['sudo', 'runuser', '-u', 'ded_a', '--', 'sh'])).toBe(false);
		expect(runsAsRoot(['sudo', 'runuser', '-u', 'root', '--', 'sh'])).toBe(true);
		expect(runsAsRoot(['sudo', 'ls', '-Zd', '/home/ded_a/dedalo'])).toBe(false);
		expect(
			offending([{ emitter: 'x', text: 'sudo grep k /home/ded_a/private/.env' }], ['/home/ded_a']),
		).toHaveLength(1);
		expect(
			offending([{ emitter: 'x', text: 'sudo grep k /home/ded_a2/private/.env' }], ['/home/ded_a']),
		).toHaveLength(0);
		// a RELATIVE path is judged where the operator stands: after a cd into the tree…
		const cdInto =
			'```shell\ncd /home/ded_a/dedalo\nsudo install -m 0755 \\\n  deploy/x.sh /opt/bin/\n```\n';
		expect(offending([{ emitter: 'x', text: cdInto }], ['/home/ded_a'])).toEqual([
			{
				emitter: 'x',
				command: 'sudo install -m 0755 deploy/x.sh /opt/bin/',
				path: '/home/ded_a/dedalo/deploy/x.sh',
			},
		]);
		// …or nowhere said (it may be the tree): an offence; a cd into a root-owned copy is not
		expect(
			offending([{ emitter: 'x', text: 'sudo install deploy/x.sh /opt/bin/' }], ['/home/ded_a']),
		).toHaveLength(1);
		expect(
			offending(
				[{ emitter: 'x', text: 'cd /var/lib/rel/tree && sudo install deploy/x.sh /opt/bin/' }],
				['/home/ded_a'],
			),
		).toHaveLength(0);
		// the fence resets the directory; the docs' spellings of an instance folder
		expect(sudoCommandsIn('cd /a\n```\nsudo x\n')[0]?.cwd).toBeNull();
		expect(
			docsOffences('p', 'cd "$INSTANCE_DIR/master_dedalo"\nsudo install deploy/x.sh /b/'),
		).toHaveLength(1);
		expect(
			docsOffences('p', 'cd /opt/dedalo/app/master_dedalo\nsudo install deploy/x.sh /b/'),
		).toHaveLength(1);
		expect(docsOffences('p', 'cd "$SRC"\nsudo install deploy/x.sh /b/')).toHaveLength(0);
		// an ALLOWLIST: a `~` form, an unlisted variable, a placeholder root — each an offence
		expect(docsOffences('p', 'cd ~ded_a/dedalo\nsudo install deploy/x.sh /b/')).toHaveLength(1);
		expect(docsOffences('p', 'cd "$DEDALO_DIR"\nsudo install deploy/x.sh /b/')).toHaveLength(1);
		expect(docsOffences('p', 'sudo install "$HOME"/dedalo/deploy/x.sh /b/')).toHaveLength(1);
		expect(docsOffences('p', 'sudo cat <dir>/private/.env')).toHaveLength(1);
		// the instance folders are derived: the installer's default, the hand layout's table
		expect(DEFAULT_FOLDER_PREFIX).toBe('/home/ded_');
		expect(docsOffences('p', 'sudo grep k /home/ded_x/private/.env')).toHaveLength(1);
		expect(docsOffences('p', 'sudo grep k /opt/dedalo/app/private/.env')).toHaveLength(1);
		expect(docsOffences('p', 'sudo grep k /etc/x.conf')).toHaveLength(0);
		// every place the account can write: the account-owned parent of a hosting account,
		// the media root, the socket dir — not only the instance tree (the 32c90b3d79 regression)
		expect(manualWritable()).toContain('/home/my_domain.org');
		expect(manualWritable()).not.toContain('/home');
		// fail closed: a renamed label, or a parent no longer marked the account's, throws
		const page = readFileSync(join(REPO_ROOT, 'docs/install/manual_install.md'), 'utf8');
		expect(() => manualWritableOf(page.replace('| its parent |', '| the parent |'))).toThrow(
			'its parent',
		);
		expect(() =>
			manualWritableOf(page.replace('| install folder `DIR` |', '| install dir |')),
		).toThrow('install folder');
		expect(() => manualWritableOf(page.replaceAll("(the account's)", '(owned)'))).toThrow(
			'names no',
		);
		expect(docsOffences('p', 'sudo sh /home/my_domain.org/x.sh')).toHaveLength(1);
		expect(docsOffences('p', 'sudo sh /srv/dedalo/zzx/dedalo/media/x.sh')).toHaveLength(1);
		expect(docsOffences('p', 'sudo sh /run/dedalo-zzx/x.sh')).toHaveLength(1);
		expect(docsOffences('p', 'sudo sh /tmp/x.sh')).toHaveLength(1);
		expect(docsOffences('p', 'sudo sh /home/other/x.sh')).toHaveLength(0);
		// an exemption is the EXACT command: an operand added to one is judged again
		expect(
			docsOffences('p', 'sudo cp apache/dedalo_api.conf /etc/apache2/conf-available/'),
		).toEqual([]);
		expect(
			docsOffences('p', 'sudo cp apache/dedalo_api.conf /home/ded_x/dedalo/deploy/'),
		).toHaveLength(1);
		expect(
			docsOffences(
				'p',
				'sudo install -d -o dedalo -g dedalo -m 0750 /opt/dedalo/app /opt/dedalo/app/master_dedalo/deploy/x',
			),
		).toHaveLength(1);
	});

	test('(a)+(b) the installer: a production install and the root units refresh', async () => {
		const host = sceneHost(base);
		const { outcome, transcript } = await runHost(
			host,
			freshRequest(productionPlan(VARIANT).planFile),
		);
		expect(outcome.result).toBe('complete');
		const emitted: Emitted[] = [
			...[...transcript.lines, ...transcript.told].map((text) => ({
				emitter: 'install run',
				text,
			})),
			...transcript.shown.map((text) => ({ emitter: 'install show-once', text })),
		];
		const written = scratchFilePaths(host.root).filter(
			(path) => !path.includes(`/${SCRATCH_DIR}/`) && statSync(path).size < 1_000_000,
		);
		for (const path of written) {
			emitted.push({ emitter: relative(host.root, path), text: readFileSync(path, 'utf8') });
		}
		// the manifest names the verb (the boot refusal and the update read it from there)
		const manifestFile = written.find((path) => path.endsWith('dedalo-writable-roots.json'));
		expect(manifestFile).toBeDefined();
		const refresh = (
			JSON.parse(readFileSync(manifestFile as string, 'utf8')) as { refresh: string }
		).refresh;
		expect(refresh).toMatch(VERB);

		// (b) a stale sibling + an earlier shipped template: the refresh keeps it and names remedies
		plantStaleSibling(host, SIBLING);
		plantEarlierShipped(host);
		const deps = {
			fs: hostFs(host.root, join(host.root, SCRATCH_DIR, 'owners.json')),
			readRecord: readRecordOver(host),
			systemctl: () => undefined,
			source: host.source,
		};
		const report = refreshInstanceUnits(INSTANCE, deps);
		expect(report.blockers.map((b) => b.instance)).toEqual([SIBLING]);
		emitted.push({ emitter: 'refresh next', text: report.next });
		for (const blocker of report.blockers) {
			expect(blocker.refresh).toMatch(VERB);
			emitted.push({ emitter: 'sibling refresh', text: blocker.refresh ?? '' });
			emitted.push({ emitter: 'sibling remedy', text: blocker.remedy ?? '' });
		}
		expect(report.next).toContain('--refresh-units');
		const dirs = [INSTANCE, SIBLING].map(
			(name) => recordedPlanContext(name, deps).paths.instanceDir,
		);
		expect(dirs).toEqual([`/home/ded_${INSTANCE}`, `/home/ded_${SIBLING}`]);
		const commands = emitted.flatMap((e) => sudoCommands(e.text));
		expect(commands.length).toBeGreaterThan(3);
		expect(offending(emitted, dirs)).toEqual([]);
	});

	test("(c) the update run: every host_units state that offers the re-render offers THE VERB, never the manifest's old in-tree command", async () => {
		const names = plantTree();
		const manifestPath = join(base, 'zzupd-manifest.json');
		const templateOnHost = (stale: boolean) => async (path: string) => {
			if (path === manifestPath) return readFileSync(manifestPath, 'utf8');
			if (path === '/proc/self/cgroup') return '0::/system.slice/dedalo-ts@zzupd.service\n';
			const name = path.startsWith('/etc/systemd/system/') ? path.slice(20) : '';
			if (!names.includes(name)) return null;
			return stale
				? '# an earlier render\n'
				: readFileSync(join(TREE, 'deploy/systemd', name), 'utf8').replaceAll(
						'@@PG_SERVICE@@',
						'postgresql.service',
					);
		};
		const states: HostUnitsState[] = [];
		writeFileSync(manifestPath, manifest());
		states.push(
			await readHostUnitsState({ manifestPath, readText: templateOnHost(true), source: TREE }),
		);
		writeFileSync(manifestPath, manifest({ planned: undefined }));
		states.push(
			await readHostUnitsState({ manifestPath, readText: templateOnHost(false), source: TREE }),
		);
		states.push(
			await readHostUnitsState({ manifestPath: '', readText: templateOnHost(true), source: TREE }),
		);
		states.push(
			await readHostUnitsState({
				manifestPath: join(base, 'absent.json'),
				readText: async (path) =>
					path.endsWith('absent.json') ? null : templateOnHost(true)(path),
				source: TREE,
			}),
		);
		expect(states.map((s) => s.kind)).toEqual([
			'differs',
			'manifest_predates_plan',
			'legacy',
			'manifest_unreadable',
		]);
		const emitted: Emitted[] = [];
		for (const state of states) {
			const verdict = await hostUnitsEmitted(state);
			expect(verdict.detail, state.kind).toContain('--refresh-units');
			emitted.push({ emitter: `host_units ${state.kind}`, text: verdict.detail });
			if (state.kind !== 'manifest_unreadable') {
				expect(verdict.offer, state.kind).toMatch(VERB);
				expect(verdict.offer).toContain('--instance zzupd');
				emitted.push({ emitter: `host_units ${state.kind} offer`, text: verdict.offer ?? '' });
			}
		}
		expect(offending(emitted, [INSTALL_FOLDER])).toEqual([]);
	});

	test('(d) the boot refusal: every manifest failure that names the re-render names THE VERB', () => {
		const file = (name: string, text: string) => {
			const path = join(base, name);
			writeFileSync(path, text);
			return path;
		};
		const media = (value: string): ConfiguredWritablePath => ({
			label: 'MEDIA_PATH',
			path: value,
			key: 'MEDIA_PATH',
			value,
		});
		const refusals = [
			writableRootsRefusal(join(base, 'no_such.json'), []),
			writableRootsRefusal(file('bad.json', '{ not json'), []),
			// planned place the units predate (unrendered)
			writableRootsRefusal(
				file('unrendered.json', manifest({ read_write_paths: [INSTALL_FOLDER] })),
				[media('/srv/dedalo/zzupd/dedalo/media')],
			),
			// a manifest older than `planned`: the re-render writes the places in
			writableRootsRefusal(file('predates.json', manifest({ planned: undefined })), [
				media('/data/elsewhere/media'),
			]),
		];
		const emitted = refusals.map((text, at) => ({
			emitter: `boot refusal ${at}`,
			text: text ?? '',
		}));
		for (const { emitter, text } of emitted) expect(text, emitter).toContain('--refresh-units');
		expect(offending(emitted, [INSTALL_FOLDER])).toEqual([]);
	});

	test('(d2) the verb itself: its refusal names the bootstrap form, never a file of the instance', () => {
		const host = sceneHost(base);
		let refusal = '';
		try {
			refreshUnitsVerb(INSTANCE, {
				fs: hostFs(host.root, join(host.root, SCRATCH_DIR, 'owners.json')),
				readRecord: readRecordOver(host),
				systemctl: () => undefined,
				source: host.source,
				stageRoot: join(host.root, VERIFIED_STAGE_ROOT),
				stageUid: process.getuid?.() ?? 0,
				lockRun: () => () => undefined,
			});
		} catch (error) {
			refusal = (error as Error).message;
		}
		expect(refusal).toContain('sudo sh install.sh --release');
		expect(
			offending(
				[{ emitter: 'verb refusal', text: refusal }],
				[`/home/ded_${INSTANCE}`, host.source],
			),
		).toEqual([]);
	});

	test('(e) the docs: no sudo command runs a file of an instance folder, and none names the retired in-tree script', () => {
		const docs: string[] = [
			join(REPO_ROOT, 'engineering/PRODUCTION.md'),
			join(REPO_ROOT, 'engineering/TRIPWIRES.md'),
		];
		for (const entry of readdirSync(join(REPO_ROOT, 'docs'), {
			recursive: true,
			withFileTypes: true,
		})) {
			if (entry.isFile() && entry.name.endsWith('.md') && entry.name !== 'change_log.md') {
				docs.push(join(entry.parentPath, entry.name));
			}
		}
		const used = new Set<string>();
		const found = docs.flatMap((path) =>
			docsOffences(relative(REPO_ROOT, path), readFileSync(path, 'utf8'), used),
		);
		expect(docs.length).toBeGreaterThan(50);
		expect(found).toEqual([]);
		expect(
			DOCS_EXEMPT.flatMap(({ commands }) => commands).filter((command) => !used.has(command)),
		).toEqual([
			'sudo deploy/dedalo-image-updater.sh install-units [--stack-dir DIR] [--user NAME]',
			'sudo deploy/dedalo-image-updater.sh uninstall-units',
		]);
		for (const { reason } of DOCS_EXEMPT) expect(reason.length).toBeGreaterThan(10);
	});

	test('(g) the shipped deploy/ files and install.sh: every operator sudo line in them, judged like the docs', () => {
		const files = [join(REPO_ROOT, 'install.sh')];
		for (const entry of readdirSync(join(REPO_ROOT, 'deploy'), {
			recursive: true,
			withFileTypes: true,
		})) {
			if (entry.isFile()) files.push(join(entry.parentPath, entry.name));
		}
		const texts = files
			.map((path) => ({ page: relative(REPO_ROOT, path), text: readFileSync(path, 'utf8') }))
			.filter(({ text }) => !text.includes('\u0000'));
		// the anti-vacuity: the headers that tell an operator to copy a script in are read
		const commands = texts
			.flatMap(({ text }) => sudoCommandsIn(text))
			.filter((c) => runsAsRoot(c.tokens));
		expect(commands.filter((c) => c.tokens[1] === 'install').length).toBeGreaterThan(5);
		const used = new Set<string>();
		expect(texts.flatMap(({ page, text }) => docsOffences(page, text, used))).toEqual([]);
		expect([...used].sort()).toEqual([
			'sudo deploy/dedalo-image-updater.sh install-units [--stack-dir DIR] [--user NAME]',
			'sudo deploy/dedalo-image-updater.sh uninstall-units',
		]);
	});

	test('(e+g) the allowlist is live: every safe root is one some root operand of the docs or deploy/ starts from', () => {
		const files = [join(REPO_ROOT, 'install.sh'), join(REPO_ROOT, 'engineering/PRODUCTION.md')];
		for (const dir of ['docs', 'deploy']) {
			for (const entry of readdirSync(join(REPO_ROOT, dir), {
				recursive: true,
				withFileTypes: true,
			})) {
				if (entry.isFile() && entry.name !== 'change_log.md')
					files.push(join(entry.parentPath, entry.name));
			}
		}
		const roots = new Set(
			files
				.map((path) => readFileSync(path, 'utf8'))
				.filter((text) => !text.includes('\u0000'))
				.flatMap((text) => sudoCommandsIn(text))
				.filter((command) => runsAsRoot(command.tokens))
				.flatMap((command) => namedPaths(command))
				.filter((path) => !path.startsWith('/') && !path.startsWith('?'))
				.map((path) => operandRoot(path)),
		);
		expect(Object.keys(SAFE_ROOTS).filter((root) => !roots.has(root))).toEqual([]);
		for (const reason of Object.values(SAFE_ROOTS)) expect(reason.length).toBeGreaterThan(10);
	});

	test('(e+g) the safe roots are judged by their bindings: each bound somewhere, every binding root-owned', () => {
		// install.sh's own SRC is the script's variable (its tree), never an operator binding:
		// excluded — and so it may hold no root operand that starts from a safe root
		const bootstrap = readFileSync(join(REPO_ROOT, 'install.sh'), 'utf8');
		expect(
			sudoCommandsIn(bootstrap)
				.filter((command) => runsAsRoot(command.tokens))
				.flatMap((command) => namedPaths(command))
				.filter((path) => operandRoot(path) in SAFE_ROOTS),
		).toEqual([]);
		const files = [join(REPO_ROOT, 'engineering/PRODUCTION.md')];
		for (const dir of ['docs', 'deploy']) {
			for (const entry of readdirSync(join(REPO_ROOT, dir), {
				recursive: true,
				withFileTypes: true,
			})) {
				if (entry.isFile() && entry.name !== 'change_log.md')
					files.push(join(entry.parentPath, entry.name));
			}
		}
		const bindings = files.flatMap((path) =>
			judgedBindings(readFileSync(path, 'utf8')).map((binding) => ({
				...binding,
				page: relative(REPO_ROOT, path),
			})),
		);
		for (const key of BOUND_KEYS)
			expect(
				bindings.some((binding) => binding.key === key),
				key,
			).toBe(true);
		expect(
			bindings
				.filter(({ offence }) => offence !== null)
				.map(({ page, value, offence }) => `${page}: ${value} — ${offence}`),
		).toEqual([]);
		// a listed spelling no page uses is stale
		expect(staleSpellings(bindings)).toEqual([]);
		expect(staleSpellings(bindingsIn('I=prado\nROOT_BIN_DIR=/opt/dedalo/bin'))).toHaveLength(2);
		for (const { reason } of BINDING_SPELLINGS) expect(reason.length).toBeGreaterThan(10);
		// every `$`-root of SAFE_ROOTS is one of the bound keys
		for (const root of Object.keys(SAFE_ROOTS))
			expect(BOUND_KEYS as readonly string[]).toContain(root.replace(/^\$/, ''));
		// a red control must SEE the binding (an unseen one is no binding judged)
		const offence = (text: string) => bindingsIn(text)[0]?.offence;
		// the listed spellings, byte-exact (blank runs folded), end at a blank, backtick or the line end
		for (const { spelling } of BINDING_SPELLINGS) expect(offence(spelling)).toBeNull();
		expect(offence('`ROOT_BIN_DIR=/opt/dedalo/bin`), FROM')).toBeNull();
		expect(offence('REL=/var/lib/dedalo-install/release-$I   # the dir')).toBeNull();
		// fail closed: every other spelling is red — the reviews' climbs and expansions…
		expect(offence('SRC="$REL"/../../home/x')).toBeString();
		expect(offence('SRC=$(cd "$REL"; cd ~ded_x; pwd)')).toBeString();
		expect(offence('SRC=$(cd "$REL"; cd; pwd)')).toBeString();
		expect(offence('SRC=${REL:-/home/x}/tree')).toBeString();
		expect(offence('SRC=/home/x/dedalo # from $REL')).toBeString();
		expect(offence('SRC=/opt/a; ls "$REL"')).toBeString();
		expect(offence('ROOT_BIN_DIR=/opt/dedalo/bin/../../../home/ded_x')).toBeString();
		expect(offence('ROOT_BIN_DIR=/opt/dedalo/bin;/home/ded_x/run')).toBeString();
		expect(offence('REL=/var/lib/dedalo-install/release-$I/../../home/x')).toBeString();
		// …and an UNLISTED but sound spelling too
		expect(offence('SRC="$REL"/tree')).toBeString();
		expect(offence('ROOT_BIN_DIR=/usr/local/sbin')).toBeString();
		// every binding form is seen: +=, quoted, export, read, for, printf -v
		expect(offence('SRC+=/x')).toBeString();
		expect(offence('export "ROOT_BIN_DIR=/opt/dedalo/bin"')).toBeString();
		expect(offence('export "ROOT_BIN_DIR=/opt/dedalo/bin /home/ded_x"')).toBeString();
		expect(offence('read -r ROOT_BIN_DIR=/opt/dedalo/bin')).toBeString();
		expect(offence('export ROOT_BIN_DIR=/opt/dedalo/bin')).toBeNull();
		expect(offence('read -r SRC')).toBeString();
		expect(offence('for SRC in /home/x; do')).toBeString();
		expect(offence('printf -v SRC %s /home/x')).toBeString();
		expect(bindingsIn('DEDALO_SRC=/x MY_REL=/y $SRC=z')).toEqual([]);
		// I is judged where REL is bound, nowhere else
		expect(
			judgedBindings('I=x\nREL=/var/lib/dedalo-install/release-$I')[0]?.offence,
		).not.toBeNull();
		expect(judgedBindings('I=${I:-$(head -1)}')).toEqual([]);
	});

	test('(e) a safe-rooted operand may not climb out of its root or expand further', () => {
		expect(docsOffences('p', 'sudo sh "$SRC"/deploy/x.sh')).toEqual([]);
		expect(docsOffences('p', 'sudo sh "${SRC}"/deploy/x.sh')).toEqual([]);
		expect(docsOffences('p', 'sudo sh $SRC/../x')).toHaveLength(1);
		expect(docsOffences('p', 'sudo sh $SRC/deploy/../../x')).toHaveLength(1);
		expect(docsOffences('p', 'sudo sh ${SRC:-/home/ded_x}/x.sh')).toHaveLength(1);
		expect(docsOffences('p', 'sudo sh ${SRC#/x}/x.sh')).toHaveLength(1);
		expect(docsOffences('p', 'sudo sh $SRC/$(echo y)/x.sh')).toHaveLength(1);
		expect(docsOffences('p', 'sudo sh $SRC/$HOME/x.sh')).toHaveLength(1);
		expect(docsOffences('p', 'sudo install $ROOT_BIN_DIR/../x /b/')).toHaveLength(1);
		// the directory a relative operand resolves in: climbs, bare cd, popd
		expect(docsOffences('p', 'cd "$SRC"\nsudo sh ../x.sh')).toHaveLength(1);
		expect(docsOffences('p', 'cd /opt\nsudo sh ../home/ded_x/x.sh')).toHaveLength(1);
		expect(docsOffences('p', 'cd "$SRC"\ncd\nsudo sh deploy/x.sh')).toHaveLength(1);
		expect(docsOffences('p', 'cd "$SRC"; cd; sudo sh deploy/x.sh')).toHaveLength(1);
		expect(docsOffences('p', 'pushd "$SRC"\npopd\nsudo sh deploy/x.sh')).toHaveLength(1);
		expect(docsOffences('p', 'pushd "$SRC"\nsudo sh deploy/x.sh')).toEqual([]);
	});

	test('(f) census: every file naming a sudo command is enrolled or exempt with a reason', () => {
		const expected = [...ENROLLED, ...Object.keys(EXEMPT)].sort();
		expect(censusFiles()).toEqual(expected);
		for (const reason of Object.values(EXEMPT)) expect(reason.length).toBeGreaterThan(10);
	});
});
