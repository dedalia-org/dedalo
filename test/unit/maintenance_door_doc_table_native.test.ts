/**
 * RCX-295 gate — the maintenance manual's per-operation rule table IS the rule
 * the dispatcher enforces (src/core/update/door_class_table.ts).
 *
 *   1. the page's generated block equals renderDoorClassTable() (the table
 *      cannot drift from DOOR_CLASSES — re-render with
 *      `bun run scripts/render_door_classes.ts`);
 *   2. OUTCOME, every row: a maintenance admin who is not the superuser is
 *      refused by enterDoor (perm.superuser_required) exactly when the row says
 *      "the superuser"; a row's dry run, when it has one, admits that admin;
 *   3. the page no longer claims the state-writing operations are root-only.
 *
 *   4. HANDLER-LEVEL identity checks (RCY-399 — the table only saw enterDoor,
 *      so a root check inside a handler on an admin door stayed invisible):
 *      every comparison of a user id with the superuser's in the maintenance
 *      handlers (src/core/area_maintenance/**, src/core/update/**) is one the
 *      census below classifies — a REFUSAL backs only doors enterDoor refuses
 *      to a non-superuser, a CONDITIONAL one only a door declaring
 *      `superuserWhen` (printed in its row), a DISCLOSURE gates no door — and
 *      every literal `requireDoorSuperuser('<door>'` names a door enterDoor
 *      refuses to a non-superuser; requireDoorSuperuser itself refuses to run
 *      on a door that is not declared the superuser's.
 *
 *   5. PANEL CAPABILITIES (RDA-251, WC-2026-12-23-maintenance-panel-capabilities):
 *      what each panel is served (`value.capabilities`, on get_widget_value and on the
 *      catalog's eager value) is false for EXACTLY the actions enterDoor refuses this
 *      admin, and true for root — over every widget action, so a door that turns
 *      superuser-only is announced the same day. The older per-panel flags (is_root,
 *      can_migrate, build_release) must agree. The client half — no control for a
 *      withheld action — is client/dedalo/test/client/js/test_door_capability.js.
 *
 * Mutations (each red): enterDoor ignores `superuser: true` → leg 2; a row's
 * rule text says "a maintenance admin" for a superuser door → leg 2; a door
 * re-classed without a re-render → leg 1; a raw `if (principal.userId !== -1)
 * throw` in a handler → leg 4 (unclassified); set_media_access_mode declared
 * back to `A` → leg 4 (its requireDoorSuperuser door admits an admin);
 * dispatchGetWidgetValue or the catalog serving the value unstamped → leg 5;
 * doorCapabilities reading only the `superuser: true` doors → leg 5.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import {
	ALL_WIDGET_MODULES,
	__test as widgetRegistryTest,
} from '../../src/core/area_maintenance/widgets/registry.ts';
import type { WidgetModule } from '../../src/core/area_maintenance/widgets/support.ts';
import { type Principal, resolvePrincipal } from '../../src/core/security/permissions.ts';
import {
	DOOR_CLASSES,
	type DoorDeps,
	enterDoor,
	requireDoorSuperuser,
} from '../../src/core/update/door_class.ts';
import {
	currentDoorClassBlock,
	DOOR_TABLE_PAGE,
	renderDoorClassTable,
} from '../../src/core/update/door_class_table.ts';
import {
	installMaintenancePersonas,
	removeMaintenancePersonas,
} from '../helpers/maintenance_persona_fixture.ts';
import { requireSuiteMariadb, SUITE_MARIADB_DATABASES } from '../helpers/suite_mariadb.ts';

const ROOT_DIR = join(import.meta.dir, '..', '..');
const page = readFileSync(join(ROOT_DIR, DOOR_TABLE_PAGE), 'utf8');

/** A global admin with the maintenance grant — NOT the superuser. */
const ADMIN: Principal = { userId: 2, isGlobalAdmin: true, isDeveloper: true };

/** Seams that would let a destructive door through — the superuser check must refuse first. */
const OPEN_DEPS: DoorDeps = {
	runsRoot: '/nonexistent-zz-door-doc',
	requireBackup: async () => {},
	acquire: async () => ({ release: async () => {} }) as never,
	imageRequestOutstanding: () => false,
};

/** The page's row for `what`: its "Who may run it" cell. */
function ruleCell(what: string): string {
	const row = page.split('\n').find((line) => line.startsWith(`| \`${what}\` |`));
	expect(row).toBeDefined();
	return (row as string).split(' | ')[2]?.replace(/ \|$/, '') ?? '';
}

/** What enterDoor answers this admin: 'admitted' or the refusal code. */
async function outcome(what: string, options: Record<string, unknown>): Promise<string> {
	try {
		const release = await enterDoor(what, ADMIN, options, OPEN_DEPS);
		await release();
		return 'admitted';
	} catch (error) {
		return String((error as { code?: string }).code);
	}
}

describe('the maintenance page’s door table', () => {
	test('1. the page carries exactly the table rendered from DOOR_CLASSES', () => {
		expect(currentDoorClassBlock(page)).toBe(renderDoorClassTable());
	});

	test('2. each row’s rule is the outcome enterDoor gives a non-superuser maintenance admin', async () => {
		const wrong: string[] = [];
		for (const [what, declared] of Object.entries(DOOR_CLASSES)) {
			const rule = ruleCell(what);
			const real = declared.dryRun === undefined ? {} : { [declared.dryRun.option]: false };
			const expected = rule.startsWith('the superuser') ? 'perm.superuser_required' : 'admitted';
			const got = await outcome(what, real);
			if (got !== expected)
				wrong.push(`${what}: page "${rule}" → expected ${expected}, got ${got}`);
			if (declared.dryRun !== undefined) {
				expect(rule).toMatch(/its dry run( \(the default\))?: a maintenance admin$/);
				const dry = declared.dryRun.absentMeansDry ? {} : { [declared.dryRun.option]: true };
				const gotDry = await outcome(what, dry);
				if (gotDry !== 'admitted') wrong.push(`${what} (dry run): got ${gotDry}`);
			}
		}
		expect(wrong).toEqual([]);
		// the census is not vacuous: both kinds of row exist
		const cells = Object.keys(DOOR_CLASSES).map(ruleCell);
		expect(cells.filter((cell) => cell.startsWith('the superuser')).length).toBeGreaterThan(10);
		expect(cells.filter((cell) => cell === 'a maintenance admin').length).toBeGreaterThan(10);
	});

	test('the widget table has a row for every widget, naming its category and every operation it registers (RDA-1194)', () => {
		// `| ids | category | operations |`
		const rows = page
			.split('\n')
			.filter((line) => line.startsWith('| `'))
			.map((line) => line.split(' | '));
		const missing: string[] = [];
		for (const { spec, apiActions } of ALL_WIDGET_MODULES) {
			const row = rows
				.find(([ids, category]) => ids?.includes(`\`${spec.id}\``) && category === spec.category)
				?.join(' | ');
			if (row === undefined) {
				missing.push(`${spec.id}: no row in category ${spec.category}`);
				continue;
			}
			// the five address moves share one row, which says each action has the widget's name
			for (const action of Object.keys(apiActions ?? {})) {
				if (!row.includes(`\`${action}\``)) missing.push(`${spec.id}.${action}`);
			}
		}
		expect(missing).toEqual([]);
	});

	test('3. the page no longer says the state-writing operations are root-only', () => {
		expect(page).not.toContain('state-writing operations are root-only');
	});
});

/**
 * Every superuser-identity comparison in the maintenance handlers, keyed by
 * `<repo path>: <trimmed line>` WITH ITS OCCURRENCE COUNT (review F0: a second
 * identical line in an already-classified file must be red until classified),
 * classified. Equal both ways with the scan, count for count.
 *   refusal      the line refuses anyone but the superuser — `doors` are the
 *                doors whose handlers reach it; each must refuse a
 *                non-superuser at enterDoor (so the table says "the superuser")
 *   conditional  a per-request root rule on an admin door — `doors` must
 *                declare `superuserWhen` (the table prints the condition)
 *   disclosure   decides what a reader is SHOWN, refuses no door
 *   door_rule    the door table's OWN rule (door_class.ts) — what every other row is judged by
 */
type IdentityUse =
	| { count: number; kind: 'refusal' | 'conditional'; doors: string[] }
	| { count: number; kind: 'disclosure' | 'door_rule'; reason: string };

const IDENTITY_USES: Readonly<Record<string, IdentityUse>> = {
	'src/core/update/door_class.ts: return !doorIsSuperusers(what) || principal.userId === SUPERUSER_ID;':
		{
			count: 1,
			kind: 'door_rule',
			reason:
				'passesDoorSuperuserRule: the same rule projected as a panel capability (serve_code capabilities.build_release, P3-11) — refuses nothing; enterDoor still enforces',
		},
	'src/core/update/door_class.ts: if (principal.userId !== SUPERUSER_ID) {': {
		count: 1,
		kind: 'door_rule',
		reason:
			'requireSuperuser itself: enterDoor (every superuser-class door) and requireDoorSuperuser call it — legs 1/2 and the literal-call leg judge it through the dispatcher',
	},
	'src/core/update/preconditions.ts: if (principal.userId !== SUPERUSER_ID) {': {
		count: 1,
		kind: 'refusal',
		doors: [
			'update_code.update_code',
			'update_code.restore_code',
			'update_code.delete_restore_point',
			'update_code.request_image_update',
			'update_data_version.update_data_version',
		],
	},
	'src/core/update/image_update_request.ts: if (principal.userId !== SUPERUSER_ID) {': {
		count: 1,
		kind: 'refusal',
		doors: ['update_code.cancel_image_update_request'],
	},
	'src/core/update/status.ts: if (principal.userId !== SUPERUSER_ID) {': {
		count: 2, // backupFreshCheck + diskSpaceCheck
		kind: 'disclosure',
		reason: 'the update panel’s backup_fresh / disk_space lines: unknown for a non-superuser',
	},
	"src/core/update/status.ts: check('superuser', principal.userId === SUPERUSER_ID ? 'ok' : 'blocked'),":
		{
			count: 1,
			kind: 'disclosure',
			reason: 'the update panel’s `superuser` line',
		},
	'src/core/area_maintenance/widgets/media_control.ts: is_root: principal.userId === -1,': {
		count: 1,
		kind: 'disclosure',
		reason: 'the widget’s is_root flag (the client hides the mode switch)',
	},
	'src/core/area_maintenance/widgets/publication_hosts.ts: const isRoot = principal.userId === SUPERUSER_ID;':
		{
			count: 1,
			kind: 'disclosure',
			reason: 'get_value carries the drafts only to root',
		},
	"src/core/area_maintenance/widgets/reconcile_status.ts: return policy === 'admin' || principal.userId === SUPERUSER_ID;":
		{
			count: 1,
			kind: 'disclosure',
			reason: 'the listing’s can_apply flag',
		},
	'src/core/area_maintenance/widgets/reconcile_status.ts: if (principal.userId === SUPERUSER_ID) return;':
		{
			count: 1,
			kind: 'conditional',
			doors: ['reconcile_status.run_reconcile'],
		},
};

const IDENTITY_CHECK =
	/\buserId\s*[!=]==?\s*(?:-1|SUPERUSER_ID)\b|\b(?:-1|SUPERUSER_ID)\s*[!=]==?\s*[\w.]*userId\b/;
const LITERAL_DOOR_CALL = /requireDoorSuperuser\(\s*'([a-z_]+\.[a-z_]+)'/g;
const SCANNED = ['src/core/area_maintenance', 'src/core/update'];

function tsFiles(dir: string): string[] {
	return readdirSync(dir).flatMap((name) => {
		const path = join(dir, name);
		if (statSync(path).isDirectory()) return tsFiles(path);
		return name.endsWith('.ts') ? [path] : [];
	});
}

function scannedSources(): Array<{ file: string; text: string }> {
	return SCANNED.flatMap((dir) => tsFiles(join(ROOT_DIR, dir))).map((path) => ({
		file: relative(ROOT_DIR, path),
		text: readFileSync(path, 'utf8'),
	}));
}

/** The identity comparisons in code (comment lines skipped), keyed like IDENTITY_USES. */
function identityUsesInCode(): Map<string, number> {
	const found = new Map<string, number>();
	for (const { file, text } of scannedSources()) {
		for (const line of text.split('\n')) {
			const trimmed = line.trim();
			if (trimmed.startsWith('*') || trimmed.startsWith('//')) continue;
			if (!IDENTITY_CHECK.test(trimmed)) continue;
			const key = `${file}: ${trimmed}`;
			found.set(key, (found.get(key) ?? 0) + 1);
		}
	}
	return found;
}

function literalDoorCalls(): Set<string> {
	const doors = new Set<string>();
	for (const { text } of scannedSources()) {
		for (const match of text.matchAll(LITERAL_DOOR_CALL)) doors.add(match[1] as string);
	}
	return doors;
}

describe('4. handler-level superuser rules are the table’s rules (RCY-399)', () => {
	test('every identity comparison in the handlers is classified, and every class holds', async () => {
		const counted = (entries: Iterable<[string, number]>) =>
			[...entries].map(([key, n]) => `${n}× ${key}`).sort();
		expect(counted(identityUsesInCode())).toEqual(
			counted(Object.entries(IDENTITY_USES).map(([key, use]) => [key, use.count])),
		);
		const wrong: string[] = [];
		for (const [key, use] of Object.entries(IDENTITY_USES)) {
			if (!('doors' in use)) continue; // disclosure / door_rule: no door to judge
			for (const door of use.doors) {
				if (DOOR_CLASSES[door] === undefined) wrong.push(`${key}: unknown door ${door}`);
				else if (use.kind === 'conditional' && DOOR_CLASSES[door]?.superuserWhen === undefined)
					wrong.push(`${key}: ${door} declares no superuserWhen`);
				else if (
					use.kind === 'refusal' &&
					(await outcome(door, realRun(door))) !== 'perm.superuser_required'
				)
					wrong.push(`${key}: ${door} admits a maintenance admin at the door`);
			}
		}
		expect(wrong).toEqual([]);
	});

	test('every literal requireDoorSuperuser door refuses a non-superuser at enterDoor', async () => {
		const doors = [...literalDoorCalls()];
		// not vacuous: media_control, build_database_version and the publication-host doors
		expect(doors).toContain('media_control.set_media_access_mode');
		expect(doors.length).toBeGreaterThan(10);
		const admitted: string[] = [];
		for (const door of doors) {
			if ((await outcome(door, realRun(door))) !== 'perm.superuser_required') admitted.push(door);
		}
		expect(admitted).toEqual([]);
	});

	test('requireDoorSuperuser refuses to stand on an admin door (internal.invariant), and refuses an admin on a superuser door', () => {
		expect(() => requireDoorSuperuser('media_control.rebuild_media_index', ADMIN)).toThrow(
			expect.objectContaining({ code: 'internal.invariant' }),
		);
		expect(() => requireDoorSuperuser('media_control.set_media_access_mode', ADMIN)).toThrow(
			expect.objectContaining({ code: 'perm.superuser_required' }),
		);
		expect(() =>
			requireDoorSuperuser('media_control.set_media_access_mode', {
				userId: -1,
				isGlobalAdmin: true,
				isDeveloper: true,
			}),
		).not.toThrow();
	});
});

/** The options of a REAL (not dry) run of `door`. */
function realRun(door: string): Record<string, unknown> {
	const dry = DOOR_CLASSES[door]?.dryRun;
	return dry === undefined ? {} : { [dry.option]: false };
}

describe('5. a panel is told which of its actions its user may run (RDA-251)', () => {
	const ROOT: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };
	/** A real global admin whose profile grants the maintenance area (the panel load checks it). */
	const GRANTED_ADMIN_ID = 954001;
	// every panel's value is asked for: check_config and diffusion_server_control open a pool
	// per diffusion target, so the lane's suite MariaDB is acquired first (PUB-05).
	beforeAll(async () => {
		await requireSuiteMariadb(import.meta.path, SUITE_MARIADB_DATABASES());
		await installMaintenancePersonas();
	}, 120_000); // a cold suite MariaDB lane installs and starts a server
	afterAll(removeMaintenancePersonas);

	/** Flags older than `capabilities`, still read by their panels: each says what its door says. */
	const OLDER_FLAGS: Record<string, { door: string; read: (d: Served) => unknown }> = {
		publication_hosts: { door: 'publication_hosts.save_draft', read: (d) => d.is_root },
		media_control: { door: 'media_control.set_media_access_mode', read: (d) => d.is_root },
		legacy_passwords: { door: 'legacy_passwords.migrate', read: (d) => d.can_migrate },
		serve_code: {
			door: 'serve_code.build_version_from_git_master',
			read: (d) => d.capabilities?.build_release,
		},
	};
	type Served = Record<string, unknown> & { capabilities?: Record<string, unknown> };

	/** The actions of `module` enterDoor refuses this admin for being the superuser's (real run). */
	async function refusedActions(module: WidgetModule): Promise<string[]> {
		const refused: string[] = [];
		for (const action of Object.keys(module.apiActions ?? {})) {
			const what = `${module.spec.id}.${action}`;
			if ((await outcome(what, { dry_run: false })) === 'perm.superuser_required') {
				refused.push(action);
			}
		}
		return refused.sort();
	}

	test('every widget: capabilities is false for exactly the actions its admin is refused', async () => {
		const { ALL_WIDGET_MODULES, dispatchGetWidgetValue, MAINTENANCE_WIDGET_IDS } = await import(
			'../../src/core/area_maintenance/widgets/registry.ts'
		);
		const grantedAdmin = await resolvePrincipal(GRANTED_ADMIN_ID);
		let withDoors = 0;
		for (const module of ALL_WIDGET_MODULES) {
			const id = module.spec.id;
			const refused = await refusedActions(module);
			if (refused.length === 0) continue;
			withDoors++;
			const served = async (principal: Principal): Promise<Served> => {
				if (MAINTENANCE_WIDGET_IDS.includes(id)) {
					return (await dispatchGetWidgetValue(principal, { model: id })).data as Served;
				}
				// serve_code outside a code server: not in this installation's catalog
				return widgetRegistryTest.withCapabilities(
					id,
					(await module.getValue?.({}, principal))?.data,
					principal,
				) as Served;
			};
			const [root, admin] = [await served(ROOT), await served(grantedAdmin)];
			const answered = (value: Served, answer: boolean) =>
				Object.keys(value.capabilities ?? {})
					.filter((action) => action !== 'build_release')
					.filter((action) => value.capabilities?.[action] === answer)
					.sort();
			expect([id, 'root', answered(root, true), answered(root, false)]).toEqual([
				id,
				'root',
				refused,
				[],
			]);
			expect([id, 'admin', answered(admin, false), answered(admin, true)]).toEqual([
				id,
				'admin',
				refused,
				[],
			]);
			const flag = OLDER_FLAGS[id];
			if (flag !== undefined) {
				expect(refused).toContain(flag.door.slice(id.length + 1));
				expect([id, flag.read(root), flag.read(admin)]).toEqual([id, true, false]);
			}
		}
		expect(withDoors).toBeGreaterThan(14);
	}, 180_000);

	test('the catalog’s eager value carries it too (a panel drawn before its own load)', async () => {
		const { getMaintenanceWidgets } = await import(
			'../../src/core/area_maintenance/widgets/registry.ts'
		);
		const stub: WidgetModule = {
			spec: {
				id: 'check_config',
				category: 'config',
				label: { kind: 'literal', text: 'Stub panel' },
			},
			eagerValue: async () => ({ zz: 1 }),
		};
		const valueFor = async (principal: Principal) =>
			(await getMaintenanceWidgets(principal, [stub]))[0]?.value;
		expect(await valueFor(ADMIN)).toEqual({
			zz: 1,
			capabilities: { set_maintenance_mode: false, set_notification: false },
		});
		expect(await valueFor(ROOT)).toEqual({
			zz: 1,
			capabilities: { set_maintenance_mode: true, set_notification: true },
		});
	});
});
