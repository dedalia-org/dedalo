/**
 * AN EXISTING PROJECT'S SETTINGS (project_config.ts) and its MEDIA CHECK
 * (project_media.ts), pure and on scratch files:
 *
 *  - v7: known keys carried under their own name, the machine's left out, an
 *    unknown one named; a secret is a redaction;
 *  - v6: the migration's own reading; what is unknown, elsewhere or missing refuses;
 *  - no text of the result shows a value;
 *  - what the .env plan writes: an answer wins, a carried value never leaves the
 *    plan file;
 *  - media: missing, not Dédalo's, not readable, each with its cure; read only.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { chmodSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { buildInstallPlan } from '../../src/core/install/install_plan.ts';
import {
	projectConfigOf,
	readProjectConfigFiles,
	__test as understandProjectConfigSeam,
} from '../../src/core/install/project_config.ts';
import { mediaMissing, projectMediaProblem } from '../../src/core/install/project_media.ts';
import { buildPlanFile } from '../../src/core/install/run_files.ts';

const scratch = mkdtempSync(join(tmpdir(), 'dedalo_project_config_'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const BASE = [
	'ENTITY=museum',
	'DEDALO_APPLICATION_LANGS={"lg-spa":"Castellano"}',
	'DEDALO_APPLICATION_LANGS_DEFAULT=lg-spa',
	'DEDALO_DATA_LANG_DEFAULT=lg-spa',
	'DEDALO_PROJECTS_DEFAULT_LANGS=["lg-spa"]',
].join('\n');
const v7 = (...lines: string[]) =>
	understandProjectConfigSeam.understandProjectConfig({
		kind: 'v7_env',
		files: [{ path: '/old/.env', content: [BASE, ...lines].join('\n') }],
	});
const V6_BASE = `<?php
define('DEDALO_ENTITY', 'museum');
define('DEDALO_APPLICATION_LANGS', ['lg-spa'=>'Castellano']);
define('DEDALO_APPLICATION_LANGS_DEFAULT', 'lg-spa');
define('DEDALO_DATA_LANG_DEFAULT', 'lg-spa');
define('DEDALO_PROJECTS_DEFAULT_LANGS', ['lg-spa']);
`;
const v6 = (text = '', base = V6_BASE) =>
	understandProjectConfigSeam.understandProjectConfig({
		kind: 'v6_config',
		files: [{ path: '/old/config/config.php', content: base + text }],
	});

describe('a v7 .env', () => {
	test('the project’s keys are carried; the machine’s are left out by name; an unknown one is named', () => {
		const read = v7(
			'DB_PASSWORD=SENTINEL-db',
			'MEDIA_PATH=/old/media',
			'SERVER_UNIX_SOCKET=/old/s.sock',
			'DEDALO_DEV_MODE=true',
			'DEDALO_SMTP_PASS=SENTINEL-smtp',
			'ZZ_NOT_A_KEY=SENTINEL-odd',
			'IS_A_CODE_SERVER=false',
			'DEDALO_AGENT_MAX_TOKENS=16000',
		);
		expect(read.problems).toEqual([]);
		expect(read.assignments).toMatchObject({ ENTITY: 'museum', DEDALO_SMTP_PASS: 'SENTINEL-smtp' });
		for (const key of ['DB_PASSWORD', 'MEDIA_PATH', 'SERVER_UNIX_SOCKET', 'DEDALO_DEV_MODE']) {
			expect(read.assignments[key], key).toBeUndefined();
			expect(read.leftOut).toContain(key);
		}
		expect(read.leftOut).toContain('ZZ_NOT_A_KEY');
		expect(read.secrets).toEqual(expect.arrayContaining(['SENTINEL-smtp', 'SENTINEL-db']));
		// A switch or a number, whatever its name: hiding `false` garbled the child's answers.
		expect(read.secrets).not.toContain('false');
		expect(read.secrets).not.toContain('16000');
		expect(read.boot.DEDALO_SMTP_PASS).toBeUndefined();
		expect(read.boot.ENTITY).toBe('museum');
	});

	test('what the engine cannot start without refuses, and says how to add it', () => {
		const read = understandProjectConfigSeam.understandProjectConfig({
			kind: 'v7_env',
			files: [{ path: '/old/.env', content: 'ENTITY=museum' }],
		});
		expect(read.problems.join()).toContain('DEDALO_PROJECTS_DEFAULT_LANGS');
		expect(read.problems.join()).toContain('add them to that file');
	});
});

describe('a v6 config directory', () => {
	test('read by the migration: the settings, the password key, the tool setting', () => {
		const read = v6(`define('DEDALO_INFORMATION', 'SENTINEL-info');
define('DEDALO_INFO_KEY', 'SENTINEL-key');
define('EXCLUDE_DIFFUSION_ELEMENTS', ['test1']);`);
		expect(read.problems).toEqual([]);
		expect(read.assignments.ENTITY).toBe('museum');
		expect(read.legacyKey).toEqual({ information: 'SENTINEL-info', infoKey: 'SENTINEL-key' });
		expect(read.secrets).toEqual(expect.arrayContaining(['SENTINEL-info', 'SENTINEL-key']));
		expect(read.toolMoves.map(({ from }) => from)).toEqual(['EXCLUDE_DIFFUSION_ELEMENTS']);
		expect(JSON.stringify([read.leftOut, read.byHand, read.notices])).not.toContain('SENTINEL');
	});

	test('an unknown constant, an included file, a missing value: each refuses', () => {
		expect(v6("define('ZZ_UNKNOWN_SETTING', 'SENTINEL-x');").problems.join()).toContain(
			'ZZ_UNKNOWN_SETTING',
		);
		expect(v6("define('ZZ_UNKNOWN_SETTING', 'SENTINEL-x');").problems.join()).not.toContain(
			'SENTINEL',
		);
		expect(v6("include '../private/config.inc';", '<?php\n').problems.join()).toContain(
			'only includes',
		);
		expect(v6('', "<?php\ndefine('DEDALO_ENTITY', 'museum');\n").problems.join()).toContain(
			'do not say',
		);
	});
});

describe('the files', () => {
	test('a wrong kind of path is said; a new project reads nothing', () => {
		const at = (project_config: string, project_config_path: string) =>
			readProjectConfigFiles({ project: 'existing', project_config, project_config_path });
		expect(at('v7_env', scratch)).toContain('a folder');
		expect(at('v7_env', '/zz/absent/.env')).toContain('cannot be read');
		const file = join(scratch, 'x.env');
		writeFileSync(file, BASE);
		expect(at('v6_config', file)).toContain('not a folder');
		expect(at('v7_env', file)).toMatchObject({ kind: 'v7_env' });
		expect(projectConfigOf({ project: 'new' })).toBeUndefined();
		// What a host parent handed over is used, the path never opened.
		const handed = { kind: 'v7_env', files: [{ path: file, content: BASE }] } as const;
		const read = projectConfigOf(
			{ project: 'existing', project_config: 'v7_env', project_config_path: '/zz/no' },
			handed,
		);
		expect(read).toMatchObject({ problems: [], assignments: { ENTITY: 'museum' } });
	});
});

describe('what the plan writes', () => {
	const RAW = {
		route: 'developer',
		db_database: 'dedalo_zz',
		db_username: 'x',
		project: 'existing',
		project_backup: '/srv/zz.backup',
		project_config: 'v7_env',
		project_config_path: '/old/.env',
	};

	test('each key once, an answer over the file, and no carried value in the plan file or its text', () => {
		const projectConfig = v7(
			'DEDALO_SMTP_HOST=SENTINEL-relay',
			'CODE_SERVERS=[{"name":"SENTINEL"}]',
		);
		const plan = buildInstallPlan({ ...RAW, update_servers: 'none' }, { projectConfig });
		expect(plan.errors).toEqual([]);
		const entries = plan.env.flatMap((section) => section.entries);
		const keys = entries.map(({ key }) => key as string);
		expect(new Set(keys).size).toBe(keys.length);
		expect(entries.find(({ key }) => key === 'DEDALO_SMTP_HOST')?.carried).toBe(true);
		expect(entries.find(({ key }) => (key as string) === 'CODE_SERVERS')?.carried).not.toBe(true);
		expect(JSON.stringify(buildPlanFile(plan, {}))).not.toContain('SENTINEL');
		expect([...plan.notes, ...plan.warnings].join()).not.toContain('SENTINEL');
		expect([...plan.notes, ...plan.warnings].join()).toContain('DEDALO_SMTP_HOST');
	});

	test('settings with a problem refuse the plan on their own answer', () => {
		const projectConfig = v6("define('ZZ_UNKNOWN_SETTING', 1);");
		const { fieldErrors } = buildInstallPlan(RAW, { projectConfig });
		expect(fieldErrors.map(({ key }) => key as string)).toContain('project_config_path');
	});
});

describe('the media', () => {
	const tree = (name: string): string => {
		const root = join(scratch, name);
		mkdirSync(join(root, 'image', 'original', '0'), { recursive: true });
		writeFileSync(join(root, 'image', 'original', '0', 'test_1.jpg'), 'x');
		return root;
	};

	test('in place and usable: no problem, and nothing about it changes', () => {
		const root = tree('good');
		const before = statSync(join(root, 'image')).mode;
		expect(projectMediaProblem(root)).toBeNull();
		expect(statSync(join(root, 'image')).mode).toBe(before);
	});

	test('missing, or holding none of the folders: said, with both ways on', () => {
		mkdirSync(join(scratch, 'other', 'photos'), { recursive: true });
		for (const root of [null, join(scratch, 'absent'), join(scratch, 'other')]) {
			const problem = mediaMissing(root) ?? '';
			expect(problem).toContain('--media-path');
			expect(problem).toContain('--project-no-media');
		}
		expect(mediaMissing(join(scratch, 'other'), ['photos'])).toBeNull();
	});

	test.skipIf(process.getuid?.() === 0)(
		'a media folder this account may not look into is not a missing one',
		() => {
			const root = tree('closed');
			chmodSync(root, 0o000);
			const own = projectMediaProblem(root) ?? '';
			chmodSync(root, 0o700);
			expect(own).toContain('sudo chown -R');
			expect(own).not.toContain('holds none');

			const above = join(scratch, 'above');
			mkdirSync(join(above, 'media', 'image'), { recursive: true });
			chmodSync(above, 0o000);
			const beyond = projectMediaProblem(join(above, 'media')) ?? '';
			chmodSync(above, 0o700);
			expect(beyond).toContain(`'${above}' does not let it through`);
			expect(beyond).not.toContain('is not there');
		},
	);

	test.skipIf(process.getuid?.() === 0)(
		'a folder or a file this account cannot use: named, with the command',
		() => {
			for (const [name, path, mode] of [
				['folder', 'image/original', 0o500],
				['file', 'image/original/0/test_1.jpg', 0o000],
			] as const) {
				const root = tree(name);
				chmodSync(join(root, path), mode);
				const problem = projectMediaProblem(root) ?? '';
				chmodSync(join(root, path), 0o700);
				expect(problem).toContain(join(root, path));
				expect(problem).toContain('sudo chown -R');
			}
		},
	);
});
