/**
 * A FILE THE OPERATOR NAMES (src/core/install/operator_file.ts): only a regular file,
 * at most the size asked for, and for root never one reached through a link.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import {
	closeSync,
	mkdirSync,
	mkdtempSync,
	readSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
	headOf,
	openOperatorFile,
	readOperatorText,
} from '../../src/core/install/operator_file.ts';

// Its real path: the temporary folder itself is reached through a link on macOS.
const scratch = realpathSync(mkdtempSync(join(tmpdir(), 'dedalo_operator_file_')));
afterAll(() => rmSync(scratch, { recursive: true, force: true }));

const FILE = join(scratch, 'real', 'a.txt');
mkdirSync(join(scratch, 'real'));
writeFileSync(FILE, 'content');
symlinkSync(FILE, join(scratch, 'link.txt'));
symlinkSync(join(scratch, 'real'), join(scratch, 'folder'));

describe('a file the operator names', () => {
	test('is read; its head leaves the handle where it was', () => {
		expect(readOperatorText(FILE, 100, true)).toEqual({ text: 'content' });
		const file = openOperatorFile(FILE, true);
		if (!('fd' in file)) throw new Error(file.problem);
		expect(headOf(file.fd, 3).toString()).toBe('con');
		const next = Buffer.alloc(7);
		readSync(file.fd, next, 0, 7, null);
		expect(next.toString()).toBe('content');
		closeSync(file.fd);
	});

	test('root never follows a link, on any part of the path; an ordinary account may', () => {
		for (const path of [join(scratch, 'link.txt'), join(scratch, 'folder', 'a.txt')]) {
			expect(readOperatorText(path, 100, true)).toMatchObject({
				problem: `it is reached through a link: name its real path, ${FILE}`,
			});
			expect(readOperatorText(path, 100, false)).toEqual({ text: 'content' });
		}
	});

	test('a pipe, a folder, a large file and an absent one are refused, at once', () => {
		const pipe = join(scratch, 'pipe');
		expect(Bun.spawnSync(['mkfifo', pipe]).exitCode).toBe(0);
		expect(readOperatorText(pipe, 100)).toMatchObject({ problem: 'it is not a file' });
		expect(readOperatorText(scratch, 100)).toHaveProperty('problem');
		expect(readOperatorText(FILE, 6)).toMatchObject({ problem: 'it is too large' });
		expect(readOperatorText(join(scratch, 'none'), 6)).toMatchObject({ absent: true });
	});
});
