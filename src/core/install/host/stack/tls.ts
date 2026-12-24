/**
 * stack_tls — THE DOCKER ROUTE'S CERTIFICATE (terminal installer phase 4,
 * 2026-10-12). Planned on the docker route only (trial serves plain HTTP — its
 * own route). Three sources, one result nginx reads:
 *
 *  - letsencrypt: certbot in its own container, `--standalone` on the host's
 *    port 80 BEFORE nginx exists (no chicken-and-egg: nginx cannot start on
 *    443 without the certificate it is here to fetch), into the
 *    `dedalo_letsencrypt` volume as `live/dedalo/`; renewal later goes through
 *    the running nginx (the override's certbot service, webroot), so the
 *    proxy never stops. `--keep-until-expiring`: a resumed run never re-issues;
 *  - local_ca: deploy/dedalo-tls-rotate.sh --mode local-ca — the ONE generator
 *    of local-CA material, the same script a rotation runs (so the certificate
 *    an install gets and a rotation gets cannot drift in SAN, lifetime or modes;
 *    the authority is name-constrained to the install's names, its root key
 *    deleted at issue — engineering/PRODUCTION.md §13.2); skipped when its CA
 *    and certificate are already there — and REFUSED when that authority
 *    cannot serve the answered addresses (stackAuthorityConflict);
 *  - files: the institution's fullchain + key, CHECKED by stack_preflight
 *    (address, expiry, key), COPIED into deploy/certs by the same generator
 *    (`--mode existing`) — a later `compose up` cannot break on a path that
 *    moved, and a re-run with new files switches the PAIR in one step.
 *
 * THE SERVED PAIR IS ONE GENERATION BEHIND ONE LINK (P3-18, 2026-12-20): the
 * generator publishes key + certificate as `deploy/certs/served/gen-*` behind the
 * relative link `served/current` (host/tls_served.ts), and nginx mounts
 * `deploy/certs/served` ALONE — never the authority's keys beside it (P3-20).
 *
 * --abort removes only what this install created: the copied/generated files,
 * the served generations and links, the Let's Encrypt volumes it created.
 */

import { basename, resolve } from 'node:path';
import type { HostCommand, HostCtx, HostPlanCtx, HostStepDefinition } from '../contract.ts';
import { executeCommands } from '../execute.ts';
import { probeOk, ran, remember, verdictOf } from '../production/common.ts';
import { hostRefuse } from '../refuse.ts';
import { authorityConflict } from '../tls_authority.ts';
import { checkCertificateFiles } from '../tls_files.ts';
import { SERVED_DIR, servedPair, servedTree } from '../tls_served.ts';
import { siteNames } from '../web/site.ts';
import { certDirCommands, inCheckout, rememberNewVolumes, stackCreated } from './common.ts';
import { dockerCommand, dockerProbe, stackExec } from './compose.ts';
import { STACK_BINARIES, stackFactsOf } from './facts.ts';
import { certbotImage } from './images.ts';
import {
	CERT_DIR,
	CONTAINER,
	LE_CERT_NAME,
	LE_VOLUME,
	LE_WEBROOT_VOLUME,
	LOCAL_CA_FILE,
} from './layout.ts';

/** The certificate files in deploy/certs (host paths). */
/** The SERVED names (deploy/certs/served/…, through `current`): what nginx mounts. */
function certFiles(ctx: HostPlanCtx): { fullchain: string; key: string } {
	return {
		fullchain: inCheckout(ctx, `${CERT_DIR}/${SERVED_DIR}/fullchain.pem`),
		key: inCheckout(ctx, `${CERT_DIR}/${SERVED_DIR}/privkey.pem`),
	};
}

/**
 * A stack installed before 2026-12-20 keeps the pair as FILES in deploy/certs, which nginx
 * no longer mounts: the generator's `--mode migrate` moves it into a generation first
 * (same bytes, nothing reissued — a resumed local-CA install must never get a new
 * authority for it). Skipped when the top-level name is no regular file (nothing flat).
 */
function migrateCommand(ctx: HostPlanCtx): HostCommand {
	const flat = inCheckout(ctx, `${CERT_DIR}/fullchain.pem`);
	return stackExec(
		ctx,
		[
			STACK_BINARIES.bash,
			inCheckout(ctx, 'deploy/dedalo-tls-rotate.sh'),
			...['--mode', 'migrate', '--dir', inCheckout(ctx, CERT_DIR), '--no-reload', '--quiet'],
		],
		'move a key and certificate kept as plain files into the served directory',
		{
			unless: stackExec(
				ctx,
				[STACK_BINARIES.bash, '-c', '[ ! -f "$1" ] || [ -L "$1" ]', 'flat-pair', flat],
				'no key and certificate kept as plain files',
				{ mutates: false },
			),
		},
	);
}

/** Let's Encrypt: certbot standalone on the host's port 80, into the stack's volumes. */
function letsEncryptCommands(ctx: HostPlanCtx): HostCommand[] {
	const { answers } = ctx;
	return [
		dockerCommand(
			ctx,
			[
				'run',
				'--rm',
				'-p',
				`${answers.http_port}:80`,
				'-v',
				`${LE_VOLUME}:${CONTAINER.letsencrypt}`,
				'-v',
				`${LE_WEBROOT_VOLUME}:${CONTAINER.acmeWebroot}`,
				certbotImage(ctx),
				'certonly',
				'--standalone',
				...(answers.letsencrypt_staging ? ['--staging'] : []),
				'--cert-name',
				LE_CERT_NAME,
				'-d',
				answers.server_name,
				'-m',
				answers.letsencrypt_email,
				'--agree-tos',
				'--no-eff-email',
				'--non-interactive',
				'--keep-until-expiring',
			],
			`request the certificate for ${answers.server_name} (the name must resolve to this machine and port 80 must be reachable from the internet)`,
			{ timeoutMs: 600_000 },
		),
	];
}

/** The local CA: the rotation script's generator (skipped when its files are there). */
function localCaCommands(ctx: HostPlanCtx): HostCommand[] {
	const files = certFiles(ctx);
	return [
		...certDirCommands(ctx),
		migrateCommand(ctx),
		stackExec(
			ctx,
			[
				STACK_BINARIES.bash,
				inCheckout(ctx, 'deploy/dedalo-tls-rotate.sh'),
				'--mode',
				'local-ca',
				// The server name first (the certificate's subject), then the extra addresses:
				// the authority is constrained to exactly this list.
				...siteNames(ctx.answers).flatMap((name) => ['--host', name]),
				'--dir',
				inCheckout(ctx, CERT_DIR),
				'--no-reload',
				'--quiet',
			],
			`create a local certificate authority and the certificate for ${siteNames(ctx.answers).join(', ')}`,
			{
				unless: stackExec(
					ctx,
					[STACK_BINARIES.test, '-s', files.fullchain, '-a', '-s', inCheckout(ctx, LOCAL_CA_FILE)],
					'the local CA and its certificate exist',
					{ mutates: false },
				),
			},
		),
	];
}

/**
 * The authority already in deploy/certs that cannot serve the answers (made for
 * other addresses; or a pre-2026-10-16 one whose certificate does not name
 * them all), or null — host/tls_authority.ts, ONE rule with the native route.
 * The issue above is skipped when its files exist, so without this a re-run
 * with new addresses completes on a certificate that does not name them.
 * stack_preflight refuses with it first; stack_tls again (a resume).
 */
export function stackAuthorityConflict(ctx: HostCtx): string | null {
	if (ctx.answers.tls_mode !== 'local_ca') return null;
	const dir = inCheckout(ctx, CERT_DIR);
	const wanted = siteNames(ctx.answers);
	return authorityConflict(
		ctx.fs,
		{
			dir,
			route: 'docker',
			rotate: `bash ${inCheckout(ctx, 'deploy/dedalo-tls-rotate.sh')} --mode local-ca --dir ${dir} --no-reload ${wanted.map((name) => `--host ${name}`).join(' ')}`,
		},
		wanted,
	);
}

/**
 * The institution's files, published by the generator (`--mode existing`: the key checked
 * against the certificate, the pair switched in as ONE generation). Skipped when what is
 * served already IS the answered pair (a resume) — compared by content in bash itself
 * (`$(<file)`), so no second binary is trusted.
 */
function fileCommands(ctx: HostPlanCtx): HostCommand[] {
	const files = certFiles(ctx);
	const { tls_cert_path: cert, tls_key_path: key } = ctx.answers;
	return [
		...certDirCommands(ctx),
		migrateCommand(ctx),
		stackExec(
			ctx,
			[
				STACK_BINARIES.bash,
				inCheckout(ctx, 'deploy/dedalo-tls-rotate.sh'),
				...['--mode', 'existing', '--cert', resolve(cert), '--key', resolve(key)],
				...['--dir', inCheckout(ctx, CERT_DIR), '--no-reload', '--quiet'],
			],
			`install the certificate ${cert} and its key ${key} as the served pair`,
			{
				unless: stackExec(
					ctx,
					[
						STACK_BINARIES.bash,
						'-c',
						'[ -s "$2" ] && [ -s "$4" ] && [ "$(<"$1")" = "$(<"$2")" ] && [ "$(<"$3")" = "$(<"$4")" ]',
						'served-pair',
						resolve(cert),
						files.fullchain,
						resolve(key),
						files.key,
					],
					'the served pair is already these files',
					{ mutates: false },
				),
			},
		),
	];
}

/** The commands of the chosen mode. */
export function tlsCommands(ctx: HostPlanCtx): HostCommand[] {
	if (ctx.answers.tls_mode === 'letsencrypt') return letsEncryptCommands(ctx);
	return ctx.answers.tls_mode === 'local_ca' ? localCaCommands(ctx) : fileCommands(ctx);
}

/** Let's Encrypt: the certificate is in the volume. */
async function letsEncryptIssued(ctx: HostCtx): Promise<boolean> {
	return probeOk(
		ctx,
		dockerProbe(
			ctx,
			[
				'run',
				'--rm',
				'-v',
				`${LE_VOLUME}:${CONTAINER.letsencrypt}:ro`,
				'--entrypoint',
				'test',
				certbotImage(ctx),
				'-s',
				`${CONTAINER.letsencrypt}/live/${LE_CERT_NAME}/fullchain.pem`,
			],
			'the issued certificate is in the volume',
		),
	);
}

/**
 * deploy/certs serves a certificate and its key (files mode: still the checked pair) —
 * judged on the FILES the served names reach (host/tls_served.ts: one link, confined).
 */
function filesInPlace(ctx: HostCtx): [boolean, string][] {
	const dir = inCheckout(ctx, CERT_DIR);
	// nginx mounts deploy/certs/served only: a flat pair is no served pair here.
	const pair = servedPair(ctx.fs, dir, { flat: false });
	if (pair === null) {
		return [
			[false, `no served key and certificate in ${dir} (${SERVED_DIR}/current → a generation)`],
		];
	}
	const key = ctx.fs.stat(pair.key);
	const checks: [boolean, string][] = [
		[key !== null && (key.mode & 0o077) === 0, `${pair.key} is readable by others`],
	];
	if (ctx.answers.tls_mode !== 'files') return checks;
	const verdict = checkCertificateFiles(
		ctx.fs.readText(pair.fullchain),
		ctx.fs.readText(pair.key),
		ctx.answers.server_name,
		ctx.now(),
	);
	return [...checks, ...verdict.problems.map((problem): [boolean, string] => [false, problem])];
}

async function verifyTls(ctx: HostCtx) {
	if (ctx.answers.tls_mode === 'letsencrypt') {
		return verdictOf(
			[[await letsEncryptIssued(ctx), `no certificate ${LE_CERT_NAME} in ${LE_VOLUME}`]],
			`Let's Encrypt certificate for ${ctx.answers.server_name} issued`,
		);
	}
	return verdictOf(filesInPlace(ctx), `certificate in ${inCheckout(ctx, CERT_DIR)}`);
}

/** Record, before the work, what it will create (only what is not there yet). */
function tlsIntent(ctx: HostCtx): void {
	const created = stackCreated(ctx);
	if (ctx.answers.tls_mode === 'letsencrypt') {
		rememberNewVolumes(ctx, [LE_VOLUME, LE_WEBROOT_VOLUME], stackFactsOf(ctx).volumes);
		return;
	}
	const files = certFiles(ctx);
	// Every file the generator can write: the two-tier constrained authority
	// (issuing CA + names list; the root key never persists) and the legacy
	// single-tier key/serial, so an undo removes exactly what this install made.
	const local = [
		'dedalo-local-ca.key',
		'dedalo-local-ca.srl',
		'dedalo-issuing-ca.key',
		'dedalo-issuing-ca.pem',
		'dedalo-issuing-ca.srl',
		'dedalo-local-ca.names',
	]
		.map((name) => inCheckout(ctx, `${CERT_DIR}/${name}`))
		.concat(inCheckout(ctx, LOCAL_CA_FILE));
	// The served names and the top-level names the generator links to them (relative links
	// a pre-served stack's paths still read), each removed by the undo when this install made it.
	const candidates = [
		inCheckout(ctx, CERT_DIR),
		inCheckout(ctx, `${CERT_DIR}/${SERVED_DIR}`),
		files.fullchain,
		files.key,
		inCheckout(ctx, `${CERT_DIR}/fullchain.pem`),
		inCheckout(ctx, `${CERT_DIR}/privkey.pem`),
		// which certificate an outside issuer supplied (--mode existing, RDA-1650)
		inCheckout(ctx, `${CERT_DIR}/dedalo-certificate-supplied`),
		...(ctx.answers.tls_mode === 'local_ca' ? local : []),
	];
	for (const path of candidates) if (!ctx.fs.exists(path)) remember(created.certs, path);
	created.flat_certs ??= flatPair(ctx);
}

/**
 * The key and certificate the operator already keeps as plain files in deploy/certs (path →
 * sha256): the step's migration turns those names into links and leaves the bytes in a
 * generation only, so the undo must know them to put them back (G2 R9). A resumed run finds
 * links there and keeps the first run's record.
 */
function flatPair(ctx: HostCtx): Record<string, string> | undefined {
	const flat: Record<string, string> = {};
	for (const name of PAIR_NAMES) {
		const path = inCheckout(ctx, `${CERT_DIR}/${name}`);
		const sum = ctx.fs.stat(path)?.isFile === true ? ctx.fs.sha256(path) : null;
		if (sum !== null) flat[path] = sum;
	}
	return Object.keys(flat).length === 0 ? undefined : flat;
}

/** The two names of a pair, in deploy/certs and in every generation. */
const PAIR_NAMES = ['privkey.pem', 'fullchain.pem'] as const;

/**
 * Put the operator's flat pair back from wherever this install left its bytes — a served
 * generation, or the archive (`rotated-…`) a new local authority made. Answers the files
 * whose bytes are nowhere: the caller then keeps the served tree.
 */
function restoreFlatPair(ctx: HostCtx, flat: Readonly<Record<string, string>>): string[] {
	const dir = inCheckout(ctx, CERT_DIR);
	const holders = [
		...ctx.fs.list(`${dir}/${SERVED_DIR}`).map((name) => `${dir}/${SERVED_DIR}/${name}`),
		...ctx.fs.list(dir).map((name) => `${dir}/${name}`),
	].filter((path) => ctx.fs.stat(path)?.isDirectory === true);
	return Object.entries(flat)
		.filter(([path, sum]) => {
			if (ctx.fs.stat(path)?.isFile === true) return false; // never moved, or already back
			const from = holders
				.map((holder) => `${holder}/${basename(path)}`)
				.find((file) => ctx.fs.stat(file)?.isFile === true && ctx.fs.sha256(file) === sum);
			if (from === undefined) return true;
			ctx.fs.rename(from, path);
			return false;
		})
		.map(([path]) => path);
}

/**
 * Remove the files this install created — the served generations and links with
 * deploy/certs/served when it created that — then deploy/certs when it created it and it
 * is empty.
 */
function removeServedTree(ctx: HostCtx, dir: string, served: string): void {
	for (const path of servedTree(ctx.fs, dir)) {
		const stat = ctx.fs.stat(path);
		if (stat?.isDirectory === true && !stat.isSymlink) ctx.fs.rmdirIfEmpty(path);
		else ctx.fs.remove(path);
	}
	ctx.fs.rmdirIfEmpty(served);
}

function removeCertFiles(ctx: HostCtx, paths: readonly string[]): void {
	const dir = inCheckout(ctx, CERT_DIR);
	const served = `${dir}/${SERVED_DIR}`;
	for (const path of paths) if (path !== dir && path !== served) ctx.fs.remove(path);
	if (paths.includes(served)) removeServedTree(ctx, dir, served);
	if (paths.includes(dir)) ctx.fs.rmdirIfEmpty(dir);
}

/** Remove what this install created (files, deploy/certs when empty, the LE volumes). */
async function undoTls(ctx: HostCtx): Promise<string> {
	const created = stackCreated(ctx);
	const volumes: string[] = created.volumes.filter((name) =>
		[LE_VOLUME, LE_WEBROOT_VOLUME].includes(name),
	);
	// the operator's own pair first: the served tree below may hold its only copy
	const lost = restoreFlatPair(ctx, created.flat_certs ?? {});
	const served = inCheckout(ctx, `${CERT_DIR}/${SERVED_DIR}`);
	const kept = lost.length > 0 ? created.certs.filter((path) => path.startsWith(served)) : [];
	removeCertFiles(
		ctx,
		created.certs.filter((path) => !kept.includes(path)),
	);
	if (volumes.length > 0) {
		await executeCommands(
			[
				dockerCommand(
					ctx,
					['volume', 'rm', ...volumes],
					'remove the certificate volumes this install created',
					{
						okExit: [0, 1],
					},
				),
			],
			ctx,
		);
	}
	created.volumes = created.volumes.filter((name) => !volumes.includes(name));
	created.certs = [];
	created.flat_certs = undefined;
	const mine =
		kept.length > 0
			? ` (${served} kept: ${lost.join(', ')} was there before this install and its bytes were not found again)`
			: '';
	return `certificate files removed${mine}${volumes.length > 0 ? `; volumes ${volumes.join(', ')} removed` : ''}`;
}

export const stack_tls: HostStepDefinition = {
	id: 'stack_tls',
	privilege: 'operator',
	kind: 'action',
	needs: [],
	label: (plan) =>
		`the certificate (${String(plan.answers.tls_mode)}) for ${String(plan.answers.server_name)}`,
	commands: tlsCommands,
	verify: verifyTls,
	run: async (ctx) => {
		const conflict = stackAuthorityConflict(ctx);
		if (conflict !== null) hostRefuse('install.state_conflict', conflict);
		await executeCommands(tlsCommands(ctx), ctx);
		return ran(`certificate (${ctx.answers.tls_mode}) in place for ${ctx.answers.server_name}`);
	},
	intent: tlsIntent,
	undo: undoTls,
};
