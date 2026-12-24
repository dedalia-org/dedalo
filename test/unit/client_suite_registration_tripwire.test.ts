/**
 * TRIPWIRE — every client test file is REGISTERED, or it never runs
 * (P2-28 / DEAD-10).
 *
 * `test_section_map.js` held 104 lines of real assertions over the client's
 * section_map scope/term resolution. It was in no manifest and imported by
 * nothing, so it had NEVER RUN — while the client baseline reported 131/131
 * green. A suite that reports a perfect score over a corpus it silently
 * narrowed is the shape this project's law forbids outright.
 *
 * The registry is a bare-name list, so a new `test_*.js` file simply does not
 * appear anywhere: nothing imports it, no build breaks, no count changes. The
 * only thing that can notice is a census.
 *
 * CENSUS: TOTAL over `client/dedalo/test/client/js/test_*.js`, with the
 * infrastructure modules ENUMERATED — they are named `test_*` but are the
 * harness itself, not suites. The list lives in test/helpers/client_suite_census.ts,
 * shared with client_gate_inventory_tripwire.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	NOT_A_SUITE,
	NOT_A_SUITE_COUNT,
	REGISTRY_PATH,
	registeredSuiteNames,
	SUITE_DIR,
	stripComments,
	suiteFiles,
} from '../helpers/client_suite_census.ts';

// The census (the file walk, the registry parse and the ENUMERATED non-suite
// exemptions) is SHARED with client_gate_inventory_tripwire through
// test/helpers/client_suite_census.ts — one list, so a harness file added to one
// gate's exemptions cannot silently be a suite to the other.

describe('every client test file is registered', () => {
	const files = suiteFiles();
	const registry = readFileSync(REGISTRY_PATH, 'utf8');

	test('the census sees the suite directory (anti-vacuity)', () => {
		// "Every file is registered" over an empty listing is not a verdict.
		expect(files.length).toBeGreaterThan(90);
		expect(files).toContain('test_section_map');
	});

	test('no suite is unreachable', () => {
		const orphans = files
			.filter((name) => NOT_A_SUITE[name] === undefined)
			.filter((name) => !registry.includes(`'${name}'`));
		expect(
			orphans,
			'These files hold assertions that NEVER RUN: not in test_registry.js, imported by ' +
				'nothing, invisible to the pass count. Register them (and fix what they find), or ' +
				`delete them — a test nobody runs is worse than no test.\n  ${orphans.join('\n  ')}`,
		).toEqual([]);
	});

	test('every registry entry names a file that exists', () => {
		// The other direction: a renamed or deleted suite leaves a registry entry
		// pointing at nothing, and the runner would report a phantom.
		const named = registeredSuiteNames(registry);
		expect(named.length).toBeGreaterThan(90);
		const missing = named.filter((name) => !files.includes(name)).sort();
		expect(missing, `registry names suites with no file:\n  ${missing.join('\n  ')}`).toEqual([]);
	});

	test('each infrastructure exemption is real and reasoned, and the list is shrink-only', () => {
		expect(Object.keys(NOT_A_SUITE).length).toBe(NOT_A_SUITE_COUNT);
		for (const [name, reason] of Object.entries(NOT_A_SUITE)) {
			expect(reason.length, `${name}: an exemption needs a real reason`).toBeGreaterThan(40);
			expect(files, `${name} no longer exists — DELETE its exemption`).toContain(name);
		}
	});
});

/**
 * A SAVE IS NOT PROVED BY ITS ANSWER EXISTING (RDA-1649). The write doors of a
 * component always resolve to an envelope, a refusal included, so these asserts were
 * green over a refused save. The outcome is asserted by save_outcome.js `assert_saved`.
 */
const WRITE_ANSWER =
	/(\w+)\s*=\s*await\s+(?:\w+\.)+(?:change_value|save|save_changes|sort_data)\(/g;

/** The assertions over a write's answer that hold for a refusal too, as `name: text`. */
function presenceOnlyAsserts(source: string): string[] {
	const code = stripComments(source);
	const answers = new Set([...code.matchAll(WRITE_ANSWER)].map((m) => m[1] as string));
	return [...answers].flatMap((name) => {
		const presence = new RegExp(
			`assert\\.(?:isOk|ok|exists|isNotNull|isDefined|isObject)\\(\\s*${name}\\s*[,)]` +
				`|assert\\.(?:notEqual|notStrictEqual)\\(\\s*${name}\\s*,\\s*(?:null|undefined)\\b`,
			'g',
		);
		return [...code.matchAll(presence)].map((m) => m[0]);
	});
}

describe('a client test never takes the presence of an answer for a save', () => {
	test('no suite asserts only that a write answered', () => {
		const sources = suiteFiles().map((name) => ({
			name,
			source: readFileSync(join(SUITE_DIR, `${name}.js`), 'utf8'),
		}));
		// anti-vacuity: the suites that write are seen
		const writers = sources.filter(({ source }) => source.match(WRITE_ANSWER) !== null);
		expect(writers.length).toBeGreaterThan(8);
		const offenders = sources.flatMap(({ name, source }) =>
			presenceOnlyAsserts(source).map((text) => `${name}: ${text}`),
		);
		expect(
			offenders,
			'A write door answers an envelope for a refusal too: use assert_saved (save_outcome.js) ' +
				`and compare what the server holds.\n  ${offenders.join('\n  ')}`,
		).toEqual([]);
	});

	test('the matcher sees every spelling and leaves an outcome assert alone', () => {
		const write = 'const response = await instance.change_value({})\n';
		for (const planted of [
			"assert.isOk(response, 'x')",
			'assert.ok(response)',
			'assert.notEqual( response, null )',
			"assert.notStrictEqual(response, undefined, 'x')",
		]) {
			expect(presenceOnlyAsserts(write + planted), planted).toHaveLength(1);
			expect(presenceOnlyAsserts(planted), `no write: ${planted}`).toEqual([]);
		}
		for (const legal of [
			"assert_saved(response, 'x')",
			'assert.isTrue(request_failed(response))',
			"assert.notEqual(response.ok, false, 'x')",
			"// assert.isOk(response, 'x')",
		]) {
			expect(presenceOnlyAsserts(write + legal), legal).toEqual([]);
		}
	});
});
