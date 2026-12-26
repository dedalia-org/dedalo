/**
 * A spy on every directory LISTING, sync and async (`node:fs` readdirSync,
 * `node:fs/promises` readdir): `observe` gets the path, the listing goes through. For the
 * gates that count what a loop reads per item. Restore it (`mockRestore`) in a finally.
 */
import { spyOn } from 'bun:test';
import * as nodeFs from 'node:fs';
import * as nodeFsPromises from 'node:fs/promises';

export function spyOnListings(observe: (path: string) => void): { mockRestore: () => void } {
	const listSync = nodeFs.readdirSync;
	const listAsync = nodeFsPromises.readdir;
	const spies = [
		spyOn(nodeFs, 'readdirSync').mockImplementation(((...args: Parameters<typeof listSync>) => {
			observe(String(args[0]));
			return listSync(...args);
		}) as typeof nodeFs.readdirSync),
		spyOn(nodeFsPromises, 'readdir').mockImplementation(((
			...args: Parameters<typeof listAsync>
		) => {
			observe(String(args[0]));
			return listAsync(...args);
		}) as typeof nodeFsPromises.readdir),
	];
	return {
		mockRestore: () => {
			for (const spy of spies) spy.mockRestore();
		},
	};
}
