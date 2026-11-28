/**
 * THE OPERATOR TEXT CORPUS — what an operator is told to run as root, and the
 * sources that can tell them: the gates of RCD-04 (operator_sudo_commands_tripwire)
 * judge every `sudo` line in it.
 *
 * `census_derivation_tripwire` refuses a gate that chooses its own walk root
 * in-file. The roots live HERE; every lister is zero-argument on purpose — a
 * parameterized lister hands the root choice back to the caller.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';

const REPO_ROOT = join(import.meta.dir, '..', '..');

/** Every file under `dir` (absolute), recursively; `keep` filters by entry name. */
function filesUnder(dir: string, keep: (name: string) => boolean): string[] {
	const out: string[] = [];
	for (const entry of readdirSync(dir, { withFileTypes: true })) {
		const path = join(dir, entry.name);
		if (entry.isDirectory()) {
			if (entry.name !== 'node_modules') out.push(...filesUnder(path, keep));
		} else if (entry.isFile() && keep(entry.name)) out.push(path);
	}
	return out;
}

/** The generated changelog quotes history verbatim: it tells no one to run anything. */
const notChangeLog = (name: string) => name !== 'change_log.md';

/** The manual's pages (`docs/**\/*.md`, the generated changelog excepted), absolute, sorted. */
export function docsPages(): string[] {
	return filesUnder(
		join(REPO_ROOT, 'docs'),
		(name) => name.endsWith('.md') && notChangeLog(name),
	).sort();
}

/** Every file of the manual's tree (`docs/**`, the changelog excepted), absolute, sorted. */
export function docsFiles(): string[] {
	return filesUnder(join(REPO_ROOT, 'docs'), notChangeLog).sort();
}

/** Every shipped deploy file (`deploy/**`), absolute, sorted. */
export function deployFiles(): string[] {
	return filesUnder(join(REPO_ROOT, 'deploy'), () => true).sort();
}

/** The engine's source trees that may EMIT a `sudo` line to an operator. */
const EMITTER_ROOTS = ['src', 'scripts', 'tools', 'client/dedalo/core'];
const SUDO_AT = /(?:^|[\s`'"(])sudo\s/;

/** Every `.ts` / `.js` / `.sh` under the emitter roots whose text holds a `sudo `, absolute, sorted. */
export function sudoEmitterFiles(): string[] {
	return EMITTER_ROOTS.flatMap((root) =>
		filesUnder(join(REPO_ROOT, root), (name) => /\.(ts|js|sh)$/.test(name)),
	)
		.filter((path) => SUDO_AT.test(readFileSync(path, 'utf8')))
		.sort();
}
