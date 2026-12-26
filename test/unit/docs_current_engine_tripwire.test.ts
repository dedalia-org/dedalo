/**
 * DOCS CURRENT-ENGINE tripwire (DEC-12: every documented invariant has one).
 *
 * NOTE THE FILE NAME. This gate forbids a string, so it may not be NAMED with that
 * string — or the style guide could not cite its own enforcer without failing it. (It
 * was born as `docs_php_purge_tripwire.test.ts` and promptly flunked itself.)
 *
 * `docs/` is the PRODUCT MANUAL — the thing a new project reads to install and operate
 * Dédalo. The PHP engine is retired dead code, so the manual's law is:
 *
 *   PHP may appear ONLY as the thing you are migrating FROM (what changed, how to
 *   upgrade) or as HISTORY. It may NEVER appear as documentation of how the current
 *   system works.
 *
 * Before the 2026-07-12 sweep, 194 of 234 pages violated that: `docs/install/index.md`
 * was still a PHP install guide (and was the FIRST link in the "System administrator —
 * install" reading path, so a new project literally installed PHP by following the
 * docs), and `docs/core/**` explained TS by comparing it to PHP classes the reader has
 * never heard of. Prose rots back the moment nobody is watching, hence this gate.
 *
 * THE ASSERTIONS:
 *   1. no `php` anywhere in docs/, outside the reason-stamped allowlist
 *   2. no `rewrite/` path token — rewrite/ is GITIGNORED, so every such link is dead on
 *      a clone (and AGENTS.md forbids anything reading a path under it)
 *   3. every internal link resolves to a real file INSIDE docs/ — the in-repo mirror of
 *      `mkdocs build --strict`, which fails on links escaping docs_dir. Failing here
 *      costs 200 ms instead of a Python CI job, and stops the `../../engineering/X.md`
 *      trap at the door (engineering/ deliberately KEEPS its PHP references, so a link
 *      from the manual into it would re-import PHP through the back door).
 *   4. the allowlist is EXACTLY the files below — set equality, so nobody can quietly
 *      add an entry instead of doing the work.
 *   5. a repo path in code font exists; an intended absence is an exact, reasoned row of
 *      NAMED_FILES_ABSENT.
 *   6. every relative link in a TRACKED ROOT-LEVEL markdown file (README.md, SECURITY.md,
 *      AGENTS.md…) resolves to a real repo path (P3-26: README linked the settings
 *      reference at a path it had left). Root files are read on the git host, not built by
 *      mkdocs, so a link may name any repo path; fragments are not judged — the host's
 *      slugger is not mkdocs's (HONEST LIMIT).
 *
 * WHY A RAW SUBSTRING, NOT `\bphp\b`: no English word contains the letters p-h-p, so the
 * raw substring is false-positive-free — while the word-boundary form would sail past
 * `phpMyAdmin`, `php-fpm` and `index.php5`.
 *
 * THE CORPUS IS WHAT SHIPS (2026-12-02): the scanned tree is the manual the build serves —
 * every file under `docs/` minus mkdocs.yml's `exclude_docs` globs, read through the ONE
 * implementation of that rule (`scripts/lib/docs_paths.ts`, the same one the publisher uses).
 * `docs/superpowers/` is a gitignored scratch folder for internal design specs and is
 * excluded there because it is NOT part of the manual; reading it made this gate refuse to
 * publish over a file no reader can reach — green on a clone, red on the machine that keeps
 * the scratch folder, which is the shape of a gate people delete.
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, lstatSync, readFileSync } from 'node:fs';
import { dirname, join, posix, relative, resolve } from 'node:path';
import { Glob } from 'bun';
import { excludedDocsPatterns, isExcluded } from '../../scripts/lib/docs_paths.ts';
import { trackedPaths } from '../../scripts/lib/shell_corpus.ts';

const REPO_ROOT = join(import.meta.dir, '..', '..');
const DOCS_DIR = join(REPO_ROOT, 'docs');

/** The build's own exclusion rule — a path in `exclude_docs` is never built nor published. */
const EXCLUDED_DOCS = excludedDocsPatterns(readFileSync(join(REPO_ROOT, 'mkdocs.yml'), 'utf8'));

/**
 * The ONLY pages that may name PHP, each because PHP is its SUBJECT or its INPUT — never
 * because it explains how Dédalo works today. Set-equality-asserted (assertion 4): adding
 * a file here is a deliberate, reviewable act, not a way to dodge the sweep.
 */
const PHP_ALLOWLIST: Record<string, string> = {
	// The why-we-rewrote narrative. PHP is the thing the story is ABOUT.
	'docs/rewrite.md': 'the rewrite narrative — PHP is its subject',

	// PHP as MIGRATION INPUT, not instruction: the v6→v7 manual points `dedalo:migrate-config`
	// at a directory of v6 config.php / config_db.php files full of define()s, and deploys a
	// widget into the old engine's tree. A migration page that cannot name the file you point
	// the tool at is a broken tool. (2026-08-07: one process ⇒ one page — the former
	// docs/administration/configuration/migrating_from_v6.md is now Phase C of the install manual, and redirected.)
	'docs/install/migrating_from_v6.md': 'PHP is the input artifact of the v6→v7 migration',
	'docs/whats_changed_v7.md': "the v6→v7 table's left column IS the v6 PHP setting",

	// The v1 Publication API is a SUPPORTED retro-compatible surface for public websites
	// built against v6 — not dead code. Quarantined behind an explicit "Legacy" heading
	// so a new integrator is steered to v2, but its operators keep their reference.
	'docs/diffusion/publication_api/publication_api.md':
		'legacy v1 publication API (supported, quarantined)',
	'docs/diffusion/publication_api/server_config_api.md':
		'legacy v1 publication API (supported, quarantined)',
	'docs/diffusion/publication_api/public_api_configuration.md':
		'legacy v1 publication API (supported, quarantined)',
	// The publication host INSTALLS that supported v1 API: its declaration has a `php_bin` field
	// (the v1 syntax check's runtime) the operator must type, and choosing it well (the
	// version-named file, not the alternatives link) is the instruction. Unnamed, the page hid it.
	// Split into a page set (clarity plan P3, 2026-11-29): every page that installs, checks or
	// troubleshoots the v1 API names its PHP-FPM pool, its PHP CLI or php_bin.
	'docs/install/publication_host.md':
		'hub: says a v2-only host has no PHP-FPM pool and no PHP runtime (the supported v1 API)',
	'docs/install/publication_host_concepts.md':
		"the v1 API's own account and PHP-FPM pool, the home directory that pool must traverse",
	'docs/install/publication_host_init.md':
		'what init looks at for the supported v1 API: the PHP-FPM installs, php_bin, its config file',
	'docs/install/publication_host_manual.md':
		'installs the supported v1 publication API — its php_bin declaration field must be named',
	'docs/install/publication_host_one_machine.md':
		"the read-only account: the supported v1 API's PHP database driver reads localhost as the socket",
	'docs/install/publication_host_operations.md':
		'a new host from the panel: the PHP-FPM install of the supported v1 API is a host-side fact',
	'docs/install/publication_host_rhel.md':
		"EL's PHP-FPM packages, sockets and SELinux labels for the supported v1 API",
	'docs/install/publication_host_troubleshooting.md':
		'init items and refusals of the supported v1 API: PHP-FPM, PHP CLI, php_bin',

	// NOT about the engine at all: `matomo.php` is the analytics vendor's own tracker
	// endpoint (a third-party URL, not a Dédalo path). Renaming it breaks analytics, and
	// no reader learns anything about Dédalo's engine from it.
	'docs/additional_javascript.js':
		"matomo.php is the analytics vendor's endpoint, not a Dédalo path",
};

/**
 * Text files the docs BUILD ships. Not just .md — the CSS/JS/YAML go out too, and so do
 * the SVG diagrams: four architecture diagrams labelled the work server "PHP" right next
 * to "PostgreSQL", so a reader who never read a word of prose still learned PHP existed.
 * Prose-only scanning would have missed them entirely.
 *
 * "Ships" is literal: `exclude_docs` is subtracted in {@link docsTextFiles}, so a scratch
 * folder the build skips is not scanned — see the header.
 */
const DOCS_TEXT_GLOB = '**/*.{md,css,js,yaml,yml,svg}';

/**
 * Strip base64 payloads before scanning. An SVG may embed a raster image as a data: URI,
 * and arbitrary base64 contains the letters p-h-p often enough to false-positive on every
 * diagram in the tree. We want the diagram's TEXT, not its pixels.
 */
const BASE64_BLOB = /base64,[A-Za-z0-9+/=\s]+/g;

/** No English word contains "php". A raw substring beats \bphp\b, which misses php-fpm. */
const PHP_SUBSTRING = /php/i;

/** The PATH token only. The WORD "rewrite" is fine (docs/rewrite.md is a legitimate page). */
const REWRITE_PATH_TOKEN = /rewrite\//;

/** Markdown inline links: [text](target). Enough for the link graph the docs actually use. */
const MD_LINK = /\[[^\]]*\]\(([^)]+)\)/g;

/**
 * Blank out fenced code blocks and inline code spans before scanning for links.
 * Without this the gate "finds" the ILLUSTRATIVE links inside examples — the page that
 * documents Markdown export (`docs/diffusion/diffusion_markdown.md`) shows sample output
 * containing `[label](rsc167_88.md)`, which is a fixture, not a link to a doc that must
 * exist. Replacing with spaces (not '') keeps every line number intact for the report.
 */
function stripCode(text: string): string {
	const blank = (m: string) => m.replace(/[^\n]/g, ' ');
	return text
		.replace(/^```[\s\S]*?^```/gm, blank) // fenced blocks
		.replace(/`[^`\n]*`/g, blank); // inline spans
}

/**
 * The heading id mkdocs emits — Python-Markdown's toc `slugify`: the rendered text (code
 * spans keep their text, links their label, tags and emphasis marks go), NFKD-folded to
 * ASCII, `[^\w\s-]` dropped, lower-cased, runs of `-`/space collapsed to one `-`.
 */
function mkdocsSlug(heading: string): string {
	const rendered = heading
		.replace(/`([^`]*)`/g, '$1')
		.replace(/\[([^\]]*)\]\([^)]*\)/g, '$1')
		.replace(/<[^>]+>/g, '')
		// emphasis marks only: `*`/`**` anywhere, `_`/`__` at word edges (Python-Markdown's
		// smart emphasis leaves an intraword underscore — `dd_rag_api` — alone)
		.replace(/(\*\*|\*)(?=\S)([^*]+?)\1/g, '$2')
		.replace(/(?<![\w])(__|_)(?=\S)([^_]+?)\1(?![\w])/g, '$2');
	return rendered
		.normalize('NFKD')
		.replace(/[^\p{ASCII}]/gu, '')
		.replace(/[^\w\s-]/g, '')
		.trim()
		.toLowerCase()
		.replace(/[-\s]+/g, '-');
}

/**
 * Every id a page's HTML carries: a heading's explicit attr_list id (`{#x}` — mkdocs then
 * emits ONLY that id), else its slug with toc's `_1`, `_2` suffix for repeats; plus raw
 * `<a id|name>` and attr_list ids on other blocks. Fenced code is not markdown.
 */
function headingAnchors(markdown: string): Set<string> {
	const ids = new Set<string>();
	const text = markdown.replace(/^```[\s\S]*?^```/gm, '');
	for (const line of text.split('\n')) {
		for (const a of line.matchAll(/<a\s+(?:id|name)="([^"]+)"/g)) ids.add(a[1] ?? '');
		const heading = /^(#{1,6})\s+(.*?)\s*#*\s*$/.exec(line);
		if (heading === null) {
			for (const attr of line.matchAll(/\{:?[^}]*#([\w-]+)[^}]*\}/g)) ids.add(attr[1] ?? '');
			continue;
		}
		const body = heading[2] ?? '';
		const attrList = /\s*\{:?([^}]*)\}\s*$/.exec(body);
		const explicit = attrList === null ? null : /#([\w-]+)/.exec(attrList[1] ?? '');
		if (explicit !== null) {
			ids.add(explicit[1] ?? '');
			continue;
		}
		const base = mkdocsSlug(attrList === null ? body : body.slice(0, attrList.index));
		let id = base;
		for (let n = 1; ids.has(id); n++) id = `${base}_${n}`;
		ids.add(id);
	}
	return ids;
}

const ANCHOR_CACHE = new Map<string, Set<string>>();
function pageAnchors(path: string): Set<string> {
	let ids = ANCHOR_CACHE.get(path);
	if (ids === undefined) {
		ids = headingAnchors(readFileSync(path, 'utf8'));
		ANCHOR_CACHE.set(path, ids);
	}
	return ids;
}

function docsTextFiles(): string[] {
	const glob = new Glob(DOCS_TEXT_GLOB);
	return [...glob.scanSync({ cwd: DOCS_DIR })]
		.filter((file) => !isExcluded(file, EXCLUDED_DOCS))
		.sort();
}

/** `file` is docs-relative; returns the offending lines as "path:line: text". */
function hits(file: string, pattern: RegExp): string[] {
	const raw = readFileSync(join(DOCS_DIR, file), 'utf8');
	// Blank the base64 (keep line count) so an embedded image cannot fake a hit.
	const text = raw.replace(BASE64_BLOB, (m) => m.replace(/[^\n]/g, ' '));
	const out: string[] = [];
	text.split('\n').forEach((line, i) => {
		if (pattern.test(line)) out.push(`docs/${file}:${i + 1}: ${line.trim().slice(0, 120)}`);
	});
	return out;
}

/**
 * Anti-vacuity floor for the anchor leg: it resolved 1886 fragment links when it landed
 * (2026-12-11). The floor sits well below that so ordinary doc edits never trip it — it
 * exists to catch the WALK going blind (0, or a collapse), not to pin the corpus size.
 */
const RESOLVED_FRAGMENT_FLOOR = 1500;

/**
 * Dead anchors in a page another workstream holds open (Phase C, 2026-12-11). Each is that
 * owner's one-line fix; SHRINK-ONLY — the leg reds when an entry stops being dead.
 */
const KNOWN_DEAD_ANCHORS: ReadonlyMap<string, string> = new Map([]);

const WHY_ANCHORS_RESOLVE =
	'A #fragment must be an id the BUILT page has. mkdocs slugs a heading its own way (no `--`, accents folded: `#what-is-dedalo`, not `#what-is-dédalo`), an explicit `{#id}` replaces the slug, and a repeated heading gets `_1`. Point the link at the heading as mkdocs names it, or give the heading an explicit `{#id}`.';

/** What a maintainer needs to be told when one of these fires. */
const WHY_NO_PHP =
	'The product manual documents the CURRENT engine; PHP is retired. Rewrite the statement so it stands on its own — the design is never justified against a system the reader has never heard of. If a page genuinely documents migrating FROM PHP, add it to PHP_ALLOWLIST with a reason.';
const WHY_NO_REWRITE_PATH =
	'rewrite/ is INTERNAL PROCESS and gitignored — it is not on a clone, so these links are dead for every reader. The port is done; a manual reader has no business in an internal ledger. Delete the pointer, or inline the fact it carried.';
const WHY_LINKS_RESOLVE =
	'Broken or escaping links fail `mkdocs build --strict`. Repo paths outside docs/ (engineering/, src/, scripts/) must be named in `code font` as PLAIN TEXT, never linked — engineering/ deliberately keeps its PHP references, so linking the manual into it would re-import PHP through the back door.';

const WHY_ROOT_LINKS_RESOLVE =
	'A root-level markdown file (README.md, SECURITY.md, AGENTS.md…) is the first thing a reader of the repository opens, on the git host. A relative link in it must name a path the repository holds — fix the target, never this gate.';

/** Root-level markdown files the repository tracks (a symlink is its target's alias, read once). */
function rootMarkdownFiles(): string[] {
	return trackedPaths(REPO_ROOT)
		.filter((path) => !path.includes('/') && path.endsWith('.md'))
		.filter(
			(path) =>
				existsSync(join(REPO_ROOT, path)) && !lstatSync(join(REPO_ROOT, path)).isSymbolicLink(),
		)
		.sort();
}

/**
 * Does a root-relative link path name something the repository TRACKS — a tracked file, or a
 * directory holding one? Not the disk: a gitignored or local-only target exists here and on
 * no clone. A path that leaves the repository (`../x`, `/x`) names nothing in it.
 */
function trackedTarget(tracked: ReadonlySet<string>, path: string): boolean {
	if (path.startsWith('/')) return false;
	const normalized = posix.normalize(path).replace(/\/+$/, '');
	if (normalized === '.' || normalized === '..' || normalized.startsWith('../')) return false;
	if (tracked.has(normalized)) return true;
	const prefix = `${normalized}/`;
	for (const file of tracked) if (file.startsWith(prefix)) return true;
	return false;
}

/**
 * The relative links of one root-level markdown text: `{ raw, ok }` per link, `ok` when the
 * path part names something `exists` accepts (a malformed `%` escape names nothing).
 * Schemes, pure anchors and template variables are not links into the repository; code is
 * blanked first (stripCode), like the docs legs.
 */
function rootLinks(
	text: string,
	exists: (path: string) => boolean,
): { raw: string; ok: boolean }[] {
	const links: { raw: string; ok: boolean }[] = [];
	for (const match of stripCode(text).matchAll(MD_LINK)) {
		const raw = (match[1] ?? '').trim().split(/\s+/)[0] ?? '';
		if (raw === '' || /^([a-z][a-z0-9+.-]*:|#|\{)/i.test(raw)) continue;
		const encoded = raw.split('#')[0] ?? '';
		if (encoded === '') continue;
		let path: string;
		try {
			path = decodeURIComponent(encoded);
		} catch {
			links.push({ raw, ok: false });
			continue;
		}
		links.push({ raw, ok: exists(path) });
	}
	return links;
}

/** Root links must keep resolving: README alone holds over this many (anti-vacuity). */
const ROOT_LINK_FLOOR = 10;

/**
 * RCX-218: the REMOVED API envelope (`result` / `msg` / `errors`, HTTP 200 + `result:false`)
 * may not be taught in docs/. Envelope v2 (engineering/ERRORS_SPEC.md §3) is
 * `{ok, request_id, data | error:{code,…}}`, `ok:false` ⇒ a non-2xx status, and `result` is a
 * FORBIDDEN top-level key — a tool author copying `api_response.result` reads undefined forever.
 * Scanned in prose AND code: a sample is exactly what a reader copies. Excluded: the generated
 * change_log.md (history), and the LEGITIMATE `result` keys below — a payload whose own field is
 * named `result` (inside `data`, or a non-envelope endpoint), each a file + the exact line text,
 * reason-stamped, and held live (a stale entry is red).
 */
const LEGACY_ENVELOPE_PATTERNS: readonly RegExp[] = [
	/\b(?:api_)?response\??\.result\b/, // reading the removed compat mirror
	/["']?\bresult["']?\s*:\s*(?:false|true)\b/, // result:false / "result": true
	/\{\s*["']?result["']?\s*:/, // an envelope sample opening with result
	// RCY-327 — the spellings the 2026-12 sweep found that the three above missed:
	// `{ result, msg, errors }` — the shorthand with no colon. A sentence that LABELS it
	// v1 (`the v1 \`{ result, msg, errors }\` shape was removed…`, the history line every
	// api/classes page carries) names the removed shape to say it is gone, so it passes.
	/(?<!\bv1 `)\{\s*result\s*,\s*msg\b/,
	/\bpermissions_denied\b/, // the v1 refusal token (v2: 403 perm.denied)
	// RCZ-217 — the v1 failure channel as a CLASS, not two of its codes: an `errors` array of
	// message strings (v2: error.code, or a coded entry in `notices`), and prose that says a
	// failure reaches the caller "as `errors`". A payload whose OWN field is `errors` goes in
	// LEGACY_ENVELOPE_ALLOWED with a reason.
	/\berrors["']?\s*:\s*\[\s*['"]/,
	/\bas\s+`errors\b/,
	/\brender_server_response_error\b/, // the deleted v1 client renderer (v2: render_api_error.js)
	// RCY-410 — a fenced-JSON sample whose `"result":` key sits on its OWN line (the
	// pretty-printed envelope: `{` on one line, `"result": [` on the next). The opening-brace
	// pattern above only sees the one-line form, so a multi-line v1 body passed.
	/^\s*"result"\s*:/,
	// RCY-337 — reading the v1 `result` payload's context (`result.context`): v2 is the
	// envelope's `data` (`response_data(api_response).context`). A property of another
	// value (`environment.result…`) is not the envelope, hence the look-behind.
	/(?<![\w.])result\.context\b/,
	// RCZ-234 — ANY key read off the removed top-level `result` (`result->created_section_id`,
	// `result.created_section_id`): v2 payload keys live in `data`. Same look-behind; a local
	// variable that happens to be named `result` goes in LEGACY_ENVELOPE_ALLOWED with a reason.
	/(?<![\w.])result(?:->|\.)\w+/,
];
const LEGACY_ENVELOPE_EXCLUDED_FILES: ReadonlySet<string> = new Set(['change_log.md']);
const LEGACY_ENVELOPE_ALLOWED: readonly { file: string; line: string; reason: string }[] = [
	{
		file: 'docs/install/production.md',
		line: '{"result":"ok","entity":"<entity>"',
		reason:
			'/health is a probe body of its own (src/core/api/health_payload.ts buildHealthPayload), not the API envelope: its `result` is the liveness verdict',
	},
	{
		file: 'docs/development/runtime_and_workers.md',
		line: "returns `{ result: 'ok', entity, version, db, install_digest, request_id }`",
		reason:
			'the /health probe body (src/core/api/health_payload.ts), not the API envelope: its `result` is the liveness verdict',
	},
	{
		file: 'docs/core/areas/area_thesaurus.md',
		line: '"ts_search": { "result": [], "found": [], "total": 0 }',
		reason:
			'ts_search is a payload FIELD whose own key is `result` (src/core/ts_object/search.ts returns {result, found, total}), inside data',
	},
	{
		file: 'docs/core/areas/area_thesaurus.md',
		line: 'It returns a `SearchThesaurusResult` object, `{ result, msg, errors, total, found,',
		reason:
			'SearchThesaurusResult is the in-payload ts_search object (src/core/ts_object/search.ts), carried inside `data` — not the API envelope',
	},
	{
		file: 'docs/diffusion/publication_api/v2/migration_from_v1.md',
		line: 'v1 returned bare arrays/objects (or `{result, msg, total, debug}` for a `count` request)',
		reason:
			'describes the standalone publication API v1 (its own frozen wire) on the page about migrating off it — not the engine envelope',
	},
	{
		file: 'docs/api/classes/dd_diffusion_api.md',
		line: 'data: { result: <plan|null>, errors, warnings, degradations }',
		reason:
			"the compile report's own `result` field (the plan), INSIDE `data` of an ok:true envelope — not the removed top-level key",
	},
	{
		file: 'docs/api/classes/dd_diffusion_api.md',
		line: '`errors: ["process_id is required"]` — not a JSON refusal, because the caller is already reading a stream',
		reason:
			'an SSE progress FRAME (its own `errors` field, src/diffusion/api/actions.ts), not the request envelope — the caller is already reading a stream',
	},
	{
		file: 'docs/development/tools/reference/tool_ontology.md',
		line: 'data:{ summary:"… Partial success", errors:["Failed to process dd_ontology record …"]',
		reason:
			"the ontology tool's partial-success report: its OWN `errors` field INSIDE `data` of an ok:true envelope — not the removed top-level failure channel",
	},
	{
		file: 'docs/api/sqo.md',
		line: 'K{{"result ::',
		reason: 'a mermaid node label naming the search result rows, not an API body',
	},
	{
		file: 'docs/diffusion/publication_api/publication_api.md',
		line: '"result"  : false,',
		reason:
			"the standalone publication API v1 (a separate public server with its own frozen response shape), not the engine's API envelope",
	},
	// The same page's pretty-printed v1 bodies (RCY-410 multi-line pattern): every one is a
	// publication API v1 response, never the engine envelope.
	{
		file: 'docs/diffusion/publication_api/publication_api.md',
		line: '"result":  [',
		reason:
			"a pretty-printed publication API v1 response (its own frozen wire on a separate public server), not the engine's API envelope",
	},
	{
		file: 'docs/diffusion/publication_api/publication_api.md',
		line: '"result": [',
		reason:
			"a pretty-printed publication API v1 response (its own frozen wire on a separate public server), not the engine's API envelope",
	},
	{
		file: 'docs/diffusion/publication_api/publication_api.md',
		line: '"result": {',
		reason:
			"a pretty-printed publication API v1 response (its own frozen wire on a separate public server), not the engine's API envelope",
	},
	{
		file: 'docs/development/tools/reference/tool_lang.md',
		line: "the call resolves `{result: true, msg: 'OK. Translation saved with warnings'",
		reason:
			"the browser translation engine's LOCAL Promise value (tools/tool_lang/js/browser_translation.js) — no server round-trip, not a wire envelope",
	},
	{
		file: 'docs/development/tools/reference/tool_lang_multi.md',
		line: 'the driver resolved `{result: true, warnings}`',
		reason:
			"the browser translation driver's LOCAL Promise value (tools/tool_lang/js/browser_translation.js run_browser_translation), not a wire envelope",
	},
	{
		file: 'docs/api/classes/dd_component_info.md',
		line: 'a failure is no longer an HTTP-200 body with `result: false`',
		reason:
			'names the REMOVED shape to say it is gone (history sentence beside the v2 envelope it replaced)',
	},
	{
		file: 'docs/api/classes/dd_ts_api.md',
		line: 'a failure is no longer an HTTP-200 body with `result: false`',
		reason:
			'names the REMOVED shape to say it is gone (history sentence beside the v2 envelope it replaced)',
	},
	{
		file: 'docs/api/rqo.md',
		line: 'the previous `result:false` / `msg` /',
		reason:
			'names the REMOVED mirror to say it was removed on 2026-08-16, right after the v2 failure shape',
	},
	{
		file: 'docs/core/sections/section_list.md',
		line: "// result.data[0] → the 'sections' envelope with entries[]",
		reason:
			"`result` is the sample's LOCAL variable holding readSection's in-process answer {context, data} — no wire envelope",
	},
	{
		file: 'docs/core/sections/sections.md',
		line: "// result.data[0] → { typo: 'sections'",
		reason:
			"`result` is the sample's LOCAL variable holding readSection's in-process answer {context, data} — no wire envelope",
	},
	{
		file: 'docs/core/sections/sections.md',
		line: '// result.data[1…] → one item per resolved component ddo',
		reason:
			"`result` is the sample's LOCAL variable holding readSection's in-process answer {context, data} — no wire envelope",
	},
	{
		file: 'docs/development/errors_cookbook.md',
		line: '| Reading `api_response.result` / `.msg` on the client |',
		reason:
			'an anti-pattern table row: names the removed read as the thing NOT to do, with the gate that refuses it',
	},
];
const WHY_NO_LEGACY_ENVELOPE =
	'The `result`/`msg`/`errors` envelope was removed (engineering/ERRORS_SPEC.md §3): a body is {ok, request_id, data} or {ok:false, request_id, error:{code,…}} with a non-2xx status, and `result` is a forbidden top-level key. Client code reads response_data(api_response) / request_failed(api_response) / api_response.error.code (client/dedalo/core/common/js/api_error.js). Rewrite the sample; a payload whose OWN field is named `result` goes in LEGACY_ENVELOPE_ALLOWED with a reason.';

/** The 0-based indexes of the lines of `text` a legacy-envelope pattern matches (line by line). */
function legacyEnvelopeLines(text: string): number[] {
	const out: number[] = [];
	text.split('\n').forEach((line, i) => {
		if (LEGACY_ENVELOPE_PATTERNS.some((pattern) => pattern.test(line))) out.push(i);
	});
	return out;
}

function legacyEnvelopeHits(file: string): string[] {
	const lines = readFileSync(join(DOCS_DIR, file), 'utf8').split('\n');
	const out: string[] = [];
	lines.forEach((line, i) => {
		if (legacyEnvelopeLines(line).length === 0) return;
		const allowed = LEGACY_ENVELOPE_ALLOWED.some(
			(entry) => entry.file === `docs/${file}` && line.includes(entry.line),
		);
		if (!allowed) out.push(`docs/${file}:${i + 1}: ${line.trim().slice(0, 140)}`);
	});
	return out;
}

/** A repo file in code font: `src/…/x.ts`, with or without a `:line` after it. */
const NAMED_FILE =
	/`((?:test|src|scripts|client|tools|deploy|engineering|install|ci)\/[A-Za-z0-9_/.-]+\.(?:ts|js|json|md|sh|less|css|yml|service|gz))\b/g;
function namedRepoFiles(text: string): string[] {
	return [...text.matchAll(NAMED_FILE)].map((match) => match[1] as string);
}
/** Where a page's path may start: the repo, or the package or module the page is about. */
const NAMED_FILE_ROOTS = [
	'',
	'client/dedalo',
	'src/core/media',
	'publication/site_builder',
	'publication/site_builder/templates/basic',
	'publication/host_agent',
	'publication/server_api/v2',
];
const TUTORIAL = 'a file the reader creates by following the page';
const PATTERN = 'a name pattern, not a file';
/** Named, and rightly absent. EXACT: a row no page needs is red. */
const NAMED_FILES_ABSENT: Readonly<Record<string, string>> = {
	'src/core/components/component_info/widgets/oh/word_count.ts': TUTORIAL,
	'src/core/components/component_phone/descriptor.ts': TUTORIAL,
	'client/dedalo/core/component_phone/css/component_phone.less': TUTORIAL,
	'src/core/components/component_qid/descriptor.ts': TUTORIAL,
	'client/dedalo/core/area_numisdata/js/area_numisdata.js': TUTORIAL,
	'src/core/components/component_X/descriptor.ts': PATTERN,
	'src/core/components/component_xxx/descriptor.ts': PATTERN,
	'src/core/section/section_list.ts': 'the page says there is no such module',
	'install/db/dd_ontology_recovery.sql.gz': 'a legacy location of an installation’s own file',
	'client/dedalo/core/common/js/utils/lzstring.js': 'history: where the copy lived before vendor/',
};

/** Client events whose name is not a literal at the publish: heading → the literal, and its file. */
const COMPUTED_EVENTS: Readonly<Record<string, { literal: string; file: string }>> = {
	editor_tag_: {
		literal: "'editor_tag_'",
		file: 'client/dedalo/core/component_text_area/js/component_text_area.js',
	},
	link_terms_: {
		literal: "'link_terms_'",
		file: 'client/dedalo/core/area_thesaurus/js/thesaurus_picker.js',
	},
	login_failed: { literal: "'login_failed'", file: 'client/dedalo/core/login/js/login.js' },
	login_successful: {
		literal: "'login_successful'",
		file: 'client/dedalo/core/login/js/login.js',
	},
};

function withoutComments(source: string): string {
	return source
		.replace(/\/\*[\s\S]*?\*\//g, '')
		.replace(/^[ \t]*\/\/.*$/gm, '')
		.replace(/[ \t]\/\/[ \t].*$/gm, '');
}

/** The literal names (or name prefixes) a client source publishes. */
function publishedEvents(source: string): string[] {
	return [...withoutComments(source).matchAll(/\bpublish\(\s*['`](\w+)/g)].map(
		(match) => match[1] as string,
	);
}

/** Headings that name no published event, and published events with no heading. */
function eventDrift(page: string, published: ReadonlySet<string>): string[] {
	// `key_up_esc` + '_' + id is the page's `key_up_esc`: the joint is not the name
	const bare = (name: string) => name.replace(/_$/, '');
	const active = page.slice(page.indexOf('\n## Active events'));
	const headings = [...active.matchAll(/^### (\S+)$/gm)].map((match) => match[1] as string);
	const documented = new Set(headings.map(bare));
	const live = new Set([...published, ...Object.keys(COMPUTED_EVENTS)].map(bare));
	return [
		...headings.filter((name) => !live.has(bare(name))).map((name) => `dead: ${name}`),
		...[...live].filter((name) => !documented.has(name)).map((name) => `undocumented: ${name}`),
	].sort();
}

describe('docs current-engine tripwire', () => {
	test('the corpus is the SHIPPED manual — exclude_docs is subtracted, and cannot swallow it', () => {
		// Anti-vacuity for the subtraction itself: a pattern that matched the manual would
		// make every assertion below pass by seeing nothing.
		expect(
			EXCLUDED_DOCS.length,
			'exclude_docs is empty — has the block moved shape?',
		).toBeGreaterThan(0);
		expect(
			isExcluded('superpowers/specs/x.md', EXCLUDED_DOCS),
			'the gitignored scratch folder must be out',
		).toBe(true);
		const files = docsTextFiles();
		expect(files.length, 'the scanned corpus shrank to nothing').toBeGreaterThan(300);
		expect(files).toContain('index.md');
	});

	test('no PHP reference in docs/, outside the reason-stamped allowlist', () => {
		const offenders: string[] = [];
		for (const file of docsTextFiles()) {
			if (PHP_ALLOWLIST[`docs/${file}`] !== undefined) continue;
			offenders.push(...hits(file, PHP_SUBSTRING));
		}
		expect(offenders, `${WHY_NO_PHP}\n${offenders.join('\n')}`).toEqual([]);
	});

	// RDA-1008: the page listed channels nobody publishes any more; a subscriber copied from
	// it never runs and nothing says so.
	test('docs/core/events.md lists exactly the events the client publishes', () => {
		const sources = trackedPaths(REPO_ROOT).filter(
			(path) =>
				/^(client\/dedalo\/core|tools)\/.*\.js$/.test(path) &&
				!path.includes('/lib/') &&
				existsSync(join(REPO_ROOT, path)),
		);
		const published = new Set(
			sources.flatMap((path) => publishedEvents(readFileSync(join(REPO_ROOT, path), 'utf8'))),
		);
		expect(published.size).toBeGreaterThan(60); // anti-vacuity
		for (const [name, { literal, file }] of Object.entries(COMPUTED_EVENTS)) {
			expect(withoutComments(readFileSync(join(REPO_ROOT, file), 'utf8')), name).toContain(literal);
		}
		const page = readFileSync(join(DOCS_DIR, 'core/events.md'), 'utf8');
		expect(eventDrift(page, published)).toEqual([]);

		// self-test: both directions, and a publish in a comment is no publish
		const planted = new Set([...published, 'zz_new_event']);
		planted.delete('window_blur_');
		expect(eventDrift(page, planted)).toEqual(['dead: window_blur_', 'undocumented: zz_new_event']);
		expect(publishedEvents("// publish('zz_a')\npublish(\n\t'zz_b_' + id)")).toEqual(['zz_b_']);
	});

	test('no dead `rewrite/` path token in docs/ — rewrite/ is gitignored', () => {
		const offenders: string[] = [];
		for (const file of docsTextFiles()) offenders.push(...hits(file, REWRITE_PATH_TOKEN));
		expect(offenders, `${WHY_NO_REWRITE_PATH}\n${offenders.join('\n')}`).toEqual([]);
	});

	test('every internal link resolves to a real file inside docs/', () => {
		const offenders: string[] = [];
		for (const file of docsTextFiles()) {
			if (!file.endsWith('.md')) continue;
			const text = stripCode(readFileSync(join(DOCS_DIR, file), 'utf8'));
			const fromDir = dirname(join(DOCS_DIR, file));

			for (const match of text.matchAll(MD_LINK)) {
				const raw = (match[1] ?? '').trim().split(/\s+/)[0] ?? ''; // drop an optional "title"
				if (raw === '') continue;
				// Skip: absolute URLs, mailto/other schemes, pure anchors, template vars.
				if (/^([a-z][a-z0-9+.-]*:|#|\/|\{)/i.test(raw)) continue;

				const path = raw.split('#')[0] ?? '';
				if (path === '') continue; // a same-page anchor, e.g. (#section)

				const target = resolve(fromDir, path);
				const inside = !relative(DOCS_DIR, target).startsWith('..');
				if (!inside) {
					offenders.push(
						`docs/${file} → ${raw}  (ESCAPES docs/ — name it in code font, do not link it)`,
					);
					continue;
				}
				if (!existsSync(target)) {
					offenders.push(`docs/${file} → ${raw}  (target does not exist)`);
				}
			}
		}
		expect(offenders, `${WHY_LINKS_RESOLVE}\n${offenders.join('\n')}`).toEqual([]);
	});

	test('every relative link in a root-level markdown file resolves (P3-26)', () => {
		const offenders: string[] = [];
		let resolved = 0;
		const files = rootMarkdownFiles();
		expect(files).toContain('README.md');
		const tracked = new Set(trackedPaths(REPO_ROOT));
		const exists = (path: string) => trackedTarget(tracked, path);
		for (const file of files) {
			const text = readFileSync(join(REPO_ROOT, file), 'utf8');
			for (const link of rootLinks(text, exists)) {
				if (link.ok) resolved++;
				else offenders.push(`${file} → ${link.raw}  (target does not exist)`);
			}
		}
		expect(offenders, `${WHY_ROOT_LINKS_RESOLVE}\n${offenders.join('\n')}`).toEqual([]);
		expect(resolved).toBeGreaterThanOrEqual(ROOT_LINK_FLOOR);
	});

	test('the root-link reader sees a dead link and skips what is not one (controls)', () => {
		const planted = [
			'[gone](docs/config/config.md) and [here](docs/here.md#part) and [dir](engineering/)',
			'[web](https://dedalo.dev/docs/) [mail](mailto:x@y.z) [top](#install) [tpl]({{ url }})',
			'`[in code](nope.md)` and',
			'```',
			'[fenced](also_nope.md)',
			'```',
		].join('\n');
		const known = new Set(['docs/here.md', 'engineering/']);
		expect(rootLinks(planted, (path) => known.has(path))).toEqual([
			{ raw: 'docs/config/config.md', ok: false },
			{ raw: 'docs/here.md#part', ok: true },
			{ raw: 'engineering/', ok: true },
		]);
		expect(rootLinks('[bad](docs/%zz.md)', () => true)).toEqual([
			{ raw: 'docs/%zz.md', ok: false },
		]);
	});

	test('a root link resolves against what the repository TRACKS (controls)', () => {
		const tracked = new Set(['README.md', 'docs/a.md', 'engineering/wire_contract/x.md']);
		expect(trackedTarget(tracked, 'docs/a.md')).toBe(true);
		expect(trackedTarget(tracked, './docs/a.md')).toBe(true);
		expect(trackedTarget(tracked, 'engineering/wire_contract/')).toBe(true);
		expect(trackedTarget(tracked, 'engineering/wire')).toBe(false); // a prefix, not a directory
		expect(trackedTarget(tracked, 'docs/untracked_local.md')).toBe(false); // on disk is not enough
		expect(trackedTarget(tracked, '../outside.md')).toBe(false);
		expect(trackedTarget(tracked, 'docs/../../outside.md')).toBe(false);
		expect(trackedTarget(tracked, '/etc/passwd')).toBe(false);
	});

	test('every #fragment in an internal link names a heading the built site really has', () => {
		// RCY-346 / RCY-360: 170 links pointed at anchors the site does not emit — GitHub-
		// style slugs (`#a--b`, `#dédalo`) or headings since renamed — so a reader landed at
		// the top of a long page instead of the section. The link-resolves leg above checked
		// the FILE only. The slugger below is mkdocs's (Python-Markdown toc), not GitHub's.
		const offenders: string[] = [];
		const stillDead = new Set<string>();
		let resolvedFragments = 0;
		for (const file of docsTextFiles()) {
			if (!file.endsWith('.md') || file === 'change_log.md') continue;
			const fullPath = join(DOCS_DIR, file);
			const text = stripCode(readFileSync(fullPath, 'utf8'));
			for (const match of text.matchAll(MD_LINK)) {
				const raw = (match[1] ?? '').trim().split(/\s+/)[0] ?? '';
				if (!raw.includes('#') || /^([a-z][a-z0-9+.-]*:|\/|\{)/i.test(raw)) continue;
				const [path = '', fragment = ''] = raw.split('#');
				if (fragment === '') continue;
				const target = path === '' ? fullPath : resolve(dirname(fullPath), path);
				if (!target.endsWith('.md') || !existsSync(target)) continue; // the leg above owns that
				if (pageAnchors(target).has(decodeURIComponent(fragment))) {
					resolvedFragments++;
					continue;
				}
				const known = `docs/${file} → ${raw}`;
				if (KNOWN_DEAD_ANCHORS.has(known)) stillDead.add(known);
				else offenders.push(known);
			}
		}
		expect(offenders, `${WHY_ANCHORS_RESOLVE}\n${offenders.join('\n')}`).toEqual([]);
		// shrink-only: an entry whose link was fixed must leave the list in the same change
		const stale = [...KNOWN_DEAD_ANCHORS.keys()].filter((known) => !stillDead.has(known));
		expect(stale, 'KNOWN_DEAD_ANCHORS entry no longer dead — delete it').toEqual([]);
		// anti-vacuity: the walk really reads and resolves fragment links. A change to
		// MD_LINK / stripCode / the scheme filter that stops extracting them goes red here,
		// not silently green once KNOWN_DEAD_ANCHORS is empty.
		expect(resolvedFragments).toBeGreaterThanOrEqual(RESOLVED_FRAGMENT_FLOOR);
	});

	test('every repo file a page names in code font exists (RCZ-237)', () => {
		// Three pages sent a widget author to a gate that was never in the repo, and one
		// named a module by the directory it had moved out of. Links are checked above; a
		// path outside docs/ is written in code font, which nothing read.
		const offenders: string[] = [];
		const seen = new Set<string>();
		let resolvedPaths = 0;
		for (const file of docsTextFiles()) {
			if (!file.endsWith('.md') || file === 'change_log.md') continue;
			for (const path of namedRepoFiles(readFileSync(join(DOCS_DIR, file), 'utf8'))) {
				if (NAMED_FILE_ROOTS.some((root) => existsSync(join(REPO_ROOT, root, path)))) {
					resolvedPaths++;
				} else if (NAMED_FILES_ABSENT[path] !== undefined) seen.add(path);
				else offenders.push(`docs/${file} → ${path}`);
			}
		}
		expect(offenders, 'a page names a repo file that does not exist').toEqual([]);
		const stale = Object.keys(NAMED_FILES_ABSENT).filter((path) => !seen.has(path));
		expect(stale, 'no page names it any more, or it exists now — delete the row').toEqual([]);
		expect(resolvedPaths).toBeGreaterThan(1_500);
		// controls: what is read, and that a file which is nowhere is not resolved
		expect(
			namedRepoFiles('see `test/unit/x.test.ts` and `src/a/b.ts:12`, not `x.ts` or src/c.ts'),
		).toEqual(['test/unit/x.test.ts', 'src/a/b.ts']);
	});

	test('the anchor slugger is mkdocs-faithful (controls)', () => {
		expect(mkdocsSlug('Relation: bidirectional / unidirectional')).toBe(
			'relation-bidirectional-unidirectional',
		);
		expect(mkdocsSlug('What is Dédalo?')).toBe('what-is-dedalo');
		expect(mkdocsSlug('The `ok` key and [links](x.md)')).toBe('the-ok-key-and-links');
		expect(mkdocsSlug('The API (`dd_rag_api`) and **bold** _em_')).toBe(
			'the-api-dd_rag_api-and-bold-em',
		);
		const anchors = headingAnchors('## Setup\n\n## Setup\n\n## Diffusion DB {#diffusion_db}\n');
		expect([...anchors].sort()).toEqual(['diffusion_db', 'setup', 'setup_1']);
	});

	test('the PHP allowlist is exactly the reason-stamped set (no quiet additions)', () => {
		// Guards the guard: an allowlist you can append to is not an allowlist. Every entry
		// must exist, and the set must match the constant above exactly.
		const expected = [
			'docs/additional_javascript.js',
			'docs/diffusion/publication_api/public_api_configuration.md',
			'docs/diffusion/publication_api/publication_api.md',
			'docs/diffusion/publication_api/server_config_api.md',
			'docs/install/migrating_from_v6.md',
			'docs/install/publication_host.md',
			'docs/install/publication_host_concepts.md',
			'docs/install/publication_host_init.md',
			'docs/install/publication_host_manual.md',
			'docs/install/publication_host_one_machine.md',
			'docs/install/publication_host_operations.md',
			'docs/install/publication_host_rhel.md',
			'docs/install/publication_host_troubleshooting.md',
			'docs/rewrite.md',
			'docs/whats_changed_v7.md',
		];
		expect(Object.keys(PHP_ALLOWLIST).sort()).toEqual(expected);
		for (const file of expected) {
			expect(existsSync(join(REPO_ROOT, file)), `allowlisted page is missing: ${file}`).toBe(true);
		}
		for (const reason of Object.values(PHP_ALLOWLIST)) {
			expect(reason.length, 'every allowlist entry carries a written reason').toBeGreaterThan(10);
		}
	});

	test('RCX-218: no sample of the removed result/msg/errors envelope in docs/', () => {
		const offenders: string[] = [];
		for (const file of docsTextFiles()) {
			if (!file.endsWith('.md') || LEGACY_ENVELOPE_EXCLUDED_FILES.has(file)) continue;
			offenders.push(...legacyEnvelopeHits(file));
		}
		expect(offenders, `${WHY_NO_LEGACY_ENVELOPE}\n${offenders.join('\n')}`).toEqual([]);
	});

	test('RCX-218: every allowed `result` line is live and reason-stamped', () => {
		for (const entry of LEGACY_ENVELOPE_ALLOWED) {
			expect(entry.reason.length, `${entry.file}: reason`).toBeGreaterThan(20);
			const text = readFileSync(join(REPO_ROOT, entry.file), 'utf8');
			const live = text
				.split('\n')
				.some(
					(line) => line.includes(entry.line) && LEGACY_ENVELOPE_PATTERNS.some((p) => p.test(line)),
				);
			expect(live, `stale allowance: ${entry.file} no longer has "${entry.line}"`).toBe(true);
		}
	});

	test('RCX-218 anti-vacuity: the patterns catch the removed shapes', () => {
		for (const sample of [
			'if (api_response.result && api_response.result>0) {',
			'return { status: 200, body: { result: false, msg: outcome.message } };',
			'{ "result": false, "msg": [" Forbidden record"], "errors": ["forbidden"] }',
			"// response → { result:true, msg:'OK', errors:[] }",
			// RCZ-234: a payload key read off the removed top-level result, arrow or dot
			'`add_new_element` additionally reports **`result->created_section_id`**',
			'open the record at result.created_section_id',
			// RCZ-217: the v1 errors array of messages, any code; the "as `errors`" prose
			'// surfaced to the API caller as `errors: ["unresolved relation_list cell',
			'{ "errors": ["forbidden"] }',
			'collected in `unresolved`, surfaced to the caller as `errors` rather than guessed',
		]) {
			expect(
				LEGACY_ENVELOPE_PATTERNS.some((pattern) => pattern.test(sample)),
				sample,
			).toBe(true);
		}
		// A MULTI-LINE fenced v1 body, read the way the scan reads a page (line by line): the
		// key line alone must be caught — no line of it opens with `{ "result"`.
		const multiLine = [
			'```json',
			'{',
			'  "result": [',
			'    { "section_id": 1 }',
			'  ],',
			'  "msg": "OK"',
			'}',
			'```',
		].join('\n');
		expect(legacyEnvelopeLines(multiLine), multiLine).toEqual([2]);
		for (const sample of [
			'const data = response_data(api_response)',
			"{ ok: false, request_id, error: { code: 'auth.forbidden' } }",
			'  "ok": true,',
			// a nested field of another value is not the envelope (the look-behind)
			'set_environment(api_response.environment.result)',
			'`environment.result.page_globals`',
			'response_data(api_response).created_section_id',
			// RCZ-217: an empty payload list and the extension-key prose are not the v1 channel
			'data:{ summary:"OK", errors:[], held:[] }',
			'non-fatal findings in the top-level `errors` extension key',
		]) {
			expect(
				LEGACY_ENVELOPE_PATTERNS.some((pattern) => pattern.test(sample)),
				sample,
			).toBe(false);
		}
	});
});
