#!/usr/bin/env bun
/**
 * PAIR THIS ENGINE WITH ITS SITE-BUILDER DAEMON — the operator's half of the one manual
 * step in the whole arrangement.
 *
 * WHAT IT DOES. It reads the pairing fragment the site-builder provisioner rendered for
 * this museum (`<config dir>/engine.env.fragment`) and appends its `DEDALO_SITE_BUILDER_*`
 * lines to THIS install's `../private/.env`. Then the engine is restarted and the two are
 * paired: the engine dials the daemon's per-instance unix socket, proves the pairing
 * before it sends anything (src/core/site_builder/pairing.ts), and the site-builder tool
 * appears for the users who have been granted it.
 *
 * Run it AS THE ENGINE USER, never as root: the engine's service account can rewrite this
 * checkout (node_modules included), and root would run what it wrote. Root only reads the
 * credential, and pipes it in (`<bun>` = the pinned Bun in full: sudo resets PATH):
 *
 *   sudo cat /etc/…/secrets/SERVICE_TOKEN | sudo -u <engine user> <bun> run --cwd <checkout> \
 *        scripts/site_builder_pair.ts /etc/dedalo_sites/instances/<name>/engine.env.fragment --token-stdin
 *   … <fragment> --token-file <a copy the engine user can read>
 *   … <fragment> --token-stdin --dry-run
 *
 * WHY A SCRIPT AND NOT A `cat >>`. The fragment's own header suggests exactly that, and it
 * is right about the shape — but three of this repo's standing laws have to hold at the
 * same time, and a shell append honours none of them:
 *
 *   1. `../private/.env` IS APPEND-ONLY AND TAKES DOCUMENTED KEYS ONLY. So every key in a
 *      fragment is checked against the config catalog BEFORE a byte is written, and a key
 *      the engine has never heard of stops the run instead of becoming a line nobody can
 *      debug. A fragment from a NEWER daemon than this engine is exactly that case, and it
 *      is the one an operator would otherwise discover as "the feature silently does not
 *      work".
 *   2. APPENDING TWICE MUST BE HARMLESS, and appending a CONTRADICTION must not be. The
 *      engine's parser lets the last occurrence of a key win, so a second append with a
 *      different value would silently re-point this install — the very failure the pairing
 *      proof exists to catch — while looking like a successful re-run. So: a key already
 *      present with the same value is skipped, and a key already present with a DIFFERENT
 *      value is a refusal that names the key and writes nothing at all.
 *   3. THE TOKEN IS A SECRET, AND THE .env IS APPEND-ONLY. The fragment deliberately
 *      carries a PLACEHOLDER rather than the token's value (the daemon's renderer explains
 *      why: a generated, group-readable file must not be a second home for a credential).
 *      Its header then asks the operator to "replace the placeholder", which on an
 *      append-only file is not a thing one can do. This script closes that gap: it REFUSES
 *      to append a placeholder, and takes the real value from stdin (`--token-stdin`) or a
 *      file it can read (`--token-file`) — never echoing it. Nothing this script prints, on
 *      any path, contains a secret's value.
 *
 * WHAT IT NEVER DOES. It does not edit an existing line, it does not reorder the file, it
 * does not touch anything but `../private/.env`, and it does not talk to the daemon. The
 * pairing is PROVED at run time by the engine itself, on the first call; this script only
 * writes the address down.
 */

import { readFileSync, statSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { CONFIG_CATALOG } from '../src/config/catalog/index.ts';
import { parseEnvFile, privateDir } from '../src/config/env.ts';
import { shellWord } from '../src/core/publication_host/one_machine_steps.ts';

/**
 * THE KEYS THIS SCRIPT IS ALLOWED TO WRITE. It pairs a site builder; it is not a general
 * way to append to the installation's private configuration. A fragment that carried
 * anything else would be a fragment doing something other than pairing, and the honest
 * response to that is a refusal rather than a partial apply.
 */
const KEY_PREFIX = 'DEDALO_SITE_BUILDER_';

/**
 * The IMPOSSIBLE value the daemon's renderer writes where the token would go
 * (`publication/site_builder/src/provision/render/engine_fragment.ts` TOKEN_PLACEHOLDER).
 * Spelled here because the two are separate deployables that share no module; a gate reads
 * that file and asserts the two literals are identical
 * (test/unit/site_builder_pairing_tripwire.test.ts), so they cannot drift apart in silence.
 */
const TOKEN_PLACEHOLDER = 'PASTE_THE_SERVICE_TOKEN_VALUE_HERE';

function fail(message: string): never {
	console.error(`\n[site_builder_pair] REFUSED — ${message}\n`);
	process.exit(1);
}

/** Is this key's value a secret? Read from the catalog, never guessed from its name. */
function isSecret(key: string): boolean {
	return CONFIG_CATALOG[key]?.scope === 'secret';
}

/** A value as it may appear in a log line: the real thing, or a shape for a secret. */
function shown(key: string, value: string): string {
	return isSecret(key) ? `<${value.length} characters, not shown>` : value;
}

/** sudo's name for the account that owns the private directory: `'#<uid>'`, or a placeholder. */
function engineUser(): string {
	const uid = statSync(privateDir, { throwIfNoEntry: false })?.uid ?? 0;
	return uid === 0 ? '<engine user>' : `'#${uid}'`;
}

/** The credential file the fragment's own note names (`sudo cat <path>`). */
function credentialPath(fragment: string): string {
	const path = /^#\s*sudo cat (\/\S+)$/m.exec(fragment)?.[1];
	return path === undefined ? '<the SERVICE_TOKEN file>' : shellWord(path);
}

/** The one command that pairs, filled in: root reads the credential, the engine user runs this. */
function pairCommand(fragmentPath: string, fragment: string): string {
	return (
		`    sudo cat ${credentialPath(fragment)} \\\n` +
		`      | sudo -u ${engineUser()} ${shellWord(process.execPath)} run --cwd ${shellWord(dirname(import.meta.dir))} \\\n` +
		`        scripts/site_builder_pair.ts ${shellWord(resolve(fragmentPath))} --token-stdin`
	);
}

/** The service account can rewrite this checkout: root must never run code out of it. */
function refuseRoot(fragmentPath: string, fragment: string): void {
	if (process.geteuid?.() !== 0) return;
	fail(
		'run this as the engine user, not as root: the service account can rewrite this checkout, ' +
			'and root would run what it wrote. Root only reads the credential:\n' +
			`${pairCommand(fragmentPath, fragment)}\n  Nothing was written.`,
	);
}

/** The token from stdin (null) or a file; unreadable or empty = a refusal. Never echoed. */
function readToken(file: string | null, retry: string): string {
	const name = file === null ? 'stdin' : `the credential file '${file}'`;
	if (file === null && process.stdin.isTTY) {
		fail(`--token-stdin reads the token from a pipe:\n${retry}\n  Nothing was written.`);
	}
	let secret = '';
	try {
		secret = readFileSync(file ?? 0, 'utf8').trim();
	} catch (error) {
		fail(
			`${name} could not be read (${(error as Error).message}).\n` +
				"  The daemon's own credential is 0600 root:root by design. Root reads it and pipes it in:\n" +
				`${retry}\n  Nothing was written.`,
		);
	}
	if (secret.length === 0) fail(`${name} is empty. Nothing was written.`);
	if (/\s/.test(secret))
		fail(`${name} holds more than one word: not a token. Nothing was written.`);
	return secret;
}

/** A value for the placeholder, or the refusal that names the command. */
function tokenValue(key: string, token: TokenSource, retry: string): string {
	if (token.stdin) return readToken(null, retry);
	if (token.file !== undefined) return readToken(token.file, retry);
	return fail(
		`'${key}' in the fragment is the placeholder, not a token.\n` +
			'  The fragment never carries the secret itself (the daemon keeps it in a ' +
			'root-owned 0600 file, so it exists in exactly one place). Pipe it in:\n' +
			`${retry}\n` +
			'  Appending the placeholder would produce an install that fails ' +
			'authentication with a value that looks configured. Nothing was written.',
	);
}

interface TokenSource {
	stdin: boolean;
	file: string | undefined;
}

function main(): void {
	const args = process.argv.slice(2);
	const flags = new Set(args.filter((a) => a.startsWith('--')));
	const positional = args.filter((a) => !a.startsWith('--'));

	const tokenFileFlag = args.indexOf('--token-file');
	const tokenFile = tokenFileFlag === -1 ? undefined : args[tokenFileFlag + 1];
	const fragmentPath = positional.filter((a) => a !== tokenFile)[0];
	const dryRun = flags.has('--dry-run');

	if (fragmentPath === undefined) {
		fail(
			'no fragment given.\n' +
				'  Usage: bun run scripts/site_builder_pair.ts <engine.env.fragment> ' +
				'[--token-stdin | --token-file <path>] [--dry-run]\n' +
				'  The fragment is rendered by the site-builder provisioner at ' +
				'<config dir>/engine.env.fragment.',
		);
	}
	if (tokenFileFlag !== -1 && (tokenFile === undefined || tokenFile.startsWith('--'))) {
		fail('--token-file needs a path (a copy of the SERVICE_TOKEN the engine user can read).');
	}
	const token: TokenSource = { stdin: flags.has('--token-stdin'), file: tokenFile };

	let fragment: string;
	try {
		fragment = readFileSync(fragmentPath, 'utf8');
	} catch (error) {
		fail(
			`the fragment '${fragmentPath}' could not be read (${(error as Error).message}).\n` +
				'  It is 0640 root:<engine group>, so this normally means running as the wrong ' +
				'user, or a path from another instance.',
		);
	}

	refuseRoot(fragmentPath, fragment);

	// The SAME parser the engine reads its .env with (src/config/env.ts). A second grammar
	// here is how a line that this script considered written would arrive at the engine as
	// something else.
	const declared = parseEnvFile(fragment);
	const keys = Object.keys(declared);
	if (keys.length === 0) {
		fail(`'${fragmentPath}' declares no KEY=value lines. Is it really a pairing fragment?`);
	}

	// ── Law 1: documented keys only, checked before anything is written ──────────────────
	for (const key of keys) {
		if (!key.startsWith(KEY_PREFIX)) {
			fail(
				`'${fragmentPath}' declares '${key}', which is not a site-builder key.\n` +
					`  This script appends ${KEY_PREFIX}* lines and nothing else — pairing is all it ` +
					'does. Nothing was written.',
			);
		}
		if (CONFIG_CATALOG[key] === undefined) {
			fail(
				`'${fragmentPath}' declares '${key}', which this engine's config catalog does not ` +
					'know.\n' +
					'  ../private/.env takes DOCUMENTED keys only, so appending it would add a line ' +
					'nothing reads and nobody can debug. The usual cause is a site-builder daemon ' +
					'newer than this engine: update the engine first. Nothing was written.',
			);
		}
	}

	// ── Law 3: the token placeholder is not a value ──────────────────────────────────────
	const values = new Map<string, string>(Object.entries(declared));
	for (const [key, value] of values) {
		if (value !== TOKEN_PLACEHOLDER) continue;
		values.set(key, tokenValue(key, token, pairCommand(fragmentPath, fragment)));
	}

	// ── Law 2: idempotent, and a contradiction is a refusal ──────────────────────────────
	const envPath = join(privateDir, '.env');
	let existingText: string;
	try {
		existingText = readFileSync(envPath, 'utf8');
	} catch (error) {
		fail(
			`this install's private environment file '${envPath}' could not be read ` +
				`(${(error as Error).message}). Pairing appends to it; it must already exist.`,
		);
	}
	const existing = parseEnvFile(existingText);

	const toAppend: [string, string][] = [];
	const alreadyRight: string[] = [];
	const conflicts: string[] = [];
	for (const [key, value] of values) {
		const present = existing[key];
		if (present === undefined) toAppend.push([key, value]);
		else if (present === value) alreadyRight.push(key);
		else conflicts.push(key);
	}

	if (conflicts.length > 0) {
		fail(
			`${envPath} already sets ${conflicts.join(', ')} to a DIFFERENT value.\n` +
				'  Appending would leave two lines for one key, and the engine takes the LAST one — ' +
				'so a re-run would silently re-point this install at another daemon, which is ' +
				'exactly the mistake the pairing proof exists to catch. Nothing was written.\n' +
				'  If the pairing genuinely changed (a rebuilt instance, a rotated token), the ' +
				'operator decides that deliberately: remove the stale line by hand, then re-run.',
		);
	}

	if (toAppend.length === 0) {
		console.log(
			`[site_builder_pair] ${envPath} is already paired with this fragment ` +
				`(${alreadyRight.length} keys, unchanged). Nothing to do.`,
		);
		return;
	}

	const stamp = new Date().toISOString().slice(0, 10);
	const block =
		`\n# Site builder pairing, appended ${stamp} by scripts/site_builder_pair.ts from\n` +
		`#   ${fragmentPath}\n` +
		'# The engine proves this pairing before it sends anything (it recomputes the daemon\n' +
		'# fingerprint from these lines); a wrong instance or a wrong token refuses at the door.\n' +
		`${toAppend.map(([key, value]) => `${key}="${value}"`).join('\n')}\n`;

	for (const [key, value] of toAppend) {
		console.log(`[site_builder_pair] append ${key}=${shown(key, value)}`);
	}
	for (const key of alreadyRight) {
		console.log(`[site_builder_pair] keep   ${key} (already set to this value)`);
	}

	if (dryRun) {
		console.log(`[site_builder_pair] --dry-run: ${envPath} was NOT modified.`);
		return;
	}

	// APPEND, never rewrite: read + concatenate + write is the only way this file is ever
	// touched, and the newline guard means an existing file without a trailing newline does
	// not swallow the first appended key into its last line.
	const separator = existingText.length === 0 || existingText.endsWith('\n') ? '' : '\n';
	writeFileSync(envPath, `${existingText}${separator}${block}`);
	console.log(
		`[site_builder_pair] ${envPath}: ${toAppend.length} key(s) appended. ` +
			'Restart the engine, then open the site-builder tool — the first call proves the ' +
			'pairing and refuses if the daemon is not the one named here.',
	);
}

main();
