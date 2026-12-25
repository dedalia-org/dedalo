/**
 * ERROR-TAXONOMY TRIPWIRE — the closed vocabulary and the one-producer law
 * hold across the WHOLE tree (engineering/ERRORS_SPEC.md §1, §4, §7).
 *
 * ── WHAT IT GUARDS ───────────────────────────────────────────────────────────
 * The error-taxonomy plan retired five failure vocabularies and ~150 hand-built
 * failure bodies. `error_registry_native` proves the REGISTRY is coherent
 * (labels, placeholders, external totality, hints, status↔category, grammar);
 * THIS gate proves the TREE only speaks through it:
 *
 *  A. SOURCE LAWS (hard, zero) — over src/** + tools/** *.ts, non-test, comments
 *     stripped and string contents blanked (test/helpers/strip_comments.ts):
 *     A1 no failure-body BUILDER call: `denied(` / `notAuthorized(` /
 *        `notLogged(` / `failed(` (the P1 shells and the tool `failed()` helper
 *        are DELETED — a caller of one is a fossil that would not compile, and
 *        a NEW helper of that name is a body builder in disguise);
 *     A2 no `result: false` literal in code (the PHP wire fossil) ANYWHERE —
 *        src/core/errors/ included since the compat block's removal
 *        (2026-08-16, WC-2026-08-16-error-envelope-compat-removal) — and
 *        convert.ts writes no top-level `result:` key at all (the retired
 *        mirror of `data`; schema.ts ENVELOPE_FORBIDDEN_KEYS refuses it);
 *     A3 the literal `debug:` body key is written by convert.ts alone (schema.ts
 *        DECLARES it in the zod shape — the two are named; a third file is a leak
 *        of the debug block outside the DEDALO_DEBUG_API_ERRORS door);
 *     A4 no `instanceof TypeError|RangeError|ReferenceError` in src/ outside
 *        src/core/errors/convert.ts + src/core/api/process_health.ts (the four
 *        section_id catch sites key on `isErrorInDomain(e, 'section_id')` —
 *        SectionIdRefused, ERRORS_SPEC §2.1 — a builtin-class check is a
 *        vocabulary the registry does not own);
 *     A5/A6 (Q1.4, P2-23 decision 1) no RAW EXCEPTION TEXT flows into data
 *        — an AST dataflow census (scripts/lib/raw_text_flow.ts), not a
 *        spelling: a caught value under ANY name (a `catch` binding, a
 *        rejection handler's parameter, a parameter a caught value is PASSED
 *        to — directly or inside an object, across relative imports), read as
 *        text (`.message` / `.stack` / `String()` / a template / `+` /
 *        `.toString()` / a helper that returns a parameter's text, derived),
 *        carried through locals, templates and string methods, landing in an
 *        object property, an array element, a push, a return or a member
 *        assignment. Its two honest homes are not sinks: the LOG (any call of
 *        `console.*`, `process.stdout|stderr.write`, or an exported function
 *        of the logger modules — derived from their source) and a TYPED THROW
 *        (a `throw`; an Error constructor's positional arguments and its
 *        log-only `message` / `cause` / `coordinates` — `details` is the wire;
 *        an Error's own `message` / `stack` / `cause` fields). TOTAL and ZERO:
 *        no exemption map, no reason class — a report entry carries a
 *        registered body + request id (`reportIssue`), a vetted sentence, or
 *        a code, and the thrown value goes to the log. Anti-vacuity: the
 *        census sees the whole corpus, the wire surfaces (dispatch handler
 *        modules + every `tools/*\/server/index.ts`) and the doors the rule was
 *        written for (SEC-16 bulk_revert, SEC-18 vision, SEC-17 upload), and
 *        planted offenders (E) fire under every spelling and route;
 *  B. SOURCE RATCHETS (shrink-only, frozen per file here, staleness = red):
 *     B1 hand-built failure literals: an `ok: false` object literal carrying
 *        `msg:` / `errors:` / `error:` within 3 lines. The tree still holds
 *        INTERNAL outcome shapes of that form (`{ok:false, msg}` from the ASR /
 *        translation providers, PermissionCheck, install probes) — never an
 *        envelope, but the same spelling, so the P3 burn-down decides each one:
 *        typed throw, or a renamed internal shape. Frozen 2026-08-15; may only
 *        shrink; a NEW file starts at 0;
 *     B2 prose in `errors: [ '…' ]` literals (an element with a space or an
 *        uppercase letter — a sentence where the wire wants a code). Same rule.
 *  C. VOCABULARY TOTALITY:
 *     C1 every ERROR_CODES key is thrown/referenced somewhere in src/ or tools/
 *        (as a `'code'` string, or by template construction of its domain —
 *        `external.${kind}`) OR carries a `reason` (a named exemption: parity
 *        tables, client-minted codes, reserved rows). An orphan code is dead
 *        vocabulary — delete it or say why it stays;
 *     C1c a `reason` is ONLY for a code nothing references: a referenced code
 *        carrying one would stay green after its last throw site is deleted
 *        (its why goes in a comment above the row instead);
 *     C4 every `new DedaloError('<code>', …)` gives the details its label is
 *        written with, or the user reads a raw `${count}`;
 *     C2 every code string the CLIENT speaks resolves: the literals in
 *        client/dedalo/core/common/js/error_policy.js (CORE_POLICY keys — a
 *        `<domain>.*` wildcard needs a registered domain) and every
 *        `new ApiError({code: '<domain>.<condition>'` in client/** + tools/*\/js
 *        are registry codes or `client.*` (the transport-side family, whose
 *        labels are `error_client_*` — labels_tripwire owns those).
 *  D. RUNTIME LEG (DB-gated): for EVERY registered (class, action) pair, a
 *     handler that throws yields a body validating `apiEnvelopeSchema` with
 *     `ok:false ⇒ status ∉ 2xx` — through the real dispatch (gates included).
 *  E. ANTI-VACUITY: every matcher above fails on a synthetic offender string.
 *
 * ── HOW TO LOWER A RATCHET COUNT ─────────────────────────────────────────────
 * Convert the site (throw a registered code / rename the internal shape / drop
 * the prose element), then LOWER that file's entry in the frozen map below in
 * the same commit — the gate reports the exact per-file drift. Never raise a
 * number to get green.
 *
 * HERMETIC for A–C and E (tracked-source reads; imports the registry, which
 * imports nothing). D uses the real dispatcher against the suite database.
 *
 * Registered in engineering/TRIPWIRES.md + scripts/verify.ts.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Glob } from 'bun';
import {
	LOG_DOOR_MODULES,
	logDoorNames,
	parseSource,
	rawTextCensus,
	type ScopeCount,
} from '../../scripts/lib/raw_text_flow.ts';
import { actionTableFor, dispatchRqo, listRegisteredActions } from '../../src/core/api/dispatch.ts';
import type { Rqo } from '../../src/core/concepts/rqo.ts';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';
import {
	ERROR_CODES,
	ERROR_REGISTRY,
	type ErrorCode,
	type ErrorSpec,
} from '../../src/core/errors/registry.ts';
import { apiEnvelopeSchema } from '../../src/core/errors/schema.ts';
import { createSession, getSession } from '../../src/core/security/session_store.ts';
import { type AstNode, literalSpecifier, nameOf, walkAst } from '../helpers/ast_walk.ts';
import { DB_READY } from '../helpers/db_ready.ts';
import {
	ENGINE_SERVER_FLOOR,
	engineServerFiles,
	lineOf,
	parseModule,
} from '../helpers/door_census.ts';
import { registerSessionCleanup } from '../helpers/session_cleanup.ts';
import { stripComments } from '../helpers/strip_comments.ts';

registerSessionCleanup();

const REPO_ROOT = join(import.meta.dir, '..', '..');

// ---------------------------------------------------------------------------
// The corpus
// ---------------------------------------------------------------------------

interface SourceFile {
	/** repo-relative, forward slashes */
	readonly path: string;
	/** comments stripped, string contents KEPT (for literal inspection) */
	readonly code: string;
	/** comments stripped AND string contents blanked (for token counting) */
	readonly tokens: string;
	/** the file as written (the AST census parses it) */
	readonly source: string;
}

function isScanned(match: string): boolean {
	return (
		!match.endsWith('.test.ts') &&
		!match.endsWith('.d.ts') &&
		!match.includes('/node_modules/') &&
		!match.includes('/dist/') &&
		!match.startsWith('node_modules/') &&
		!match.startsWith('dist/')
	);
}

function loadCorpus(): SourceFile[] {
	const files: SourceFile[] = [];
	for (const dir of ['src', 'tools']) {
		const glob = new Glob('**/*.ts');
		for (const match of glob.scanSync({ cwd: join(REPO_ROOT, dir), followSymlinks: true })) {
			if (!isScanned(match)) continue;
			const path = `${dir}/${match.split('\\').join('/')}`;
			const raw = readFileSync(join(REPO_ROOT, path), 'utf8');
			files.push({
				path,
				code: stripComments(raw),
				tokens: stripComments(raw, { blankStrings: true }),
				source: raw,
			});
		}
	}
	files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	return files;
}

const CORPUS = loadCorpus();
/** Far below the measured corpus (~1400 files); proves the glob saw a tree, not a stub. */
const CORPUS_FLOOR = 400;

const inErrorsDir = (path: string) => path.startsWith('src/core/errors/');

// ---------------------------------------------------------------------------
// A. Source laws — matchers as functions (the anti-vacuity probe feeds them)
// ---------------------------------------------------------------------------

/**
 * A1 — a builder CALL: not a member access (`report.failed(`), not part of a
 * longer identifier, not the word after a closing paren (prose in a nested
 * template literal — `rebuild(s) failed (…)` — which the string blanker keeps).
 */
const BUILDER_CALL = /(?<![.\w$])(?<!\)\s{0,3})(denied|notAuthorized|notLogged|failed)\s*\(/g;
const countBuilderCalls = (tokens: string): number => (tokens.match(BUILDER_CALL) ?? []).length;

/** A2 — the PHP wire fossil as a literal. */
const RESULT_FALSE = /\bresult\s*:\s*false\b/g;
const countResultFalse = (tokens: string): number => (tokens.match(RESULT_FALSE) ?? []).length;
/** A2 (converter) — a `result:` object key or `{ result }` shorthand written by convert.ts. */
const RESULT_KEY = /(?<![\w$.])result\s*[:}]/g;
const countResultKeys = (tokens: string): number => (tokens.match(RESULT_KEY) ?? []).length;

/** A3 — the debug key written (`{ debug }` shorthand or `debug:`) or declared as an object key. */
const DEBUG_KEY = /(?<![\w$.])debug\s*[:}]/g;
const countDebugKeys = (tokens: string): number => (tokens.match(DEBUG_KEY) ?? []).length;
const DEBUG_KEY_OWNERS = ['src/core/errors/convert.ts', 'src/core/errors/schema.ts'];

/**
 * A7 — the tool refusal key written as an object key. `details.reason_key` is the
 * one detail a client turns into a LABEL NAME (the tool's `reason_<key>`), so its
 * values are a closed enum the tool declares and tripwire `tool_reason_keys`
 * checks — and only a tool's own server tree may write it. Bare form on the
 * string-BLANKED view (a sentence that says "reason_key:" is not a write), quoted
 * form on the string-KEPT view; a property read (`.reason_key`) and the
 * `details_keys` entry are neither.
 */
const REASON_KEY_BARE = /(?<![\w$.])reason_key\s*[:},]/g;
const REASON_KEY_QUOTED = /['"`]reason_key['"`]\s*:/g;
const countReasonKeyWrites = (file: Pick<SourceFile, 'code' | 'tokens'>): number =>
	(file.tokens.match(REASON_KEY_BARE) ?? []).length +
	(file.code.match(REASON_KEY_QUOTED) ?? []).length;
/** The one tree allowed to write it: a tool's server module. */
const REASON_KEY_HOME = /^tools\/tool_[a-z0-9_]+\/server\//;

/**
 * A8 (Q4.5) — `toErrorEnvelope` is the ONE wire-failure converter and may only be
 * called from the two chokepoints (`src/core/edge/failure.ts`, `src/core/api/dispatch.ts`),
 * plus its definition (`src/core/errors/convert.ts`) and barrel re-export
 * (`src/core/errors/index.ts`). AST-verified over `engineServerFiles()`.
 */
const TO_ERROR_ENVELOPE_ALLOWED: ReadonlySet<string> = new Set([
	'src/core/errors/convert.ts',
	'src/core/errors/index.ts',
	'src/core/edge/failure.ts',
	'src/core/api/dispatch.ts',
]);

function toErrorEnvelopeSites(file: string, source: string): string[] {
	if (!source.includes('toErrorEnvelope')) return [];
	const { program } = parseModule(file, source);
	const sites: string[] = [];
	walkAst(program, [], (node, ancestors) => {
		const line = lineOf(node);
		const parent = ancestors[ancestors.length - 1];
		if (node.type === 'ImportSpecifier') {
			if (parent?.importKind === 'type' || node.importKind === 'type') return;
			if (nameOf(node.imported) === 'toErrorEnvelope') {
				sites.push(`${file}:${line} import`);
			}
			return;
		}
		if (node.type === 'ExportSpecifier') {
			if (parent?.exportKind === 'type' || node.exportKind === 'type') return;
			if (nameOf(node.local) === 'toErrorEnvelope' || nameOf(node.exported) === 'toErrorEnvelope') {
				sites.push(`${file}:${line} reexport`);
			}
			return;
		}
		if (node.type === 'CallExpression' || node.type === 'OptionalCallExpression') {
			const callee = node.callee as AstNode | undefined;
			if (callee?.type === 'Identifier' && callee.name === 'toErrorEnvelope') {
				sites.push(`${file}:${line} call`);
			}
			return;
		}
		if (node.type === 'MemberExpression' || node.type === 'OptionalMemberExpression') {
			const prop = node.computed ? literalSpecifier(node.property) : nameOf(node.property);
			if (prop === 'toErrorEnvelope') {
				sites.push(`${file}:${line} member`);
			}
			return;
		}
		if (node.type === 'ObjectProperty' && parent?.type === 'ObjectPattern') {
			const key = node.computed ? literalSpecifier(node.key) : nameOf(node.key);
			if (key === 'toErrorEnvelope') {
				sites.push(`${file}:${line} destructure`);
			}
		}
	});
	return sites;
}

/** A4 — a builtin-class check where a registry domain belongs. */
const BUILTIN_INSTANCEOF = /instanceof\s+(TypeError|RangeError|ReferenceError)\b/g;
const countBuiltinInstanceof = (tokens: string): number =>
	(tokens.match(BUILTIN_INSTANCEOF) ?? []).length;
const BUILTIN_INSTANCEOF_OWNERS = ['src/core/errors/convert.ts', 'src/core/api/process_health.ts'];

/**
 * A5/A6 — the raw-text dataflow census over the whole corpus, measured ONCE. Each
 * entry: the file's sites (line + sink). Read from the raw source (comments kept: the
 * parser drops them; line numbers stay the editor's).
 */
const RAW_TEXT_SCOPES = new Map<string, ScopeCount>();

/**
 * The repo trees the corpus imports typed errors from (`publication/`, `install/`): read for
 * their CLASS DECLARATIONS only — a read narrowed to one of those classes is trusted like a
 * corpus class's (measured 591 files on 2026-12-21; the floor proves the glob saw them).
 */
function loadClassFiles(): { path: string; source: string }[] {
	const files: { path: string; source: string }[] = [];
	for (const dir of ['publication', 'install']) {
		for (const match of new Glob('**/*.ts').scanSync({ cwd: join(REPO_ROOT, dir) })) {
			if (!isScanned(match)) continue;
			const path = `${dir}/${match.split('\\').join('/')}`;
			files.push({ path, source: readFileSync(join(REPO_ROOT, path), 'utf8') });
		}
	}
	return files;
}
const CLASS_FILES = loadClassFiles();
const CLASS_FILE_FLOOR = 300;

const RAW_TEXT = rawTextCensus(
	CORPUS.map((file) => ({ path: file.path, source: file.source })),
	RAW_TEXT_SCOPES,
	CLASS_FILES,
);

/**
 * The caught scopes the census ANALYSED, corpus-wide (measured 1311 on 2026-12-21), and the
 * catch clauses it found (958, in 376 files): floors far below them, so a source the
 * census stops recognising, or a clause counter that stops counting, goes red here.
 */
const RAW_TEXT_SCOPE_FLOOR = 1000;
const CATCH_CLAUSE_FLOOR = { clauses: 800, files: 300 };

/** A `catch (binding)` clause in the code (never `.catch(…)`: a handler may be a reference). */
const CATCH_CLAUSE = /(?<![.\w$])catch\s*\(\s*[A-Za-z_$({]/;

/** The doors the rule was written for (SEC-16 / SEC-17 / SEC-18): in the census, at 0. */
const RAW_TEXT_DOORS = [
	'tools/tool_time_machine/server/bulk_revert.ts',
	'tools/tool_time_machine/server/bulk_revert_records.ts',
	'src/ai/identify/vision.ts',
	'src/core/media/ingest/upload.ts',
	'src/core/media/ingest/upload_endpoint.ts',
	'src/core/api/handlers/dd_identify_api.ts',
];

/** The census's sites as `path:line sink` lines (the red's own evidence). */
function rawTextLines(census: typeof RAW_TEXT): string[] {
	return [...census].flatMap(([path, sites]) =>
		sites.map((site) => `${path}:${site.line} ${site.sink}`),
	);
}

/**
 * The surfaces the wire actually goes through — derived, so a new handler or
 * tool cannot fall out of the A5/A6 census: every `./handlers/<x>.ts` import
 * of dispatch.ts, and every `tools/<tool_*>/server/index.ts` (loader.ts loads
 * exactly that file per tool directory).
 */
function wireSurfaceFiles(): string[] {
	const dispatch = CORPUS.find((file) => file.path === 'src/core/api/dispatch.ts');
	const handlers = [...(dispatch?.code ?? '').matchAll(/from '\.\/handlers\/([\w]+\.ts)'/g)].map(
		(match) => `src/core/api/handlers/${match[1]}`,
	);
	const tools = CORPUS.filter((file) =>
		/^tools\/tool_[a-z0-9_]+\/server\/index\.ts$/.test(file.path),
	).map((file) => file.path);
	return [...handlers, ...tools].sort();
}
/** Floors far below the measured 15 handlers + 25 tools: a broken derivation, not a smaller tree. */
const WIRE_SURFACE_FLOOR = { handlers: 8, tools: 12 };

// ---------------------------------------------------------------------------
// B. Source ratchets — counters + the frozen per-file maps
// ---------------------------------------------------------------------------

/**
 * B1 — `ok: false` literals with a failure-shape sibling key within 3 lines
 * (before or after). Counted on the token view (strings blanked), so a
 * message that SAYS `ok:false` is never a hit.
 */
function countFailureLiterals(tokens: string): number {
	const lines = tokens.split('\n');
	let count = 0;
	for (let i = 0; i < lines.length; i++) {
		if (!/\bok\s*:\s*false\b/.test(lines[i] ?? '')) continue;
		const window = lines.slice(Math.max(0, i - 3), Math.min(lines.length, i + 4)).join('\n');
		if (/\b(msg|errors|error)\s*:/.test(window)) count += 1;
	}
	return count;
}

/** B2 — `errors: [ '<prose>' …` — the first element is a string literal holding a space or an uppercase letter. */
const PROSE_ERRORS = /\berrors\s*:\s*\[\s*(['"`])((?:(?!\1)[^\\]|\\.)*)\1/g;
function countProseErrors(code: string): number {
	let count = 0;
	for (const match of code.matchAll(PROSE_ERRORS)) {
		const element = match[2] ?? '';
		if (/[\sA-Z]/.test(element)) count += 1;
	}
	return count;
}

/**
 * THE FROZEN MAPS (2026-08-15, P1 exit). Per-file counts; a file absent here
 * is capped at 0. Lower an entry when you convert a site; never raise one.
 */
const FAILURE_LITERAL_BASELINE: Readonly<Record<string, number>> = {
	'src/core/model_store/model_fetch.ts': 1,
	'src/core/api/handlers/dd_identify_api.ts': 5,
	'src/core/api/handlers/dd_utils_api.ts': 5,
	'src/core/area_maintenance/backup.ts': 1,
	'src/core/area_maintenance/user_stats.ts': 1,
	'src/core/db/db_assets.ts': 2,
	'src/core/geoip/download.ts': 3,
	'src/core/install/hierarchy_activate.ts': 1,
	'src/core/install/hierarchy_import.ts': 2,
	'src/core/install/mailer_probe.ts': 2,
	'src/core/mailer/mailer.ts': 4,
	'src/core/media/tools/versions.ts': 1,
	'src/core/ontology/data_io.ts': 4,
	'src/core/ontology/data_io_import.ts': 3,
	'src/core/ontology/hierarchy_provision.ts': 1,
	'src/core/ontology/hierarchy_state.ts': 2,
	'src/core/ontology/ontology_delete.ts': 1,
	'src/core/ontology/ontology_state.ts': 2,
	'src/core/ontology/ontology_update.ts': 3,
	'src/core/ontology/ontology_write.ts': 1,
	'src/core/ontology/recovery_file.ts': 1,
	'src/core/security/section_permissions.ts': 4,
	'src/core/tools/babel.ts': 2,
	'src/core/tools/security.ts': 3,
	'src/core/tools/transcription_asr.ts': 5,
	'src/core/tools/transcription_local_asr.ts': 4,
	'src/core/tools/translation.ts': 5,
	'src/core/update/code_build_plan.ts': 2,
	'src/core/update/engine.ts': 2,
	'src/core/update/transform/engine.ts': 1,
	'tools/tool_import_dedalo_csv/server/index.ts': 1,
};

const PROSE_ERRORS_BASELINE: Readonly<Record<string, number>> = {
	'src/core/api/process_status.ts': 4,
	'src/core/media/tools/versions.ts': 1,
	'src/core/ontology/data_io_import.ts': 1,
	'src/core/ontology/ontology_state.ts': 1,
	'src/core/ontology/ontology_update.ts': 2,
	'src/core/ontology/ontology_update_target.ts': 4,
	'src/core/update/engine.ts': 1,
	'src/core/update/transform/engine.ts': 1,
	'src/diffusion/api/actions.ts': 3,
	'src/diffusion/jobs/pending_retry.ts': 1,
	'src/diffusion/jobs/sse.ts': 1,
};

interface Drift {
	readonly regressions: string[];
	readonly stale: string[];
}

/** Shrink-only + staleness over a frozen map. */
function driftAgainst(
	measured: Readonly<Record<string, number>>,
	baseline: Readonly<Record<string, number>>,
): Drift {
	const regressions: string[] = [];
	const stale: string[] = [];
	for (const [path, count] of Object.entries(measured)) {
		const allowed = baseline[path] ?? 0;
		if (count > allowed) regressions.push(`${path}: ${count} > ${allowed}`);
	}
	for (const [path, allowed] of Object.entries(baseline)) {
		const count = measured[path] ?? 0;
		if (count < allowed)
			stale.push(`${path}: now ${count}, entry says ${allowed} — lower the entry`);
	}
	return { regressions, stale };
}

function measure(counter: (file: SourceFile) => number): Record<string, number> {
	const out: Record<string, number> = {};
	for (const file of CORPUS) {
		if (inErrorsDir(file.path)) continue;
		const count = counter(file);
		if (count > 0) out[file.path] = count;
	}
	return out;
}

// ---------------------------------------------------------------------------
// C. Vocabulary totality
// ---------------------------------------------------------------------------

/** Every non-registry source joined once (registry.ts declares the codes; it may not "reference" them). */
const REFERENCE_CORPUS = CORPUS.filter((file) => file.path !== 'src/core/errors/registry.ts')
	.map((file) => file.code)
	.join('\n');

/** A code is referenced as a quoted literal, or its domain is built by template (`external.${kind}`). */
function isCodeReferenced(code: ErrorCode, corpus: string): boolean {
	if (corpus.includes(`'${code}'`) || corpus.includes(`"${code}"`)) return true;
	const domain = code.slice(0, code.indexOf('.'));
	return corpus.includes(`\`${domain}.\${`);
}

const CLIENT_POLICY_FILE = 'client/dedalo/core/common/js/error_policy.js';
/** The transport-side family the client owns (labels error_client_*). */
const CLIENT_CODE_PREFIX = 'client.';
/** The registry row, widened to ErrorSpec (the `as const` table narrows optional fields away per row). */
const specOf = (code: ErrorCode): ErrorSpec => ERROR_REGISTRY[code];
const REGISTERED_DOMAINS = new Set(ERROR_CODES.map((code) => code.slice(0, code.indexOf('.'))));

function readRepoFile(path: string): string {
	return readFileSync(join(REPO_ROOT, path), 'utf8');
}

/** `'<domain>.<condition|*>'` literals in a source (comments stripped, strings kept). */
function codeLiterals(source: string): string[] {
	const out: string[] = [];
	for (const match of stripComments(source).matchAll(
		/'([a-z][a-z0-9_]*\.(?:[a-z][a-z0-9_]*|\*))'/g,
	)) {
		out.push(match[1] as string);
	}
	return out;
}

/** `new ApiError({ … code: '<x.y>' …` — the code literal of a client-minted error. */
function mintedCodes(source: string): string[] {
	const out: string[] = [];
	const stripped = stripComments(source);
	for (const match of stripped.matchAll(/new ApiError\s*\(\s*\{([^}]*)\}/g)) {
		const block = match[1] ?? '';
		const code = /\bcode\s*:\s*'([a-z][a-z0-9_]*\.[a-z][a-z0-9_]*)'/.exec(block);
		if (code) out.push(code[1] as string);
	}
	return out;
}

/** Client files that mint ApiErrors: client/dedalo/**\/*.js (minus the client test harness) + tools/*\/js/**\/*.js. */
function clientMintingFiles(): string[] {
	const files: string[] = [];
	const roots: [string, string][] = [
		['client/dedalo', '**/*.js'],
		['tools', '*/js/**/*.js'],
	];
	for (const [root, pattern] of roots) {
		for (const match of new Glob(pattern).scanSync({ cwd: join(REPO_ROOT, root) })) {
			const path = `${root}/${match}`;
			if (path.startsWith('client/dedalo/test/')) continue;
			if (readRepoFile(path).includes('new ApiError(')) files.push(path);
		}
	}
	return files.sort();
}

function resolves(code: string): boolean {
	if (code.startsWith(CLIENT_CODE_PREFIX)) return true;
	if (code.endsWith('.*')) return REGISTERED_DOMAINS.has(code.slice(0, -2));
	return Object.hasOwn(ERROR_REGISTRY, code);
}

/** The object literal's own keys, or null when a part of it is not written there (spread, variable). */
function literalKeys(node: AstNode | undefined): string[] | null {
	if (node?.type !== 'ObjectExpression') return null;
	const properties = node.properties as AstNode[];
	if (properties.some((property) => property.type === 'SpreadElement')) return null;
	return properties.map((property) => nameOf(property.key));
}

/** The details keys a construction gives, or null when they are not all written at the site. */
function givenDetails(options: AstNode | undefined): string[] | null {
	if (options === undefined) return [];
	const keys = literalKeys(options);
	if (keys === null) return null;
	if (!keys.includes('details')) return [];
	const details = (options.properties as AstNode[]).find((p) => nameOf(p.key) === 'details');
	return literalKeys(details?.value as AstNode | undefined);
}

/**
 * C4 — `<code>: <missing keys>` of every `new DedaloError('<code>', …)` that leaves out a
 * detail its label is written with (label placeholders ≡ details_keys, error_registry_native):
 * the user reads the raw `${count}` (RDA-1177). `reason_key` fills no placeholder.
 */
function unfilledDetails(source: string): string[] {
	const out: string[] = [];
	walkAst(parseModule('details census', source).program, [], (node) => {
		if (node.type !== 'NewExpression' || nameOf(node.callee) !== 'DedaloError') return;
		const [codeNode, options] = node.arguments as AstNode[];
		const code = literalSpecifier(codeNode);
		if (code === null || !(ERROR_CODES as readonly string[]).includes(code)) return;
		const given = givenDetails(options);
		if (given === null) return;
		const missing = (specOf(code as ErrorCode).details_keys ?? []).filter(
			(key) => key !== 'reason_key' && !given.includes(key),
		);
		if (missing.length > 0) out.push(`${code}: ${missing.join(', ')}`);
	});
	return out;
}

/** The codes a construction's first argument may be, or null when one is not written there. */
function writtenCodes(node: AstNode | undefined): string[] | null {
	if (node?.type === 'ConditionalExpression') {
		const arms = [node.consequent, node.alternate].map((arm) => writtenCodes(arm as AstNode));
		return arms.includes(null) ? null : arms.flatMap((codes) => codes ?? []);
	}
	const code = literalSpecifier(node);
	return code === null ? null : [code];
}

/**
 * C5 — every `new DedaloError(<code>, { publicMessage })` whose code never sends the sentence
 * (operator disclosure: wireMessage answers the registry's), or whose code is not written at
 * the site (`?`). The user reads the generic text and the sentence is lost (RDA-1180).
 */
function unsentSentences(source: string): string[] {
	const out: string[] = [];
	walkAst(parseModule('publicMessage census', source).program, [], (node) => {
		if (node.type !== 'NewExpression' || nameOf(node.callee) !== 'DedaloError') return;
		const [codeNode, options] = node.arguments as AstNode[];
		if (options?.type !== 'ObjectExpression') return;
		const given = (options.properties as AstNode[]).some((p) => nameOf(p.key) === 'publicMessage');
		if (!given) return;
		const codes = writtenCodes(codeNode) ?? ['?'];
		out.push(...codes.filter((code) => !resolves(code) || code === '?' || !sends(code)));
	});
	return out;
}

const sends = (code: string): boolean => specOf(code as ErrorCode)?.disclosure === 'public';

const READ_BY_IMPORT_REPORTS =
	'the import tools print this sentence on the row or file it refused; the HTTP answer is generic by contract';
const PASSED_ON = 'passes on a typed error, or a sentence made with its code; the registry decides';

/** C5's named sites: each says who reads the sentence. A fixed one leaves this list. */
const UNSENT_SENTENCES: Readonly<Record<string, { codes: string[]; reason: string }>> = {
	'src/core/media/item_shape.ts': {
		codes: ['request.invalid_data', 'request.invalid_data'],
		reason: READ_BY_IMPORT_REPORTS,
	},
	'src/core/relations/children_write.ts': {
		codes: ['request.invalid_data'],
		reason: READ_BY_IMPORT_REPORTS,
	},
	'src/core/section/record/save_admission.ts': {
		codes: ['request.invalid_data'],
		reason: READ_BY_IMPORT_REPORTS,
	},
	'src/core/section/record/save_component.ts': {
		codes: ['request.invalid_data'],
		reason: READ_BY_IMPORT_REPORTS,
	},
	'src/core/section/record/stored_members.ts': {
		codes: ['request.invalid_data'],
		reason: READ_BY_IMPORT_REPORTS,
	},
	'src/core/security/write_door.ts': {
		codes: ['request.invalid_data'],
		reason: READ_BY_IMPORT_REPORTS,
	},
	'tools/tool_import_files/server/index.ts': {
		codes: ['tool.target_not_found'],
		reason: 'importFileSentence prints it on the refused file',
	},
	'src/ai/agent/change_plan.ts': { codes: ['?'], reason: PASSED_ON },
	'src/core/api/handlers/dd_identify_api.ts': { codes: ['?'], reason: PASSED_ON },
	'src/core/area_maintenance/restore_door.ts': { codes: ['?'], reason: PASSED_ON },
	'src/core/harvest/abort.ts': { codes: ['?'], reason: PASSED_ON },
	'src/core/install/host/refuse.ts': { codes: ['?'], reason: PASSED_ON },
	'src/core/install/refuse.ts': { codes: ['?'], reason: PASSED_ON },
	'src/core/publication_host/wire.ts': { codes: ['?'], reason: PASSED_ON },
	'src/core/tools/dispatch.ts': { codes: ['?'], reason: PASSED_ON },
	'src/core/tools/import_execute.ts': { codes: ['?'], reason: PASSED_ON },
	'src/core/tools/reason_keys.ts': { codes: ['?'], reason: PASSED_ON },
	'src/core/update/refuse.ts': { codes: ['?'], reason: PASSED_ON },
	'src/diffusion/api/actions.ts': { codes: ['?'], reason: PASSED_ON },
};

/** The constructions still without them: a fixed one leaves this list. */
const UNFILLED_DETAILS: Record<string, string[]> = {};

// ---------------------------------------------------------------------------
// The gate
// ---------------------------------------------------------------------------

describe('error_taxonomy_tripwire — corpus', () => {
	test(`the scan saw a real tree (≥ ${CORPUS_FLOOR} files)`, () => {
		expect(CORPUS.length).toBeGreaterThanOrEqual(CORPUS_FLOOR);
		// the two chokepoints and the registry are in it (a glob that missed them is a broken scan)
		const paths = new Set(CORPUS.map((file) => file.path));
		expect(paths.has('src/core/api/dispatch.ts')).toBe(true);
		expect(paths.has('src/core/errors/registry.ts')).toBe(true);
		expect(paths.has('src/core/tools/dispatch.ts')).toBe(true);
	});

	test('positive controls: measure() and the raw-text census read the whole corpus', () => {
		// a counter that counts every file sees every file measure() visits (all but src/core/errors/)
		const visited = CORPUS.filter((file) => !inErrorsDir(file.path)).length;
		expect(Object.keys(measure(() => 1)).length).toBeGreaterThanOrEqual(visited);
		// the AST census judged every corpus file (A5/A6's zero is over this many)
		expect(RAW_TEXT.size).toBeGreaterThanOrEqual(CORPUS_FLOOR);
	});
});

describe('A. source laws (zero)', () => {
	test('A1 — no failure-body builder call (denied/notAuthorized/notLogged/failed)', () => {
		const hits = measure((file) => countBuilderCalls(file.tokens));
		expect(hits, 'a body builder is a fossil (P1 shells deleted) — THROW a DedaloError').toEqual(
			{},
		);
	});

	test('A2 — no `result: false` literal anywhere; convert.ts writes no `result:` key', () => {
		const hits = measure((file) => countResultFalse(file.tokens));
		expect(hits, 'the PHP wire fossil: throw a DedaloError instead').toEqual({});
		// src/core/errors/ is skipped by measure(): check it by name — the compat
		// block used to live there and must not come back.
		const errorsDir = CORPUS.filter((file) => inErrorsDir(file.path));
		expect(errorsDir.length).toBeGreaterThan(3);
		for (const file of errorsDir) {
			expect(
				countResultFalse(file.tokens),
				`${file.path}: result:false is the retired compat mirror`,
			).toBe(0);
		}
		const convert = CORPUS.find((file) => file.path === 'src/core/errors/convert.ts');
		expect(convert).toBeDefined();
		expect(
			countResultKeys(convert?.tokens ?? 'result:'),
			'convert.ts writes a top-level `result` key — the compat mirror was removed 2026-08-16',
		).toBe(0);
	});

	test('A3 — the `debug:` body key lives in convert.ts (writer) + schema.ts (declaration) only', () => {
		const owners: Record<string, number> = {};
		for (const file of CORPUS) {
			const count = countDebugKeys(file.tokens);
			if (count > 0) owners[file.path] = count;
		}
		expect(Object.keys(owners).sort()).toEqual([...DEBUG_KEY_OWNERS].sort());
		// non-vacuous: both owners DO carry it
		expect(owners['src/core/errors/convert.ts']).toBeGreaterThan(0);
		expect(owners['src/core/errors/schema.ts']).toBeGreaterThan(0);
	});

	test('A7 — `reason_key` is written only under tools/<tool>/server/ (core never puts free text under the label-name key)', () => {
		const offenders: Record<string, number> = {};
		for (const file of CORPUS) {
			if (REASON_KEY_HOME.test(file.path)) continue;
			const count = countReasonKeyWrites(file);
			if (count > 0) offenders[file.path] = count;
		}
		expect(offenders).toEqual({});
		// non-vacuous: the key IS declared in the registry (string view), so the scan does see the token
		const registry = CORPUS.find((file) => file.path === 'src/core/errors/registry.ts');
		expect(registry?.code).toContain("REASON_KEY = 'reason_key'");
		// …and the converter holds the shape guard for it
		const convert = CORPUS.find((file) => file.path === 'src/core/errors/convert.ts');
		expect(convert?.tokens).toContain('REASON_KEY_PATTERN');
	});

	test('A4 — no builtin-class instanceof outside convert.ts + process_health.ts (section_id catches use isErrorInDomain)', () => {
		const offenders: Record<string, number> = {};
		for (const file of CORPUS) {
			if (BUILTIN_INSTANCEOF_OWNERS.includes(file.path)) continue;
			const count = countBuiltinInstanceof(file.tokens);
			if (count > 0) offenders[file.path] = count;
		}
		expect(offenders).toEqual({});
		// the four catch sites key on the section_id DOMAIN
		for (const path of [
			'src/core/section/read.ts',
			'src/core/section/read_facade.ts',
			'src/core/security/permissions.ts',
			'src/core/tools/import_conform.ts',
		]) {
			const file = CORPUS.find((entry) => entry.path === path);
			expect(file, path).toBeDefined();
			expect(file?.code).toContain("isErrorInDomain(error, 'section_id')");
		}
		// …and section_id.ts throws the family, never a builtin
		const sectionId = CORPUS.find((entry) => entry.path === 'src/core/concepts/section_id.ts');
		expect(sectionId?.tokens).not.toMatch(/throw new (TypeError|RangeError)\(/);
		expect(sectionId?.tokens).toContain('new SectionIdRefused(');
	});

	test('A8 — `toErrorEnvelope` is imported/called only by edge/failure.ts and api/dispatch.ts (plus errors/convert.ts + errors/index.ts)', () => {
		const files = engineServerFiles();
		expect(files.length).toBeGreaterThanOrEqual(ENGINE_SERVER_FLOOR);
		const byFile = new Map(files.map((entry) => [entry.file, entry.source]));
		for (const allowed of TO_ERROR_ENVELOPE_ALLOWED) {
			expect(byFile.has(allowed), `${allowed} missing from engineServerFiles()`).toBe(true);
		}
		// Non-vacuous: the definition, barrel re-export and both chokepoints are seen by the scanner.
		expect(byFile.get('src/core/errors/convert.ts')).toContain('export function toErrorEnvelope(');
		for (const caller of [
			'src/core/errors/index.ts',
			'src/core/edge/failure.ts',
			'src/core/api/dispatch.ts',
		]) {
			expect(
				toErrorEnvelopeSites(caller, byFile.get(caller) ?? '').length,
				`${caller} should reference toErrorEnvelope`,
			).toBeGreaterThan(0);
		}
		const offenders: string[] = [];
		for (const entry of files) {
			if (TO_ERROR_ENVELOPE_ALLOWED.has(entry.file)) continue;
			offenders.push(...toErrorEnvelopeSites(entry.file, entry.source));
		}
		expect(
			offenders,
			'toErrorEnvelope may only be called from src/core/edge/failure.ts or src/core/api/dispatch.ts — throw a DedaloError or call edgeFailureResponse instead',
		).toEqual([]);
	});

	test('A5/A6 — TOTAL: no raw exception text flows into data (AST dataflow census, zero, no exemption)', () => {
		expect(
			rawTextLines(RAW_TEXT),
			'RAW EXCEPTION TEXT IN DATA. The thrown value goes to the LOG (logError / reportIssue log it with the request id); the data carries a registered body (`reportIssue(error, { subsystem, subject, code })`), a vetted sentence (wireMessage) or a code. A local that is only logged later: carry the ERROR value, never its text.',
		).toEqual([]);
	});

	test('A5/A6 anti-vacuity — the census saw the corpus, the wire surfaces, the log doors and the doors it was written for', () => {
		expect(RAW_TEXT.size).toBe(CORPUS.length);
		const surfaces = wireSurfaceFiles();
		const handlers = surfaces.filter((path) => path.startsWith('src/core/api/handlers/'));
		const tools = surfaces.filter((path) => path.startsWith('tools/'));
		expect(handlers.length).toBeGreaterThanOrEqual(WIRE_SURFACE_FLOOR.handlers);
		expect(tools.length).toBeGreaterThanOrEqual(WIRE_SURFACE_FLOOR.tools);
		for (const path of [...surfaces, ...RAW_TEXT_DOORS, ...LOG_DOOR_MODULES]) {
			expect(RAW_TEXT.has(path), `${path} fell out of the census`).toBe(true);
		}
		// the log doors are DERIVED from the logger modules' exports (the writers): each has one
		for (const path of LOG_DOOR_MODULES) {
			const source = CORPUS.find((file) => file.path === path)?.source ?? '';
			expect(
				logDoorNames(parseSource(path, source)).size,
				`${path} has no log door`,
			).toBeGreaterThan(0);
		}
	});

	test(`A5/A6 anti-vacuity — the census ANALYSED the sources: every door and every catch clause opens a scope (≥ ${RAW_TEXT_SCOPE_FLOOR} corpus-wide)`, () => {
		expect(CLASS_FILES.length).toBeGreaterThanOrEqual(CLASS_FILE_FLOOR);
		const counts = [...RAW_TEXT_SCOPES.values()];
		const total = counts.reduce((sum, count) => sum + count.scopes, 0);
		expect(total).toBeGreaterThanOrEqual(RAW_TEXT_SCOPE_FLOOR);
		for (const path of RAW_TEXT_DOORS)
			expect(
				RAW_TEXT_SCOPES.get(path)?.scopes ?? 0,
				`${path} opens no caught scope`,
			).toBeGreaterThan(0);
		// PER CLAUSE: every bound catch clause of every file opened its own scope
		const skipped = [...RAW_TEXT_SCOPES]
			.filter(([, count]) => count.catchClauseScopes < count.catchClauses)
			.map(([path, count]) => `${path}: ${count.catchClauseScopes}/${count.catchClauses}`);
		expect(skipped, 'a catch clause the census opened no scope for').toEqual([]);
		const withClause = counts.filter((count) => count.catchClauses > 0).length;
		expect(counts.reduce((sum, count) => sum + count.catchClauses, 0)).toBeGreaterThanOrEqual(
			CATCH_CLAUSE_FLOOR.clauses,
		);
		expect(withClause).toBeGreaterThanOrEqual(CATCH_CLAUSE_FLOOR.files);
		// the clause counter agrees with the text: a file whose code spells a catch clause has one
		const uncounted = CORPUS.filter(
			(file) =>
				CATCH_CLAUSE.test(file.tokens) && (RAW_TEXT_SCOPES.get(file.path)?.catchClauses ?? 0) === 0,
		).map((file) => file.path);
		expect(uncounted, 'a file with a catch clause the census counted none in').toEqual([]);
		// the formatters are NOT doors: what they return is data
		const emit = CORPUS.find((file) => file.path === 'src/core/log/emit.ts')?.source ?? '';
		const doors = logDoorNames(parseSource('src/core/log/emit.ts', emit));
		expect(doors.has('emit')).toBe(true);
		expect(doors.has('renderLine')).toBe(false);
	});
});

describe('B. source ratchets (shrink-only, frozen per file)', () => {
	test('B1 — hand-built failure literals (`ok:false` + msg/errors/error) may only shrink', () => {
		const measured = measure((file) => countFailureLiterals(file.tokens));
		const drift = driftAgainst(measured, FAILURE_LITERAL_BASELINE);
		expect(
			drift.regressions,
			`FAILURE LITERALS GREW. A failure is a THROWN DedaloError (the converter makes the body); an INTERNAL outcome shape must not spell the envelope. Measured:\n${JSON.stringify(measured, null, 1)}`,
		).toEqual([]);
		expect(
			drift.stale,
			'STALE RATCHET: a file shrank — lower its entry in FAILURE_LITERAL_BASELINE in the same commit',
		).toEqual([]);
	});

	test('B2 — prose in `errors: [ … ]` literals may only shrink', () => {
		const measured = measure((file) => countProseErrors(file.code));
		const drift = driftAgainst(measured, PROSE_ERRORS_BASELINE);
		expect(
			drift.regressions,
			`PROSE IN errors[] GREW. The machine channel carries CODES; a sentence belongs to a label. Measured:\n${JSON.stringify(measured, null, 1)}`,
		).toEqual([]);
		expect(
			drift.stale,
			'STALE RATCHET: a file shrank — lower its entry in PROSE_ERRORS_BASELINE in the same commit',
		).toEqual([]);
	});
});

describe('C. vocabulary totality', () => {
	test('C1 — every registered code is referenced in src/ or tools/, or carries a `reason`', () => {
		const orphans = ERROR_CODES.filter(
			(code) => !isCodeReferenced(code, REFERENCE_CORPUS) && specOf(code).reason === undefined,
		);
		expect(
			orphans,
			'ORPHAN CODES: nothing throws them — delete the row, or add a `reason` (a named exemption)',
		).toEqual([]);
	});

	test('C1b — a `reason` is a real sentence', () => {
		for (const code of ERROR_CODES) {
			const reason = specOf(code).reason;
			if (reason === undefined) continue;
			expect(reason.length, code).toBeGreaterThan(20);
		}
	});

	test('C1c — a `reason` exempts only a code nothing throws (else C1 would be blind to its throw sites)', () => {
		const reasoned = ERROR_CODES.filter((code) => specOf(code).reason !== undefined);
		expect(reasoned.length).toBeGreaterThan(0); // non-vacuous: the exemption vocabulary exists
		const stale = reasoned.filter((code) => isCodeReferenced(code, REFERENCE_CORPUS));
		expect(
			stale,
			'STALE EXEMPTION: these codes carry a `reason` but src/ or tools/ references them — move the text into a comment above the row, so C1 depends on the real throw sites',
		).toEqual([]);
	});

	test('C3 — db.statement_timeout is raised only by the enumerated raisers (registry note)', () => {
		// The registry row names its raisers; a new door that mints the code (its
		// own budget) must be added here AND to that note, never silently.
		const RAISERS = [
			'src/ai/rag/vector_pool.ts',
			'src/core/db/statement_policy.ts',
			'src/core/search/relation_targets.ts',
			'src/core/search/search_statement.ts',
			'src/diffusion/export/selection_cursor.ts',
		];
		const mints = /new\s+DedaloError\(\s*['"`]db\.statement_timeout['"`]/;
		const raisers = CORPUS.filter((file) => mints.test(file.code)).map((file) => file.path);
		expect(raisers).toEqual(RAISERS);
		// …and the note names every one of them (the registry row is their index).
		const registry = readFileSync(join(REPO_ROOT, 'src/core/errors/registry.ts'), 'utf8');
		for (const path of RAISERS) {
			expect({ path, named: registry.includes(path.replace(/^src\/(core\/)?/, '')) }).toEqual({
				path,
				named: true,
			});
		}
	});

	test('C4 — a construction gives every detail its label is written with (RDA-1177)', () => {
		const found = CORPUS.map((file) => [file.path, unfilledDetails(file.source)] as const).filter(
			([, missing]) => missing.length > 0,
		);
		expect(Object.fromEntries(found)).toEqual(UNFILLED_DETAILS);
	});

	test('C5 — a sentence written for the user is on a code that sends it (RDA-1180)', () => {
		const found = CORPUS.map((file) => [file.path, unsentSentences(file.source)] as const).filter(
			([, codes]) => codes.length > 0,
		);
		expect(Object.fromEntries(found)).toEqual(
			Object.fromEntries(
				Object.entries(UNSENT_SENTENCES).map(([path, { codes }]) => [path, codes]),
			),
		);
	});

	test('C2 — every code the CLIENT speaks resolves to the registry (or is client.*)', () => {
		const policyCodes = codeLiterals(readRepoFile(CLIENT_POLICY_FILE));
		expect(policyCodes.length).toBeGreaterThan(5); // non-vacuous: the policy table has entries
		const unresolved: string[] = [];
		for (const code of policyCodes)
			if (!resolves(code)) unresolved.push(`${CLIENT_POLICY_FILE}: ${code}`);
		const mintingFiles = clientMintingFiles();
		expect(mintingFiles.length).toBeGreaterThan(3); // api_error.js, api_transport.js, data_manager.js at least
		for (const path of mintingFiles) {
			for (const code of mintedCodes(readRepoFile(path))) {
				if (!resolves(code)) unresolved.push(`${path}: ${code}`);
			}
		}
		expect(
			unresolved,
			'a client code string must be a registry code (register it with a `reason` if the browser mints it) or `client.*`',
		).toEqual([]);
	});
});

describe.if(DB_READY)(
	'D. runtime leg — every registered (class, action) pair converts a throw',
	() => {
		const quiet = { error: console.error, warn: console.warn, info: console.info };
		const previousDebug = process.env.DEDALO_DEBUG_API_ERRORS;
		let context: {
			requestId: string;
			clientIp: string;
			session: unknown;
			csrfCandidate: string | null;
		};

		beforeAll(() => {
			process.env.DEDALO_DEBUG_API_ERRORS = 'false';
			console.error = () => {};
			console.warn = () => {};
			console.info = () => {};
			const token = createSession(-1, 'root', true);
			const session = getSession(token);
			context = {
				requestId: 'error-taxonomy-tripwire',
				clientIp: '127.0.0.1',
				session,
				csrfCandidate: session?.csrfToken ?? null,
			};
		});
		afterAll(() => {
			if (previousDebug === undefined) delete process.env.DEDALO_DEBUG_API_ERRORS;
			else process.env.DEDALO_DEBUG_API_ERRORS = previousDebug;
			console.error = quiet.error;
			console.warn = quiet.warn;
			console.info = quiet.info;
		});

		test('a handler throw → schema-valid envelope, ok:false, non-2xx, registry status (all pairs)', async () => {
			const pairs = listRegisteredActions();
			expect(pairs.length).toBeGreaterThan(50); // non-vacuous: the registry is populated
			const failures: string[] = [];
			for (const { apiClass, action } of pairs) {
				const table = actionTableFor(apiClass);
				if (table === undefined) {
					failures.push(`${apiClass}: no table`);
					continue;
				}
				const original = table[action];
				table[action] = async () => {
					throw new DedaloError('resource.conflict', { publicMessage: 'probe' });
				};
				try {
					const result = await dispatchRqo(
						{ action, dd_api: apiClass, options: {} } as Rqo,
						context as never,
					);
					const parsed = apiEnvelopeSchema.safeParse(result.body);
					if (!parsed.success)
						failures.push(`${apiClass}::${action}: body fails apiEnvelopeSchema`);
					if (result.body.ok !== false) failures.push(`${apiClass}::${action}: ok !== false`);
					if (result.status >= 200 && result.status < 300)
						failures.push(`${apiClass}::${action}: 2xx on failure (${result.status})`);
					// a pre-auth gate may refuse FIRST with
					// its own code; either way the status is the registry status of the code
					const code = (result.body as { error?: { code?: ErrorCode } }).error?.code;
					if (code === undefined || !Object.hasOwn(ERROR_REGISTRY, code)) {
						failures.push(`${apiClass}::${action}: unregistered code ${String(code)}`);
					} else if (ERROR_REGISTRY[code].status !== result.status) {
						failures.push(
							`${apiClass}::${action}: status ${result.status} ≠ registry ${ERROR_REGISTRY[code].status} for ${code}`,
						);
					}
				} finally {
					if (original === undefined) delete table[action];
					else table[action] = original;
				}
			}
			expect(failures).toEqual([]);
		});
	},
);

describe('E. anti-vacuity — every matcher fires on a synthetic offender', () => {
	test('A1 builder call', () => {
		expect(countBuilderCalls("return denied(403, 'x');")).toBe(1);
		expect(countBuilderCalls('throw notAuthorized();')).toBe(1);
		expect(countBuilderCalls('return failed(ctx, "no");')).toBe(1);
		// member access and longer identifiers are NOT calls of the builder
		expect(countBuilderCalls('report.failed(1); const isDenied = denied2(1);')).toBe(0);
		expect(countBuilderCalls('`${n} rebuild(s) failed (kept)`')).toBe(0);
	});
	test('A2 result:false', () => {
		expect(countResultFalse('return { result: false, msg: "x" };')).toBe(1);
		expect(countResultFalse('return { result: data };')).toBe(0);
		expect(countResultKeys('return { ...x, result: data };')).toBe(1);
		expect(countResultKeys('const { result } = outcome; return { result };')).toBe(2);
		expect(countResultKeys('return outcome.result;')).toBe(0);
		expect(countResultKeys('const result_options = 1;')).toBe(0);
	});
	test('A3 debug key', () => {
		expect(countDebugKeys('const body = { debug: { stack } };')).toBe(1);
		expect(countDebugKeys('return { code, ...(debug === undefined ? {} : { debug }) };')).toBe(1);
		expect(countDebugKeys('const x = env.debug; obj.debug: 1; const debug = 1;')).toBe(0);
	});
	test('A7 reason_key key write', () => {
		const view = (raw: string) => ({
			code: stripComments(raw),
			tokens: stripComments(raw, { blankStrings: true }),
		});
		expect(countReasonKeyWrites(view("throw x({ details: { reason_key: 'a' } });"))).toBe(1);
		expect(countReasonKeyWrites(view("const d = { 'reason_key': 'a' };"))).toBe(1);
		expect(countReasonKeyWrites(view('const reason_key = 1; return { reason_key };'))).toBe(1);
		// not writes: a property read, the details_keys entry, a sentence that mentions the key, a comment
		expect(countReasonKeyWrites(view('return error.details.reason_key;'))).toBe(0);
		expect(countReasonKeyWrites(view("details_keys: ['reason_key'],"))).toBe(0);
		expect(countReasonKeyWrites(view("const why = 'bad reason_key: x';"))).toBe(0);
		expect(countReasonKeyWrites(view('// reason_key: documented here\nconst a = 1;'))).toBe(0);
		// the legal home
		expect(REASON_KEY_HOME.test('tools/tool_uca_maps/server/index.ts')).toBe(true);
		expect(REASON_KEY_HOME.test('tools/tool_uca_maps/js/tool_uca_maps.ts')).toBe(false);
		expect(REASON_KEY_HOME.test('src/core/tools/dispatch.ts')).toBe(false);
	});
	test('A4 builtin instanceof', () => {
		expect(countBuiltinInstanceof('if (error instanceof TypeError) return null;')).toBe(1);
		expect(countBuiltinInstanceof('if (error instanceof DedaloError) return null;')).toBe(0);
	});
	test('A8 toErrorEnvelope AST caller gate (planted positive controls)', () => {
		const check = (source: string) => toErrorEnvelopeSites('src/zz/probe.ts', source);
		expect(check("import { toErrorEnvelope } from '../core/errors/convert.ts';")).toEqual([
			'src/zz/probe.ts:1 import',
		]);
		expect(check("import { toErrorEnvelope as wrap } from '../core/errors/convert.ts';")).toEqual([
			'src/zz/probe.ts:1 import',
		]);
		expect(check("export { toErrorEnvelope } from '../core/errors/convert.ts';")).toEqual([
			'src/zz/probe.ts:1 reexport',
		]);
		expect(check('const r = toErrorEnvelope(err, { requestId });')).toEqual([
			'src/zz/probe.ts:1 call',
		]);
		expect(check('const r = errs.toErrorEnvelope(err, { requestId });')).toEqual([
			'src/zz/probe.ts:1 member',
		]);
		expect(check("const r = errs['toErrorEnvelope'](err, { requestId });")).toEqual([
			'src/zz/probe.ts:1 member',
		]);
		expect(
			check("const { toErrorEnvelope: fn } = await import('../core/errors/convert.ts');"),
		).toEqual(['src/zz/probe.ts:1 destructure']);
		// Ignored: comments, string literals, type-only imports/re-exports.
		expect(check('// toErrorEnvelope(err, ctx)')).toEqual([]);
		expect(check("const note = 'use toErrorEnvelope';")).toEqual([]);
		expect(check("import type { toErrorEnvelope } from '../core/errors/convert.ts';")).toEqual([]);
		expect(check("export type { toErrorEnvelope } from '../core/errors/convert.ts';")).toEqual([]);
	});
	/** One planted module, its census (the log module beside it, so `logError` is a door). */
	const PLANT_LOG = {
		path: 'src/core/errors/log.ts',
		source: 'export function logError(e: unknown, o: unknown) {}',
	};
	/** A log module with a WRITER (`emit`) and a FORMATTER (`renderLine`, returns its text). */
	const PLANT_EMIT = {
		path: 'src/core/log/emit.ts',
		source:
			'export function renderLine(event: { message: string }): string { return `[x] ${event.message}`; }\nexport function emit(event: unknown): void { write(renderLine(event as never)); }',
	};
	const plant = (source: string, extra: { path: string; source: string }[] = []) =>
		(
			rawTextCensus([{ path: 'src/zz/a.ts', source }, PLANT_LOG, PLANT_EMIT, ...extra]).get(
				'src/zz/a.ts',
			) ?? []
		).map((site) => site.sink);
	const red: [string, string, string[]][] = [
		['any name', 'try { x() } catch (oops) { return { msg: oops.message }; }', ['property']],
		['stack', 'try { x() } catch (e) { out.push(e.stack); }', ['push']],
		['String', 'try { x() } catch (e) { return [String(e)]; }', ['element']],
		['template', 'try { x() } catch (e) { report.detail = `failed: ${e}`; }', ['assign']],
		['concat', "try { x() } catch (e) { return { m: 'x ' + e }; }", ['property']],
		['toString', 'try { x() } catch (e) { return { m: e.toString() }; }', ['property']],
		[
			'as Error',
			'try { x() } catch (e) { return { m: (e as Error).message.slice(0, 80) }; }',
			['property'],
		],
		[
			'local',
			'try { x() } catch (e) { const text = e instanceof Error ? e.message : String(e); errors.push(text); }',
			['push'],
		],
		[
			'after catch',
			'function f() { let note = ""; try { x() } catch (e) { note = e.message; } return { note }; }',
			['property'],
		],
		['rejection handler', 'const r = p.catch((e) => e.message);', ['return']],
		['then rejection', 'p.then(ok, (e) => { list.push(`${e}`); });', ['push']],
		[
			'local helper',
			'function textOf(v: unknown) { return v instanceof Error ? v.message : String(v); } try { x() } catch (e) { return { m: textOf(e) }; }',
			['property'],
		],
		[
			'param flow',
			'function report(list: string[], err: unknown) { list.push(String(err)); } try { x() } catch (e) { report(out, e); }',
			['push'],
		],
		[
			'param flow of a helper’s text (RDA-721)',
			'function textOf(v: unknown) { return String(v); } function report(list: string[], text: string) { list.push(text); } try { x() } catch (e) { report(out, textOf(e)); }',
			['push'],
		],
		[
			'param flow after the catch (RDA-721)',
			'function report(list: string[], text: string) { list.push(text); } function f() { let last = ""; try { x() } catch (e) { last = (e as Error).message; } report(out, last); }',
			['push'],
		],
		[
			'carrier',
			'function report(input: { error: unknown }) { const { error } = input; out.push({ msg: `${error}` }); } try { x() } catch (e) { report({ error: e }); }',
			['property'],
		],
		[
			'carrier member',
			'function report(input: { error: unknown }) { out.push({ msg: String(input.error) }); } try { x() } catch (e) { report({ error: e }); }',
			['property'],
		],
		[
			'destructured param',
			'function report({ error }: { error: unknown }) { return { msg: String(error) }; } try { x() } catch (e) { report({ error: e }); }',
			['property'],
		],
		[
			'raw TEXT passed to a refusal helper whose parameter becomes a publicMessage',
			"function refuse(detail: string): never { throw new DedaloError('request.invalid', { message: detail, publicMessage: detail }); } try { x() } catch (e) { refuse(`not readable JSON (${(e as Error).message})`); }",
			['property'],
		],
		[
			'raw text through a TEXT helper (a mask/first-line transform of its parameter)',
			"function mask(text: string) { return text.replace(/secret/g, '***').trim(); } try { x() } catch (e) { return { line: mask(String(e)) }; }",
			['property'],
		],
		[
			"an ELEMENT of raw text through a first-line helper (`split()[0] ?? ''`)",
			"function firstLine(text: string) { return text.split('\\n')[0] ?? ''; } try { x() } catch (e) { return { reason: firstLine(String(e)) }; }",
			['property'],
		],
		[
			'Bun.inspect prints the error whole',
			'try { x() } catch (e) { return { detail: Bun.inspect(e) }; }',
			['property'],
		],
		[
			'publicMessage is the wire (a public code speaks it)',
			"try { x() } catch (e) { throw new DedaloError('request.invalid', { message: e.message, publicMessage: e.message }); }",
			['property'],
		],
		[
			'publicMessage through a text local, in a refusal built by a helper',
			"function refuse(s: string) { return s; } try { x() } catch (e) { const why = String(e); throw new DedaloError('request.invalid', { publicMessage: `CSV refused: ${why}` }); }",
			['property'],
		],
		[
			'details is the wire',
			"try { x() } catch (e) { throwLater(new DedaloError('c', { details: { why: e.message } })); }",
			['property'],
		],
		[
			'an ALIAS of the value',
			'try { x() } catch (e) { const err = e as Error; out.push(err.message); }',
			['push'],
		],
		[
			'the value NORMALISED to an Error',
			'try { x() } catch (e) { const err = e instanceof Error ? e : new Error(String(e)); return { msg: err.message }; }',
			['property'],
		],
		[
			'a DESTRUCTURED catch parameter',
			'try { x() } catch ({ message }) { return { msg: message }; }',
			['property'],
		],
		[
			'the value assigned to an OUTER binding, read as text after the catch',
			'function f() { let failure: unknown; try { x() } catch (e) { failure = e; } return { msg: String(failure) }; }',
			['property'],
		],
		[
			'a retry loop keeps the LAST error and reports its message',
			'async function f(us: string[]) { let lastError: unknown; for (const u of us) { try { await g(u); return { ok: true }; } catch (e) { lastError = e as Error; } } return { ok: false, error: (lastError as Error).message }; }',
			['property'],
		],
		[
			'a DRIVER field of an unknown value (`detail` — row values) is text',
			'try { x() } catch (e) { return { why: (e as { detail?: string }).detail }; }',
			['property'],
		],
		[
			'a field read under a NAME check (`.name ===`), not a class narrowing',
			"try { x() } catch (e) { if ((e as Error).name === 'KitBuildError') return { r: (e as { reason: string }).reason }; throw e; }",
			['property'],
		],
		[
			'a field read under instanceof a class the corpus does NOT declare (a driver error)',
			'try { x() } catch (e) { if (e instanceof PgError) return { why: e.detail }; throw e; }',
			['property'],
		],
		[
			'raw text WRAPPED into a corpus class that copies its argument into a field',
			'class VError extends Error { verdict: string; constructor(m: string) { super(m); this.verdict = `profile: ${m}`; } } try { x() } catch (e) { throw new VError((e as Error).message); }',
			['field'],
		],
		[
			'raw text into a PARAMETER PROPERTY of a corpus class',
			'class Refused { constructor(readonly reason: string) {} } try { x() } catch (e) { return new Refused(String(e)); }',
			['field'],
		],
		[
			'a copying construction under THROW, whatever the class is called',
			'class Refused { constructor(readonly key: string) {} } try { x() } catch (e) { throw new Refused(String(e)); }',
			['field'],
		],
		[
			'an INHERITED copying constructor (a subclass without its own)',
			'class Base { constructor(readonly why: string) {} } class Sub extends Base {} try { x() } catch (e) { return new Sub(String(e)); }',
			['field'],
		],
		[
			'a parameter typed as the class but given a CAST, not a narrowing',
			"class Held extends Error { reason = 'held'; } function said(error: Held) { return { reason: error.reason }; } try { x() } catch (e) { return said(e as Held); }",
			['property'],
		],
		[
			'a catch binding that SHADOWS an outer narrowed name',
			"class Held extends Error { reason = 'held'; } function f(e: unknown) { if (e instanceof Held) { try { x() } catch (e) { return { reason: e.reason }; } } }",
			['property'],
		],
		[
			'a DESTRUCTURED field (not message/stack) in the body',
			'try { x() } catch (e) { const { detail } = e as { detail: string }; return { detail }; }',
			['property'],
		],
		[
			'a DESTRUCTURED field in the catch clause',
			'try { x() } catch ({ detail }) { return { detail }; }',
			['property'],
		],
		[
			'a member of the LOG-ONLY coordinates, under narrowing',
			'try { x() } catch (e) { if (isDedaloError(e)) return { why: e.coordinates?.why }; throw e; }',
			['property'],
		],
		[
			'the log-only coordinates handed to a parameter, read there',
			'function line(c: unknown) { return { why: (c as { why?: string }).why }; } try { x() } catch (e) { if (isDedaloError(e)) return line(e.coordinates); throw e; }',
			['property'],
		],
		[
			'the narrowing in the WRONG branch (`if (e instanceof X) throw; else read`)',
			"class Held extends Error { reason = 'held'; } try { x() } catch (e) { if (e instanceof Held) { throw e; } else { return { reason: e.reason }; } }",
			['property'],
		],
		[
			'a field read as the `||` operand (no narrowing)',
			"class Held extends Error { reason = 'held'; } try { x() } catch (e) { return e instanceof Held || { reason: e.reason }; }",
			['property'],
		],
		[
			'a type guard over ANOTHER name',
			'try { x() } catch (e) { const other = e; if (isDedaloError(other)) return { label: e.publicMessage }; throw e; }',
			['property'],
		],
		[
			'a `typeof` test to STRING (text stays text)',
			"try { x() } catch (e) { const v = (e as { extra?: unknown }).extra; return typeof v === 'string' ? { v } : null; }",
			['property'],
		],
		[
			'membership of a set that is NOT a module constant (a parameter)',
			'function f(allowed: Set<string>) { try { x() } catch (e) { const r = (e as { reason?: string }).reason; return r !== undefined && allowed.has(r) ? { r } : null; } }',
			['property'],
		],
		[
			'a member path tested to STRING',
			"try { x() } catch (e) { const c = (e as { coordinates?: { status?: unknown } }).coordinates; return { s: typeof c?.status === 'string' ? c.status : null }; }",
			['property'],
		],
		[
			'an ARRAY field of an unknown value through `map` / `join`',
			"try { x() } catch (e) { const issues = (e as { issues: { message: string }[] }).issues; return { msg: issues.map((i) => i.message).join('\\n') }; }",
			['property'],
		],
		[
			'a spread WIRE key (`details`) of an error construction',
			"try { x() } catch (e) { const d = new DedaloError('c', { message: 'x', ...(ok ? {} : { details: { why: String(e) } }) }); fail(d); }",
			['property'],
		],
		[
			'a destructure in the body',
			'try { x() } catch (e) { const { message } = e as Error; out.push(message); }',
			['push'],
		],
		[
			'a member STORE then its read',
			'function f() { const watch = { error: null as unknown }; try { x() } catch (e) { watch.error = e; } return { msg: String(watch.error) }; }',
			['property'],
		],
		[
			'the CAUSE chain',
			'try { x() } catch (e) { return { msg: (e as Error).cause?.message }; }',
			['property'],
		],
		[
			'an error LISTENER',
			"stream.on('error', (err) => { state.lines.push(err.message); });",
			['push'],
		],
		[
			'an AWAITED helper',
			'async function say(e: Error) { return e.message; } async function f() { try { x() } catch (e) { return { msg: await say(e) }; } }',
			['property'],
		],
		[
			'a SPREAD of its lines',
			"try { x() } catch (e) { errors.push(...e.message.split('\\n')); }",
			['push'],
		],
		['an optional call', 'try { x() } catch (e) { report?.push(e.message); }', ['push']],
		[
			'an optional call that passes it on',
			'function keep(t: string) { out.push(t); } try { x() } catch (e) { keep?.(e.message); }',
			['push'],
		],
		[
			'a YIELDED frame',
			'function* f() { try { x() } catch (e) { yield `data: ${e.message}`; } }',
			['yield'],
		],
		[
			'a helper whose parameter has a DEFAULT',
			'function say(e: unknown = null) { return String(e); } try { x() } catch (e) { return { msg: say(e) }; }',
			['property'],
		],
		[
			'a parameter with a DEFAULT, landed in the callee',
			"function keep(t = '') { out.push(t); } try { x() } catch (e) { keep(e.message); }",
			['push'],
		],
		['a Map.set', 'try { x() } catch (e) { report.set(id, e.message); }', ['call']],
		['a Response body', 'try { x() } catch (e) { return new Response(e.message); }', ['call']],
		[
			'a stream frame',
			'try { x() } catch (e) { controller.enqueue(`data: ${e.message}`); }',
			['call'],
		],
		[
			'a worker message',
			'try { x() } catch (e) { postMessage({ error: e.message }); }',
			['property'],
		],
		[
			'raw TEXT carried in an object into a refusal helper that speaks it',
			"function refuse(o: { detail: string }): never { throw new DedaloError('request.invalid', { publicMessage: `refused: ${o.detail}` }); } try { x() } catch (e) { throw refuse({ detail: (e as Error).message }); }",
			['property'],
		],
		[
			'a log module FORMATTER is data, not a door',
			"import { renderLine } from '../core/log/emit.ts'; try { x() } catch (e) { return { detail: renderLine({ message: e.message }) }; }",
			['property'],
		],
	];
	for (const [name, source, sinks] of red)
		test(`A5/A6 plant RED — ${name}`, () => expect(plant(source) as string[]).toEqual(sinks));
	const green: [string, string][] = [
		[
			'an AUTHORED verdict field (typed apart from .message)',
			"class ProfileError extends Error { verdict = 'fixed'; } try { x() } catch (e) { if (e instanceof ProfileError) return { warning: e.verdict }; throw e; }",
		],
		[
			'a text helper fed a FIXED sentence',
			"function mask(text: string) { return text.trim(); } try { x() } catch (e) { return { line: mask('could not read the file') }; }",
		],
		['console', 'try { x() } catch (e) { console.warn(`[x] ${e.message}`); }'],
		[
			'log door',
			"import { logError } from '../core/errors/log.ts'; try { x() } catch (e) { logError(e, { m: e.message }); }",
		],
		['throw', 'try { x() } catch (e) { throw new Error(`wrapped: ${e.message}`); }'],
		[
			'dedalo log fields',
			"try { x() } catch (e) { const d = new DedaloError('c', { message: e.message, cause: e, coordinates: { step: String(e) } }); fail(d); }",
		],
		[
			'error own field',
			'try { x() } catch (e) { const copy = new Error("x"); copy.stack = e.stack; keep(copy); }',
		],
		['not caught', 'const parsed = schema.safeParse(v); return { msg: parsed.error.message };'],
		['comparison', "try { x() } catch (e) { return { retry: e.message === 'busy' }; }"],
		['length', 'try { x() } catch (e) { return { n: e.message.length }; }'],
		['bare value', 'try { x() } catch (e) { return { error: e }; }'],
		[
			'label helper',
			"function line(label: string, v: unknown) { console.error(`${label}: ${String(v)}`); return `${label}: done`; } try { x() } catch (e) { out.push(line('cover', e)); }",
		],
		['includes', "try { x() } catch (e) { return { busy: e.message.includes('busy') }; }"],
		[
			'a log module WRITER is a door',
			"import { emit } from '../core/log/emit.ts'; try { x() } catch (e) { emit({ message: e.message }); }",
		],
		[
			'an alias that is only logged',
			'try { x() } catch (e) { const err = e as Error; console.error(err.message); }',
		],
		[
			'a corpus class field, read under instanceof',
			"class Held extends Error { detail = 'held'; } try { x() } catch (e) { if (e instanceof Held) return { detail: e.detail }; throw e; }",
		],
		[
			'a corpus class field, read after an early-exit guard (`a || !(e instanceof X)`)',
			"class Held extends Error { reason = 'held'; } function f(stamped: boolean) { try { x() } catch (e) { if (!stamped || !(e instanceof Held)) throw e; return { reason: e.reason }; } }",
		],
		[
			'a corpus class field, read under a corpus TYPE GUARD',
			"class Held extends Error { reason = 'held'; } function isHeld(v: unknown): v is Held { return v instanceof Held; } try { x() } catch (e) { return isHeld(e) ? { reason: e.reason } : null; }",
		],
		[
			'a corpus class field, read through a parameter every call passes a NARROWED value',
			"class Held extends Error { reason = 'held'; } function said(error: Held) { return { reason: error.reason }; } try { x() } catch (e) { if (e instanceof Held) return said(e); throw e; }",
		],
		[
			'the narrowing in the else branch of a DENIAL',
			"class Held extends Error { reason = 'held'; } try { x() } catch (e) { if (!(e instanceof Held)) { throw e; } else { return { reason: e.reason }; } }",
		],
		[
			'a field read as the `&&` operand after the test',
			"class Held extends Error { reason = 'held'; } try { x() } catch (e) { return e instanceof Held && { reason: e.reason }; }",
		],
		[
			'a DedaloError field under the isDedaloError guard',
			'try { x() } catch (e) { if (isDedaloError(e)) return { label: e.publicMessage }; throw e; }',
		],
		[
			'a DESTRUCTURE of a narrowed value',
			"class Held extends Error { reason = 'held'; } try { x() } catch (e) { if (!(e instanceof Held)) throw e; const { reason } = e; return { reason }; }",
		],
		[
			'an inherited constructor that hands its argument ONLY to super',
			'class Base extends Error { constructor(m: string) { super(m); } } class Sub extends Base {} try { x() } catch (e) { throw new Sub(String(e)); }',
		],
		[
			'a `typeof` test to NUMBER (a number is not text)',
			"try { x() } catch (e) { const v = (e as { extra?: unknown }).extra; return typeof v === 'number' ? { v } : null; }",
		],
		[
			"membership of the module's own CLOSED set",
			"const REASONS: ReadonlySet<string> = new Set(['busy']); try { x() } catch (e) { const r = (e as { reason?: string }).reason; return r !== undefined && REASONS.has(r) ? { r } : null; }",
		],
		[
			'a member path tested to NUMBER',
			"try { x() } catch (e) { const c = (e as { coordinates?: { status?: unknown } }).coordinates; return { s: typeof c?.status === 'number' ? c.status : null }; }",
		],
		[
			'an ARRAY field of a NARROWED value through `map` / `join`',
			"class Refusal extends Error { issues: string[] = []; } try { x() } catch (e) { if (!(e instanceof Refusal)) throw e; return { msg: e.issues.map((i) => i.trim()).join(',') }; }",
		],
		[
			'a spread LOG key (`coordinates`) of an error construction',
			"try { x() } catch (e) { const d = new DedaloError('c', { message: 'x', ...(ok ? {} : { coordinates: { why: String(e) } }) }); fail(d); }",
		],
		[
			'an IDENTITY member of an unknown value (code, name, status)',
			'try { x() } catch (e) { return { code: (e as { code?: string }).code, kind: (e as Error).name }; }',
		],
		[
			'a corpus class whose constructor hands its argument ONLY to super (the log)',
			'class Wrap extends Error { constructor(m: string) { super(m); } } try { x() } catch (e) { throw new Wrap(String(e)); }',
		],
	];
	for (const [name, source] of green)
		test(`A5/A6 plant GREEN — ${name}`, () => expect(plant(source)).toEqual([]));
	test('A5/A6 plant — a class declared in a CLASS FILE (publication/, install/) is trusted; undeclared is not', () => {
		const source =
			"import { LayoutError } from '../../publication/zz_layout.ts'; try { x() } catch (e) { if (e instanceof LayoutError) return { field: e.field }; throw e; }";
		const layout = {
			path: 'publication/zz_layout.ts',
			source: "export class LayoutError extends Error { field = 'zzerrtax'; }",
		};
		const census = (classFiles: { path: string; source: string }[]) =>
			(
				rawTextCensus([{ path: 'src/zz/a.ts', source }, PLANT_LOG], undefined, classFiles).get(
					'src/zz/a.ts',
				) ?? []
			).map((site) => site.sink);
		expect(census([layout])).toEqual([]);
		expect(census([])).toEqual(['property']);
	});

	test('A5/A6 plant — a helper and a parameter across a relative import', () => {
		const helper = {
			path: 'src/zz/text.ts',
			source:
				'export function errorText(v: unknown): string { return v instanceof Error ? v.message : String(v); }\nexport function note(list: string[], v: unknown) { list.push(`${v}`); }',
		};
		const src =
			"import { errorText as t, note } from './text.ts';\ntry { x() } catch (e) { out.push({ m: t(e) }); }\ntry { y() } catch (f) { note(out, f); }";
		const census = rawTextCensus([{ path: 'src/zz/a.ts', source: src }, helper, PLANT_LOG]);
		expect(census.get('src/zz/a.ts')?.map((s) => s.sink)).toEqual(['property']);
		expect(census.get('src/zz/text.ts')?.map((s) => s.sink)).toEqual(['push']);
	});
	test('A5/A6 plant — the derivation of the wire surfaces is a real parse', () => {
		expect(wireSurfaceFiles()).toContain('src/core/api/handlers/dd_tools_api.ts');
		expect(wireSurfaceFiles()).toContain('tools/tool_time_machine/server/index.ts');
	});
	test('B1 failure literal window', () => {
		expect(countFailureLiterals('return {\n\tok: false,\n\tmsg: "x",\n};')).toBe(1);
		expect(countFailureLiterals('return { ok: false, error: body };')).toBe(1);
		expect(countFailureLiterals('const health = { ok: false, checkedAt: 0 };')).toBe(0);
		// blanked strings: a message that mentions the shape is not a hit
		expect(
			countFailureLiterals(stripComments("log('answers ok: false, msg')", { blankStrings: true })),
		).toBe(0);
	});
	test('B2 prose errors', () => {
		expect(countProseErrors("errors: ['process file not found'],")).toBe(1);
		expect(countProseErrors("errors: ['Invalid'],")).toBe(1);
		expect(countProseErrors("errors: ['not_found'],")).toBe(0);
		expect(countProseErrors('errors: [reason],')).toBe(0);
	});
	test('C1 reference detection', () => {
		expect(isCodeReferenced('perm.denied', "throw new DedaloError('perm.denied')")).toBe(true);
		expect(isCodeReferenced('external.timeout', 'super(`external.${kind}`)')).toBe(true);
		expect(isCodeReferenced('perm.denied', "throw new DedaloError('perm.out_of_scope')")).toBe(
			false,
		);
	});
	test('C4 details of a construction', () => {
		const make = (options: string) =>
			unfilledDetails(`throw new DedaloError('tool.too_many_items'${options});`);
		expect(make('')).toEqual(['tool.too_many_items: count, limit']);
		expect(make(", { publicMessage: 'x' }")).toEqual(['tool.too_many_items: count, limit']);
		expect(make(', { details: { count: 1 } }')).toEqual(['tool.too_many_items: limit']);
		for (const complete of [
			', { details: { count: 1, limit } }',
			', { details }',
			', { ...rest }',
			', options',
		])
			expect(make(complete)).toEqual([]);
	});
	test('C5 a sentence on a code that does not send it', () => {
		const make = (code: string, options: string) =>
			unsentSentences(`throw new DedaloError(${code}, ${options});`);
		expect(make("'perm.denied'", "{ publicMessage: 'x' }")).toEqual(['perm.denied']);
		expect(make("a ? 'perm.denied' : 'request.invalid'", '{ publicMessage: x }')).toEqual([
			'perm.denied',
		]);
		expect(make('code', "{ message: 'y', publicMessage }")).toEqual(['?']);
		expect(make("'request.invalid'", "{ publicMessage: 'x' }")).toEqual([]);
		expect(make("'perm.denied'", "{ message: 'x' }")).toEqual([]);
	});
	test('C2 client code extraction + resolution', () => {
		expect(codeLiterals("'auth.not_logged': {a:1}, 'perm.*': {}, 'zzz.nope': {}")).toEqual([
			'auth.not_logged',
			'perm.*',
			'zzz.nope',
		]);
		expect(mintedCodes("new ApiError({\n\tcode: 'zzz.minted',\n\tmessage: 'x'\n})")).toEqual([
			'zzz.minted',
		]);
		expect(resolves('zzz.nope')).toBe(false);
		expect(resolves('zzz.*')).toBe(false);
		expect(resolves('client.network')).toBe(true);
		expect(resolves('perm.*')).toBe(true);
	});
	test('drift detection', () => {
		expect(driftAgainst({ 'a.ts': 2 }, { 'a.ts': 1 }).regressions).toEqual(['a.ts: 2 > 1']);
		expect(driftAgainst({ 'b.ts': 1 }, {}).regressions).toEqual(['b.ts: 1 > 0']);
		expect(driftAgainst({}, { 'a.ts': 1 }).stale).toHaveLength(1);
		expect(driftAgainst({ 'a.ts': 1 }, { 'a.ts': 1 })).toEqual({ regressions: [], stale: [] });
	});
});
