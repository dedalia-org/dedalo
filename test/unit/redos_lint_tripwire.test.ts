/**
 * ReDoS LINT — every regular expression the server tree compiles is PROVEN
 * free of super-linear backtracking, or is named here with a reason and a
 * timing proof (RC deep audit W3, the G2 class: "no request may cost
 * super-linear CPU, before or after auth").
 *
 * ── WHY ──────────────────────────────────────────────────────────────────────
 * The audit found the same defect a dozen times, each a regex that looked
 * harmless: `/\s+(\*)/g` in the search tokenizer, `[ws]+$` in the match trim,
 * `\s*["']?\s*` in svg_safety, `\S+\.jpg"` over an 8 MB envelope, the RDF
 * attribute reader, the auction price parsers… Each held the ONE event loop for
 * minutes on an input a user (or a remote page) could send. Fixing instances
 * did not close the class; this gate does, by construction: a NEW regex anywhere
 * in `src/` or `tools/<tool>/server/` that the checker cannot prove linear is red
 * the day it lands.
 *
 * ── THE MEASURE ──────────────────────────────────────────────────────────────
 * The census (test/helpers/regex_census.ts) finds every site by AST: regex
 * literals and `new RegExp(…)` whose pattern constant-folds (literals, consts,
 * imports, `.source`, `String.raw`, joins). Each distinct pattern goes to
 * `recheck` (pinned devDependency) in AUTOMATON mode (test/helpers/redos_worker.ts):
 *  - `safe`        — proven: no ambiguity backtracking can amplify;
 *  - `vulnerable`  — a polynomial/exponential attack exists: RED;
 *  - `unknown`     — lookaround/backreference the automaton cannot model, or
 *                    the checker's time budget ran out: UNPROVEN, RED.
 * A site whose pattern does not fold (it embeds a runtime value) is DYNAMIC:
 * the checker cannot see it, so it is UNPROVEN too.
 *
 * ── THE RULE: FAIL CLOSED, SHRINK-ONLY, PROVEN EXEMPTIONS ────────────────────
 * The unproven sites of each file must equal UNPROVEN exactly — a count per
 * file, a reason, and a PROOF: the name of a test in PROOF_FILE that drives the
 * code holding that regex with an adversarial input at N and 4N and asserts
 * linear scaling (test/helpers/linear_timing.ts). A new unproven site is red
 * (prove it, rewrite it, or add an exemption WITH its proof); a count that fell
 * is red too (lower it the same commit); a proof name that no test carries is
 * red.
 *
 * ── HONEST LIMITS ────────────────────────────────────────────────────────────
 * Static: a regex built by a helper in ANOTHER shape (a function returning a
 * RegExp from a parameter) is a dynamic site at the `new RegExp` line, which
 * is exactly where it must be exempted. `publication/*` (isolated daemon
 * packages with their own suites) and the browser `client/` are out of scope.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { availableParallelism } from 'node:os';
import { join } from 'node:path';
import { Glob } from 'bun';
import type { RedosRequest, RedosVerdict } from '../helpers/redos_worker.ts';
import { censusOfSource, regexCensus } from '../helpers/regex_census.ts';

const REPO = join(import.meta.dir, '../..');

/** Where the exemptions' timing proofs live (one file per area, same name stem). */
const PROOF_GLOB = 'test/unit/redos_timing_proofs*_native.test.ts';

/** Per-regex checker budget. A pattern that needs more is UNPROVEN. */
const CHECK_TIMEOUT_MS = 12_000;

/**
 * Files that keep unproven regex sites: exact count, reason, and the name of the
 * timing proof (a test title in a PROOF_GLOB file). Shrink-only.
 */
const UNPROVEN: Readonly<
	Record<string, { readonly count: number; readonly reason: string; readonly proof: string }>
> = {
	'src/core/install/host/production/address_claims.ts': {
		count: 1,
		reason:
			'globRegExp turns an nginx include glob (root-owned `nginx -T` output) into ^…$; `*` → [^/]*, ' +
			'never crossing `/`, tested against filesystem paths. Polynomial only in the glob STAR count.',
		proof: 'ReDoS proof: address_claims nginx include glob',
	},
	'src/core/install/instance_name.ts': {
		count: 1,
		reason:
			'INSTANCE_PATTERN is built from RESERVED_INSTANCE_NAMES (a reserved-name lookahead), anchored, ' +
			'body bounded {0,27}: a long name fails at the bound. Exported RegExp (its .source is operator text).',
		proof: 'ReDoS proof: instance_name INSTANCE_PATTERN',
	},
	'src/core/publication_host/kit.ts': {
		count: 2,
		reason:
			'KIT_PATH_RE / KIT_DOT_SEGMENT_RE are read from the SHIPPED publication/host_agent/deploy/install.sh ' +
			'(the one grammar both sides enforce), never from request or stored data.',
		proof: 'ReDoS proof: kit install.sh path grammar',
	},
	'src/core/resolve/html_text.ts': {
		count: 1,
		reason:
			'stripTagsExcept opener `<(?!\\/?(?:keep…)\\b)` (sticky): keep names validated [a-z][a-z0-9]*; the ' +
			'bounded lookahead is tried once per `<`, htmlTags owns the linear walk.',
		proof: 'html_text.ts: the stripTagsExcept keep-list opener scales linearly',
	},
	'src/core/resolve/tr_mark_scan.ts': {
		count: 1,
		reason: 'markShape sticky head: a literal type alternation, every quantifier bounded ({n,6}).',
		proof: 'tr_mark_scan.ts: the markShape head regex scales linearly',
	},
	'src/core/section/record/append_merge.ts': {
		count: 2,
		reason:
			'BRACKET_TAG_HEAD (from the TAG_WIDTHS keys) and the TC_PATTERN.source copy: literal ' +
			'alternations, bounded quantifiers.',
		proof: 'append_merge.ts: the bracket-tag head and the TC detector scale linearly',
	},
	'src/core/tools/tipo_match.ts': {
		count: 1,
		reason:
			'The pattern IS data: an admin-authored affected_tipos `/regex/flags` (PHP preg_match parity), ' +
			'tested against a tipo (a short id); every pattern the repo ships is timed.',
		proof: 'tipo_match.ts: compiled affected_tipos patterns scale linearly',
	},
	'src/core/update/image_registries.ts': {
		count: 1,
		reason:
			'identityProblems only COMPILES the operator identity_regexp to validate it (a SyntaxError is the ' +
			'refusal); the compiled pattern is never run here.',
		proof: 'ReDoS proof: image_registries identity regexp compile',
	},
	'src/diffusion/targets/mediastore/media_copy.ts': {
		count: 2,
		reason:
			'HARDENING_DENIED (an extension alternation from constants) and Rule B (the runtime quality list, ' +
			'may hold `/`), both anchored.',
		proof: 'media_copy.ts: the hardening denial and the Rule B classifier scale linearly',
	},
};

/** Check `requests` on a worker pool; verdicts by id. */
async function checkAll(requests: readonly RedosRequest[]): Promise<Map<number, RedosVerdict>> {
	const verdicts = new Map<number, RedosVerdict>();
	const queue = [...requests];
	const poolSize = Math.max(1, Math.min(8, availableParallelism() - 1, queue.length));
	const runWorker = async (): Promise<void> => {
		const worker = new Worker(new URL('../helpers/redos_worker.ts', import.meta.url).href);
		try {
			for (let next = queue.shift(); next !== undefined; next = queue.shift()) {
				const request = next;
				const verdict = await new Promise<RedosVerdict>((resolve, reject) => {
					worker.onmessage = (event: MessageEvent<RedosVerdict>) => resolve(event.data);
					worker.onerror = (event) => reject(new Error(`redos worker failed: ${event.message}`));
					worker.postMessage(request);
				});
				verdicts.set(request.id, verdict);
			}
		} finally {
			worker.terminate();
		}
	};
	await Promise.all(Array.from({ length: poolSize }, runWorker));
	return verdicts;
}

/** Distinct (source, flags) of the census, each with one request id. */
function distinctPatterns(statics: readonly { source: string; flags: string }[]): {
	requests: RedosRequest[];
	idOf: (source: string, flags: string) => number;
} {
	const ids = new Map<string, number>();
	const requests: RedosRequest[] = [];
	const keyOf = (source: string, flags: string) => `${flags}\u0000${source}`;
	for (const { source, flags } of statics) {
		const key = keyOf(source, flags);
		if (ids.has(key)) continue;
		ids.set(key, requests.length);
		requests.push({ id: requests.length, source, flags, timeoutMs: CHECK_TIMEOUT_MS });
	}
	return { requests, idOf: (source, flags) => ids.get(keyOf(source, flags)) as number };
}

describe('ReDoS lint — controls (the checker and the census can fail)', () => {
	test('a known-quadratic, a known-exponential and a lookaround pattern are not proven; a linear one is', async () => {
		const verdicts = await checkAll([
			{ id: 0, source: String.raw`\s+$`, flags: '', timeoutMs: CHECK_TIMEOUT_MS },
			{ id: 1, source: '(a+)+$', flags: '', timeoutMs: CHECK_TIMEOUT_MS },
			{ id: 2, source: String.raw`\s+(?=\*)`, flags: 'g', timeoutMs: CHECK_TIMEOUT_MS },
			{ id: 3, source: String.raw`^[a-z]{1,8}-\d+$`, flags: '', timeoutMs: CHECK_TIMEOUT_MS },
		]);
		expect(verdicts.get(0)?.status).toBe('vulnerable');
		expect(verdicts.get(1)?.status).toBe('vulnerable');
		expect(verdicts.get(2)?.status).not.toBe('safe');
		expect(verdicts.get(3)?.status).toBe('safe');
	}, 60_000);

	test('the census folds constants and keeps runtime-built patterns dynamic', () => {
		const census = censusOfSource(
			'control.ts',
			[
				"const UNIT = 'mm';",
				'const A = /x+y/g;',
				'const B = new RegExp(`^\\\\d+${UNIT}$`, "i");',
				'const C = new RegExp(String.raw`\\s` + A.source);',
				'function d(name: string) { return new RegExp(`^${name}=`); }',
			].join('\n'),
		);
		expect(census.statics.map((site) => [site.source, site.flags, site.kind])).toEqual([
			['x+y', 'g', 'literal'],
			[String.raw`^\d+mm$`, 'i', 'folded'],
			[String.raw`\sx+y`, '', 'folded'],
		]);
		expect(census.dynamics.map((site) => site.line)).toEqual([5]);
	});
});

describe('ReDoS lint — the server tree', () => {
	test('every unproven regex site is an exemption with a timing proof, and every exemption is live', async () => {
		const census = regexCensus(REPO);
		expect(census.statics.length).toBeGreaterThan(500); // the census did not go blind
		const { requests, idOf } = distinctPatterns(census.statics);
		const verdicts = await checkAll(requests);

		const unprovenByFile = new Map<string, string[]>();
		const note = (file: string, line: string) =>
			unprovenByFile.set(file, [...(unprovenByFile.get(file) ?? []), line]);
		for (const site of census.statics) {
			const verdict = verdicts.get(idOf(site.source, site.flags));
			if (verdict?.status === 'safe') continue;
			note(
				site.file,
				`${site.file}:${site.line} /${site.source.slice(0, 90)}/${site.flags} — ${verdict?.status ?? 'unchecked'} ${verdict?.detail ?? ''}`,
			);
		}
		for (const site of census.dynamics)
			note(site.file, `${site.file}:${site.line} new RegExp(<runtime value>) — dynamic`);

		const mismatches: string[] = [];
		for (const [file, lines] of unprovenByFile) {
			if (UNPROVEN[file]?.count !== lines.length)
				mismatches.push(
					...lines.map((line) => `UNPROVEN (exempted ${UNPROVEN[file]?.count ?? 0}): ${line}`),
				);
		}
		for (const [file, exemption] of Object.entries(UNPROVEN)) {
			if (!unprovenByFile.has(file))
				mismatches.push(`STALE exemption: ${file} (count ${exemption.count}) has no unproven site`);
		}
		expect(mismatches).toEqual([]);
	}, 600_000);

	test('every exemption names a reason and a timing proof that exists', () => {
		const proofs = [...new Glob(PROOF_GLOB).scanSync({ cwd: REPO })]
			.map((file) => readFileSync(join(REPO, file), 'utf8'))
			.join('\n');
		const missing = Object.entries(UNPROVEN)
			.filter(
				([, exemption]) => exemption.reason.length < 20 || !proofs.includes(`'${exemption.proof}'`),
			)
			.map(([file, exemption]) => `${file}: proof '${exemption.proof}'`);
		expect(missing).toEqual([]);
	});
});
