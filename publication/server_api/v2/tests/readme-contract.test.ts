/**
 * RCY-270 — the package README ships in the release bundle: its status list is the error
 * registry's. It still listed the pre-RCX-118 contract (no 413) after the budget landed;
 * this holds the two together, from the code, so the next status cannot be added silently.
 */
import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';

const ROOT = join(import.meta.dir, '..');

/** Every HTTP status an ApiError subclass is constructed with (`super(<status>, …`). */
async function registryStatuses(): Promise<string[]> {
	const source = await Bun.file(join(ROOT, 'src', 'errors.ts')).text();
	return [
		...new Set([...source.matchAll(/super\(\s*(\d{3})\s*,/g)].map((match) => match[1] as string)),
	].sort();
}

/** The backticked statuses of the README's "Statuses:" line. */
async function readmeStatuses(): Promise<string[]> {
	const readme = await Bun.file(join(ROOT, 'README.md')).text();
	const line = readme.split('\n').find((text) => text.startsWith('Statuses:')) ?? '';
	return [...new Set([...line.matchAll(/`(\d{3})`/g)].map((match) => match[1] as string))].sort();
}

describe('README error statuses = the error registry (RCY-270)', () => {
	test('every status an error can answer is listed, and nothing else', async () => {
		const registry = await registryStatuses();
		expect(registry).toContain('413');
		expect(await readmeStatuses()).toEqual(registry);
	});

	test('the per-request bounds are named where the README lists the DoS bounds', async () => {
		const readme = await Bun.file(join(ROOT, 'README.md')).text();
		for (const name of [
			'MAX_QUERIES_PER_REQUEST',
			'MAX_ROWS_PER_REQUEST',
			'MAX_RESULT_BYTES_PER_REQUEST',
			'src/constants.ts',
		]) {
			expect(readme).toContain(name);
		}
	});
});
