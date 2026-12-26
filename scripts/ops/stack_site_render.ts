/**
 * THE FULL STACK'S SITE, RENDERED BY THIS IMAGE (RCZ-030) — the renderer the image
 * update runs INSIDE THE NEW IMAGE before it brings that image up:
 *
 *   {"plan": <.dedalo-install/install.plan.json>, "state": <…/install.state.json>,
 *    "body_limits": "<DEDALO_PROXY_BODY_LIMITS of .dedalo.env, or empty>"} on stdin
 *     | docker run --rm -i --network none --entrypoint bun <image> run scripts/ops/stack_site_render.ts
 *
 * The record travels on stdin (no mount: nothing of the host is readable to the
 * container but what the updater hands it). Output: the site's exact bytes on stdout,
 * exit 0; a refusal (a broken or foreign record, an answer the site needs and the
 * record lacks — src/core/install/host/stack/site_rerender.ts) on stderr, exit 1.
 * Writes nothing.
 */

import { join } from 'node:path';
import {
	renderRecordedStackSite,
	type StackRecord,
} from '../../src/core/install/host/stack/site_rerender.ts';

try {
	const record = JSON.parse(await Bun.stdin.text()) as Partial<StackRecord>;
	const site = renderRecordedStackSite(
		{
			plan: record.plan ?? null,
			state: record.state ?? null,
			body_limits: record.body_limits ?? null,
		},
		join(import.meta.dir, '..', '..'),
	);
	process.stdout.write(site);
	process.exit(0);
} catch (error) {
	console.error(`stack_site_render: ${(error as Error).message}`);
	process.exit(1);
}
