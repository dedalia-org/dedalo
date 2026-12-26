/**
 * RDA-572: every synchronous write of this package goes through src/write_all.ts — a short write(2) is
 * continued, never dropped. The census is the class's gate: a new bare writeSync anywhere under src/ is red.
 */
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import * as nodeFs from 'node:fs';
import { closeSync, mkdtempSync, openSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { writeAllSync } from '../src/write_all';

const SRC = join(import.meta.dir, '../src');
const OWNER = 'write_all.ts';

/** The files of src/ that reach node:fs writeSync/writevSync by any name (comments aside). */
function bareWriters(read: (file: string) => string, files: readonly string[]): string[] {
	return files.filter((file) => {
		const code = read(file).replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
		return file !== OWNER && /\b(?:writeSync|writevSync)\b/.test(code);
	});
}

let dir = '';
afterEach(() => {
	if (dir !== '') rmSync(dir, { recursive: true, force: true });
	dir = '';
});

describe('writeAllSync', () => {
	test('a short write is continued; one that writes nothing is refused, never spun on', () => {
		dir = mkdtempSync(join(tmpdir(), 'zz-write-all-'));
		const file = join(dir, 'f');
		const fd = openSync(file, 'w');
		const real = nodeFs.writeSync as (...a: unknown[]) => number;
		const spy = spyOn(nodeFs, 'writeSync').mockImplementation(((f: number, b: Uint8Array, o: number, l: number) => real(f, b, o, Math.min(l, 3))) as typeof nodeFs.writeSync);
		try {
			writeAllSync(fd, 'Dédalo, whole');
			spy.mockImplementation((() => 0) as typeof nodeFs.writeSync);
			expect(() => writeAllSync(fd, 'x')).toThrow('no progress');
		} finally {
			spy.mockRestore();
			closeSync(fd);
		}
		expect(readFileSync(file, 'utf8')).toBe('Dédalo, whole');
	});

	test('census: no other module under src/ names writeSync (a planted one is found)', () => {
		const files = [...new Bun.Glob('**/*.ts').scanSync(SRC)];
		expect(files.length).toBeGreaterThan(50);
		expect(files).toContain(OWNER);
		expect(bareWriters((file) => readFileSync(join(SRC, file), 'utf8'), files)).toEqual([]);
		expect(bareWriters(() => "import { writeSync as w } from 'node:fs';", ['planted.ts'])).toEqual(['planted.ts']);
	});
});
