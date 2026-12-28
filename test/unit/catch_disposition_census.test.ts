/**
 * CATCH-DISPOSITION CENSUS (plan CODE_QUALITY_PLAN.md Q1.2) — every swallowed failure
 * states WHICH swallow it is, and the ones that predate the rule may only shrink.
 *
 * engineering/CONVENTIONS.md §1: the default is to propagate. A handler that SWALLOWS —
 * it can complete without throwing, and without returning or recording a value that
 * carries the error — has exactly one disposition from a closed set: a
 * `// swallow:probe <reason>` or `// swallow:cleanup <reason>` comment in the handler, or
 * a `reportDegraded(...)` call bound to src/core/errors/swallow.ts. (`ignoreRejection(p)`
 * replaces a `.catch(() => {})` handler outright.) Before this gate the rule was prose
 * with no tripwire — a DEC-12 violation the 2026-12-19 audit named.
 *
 * WHAT IS MEASURED, structurally (scripts/lib/source_census.ts, Babel AST): every
 * `CatchClause` and every rejection handler (`.catch(h)`, `.then(ok, h)`) in src/** and
 * tools/<tool>/server/**. A handler PROPAGATES when every path throws, returns a value
 * that references the error (or a handler-local derived from it), records it into an
 * outer structure (`x.push(error)`, `report.error = …`, or a variable the module reads
 * again — `last = e` before a final `throw last`), or forwards it to a failure continuation
 * the enclosing function was handed (`reject(error)`, `rejectPush(e)`, `controller.error(e)`
 * — a parameter's `.warn(e)` is a log, not a forward). A reference that only DECIDES
 * (`e instanceof X ? …`, `e.code === 'X' ? [] : null`, `isNotFound(e) && …`) carries
 * nothing — only a VALUE position does (a branch, a call argument, `+`, a property value).
 * A recording's structure must outlive the handler: rooted at `this` or at a name the
 * module reads outside the handler (`sink.e = e` into a handler-local is a swallow). A tag or a reportDegraded() call
 * belongs to the INNERMOST handler (or nested function) holding it: an annotated inner
 * cleanup never states the outer handler's disposition.
 *
 * THE RULES:
 *  1. ZERO TOLERANCE (no baseline excuses these): a malformed tag (`swallow:ignore`, a
 *     thin reason), two dispositions on one handler, and the STRUCTURAL BANS —
 *     a `swallow:probe` or a reportDegraded() that leaves the caller a domain-inhabiting
 *     empty (`[]`, `{}`, `0`, `false`, `''`, `new Map/Set` — returned, by a named empty,
 *     assigned, or by falling through to a variable initialised to one) without NARROWING
 *     the error (a throw under a test that reads it); and a `swallow:cleanup` that answers
 *     any value at all (cleanup is a void side effect).
 *  2. SHRINK-ONLY per file (engineering/catch_disposition_baseline.json): unannotated
 *     swallows; an unlisted file is capped at 0; a stale entry is red. RELOCATION is not
 *     growth: when code moves between files and the total (and every zero-tier total) is
 *     conserved (packDebt, the CRAP ratchet's rule), the writer banks it with a `--reason`
 *     naming what moved where, no flag. The total is pinned in code (`totalCeiling`).
 *  3. ZERO-TIER (the error_throw_ratchet prefixes: api, security, core tools, tools/,
 *     section/record, db, section_id): today's totals are frozen in the artifact AND
 *     pinned in code (`zeroTierCeiling`); the writer refuses a zero-tier total that rose
 *     even with `--allow-regression` (a move WITHIN a prefix is a relocation).
 *
 * HONEST LIMITS: a RETURNED call that references the error (`return logError(e)`) is
 * presumed to carry it; a recording/forward ends the path (a `return []` after
 * `report.errors.push(e)` is not judged — the report carries the failure); the empty-name
 * and read-again lookups are by NAME across the module (a shadowed name can mislead them);
 * WHICH readers are authoritative is a reviewer's judgement — the bans hold for every
 * probe and degraded handler instead; an IMPORTED name is judged as a possible empty
 * (the census cannot see into it). A handler passed BY REFERENCE (`.catch(h)`,
 * `.then(ok, h)`) is judged by the module-local function it names; a continuation the
 * enclosing function was handed (`.catch(reject)`) forwards; anything else it cannot see
 * into (an import, `console.error`, a factory call) counts as a swallow.
 *
 * HERMETIC: working-tree reads of src/ + tools/ (on a clean clone, the commit) + one
 * `git ls-files`; one child process (the writer over
 * a scratch artifact). Imports nothing from src/.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	checkVerdict,
	computeDrift,
	loadBaseline,
	newSitesByFile,
	type PerFileBaseline,
	updateDecision,
} from '../../scripts/lib/per_file_ratchet.ts';
import {
	type CensusRun,
	catchDispositionCensus,
	handlerSites,
	LOG_DOORS,
	LOG_MODULE,
	perFileCensus,
	runCensus,
	SWALLOW_MODULE,
} from '../../scripts/lib/source_census.ts';
import { dirtyTreeRefusal, porcelainPaths } from '../../scripts/source_census_baseline.ts';
import type { AstNode } from '../helpers/ast_walk.ts';
import {
	ENGINE_SERVER_FLOOR,
	engineServerFiles,
	isEngineServerPath,
	type PlantedCase,
	parseProgram,
	plantedMismatches,
	presentOf,
	REPO_ROOT,
	trackedEngineFiles,
	trackedGap,
} from '../helpers/door_census.ts';

const CENSUS = perFileCensus('catch_disposition_baseline');
const CORPUS = engineServerFiles();
const RUN = runCensus(CENSUS, CORPUS);
const BASELINE = loadBaseline(CENSUS);
const DRIFT = computeDrift(CENSUS, RUN, BASELINE, ENGINE_SERVER_FLOOR);
const FIX = `bun run scripts/source_census_baseline.ts ${CENSUS.id} --update`;

/** The judge the planted trees go through: zero-tolerance problems + unannotated swallows. */
function judge(sources: ReadonlyMap<string, string>): string[] {
	const found: string[] = [];
	for (const [file, source] of sources) {
		const census = catchDispositionCensus(file, source);
		for (const site of [...census.problems, ...census.sites])
			found.push(`${site.line}: ${site.what}`);
	}
	return found;
}

const AT = 'src/core/zz_planted/reader.ts';
const plant = (name: string, expect: PlantedCase['expect'], source: string): PlantedCase => ({
	name,
	expect,
	files: { [AT]: source },
});
const DEGRADED_IMPORT = "import { reportDegraded } from '../errors/swallow.ts';\n";

const PLANTED: readonly PlantedCase[] = [
	plant('empty catch', 'red', 'try { a(); } catch {}'),
	plant('log-only catch', 'red', 'try { a(); } catch (e) { console.error("[x] failed", e); }'),
	plant(
		'unannotated empty answer',
		'red',
		'function f() { try { return a(); } catch { return []; } }',
	),
	plant('promise .catch(() => {})', 'red', 'p.catch(() => {});'),
	plant(
		'.catch(<local no-op>) is a swallow',
		'red',
		'function ignore(): void {}\nreader.cancel().catch(ignore);',
	),
	plant(
		'.catch(<const no-op arrow>) is a swallow',
		'red',
		'const noop = () => {};\np.catch(noop);',
	),
	plant('.catch(console.error) is a swallow', 'red', 'p.catch(console.error);'),
	plant(
		'.catch(<imported handler>) the census cannot see into is a swallow',
		'red',
		"import { quiet } from './q.ts';\np.catch(quiet);",
	),
	plant('.then(ok, () => {}) is a swallow', 'red', 'p.then(ok, () => {});'),
	plant(
		'.catch(reject) with no such continuation is a swallow',
		'red',
		'function f() { p.catch(reject); }',
	),
	plant(
		'a ternary on the error answering [] or null',
		'red',
		"function f() { try { return a(); } catch (e) { return e.code === 'X' ? [] : null; } }",
	),
	plant(
		'a cast member in a ternary test',
		'red',
		"function f() { try { return a(); } catch (e) { return (e as E).code === 'ENOENT' ? [] : null; } }",
	),
	plant(
		'a predicate call in a ternary test',
		'red',
		'function f() { try { return a(); } catch (e) { return isNotFound(e) ? [] : null; } }',
	),
	plant(
		'a logical guard on the error',
		'red',
		"function f() { try { return a(); } catch (e) { return e.code === 'ENOENT' && []; } }",
	),
	plant(
		'a decide-only probe answering [] on both branches',
		'red',
		"function f() { try { return a(); } catch (e) { // swallow:probe the store could not be read\n return e.code === 'X' ? [] : []; } }",
	),
	plant(
		'recorded into a handler-local throwaway',
		'red',
		'function f() { try { return a(); } catch (e) { const sink = {}; sink.e = e; return []; } }',
	),
	plant(
		'pushed into a fresh array',
		'red',
		'function f() { try { return a(); } catch (e) { [].push(e); return []; } }',
	),
	plant(
		'a probe answering Object.freeze([])',
		'red',
		'function f() { try { return a(); } catch { // swallow:probe the store could not be read\n return Object.freeze([]); } }',
	),
	plant(
		'a probe answering a result envelope of empties',
		'red',
		'function f() { try { return a(); } catch { // swallow:probe the store could not be read\nreturn { rows: [], total: 0 }; } }',
	),
	plant(
		'a probe answering a local helper empty',
		'red',
		'function f() { try { return a(); } catch { // swallow:probe the store could not be read\nreturn empty(); } }\nfunction empty() { return []; }',
	),
	plant(
		'a probe answering Object.create(null)',
		'red',
		'function f() { try { return a(); } catch { // swallow:probe the store could not be read\nreturn Object.create(null); } }',
	),
	plant(
		'a probe answering Promise.resolve([])',
		'red',
		'function f() { try { return a(); } catch { // swallow:probe the store could not be read\nreturn Promise.resolve([]); } }',
	),
	plant(
		'a probe answering -0 / NaN / 0n',
		'red',
		'function f() { try { return a(); } catch { // swallow:probe the store could not be read\nreturn k ? -0 : j ? NaN : 0n; } }',
	),
	plant(
		'a probe answering a name that is ever given a value',
		'red',
		'function f() { try { return a(); } catch { // swallow:probe the store could not be read\nreturn held; } }\nlet held = null;\nheld = [];',
	),
	plant(
		'a probe answering null ?? a value',
		'red',
		'function f() { try { return a(); } catch { // swallow:probe the store could not be read\nreturn null ?? []; } }',
	),
	plant(
		'a probe answering a name that only ever holds null',
		'clean',
		'function f() { try { return a(); } catch { // swallow:probe the store could not be read\nreturn held; } }\nlet held = null;\nlet other;',
	),
	plant(
		'a probe answering void / undefined on every branch',
		'clean',
		'function f() { try { return a(); } catch { // swallow:probe the store could not be read\nreturn k ? undefined : void 0; } }',
	),
	plant(
		'a rethrow after a loop that continues',
		'clean',
		'function f() { try { a(); } catch (e) { for (const x of xs) { if (!x) continue; x(); } throw e; } }',
	),
	plant(
		'a rethrow after a loop that breaks',
		'clean',
		'function f() { try { a(); } catch (e) { while (true) { if (g()) break; } throw e; } }',
	),
	plant(
		'a labelled break inside the handler',
		'clean',
		'function f() { try { a(); } catch (e) { scan: for (const x of xs) { for (const y of x) { if (y) break scan; } } throw e; } }',
	),
	plant(
		'a continue that leaves an outer loop is a swallow',
		'red',
		'function f() { for (const x of xs) { try { a(x); } catch (e) { if (x) continue; throw e; } } }',
	),
	plant(
		'a probe falling through to a list filled in a callback',
		'red',
		'function list() { const rows = []; try { read().forEach((r) => rows.push(r)); } catch { // swallow:probe the store could not be read\n } return rows; }',
	),
	plant(
		'a probe falling through to an Object.assign target',
		'red',
		'function load() { const acc = {}; try { Object.assign(acc, read()); } catch { // swallow:probe the store could not be read\n } return acc; }',
	),
	plant(
		'an Object.assign into a try-local is not a fill',
		'clean',
		'function f() { try { const acc = {}; Object.assign(acc, read()); use(acc); } catch { // swallow:probe the store could not be read\n } }',
	),
	plant(
		'an inverted narrowing (throws only for EACCES) answering []',
		'red',
		"function f() { try { return list(); } catch (e) { // swallow:probe the listing could not be read\n if (e.code === 'EACCES') throw e; return []; } }",
	),
	plant(
		'a vacuous narrowing (e === undefined) answering []',
		'red',
		'function f() { try { return list(); } catch (e) { // swallow:probe the listing could not be read\n if (e === undefined) throw e; return []; } }',
	),
	plant(
		'a narrowing a non-error operand can switch off answering []',
		'red',
		"function f(force) { try { return list(); } catch (e) { // swallow:probe the listing could not be read\n if (!force && e.code !== 'ENOENT') throw e; return []; } }",
	),
	plant(
		'a guard on a vacuous test (e.code !== undefined) answering []',
		'red',
		'function f() { try { return list(); } catch (e) { // swallow:probe the listing could not be read\n if (e.code !== undefined) throw e; return []; } }',
	),
	plant(
		'the value in the branch a positive test does NOT select',
		'red',
		"function f() { try { return list(); } catch (e) { // swallow:probe the listing could not be read\n if (e.code === 'EACCES') { throw e; } else { return []; } } }",
	),
	plant(
		'a guard narrowing (throw unless ENOENT) answering []',
		'clean',
		"function f() { try { return list(); } catch (e) { // swallow:probe the listing could not be read\n if (e.code !== 'ENOENT') throw e; return []; } }",
	),
	plant(
		'the branch a positive test selects answers []',
		'clean',
		'function f() { try { return list(); } catch (e) { // swallow:probe the listing could not be read\n if (e instanceof NotFound) return []; throw e; } }',
	),
	plant(
		'a case of a switch on the error answers []',
		'clean',
		"function f() { try { return list(); } catch (e) { // swallow:probe the listing could not be read\n switch (e.code) { case 'ENOENT': return []; default: throw e; } } }",
	),
	plant(
		'a log-only .catch returning logError',
		'red',
		"import { reportDegraded } from '../errors/swallow.ts';\nimport { logError } from '../errors/log.ts';\nexport const g = (p) => p.catch((e) => logError(toDedaloError(e)));",
	),
	plant(
		'a catch returning logError(e)',
		'red',
		"import { reportDegraded } from '../errors/swallow.ts';\nimport { logError } from '../errors/log.ts';\nfunction f() { try { return a(); } catch (e) { return logError(e); } }",
	),
	plant(
		'reportDegraded skipped by an early return',
		'red',
		"import { reportDegraded } from '../errors/swallow.ts';\nimport { logError } from '../errors/log.ts';\nfunction f() { try { return a(); } catch (e) { if (busy) return null; reportDegraded('rag', 'enqueue', e); return null; } }",
	),
	plant(
		'reportDegraded skipped by a continue',
		'red',
		"import { reportDegraded } from '../errors/swallow.ts';\nimport { logError } from '../errors/log.ts';\nfunction f(xs) { for (const x of xs) { try { use(x); } catch (e) { if (skip) continue; reportDegraded('rag', 'enqueue', e); } } }",
	),
	plant(
		'a degraded warm-up filling a module-level cache',
		'clean',
		"import { reportDegraded } from '../errors/swallow.ts';\nimport { logError } from '../errors/log.ts';\nconst cache = new Map();\nfunction warm() { try { cache.set('k', load()); } catch (e) { reportDegraded('cache', 'warm', e); } }",
	),
	plant(
		'a local helper storing the error into what it returns forwards it',
		'clean',
		'function check(id, detail) { const entry = { id }; entry.detail = detail; return entry; }\nfunction f() { try { return a(); } catch (e) { return check("x", String(e)); } }',
	),
	plant(
		'a helper that logs and answers a value is the swallow it hides',
		'red',
		'function note(e) { log(e); return "not imported"; }\nfunction f() { try { return a(); } catch (e) { return note(e); } }',
	),
	plant(
		'a callback local in the try is not a fill',
		'clean',
		'function f() { try { read().forEach((r) => { const seen = []; seen.push(r); }); } catch { // swallow:probe the store could not be read\n return null; } }',
	),
	plant(
		'a probe answering a for-of loop variable',
		'red',
		'function f(lines) { for (const line of lines) { try { return JSON.parse(line); } catch { // swallow:probe the store could not be read\n return line; } } return null; }',
	),
	plant(
		'a probe answering a destructure-assigned name',
		'red',
		'function f(src) { let rows; [rows] = [src]; try { return a(); } catch { // swallow:probe the store could not be read\n return rows; } }',
	),
	plant(
		'a probe answering a parameter',
		'red',
		'let fallback = null;\nfunction f(fallback) { try { return a(); } catch { // swallow:probe the store could not be read\n return fallback; } }',
	),
	plant(
		'a swallow wrapped in a local helper (arrow)',
		'red',
		'function logAndEmpty(e) { log(e); return []; }\nexport const g = (p) => p.catch((e) => logAndEmpty(e));',
	),
	plant(
		'a swallow returned through a local helper',
		'red',
		'function emptyOn(e) { return []; }\nfunction f() { try { return a(); } catch (e) { return emptyOn(e); } }',
	),
	plant(
		'a local helper that wraps the error forwards it',
		'clean',
		"function wrap(e) { return new Failure('read', { cause: e }); }\nfunction f() { try { return a(); } catch (e) { throw wrap(e); } }",
	),
	plant(
		'reportDegraded only on one branch',
		'red',
		"import { reportDegraded } from '../errors/swallow.ts';\nfunction f() { try { return a(); } catch (e) { if (verbose) reportDegraded('rag', 'enqueue', e); return null; } }",
	),
	plant(
		'reportDegraded after a narrowing throw',
		'clean',
		"import { reportDegraded } from '../errors/swallow.ts';\nfunction f() { try { return a(); } catch (e) { if (e.code !== 'ENOENT') throw e; reportDegraded('rag', 'enqueue', e); return null; } }",
	),
	plant(
		'a cleanup whose discarded .catch hands back a side-effect call',
		'clean',
		'export function g(p) { p.catch(() => unlink(tmp)); // swallow:cleanup the temp file removal is best effort only\n }',
	),
	plant(
		'a cleanup handing a call result back to the caller',
		'red',
		'export const g = (p) => p.catch(() => unlink(tmp)); // swallow:cleanup the temp file removal is best effort only',
	),
	plant(
		'a cleanup answering void of a side-effect call',
		'clean',
		'export const g = (p) => p.catch(() => void unlink(tmp)); // swallow:cleanup the temp file removal is best effort only',
	),
	plant(
		'a cleanup returning Object.freeze([]) from a catch',
		'red',
		'function f() { try { return list(); } catch { // swallow:cleanup the temp file removal is best effort only\n return Object.freeze([]); } }',
	),
	plant(
		'a vacuous guard: !(e instanceof Error)',
		'red',
		'function f() { try { return list(); } catch (e) { // swallow:probe the listing could not be read\n if (!(e instanceof Error)) throw e; return []; } }',
	),
	plant(
		"a vacuous guard: !('code' in e)",
		'red',
		"function f() { try { return list(); } catch (e) { // swallow:probe the listing could not be read\n if (!('code' in e)) throw e; return []; } }",
	),
	plant(
		"a vacuous branch: typeof e === 'object'",
		'red',
		"function f() { try { return list(); } catch (e) { // swallow:probe the listing could not be read\n if (typeof e === 'object') return []; throw e; } }",
	),
	plant(
		'a vacuous branch: String(e)',
		'red',
		'function f() { try { return list(); } catch (e) { // swallow:probe the listing could not be read\n if (String(e)) return []; throw e; } }',
	),
	plant(
		'the error in ONE branch of a ternary only',
		'red',
		'function f(strict) { try { return list(); } catch (e) { return strict ? e : []; } }',
	),
	plant(
		'a ternary narrowed by a positive test',
		'clean',
		"function f() { try { return list(); } catch (e) { // swallow:probe the listing could not be read\n return e.code === 'ENOENT' ? [] : null; } }",
	),
	plant(
		'an arrow ternary narrowed by a positive test',
		'clean',
		"export const g = (p) => p.catch((e) => /* swallow:probe the listing could not be read */ (e.code === 'ENOENT' ? [] : null));",
	),
	plant(
		'a probe answering Array.of() / new Array() / Array.from([])',
		'red',
		'function f() { try { return a(); } catch { // swallow:probe the store could not be read\n return k ? Array.of() : j ? new Array() : Array.from([]); } }',
	),
	plant(
		'a probe answering an imported name',
		'red',
		"import { NONE } from './x.ts';\nfunction f() { try { return a(); } catch { // swallow:probe the store could not be read\n return NONE; } }",
	),
	plant(
		'a probe falling through to an accumulator filled in the try',
		'red',
		'function f() { const rows = []; try { rows.push(...read()); } catch { // swallow:probe the store could not be read\n } return rows; }',
	),
	plant(
		'outer swallow with NO value, inner cleanup annotated',
		'red',
		'try { a(); } catch (e) { try { rm(t); } catch { // swallow:cleanup the temp file may be gone\n } }',
	),
	plant(
		'outer swallow with NO value, inner reportDegraded',
		'red',
		`${DEGRADED_IMPORT}try { a(); } catch (e) { try { b(); } catch (f) { reportDegraded('x', 'y', f); } }`,
	),
	plant('promise .catch logging', 'red', 'p.catch((e) => console.warn(e));'),
	plant(
		'continue after a log',
		'red',
		'for (const x of xs) { try { a(x); } catch (e) { console.error(e); continue; } }',
	),
	plant(
		'a decision about the error is not carrying it',
		'red',
		'function f() { try { return a(); } catch (e) { return e instanceof TypeError ? null : undefined; } }',
	),
	plant(
		'probe answering [] unnarrowed (structural ban)',
		'red',
		'function f() { try { return a(); } catch { // swallow:probe nothing readable yet here\n return []; } }',
	),
	plant(
		'probe answering false',
		'red',
		'function f() { try { return a(); } catch { // swallow:probe the check failed somehow\n return false; } }',
	),
	plant(
		'probe answering new Map()',
		'red',
		'function f() { try { return a(); } catch { // swallow:probe the index could not load\n return new Map(); } }',
	),
	plant(
		'probe answering 0 through as',
		'red',
		'function f() { try { return a(); } catch { // swallow:probe the count is not known\n return 0 as number; } }',
	),
	plant(
		'probe expression body {}',
		'red',
		'p.catch(() => /* swallow:probe the map could not load */ ({}));',
	),
	plant(
		'unknown disposition',
		'red',
		'try { a(); } catch { // swallow:ignore it does not matter at all\n }',
	),
	plant('thin reason', 'red', 'try { a(); } catch { // swallow:cleanup later\n }'),
	plant(
		'two dispositions',
		'red',
		`${DEGRADED_IMPORT}try { a(); } catch (e) { // swallow:cleanup the temp file may be gone\n reportDegraded('x', 'y', e); }`,
	),
	plant(
		'reportDegraded bound to a LOCAL function is no disposition',
		'red',
		'function reportDegraded(a, b, c) {}\ntry { a(); } catch (e) { reportDegraded("x", "y", e); }',
	),
	plant(
		'cleanup answering [] (cleanup is void)',
		'red',
		'const entries = await readdir(dir).catch(() => /* swallow:cleanup the listing may be gone */ []);',
	),
	plant(
		'cleanup block returning []',
		'red',
		'function f() { try { return a(); } catch { // swallow:cleanup the listing may be gone\n return []; } }',
	),
	plant(
		'cleanup returning true',
		'red',
		'function f() { try { return a(); } catch { // swallow:cleanup the temp file may be gone\n return true; } }',
	),
	plant(
		'probe falling through to a pre-initialised []',
		'red',
		'function f() { let rows = []; try { rows = read(); } catch { // swallow:probe the store could not be read\n } return rows; }',
	),
	plant(
		'probe assigning [] in the handler',
		'red',
		'function f() { let rows; try { rows = read(); } catch { // swallow:probe file absent means no rows\n rows = []; } return rows; }',
	),
	plant(
		'probe answering a NAMED empty',
		'red',
		'const NONE = [];\nfunction f() { try { return a(); } catch { // swallow:probe the store could not be read\n return NONE; } }',
	),
	plant(
		'a throw that never reads the error narrows nothing',
		'red',
		"function f(p) { try { return a(p); } catch (e) { // swallow:probe the listing may be unreadable\n if (!p) throw new Error('no path'); return []; } }",
	),
	plant(
		'reportDegraded answering [] (an authoritative-shaped empty)',
		'red',
		`${DEGRADED_IMPORT}function f() { try { return a(); } catch (e) { reportDegraded('backup', 'manifest_read', e); return []; } }`,
	),
	plant(
		'an inner annotated catch does not annotate the outer swallow',
		'red',
		'function f() { try { return a(); } catch (e) { try { rm(tmp); } catch { // swallow:cleanup the temp file may be gone\n } return []; } }',
	),
	plant(
		'an inner annotated .catch does not annotate the outer swallow',
		'red',
		'async function f() { try { return await a(); } catch (e) { await unlink(tmp).catch(() => undefined); // swallow:cleanup the temp file may be gone\n return []; } }',
	),
	plant(
		"an inner handler's reportDegraded is not the outer disposition",
		'red',
		`${DEGRADED_IMPORT}function f() { try { return a(); } catch (e) { try { b(); } catch (e2) { reportDegraded('x', 'y', e2); } return []; } }`,
	),
	plant(
		'a tag inside a nested callback is not the handler tag',
		'red',
		'try { a(); } catch { xs.forEach((x) => { // swallow:cleanup the temp file may be gone\n rm(x); }); }',
	),
	plant(
		'the error stashed in a variable nothing reads again',
		'red',
		'let last; try { a(); } catch (e) { last = e; }',
	),
	plant(
		"logging through a parameter's method is not a forward",
		'red',
		'function f(log) { try { return a(); } catch (e) { log.warn(e); return []; } }',
	),
	plant('rethrow', 'clean', 'try { a(); } catch (e) { undo(); throw e; }'),
	plant(
		'a retry loop keeps the error for its final throw',
		'clean',
		'async function f(ts) { let last; for (const t of ts) { try { return await a(t); } catch (e) { last = e; } } throw last; }',
	),
	plant(
		'forwarded to a suffixed executor continuation',
		'clean',
		'new Promise((resolvePush, rejectPush) => { try { resolvePush(a()); } catch (failure) { rejectPush(failure); } });',
	),
	plant(
		'degraded answering null',
		'clean',
		`${DEGRADED_IMPORT}function f() { try { return a(); } catch (e) { reportDegraded('rag', 'search', e); return null; } }`,
	),
	plant(
		'the inner cleanup is annotated, the outer propagates',
		'clean',
		'try { a(); } catch (e) { try { rm(tmp); } catch { // swallow:cleanup the temp file may be gone\n } throw e; }',
	),
	plant(
		'returned envelope carries the error',
		'clean',
		'function f() { try { return a(); } catch (e) { return { ok: false, error: String(e) }; } }',
	),
	plant(
		'a handler-local derived from the error carries it',
		'clean',
		'function f() { try { return a(); } catch (e) { const outcome = judge(e); log(outcome); return outcome; } }',
	),
	plant(
		'recorded into a report',
		'clean',
		'function f(xs) { const report = { errors: [] }; for (const x of xs) { try { a(x); } catch (e) { report.errors.push(`${x}: ${String(e)}`); continue; } } return report; }',
	),
	plant(
		'forwarded to the executor continuation',
		'clean',
		'new Promise((resolve, reject) => { try { resolve(a()); } catch (e) { reject(e); } });',
	),
	plant('rethrowing .catch', 'clean', 'p.catch((e) => { throw wrap(e); });'),
	plant(
		'.catch(reject) forwards to the executor continuation',
		'clean',
		'new Promise((resolve, reject) => { p.then(resolve).catch(reject); });',
	),
	plant(
		'.catch(<local function>) is judged by its body: rethrowing',
		'clean',
		'function rethrow(e) { throw wrap(e); }\np.catch(rethrow);',
	),
	plant(
		'.catch(<local function>) annotated in its own body',
		'clean',
		'function ignore() { // swallow:cleanup the reader may be closed already\n }\nreader.cancel().catch(ignore);',
	),
	plant('.then(ok) installs no rejection handler', 'clean', 'p.then(ok);'),
	plant(
		'rollback then rethrow through finally',
		'clean',
		'async function f() { try { await a(); } catch (e) { try { await rollback(); } finally { throw e; } } }',
	),
	plant(
		'an exhaustive switch that rethrows on every case',
		'clean',
		"function f(k) { try { a(); } catch (e) { switch (k) { case 'a': throw e; default: throw wrap(e); } } }",
	),
	plant(
		'recorded on this',
		'clean',
		'class C { run() { try { a(); } catch (e) { this.lastError = e; } } }',
	),
	plant(
		'annotated probe answering null',
		'clean',
		'function f() { try { return JSON.parse(t); } catch { // swallow:probe not JSON, the caller reads text\n return null; } }',
	),
	plant(
		'narrowed probe may answer false',
		'clean',
		"function f() { try { return stat(p).isFile(); } catch (e) { // swallow:probe ENOENT means absent, anything else propagates\n if (e.code !== 'ENOENT') throw e; return false; } }",
	),
	plant(
		'annotated cleanup',
		'clean',
		'try { rm(tmp); } catch { // swallow:cleanup the scratch file may already be gone\n }',
	),
	plant(
		'trailing cleanup on a .catch',
		'clean',
		'p.catch(() => undefined); // swallow:cleanup nobody awaits this close\n',
	),
	plant(
		'reportDegraded through the module',
		'clean',
		`${DEGRADED_IMPORT}try { a(); } catch (e) { reportDegraded('rag', 'enqueue', e); }`,
	),
	plant(
		'reportDegraded through a namespace',
		'clean',
		"import * as swallow from '../errors/swallow.ts';\ntry { a(); } catch (e) { swallow.reportDegraded('rag', 'enqueue', e); }",
	),
];

describe('catch_disposition census — the corpus', () => {
	test('the walk sees the engine server corpus (anti-vacuity floor)', () => {
		expect(CORPUS.length).toBeGreaterThan(ENGINE_SERVER_FLOOR);
		expect(RUN.scanned).toBeGreaterThan(ENGINE_SERVER_FLOOR);
		const files = CORPUS.map((entry) => entry.file);
		expect(files).toContain('src/server.ts');
		expect(files.some((file) => /^tools\/[^/]+\/server\//.test(file))).toBe(true);
	});

	test('the walk holds every tracked engine file (⊇ git ls-files)', () => {
		const tracked = trackedEngineFiles();
		expect(tracked.filter(isEngineServerPath).length).toBeGreaterThan(ENGINE_SERVER_FLOOR);
		expect(trackedGap(CORPUS, tracked, isEngineServerPath)).toEqual([]);
	});
});

/** The exported functions of the log module that answer `void`: what a logging door is. */
function voidExports(file: string): string[] {
	const program = parseProgram(file, readFileSync(join(REPO_ROOT, file), 'utf8'));
	return (program.body as AstNode[]).flatMap((statement) => {
		const fn =
			statement.type === 'ExportNamedDeclaration'
				? (statement.declaration as AstNode | null)
				: null;
		if (fn?.type !== 'FunctionDeclaration') return [];
		const returns = (fn.returnType as AstNode | undefined)?.typeAnnotation as AstNode | undefined;
		return returns?.type === 'TSVoidKeyword' ? [(fn.id as AstNode).name as string] : [];
	});
}

describe('catch_disposition census — the logging doors are derived', () => {
	test('LOG_DOORS is exactly the `: void` exports of src/core/errors/log.ts', () => {
		expect(LOG_MODULE).toBe('src/core/errors/log.ts');
		expect([...LOG_DOORS].sort()).toEqual(voidExports(LOG_MODULE).sort());
		expect(LOG_DOORS.length).toBeGreaterThan(0);
	});
});

describe('catch_disposition census — the rules', () => {
	test('zero tolerance: no malformed tag, no double disposition, no probe answering a domain empty', () => {
		expect(
			DRIFT.problems,
			'A swallow states ONE disposition in the closed grammar (engineering/CONVENTIONS.md §1): ' +
				'`// swallow:probe <reason>` / `// swallow:cleanup <reason>` (three words or more) or ' +
				'reportDegraded(). A probe never answers [] {} 0 false "" new Map/Set without narrowing ' +
				'the error first — the caller could not tell "nothing there" from "could not read".',
		).toEqual([]);
	});

	test('no file holds more unannotated swallows than its frozen entry (new files: 0)', () => {
		expect(
			DRIFT.regressions,
			'A NEW swallowing handler without a disposition. Propagate the failure, or state the ' +
				'disposition (engineering/CONVENTIONS.md §1). Raising an entry is a deliberate act: ' +
				`${FIX} --allow-regression --reason "<why>" — refused outright under a zero-tier prefix.`,
		).toEqual([]);
		expect(
			DRIFT.relocated,
			`Code MOVED (the total is conserved): bank it with ${FIX} --reason "<what moved where>".`,
		).toEqual([]);
	});

	test('the baseline matches reality: no stale entry, the frozen summary agrees', () => {
		expect(DRIFT.stale, `Stale entries let a file climb back. Re-freeze: ${FIX}`).toEqual([]);
		expect(DRIFT.summary, `Re-freeze: ${FIX}`).toEqual([]);
		expect(DRIFT.vacuity).toEqual([]);
	});

	test('zero-tier: every prefix is reported, each equal to its ceiling pinned in code', () => {
		const ceiling = CENSUS.zeroTierCeiling ?? {};
		const frozen = BASELINE.summary.zero_tier ?? {};
		expect(Object.keys(frozen).sort()).toEqual(Object.keys(ceiling).sort());
		const off = Object.entries(frozen).filter(([prefix, count]) => count !== ceiling[prefix]);
		expect(
			off,
			'the zero-tier ceilings pinned in code must EQUAL the frozen counts: above is growth, below is slack a hand-raise could use — lower it',
		).toEqual([]);
		expect(Object.keys(ceiling).length).toBeGreaterThan(5);
	});

	test('the disposition doors annotate their own swallow (src/core/errors/swallow.ts)', () => {
		const source = CORPUS.find((entry) => entry.file === SWALLOW_MODULE)?.source ?? '';
		const handlers = handlerSites(SWALLOW_MODULE, source);
		expect(handlers.length).toBeGreaterThan(0);
		expect(handlers.map((site) => site.disposition)).toEqual(['cleanup']);
		expect(handlers.every((site) => site.swallows)).toBe(true);
	});
});

describe('catch_disposition census — planted violations', () => {
	test('every red tree goes red and every clean tree stays clean', () => {
		expect(PLANTED.filter((planted) => planted.expect === 'red').length).toBeGreaterThan(10);
		expect(PLANTED.filter((planted) => planted.expect === 'clean').length).toBeGreaterThan(10);
		expect(plantedMismatches(PLANTED, judge)).toEqual([]);
	});

	const PLANTED_BASELINE: PerFileBaseline = {
		generated_by: 'planted',
		rule: 'planted',
		files: { 'src/core/zz/a.ts': 2, 'src/core/zz/b.ts': 3 },
		summary: { files: 2, total: 5, zero_tier: {} },
		fingerprints: { 'src/core/zz/a.ts': ['a1', 'a2'], 'src/core/zz/b.ts': ['b1', 'b2', 'b3'] },
		raises: [],
	};
	/** A planted measure: each file's sites BY FINGERPRINT (the count is their number). */
	const plantedRun = (files: [string, string[]][]): CensusRun => ({
		counts: new Map(files.map(([file, prints]) => [file, prints.length])),
		fingerprints: new Map(files),
		problems: [],
		sites: [],
		scanned: ENGINE_SERVER_FLOOR + 1,
	});

	// Live CENSUS.zeroTierCeiling['src/core/db/'] is 0 (Wave 6 Q1.6); planted ratchet tests
	// exercise non-zero ceiling slack and refusal behavior against a synthetic ceiling.
	const PLANTED_CENSUS: typeof CENSUS = {
		...CENSUS,
		zeroTierCeiling: { ...CENSUS.zeroTierCeiling, 'src/core/db/': 19 },
	};
	test('the ratchet: growth is a regression wherever it lands; a fallen file is stale', () => {
		const run = plantedRun([
			['src/core/zz/a.ts', ['a1', 'a2', 'n1']],
			['src/core/zz/b.ts', ['b1', 'b2']],
			['src/core/zz/new.ts', ['n2']],
		]);
		const drift = computeDrift(PLANTED_CENSUS, run, PLANTED_BASELINE, ENGINE_SERVER_FLOOR);
		expect(drift.regressions.map((line) => line.split(':')[0])).toEqual([
			'src/core/zz/a.ts',
			'src/core/zz/new.ts',
		]);
		expect(drift.relocated).toEqual([]);
		expect(drift.stale.map((line) => line.split(':')[0])).toEqual(['src/core/zz/b.ts']);
		// A frozen total under the code-pinned ceiling is slack a hand-raise could use: red.
		expect(drift.summary.some((line) => line.startsWith('totalCeiling'))).toBe(true);
		expect(drift.summary.some((line) => line.startsWith('zeroTierCeiling src/core/db/'))).toBe(
			true,
		);
		const empty = computeDrift(
			CENSUS,
			{ ...run, scanned: 3 },
			PLANTED_BASELINE,
			ENGINE_SERVER_FLOOR,
		);
		expect(empty.vacuity.length).toBe(1);
	});

	test('relocation: moved sites (same fingerprints) are not growth, but still red until banked', () => {
		const moved = plantedRun([
			['src/core/zz/a.ts', ['a1', 'a2', 'b2']],
			['src/core/zz/b.ts', ['b1']],
			['src/core/zz/new.ts', ['b3']],
		]);
		const drift = computeDrift(CENSUS, moved, PLANTED_BASELINE, ENGINE_SERVER_FLOOR);
		expect(drift.regressions).toEqual([]);
		expect(drift.relocated.map((line) => line.split(':')[0])).toEqual([
			'src/core/zz/a.ts',
			'src/core/zz/new.ts',
		]);
	});

	test('a TRADE is growth: a new site in one file, a fixed one in another — the total conserved', () => {
		const traded = plantedRun([
			['src/core/zz/a.ts', ['a1', 'a2', 'brand_new']],
			['src/core/zz/b.ts', ['b1', 'b2']],
		]);
		const drift = computeDrift(CENSUS, traded, PLANTED_BASELINE, ENGINE_SERVER_FLOOR);
		expect(drift.relocated).toEqual([]);
		expect(drift.regressions.map((line) => line.split(':')[0])).toEqual(['src/core/zz/a.ts']);
		expect(drift.regressions[0]).toContain('NEW site');
		// A duplicate of a site the file already held is new too: the multiset grew.
		const copied = plantedRun([
			['src/core/zz/a.ts', ['a1', 'a2', 'a2']],
			['src/core/zz/b.ts', ['b1', 'b2']],
		]);
		expect(newSitesByFile(PLANTED_BASELINE.fingerprints, copied.fingerprints)).toEqual(
			new Map([['src/core/zz/a.ts', 1]]),
		);
	});

	test('the ceilings pinned in code catch a hand-raised artifact', () => {
		const handRaised = {
			...BASELINE,
			files: { ...BASELINE.files, 'src/core/zz_planted/hand.ts': 2 },
			fingerprints: { ...BASELINE.fingerprints, 'src/core/zz_planted/hand.ts': ['h1', 'h2'] },
			summary: { ...BASELINE.summary, total: BASELINE.summary.total + 2 },
		};
		const run = { ...RUN, counts: new Map([...RUN.counts, ['src/core/zz_planted/hand.ts', 2]]) };
		const drift = computeDrift(CENSUS, run, handRaised, ENGINE_SERVER_FLOOR);
		expect(drift.regressions.some((line) => line.includes('code-pinned ceiling'))).toBe(true);
		expect(BASELINE.summary.total, 'the ceiling equals the frozen total').toBe(CENSUS.totalCeiling);
	});

	// The writer legs run over a PLANTED artifact: one taken from the live baseline would
	// crash the day its src/core/db/ debt is paid off.
	const DB_A = 'src/core/db/zz_planted_a.ts';
	const DB_SPLIT = 'src/core/db/zz_planted_split.ts';
	const OUTSIDE = 'src/zz_planted_outside.ts';
	const WRITER_BASELINE: PerFileBaseline = {
		generated_by: 'planted',
		rule: 'planted',
		files: { [DB_A]: 2, [OUTSIDE]: 1 },
		summary: { files: 2, total: 3, zero_tier: {} },
		fingerprints: { [DB_A]: ['d1', 'd2'], [OUTSIDE]: ['o1'] },
		raises: [],
	};
	const previous = { kind: 'ok' as const, baseline: WRITER_BASELINE };
	const reason = 'the read helpers moved from postgres.ts into db/pool.ts in the hub split';
	const none = { allowRegression: false, reason: null };
	const flagged = { allowRegression: true, reason };
	const refusedInTier = (run: CensusRun) => {
		const decision = updateDecision(PLANTED_CENSUS, previous, run, flagged);
		return decision.write === false && decision.refusal.includes('zero-tier');
	};

	test('the writer: growth needs the flag and a reason; zero-tier growth is refused even then', () => {
		const grown = plantedRun([
			[DB_A, ['d1', 'd2']],
			[OUTSIDE, ['o1']],
			['src/zz_planted_new.ts', ['n1']],
		]);
		expect(updateDecision(CENSUS, previous, grown, none).write).toBe(false);
		const thin = { allowRegression: true, reason: 'later' };
		expect(updateDecision(CENSUS, previous, grown, thin).write).toBe(false);
		expect(updateDecision(CENSUS, previous, grown, flagged).write).toBe(true);
		const inTier = plantedRun([
			[DB_A, ['d1', 'd2']],
			[OUTSIDE, ['o1']],
			[DB_SPLIT, ['n2']],
		]);
		expect(refusedInTier(inTier)).toBe(true);
		const conflicted = updateDecision(CENSUS, { kind: 'unparseable', error: 'x' }, grown, flagged);
		expect(conflicted.write).toBe(false);
	});

	test('the writer: a relocation needs a reason, not the flag — within a zero-tier prefix too', () => {
		const moved = plantedRun([
			[DB_A, ['d1']],
			[OUTSIDE, ['o1']],
			[DB_SPLIT, ['d2']],
		]);
		const silent = updateDecision(CENSUS, previous, moved, none);
		expect(silent.write).toBe(false);
		expect(silent.write === false && silent.refusal).toContain('RELOCATION');
		const banked = updateDecision(CENSUS, previous, moved, { allowRegression: false, reason });
		expect(banked.write).toBe(true);
		expect(banked.write && banked.baseline.raises.at(-1)?.reason).toBe(`relocation: ${reason}`);
		// A site moved from OUTSIDE into the prefix: the prefix total rose — refused, flag or not.
		const intoTier = plantedRun([
			[DB_A, ['d1', 'd2']],
			[DB_SPLIT, ['o1']],
		]);
		expect(refusedInTier(intoTier)).toBe(true);
		// A TRADE inside the prefix: a site fixed in DB_A, a NEW one in a sibling.
		const traded = plantedRun([
			[DB_A, ['d1']],
			[OUTSIDE, ['o1']],
			[DB_SPLIT, ['never_frozen']],
		]);
		expect(refusedInTier(traded)).toBe(true);
	});

	test('the bank verdict names what the counts hide: print drift, and ceiling slack', () => {
		// Two frozen sites trade files: every count holds, no site is new.
		const traded = plantedRun([
			[DB_A, ['d1', 'o1']],
			[OUTSIDE, ['d2']],
		]);
		const verdict = checkVerdict(CENSUS, traded, WRITER_BASELINE, ENGINE_SERVER_FLOOR);
		expect(verdict.improvements.some((line) => line.startsWith(`fingerprints of ${DB_A}`))).toBe(
			true,
		);
		// The planted artifact's total (3) sits under the code-pinned ceiling: a code edit.
		expect(
			verdict.regressions.some((line) => line.startsWith('code edit needed: totalCeiling')),
		).toBe(true);
	});

	test('a same-count SWAP (one site fixed, a new one added, same file) is growth', () => {
		const swapped = plantedRun([
			[DB_A, ['d1', 'swapped_in']],
			[OUTSIDE, ['o1']],
		]);
		const drift = computeDrift(PLANTED_CENSUS, swapped, WRITER_BASELINE, ENGINE_SERVER_FLOOR);
		expect(drift.regressions.map((line) => line.split(':')[0])).toEqual([DB_A]);
		expect(refusedInTier(swapped)).toBe(true);
		const outsideSwap = plantedRun([
			[DB_A, ['d1', 'd2']],
			[OUTSIDE, ['swapped_in']],
		]);
		expect(updateDecision(CENSUS, previous, outsideSwap, none).write).toBe(false);
	});

	test('identity: a COPY of a boilerplate handler into another function is a new site', () => {
		const handler = 'try { a(); } catch { return null; }';
		const print = (file: string, source: string) =>
			catchDispositionCensus(file, source).sites.map((site) => site.fingerprint);
		const original = print('src/core/api/a.ts', `function readA() { ${handler} }`);
		// The same function moved to another file keeps its identity…
		expect(print('src/core/api/b.ts', `export function readA() { ${handler} }`)).toEqual(original);
		// …a copy of the same handler text into another function does not.
		const copy = print('src/core/api/b.ts', `function readB() { ${handler} }`);
		expect(copy).toHaveLength(1);
		expect(copy).not.toEqual(original);
		// A `.catch` site is its handler: editing the guarded receiver keeps the identity.
		const chained = (receiver: string) =>
			print(
				'tools/tool_x/server/a.ts',
				`function load() { return ${receiver}.catch(() => null); }`,
			);
		expect(chained('fetchJson(urlB, { timeout: 6000 })')).toEqual(
			chained('fetchJson(urlA, { timeout: 5000 })'),
		);
		// So the copy-plus-fix trade is refused under the zero-tier prefix.
		const frozen: PerFileBaseline = {
			...WRITER_BASELINE,
			files: { 'src/core/api/a.ts': 1 },
			fingerprints: { 'src/core/api/a.ts': original as string[] },
		};
		const run = plantedRun([['src/core/api/b.ts', copy as string[]]]);
		const decision = updateDecision(CENSUS, { kind: 'ok', baseline: frozen }, run, flagged);
		expect(decision.write).toBe(false);
	});
});

describe('catch_disposition census — the writer refuses by exit code', () => {
	const scratch = mkdtempSync(join(tmpdir(), 'catch_disposition_'));
	afterAll(() => rmSync(scratch, { recursive: true, force: true }));

	test("the writer refuses to bank another lane's uncommitted engine files", () => {
		const listing =
			' M src/a.ts\0?? tools/t/server/b.ts\0R  src/new.ts\0src/old.ts\0 R src/moved.ts\0src/was.ts\0 M docs/x.md\0';
		expect(porcelainPaths(listing)).toEqual([
			'src/a.ts',
			'tools/t/server/b.ts',
			'src/new.ts',
			'src/old.ts',
			'src/moved.ts',
			'src/was.ts',
			'docs/x.md',
		]);
		const dirty = ['src/a.ts', 'src/core/db/pool.ts', 'docs/x.md'];
		expect(dirtyTreeRefusal(dirty, [])).toContain('REFUSED');
		expect(dirtyTreeRefusal(dirty, ['src/a.ts'])).toContain('src/core/db/pool.ts');
		expect(dirtyTreeRefusal(dirty, ['src/a.ts', 'src/core/db/'])).toBeNull();
		// The ⊇-git leg: a tracked file deleted from disk (a split in progress) is not one a
		// walk could have missed.
		expect(presentOf(['src/a.ts', 'src/b.ts'], ['src/b.ts'])).toEqual(['src/a.ts']);
	});

	test('a conflicted artifact and an absent one are refused without writing', () => {
		const conflicted = join(scratch, 'conflicted.json');
		const conflict = '<<<<<<< HEAD\n{}\n=======\n{}\n>>>>>>> theirs\n';
		writeFileSync(conflicted, conflict);
		const absent = join(scratch, 'absent.json');
		// `--own src/,tools/`: the dirty-tree leg cannot fire here, so each refusal is the
		// DECISION's own (a shared checkout's uncommitted files would refuse anything).
		const expected = new Map([
			[conflicted, 'is unparseable'],
			[absent, 'REFUSED to raise'],
		]);
		for (const [path, refusal] of expected) {
			const run = Bun.spawnSync(
				[
					'bun',
					'run',
					'scripts/source_census_baseline.ts',
					CENSUS.id,
					'--update',
					'--own',
					'src/,tools/',
					'--baseline',
					path,
				],
				{ cwd: REPO_ROOT, stdout: 'pipe', stderr: 'pipe' },
			);
			expect(run.exitCode).toBe(1);
			expect(run.stderr.toString()).toContain(refusal);
			expect(run.stderr.toString()).not.toContain('uncommitted engine file');
		}
		expect(readFileSync(conflicted, 'utf8')).toBe(conflict);
		expect(existsSync(absent)).toBe(false);
	}, 300_000);
});
