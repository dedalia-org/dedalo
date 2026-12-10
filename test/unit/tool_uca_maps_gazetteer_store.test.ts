/**
 * tool_uca_maps — the local gazetteer store. The directory is an install
 * setting, but the DATASET NAME arrives from the browser: a name can only ever
 * resolve inside the configured directory, and an absent file reads as absent.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import {
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DedaloError } from '../../src/core/errors/index.ts';
import {
	PELAGIOS_DATASETS as PROVISIONED_DATASETS,
	writeReplacing,
} from '../../tools/tool_uca_maps/gazetteers/provision.ts';
import {
	gazetteerFilePath,
	PELAGIOS_DATASETS,
	pelagiosDatasetPath,
	pleiadesIndexPath,
	readGazetteerFile,
	readGazetteerParsed,
} from '../../tools/tool_uca_maps/server/gazetteer_store.ts';

/**
 * A store with one dataset, the index and a file the closed list does not name,
 * plus a file OUTSIDE it to escape to. Canonical, as `resolveGazetteerDir` hands
 * it over (a tmpdir behind a symlink, as on macOS, would fail the prefix check).
 */
function buildStore(): { root: string; store: string; outside: string } {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'uca_gazetteer_')));
	const store = join(root, 'store');
	mkdirSync(join(store, 'pelagios'), { recursive: true });
	writeFileSync(join(store, 'pleiades.json'), '[]');
	writeFileSync(join(store, 'pelagios', 'provinces.geojson'), '{"features":[]}');
	writeFileSync(join(store, 'pelagios', 'extra.geojson'), '{"features":[]}');
	const outside = join(root, 'secret.geojson');
	writeFileSync(outside, '{"features":[]}');
	return { root, store, outside };
}

describe('gazetteer store paths', () => {
	let root = '';
	let store = '';
	let outside = '';
	beforeEach(() => {
		({ root, store, outside } = buildStore());
	});
	afterEach(() => rmSync(root, { recursive: true, force: true }));

	test('resolves the index and a known dataset inside the store', () => {
		expect(pleiadesIndexPath(store)).toBe(join(store, 'pleiades.json'));
		expect(pelagiosDatasetPath(store, 'provinces')).toBe(
			join(store, 'pelagios', 'provinces.geojson'),
		);
	});

	test('an absent file is null, never a throw from deeper down', () => {
		expect(pelagiosDatasetPath(store, 'roads_high')).toBeNull();
	});

	test('a dataset name outside the closed list is refused, even for a file the store holds', () => {
		expect(pelagiosDatasetPath(store, 'extra')).toBeNull();
		expect(pelagiosDatasetPath(store, '../secret')).toBeNull();
		expect(pelagiosDatasetPath(store, 'provinces.geojson')).toBeNull();
		expect(PELAGIOS_DATASETS).toContain('provinces');
	});

	test('traversal out of the store is refused', () => {
		expect(gazetteerFilePath(store, '../secret.geojson')).toBeNull();
	});

	test('a SYMLINK pointing out of the store is refused too', () => {
		symlinkSync(outside, join(store, 'pelagios', 'roads_low.geojson'));
		expect(pelagiosDatasetPath(store, 'roads_low')).toBeNull();
	});

	// a re-provision may remove a file between the lookup and its use
	test('a file gone after it was found, or unresolvable, is absent or unavailable, never a raw error', async () => {
		symlinkSync(
			join(store, 'pelagios', 'nowhere.geojson'),
			join(store, 'pelagios', 'roads_low.geojson'),
		);
		expect(pelagiosDatasetPath(store, 'roads_low')).toBeNull();
		// a symlink loop, and a file where the folder should be: absent, never a throw
		symlinkSync(
			join(store, 'pelagios', 'roads_high.geojson'),
			join(store, 'pelagios', 'roads_high.geojson'),
		);
		expect(pelagiosDatasetPath(store, 'roads_high')).toBeNull();
		writeFileSync(join(store, 'not_a_folder'), 'x');
		expect(gazetteerFilePath(store, 'not_a_folder/provinces.geojson')).toBeNull();

		await expect(readGazetteerFile(join(store, 'pelagios', 'gone.geojson'))).rejects.toMatchObject({
			code: 'tool.dependency_unavailable',
		});

		const opened = spyOn(Bun, 'file').mockImplementationOnce(
			() =>
				({
					stat: () => Promise.reject(Object.assign(new Error('gone'), { code: 'ENOENT' })),
				}) as unknown as ReturnType<typeof Bun.file>,
		);
		try {
			expect(await readGazetteerParsed(store, 'pleiades.json', JSON.parse)).toBeNull();
		} finally {
			opened.mockRestore();
		}
	});

	// a file damaged where it was installed is unavailable, never searched as U+FFFD
	test('a store file is read as UTF-8, and one that is not is unavailable', async () => {
		const index = join(store, 'pleiades.json');
		writeFileSync(index, '[["Ripollès","1"]]');
		expect(await readGazetteerFile(index)).toBe('[["Ripollès","1"]]');
		writeFileSync(index, Buffer.from('[["Ripollès","1"]]', 'latin1'));
		const error = await readGazetteerFile(index).catch((caught: unknown) => caught);
		expect(error).toBeInstanceOf(DedaloError);
		expect((error as DedaloError).code).toBe('tool.dependency_unavailable');
		expect((error as DedaloError).message).toMatch(/pleiades\.json is not UTF-8/);
	});
});

describe('gazetteer store — the provisioning script', () => {
	// the store may be read while it is provisioned again: a file is swapped whole
	test('a file is replaced whole, and a failed write leaves the old one and no temporary', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'uca_provision_'));
		try {
			const target = join(dir, 'pleiades.json');
			writeFileSync(target, 'old');
			const writes = spyOn(Bun, 'write');
			try {
				await writeReplacing(target, 'new');
				expect(writes).toHaveBeenCalledTimes(1);
				expect(String(writes.mock.calls[0]?.[0])).not.toBe(target); // never written in place
			} finally {
				writes.mockRestore();
			}
			expect(readFileSync(target, 'utf8')).toBe('new');
			expect(readdirSync(dir)).toEqual(['pleiades.json']);

			// the rename fails on a directory in the target's place: nothing of it may stay
			const blocked = join(dir, 'blocked.geojson');
			mkdirSync(blocked);
			await expect(writeReplacing(blocked, 'layer')).rejects.toThrow();
			expect(readdirSync(dir).sort()).toEqual(['blocked.geojson', 'pleiades.json']);
			expect(readFileSync(target, 'utf8')).toBe('new');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test('every store file the script writes goes through writeReplacing', () => {
		const source = readFileSync(
			join(import.meta.dir, '../../tools/tool_uca_maps/gazetteers/provision.ts'),
			'utf8',
		);
		expect(source.match(/Bun\.write\(/g)).toHaveLength(1); // the temporary, inside writeReplacing
		expect(source.match(/await writeReplacing\(/g)).toHaveLength(2); // the index and each layer
	});

	// the script copies the list instead of importing it: a layer added to one
	// side only is served but never installed, or installed but never served
	test('provisions exactly the Pelagios layers the store serves', () => {
		expect([...PROVISIONED_DATASETS].sort()).toEqual([...PELAGIOS_DATASETS].sort());
	});
});
