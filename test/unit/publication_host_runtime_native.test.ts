/**
 * Publication-host RUNTIME state (src/core/publication_host/runtime.ts): the last observed
 * per-host results of phases 4–6, beside the phase-3 registry, ONE FILE PER HOST (RCZ-164:
 * one host's debt never refuses another host's writes), read and written ONLY
 * through the atomic JSON kernel (the registry's own laws: regular 0600 engine-owned file,
 * bounded read AND write, flock). Corrupt is LOUD (load rejects, update refuses to
 * overwrite) — never a silent reset to defaults. The store is reached from the API dispatch
 * table, so it is ASYNC and makes no call from the sync_io_on_request_path_tripwire
 * forbidden class.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import {
	chmodSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import * as fsPromises from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { RUNTIME_PATH_CENSUS } from '../../src/core/install/runtime_paths.ts';
import { registryPath } from '../../src/core/publication_host/registry.ts';
import {
	defaultHostRuntime,
	type HostRuntime,
	hostRuntimePath,
	loadHostRuntimeAt,
	loadRuntimeAt,
	RUNTIME_DIR_NAME,
	RUNTIME_MAX_BYTES,
	RuntimeStateError,
	removeHostRuntimeAt,
	runtimeDir,
	updateHostRuntimeAt,
} from '../../src/core/publication_host/runtime.ts';
import { stripComments } from '../helpers/strip_comments.ts';

const REPO_ROOT = join(import.meta.dir, '..', '..');

let base: string;
/** The runtime directory (one file per host) inside the scratch base. */
let dir: string;
/** museum's runtime file. */
let file: string;

beforeEach(() => {
	base = mkdtempSync(join(tmpdir(), 'pubhost_runtime_'));
	dir = join(base, RUNTIME_DIR_NAME);
	file = hostRuntimePath(dir, 'museum');
});

afterEach(() => {
	rmSync(base, { recursive: true, force: true });
});

/** The RuntimeStateError reason `run` rejects with, null when it resolves. */
async function reasonOf(run: () => Promise<unknown>): Promise<string | null> {
	try {
		await run();
		return null;
	} catch (error) {
		return error instanceof RuntimeStateError ? error.reason : `foreign: ${String(error)}`;
	}
}

/** A hand-written host file (museum's unless `path`), private like the store writes it. */
function plant(text: string, path = file): void {
	mkdirSync(dir, { recursive: true, mode: 0o700 });
	chmodSync(dir, 0o700);
	writeFileSync(path, text, { mode: 0o600 });
	chmodSync(path, 0o600);
}

function probeOk(cur: HostRuntime): HostRuntime {
	return {
		...cur,
		probe: {
			state: 'ok',
			at: '2026-10-03T10:00:00.000Z',
			published_status: 200,
			unpublished_status: 404,
			detail: null,
		},
	};
}

/** `name`'s record with stale pending deletions weighing at least `bytes`. */
function heavy(bytes: number): (cur: HostRuntime) => HostRuntime {
	const path = `image/1.5MB/0/${'x'.repeat(200)}.jpg`;
	// each entry encodes as the path plus ~60 bytes of keys, tabs and `since`
	const count = Math.ceil(bytes / (path.length + 64));
	return (cur) => ({
		...cur,
		media_copy: {
			...cur.media_copy,
			pending_deletions: Array.from({ length: count }, (_, i) => ({
				path: `${path}${i}`,
				since: 'now',
			})),
		},
	});
}

describe('publication host runtime store', () => {
	test('an absent directory is an empty runtime, not an error', async () => {
		expect(await loadRuntimeAt(dir)).toEqual({});
		expect(await loadHostRuntimeAt(dir, 'museum')).toBeNull();
	});

	test('the first update creates the 0700 directory and starts from the default record; file 0600, no temp left', async () => {
		const written = await updateHostRuntimeAt(dir, 'museum', (cur) => {
			expect(cur).toEqual(defaultHostRuntime());
			return probeOk(cur);
		});
		expect(written.probe.state).toBe('ok');
		expect((await loadRuntimeAt(dir)).museum?.probe.published_status).toBe(200);
		expect(statSync(dir).mode & 0o777).toBe(0o700);
		expect(statSync(file).mode & 0o777).toBe(0o600);
		expect(readdirSync(dir).sort()).toEqual(['museum.json', 'museum.json.lock']);
		expect(JSON.parse(readFileSync(file, 'utf8'))).toMatchObject({
			version: 1,
			host: { probe: { state: 'ok' } },
		});
	});

	test('ONE FILE PER HOST: updates are per host, the other hosts survive', async () => {
		await updateHostRuntimeAt(dir, 'museum', probeOk);
		await updateHostRuntimeAt(dir, 'archive', (cur) => ({
			...cur,
			apis: { ...cur.apis, v2: { state: 'ok', release: '7.1.0_abc1234', error: null, at: null } },
		}));
		expect(
			readdirSync(dir)
				.filter((name) => name.endsWith('.json'))
				.sort(),
		).toEqual(['archive.json', 'museum.json']);
		const all = await loadRuntimeAt(dir);
		expect(Object.keys(all).sort()).toEqual(['archive', 'museum']);
		expect(all.museum?.probe.state).toBe('ok');
		expect(all.archive?.apis.v2.release).toBe('7.1.0_abc1234');
		expect(all.archive?.probe.state).toBe('unknown');
		expect((await loadHostRuntimeAt(dir, 'archive'))?.apis.v2.release).toBe('7.1.0_abc1234');
	});

	test("RCZ-164: one host past its bound refuses only ITS OWN growth — another host's writes and reads go on", async () => {
		// museum's debt fills its own file to the brim…
		await updateHostRuntimeAt(dir, 'museum', heavy(RUNTIME_MAX_BYTES * 0.85));
		expect(statSync(file).size).toBeGreaterThan(RUNTIME_MAX_BYTES * 0.8);
		expect(
			await reasonOf(() => updateHostRuntimeAt(dir, 'museum', heavy(RUNTIME_MAX_BYTES * 1.2))),
		).toBe('too_large');
		// …and archive grows as if museum were not there: its own bound, its own file
		await updateHostRuntimeAt(dir, 'archive', heavy(RUNTIME_MAX_BYTES * 0.85));
		await updateHostRuntimeAt(dir, 'archive', probeOk);
		expect((await loadHostRuntimeAt(dir, 'archive'))?.probe.state).toBe('ok');
		expect(statSync(hostRuntimePath(dir, 'archive')).size).toBeGreaterThan(RUNTIME_MAX_BYTES * 0.8);
	}, 60_000);

	test("a corrupt host file never hides another host's own record nor refuses its writes", async () => {
		plant('{not json');
		await updateHostRuntimeAt(dir, 'archive', probeOk);
		expect((await loadHostRuntimeAt(dir, 'archive'))?.probe.state).toBe('ok');
		// the whole-store view stays loud (the panel shows the store invalid)
		expect(await reasonOf(() => loadRuntimeAt(dir))).toBe('invalid_json');
	});

	test('two concurrent updates in one process both land (no lost update)', async () => {
		await Promise.all([
			updateHostRuntimeAt(dir, 'museum', probeOk),
			updateHostRuntimeAt(dir, 'archive', probeOk),
			updateHostRuntimeAt(dir, 'museum', (cur) => ({
				...cur,
				apis: { ...cur.apis, v1: { state: 'ok', release: 'r', error: null, at: null } },
			})),
		]);
		const all = await loadRuntimeAt(dir);
		expect(Object.keys(all).sort()).toEqual(['archive', 'museum']);
		expect(all.museum?.probe.state).toBe('ok');
		expect(all.museum?.apis.v1.release).toBe('r');
	});

	test('the default record is a fresh object every call', () => {
		const first = defaultHostRuntime();
		first.media_copy.pending_deletions.push({ path: 'image/1.5MB/x.jpg', since: 'now' });
		expect(defaultHostRuntime().media_copy.pending_deletions).toEqual([]);
	});

	test('a throwing fn (even after mutating its argument) writes nothing', async () => {
		await updateHostRuntimeAt(dir, 'museum', probeOk);
		const before = readFileSync(file, 'utf8');
		await expect(
			updateHostRuntimeAt(dir, 'museum', (cur) => {
				cur.apis.v1.state = 'failed';
				throw new RangeError('stop');
			}),
		).rejects.toThrow('stop');
		expect(readFileSync(file, 'utf8')).toBe(before);
		expect(readdirSync(dir).filter((name) => name.includes('.tmp-'))).toEqual([]);
	});

	test('an invalid host name is refused before anything is written', async () => {
		for (const name of ['Bad Name', '../museum', 'museum.json']) {
			expect(await reasonOf(() => updateHostRuntimeAt(dir, name, (cur) => cur))).toBe(
				'invalid_name',
			);
			expect(await reasonOf(() => loadHostRuntimeAt(dir, name))).toBe('invalid_name');
			expect(await reasonOf(() => removeHostRuntimeAt(dir, name))).toBe('invalid_name');
		}
		expect(readdirSync(base)).toEqual([]);
	});

	test('an fn producing an invalid record is refused and writes nothing', async () => {
		await updateHostRuntimeAt(dir, 'museum', probeOk);
		const before = readFileSync(file, 'utf8');
		const bad = (cur: HostRuntime) =>
			({ ...cur, probe: { ...cur.probe, state: 'green' } }) as unknown as HostRuntime;
		expect(await reasonOf(() => updateHostRuntimeAt(dir, 'museum', bad))).toBe('invalid_shape');
		expect(readFileSync(file, 'utf8')).toBe(before);
	});

	test('an fn adding an unknown key is refused (strict shape, like the registry)', async () => {
		const extra = (cur: HostRuntime) => ({ ...cur, note: 'x' }) as unknown as HostRuntime;
		expect(await reasonOf(() => updateHostRuntimeAt(dir, 'museum', extra))).toBe('invalid_shape');
		expect(readdirSync(dir).filter((name) => name === 'museum.json')).toEqual([]);
	});

	test('a corrupt file is LOUD: load rejects and update refuses to overwrite it', async () => {
		plant('{not json');
		expect(await reasonOf(() => loadRuntimeAt(dir))).toBe('invalid_json');
		expect(await reasonOf(() => loadHostRuntimeAt(dir, 'museum'))).toBe('invalid_json');
		expect(await reasonOf(() => updateHostRuntimeAt(dir, 'museum', probeOk))).toBe('invalid_json');
		expect(readFileSync(file, 'utf8')).toBe('{not json');
	});

	test('RDA-489: removing a host deletes its file WHATEVER it holds; a file nobody owns never hides the registered hosts', async () => {
		await updateHostRuntimeAt(dir, 'archive', probeOk);
		plant('{not json');
		// the panel names the registered hosts: museum is gone from the registry
		expect(Object.keys(await loadRuntimeAt(dir, ['archive', 'never_observed']))).toEqual([
			'archive',
		]);
		expect(await reasonOf(() => loadRuntimeAt(dir, ['archive', 'museum']))).toBe('invalid_json');
		await removeHostRuntimeAt(dir, 'museum');
		expect(readdirSync(dir)).not.toContain('museum.json');
		expect(Object.keys(await loadRuntimeAt(dir))).toEqual(['archive']);
	});

	test('a wrong envelope or a bad host entry is invalid_shape', async () => {
		const ok = defaultHostRuntime();
		const cases: unknown[] = [
			[],
			{ version: 2, host: ok },
			{ version: 1, hosts: { museum: ok } }, // the former shared-file envelope
			{ version: 1, host: [] },
			{ version: 1, host: ok, extra: true },
			{ version: 1, host: { ...ok, media_copy: { ...ok.media_copy, desired: -1 } } },
			{ version: 1, host: { ...ok, probe: { ...ok.probe, published_status: 42 } } },
			{ version: 1, host: { ...ok, probe: { ...ok.probe, extra: 1 } } },
			{
				version: 1,
				host: { ...ok, media_copy: { ...ok.media_copy, pending_deletions: [{ path: 1 }] } },
			},
			{ version: 1, host: { ...ok, apis: { v1: ok.apis.v1 } } },
		];
		for (const value of cases) {
			plant(JSON.stringify(value));
			expect(await reasonOf(() => loadRuntimeAt(dir)), JSON.stringify(value)).toBe('invalid_shape');
		}
	});

	test('names that are not host files (locks, temps, strays) are not read as hosts', async () => {
		await updateHostRuntimeAt(dir, 'museum', probeOk);
		plant('{not json', join(dir, 'Bad.json'));
		plant('{not json', join(dir, 'museum.json.tmp-1'));
		expect(Object.keys(await loadRuntimeAt(dir))).toEqual(['museum']);
	});

	test('a non-private file (mode 0644) is `unreadable`, never trusted', async () => {
		plant(JSON.stringify({ version: 1, host: defaultHostRuntime() }));
		chmodSync(file, 0o644);
		expect(await reasonOf(() => loadRuntimeAt(dir))).toBe('unreadable');
		expect(await reasonOf(() => updateHostRuntimeAt(dir, 'museum', probeOk))).toBe('unreadable');
	});

	test('a widened, linked or non-directory runtime dir is `unreadable` — never written through, never repaired', async () => {
		mkdirSync(dir, { mode: 0o755 });
		chmodSync(dir, 0o755);
		expect(await reasonOf(() => loadRuntimeAt(dir))).toBe('unreadable');
		expect(await reasonOf(() => updateHostRuntimeAt(dir, 'museum', probeOk))).toBe('unreadable');
		expect(statSync(dir).mode & 0o777).toBe(0o755);
		rmSync(dir, { recursive: true });
		const elsewhere = join(base, 'elsewhere');
		mkdirSync(elsewhere, { mode: 0o700 });
		symlinkSync(elsewhere, dir);
		expect(await reasonOf(() => updateHostRuntimeAt(dir, 'museum', probeOk))).toBe('unreadable');
		expect(readdirSync(elsewhere)).toEqual([]);
		rmSync(dir);
		writeFileSync(dir, 'x');
		expect(await reasonOf(() => loadRuntimeAt(dir))).toBe('unreadable');
	});

	test('a runtime dir that cannot be listed is `unreadable` (the panel shows runtime_invalid, never a 500)', async () => {
		await updateHostRuntimeAt(dir, 'museum', probeOk);
		// a real 0700 dir the server cannot list (another owner's, EIO, EMFILE): the listing refuses
		const listing = spyOn(fsPromises, 'readdir').mockImplementation((async () => {
			throw Object.assign(new Error('EACCES: permission denied, scandir'), { code: 'EACCES' });
		}) as never);
		try {
			expect(await reasonOf(() => loadRuntimeAt(dir))).toBe('unreadable');
		} finally {
			listing.mockRestore();
		}
	});

	test('an unreadable host path (a directory) is `unreadable`, never an empty runtime', async () => {
		mkdirSync(file, { recursive: true });
		chmodSync(dir, 0o700);
		expect(await reasonOf(() => loadHostRuntimeAt(dir, 'museum'))).toBe('unreadable');
	});

	test('the read AND the write are bounded: past RUNTIME_MAX_BYTES is too_large, file untouched', async () => {
		plant(`${' '.repeat(RUNTIME_MAX_BYTES)}{}`);
		expect(await reasonOf(() => loadRuntimeAt(dir))).toBe('too_large');
		rmSync(file);
		await updateHostRuntimeAt(dir, 'museum', probeOk);
		const before = readFileSync(file, 'utf8');
		const huge = (cur: HostRuntime): HostRuntime => ({
			...cur,
			media_copy: {
				...cur.media_copy,
				pending_deletions: [{ path: 'x'.repeat(RUNTIME_MAX_BYTES), since: 'now' }],
			},
		});
		expect(await reasonOf(() => updateHostRuntimeAt(dir, 'museum', huge))).toBe('too_large');
		expect(readFileSync(file, 'utf8')).toBe(before);
	});

	test('a lock held elsewhere is refused as `locked` (bounded wait, never forever) — on that host only', async () => {
		mkdirSync(dir, { mode: 0o700 });
		chmodSync(dir, 0o700);
		const child = Bun.spawn(
			[
				process.execPath,
				'-e',
				`import { writeSync } from 'node:fs';
				 import { withJsonFileLock } from ${JSON.stringify(join(REPO_ROOT, 'src/core/files/atomic_json.ts'))};
				 withJsonFileLock(${JSON.stringify(file)}, () => { writeSync(1, 'held\\n'); Bun.sleepSync(30000); });`,
			],
			{ stdout: 'pipe', stderr: 'pipe' },
		);
		try {
			await (child.stdout as ReadableStream<Uint8Array>).getReader().read();
			expect(await reasonOf(() => updateHostRuntimeAt(dir, 'museum', probeOk))).toBe('locked');
			expect(readdirSync(dir)).toEqual(['museum.json.lock']);
			await updateHostRuntimeAt(dir, 'archive', probeOk); // its own lock: not waiting on museum's
			expect((await loadHostRuntimeAt(dir, 'archive'))?.probe.state).toBe('ok');
		} finally {
			child.kill('SIGKILL');
			await child.exited;
		}
	});

	test('remove drops only that host; removing an absent host writes nothing', async () => {
		await removeHostRuntimeAt(dir, 'museum');
		expect(readdirSync(base)).toEqual([]);
		await updateHostRuntimeAt(dir, 'museum', probeOk);
		await updateHostRuntimeAt(dir, 'archive', probeOk);
		await removeHostRuntimeAt(dir, 'museum');
		expect(Object.keys(await loadRuntimeAt(dir))).toEqual(['archive']);
		expect(await loadHostRuntimeAt(dir, 'museum')).toBeNull();
	});

	test('runtimeDir sits beside the registry and the runtime-path census resolves to it', () => {
		expect(dirname(runtimeDir())).toBe(dirname(registryPath()));
		expect(basename(runtimeDir())).toBe(RUNTIME_DIR_NAME);
		const entry = RUNTIME_PATH_CENSUS.find(
			(candidate) => candidate.id === 'publication_hosts_runtime',
		);
		expect(entry, 'census entry publication_hosts_runtime missing').toBeDefined();
		expect(entry?.resolve()).toBe(runtimeDir());
	});

	test('registry.ts and runtime.ts read, write and lock ONLY through the atomic_json kernel', () => {
		const RAW_IO =
			/\b(renameSync|fsyncSync|openSync|writeSync|writeFileSync|readSync|readBoundedSync|dlopen|flock)\b/g;
		// Anti-vacuity: the pattern does see the kernel's own raw I/O.
		const kernel = stripComments(
			readFileSync(join(REPO_ROOT, 'src/core/files/atomic_json.ts'), 'utf8'),
		);
		expect((kernel.match(RAW_IO) ?? []).length).toBeGreaterThan(4);
		for (const rel of [
			'src/core/publication_host/registry.ts',
			'src/core/publication_host/runtime.ts',
		]) {
			const code = stripComments(readFileSync(join(REPO_ROOT, rel), 'utf8'));
			expect(code, `${rel} must go through the shared kernel`).toContain(
				"from '../files/atomic_json.ts'",
			);
			expect(code.match(RAW_IO) ?? [], `${rel} touches a state file outside the kernel`).toEqual(
				[],
			);
		}
	});

	test("runtime.ts touches the filesystem outside the kernel ONLY on its directory and ONE host-file removal under that host's lock", () => {
		// node:fs/promises calls by enclosing function: anything else (a raw writeFile of a state
		// file, an rm outside the lock) must go through atomic_json.ts or be named here, reasoned
		const ASYNC_FS =
			/(?<![.\w])(rm|rmdir|unlink|mkdir|chmod|chown|readdir|lstat|stat|readFile|writeFile|appendFile|open|rename|truncate|copyFile|symlink|link|utimes)\(/g;
		const callsByFunction = (code: string): Record<string, string[]> => {
			const found: Record<string, string[]> = {};
			for (const match of code.matchAll(ASYNC_FS)) {
				const before = code.slice(0, match.index);
				const owner = [...before.matchAll(/\bfunction\s+(\w+)\s*\(/g)].at(-1)?.[1] ?? '<module>';
				found[owner] = [...(found[owner] ?? []), match[1] as string];
			}
			return found;
		};
		// Anti-vacuity: a planted raw state-file write is seen, under its function
		expect(callsByFunction("async function save(p) { await writeFile(p, 'x'); }")).toEqual({
			save: ['writeFile'],
		});
		const runtime = stripComments(
			readFileSync(join(REPO_ROOT, 'src/core/publication_host/runtime.ts'), 'utf8'),
		);
		expect(callsByFunction(runtime)).toEqual({
			applyHostRemoval: ['rm'], // the host's own file, inside withJsonFileLockAsync (below)
			listRuntimeDir: ['readdir'],
			runtimeDirPresent: ['lstat'],
			ensureRuntimeDir: ['mkdir', 'lstat', 'chmod'], // the 0700 directory, never a state file
		});
		expect(runtime).toContain('withJsonFileLockAsync(path, () => applyHostRemoval(path))');
		expect(runtime.match(/applyHostRemoval\(/g) ?? []).toHaveLength(2); // its definition + that one call
	});

	test('runtime.ts and atomic_json.ts make no call from the sync-I/O forbidden class, and runtime.ts never waits synchronously', () => {
		// The exact class test/unit/sync_io_on_request_path_tripwire.test.ts forbids on the
		// dispatch closure (whose ledger is shrink-only): pinned here, BEFORE a widget makes
		// runtime.ts reachable, so reachability can never red that gate.
		const FORBIDDEN =
			/\b(copyFileSync|cpSync|readFileSync|writeFileSync|appendFileSync|execSync|execFileSync|spawnSync|globSync|scanSync)\s*\(/g;
		// Anti-vacuity: the pattern does see a forbidden call.
		expect('const x = readFileSync(p);'.match(FORBIDDEN)).toHaveLength(1);
		for (const rel of ['src/core/files/atomic_json.ts', 'src/core/publication_host/runtime.ts']) {
			const code = stripComments(readFileSync(join(REPO_ROOT, rel), 'utf8'));
			expect(code.match(FORBIDDEN) ?? [], `${rel}: synchronous unbounded-byte I/O`).toEqual([]);
		}
		const runtime = stripComments(
			readFileSync(join(REPO_ROOT, 'src/core/publication_host/runtime.ts'), 'utf8'),
		);
		expect(runtime).toContain('withJsonFileLockAsync(');
		expect(runtime).toContain('readPrivateJsonText(');
		expect(runtime).not.toMatch(/\bwithJsonFileLock\(|\breadPrivateJsonTextSync\b|\bsleepSync\b/);
	});
});
