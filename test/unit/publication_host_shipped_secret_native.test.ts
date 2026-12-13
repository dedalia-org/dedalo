/**
 * RCY-256 — ONE secret-refusal policy for every byte the engine ships to a publication host
 * (src/core/publication_host/secret_policy.ts; WC-2026-11-29-publication-api-unreleased-build,
 * addendum 2026-12-11).
 *
 * The kit door refused credential-named files and PEM keys; the API-bundle door did not, and an
 * UNRELEASED build ships the API tree as it stands — so an operator's `v2/.env.bak` or a key left
 * beside the code was censused, packed and installed on the publication machine. Pinned, by
 * outcome (a build is run, its refusal and the bundle left on disk are read):
 *  - an unreleased build over a tree holding `v2/.env.bak`, a copy of the v1 operator config, or
 *    an innocently named file holding a PEM private key is REFUSED `secret`, the files named,
 *    no bundle left;
 *  - every offender is named at once (not the first one found);
 *  - v2's installed node_modules fall under the same policy (by name and by content);
 *  - the VERIFIED road too: a release whose manifest names such a file is refused;
 *  - a bundle cached before the policy (sidecar version 1) is never served — it is rebuilt,
 *    and the rebuild refuses;
 *  - the kit refuses the same names (one policy, not two lists);
 *  - non-vacuity: a clean tree with the tolerated `.env`, the shipped `.env.example`, the
 *    tracked `sample.server_config_api.php` and code that merely NAMES the PEM armour builds,
 *    and ships the example + the sample, never `.env`.
 *
 * Hermetic: scratch trees and backup roots under the OS temp dir.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { extractBundle } from '../../publication/host_agent/src/releases/ustar.ts';
import { projectRoot } from '../../src/config/env.ts';
import {
	API_BUILD_DIR,
	ApiBundleError,
	type ApiBundleSeams,
	apiBuildPaths,
	buildApiBundle,
} from '../../src/core/publication_host/api_bundles.ts';
import { INSTALL_SH_REL, kitConstants, kitProblems } from '../../src/core/publication_host/kit.ts';
import { censusUnreleasedBuild } from '../../src/core/publication_host/unreleased_build.ts';
import { INSTALL_STAMP_PATH } from '../../src/core/update/install_stamp.ts';
import { writePublicationManifest } from '../../src/core/update/publication_manifest.ts';

const scratch = mkdtempSync(join(tmpdir(), 'dd_pubhost_secret_'));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

type ApiName = 'v1' | 'v2';
type TreeFiles = Record<string, string | Uint8Array>;

/** A PEM private key WITH a body — test material generated for this gate, never a real key. */
const PEM_KEY = [
	'-----BEGIN PRIVATE KEY-----',
	'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQDdedalotestkeyAA',
	'BBBBCCCCDDDDEEEEFFFFGGGGHHHHIIIIJJJJKKKKLLLLMMMMNNNNOOOOPPPPQQQQ',
	'-----END PRIVATE KEY-----',
	'',
].join('\n');

const V1_FILES: TreeFiles = {
	'json/index.php': '<?php // v1 entry',
	'config_api/server_config_headers.php': '<?php // tracked default headers',
	'config_api/sample.server_config_api.php': "<?php // the tracked sample: $db_password = '';",
};
const V2_FILES: TreeFiles = {
	'package.json': '{"name":"dedalo-publication-api-v2","version":"2.1.0"}',
	'bun.lock': '{"lockfileVersion":1,"packages":{}}',
	'src/index.ts': 'export {};\n',
	'.env.example': 'MARIADB_PASSWORD=\n',
	// Code that NAMES the armour (no body) is not a key.
	'src/pem.ts': "export const ARMOUR = '-----BEGIN PRIVATE KEY-----';\n",
};
const VERIFIED_DIGEST = `b2c3d4e${'0'.repeat(57)}`;

let seq = 0;
function freshDir(label: string): string {
	seq += 1;
	const dir = join(scratch, `${label}_${seq}`);
	mkdirSync(dir, { recursive: true });
	return dir;
}

function writeApi(root: string, api: ApiName, files: TreeFiles): void {
	for (const [rel, text] of Object.entries(files)) {
		const abs = join(root, 'publication/server_api', api, rel);
		mkdirSync(dirname(abs), { recursive: true });
		writeFileSync(abs, text);
	}
}

/** A checkout (no install stamp, no manifest) holding the API files plus `extra`. */
function checkout(extra: { v1?: TreeFiles; v2?: TreeFiles } = {}): string {
	const root = freshDir('checkout');
	writeApi(root, 'v1', { ...V1_FILES, ...extra.v1 });
	writeApi(root, 'v2', { ...V2_FILES, ...extra.v2 });
	return root;
}

function fakeInstall(extra: TreeFiles = {}): (depsDir: string) => Promise<void> {
	return async (depsDir) => {
		const files: TreeFiles = { 'node_modules/zod/index.js': 'module.exports = {};', ...extra };
		for (const [rel, text] of Object.entries(files)) {
			mkdirSync(dirname(join(depsDir, rel)), { recursive: true });
			writeFileSync(join(depsDir, rel), text);
		}
	};
}

function seams(treeRoot: string, over: ApiBundleSeams = {}): ApiBundleSeams {
	return {
		treeRoot,
		backupRoot: freshDir('backup'),
		digest: null,
		version: '7.0.0',
		installDeps: fakeInstall(),
		...over,
	};
}

async function refusal(pending: Promise<unknown>): Promise<ApiBundleError> {
	try {
		await pending;
	} catch (error) {
		expect(error).toBeInstanceOf(ApiBundleError);
		return error as ApiBundleError;
	}
	throw new Error('expected an ApiBundleError; the build succeeded');
}

/** Every `*.tar.gz` (a bundle, finished or not) under the backup root's build dir. */
function bundlesLeft(backupRoot: string): string[] {
	const root = join(backupRoot, API_BUILD_DIR);
	if (!existsSync(root)) return [];
	return (readdirSync(root, { recursive: true }) as string[]).filter((rel) =>
		rel.includes('.tar.gz'),
	);
}

async function expectSecretRefusal(
	api: ApiName,
	tree: string,
	over: ApiBundleSeams,
	named: readonly string[],
): Promise<ApiBundleError> {
	const s = seams(tree, over);
	const error = await refusal(buildApiBundle(api, s));
	expect(error.reason).toBe('secret');
	expect([...error.paths].sort()).toEqual([...named].sort());
	for (const path of named) expect(error.message).toContain(path);
	expect(bundlesLeft(s.backupRoot as string)).toEqual([]);
	return error;
}

describe('the UNRELEASED road refuses what the kit refuses (RCY-256)', () => {
	test('`v2/.env.bak` (an edit backup of the live env) — refused `secret`, named, no bundle', async () => {
		await expectSecretRefusal(
			'v2',
			checkout({ v2: { '.env.bak': 'MARIADB_PASSWORD=work-secret\n' } }),
			{},
			['publication/server_api/v2/.env.bak'],
		);
	});

	test('copies of the v1 operator config, by any suffix — EVERY offender named at once', async () => {
		await expectSecretRefusal(
			'v1',
			checkout({
				v1: {
					'config_api/server_config_api.php.orig': "<?php $db_password = 'work-secret';",
					'server_config_api.php.bak': "<?php $db_password = 'work-secret';",
				},
			}),
			{},
			[
				'publication/server_api/v1/config_api/server_config_api.php.orig',
				'publication/server_api/v1/server_config_api.php.bak',
			],
		);
	});

	test('a PEM private key under an innocent name — refused by CONTENT, the file named', async () => {
		const error = await expectSecretRefusal(
			'v1',
			checkout({ v1: { 'certs/server.crt': PEM_KEY } }),
			{},
			['publication/server_api/v1/certs/server.crt'],
		);
		expect(error.message).toContain('PEM private key');
	});

	test("v2's installed node_modules: a key file by name, a key by content", async () => {
		await expectSecretRefusal(
			'v2',
			checkout(),
			{ installDeps: fakeInstall({ 'node_modules/pkg/test/server.pem': 'not even a key' }) },
			['node_modules/pkg/test/server.pem'],
		);
		await expectSecretRefusal(
			'v2',
			checkout(),
			{ installDeps: fakeInstall({ 'node_modules/pkg/fixture.txt': PEM_KEY }) },
			['node_modules/pkg/fixture.txt'],
		);
	});
});

/**
 * C8 (the class RCY-198 closed for the code-tree lanes): a key/keystore EXTENSION is refused in any
 * letter case — a Windows certificate export writes `BACKUP.PFX`, and `SITE.KEY` is a key. Both
 * roads and the kit, by outcome. The NAMES stay exact (`ID_RSA` is not ssh's name).
 */
describe('a key file is refused whatever the case of its extension (C8)', () => {
	const UPPER_AND_MIXED = ['SITE.KEY', 'certs/BACKUP.PFX', 'Server.Pem', 'store.JKS', 'client.P12'];

	test('the unreleased road: every upper/mixed-case key file named, no bundle', async () => {
		await expectSecretRefusal(
			'v1',
			checkout({ v1: Object.fromEntries(UPPER_AND_MIXED.map((name) => [name, 'x'])) }),
			{},
			UPPER_AND_MIXED.map((name) => `publication/server_api/v1/${name}`),
		);
	});

	test("v2's installed node_modules: an upper-case key file", async () => {
		await expectSecretRefusal(
			'v2',
			checkout(),
			{ installDeps: fakeInstall({ 'node_modules/pkg/test/SERVER.KEY': 'not even a key' }) },
			['node_modules/pkg/test/SERVER.KEY'],
		);
	});

	test('the kit refuses them too; a name that only CONTAINS the extension ships', () => {
		const constants = kitConstants(readFileSync(join(projectRoot, INSTALL_SH_REL), 'utf8'));
		const file = (path: string) => ({
			path,
			bytes: new TextEncoder().encode('x'),
			executable: false,
		});
		const problems = kitProblems(
			[
				file(constants.draftName),
				file(constants.installName),
				...UPPER_AND_MIXED.map((name) => file(`source/${name}`)),
				file('source/README.KEY.md'),
			],
			constants,
		).filter((problem) => problem.includes('secret'));
		expect(problems).toEqual(
			UPPER_AND_MIXED.map(
				(name) => `'source/${name}' is named like a credential: a kit never carries a secret`,
			),
		);
	});
});

/**
 * Review round 2 #7: a secret the policy did not see. By BYTES — a key stored JSON-escaped (a
 * cloud service-account file: the escaped `\n` ended the body scan), an encrypted PEM key (its
 * `Proc-Type`/`DEK-Info` headers), a PGP secret key block; by NAME — the credential dotfiles and
 * the other key containers. Both roads and the kit, by outcome. A PUBLIC certificate or key
 * still ships (NON-VACUITY below). Test material only: the armour is joined at runtime so the
 * secret scanner reads no key in this source.
 */
const D5 = '-'.repeat(5);
const armour = (edge: 'BEGIN' | 'END', label: string) => `${D5}${edge} ${label}${D5}`;
const BODY_LINES = [
	'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQDdedalotestkeyAA',
	'BBBBCCCCDDDDEEEEFFFFGGGGHHHHIIIIJJJJKKKKLLLLMMMMNNNNOOOOPPPPQQQQ',
];
const block = (label: string, headers: readonly string[] = [], eol = '\n') =>
	[
		armour('BEGIN', label),
		...headers,
		...(headers.length > 0 ? [''] : []),
		...BODY_LINES,
		armour('END', label),
		'',
	].join(eol);
/** A service-account file: the key JSON-escaped (`\n` the two characters). */
const SERVICE_ACCOUNT_JSON = JSON.stringify({
	type: 'service_account',
	project_id: 'dedalo-test',
	private_key: block('PRIVATE KEY'),
	client_email: 'gate@dedalo-test.invalid',
});
const ENCRYPTED_PEM = block('RSA PRIVATE KEY', [
	'Proc-Type: 4,ENCRYPTED',
	'DEK-Info: AES-256-CBC,00112233445566778899AABBCCDDEEFF',
]);
const PGP_SECRET = block('PGP PRIVATE KEY BLOCK', ['Version: GnuPG v2', 'Comment: test material']);
const BY_CONTENT: TreeFiles = {
	'config/service-account.json': SERVICE_ACCOUNT_JSON,
	'legacy/server.txt': ENCRYPTED_PEM,
	'backup/secret.asc': PGP_SECRET,
	// encrypted AND JSON-escaped: its header lines end in the two characters `\n`
	'config/encrypted-key.json': JSON.stringify({ private_key: ENCRYPTED_PEM }),
};
/** By name: the credential files by STEM in any case (copies too), the key containers. */
const BY_NAME = [
	'.npmrc',
	'.npmrc.bak',
	'.netrc',
	'_NETRC',
	'.git-credentials',
	'.pypirc',
	'.pgpass.orig',
	'PGPASS.CONF',
	'.my.cnf~',
	'.htpasswd',
	'secring.gpg',
	'tls.keystore',
	'app.JCEKS',
	'putty.ppk',
	'vault.kdbx',
];
/**
 * DER (binary) material, judged by its bytes: a private key in any form is refused, a
 * certificate or a public key ships. Hand-built ASN.1 shapes (the judge reads tags only).
 */
const DER = {
	// SEQUENCE { INTEGER 0, SEQUENCE { OID } } — PKCS#8 (PKCS#1 / SEC1 open the same way)
	privateKey: new Uint8Array([0x30, 0x08, 0x02, 0x01, 0x00, 0x30, 0x03, 0x06, 0x01, 0x2a]),
	// SEQUENCE { SEQUENCE { OID }, OCTET STRING } — an encrypted PKCS#8 key
	encryptedKey: new Uint8Array([0x30, 0x0b, 0x30, 0x03, 0x06, 0x01, 0x2a, 0x04, 0x02, 0x00, 0x01]),
	// SEQUENCE { SEQUENCE { [0] version … } } — an X.509 certificate
	certificate: new Uint8Array([0x30, 0x0a, 0x30, 0x05, 0xa0, 0x03, 0x02, 0x01, 0x02, 0, 0, 0]),
	// SEQUENCE { SEQUENCE { OID }, BIT STRING } — a SubjectPublicKeyInfo
	publicKey: new Uint8Array([0x30, 0x0b, 0x30, 0x03, 0x06, 0x01, 0x2a, 0x03, 0x02, 0x00, 0xff]),
};

describe('every secret shape, by bytes and by name (review round 2 #7)', () => {
	test('the unreleased road, by name: every one named at once, no bundle', async () => {
		const extra: TreeFiles = {};
		for (const name of BY_NAME) extra[`conf/${name}`] = 'x';
		await expectSecretRefusal(
			'v1',
			checkout({ v1: extra }),
			{},
			Object.keys(extra).map((rel) => `publication/server_api/v1/${rel}`),
		);
	});

	test('the unreleased road, by content: each key refused, the file named', async () => {
		for (const [rel, text] of Object.entries(BY_CONTENT)) {
			const error = await expectSecretRefusal('v1', checkout({ v1: { [rel]: text } }), {}, [
				`publication/server_api/v1/${rel}`,
			]);
			expect(error.message).toContain('PEM private key');
		}
	});

	test("v2's installed node_modules: a service-account file in a package", async () => {
		await expectSecretRefusal(
			'v2',
			checkout(),
			{ installDeps: fakeInstall({ 'node_modules/pkg/sa.json': SERVICE_ACCOUNT_JSON }) },
			['node_modules/pkg/sa.json'],
		);
	});

	test('a .der that is not a certificate or a public key (any case): refused by its bytes', async () => {
		for (const [rel, bytes] of [
			['keys/server.der', DER.privateKey],
			['keys/backup.DER', DER.encryptedKey],
			['keys/empty.der', new Uint8Array(0)],
			// SEQUENCE { INTEGER whose content opens like a certificate body }: public only when the
			// first child is itself a SEQUENCE, whatever the bytes inside an INTEGER look like
			['keys/crafted.der', new Uint8Array([0x30, 0x05, 0x02, 0x03, 0xa0, 0x03, 0x02])],
		] as const) {
			const error = await expectSecretRefusal('v1', checkout({ v1: { [rel]: bytes } }), {}, [
				`publication/server_api/v1/${rel}`,
			]);
			expect(error.message).toContain('DER file that is not a certificate');
		}
	});

	test('the kit refuses each of them too', () => {
		const constants = kitConstants(readFileSync(join(projectRoot, INSTALL_SH_REL), 'utf8'));
		const file = (path: string, content: string | Uint8Array = 'x') => ({
			path,
			bytes: typeof content === 'string' ? new TextEncoder().encode(content) : content,
			executable: false,
		});
		const offenders = [
			...Object.entries(BY_CONTENT).map(([rel, text]) => file(`source/${rel}`, text)),
			...BY_NAME.map((name) => file(`source/${name}`)),
			file('source/keys/server.der', DER.privateKey),
		];
		const problems = kitProblems(
			[
				file(constants.draftName, '{}'),
				file(constants.installName, '#!/bin/sh'),
				...offenders,
				file('source/certs/ca.der', DER.certificate), // public: ships
			],
			constants,
		).filter((problem) => problem.includes('secret'));
		expect(problems).toHaveLength(offenders.length);
		for (const offender of offenders) {
			expect(problems.some((problem) => problem.startsWith(`'${offender.path}' `))).toBe(true);
		}
	});

	test('NON-VACUITY: public certificates and public keys ship, escaped or not', async () => {
		const PUBLIC: TreeFiles = {
			'certs/ca.crt': block('CERTIFICATE'),
			'certs/ca.der': DER.certificate,
			'keys/signing.DER': DER.publicKey,
			'certs/ca.CER': block('CERTIFICATE'),
			'keys/release.asc': block('PGP PUBLIC KEY BLOCK', ['Version: GnuPG v2']),
			'keys/jwks.json': JSON.stringify({ public_key: block('PUBLIC KEY') }),
			'keys/signing.pub': block('PUBLIC KEY'),
		};
		const tree = checkout({ v1: PUBLIC });
		const bundle = await buildApiBundle('v1', seams(tree));
		const out = freshDir('extract');
		await extractBundle(
			Bun.file(bundle.file).stream(),
			out,
			{ maxBytes: 1 << 24, maxEntries: 10_000, maxPathLength: 1024 },
			['.bundle_sha256', 'config_api/server_config_api.php'],
		);
		const shipped = readdirSync(out, { recursive: true }) as string[];
		for (const rel of Object.keys(PUBLIC)) expect(shipped).toContain(rel);
	});
});

describe('the VERIFIED road and the cache', () => {
	test('a verified release whose manifest names `.env.development` is refused the same way', async () => {
		const root = checkout({ v2: { '.env.development': 'MARIADB_PASSWORD=work-secret\n' } });
		const stamp = join(root, INSTALL_STAMP_PATH);
		mkdirSync(dirname(stamp), { recursive: true });
		writeFileSync(stamp, JSON.stringify({ digest: VERIFIED_DIGEST, channel: 'master' }));
		await writePublicationManifest(root, VERIFIED_DIGEST);
		await expectSecretRefusal('v2', root, { digest: VERIFIED_DIGEST }, [
			'publication/server_api/v2/.env.development',
		]);
	});

	test('a bundle cached BEFORE the policy (sidecar version 1) is never served: rebuilt, and the rebuild refuses', async () => {
		const tree = checkout({ v1: { 'certs/server.crt': PEM_KEY } });
		const census = await censusUnreleasedBuild(tree, '7.0.0');
		if (!census.ok) throw new Error(`census refused: ${census.reason}`);
		const s = seams(tree);
		const paths = apiBuildPaths(s.backupRoot as string, census.releaseId, 'v1');
		mkdirSync(paths.releaseDir, { recursive: true });
		const stale = Buffer.from('a bundle packed before the secret policy');
		writeFileSync(paths.bundle, stale);
		writeFileSync(
			paths.sidecar,
			JSON.stringify({
				version: 1,
				api: 'v1',
				release: census.releaseId,
				digest: census.manifest.digest,
				sha256: createHash('sha256').update(stale).digest('hex'),
				built_at: '2026-12-01T00:00:00.000Z',
			}),
		);
		const error = await refusal(buildApiBundle('v1', s));
		expect(error.reason).toBe('secret');
		expect(error.paths).toEqual(['publication/server_api/v1/certs/server.crt']);
	});
});

describe('one policy, and it refuses nothing it should ship', () => {
	test('the kit refuses the same names the bundles refuse', () => {
		const constants = kitConstants(readFileSync(join(projectRoot, INSTALL_SH_REL), 'utf8'));
		const file = (path: string, text = 'x') => ({
			path,
			bytes: new TextEncoder().encode(text),
			executable: false,
		});
		const problems = kitProblems(
			[
				file(constants.draftName, '{}'),
				file(constants.installName, '#!/bin/sh'),
				file('source/publication/server_api/v2/.env.bak'),
				file('source/publication/server_api/v1/config_api/server_config_api.php.orig'),
				file('source/publication/server_api/v1/certs/server.crt', PEM_KEY),
				file('source/publication/server_api/v2/.env.example'),
				file('source/publication/server_api/v1/config_api/sample.server_config_api.php'),
			],
			constants,
		).filter((problem) => problem.includes('secret'));
		expect(problems).toEqual([
			"'source/publication/server_api/v2/.env.bak' is named like a credential: a kit never carries a secret",
			"'source/publication/server_api/v1/config_api/server_config_api.php.orig' is named like a credential: a kit never carries a secret",
			"'source/publication/server_api/v1/certs/server.crt' holds a PEM private key: a kit never carries a secret",
		]);
	});

	test('NON-VACUITY: a clean tree builds — the example and the sample ship, the tolerated `.env` does not', async () => {
		const tree = checkout({
			v1: { 'config_api/server_config_api.php': "<?php $db_password = 'live';" },
			v2: { '.env': 'MARIADB_PASSWORD=live\n' },
		});
		for (const api of ['v1', 'v2'] as const) {
			const bundle = await buildApiBundle(api, seams(tree));
			const out = freshDir('extract');
			const reserved =
				api === 'v1'
					? ['.bundle_sha256', 'config_api/server_config_api.php']
					: ['.bundle_sha256', '.env', '.env.local', '.env.production', '.env.production.local'];
			await extractBundle(
				Bun.file(bundle.file).stream(),
				out,
				{ maxBytes: 1 << 24, maxEntries: 10_000, maxPathLength: 1024 },
				reserved,
			);
			const shipped = readdirSync(out, { recursive: true }) as string[];
			if (api === 'v1') {
				expect(shipped).toContain('config_api/sample.server_config_api.php');
				expect(shipped).not.toContain('config_api/server_config_api.php');
			} else {
				expect(shipped).toContain('.env.example');
				expect(shipped).toContain('src/pem.ts');
				expect(shipped).not.toContain('.env');
			}
		}
	});
});
