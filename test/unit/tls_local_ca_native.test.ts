/**
 * tls_local_ca_native — THE LOCAL CERTIFICATE AUTHORITY, MEASURED WITH A REAL
 * OPENSSL (owner decision 2026-10-16: local_ca on the production route too).
 *
 * `deploy/dedalo-tls-rotate.sh` is the ONE generator of local-CA material for
 * both install routes. What this gate holds, every leg by RUNNING the script
 * and judging the certificates with `openssl verify` — never by reading its
 * text:
 *
 *  A. THE AUTHORITY CAN ONLY CERTIFY THIS INSTALL'S NAMES. The authority
 *     workstations trust and the issuing authority whose key stays on the
 *     server both carry a critical nameConstraints extension listing exactly
 *     the requested names + localhost/127.0.0.1 (the certificate names 127.0.0.1 only when
 *     asked). The leaked-key scenario is
 *     played for real: the gate signs rogue leaves WITH THE SERVER'S ISSUING
 *     KEY and `openssl verify` must REFUSE every one outside the list (another
 *     domain, a look-alike suffix, another IPv4, an IPv6 address — a type left
 *     out of the constraint would be unconstrained) while accepting the
 *     install's own names. The ROOT key does not survive the issue: no private
 *     key in the directory but the issuing CA's and the site's.
 *  B. THE LEAF lives at most 397 days, names every requested address, keys
 *     0600, certificates 0644, no staging residue.
 *  C. RENEWAL keeps the authority: a renewal far from expiry is a byte-exact
 *     no-op; inside its window it re-issues the leaf from the SAME authority
 *     (root and issuing CA byte-identical, same root fingerprint) with a new
 *     serial and key; a name outside the authority's list is REFUSED with the
 *     working certificate untouched; a pre-2026-10-16 single-tier authority
 *     still renews; no authority → refusal, nothing created; a staging
 *     directory a KILLED run left behind (a root key in it) is swept by the
 *     next run, a minutes-young one (a concurrent run) is left alone.
 *  D. NATIVE RELOAD reloads the HOST web server through systemctl (stubbed on
 *     PATH, so the gate sees the argv) and never docker; a running server that
 *     refuses the reload is exit 3 — on the docker route too — and the
 *     obligation is REMEMBERED: the next run, though it has nothing to renew,
 *     retries the reload and stays exit 3 until it works; arguments that would
 *     half-work are refused before anything changes. An nginx that answers the reload and
 *     keeps its previous configuration is such a failure (nginx_reload_proof_native).
 *  F. THE AUTHORITY ON DISK IS THE ONE THAT SIGNED WHAT IS SERVED (RDA-378), whatever a
 *     rotation was cut short by; a renewal never signs over another issuer's leaf.
 *  E. THE SERVED PAIR IS ONE GENERATION BEHIND ONE LINK (P3-18): the key and the
 *     certificate live in `served/gen-*`, reached through the relative link
 *     `served/current`, and only ONE rename changes what is served. Drilled with
 *     injected faults (test/helpers/shell_drill.ts): the post-switch verification
 *     failing flips `current` back (the served set and its links byte-identical,
 *     nothing pruned); a kill between staging and the switch serves the old pair
 *     and the next run sweeps the never-served generation; a kill right after the
 *     switch serves the new pair and the next run reloads it (the obligation was
 *     written first); a full disk while staging changes nothing served. Retention:
 *     `current` and `previous` survive, older generations go only after a
 *     verified publication. A FLAT install (files, before 2026-12-20) migrates —
 *     killed at each step, the next run completes it, the served bytes never
 *     change, a mismatched pair is refused. The served names' modes (key 0600, or
 *     0640 to the remembered --key-group; certificate 0644; directories 0755).
 *
 * Run against every distinct openssl on the machine (on macOS that is
 * Homebrew's OpenSSL AND the system LibreSSL, which docker hosts use — the
 * LibreSSL `-subj` trap was found exactly this way).
 */

import { afterAll, describe, expect, test } from 'bun:test';
import {
	copyFileSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	readlinkSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { tlsRenewDropin } from '../../src/core/install/host/systemd/render.ts';
import { fakeNginxMaster } from '../helpers/fake_nginx_master.ts';
import { productionPlanCtx } from '../helpers/install_host_scratch.ts';
import { scratchDir } from '../helpers/scratch_dir.ts';
import {
	enospc,
	expectOldOrNewSet,
	failNth,
	type Injection,
	killAfter,
	ShellDrill,
	snapshotSet,
} from '../helpers/shell_drill.ts';

const SCRATCH = scratchDir('tls_local_ca');
mkdirSync(SCRATCH, { recursive: true });
afterAll(() => rmSync(SCRATCH, { recursive: true, force: true }));

/** Every distinct openssl binary here (PATH's first, then the system one). */
function opensslCandidates(): string[] {
	const found: string[] = [];
	const versions = new Set<string>();
	for (const candidate of [Bun.which('openssl'), '/usr/bin/openssl']) {
		if (candidate === null || !existsSync(candidate)) continue;
		const version = Bun.spawnSync([candidate, 'version'], { stdout: 'pipe' })
			.stdout.toString()
			.trim();
		if (versions.has(version)) continue;
		versions.add(version);
		found.push(candidate);
	}
	return found;
}
const OPENSSLS = opensslCandidates();

/**
 * The script runs through the shell drill harness (test/helpers/shell_drill.ts): the tracked
 * bytes, and — where a leg asks for them — stub systemctl (state via marker files) and
 * docker first on PATH, both logging their argv. STUBS is the stubs' state dir. The nginx
 * they reload is a process with a worker (fake_nginx_master.ts): a reload gives it another
 * one, unless `nginx-refuses` is there — an nginx that kept its configuration.
 */
const DRILL = new ShellDrill({
	subject: 'deploy/dedalo-tls-rotate.sh',
	root: join(SCRATCH, 'drill'),
});
const STUBS = DRILL.state;
const STUB_LOG = join(STUBS, 'calls.log');
const NGINX_PID = join(STUBS, 'nginx.pid');
DRILL.stub(
	'systemctl',
	`#!/bin/sh\necho "systemctl $*" >> '${STUB_LOG}'\ncase "$1" in\n\tis-active) [ -f '${STUBS}/active' ] ;;\n\tshow) cat '${NGINX_PID}' ;;\n\treload) [ ! -f '${STUBS}/reload-fails' ] && kill -HUP "$(cat '${NGINX_PID}')" ;;\n\t*) exit 0 ;;\nesac\n`,
);
DRILL.stub(
	'docker',
	// `compose exec nginx sh -c <text>`: the text runs, its container's pid file being ours
	`#!/bin/sh\necho "docker $*" >> '${STUB_LOG}'\n[ ! -f '${STUBS}/docker-fails' ] || exit 1\nfor text; do :; done\nexec sh -c "$(printf '%s' "$text" | sed 's#/run/nginx.pid /var/run/nginx.pid#${NGINX_PID}#')"\n`,
);
DRILL.stub('nginx', `#!/bin/sh\n[ "$*" = '-s reload' ] && kill -HUP "$(cat '${NGINX_PID}')"\n`);
const NGINX_MASTER = await fakeNginxMaster(join(STUBS, 'nginx-refuses'));
writeFileSync(NGINX_PID, `${NGINX_MASTER.pid}\n`);
afterAll(() => NGINX_MASTER.stop());

/** `ps`: the real one, unless a case armed `ps-race`: then the holder asked about is dead, and
 * another run takes the lock right after the script learned it. */
DRILL.stub(
	'ps',
	`#!/bin/sh\nrace='${STUBS}/ps-race'\n[ -s "$race" ] || exec ${Bun.which('ps')} "$@"\nlock=$(cat "$race"); rm "$race" "$lock"; ln -s ${process.pid} "$lock"; exit 1\n`,
);
/** flock(1): the host's own where it has one, else its `flock -n FD` over perl's flock(2). */
const FLOCK_SHIM = `#!/bin/sh\nexec perl -e 'use Fcntl qw(:flock); open(my $fh, "<&=", $ARGV[0]) or exit 1; flock($fh, LOCK_EX | LOCK_NB) or exit 1' "$2"\n`;
const HOST_FLOCK = Bun.which('flock', { PATH: '/usr/bin:/bin' });

type Run = { code: number | null; out: string; err: string };

function lane(openssl: string) {
	const env = { ...process.env, PATH: `${dirname(openssl)}:/usr/bin:/bin` };
	const rotate = (args: string[], withStubs = false, hostStore?: string): Run => {
		// The drill's bin is shared by every lane and comes first on PATH with stubs: an
		// `openssl` another lane's E legs wrapped would answer here. Each stubbed run pins
		// this lane's own (a re-wrap rewrites the wrapper only — armed injections stay).
		if (withStubs) DRILL.wrap('openssl', openssl);
		const run = DRILL.run(args, {
			inheritEnv: true,
			// the host's own CA directory (what an operator's `update-ca-certificates` fills)
			...(hostStore === undefined ? {} : { env: { SSL_CERT_DIR: hostStore } }),
			stubs: withStubs,
			pathTail: [dirname(openssl), '/usr/bin', '/bin'],
		});
		return { code: run.code, out: run.stdout, err: run.stderr };
	};
	const ssl = (args: string[]): Run => {
		const proc = Bun.spawnSync([openssl, ...args], { stdout: 'pipe', stderr: 'pipe', env });
		return { code: proc.exitCode, out: proc.stdout.toString(), err: proc.stderr.toString() };
	};
	return { rotate, ssl };
}

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/** `notAfter=Nov 17 08:05:31 2027 GMT` → epoch ms (parsed by hand: the format is not ISO). */
function certDate(line: string): number {
	const match = /(\w{3})\s+(\d+) (\d\d):(\d\d):(\d\d) (\d{4}) GMT/.exec(line);
	if (match === null) throw new Error(`unparsable certificate date: ${line}`);
	const [, mon, day, hh, mm, ss, year] = match as unknown as string[];
	return Date.UTC(
		Number(year),
		MONTHS.indexOf(mon as string),
		Number(day),
		Number(hh),
		Number(mm),
		Number(ss),
	);
}

/**
 * Every entry below `dir` (relative paths), staging dirs included: `x/` a directory,
 * `x@` a symbolic link (never followed — a generation is listed once, under its name).
 */
function walk(dir: string, prefix = ''): string[] {
	return readdirSync(dir, { withFileTypes: true }).flatMap((entry) =>
		entry.isSymbolicLink()
			? [`${prefix}${entry.name}@`]
			: entry.isDirectory()
				? [`${prefix}${entry.name}/`, ...walk(join(dir, entry.name), `${prefix}${entry.name}/`)]
				: [`${prefix}${entry.name}`],
	);
}

/** The walk with every generation's name written `gen-*` (its stamp and pid vary). */
function layout(dir: string): string[] {
	return walk(dir)
		.map((name) => name.replace(/(^|\/)gen-[^/]+/, '$1gen-*'))
		.sort();
}

/** The generations in `served/` (directories named gen-*), sorted. */
function generations(dir: string): string[] {
	const served = join(dir, 'served');
	if (!existsSync(served)) return [];
	return readdirSync(served, { withFileTypes: true })
		.filter((entry) => entry.isDirectory() && entry.name.startsWith('gen-'))
		.map((entry) => entry.name)
		.sort();
}

/** Backdate every generation (and the staging/partial leftovers) an hour: a killed run's age. */
function age(dir: string): void {
	const hourAgo = new Date(Date.now() - 3_600_000);
	for (const name of walk(dir))
		if (/(^|\/)(gen-[^/]+|\.gen-[^/]+\.partial|\.dedalo-tls\.[^/]+)\/$/.test(name))
			utimesSync(join(dir, name), hourAgo, hourAgo);
}

function octal(path: string): string {
	return (statSync(path).mode & 0o777).toString(8);
}

/** Every file's content and every link's target (`-> x`) below `dir`. */
function snapshot(dir: string): Record<string, string> {
	return Object.fromEntries(
		walk(dir)
			.filter((name) => !name.endsWith('/'))
			.map((name) =>
				name.endsWith('@')
					? [name, `-> ${readlinkSync(join(dir, name.slice(0, -1)))}`]
					: [name, readFileSync(join(dir, name), 'utf-8')],
			),
	);
}

/** The snapshot without the issuing serial (a renewal advances it before it publishes). */
function servedSnapshot(dir: string): Record<string, string> {
	return Object.fromEntries(
		Object.entries(snapshot(dir)).filter(([name]) => name !== 'dedalo-issuing-ca.srl'),
	);
}

/** What a web server reads: the four served names, through their links. */
const SERVED_NAMES = [
	'privkey.pem',
	'fullchain.pem',
	'served/privkey.pem',
	'served/fullchain.pem',
] as const;

if (OPENSSLS.length === 0) {
	test('THE LOCAL-CA DRILL IS SKIPPED: openssl is not on PATH', () => {
		console.warn('[tls_local_ca_native] openssl not found — nothing was measured.');
		expect(OPENSSLS).toEqual([]);
	});
}

for (const openssl of OPENSSLS) {
	const { rotate, ssl } = lane(openssl);
	const version = ssl(['version']).out.trim();
	const dir = join(SCRATCH, `lane_${OPENSSLS.indexOf(openssl)}`);
	const root = join(dir, 'dedalo-local-ca.pem');
	const issuing = join(dir, 'dedalo-issuing-ca.pem');
	const issuingKey = join(dir, 'dedalo-issuing-ca.key');
	const leaf = join(dir, 'fullchain.pem');

	const verify = (chain: string, ca = root, untrusted = issuing): number | null =>
		ssl(['verify', '-purpose', 'sslserver', '-CAfile', ca, '-untrusted', untrusted, chain]).code;

	/** A leaf for `san`, signed with the server's issuing key — the leaked-key scenario.
	 * No CN: with no DNS SAN, LibreSSL checks a CN against the DNS constraints
	 * too, so a CN would decide the IP-only cases instead of their SAN. */
	const rogue = (
		label: string,
		san: string,
		usage = 'extendedKeyUsage = serverAuth',
		subject = '/O=rogue',
	): string => {
		const work = join(SCRATCH, `rogue_${OPENSSLS.indexOf(openssl)}_${label}`);
		mkdirSync(work, { recursive: true });
		const cnf = join(work, 'x.cnf');
		writeFileSync(
			cnf,
			`[ req ]\ndistinguished_name = dn\n[ dn ]\n[ x ]\nbasicConstraints = CA:FALSE\n${usage}\nsubjectAltName = ${san}\n`,
		);
		expect(
			ssl([
				'req',
				'-new',
				'-newkey',
				'rsa:2048',
				'-nodes',
				'-keyout',
				join(work, 'k.pem'),
				'-out',
				join(work, 'r.csr'),
				'-subj',
				subject,
				'-config',
				cnf,
			]).code,
		).toBe(0);
		const signed = ssl([
			'x509',
			'-req',
			'-in',
			join(work, 'r.csr'),
			'-CA',
			issuing,
			'-CAkey',
			issuingKey,
			'-CAserial',
			join(work, 's.srl'),
			'-CAcreateserial',
			'-days',
			'30',
			'-extfile',
			cnf,
			'-extensions',
			'x',
			'-out',
			join(work, 'leaf.pem'),
		]);
		expect(signed.code).toBe(0);
		return join(work, 'leaf.pem');
	};

	const constraintsOf = (pem: string): string[] => {
		const text = ssl(['x509', '-in', pem, '-noout', '-text']).out;
		const start = text.indexOf('X509v3 Name Constraints: critical');
		if (start < 0) return [];
		const rest = text.slice(start).split('\n').slice(1);
		// Each entry tagged with its block: `Permitted:` / `Excluded:`.
		const out: string[] = [];
		let block = '';
		for (const line of rest) {
			const heading = /^\s*(Permitted|Excluded):\s*$/.exec(line);
			if (heading !== null) {
				block = (heading[1] as string).toLowerCase();
				continue;
			}
			const entry = /^\s+(DNS:\S+|IP:\S+)\s*$/.exec(line);
			if (entry === null) break;
			out.push(`${block} ${entry[1] as string}`);
		}
		return out;
	};

	describe(`local CA with ${version}`, () => {
		test('A+B. issue: a constrained two-tier authority, the root key gone, a ≤397-day leaf', () => {
			const run = rotate([
				'--mode',
				'local-ca',
				'--host',
				'Dedalo.test',
				'--host',
				'192.168.1.20',
				'--address',
				'lan.museo',
				'--host',
				'dedalo.test',
				'--dir',
				dir,
				'--no-reload',
				'--quiet',
			]);
			expect({ code: run.code, err: run.err }).toEqual({ code: 0, err: '' });

			// The files, and nothing else (no staging residue, no root key): the authority at
			// the top, the served pair ONE generation behind ONE relative link (P3-18).
			expect(layout(dir)).toEqual([
				'dedalo-issuing-ca.key',
				'dedalo-issuing-ca.pem',
				'dedalo-issuing-ca.srl',
				'dedalo-local-ca.names',
				'dedalo-local-ca.pem',
				'fullchain.pem@',
				'privkey.pem@',
				'served/',
				'served/current@',
				'served/fullchain.pem@',
				'served/gen-*/',
				'served/gen-*/fullchain.pem',
				'served/gen-*/privkey.pem',
				'served/privkey.pem@',
			]);
			const gen = generations(dir)[0] as string;
			expect({
				current: readlinkSync(join(dir, 'served/current')),
				key: readlinkSync(join(dir, 'served/privkey.pem')),
				chain: readlinkSync(join(dir, 'served/fullchain.pem')),
				topKey: readlinkSync(join(dir, 'privkey.pem')),
				topChain: readlinkSync(join(dir, 'fullchain.pem')),
			}).toEqual({
				current: gen,
				key: 'current/privkey.pem',
				chain: 'current/fullchain.pem',
				topKey: 'served/privkey.pem',
				topChain: 'served/fullchain.pem',
			});
			const privateKeys = walk(dir).filter(
				(name) =>
					!/[/@]$/.test(name) && readFileSync(join(dir, name), 'utf-8').includes('PRIVATE KEY'),
			);
			expect(privateKeys.sort()).toEqual(['dedalo-issuing-ca.key', `served/${gen}/privkey.pem`]);
			// The served NAMES, through their links — what a web server opens.
			for (const name of [
				'dedalo-issuing-ca.key',
				...SERVED_NAMES.filter((n) => n.includes('privkey')),
				'dedalo-issuing-ca.srl',
			]) {
				expect({ name, mode: octal(join(dir, name)) }).toEqual({ name, mode: '600' });
			}
			for (const name of [
				'dedalo-local-ca.pem',
				'dedalo-issuing-ca.pem',
				...SERVED_NAMES.filter((n) => n.includes('fullchain')),
				'dedalo-local-ca.names',
			]) {
				expect({ name, mode: octal(join(dir, name)) }).toEqual({ name, mode: '644' });
			}
			for (const name of ['served', `served/${gen}`]) {
				expect({ name, mode: octal(join(dir, name)) }).toEqual({ name, mode: '755' });
			}
			// Lower-cased, deduplicated, in the order given — what a renewal re-issues for.
			expect(readFileSync(join(dir, 'dedalo-local-ca.names'), 'utf-8')).toBe(
				'dedalo.test\n192.168.1.20\nlan.museo\n',
			);

			// BOTH authorities carry exactly the install's names (+ loopback),
			// each DNS name made exact by excluding everything below it.
			const expected = [
				'permitted DNS:dedalo.test',
				'permitted IP:192.168.1.20/255.255.255.255',
				'permitted DNS:lan.museo',
				'permitted DNS:localhost',
				'permitted IP:127.0.0.1/255.255.255.255',
				'excluded DNS:.dedalo.test',
				'excluded DNS:.lan.museo',
				'excluded DNS:.localhost',
			];
			expect(constraintsOf(root)).toEqual(expected);
			expect(constraintsOf(issuing)).toEqual(expected);
			expect(ssl(['x509', '-in', root, '-noout', '-subject']).out).toMatch(
				/Dedalo local CA \d{4}-\d{2}-\d{2}T\d{6}Z/,
			);

			// The leaf: verifies, names everything, ≤ 397 days.
			expect(verify(leaf)).toBe(0);
			const text = ssl(['x509', '-in', leaf, '-noout', '-text']).out;
			for (const san of [
				'DNS:dedalo.test',
				'IP Address:192.168.1.20',
				'DNS:lan.museo',
				'DNS:localhost',
			]) {
				expect({ san, present: text.includes(san) }).toEqual({ san, present: true });
			}
			// not asked for, so not named: an IP address shuts other Dédalo servers out (VM F7)
			expect(text).not.toContain('IP Address:127.0.0.1');
			const dates = ssl(['x509', '-in', leaf, '-noout', '-startdate', '-enddate']).out.split('\n');
			const days = (certDate(dates[1] as string) - certDate(dates[0] as string)) / 86_400_000;
			expect(days).toBeGreaterThan(390);
			expect(days).toBeLessThanOrEqual(397);
			// two RSA-4096 keys: seconds each on a busy host, and every later leg reads this issue
		}, 60_000);

		test('A. the issuing key REFUSES to certify any name outside the list (openssl verify)', () => {
			const refused: Record<string, number | null> = {};
			const accepted: Record<string, number | null> = {};
			for (const [label, san] of [
				['other_domain', 'DNS:evil.example'],
				['suffix_lookalike', 'DNS:dedalo.test.evil.example'],
				['other_ipv4', 'IP:10.0.0.1'],
				['ipv6', 'IP:2001:db8::1'],
				['own_plus_foreign', 'DNS:dedalo.test,IP:10.0.0.1'],
				// A DNS constraint alone permits the name AND its subdomains
				// (RFC 5280); the `excluded;DNS:.<name>` entries make it exact.
				['own_subdomain', 'DNS:x.dedalo.test'],
				['extra_subdomain', 'DNS:mail.lan.museo'],
				['loopback_subdomain', 'DNS:evil.localhost'],
			] as const) {
				refused[label] = verify(rogue(label, san));
			}
			for (const [label, san] of [
				['own_name', 'DNS:dedalo.test'],
				['own_extra_name', 'DNS:lan.museo'],
				['own_ip', 'IP:192.168.1.20'],
				['loopback', 'DNS:localhost,IP:127.0.0.1'],
			] as const) {
				accepted[label] = verify(rogue(label, san));
			}
			expect(Object.keys(refused).length).toBe(8);
			for (const [label, code] of Object.entries(refused)) {
				expect({ label, refused: code !== 0 }).toEqual({ label, refused: true });
			}
			for (const [label, code] of Object.entries(accepted)) {
				expect({ label, code }).toEqual({ label, code: 0 });
			}
		});

		test('A. the issuing key cannot certify signed MAIL or CODE either (EKU serverAuth on both authorities)', () => {
			// The name constraint lists DNS and IP only; e-mail and the subject DN are
			// other name types, open under RFC 5280 — the leaked-key S/MIME certificate
			// below names a foreign mailbox and a foreign publisher. The EKU on the
			// authorities is what refuses it.
			const mail = rogue(
				'smime',
				'email:ceo@bank.example.com',
				'keyUsage = critical,digitalSignature\nextendedKeyUsage = emailProtection,codeSigning',
				'/CN=Microsoft Corporation',
			);
			const smime = ssl([
				'verify',
				'-purpose',
				'smimesign',
				'-CAfile',
				root,
				'-untrusted',
				issuing,
				mail,
			]);
			expect({
				refused: smime.code !== 0,
				why: /purpose/.test(`${smime.out}${smime.err}`),
			}).toEqual({ refused: true, why: true });
			// OpenSSL's `codesign` purpose does not intersect a CA's EKU with the leaf's
			// (it checks the leaf only — measured with 3.6: OK even under a serverAuth-only
			// CA). The outcome that matters is Windows' — CryptoAPI restricts a chain to
			// the usages every CA certificate in it allows, so a serverAuth-only CA
			// leaves a codeSigning leaf untrusted — and it cannot be run here (NOT
			// measured: an open item for the VM drill). What this machine CAN measure is
			// the restriction itself: each authority's EKU is exactly serverAuth.
			for (const authority of [root, issuing]) {
				// `-text`, not `-ext`: LibreSSL (macOS's /usr/bin/openssl) has no -ext.
				const text = ssl(['x509', '-in', authority, '-noout', '-text']).out;
				const eku = /X509v3 Extended Key Usage:[^\n]*\n\s*([^\n]*)/.exec(text)?.[1]?.trim();
				expect({ authority, eku }).toEqual({
					authority,
					eku: 'TLS Web Server Authentication',
				});
			}
			// Positive control: the install's own certificate still verifies as a server.
			expect(verify(leaf)).toBe(0);
		});

		test('C. renewal far from expiry is a byte-exact no-op', () => {
			const before = snapshot(dir);
			const run = rotate(['--mode', 'renew', '--dir', dir, '--no-reload']);
			expect(run.code).toBe(0);
			expect(run.out).toContain('nothing to do');
			expect(snapshot(dir)).toEqual(before);
		});

		test('C. renewal inside its window keeps the authority and replaces the leaf', () => {
			const fingerprint = ssl(['x509', '-in', root, '-noout', '-fingerprint', '-sha256']).out;
			const rootBefore = readFileSync(root, 'utf-8');
			const issuingBefore = readFileSync(issuing, 'utf-8');
			const issuingKeyBefore = readFileSync(issuingKey, 'utf-8');
			const serialBefore = ssl(['x509', '-in', leaf, '-noout', '-serial']).out;
			const endBefore = certDate(ssl(['x509', '-in', leaf, '-noout', '-enddate']).out);
			const keyBefore = readFileSync(join(dir, 'privkey.pem'), 'utf-8');

			// A 400-day window: the fresh 397-day leaf IS inside it — the real
			// expiry path, not --force.
			const run = rotate(['--mode', 'renew', '--dir', dir, '--no-reload', '--renew-days', '400']);
			expect({ code: run.code, err: run.err }).toEqual({ code: 0, err: '' });

			expect(ssl(['x509', '-in', root, '-noout', '-fingerprint', '-sha256']).out).toBe(fingerprint);
			expect(readFileSync(root, 'utf-8')).toBe(rootBefore);
			expect(readFileSync(issuing, 'utf-8')).toBe(issuingBefore);
			expect(readFileSync(issuingKey, 'utf-8')).toBe(issuingKeyBefore);
			expect(ssl(['x509', '-in', leaf, '-noout', '-serial']).out).not.toBe(serialBefore);
			expect(certDate(ssl(['x509', '-in', leaf, '-noout', '-enddate']).out)).toBeGreaterThanOrEqual(
				endBefore,
			);
			expect(readFileSync(join(dir, 'privkey.pem'), 'utf-8')).not.toBe(keyBefore);
			expect(verify(leaf)).toBe(0);
			// From the recorded names, not from arguments.
			expect(ssl(['x509', '-in', leaf, '-noout', '-text']).out).toContain('DNS:lan.museo');
			expect(octal(join(dir, 'privkey.pem'))).toBe('600');
			expect(octal(issuingKey)).toBe('600');
			expect(walk(dir).filter((name) => name.startsWith('.'))).toEqual([]);
		});

		test('C. a renewal for a name outside the list is refused, the working certificate untouched', () => {
			const before = snapshot(dir);
			const run = rotate([
				'--mode',
				'renew',
				'--dir',
				dir,
				'--no-reload',
				'--force',
				'--host',
				'other.example',
			]);
			expect(run.code).toBe(1);
			expect(run.err).toContain('Nothing was replaced');
			expect(snapshot(dir)).toEqual(before);
		});

		test('C. a pre-2026-10-16 single-tier authority still renews from its own key', () => {
			const legacy = join(SCRATCH, `legacy_${OPENSSLS.indexOf(openssl)}`);
			mkdirSync(legacy, { recursive: true });
			const caPem = join(legacy, 'dedalo-local-ca.pem');
			// The old script's exact shape: an unconstrained self-signed root whose
			// key sits next to the leaf.
			expect(
				ssl([
					'req',
					'-x509',
					'-newkey',
					'rsa:2048',
					'-sha256',
					'-days',
					'3650',
					'-nodes',
					'-keyout',
					join(legacy, 'dedalo-local-ca.key'),
					'-out',
					caPem,
					'-subj',
					'/CN=Dedalo local CA legacy',
				]).code,
			).toBe(0);
			const ca = readFileSync(caPem, 'utf-8');
			const run = rotate([
				'--mode',
				'renew',
				'--dir',
				legacy,
				'--no-reload',
				'--host',
				'old.museo',
			]);
			expect({ code: run.code, err: run.err }).toEqual({ code: 0, err: '' });
			expect(readFileSync(caPem, 'utf-8')).toBe(ca);
			expect(
				ssl(['verify', '-purpose', 'sslserver', '-CAfile', caPem, join(legacy, 'fullchain.pem')])
					.code,
			).toBe(0);
			expect(octal(join(legacy, 'privkey.pem'))).toBe('600');
		});

		test('C. no authority: renewal refuses and creates nothing', () => {
			const missing = join(SCRATCH, `missing_${OPENSSLS.indexOf(openssl)}`);
			expect(rotate(['--mode', 'renew', '--dir', missing, '--no-reload']).code).toBe(1);
			expect(existsSync(missing)).toBe(false);
		});

		test('D. native reload goes to the host web server through systemctl, never docker', () => {
			writeFileSync(STUB_LOG, '');
			writeFileSync(join(STUBS, 'active'), '');
			const run = rotate(
				['--mode', 'renew', '--dir', dir, '--force', '--reload', 'systemd', '--unit', 'apache2'],
				true,
			);
			expect({ code: run.code, err: run.err }).toEqual({ code: 0, err: '' });
			expect(readFileSync(STUB_LOG, 'utf-8').trim().split('\n')).toEqual([
				'systemctl is-active --quiet apache2',
				'systemctl reload apache2',
			]);

			// A running server that refuses the reload: the certificate is in
			// place, the exit says it is not being served.
			writeFileSync(STUB_LOG, '');
			writeFileSync(join(STUBS, 'reload-fails'), '');
			const failed = rotate(
				['--mode', 'renew', '--dir', dir, '--force', '--reload', 'systemd', '--unit', 'nginx'],
				true,
			);
			expect(failed.code).toBe(3);
			expect(failed.err).toContain('systemctl reload nginx');
			rmSync(join(STUBS, 'reload-fails'));

			// Not running: nothing to reload, success.
			rmSync(join(STUBS, 'active'));
			writeFileSync(STUB_LOG, '');
			const idle = rotate(
				['--mode', 'renew', '--dir', dir, '--force', '--reload', 'systemd', '--unit', 'httpd'],
				true,
			);
			expect(idle.code).toBe(0);
			expect(readFileSync(STUB_LOG, 'utf-8').trim()).toBe('systemctl is-active --quiet httpd');
			expect(verify(leaf)).toBe(0);
		});

		test('D. a failed reload is remembered: every later run retries it and exits 3 until it works', () => {
			const pending = join(dir, '.dedalo-reload-pending');
			const systemd = ['--mode', 'renew', '--dir', dir, '--reload', 'systemd', '--unit', 'nginx'];
			writeFileSync(join(STUBS, 'active'), '');
			writeFileSync(join(STUBS, 'reload-fails'), '');
			writeFileSync(STUB_LOG, '');
			expect(rotate([...systemd, '--force'], true).code).toBe(3);
			expect(existsSync(pending)).toBe(true);

			// The next timer tick: the leaf on disk is fresh, nothing to re-issue —
			// but the web server never loaded it, so the run reloads and, failing
			// again, stays red.
			const leafBefore = readFileSync(leaf, 'utf-8');
			writeFileSync(STUB_LOG, '');
			const retry = rotate(systemd, true);
			expect(retry.code).toBe(3);
			expect(readFileSync(STUB_LOG, 'utf-8')).toContain('systemctl reload nginx');
			expect(readFileSync(leaf, 'utf-8')).toBe(leafBefore);

			// The reload works again: exit 0, the obligation is gone, and the run
			// after that is a plain no-op that calls nothing.
			rmSync(join(STUBS, 'reload-fails'));
			writeFileSync(STUB_LOG, '');
			expect(rotate(systemd, true).code).toBe(0);
			expect(readFileSync(STUB_LOG, 'utf-8')).toContain('systemctl reload nginx');
			expect(existsSync(pending)).toBe(false);
			writeFileSync(STUB_LOG, '');
			const quiet = rotate(systemd, true);
			expect({ code: quiet.code, nothing: quiet.out.includes('nothing to do') }).toEqual({
				code: 0,
				nothing: true,
			});
			expect(readFileSync(STUB_LOG, 'utf-8')).toBe('');
			rmSync(join(STUBS, 'active'));
			expect(readFileSync(leaf, 'utf-8')).toBe(leafBefore);
		});

		test('D. an nginx that keeps its configuration serves no new certificate: exit 3, said, on both routes', () => {
			const pending = join(dir, '.dedalo-reload-pending');
			const renew = ['--mode', 'renew', '--dir', dir];
			writeFileSync(join(STUBS, 'active'), '');
			writeFileSync(join(STUBS, 'nginx-refuses'), '');
			for (const [how, said] of [
				[['--reload', 'systemd', '--unit', 'nginx'], 'systemctl restart nginx'],
				[['--reload', 'docker'], 'restart nginx\n'],
			] as const) {
				const kept = rotate([...renew, ...how, '--force'], true);
				expect(kept.code).toBe(3);
				expect(kept.err).toContain('nginx KEPT ITS PREVIOUS CONFIGURATION');
				expect(kept.err).toContain(said);
				expect(kept.out).not.toContain('is being served');
				expect(existsSync(pending)).toBe(true);
			}
			rmSync(join(STUBS, 'nginx-refuses'));
			const taken = rotate([...renew, '--reload', 'systemd', '--unit', 'nginx'], true);
			expect(taken.code).toBe(0);
			expect(taken.out).toContain('is being served');
			expect(existsSync(pending)).toBe(false);
			rmSync(join(STUBS, 'active'));
		}, 120_000);

		test('D. docker route: a failed nginx reload is exit 3 too (a cron renewal must not read as success)', () => {
			const pending = join(dir, '.dedalo-reload-pending');
			const docker = ['--mode', 'renew', '--dir', dir, '--reload', 'docker'];
			writeFileSync(join(STUBS, 'docker-fails'), '');
			writeFileSync(STUB_LOG, '');
			const failed = rotate([...docker, '--force'], true);
			expect(failed.code).toBe(3);
			expect(failed.err).toContain('nginx -s reload');
			expect(existsSync(pending)).toBe(true);
			expect(verify(leaf)).toBe(0);

			// Retried on the next (no-op) run; cleared once it works.
			expect(rotate(docker, true).code).toBe(3);
			rmSync(join(STUBS, 'docker-fails'));
			writeFileSync(STUB_LOG, '');
			expect(rotate(docker, true).code).toBe(0);
			expect(readFileSync(STUB_LOG, 'utf-8')).toContain('exec -T nginx sh -c nginx_master () ');
			expect(readFileSync(STUB_LOG, 'utf-8')).toContain("\nnginx_takes '' nginx -s reload\n");
			expect(existsSync(pending)).toBe(false);
		});

		test('C. a staging directory left by a killed run (a root key in it) is swept by the next run', () => {
			const stale = join(dir, '.dedalo-tls.killed');
			const young = join(dir, '.dedalo-tls.live');
			mkdirSync(stale, { mode: 0o700 });
			writeFileSync(join(stale, 'root.key'), '-----BEGIN PRIVATE KEY-----\n', { mode: 0o600 });
			mkdirSync(young, { mode: 0o700 });
			// An hour old: a killed run, not a concurrent one.
			const hourAgo = new Date(Date.now() - 3_600_000);
			utimesSync(stale, hourAgo, hourAgo);
			const run = rotate(['--mode', 'renew', '--dir', dir, '--no-reload']);
			expect(run.code).toBe(0);
			expect(run.err).toContain('.dedalo-tls.killed');
			expect(existsSync(stale)).toBe(false);
			// A minutes-young one may be a concurrent run's live staging: left alone.
			expect(existsSync(young)).toBe(true);
			rmSync(young, { recursive: true });
			expect(walk(dir).filter((name) => name.startsWith('.'))).toEqual([]);
		});

		test('D. arguments that would half-work are refused before anything changes', () => {
			const before = snapshot(dir);
			writeFileSync(STUB_LOG, '');
			for (const args of [
				['--mode', 'renew', '--dir', dir, '--reload', 'systemd'],
				['--mode', 'renew', '--dir', dir, '--reload', 'systemd', '--unit', 'sshd'],
				['--mode', 'renew', '--reload', 'systemd', '--unit', 'nginx'],
				['--mode', 'renew', '--dir', dir, '--reload', 'kubectl'],
				['--mode', 'renew', '--dir', dir, '--unit', 'nginx'],
				['--mode', 'renew', '--dir', dir, '--renew-days', 'soon'],
				['--mode', 'local-ca', '--dir', dir, '--host', '2001:db8::1', '--no-reload'],
				['--mode', 'local-ca', '--dir', dir, '--host', '*.museo.org', '--no-reload'],
				['--mode', 'local-ca', '--dir', dir, '--host', '300.1.1.1', '--no-reload'],
				['--mode', 'local-ca', '--dir', dir, '--host', '-bad.example', '--no-reload'],
				['--mode', 'local-ca', '--dir', dir, '--no-reload'],
				// A name under another listed one: the exact-name authority
				// would refuse its leaf.
				[
					'--mode',
					'local-ca',
					'--dir',
					dir,
					'--host',
					'museo.test',
					'--host',
					'dedalo.museo.test',
					'--no-reload',
				],
				[
					'--mode',
					'local-ca',
					'--dir',
					dir,
					'--host',
					'dedalo.museo.test',
					'--host',
					'museo.test',
					'--no-reload',
				],
				['--mode', 'local-ca', '--dir', dir, '--host', 'app.localhost', '--no-reload'],
			]) {
				expect({ args, code: rotate(args, true).code }).toEqual({ args, code: 1 });
			}
			expect(snapshot(dir)).toEqual(before);
			expect(readFileSync(STUB_LOG, 'utf-8')).toBe('');
		});

		// ── E. THE SERVED PAIR: one generation, one link (P3-18) ──────────────────────
		const lane = OPENSSLS.indexOf(openssl);
		const served = () => snapshotSet(dir, SERVED_NAMES);
		const current = () => readlinkSync(join(dir, 'served/current'));
		/** The served set a generation would deliver (the key names its key, the chain names its chain). */
		const setOf = (gen: string): Record<string, string> =>
			Object.fromEntries(
				SERVED_NAMES.map((name) => [
					name,
					readFileSync(
						join(
							dir,
							'served',
							gen,
							name.endsWith('privkey.pem') ? 'privkey.pem' : 'fullchain.pem',
						),
						'latin1',
					),
				]),
			);
		const renew = (...extra: string[]) => rotate(['--mode', 'renew', '--dir', dir, ...extra], true);

		test('E. the post-switch verification fails: `current` flips back; nothing served, linked or pruned changes', () => {
			DRILL.wrap('openssl', openssl);
			age(dir);
			const before = servedSnapshot(dir);
			const id = `postverify_${lane}`;
			// The verification THROUGH THE SERVED NAME is the only openssl call that reads it.
			DRILL.inject(failNth('openssl', { id, match: { argv: 'served/fullchain\\.pem' } }));
			const run = renew('--force', '--no-reload');
			expect(DRILL.fired(id)).toBe(true);
			expect(run.code).toBe(1);
			expect(run.err).toContain('the previous pair is served again');
			// Every file, every link (current AND previous), every older generation: as before.
			expect(servedSnapshot(dir)).toEqual(before);
		});

		test('E. killed between staging and the switch: the old pair is served; the next run sweeps the never-served generation', () => {
			DRILL.wrap('mv');
			const old = served();
			const was = current();
			const before = generations(dir);
			const id = `kill_staged_${lane}`;
			DRILL.inject(killAfter('mv', { id, match: { lastArg: '*/served/gen-*' } }));
			renew('--force', '--no-reload');
			expect(DRILL.fired(id)).toBe(true);
			const stale = generations(dir).filter((gen) => !before.includes(gen));
			expect(stale.length).toBe(1);
			expect(expectOldOrNewSet(served(), { old, new: setOf(stale[0] as string) })).toBe('old');
			expect(current()).toBe(was);

			age(dir);
			const next = renew('--no-reload');
			expect(next.code).toBe(0);
			expect(next.err).toContain(
				`Removed a generation left by an interrupted run: ${join(dir, 'served', stale[0] as string)}`,
			);
			expect(generations(dir)).toEqual(before);
			expect(served()).toEqual(old);
			expect(walk(dir).filter((name) => /(^|\/)\./.test(name))).toEqual([]);
		});

		test('E. killed right after the switch: the new pair is served, and the next run reloads it', () => {
			DRILL.wrap('mv');
			const old = served();
			const before = generations(dir);
			const pending = join(dir, '.dedalo-reload-pending');
			const systemd = ['--reload', 'systemd', '--unit', 'nginx'];
			writeFileSync(join(STUBS, 'active'), '');
			writeFileSync(STUB_LOG, '');
			const id = `kill_switched_${lane}`;
			DRILL.inject(killAfter('mv', { id, match: { lastArg: '*/served/current' } }));
			renew('--force', ...systemd);
			expect(DRILL.fired(id)).toBe(true);
			const [fresh] = generations(dir).filter((gen) => !before.includes(gen));
			expect(current()).toBe(fresh as string);
			expect(expectOldOrNewSet(served(), { old, new: setOf(fresh as string) })).toBe('new');
			// The obligation was written before the switch; the kill came before the reload.
			expect(existsSync(pending)).toBe(true);
			expect(readFileSync(STUB_LOG, 'utf-8')).not.toContain('systemctl reload');

			const next = renew(...systemd);
			expect(next.code).toBe(0);
			expect(readFileSync(STUB_LOG, 'utf-8')).toContain('systemctl reload nginx');
			expect(existsSync(pending)).toBe(false);
			rmSync(join(STUBS, 'active'));
		});

		test('E. a full disk while staging the generation changes nothing served', () => {
			DRILL.wrap('cp');
			const before = servedSnapshot(dir);
			const id = `enospc_${lane}`;
			DRILL.inject(enospc('cp', { id, match: { lastArg: '*.partial/fullchain.pem' } }));
			const run = renew('--force', '--no-reload');
			expect(DRILL.fired(id)).toBe(true);
			expect(run.code).not.toBe(0);
			// No half-written generation, no staging: the served set and everything else as before.
			expect(servedSnapshot(dir)).toEqual(before);
		});

		test('E. retention: `current` and `previous` survive, older generations go only after a verified publication', () => {
			const was = current();
			expect(generations(dir).length).toBeGreaterThanOrEqual(3);
			age(dir);
			const run = renew('--force', '--no-reload');
			// (the staging an earlier leg's kill left, now aged, is swept and said — nothing else)
			const said = run.err.split('\n').filter((line) => line !== '');
			expect({
				code: run.code,
				other: said.filter((line) => !line.startsWith('Removed a staging directory')),
			}).toEqual({ code: 0, other: [] });
			const now = current();
			expect(now).not.toBe(was);
			expect(readlinkSync(join(dir, 'served/previous'))).toBe(was);
			expect(generations(dir)).toEqual([was, now].sort());
		});

		test('E. --key-group: the served key 0640 to that group from its generation on, kept by the runs that omit the flag', () => {
			const chgrpLog = join(STUBS, 'chgrp.log');
			writeFileSync(chgrpLog, '');
			// Stubbed (the job's uid may name no group): the gate sees which file is given
			// which group; the mode is the real chmod's.
			DRILL.stub('chgrp', `#!/bin/sh\necho "$*" >> '${chgrpLog}'\n`);
			expect(renew('--force', '--no-reload', '--key-group', 'dedalo').code).toBe(0);
			const first = current();
			expect(readFileSync(chgrpLog, 'utf-8')).toBe(
				`dedalo ${join(dir, 'served', `.${first}.partial`, 'privkey.pem')}\n`,
			);
			expect(octal(join(dir, 'served/privkey.pem'))).toBe('640');
			expect(octal(join(dir, 'privkey.pem'))).toBe('640');
			writeFileSync(chgrpLog, '');
			expect(renew('--force', '--no-reload').code).toBe(0);
			expect(readFileSync(chgrpLog, 'utf-8')).toContain(
				`dedalo ${join(dir, 'served', `.${current()}.partial`)}`,
			);
			expect(octal(join(dir, 'served/privkey.pem'))).toBe('640');
			// Back to root-only for the legs after this one.
			rmSync(join(dir, 'dedalo-key-group'));
			// Nothing to re-issue, and the group cannot be remembered: the run fails, never a silent 0.
			mkdirSync(join(dir, 'dedalo-key-group'));
			expect(renew('--no-reload', '--key-group', 'dedalo').code).not.toBe(0);
			rmSync(join(dir, 'dedalo-key-group'), { recursive: true });
			expect(renew('--force', '--no-reload').code).toBe(0);
			expect(octal(join(dir, 'served/privkey.pem'))).toBe('600');
		});

		/** A FLAT install (before 2026-12-20): this lane's authority, the served pair as files. */
		const flatInstall = (name: string, key: string): string => {
			const flat = join(SCRATCH, `${name}_${lane}`);
			mkdirSync(flat, { recursive: true });
			for (const file of [
				'dedalo-local-ca.pem',
				'dedalo-local-ca.names',
				'dedalo-issuing-ca.pem',
				'dedalo-issuing-ca.key',
				'dedalo-issuing-ca.srl',
				'fullchain.pem',
			])
				copyFileSync(join(dir, file), join(flat, file));
			copyFileSync(key, join(flat, 'privkey.pem'));
			return flat;
		};

		test('E. a FLAT install migrates: killed at each step, the next run completes it, the served bytes never change', () => {
			DRILL.wrap('mv');
			const flat = flatInstall('flat', join(dir, 'privkey.pem'));
			const pair = {
				key: readFileSync(join(flat, 'privkey.pem'), 'latin1'),
				chain: readFileSync(join(flat, 'fullchain.pem'), 'latin1'),
			};
			const delivered = (names: readonly string[]) => snapshotSet(flat, names);
			const want = (names: readonly string[]) =>
				Object.fromEntries(
					names.map((name) => [name, name.endsWith('privkey.pem') ? pair.key : pair.chain]),
				);
			const isLink = (name: string) => walk(flat).includes(`${name}@`);
			const resume = () => rotate(['--mode', 'renew', '--dir', flat, '--no-reload'], true);

			// 1. Killed right after the generation is switched in: the names are still the files.
			const switched = `migrate_switch_${lane}`;
			DRILL.inject(killAfter('mv', { id: switched, match: { lastArg: '*/served/current' } }));
			resume();
			expect(DRILL.fired(switched)).toBe(true);
			expect({ key: isLink('privkey.pem'), chain: isLink('fullchain.pem') }).toEqual({
				key: false,
				chain: false,
			});
			expect(delivered(SERVED_NAMES)).toEqual(want(SERVED_NAMES));

			// 2. Resumed, killed after the first name became a link: one link, one file, one pair.
			const renamed = `migrate_name_${lane}`;
			DRILL.inject(
				killAfter('mv', { id: renamed, match: { lastArg: `*/flat_${lane}/privkey.pem` } }),
			);
			resume();
			expect(DRILL.fired(renamed)).toBe(true);
			expect({ key: isLink('privkey.pem'), chain: isLink('fullchain.pem') }).toEqual({
				key: true,
				chain: false,
			});
			expect(delivered(SERVED_NAMES)).toEqual(want(SERVED_NAMES));

			// 3. Resumed: complete — both names links, ONE generation, the key root-only.
			const done = resume();
			expect({ code: done.code, err: done.err }).toEqual({ code: 0, err: '' });
			expect(layout(flat).filter((name) => /(privkey|fullchain)\.pem|served/.test(name))).toEqual([
				'fullchain.pem@',
				'privkey.pem@',
				'served/',
				'served/current@',
				'served/fullchain.pem@',
				'served/gen-*/',
				'served/gen-*/fullchain.pem',
				'served/gen-*/privkey.pem',
				'served/privkey.pem@',
			]);
			expect(delivered(SERVED_NAMES)).toEqual(want(SERVED_NAMES));
			expect(octal(join(flat, 'served/privkey.pem'))).toBe('600');

			// 4. Idempotent: the next run changes nothing.
			const settled = snapshot(flat);
			expect(resume().code).toBe(0);
			expect(snapshot(flat)).toEqual(settled);
		});

		test('E. a flat install that ALSO publishes in the same run (renew --force; existing): two generations, the new pair served, the migrated one previous', () => {
			// The migration and the publication after it are two publications of ONE run: a
			// name per run would nest the second inside the first, and its rollback would
			// remove the generation being served (review P3-18 S1).
			const keyOf = (path: string) => ssl(['pkey', '-in', path, '-pubout']).out;
			const certKeyOf = (path: string) => ssl(['x509', '-in', path, '-noout', '-pubkey']).out;
			for (const variant of ['renew', 'existing'] as const) {
				const flat = flatInstall(`flat_twice_${variant}`, join(dir, 'privkey.pem'));
				const migrated = readFileSync(join(flat, 'fullchain.pem'), 'latin1');
				let args = ['--mode', 'renew', '--force', '--dir', flat, '--no-reload'];
				let wantChain: string | null = null;
				if (variant === 'existing') {
					const work = join(SCRATCH, `existing_pair_${lane}`);
					mkdirSync(work, { recursive: true });
					const [key, cert] = [join(work, 'key.pem'), join(work, 'cert.pem')];
					const minted = ssl([
						...['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert],
						...['-days', '30', '-subj', '/CN=dedalo.test'],
					]);
					expect(minted.code, minted.err).toBe(0);
					args = ['--mode', 'existing', '--cert', cert, '--key', key, '--dir', flat, '--no-reload'];
					wantChain = readFileSync(cert, 'latin1');
				}
				const run = rotate(args, true);
				expect({ variant, code: run.code, err: run.err }).toEqual({ variant, code: 0, err: '' });
				const now = readlinkSync(join(flat, 'served/current'));
				const before = readlinkSync(join(flat, 'served/previous'));
				expect([now, before].sort()).toEqual(generations(flat));
				expect(now).not.toBe(before);
				// `previous` is the migrated pair, byte for byte; the served pair is the NEW one
				expect(readFileSync(join(flat, 'served', before, 'fullchain.pem'), 'latin1')).toBe(
					migrated,
				);
				const chain = readFileSync(join(flat, 'served/fullchain.pem'), 'latin1');
				expect(chain).not.toBe(migrated);
				if (wantChain !== null) expect(chain).toBe(wantChain);
				expect(certKeyOf(join(flat, 'fullchain.pem'))).toBe(keyOf(join(flat, 'privkey.pem')));
			}
		});

		test("E. a YOUNG generation or partial (a concurrent run's) is never swept; aged, it is", () => {
			const flat = flatInstall('young', join(dir, 'privkey.pem'));
			expect(rotate(['--mode', 'renew', '--dir', flat, '--no-reload'], true).code).toBe(0);
			const young = join(flat, 'served', 'gen-9999-12-31T000000Z-1-1');
			const partial = join(flat, 'served', '.gen-9999-12-31T000000Z-1-2.partial');
			mkdirSync(young);
			writeFileSync(join(young, 'privkey.pem'), 'staged');
			mkdirSync(partial);
			// every run's sweep of the unserved, and the retention sweep after a publication
			expect(rotate(['--mode', 'renew', '--dir', flat, '--no-reload'], true).code).toBe(0);
			expect(rotate(['--mode', 'renew', '--force', '--dir', flat, '--no-reload'], true).code).toBe(
				0,
			);
			expect({ young: existsSync(young), partial: existsSync(partial) }).toEqual({
				young: true,
				partial: true,
			});
			age(flat);
			expect(rotate(['--mode', 'renew', '--dir', flat, '--no-reload'], true).code).toBe(0);
			expect({ young: existsSync(young), partial: existsSync(partial) }).toEqual({
				young: false,
				partial: false,
			});
		});

		test("E. one run at a time: a live holder's lock refuses with nothing changed; a dead holder's is taken over", () => {
			const flat = flatInstall('locked', join(dir, 'privkey.pem'));
			const lock = join(flat, '.dedalo-tls-lock');
			symlinkSync(String(process.pid), lock);
			const before = snapshot(flat);
			const refused = rotate(['--mode', 'renew', '--force', '--dir', flat, '--no-reload'], true);
			expect(refused.code).toBe(1);
			expect(refused.err).toContain(`Another run (pid ${process.pid})`);
			expect(snapshot(flat)).toEqual(before);
			rmSync(lock);
			// a pid that ran and is gone (a SIGKILLed holder)
			const gone = Bun.spawnSync(['/bin/sh', '-c', 'exit 0']).pid;
			symlinkSync(String(gone), lock);
			const taken = rotate(['--mode', 'renew', '--force', '--dir', flat, '--no-reload'], true);
			expect({ code: taken.code, err: taken.err }).toEqual({ code: 0, err: '' });
			expect(generations(flat).length).toBe(2);
			// the run's own lock goes with it
			expect(readdirSync(flat)).not.toContain('.dedalo-tls-lock');
		});

		// RDA-1223: two runs read the same dead holder; the second must not remove the lock
		// the first one took meanwhile.
		test('E. a dead lock another run took over meanwhile is refused and left alone; so is one being taken over', () => {
			const flat = flatInstall('lock_race', join(dir, 'privkey.pem'));
			const lock = join(flat, '.dedalo-tls-lock');
			const force = ['--mode', 'renew', '--force', '--dir', flat, '--no-reload'];
			symlinkSync(String(Bun.spawnSync(['/bin/sh', '-c', 'exit 0']).pid), lock);
			writeFileSync(join(STUBS, 'ps-race'), lock);
			const second = rotate(force, true);
			expect(existsSync(join(STUBS, 'ps-race'))).toBe(false);
			expect({ code: second.code, lock: readlinkSync(lock) }).toEqual({
				code: 1,
				lock: String(process.pid),
			});
			rmSync(lock);
			symlinkSync('999999999', lock);
			mkdirSync(`${lock}.takeover`);
			const third = rotate(force, true);
			expect(third.code).toBe(1);
			expect(third.err).toContain(`${lock}.takeover`);
			rmSync(`${lock}.takeover`, { recursive: true });
			expect(rotate(force, true).code).toBe(0);
			expect(readdirSync(flat).filter((name) => name.includes('lock'))).toEqual([]);
		});

		// RDA-1223: after a power loss the lock's pid belongs to another program.
		test('E. flock: a killed run leaves a lock no reused pid can hold; a running one still refuses', async () => {
			if (HOST_FLOCK === null) DRILL.stub('flock', FLOCK_SHIM);
			DRILL.wrap('mv');
			try {
				const flat = flatInstall('flock', join(dir, 'privkey.pem'));
				const lock = join(flat, '.dedalo-tls-lock');
				const force = ['--mode', 'renew', '--force', '--dir', flat, '--no-reload'];
				const id = `kill_locked_${lane}`;
				DRILL.inject(killAfter('mv', { id, match: { lastArg: '*/served/gen-*' } }));
				rotate(force, true);
				expect(DRILL.fired(id)).toBe(true);
				// the same lock, its pid now this live process's
				const reused = readlinkSync(lock).replace(/^\d+/, String(process.pid));
				rmSync(lock);
				symlinkSync(reused, lock);
				expect(rotate(['--mode', 'migrate', '--check', '--dir', flat], true).code).toBe(0);
				expect(rotate(force, true)).toMatchObject({ code: 0 });
				expect(readdirSync(flat)).not.toContain('.dedalo-tls-lock');

				// a live run: it holds the flock, whatever the lock says
				const hold = Bun.spawn(
					[
						'/bin/bash',
						'-c',
						`exec 9<'${flat}'; ${HOST_FLOCK ?? join(DRILL.bin, 'flock')} -n 9 && echo held; read -r _`,
					],
					{ stdin: 'pipe', stdout: 'pipe' },
				);
				const held = hold.stdout.getReader();
				await held.read();
				symlinkSync('999999999-flock', lock);
				const refused = rotate(force, true);
				expect(refused.code).toBe(1);
				expect(refused.err).toContain('is changing');
				expect(refused.err).toContain(`delete ${lock}`);
				hold.stdin.end();
				await hold.exited;
				expect(rotate(force, true).code).toBe(0);
			} finally {
				if (HOST_FLOCK === null) rmSync(join(DRILL.bin, 'flock'));
			}
		});

		/** The public key of a certificate / of a key: what a handshake needs equal. */
		const certKeyOf = (path: string) => ssl(['x509', '-in', path, '-noout', '-pubkey']).out;
		const keyOf = (path: string) => ssl(['pkey', '-in', path, '-pubout']).out;
		/** The pair a web server reads matches, and the authority on disk signed it. */
		const servedByItsAuthority = (at: string) => ({
			pair: certKeyOf(join(at, 'fullchain.pem')) === keyOf(join(at, 'served/privkey.pem')),
			chain: verify(
				join(at, 'served/fullchain.pem'),
				join(at, 'dedalo-local-ca.pem'),
				join(at, 'dedalo-issuing-ca.pem'),
			),
		});
		/** A self-signed pair, as an institution would hand over. */
		const institutionPair = (name: string): { cert: string; key: string } => {
			const work = join(SCRATCH, `${name}_${lane}`);
			mkdirSync(work, { recursive: true });
			const [key, cert] = [join(work, 'key.pem'), join(work, 'cert.pem')];
			const minted = ssl([
				...['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert],
				...['-days', '90', '-subj', '/CN=dedalo.test'],
			]);
			expect(minted.code, minted.err).toBe(0);
			return { cert, key };
		};
		// RDA-1650: the timer of a local-CA install goes on after the switch to an outside issuer.
		test('E. local CA, then the institution’s certificate: the renewal timer’s own command says so and changes nothing', () => {
			const at = join(SCRATCH, `supplied_${lane}`);
			const issue = ['--mode', 'local-ca', '--host', 'dedalo.test', '--dir', at, '--no-reload'];
			expect(rotate(issue, true).code).toBe(0);
			// the unit's own arguments (the reload aside: no systemd here)
			const { paths } = productionPlanCtx({ os: 'debian13', web: 'nginx', tls: 'local_ca' });
			const exec = tlsRenewDropin(paths, 'nginx', '# stamp')
				.split('\n')
				.filter((line) => line.startsWith('ExecStart=/'))
				.at(-1);
			expect(exec).toContain(`--mode renew --dir ${paths.tlsDir} --reload systemd`);
			const timer = ['--mode', 'renew', '--dir', at, '--no-reload'];

			const { cert, key } = institutionPair('supplied_pair');
			const change = ['--mode', 'existing', '--cert', cert, '--key', key, '--dir', at];
			const switched = rotate([...change, '--no-reload'], true);
			expect({ code: switched.code, err: switched.err }).toEqual({ code: 0, err: '' });
			expect(switched.out).toContain('not renewed by --mode renew');
			const before = snapshot(at);
			const renewed = rotate(timer, true);
			expect({ code: renewed.code, err: renewed.err }).toEqual({ code: 0, err: '' });
			expect(renewed.out).toContain('was supplied with --mode existing');
			expect(renewed.out).not.toContain('local-ca');
			expect(snapshot(at)).toEqual(before);
			// asked by hand to re-issue: refused, never a new authority
			const forced = rotate([...timer, '--force'], true);
			expect(forced.code).toBe(1);
			expect(forced.err).toContain('Ask its issuer');
			expect(snapshot(at)).toEqual(before);

			// the record is of ONE certificate: another one with no local CA is still a failure
			const other = institutionPair('supplied_other');
			const served = join(at, 'served/current');
			for (const [from, to] of [
				[other.cert, 'fullchain.pem'],
				[other.key, 'privkey.pem'],
			] as const)
				writeFileSync(join(served, to), readFileSync(from));
			const unknown = rotate(timer, true);
			expect(unknown.code).toBe(1);
			expect(unknown.err).toContain('No local CA in');
			// …whose first remedy is the certificate already there (a switch older than the record)
			expect(unknown.err).toContain('run --mode existing');
			expect(rotate([...change, '--no-reload'], true).code).toBe(0);
			expect(rotate(timer, true).code).toBe(0);

			// back to a local CA: renewed from it again
			expect(rotate(issue, true).code).toBe(0);
			expect(readdirSync(at)).not.toContain('dedalo-certificate-supplied');
			expect(rotate([...timer, '--force'], true).code).toBe(0);
			expect(servedByItsAuthority(at)).toEqual({ pair: true, chain: 0 });
		}, 60_000);

		const archives = (at: string) => readdirSync(at).filter((name) => name.startsWith('rotated-'));

		// RDA-269: an old renewal killed between its two renames leaves this state. Only
		// `migrate` has nothing to publish; the modes its refusal names must run.
		test("E. a flat pair whose key is not the certificate's: migrate refuses it, every mode it names publishes over it", () => {
			const wrongKey = join(dir, 'dedalo-issuing-ca.key');
			const bad = flatInstall('flat_mismatch', wrongKey);
			const before = snapshot(bad);
			for (const args of [['--check'], []]) {
				const refused = rotate(['--mode', 'migrate', ...args, '--dir', bad, '--no-reload'], true);
				expect({ args, code: refused.code }).toEqual({ args, code: 1 });
				expect(refused.err).toContain('is not the key of');
				for (const mode of ['existing', 'renew', 'local-ca'])
					expect(refused.err).toContain(`--mode ${mode}`);
				expect(snapshot(bad)).toEqual(before);
			}
			const { cert, key } = institutionPair('mismatch_remedy');
			const remedies = {
				renew: ['--mode', 'renew'],
				existing: ['--mode', 'existing', '--cert', cert, '--key', key],
				'local-ca': ['--mode', 'local-ca', '--host', 'dedalo.test'],
			};
			for (const [mode, args] of Object.entries(remedies)) {
				const flat = flatInstall(`flat_mismatch_${mode}`, wrongKey);
				const chain = readFileSync(join(flat, 'fullchain.pem'), 'latin1');
				const run = rotate([...args, '--dir', flat, '--no-reload'], true);
				expect({ mode, code: run.code, err: run.err }).toEqual({ mode, code: 0, err: '' });
				if (mode === 'existing')
					expect(readFileSync(join(flat, 'served/fullchain.pem'), 'latin1')).toBe(
						readFileSync(cert, 'latin1'),
					);
				else
					expect({ mode, ...servedByItsAuthority(flat) }).toEqual({ mode, pair: true, chain: 0 });
				expect(certKeyOf(join(flat, 'fullchain.pem'))).toBe(keyOf(join(flat, 'privkey.pem')));
				// what was there is not lost
				const [archive] = archives(flat);
				expect(readFileSync(join(flat, archive as string, 'fullchain.pem'), 'latin1')).toBe(chain);
				expect(octal(join(flat, archive as string, 'privkey.pem'))).toBe('600');
			}
		}, 60_000);

		test('E. migrate --check accepts a flat pair that matches, and changes nothing', () => {
			const flat = flatInstall('flat_check', join(dir, 'privkey.pem'));
			const before = snapshot(flat);
			const run = rotate(['--mode', 'migrate', '--check', '--dir', flat, '--no-reload'], true);
			expect({ code: run.code, err: run.err }).toEqual({ code: 0, err: '' });
			expect(snapshot(flat)).toEqual(before);
			expect(rotate(['--mode', 'renew', '--check', '--dir', flat, '--no-reload'], true).code).toBe(
				1,
			);
			expect(snapshot(flat)).toEqual(before);
		}, 60_000);

		// ── F. THE AUTHORITY GOES WITH THE PAIR IT SIGNED (RDA-378) ───────────────────
		/** A served install of its own, migrated from this lane's authority. */
		const servedInstall = (name: string): string => {
			const at = flatInstall(name, join(dir, 'privkey.pem'));
			expect(rotate(['--mode', 'migrate', '--dir', at, '--no-reload'], true).code).toBe(0);
			return at;
		};
		const caOf = (at: string) => readFileSync(join(at, 'dedalo-local-ca.pem'), 'latin1');
		const newCa = (at: string) =>
			rotate(['--mode', 'local-ca', '--host', 'dedalo.test', '--dir', at, '--no-reload'], true);
		const AUTHORITY = [
			'dedalo-local-ca.pem',
			'dedalo-issuing-ca.pem',
			'dedalo-issuing-ca.key',
			'dedalo-issuing-ca.srl',
			'dedalo-local-ca.names',
		];

		test('F. a full disk while the new pair is published: the authority on disk is still the one that signed what is served', () => {
			DRILL.wrap('cp');
			const at = servedInstall('ca_enospc');
			const before = snapshotSet(at, [...SERVED_NAMES, ...AUTHORITY]);
			const id = `ca_enospc_${lane}`;
			DRILL.inject(enospc('cp', { id, match: { lastArg: '*.partial/fullchain.pem' } }));
			const run = newCa(at);
			expect(DRILL.fired(id)).toBe(true);
			expect(run.code).toBe(1);
			expect(snapshotSet(at, [...SERVED_NAMES, ...AUTHORITY])).toEqual(before);
			expect(readdirSync(at).filter((name) => name.includes('next'))).toEqual([]);
			expect(rotate(['--mode', 'renew', '--force', '--dir', at, '--no-reload'], true).code).toBe(0);
			expect(servedByItsAuthority(at)).toEqual({ pair: true, chain: 0 });
			expect(caOf(at)).toBe(before['dedalo-local-ca.pem'] as string);
		}, 60_000);

		test('F. killed at each step of a new authority: the next run leaves the served pair and its own authority, and says which', () => {
			DRILL.wrap('mv');
			const steps: [string, Injection['match'], 'old' | 'new'][] = [
				[
					'the authority set aside, nothing served yet',
					{ lastArg: '*/.dedalo-next-authority' },
					'old',
				],
				['the new pair just served', { lastArg: '*/served/current' }, 'new'],
				['one file of the authority in place', { argv: '\\.dedalo-local-ca\\.pem\\.next' }, 'new'],
			];
			for (const [index, [step, match, outcome]] of steps.entries()) {
				const at = servedInstall(`ca_kill_${index}`);
				const old = caOf(at);
				const id = `ca_kill_${index}_${lane}`;
				DRILL.inject(killAfter('mv', { id, match }));
				newCa(at);
				expect({ step, fired: DRILL.fired(id) }).toEqual({ step, fired: true });
				const next = rotate(['--mode', 'renew', '--dir', at, '--no-reload'], true);
				expect({ step, code: next.code }).toEqual({ step, code: 0 });
				expect({ step, ...servedByItsAuthority(at) }).toEqual({ step, pair: true, chain: 0 });
				expect({ step, ca: caOf(at) === old ? 'old' : 'new' }).toEqual({ step, ca: outcome });
				expect(next.err).toContain(
					outcome === 'new' ? 'a NEW local CA' : 'A rotation cut short was undone',
				);
				expect(octal(join(at, 'dedalo-issuing-ca.key'))).toBe('600');
				expect(readdirSync(at).filter((name) => name.includes('next'))).toEqual([]);
			}
		}, 60_000);

		test('F. a renewal never replaces a certificate the local CA there did not sign, however close its expiry', () => {
			const at = servedInstall('foreign_leaf');
			const { cert, key } = institutionPair('foreign');
			copyFileSync(cert, join(at, 'served/current/fullchain.pem'));
			copyFileSync(key, join(at, 'served/current/privkey.pem'));
			const before = snapshot(at);
			// RDA-725: the host itself trusts that issuer — still not this local CA's.
			const store = join(SCRATCH, `host_store_${lane}`);
			mkdirSync(store);
			copyFileSync(
				cert,
				join(store, `${ssl(['x509', '-in', cert, '-noout', '-hash']).out.trim()}.0`),
			);
			for (const trusted of [undefined, store]) {
				for (const extra of [[], ['--force']]) {
					const run = rotate(
						['--mode', 'renew', ...extra, '--dir', at, '--no-reload'],
						true,
						trusted,
					);
					expect({ trusted, extra, code: run.code }).toEqual({ trusted, extra, code: 1 });
					expect(run.err).toContain('was not issued by the local CA');
					expect(snapshot(at)).toEqual(before);
				}
			}
		}, 60_000);

		test('F. an EXPIRED leaf is still its authority’s: the renewal replaces it', () => {
			const at = servedInstall('expired_leaf');
			const work = join(SCRATCH, `expired_${lane}`);
			mkdirSync(work, { recursive: true });
			const [key, csr, crt] = ['k.pem', 'r.csr', 'c.pem'].map((name) => join(work, name)) as [
				string,
				string,
				string,
			];
			const config = join(work, 'x.cnf');
			writeFileSync(join(work, 'index.txt'), '');
			writeFileSync(join(work, 'serial'), '01\n');
			// `openssl ca`: the one signer of both implementations that takes past dates
			writeFileSync(
				config,
				`[ req ]\ndistinguished_name = dn\n[ dn ]\n[ x ]\nsubjectAltName = DNS:localhost\n[ ca ]\ndefault_ca = d\n[ d ]\ndatabase = ${join(work, 'index.txt')}\nserial = ${join(work, 'serial')}\nnew_certs_dir = ${work}\ndefault_md = sha256\npolicy = p\n[ p ]\norganizationName = optional\n`,
			);
			for (const args of [
				[
					...['req', '-new', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', csr],
					...['-subj', '/O=expired', '-config', config],
				],
				[
					...['ca', '-batch', '-notext', '-config', config, '-extensions', 'x', '-in', csr],
					...['-out', crt, '-cert', issuing, '-keyfile', issuingKey],
					...['-startdate', '20250101000000Z', '-enddate', '20250201000000Z'],
				],
			]) {
				const run = ssl(args);
				expect(run.code, run.err).toBe(0);
			}
			expect(ssl(['x509', '-in', crt, '-noout', '-checkend', '0']).code).toBe(1);
			copyFileSync(crt, join(at, 'served/current/fullchain.pem'));
			copyFileSync(key, join(at, 'served/current/privkey.pem'));
			const run = rotate(['--mode', 'renew', '--dir', at, '--no-reload'], true);
			expect({ code: run.code, err: run.err }).toEqual({ code: 0, err: '' });
			expect(servedByItsAuthority(at)).toEqual({ pair: true, chain: 0 });
			// An institution's, expired: this script has no next one, so the timer goes red (RDA-1650).
			const supplied = ['--mode', 'existing', '--cert', crt, '--key', key, '--dir', at];
			expect(rotate([...supplied, '--no-reload'], true).code).toBe(0);
			const late = rotate(['--mode', 'renew', '--dir', at, '--no-reload'], true);
			expect(late.code).toBe(1);
			expect(late.err).toContain('EXPIRED on');
		}, 60_000);
	});
}
