/**
 * core/files/durable_async.ts syncPathAsync — the async directory flush the served doors use
 * (the diffusion copy round, reconcile apply and marker-store identity among them). It must
 * answer a filesystem that refuses a DIRECTORY fsync exactly as the sync kernel does
 * (durable.ts directoryFsyncUnsupported: a loud notice, never a failure), propagate every
 * other error, never swallow a FILE's refusal, and close its handle either way.
 */
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { fstatSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { syncPathAsync } from '../../src/core/files/durable_async.ts';
import { spyFileHandleSync } from '../helpers/file_handle_sync_spy.ts';

let dir: string;
beforeEach(() => {
	dir = mkdtempSync(join(tmpdir(), 'dedalo_sync_path_async_'));
});
afterEach(() => {
	rmSync(dir, { recursive: true, force: true });
});

/** Run syncPathAsync with every FileHandle.sync failing with `code`; answers the outcome. */
async function syncFailingWith(
	path: string,
	directory: boolean,
	code: string,
): Promise<{ rejected: string | null; warned: string[]; synced: number }> {
	let synced = 0;
	const fails = await spyFileHandleSync(() => synced++, { fail: code });
	const warn = spyOn(console, 'warn').mockImplementation(() => {});
	try {
		const rejected = await syncPathAsync(path, directory).then(
			() => null,
			(error: unknown) => (error as { code?: string }).code ?? 'unknown',
		);
		return { rejected, warned: warn.mock.calls.map((call) => String(call[0])), synced };
	} finally {
		warn.mockRestore();
		fails.mockRestore();
	}
}

describe('syncPathAsync answers a refused fsync as the kernel does', () => {
	test('a directory on a filesystem without directory fsync (EINVAL/ENOTSUP/EOPNOTSUPP): resolves, said loudly', async () => {
		for (const code of ['EINVAL', 'ENOTSUP', 'EOPNOTSUPP']) {
			const outcome = await syncFailingWith(dir, true, code);
			expect(outcome.synced).toBe(1); // floor: the flush was really attempted
			expect(outcome.rejected).toBeNull();
			expect(
				outcome.warned.some((line) => line.includes(`refuses a directory fsync (${code})`)),
			).toBe(true);
		}
	});

	test('any other error on a directory propagates (EIO)', async () => {
		const outcome = await syncFailingWith(dir, true, 'EIO');
		expect(outcome.synced).toBe(1);
		expect(outcome.rejected).toBe('EIO');
	});

	test('a FILE never swallows the refusal, whatever the code', async () => {
		const file = join(dir, 'f');
		writeFileSync(file, 'x');
		const outcome = await syncFailingWith(file, false, 'EINVAL');
		expect(outcome.synced).toBe(1);
		expect(outcome.rejected).toBe('EINVAL');
	});

	test('the handle is closed on success and on failure (no fd leak)', async () => {
		const { promises } = await import('node:fs');
		const probe = await promises.open(tmpdir(), 'r');
		const proto = Object.getPrototypeOf(probe) as { close: () => Promise<void> };
		await probe.close();
		const original = proto.close;
		const dirIno = statSync(dir).ino;
		let closed = 0; // closes of a handle on `dir` (the spy helper's own probe handle aside)
		const closes = spyOn(proto, 'close').mockImplementation(function (this: { fd: number }) {
			if (fstatSync(this.fd).ino === dirIno) closed++;
			return original.call(this);
		});
		try {
			await syncPathAsync(dir, true);
			await syncFailingWith(dir, true, 'EIO');
		} finally {
			closes.mockRestore();
		}
		expect(closed).toBe(2);
	});
});
