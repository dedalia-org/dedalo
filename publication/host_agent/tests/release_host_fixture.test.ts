/**
 * The release fixture's host refuses every door release code never uses (web configtest, reload,
 * poll, host map, media access lists): a release path that reaches one is a red test naming the
 * door, never a silent pass through a stand-in that answers. Each refusal is proved here.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { fakeReleaseHost, prepareReleaseRoots } from './fixtures/release_host';

await prepareReleaseRoots();
const host = fakeReleaseHost();
afterAll(() => host.close());

describe('the release fixture refuses the doors release code never uses', () => {
	const doors: Array<[string, () => Promise<unknown>, string]> = [
		[
			'webConfigtest',
			() => host.exec.webConfigtest(),
			'release tests never run the web server configtest',
		],
		['webReload', () => host.exec.webReload(), 'release tests never reload the web server'],
		[
			'webActive',
			() => (host.exec.webActive as () => Promise<unknown>)(),
			'release tests never poll the web server',
		],
		[
			'startHostMap',
			() => host.exec.startHostMap(),
			'release tests never start the host map renderer',
		],
		[
			'mediaAccessLists',
			() => (host.exec.mediaAccessLists as (...a: unknown[]) => Promise<unknown>)([]),
			'release tests never read a media access list',
		],
	];
	for (const [name, call, message] of doors) {
		test(`${name} throws, naming itself`, async () => {
			await expect(call()).rejects.toThrow(message);
		});
	}
});
