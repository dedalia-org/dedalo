/**
 * THE OPERATOR TEXT CORPUS — what an operator is told to run as root, and the
 * sources that can tell them: the gates of RCD-04 (operator_sudo_commands_tripwire)
 * judge every `sudo` line in it.
 *
 * ONE corpus for both of that gate's rules: rule A (which root operands are
 * safe) and rule B (the census of the safe roots' bindings) both read
 * `operatorTexts()`, so the texts whose `$SRC/…` is trusted are exactly the texts
 * whose bindings are censused. A text outside it (install.sh, an emitted line)
 * trusts no safe root at all.
 *
 * `census_derivation_tripwire` refuses a gate that chooses its own walk root
 * in-file. The roots live HERE; every lister is zero-argument on purpose — a
 * parameterized lister hands the root choice back to the caller.
 */

import { readdirSync, readFileSync } from 'node:fs';
import { join, relative } from 'node:path';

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

/** A text file: no NUL byte (an image, an archive, a `.pages` bundle holds one). */
export function isText(bytes: Uint8Array): boolean {
	return !bytes.includes(0);
}

/** A text of the corpus: its repo-relative page and its content. */
export interface OperatorText {
	page: string;
	text: string;
}

/** The text files among `paths` (binary ones dropped ONCE, here), repo-relative, sorted. */
function textsOf(paths: readonly string[]): OperatorText[] {
	return paths
		.map((path) => ({ path, bytes: readFileSync(path) }))
		.filter(({ bytes }) => isText(bytes))
		.map(({ path, bytes }) => ({ page: relative(REPO_ROOT, path), text: bytes.toString('utf8') }))
		.sort((a, b) => a.page.localeCompare(b.page));
}

/**
 * The operator corpus: every text file of the manual (`docs/**`, the generated
 * changelog excepted), every shipped deploy file (`deploy/**`), and the two
 * engineering pages that tell an operator what to run as root
 * (engineering/PRODUCTION.md, engineering/TRIPWIRES.md), and every page a publication
 * package ships (`publication/**` `.md`: its README is what an operator deploying that
 * package alone reads — RDA-556), with every file under its deploy/: rendered fragments and
 * units an operator copies from (RDA-1571).
 */
export function operatorTexts(): OperatorText[] {
	return textsOf([
		...filesUnder(join(REPO_ROOT, 'docs'), notChangeLog),
		...filesUnder(join(REPO_ROOT, 'deploy'), () => true),
		join(REPO_ROOT, 'engineering/PRODUCTION.md'),
		join(REPO_ROOT, 'engineering/TRIPWIRES.md'),
		...publicationFiles(
			(path) => path.endsWith('.md') || (path.includes('/deploy/') && !path.endsWith('.sh')),
		),
	]);
}

/** The files the publication packages ship that `keep` takes (absolute path): no test, no dependency. */
function publicationFiles(keep: (path: string) => boolean): string[] {
	return filesUnder(join(REPO_ROOT, 'publication'), () => true).filter(
		(path) => !/\/(?:tests|vendor|\.test-tmp)\//.test(path) && keep(path),
	);
}

/** The engine's source trees that may EMIT a `sudo` line to an operator. */
const EMITTER_ROOTS = ['src', 'scripts', 'tools', 'client/dedalo/core'];
/** A `sudo ` at a command position: line start, whitespace, a quote, a paren, a backtick, or a control operator (`|` `;` `&`). */
const SUDO_AT = /(?:^|[\s`'"(|;&])sudo\s/;

/**
 * Every `.ts` / `.js` / `.sh` under the emitter roots, and of the publication packages (whose
 * provisioners print and render commands too: RDA-1571), whose text holds a `sudo `, absolute, sorted.
 */
export function sudoEmitterFiles(): string[] {
	const code = (path: string) => /\.(ts|js|sh)$/.test(path);
	return [
		...EMITTER_ROOTS.flatMap((root) => filesUnder(join(REPO_ROOT, root), code)),
		...publicationFiles(code),
	]
		.filter((path) => SUDO_AT.test(readFileSync(path, 'utf8')))
		.sort();
}

/**
 * The installer-spelling census corpus (RCD-04 ninth review, root A): every `.ts` /
 * `.js` under the emitter roots — a string literal of any of them may spell the
 * installer's command — absolute, sorted. The gate parses each one; it is the census.
 */
export function emitterSourceFiles(): string[] {
	return EMITTER_ROOTS.flatMap((root) =>
		filesUnder(join(REPO_ROOT, root), (name) => /\.(ts|js)$/.test(name)),
	).sort();
}

/**
 * The label catalogs (tenth review #6): the UI strings the client prints through
 * get_label — the master catalog, every language catalog, every tool's register.json
 * — absolute, sorted. Their string values are operator text too.
 */
export function labelCatalogFiles(): string[] {
	const labels = join(REPO_ROOT, 'src/core/labels');
	return [
		join(labels, 'master.json'),
		...filesUnder(join(labels, 'catalog'), (name) => /^lg-[a-z]+\.json$/.test(name)),
		...filesUnder(join(REPO_ROOT, 'tools'), (name) => name === 'register.json'),
	].sort();
}

/** The bootstrap itself (repo root `install.sh`): its own lines print to the operator too. */
export function installerShellText(): OperatorText {
	return { page: 'install.sh', text: readFileSync(join(REPO_ROOT, 'install.sh'), 'utf8') };
}
