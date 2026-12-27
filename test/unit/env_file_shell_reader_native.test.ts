/**
 * THE BACKUP READS `../private/.env` WITH THE ENGINE'S GRAMMAR (2026-12-26).
 *
 * The nightly units handed the file to systemd (`EnvironmentFile=`), whose grammar is
 * another one: outside quotes it drops a backslash, inside them it reads escapes, and it
 * keeps an inline comment. A database password with a backslash was one password for the
 * engine and another for the backup. deploy/dedalo-db-backup.sh and
 * deploy/dedalo-tree-backup.sh now read the file themselves (`--env-file`).
 *
 *  A. ONE CORPUS, BOTH READERS: every file below is read by the engine's own
 *     parseEnvFile and by the scripts' reader, in every shell of this host a unit may
 *     meet (`sh`, `bash`, `dash`). Same value, same absence, or both refuse.
 *  B. THE LOOKUP CHAIN is readEnv's (process environment, file, then the PHP-catalog
 *     name): compared with a child that runs the engine's readEnv itself.
 *  C. THE SCRIPTS END TO END: the values reach pg_dump and rsync; a refused file stops
 *     the run before anything is copied; the password is in no command line and no output.
 *  D. ONE TEXT: the reader's bytes are equal in both scripts, neither script sources a
 *     file, and no backup unit, shipped or rendered, reads `EnvironmentFile=`.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { spawnSync } from 'node:child_process';
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	writeFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { EnvFileSyntaxError, parseEnvFile } from '../../src/config/env.ts';
import { stampOf } from '../../src/core/install/host/production/common.ts';
import { instanceDropins } from '../../src/core/install/host/systemd/render.ts';
import { DEFAULT_BODY_CAPS } from '../../src/core/install/host/web/body_limits.ts';
import { HOST_VARIANTS, productionPlanCtx } from '../helpers/install_host_scratch.ts';
import { removeScratchDir, scratchDir } from '../helpers/scratch_dir.ts';

const REPO = join(import.meta.dir, '..', '..');
const DB_SCRIPT = join(REPO, 'deploy', 'dedalo-db-backup.sh');
const TREE_SCRIPT = join(REPO, 'deploy', 'dedalo-tree-backup.sh');
const ROOT = scratchDir('env-reader-');
afterAll(() => removeScratchDir(ROOT));

const SHELLS = ['sh', 'bash', 'dash'].filter((name) => Bun.which(name) !== null);
/** A clean environment: nothing of the developer's shell names a key. */
const CLEAN = { PATH: process.env.PATH ?? '', LANG: 'en_US.UTF-8' };

const BEGIN = "# >>> THE ENGINE'S .env READER";
const END = "# <<< THE ENGINE'S .env READER";

/** The reader's text in one script ('' when it has none). */
function readerOf(script: string): string {
	const text = readFileSync(script, 'utf8');
	const from = text.indexOf(BEGIN);
	return from < 0 ? '' : text.slice(from, text.indexOf(END));
}

let files = 0;
function envFile(content: string | Uint8Array): string {
	const path = join(ROOT, `case_${++files}.env`);
	writeFileSync(path, content);
	return path;
}

type Read = { value: string } | 'unset' | 'refused';

/** What the scripts' reader answers for `key` over `file`, in `shell`. */
function shellRead(shell: string, file: string, key: string): Read {
	const program = `fail() { echo "refused: $*" >&2; exit 1; }
alias_of() { echo ''; }
ENV_FILE=$1
${readerOf(DB_SCRIPT)}
load_env_file
config_value "$2"`;
	const done = spawnSync(shell, ['-c', program, 'reader', file, key], { env: CLEAN });
	if (done.status === 0) return { value: done.stdout.toString('utf8') };
	if (done.status === 3) return 'unset';
	return done.stderr.toString().includes('refused: ') ? 'refused' : { value: `?${done.stderr}` };
}

/** What the engine's parser holds for `key`. */
function engineRead(content: string, key: string): Read {
	try {
		const value = parseEnvFile(content)[key];
		return value === undefined ? 'unset' : { value };
	} catch (error) {
		if (error instanceof EnvFileSyntaxError) return 'refused';
		throw error;
	}
}

/** name → file content; the key asked is always K. */
const CORPUS: Readonly<Record<string, string>> = {
	plain: 'K=value\n',
	'no final newline': 'K=value',
	'empty value': 'K=\nJ=1\n',
	'empty double quotes': 'K=""\n',
	'empty single quotes': "K=''\n",
	'only blanks': 'K=   \n',
	'blanks around the line, the key and the value': '  \tK \t=  a b\t \n',
	'blanks kept inside quotes': 'K="  a  "\n',
	'other blanks trim() knows': '\u00a0K\u3000=\u2003v\u2029\u000b\f\n',
	'a blank inside the value stays': 'K=a\u00a0b\n',
	'a byte order mark': '\ufeffK=v\n',
	CRLF: 'K=v\r\nJ=w\r\n',
	'CRLF after quotes': 'K="v"\r\n',
	'a lone CR is no line end': 'K=a\rJ=b\n',
	'a comment line': '# K=no\n  # K=no\nK=yes\n',
	'a value that begins with #': 'K=#abc\n',
	'a # with no blank before it': 'K=a#b\n',
	'a # after a blank': 'K=2 # note\n',
	'a # after a tab': 'K=2\t#note\n',
	'a # after a wide blank': 'K=2\u00a0#note\n',
	'an empty value with a comment': 'K= # note\n',
	'a comment after a closing quote': 'K="2" # note\n',
	'a comment that ends with the quote': 'K="2" # "note"\n',
	'a quoted #': 'K="2 # two"\nJ=1\n',
	'a refused line of ANOTHER key': 'K=1\nJ=2 # note\n',
	'a refused line before a good one of the same key': 'K=2 # note\nK=3\n',
	'an open double quote': 'K="abc\n',
	'an open single quote': "K='abc\n",
	'one quote alone': 'K="\n',
	'text after the pair': 'K="a"b\n',
	'a quote in the middle': 'K=a"b"c\n',
	'different quotes': `K="a'\n`,
	'an apostrophe in double quotes': `K="it's"\n`,
	'double quotes in single quotes': `K='say "x"'\n`,
	'an escaped quote': 'K="a\\"b\\"\\"c"\n',
	'an escaped backslash is two': 'K="a\\\\b"\n',
	'backslash, backslash, quote': 'K="a\\\\"b"\n',
	'a final escaped quote': 'K="a\\"\n',
	'a backslash without quotes': 'K=ab\\cd\\n\\\\e\n',
	'a backslash in single quotes': "K='ab\\cd\\'e'\n",
	'a trailing backslash joins nothing': 'K=a\\\nJ=b\n',
	'a dollar is a dollar': 'K=$HOME/${PATH}$(id)`id`$$\n',
	'a dollar in double quotes': 'K="$HOME $(touch pwned)"\n',
	'shell metacharacters': 'K=a;b&c|d<e>f*g?h[i]j!k~l%m^n(o){p}\n',
	'a glob alone': 'K=*\n',
	'a dash and an echo flag': 'K=-n\n',
	'equal signs in the value': 'K=a=b==c\n',
	export: 'export K=v\n',
	'export with a K after it': 'export K=v\nK=w\n',
	'a duplicate: the last wins': 'K=1\nK=2\n',
	'a duplicate, the last one empty': 'K=1\nK=\n',
	'a key that ends in K': 'XK=1\n',
	'a key that begins with K': 'KX=1\n',
	'another case': 'k=1\n',
	'no equal sign': 'K\nK v\nK: v\n',
	'an equal sign first': '=K=v\n',
	'an empty file': '',
	'a JSON value': 'K={"a":["b c",1],"d":"#e"}\n',
	accents: 'K=contraseña/é/日本語\n',
	'a long value': `K=${'x'.repeat(5000)}\n`,
};

describe('A. one corpus, both readers', () => {
	test('the shells are here, and the corpus holds every verdict', () => {
		expect(SHELLS.length).toBeGreaterThanOrEqual(2);
		const verdicts = Object.values(CORPUS).map((content) => engineRead(content, 'K'));
		expect(verdicts.filter((read) => read === 'refused').length).toBeGreaterThanOrEqual(8);
		expect(verdicts.filter((read) => read === 'unset').length).toBeGreaterThanOrEqual(6);
	});

	for (const shell of SHELLS) {
		test(`${shell} answers what the engine answers`, () => {
			const cases = Object.entries(CORPUS);
			const said = cases.map(([name, content]) => [name, shellRead(shell, envFile(content), 'K')]);
			expect(said).toEqual(cases.map(([name, content]) => [name, engineRead(content, 'K')]));
		});

		test(`${shell}: a NUL byte or a value that is not UTF-8 is refused, never guessed`, () => {
			expect(shellRead(shell, envFile('K=a\0b\n'), 'K')).toBe('refused');
			const latin = new Uint8Array([...Buffer.from('J=1\nK=caf'), 0xe9, 10]);
			expect(shellRead(shell, envFile(latin), 'K')).toBe('refused');
			expect(shellRead(shell, envFile(latin), 'J')).toEqual({ value: '1' });
		});
	}

	test('a missing or unreadable file is a refusal, not an empty one', () => {
		expect(shellRead('sh', join(ROOT, 'absent.env'), 'K')).toBe('refused');
		expect(shellRead('sh', ROOT, 'K')).toBe('refused');
	});

	test('a refusal names the line and the key, never the value; a malformed key is not echoed', () => {
		const run = (content: string) =>
			spawnSync(DB_SCRIPT, ['--env-file', envFile(content), '--dir', join(ROOT, 'none')], {
				env: CLEAN,
				encoding: 'utf8',
			});
		const secret = run('A=1\nDB_PASSWORD=s3cr3t # mine\n');
		expect(secret.status).toBe(1);
		expect(secret.stderr).toContain('line 2 (DB_PASSWORD)');
		expect(secret.stderr + secret.stdout).not.toContain('s3cr3t');
		const odd = run('\u001b]52;evil=1 # x\n');
		expect(odd.status).toBe(1);
		expect(odd.stderr).toContain('line 1 (a malformed key name)');
		expect(odd.stderr).not.toContain('evil');
	});
});

/** A pg_dump that records its arguments and environment, a pg_restore that accepts, a date. */
const BIN = join(ROOT, 'bin');
mkdirSync(BIN);
const tool = (name: string, body: string) => {
	writeFileSync(join(BIN, name), `#!/bin/sh\n${body}\n`);
	chmodSync(join(BIN, name), 0o755);
};
tool(
	'pg_dump',
	`printf '%s\\n' "$@" > "$RECORD.argv"; env > "$RECORD.env"
for a in "$@"; do case "$a" in --file=*) printf DUMP > "\${a#--file=}" ;; esac; done`,
);
tool('pg_restore', 'exit 0');

let runs = 0;
/** The nightly database store over `content`, as the unit spells it. */
function dump(content: string, env: Record<string, string> = {}) {
	const record = join(ROOT, `record_${++runs}`);
	const done = spawnSync(
		DB_SCRIPT,
		[
			...['--env-file', envFile(content), '--label', 'timer', '--dir-key', 'DEDALO_BACKUP_DIR'],
			...['--dir', join(ROOT, `dumps_${runs}`), '--keep', '14', '--db-key', 'DB_NAME'],
			...['--host-key', 'DB_HOST', '--port-key', 'DB_PORT', '--user-key', 'DB_USER'],
			...['--password-key', 'DB_PASSWORD', '--socket-key', 'DB_SOCKET'],
		],
		{ env: { ...CLEAN, PATH: `${BIN}:${CLEAN.PATH}`, RECORD: record, ...env }, encoding: 'utf8' },
	);
	const read = (kind: string) =>
		existsSync(`${record}.${kind}`) ? readFileSync(`${record}.${kind}`, 'utf8').split('\n') : [];
	return {
		status: done.status,
		said: done.stdout + done.stderr,
		argv: read('argv'),
		env: read('env'),
	};
}

describe('B. the lookup chain is readEnv', () => {
	const KEYS = ['DB_NAME', 'DB_HOST', 'DB_USER', 'DB_PASSWORD', 'DB_SOCKET', 'MEDIA_PATH'];
	const CHAINS: { name: string; content: string; env: Record<string, string> }[] = [
		{
			name: 'PHP-catalog names alone',
			content: 'DEDALO_DATABASE_CONN=php\nDEDALO_USERNAME_CONN="u 1"\nDEDALO_MEDIA_PATH=/m\n',
			env: {},
		},
		{
			name: 'both names: the native one wins, wherever it stands',
			content: 'DB_NAME=ts\nDEDALO_DATABASE_CONN=php\nDEDALO_HOSTNAME_CONN=php\nDB_HOST=ts\n',
			env: {},
		},
		{
			name: 'set but empty stops the search',
			content: 'DB_PASSWORD=\nDEDALO_PASSWORD_CONN=old\nDB_SOCKET=""\nDEDALO_SOCKET_CONN=/run\n',
			env: {},
		},
		{
			name: 'the process environment wins, name by name, an empty one too',
			content: 'DB_NAME=file\nDB_HOST=file\nDEDALO_USERNAME_CONN=file\n',
			env: {
				DB_NAME: 'process',
				DB_HOST: '',
				DEDALO_DATABASE_CONN: 'no',
				DEDALO_USERNAME_CONN: 'p',
			},
		},
		{
			name: 'a native name in the file is read before a PHP name in the environment',
			content: 'DB_USER=file\n',
			env: { DEDALO_USERNAME_CONN: 'process' },
		},
	];

	for (const { name, content, env } of CHAINS) {
		test(name, () => {
			const dir = join(ROOT, `private_${++files}`);
			mkdirSync(dir);
			writeFileSync(join(dir, '.env'), content);
			const child = spawnSync(
				process.execPath,
				[
					'-e',
					`const { readEnv } = await import(${JSON.stringify(join(REPO, 'src/config/env.ts'))});
					process.stdout.write(JSON.stringify(${JSON.stringify(KEYS)}.map((key) => readEnv(key) ?? null)));`,
				],
				{ cwd: ROOT, env: { ...CLEAN, DEDALO_PRIVATE_DIR: dir, ...env }, encoding: 'utf8' },
			);
			const engine: (string | null)[] = JSON.parse(child.stdout);
			const shell = KEYS.map((key) => {
				const script = key === 'MEDIA_PATH' ? TREE_SCRIPT : DB_SCRIPT;
				const text = readFileSync(script, 'utf8');
				const aliases = text.slice(text.indexOf('alias_of() {'), text.indexOf(BEGIN));
				const done = spawnSync(
					'sh',
					[
						'-c',
						`fail() { echo "$*" >&2; exit 1; }\nENV_FILE=$1\n${aliases}\n${readerOf(script)}\nload_env_file\nconfig_value "$2"`,
						'reader',
						join(dir, '.env'),
						key,
					],
					{ env: { ...CLEAN, ...env }, encoding: 'utf8' },
				);
				return done.status === 3 ? null : done.stdout;
			});
			expect(shell).toEqual(engine);
		});
	}
});

describe('C. the scripts, end to end', () => {
	const PASSWORD = `p\\a$s"w'o#r d`;
	const FILE = `DB_NAME=museum\nDB_HOST="db.example.org"\nDB_USER='own er'\nDB_PASSWORD="${PASSWORD.replaceAll('"', '\\"')}"\nPGSSLROOTCERT=system\nDB_SSLMODE=verify-full\nLD_PRELOAD=/nowhere.so\nHARVEST_TOKEN=t0k3n\n`;

	test('pg_dump gets the engine values; the password only in its environment', () => {
		const run = dump(FILE);
		expect({ status: run.status, said: run.said }).toMatchObject({ status: 0 });
		expect(parseEnvFile(FILE).DB_PASSWORD).toBe(PASSWORD);
		expect(run.env).toContain(`PGPASSWORD=${PASSWORD}`);
		expect(run.argv).toContain('--host=db.example.org');
		expect(run.argv).toContain('--username=own er');
		expect(run.env).toContain('PGSSLROOTCERT=system');
		expect(run.env).toContain('PGSSLMODE=verify-full');
		for (const line of [...run.argv, run.said]) expect(line).not.toContain(PASSWORD);
		// nothing else of the file reaches the child: EnvironmentFile= gave it every line
		expect(run.env.filter((line) => /^(LD_PRELOAD|HARVEST_TOKEN|DB_)/.test(line))).toHaveLength(0);
		expect(run.env.join('\n')).not.toContain('t0k3n');
	});

	test('a refused file stops both stores before anything is written', () => {
		const run = dump(`${FILE}X=1 # note\n`);
		expect(run.status).toBe(1);
		expect(run.argv).toEqual([]);
		const dest = join(ROOT, 'refused_media');
		const tree = spawnSync(
			TREE_SCRIPT,
			[
				...['--env-file', envFile(`MEDIA_PATH=${ROOT}\nX=1 # note\n`), '--label', 'media'],
				...['--source-key', 'MEDIA_PATH', '--dest', dest],
			],
			{ env: CLEAN, encoding: 'utf8' },
		);
		expect(tree.status).toBe(1);
		expect(tree.stderr).toContain('line 2 (X)');
		expect(existsSync(dest)).toBe(false);
	});

	test('the media store finds its source, and its folder names, by the same reader', () => {
		const source = join(ROOT, 'the $media "x"');
		mkdirSync(join(source, 'pictures'), { recursive: true });
		writeFileSync(join(source, 'pictures', 'a.jpg'), 'A');
		const env = envFile(`DEDALO_MEDIA_PATH='${source}'\r\nDEDALO_IMAGE_FOLDER="/pictures"\r\n`);
		const dest = join(ROOT, 'media_copy');
		const go = () =>
			spawnSync(
				TREE_SCRIPT,
				['--env-file', env, '--label', 'media', '--source-key', 'MEDIA_PATH', '--dest', dest],
				{ env: CLEAN, encoding: 'utf8' },
			);
		const done = go();
		expect({ status: done.status, stderr: done.stderr }).toEqual({ status: 0, stderr: '' });
		const [generation] = readdirSync(dest).filter((name) => /^\d{4}-/.test(name));
		expect(readFileSync(join(dest, generation as string, 'pictures', 'a.jpg'), 'utf8')).toBe('A');
		// the folder it calls `pictures` is a type folder: emptied, the next run is refused
		writeFileSync(join(source, 'keep.txt'), 'k');
		spawnSync('rm', [join(source, 'pictures', 'a.jpg')]);
		const lost = go();
		expect(lost.status).toBe(1);
		expect(lost.stderr).toContain('pictures');
	});
});

describe('C2. a host with no settings file', () => {
	const media = join(ROOT, 'complete env', 'media');
	mkdirSync(join(media, 'image'), { recursive: true });
	writeFileSync(join(media, 'image', 'a.jpg'), 'A');

	/** The media step of a compose file, run as its loop runs it, over scratch volumes. */
	function composeMedia(file: string, volume: string) {
		const text = readFileSync(join(REPO, file), 'utf8');
		const from = text.indexOf('# The media store: ');
		const step = text
			.slice(from, text.indexOf('# /export_artifacts', from))
			.replaceAll('$$', '$')
			.replaceAll('/private/', `${volume}/private/`)
			.replaceAll('/backups/', `${volume}/backups/`);
		return spawnSync('sh', ['-uc', `D=${join(REPO, 'deploy')}\n${step}`], {
			env: {
				...CLEAN,
				MEDIA_PATH: media,
				DEDALO_BACKUP_KEEP: '14',
				DEDALO_BACKUP_STATUS_DIR: `${volume}/status`,
				DEDALO_BACKUP_STATE_DIR: `${volume}/backups`,
			},
			encoding: 'utf8',
		});
	}

	for (const file of ['docker-compose.yml', 'docker-compose.simple.yml']) {
		test(`${file}: no file, a complete environment: copied; a file is read, or refused`, () => {
			const volume = scratchDir('compose-volume-');
			mkdirSync(join(volume, 'private'));
			mkdirSync(join(volume, 'backups'));
			const copies = () =>
				existsSync(join(volume, 'backups/media'))
					? readdirSync(join(volume, 'backups/media')).filter((name) => /^\d{4}-/.test(name))
					: [];
			const none = composeMedia(file, volume);
			expect({ status: none.status, stderr: none.stderr }).toEqual({ status: 0, stderr: '' });
			expect(copies()).toHaveLength(1);
			writeFileSync(join(volume, 'private/.env'), 'X=1 # note\n');
			const bad = composeMedia(file, volume);
			expect(bad.stderr).toContain('line 1 (X)');
			writeFileSync(join(volume, 'private/.env'), 'X=1\n');
			chmodSync(join(volume, 'private/.env'), 0o000);
			const closed = composeMedia(file, volume);
			expect(closed.stderr).toContain('cannot read it');
			expect(copies()).toHaveLength(1);
			removeScratchDir(volume);
		});
	}

	test('a unit names its file: a missing one is refused, whatever the environment holds', () => {
		const dest = join(ROOT, 'no_file_copy');
		const done = spawnSync(
			TREE_SCRIPT,
			[
				...['--env-file', join(ROOT, 'absent.env'), '--label', 'media'],
				...['--source-key', 'MEDIA_PATH', '--dest', dest],
			],
			{ env: { ...CLEAN, MEDIA_PATH: media }, encoding: 'utf8' },
		);
		expect(done.status).toBe(1);
		expect(done.stderr).toContain('is missing or this account cannot read it');
		expect(existsSync(dest)).toBe(false);
	});
});

describe('D. one text, and no unit reads the file by another grammar', () => {
	test('the reader is byte-equal in both scripts', () => {
		expect(readerOf(DB_SCRIPT).length).toBeGreaterThan(2000);
		expect(readerOf(TREE_SCRIPT)).toBe(readerOf(DB_SCRIPT));
	});

	test('neither script sources a file', () => {
		const sourcing = (lines: string[]) =>
			lines.filter((line) => /(^|[;&|({])\s*(source|\.)\s/.test(line));
		expect(sourcing(['. "$ENV_FILE"', '	[ -f x ] && . x', 'source x'])).toHaveLength(3);
		for (const script of [DB_SCRIPT, TREE_SCRIPT]) {
			const code = readFileSync(script, 'utf8')
				.split('\n')
				.filter((line) => !/^\s*#/.test(line));
			expect(code.length).toBeGreaterThan(200);
			expect(sourcing(code)).toHaveLength(0);
		}
	});

	test('every backup unit passes --env-file to the stores that read a key', () => {
		const units: [string, string][] = readdirSync(join(REPO, 'deploy'))
			.filter((name) => /^dedalo-backup.*\.service$/.test(name))
			.map((name) => [name, readFileSync(join(REPO, 'deploy', name), 'utf8')]);
		for (const variant of HOST_VARIANTS) {
			const ctx = productionPlanCtx(variant);
			for (const dropin of instanceDropins(
				ctx.paths,
				ctx.row,
				ctx.answers,
				stampOf(ctx),
				DEFAULT_BODY_CAPS,
			))
				if (dropin.path.includes('/dedalo-backup@')) units.push([dropin.path, dropin.content]);
		}
		expect(units.length).toBeGreaterThan(HOST_VARIANTS.length);
		let stores = 0;
		for (const [name, text] of units) {
			expect({ name, reads: /^EnvironmentFile=/m.test(text) }).toEqual({ name, reads: false });
			for (const line of text.match(/^#?ExecStart=.*(?:-key ).*$/gm) ?? []) {
				stores++;
				expect(line).toMatch(/ --env-file \S+\/private\/\.env /);
			}
		}
		expect(stores).toBeGreaterThanOrEqual(3 + 2 * HOST_VARIANTS.length);
	});
});
