/**
 * THE SCREENS OF tool_sitebuilder, as its user meets them (`test:tools:phone`).
 *
 * On a server with no daemon the tool draws ONE sentence, and a probe of that sentence passes
 * whatever the workspace looks like. So the run pairs its server with a stand-in daemon
 * (stand_in_site_builder.ts) that holds the sites below, and walks the tool through its screens,
 * each one judged — and shot — by scripts/tool_viewport_check.ts. A tool that shows its empty
 * state instead is red on the first screen: no site is ever listed.
 *
 * Names, addresses and messages are as long as real ones: a layout is only proved by the
 * content that breaks it.
 */

import type { Page } from 'puppeteer';
import type { StandInAnswer } from './stand_in_site_builder.ts';

const SITE = 'eastern-mediterranean-coins';
const SITE_NAME = 'Coins of the Eastern Mediterranean, 500 BC – 300 AD';
const DOMAIN = 'coins-of-the-eastern-mediterranean.museum.example.org';
const BROKEN = 'temporary-exhibition-2026';
const GONE = 'oral-history-archive';
const EARLIER = '20261220T091200456Z-77b0de';
const CURRENT = '20261223T101500123Z-9f3a1c';
const RELEASES = [CURRENT, EARLIER, '20261130T170305789Z-05c4aa'];
const PUBLISH_ERROR = 'The copy to the public web space stopped: no space left on the device';
const SESSION = '3f0c2a7e-6d0b-4a53-9f63-0d7f3c1b2a10';

const EVENTS = [
	{ type: 'turn_start', turn: 1, prompt: 'Make a home page with the newest coins' },
	{
		type: 'text',
		text: 'I will build a **home page** with the newest coins, in `src/pages/index.html`, over the public API.\n\n1. Read the catalogue from the publication API\n2. Add a grid of images with their mint and date\n\n```js\nconst answer = await fetch(`${API_BASE}/records?table=coins&limit=12&order=section_id&lang=lg-eng`)\n```\n\n| Mint | Period | Coins |\n|---|---|---|\n| Alexandria | Ptolemaic, 305 – 30 BC | 1284 |\n',
	},
	{
		type: 'tool',
		name: 'Read',
		summary: 'Read src/pages/catalogue/components/coin_grid_with_filters.ts',
	},
	{
		type: 'file_change',
		files: ['src/pages/index.html', 'src/pages/catalogue/components/coin_grid_with_filters.ts'],
	},
	{
		type: 'error',
		reason: 'turn_agent_exited',
		agent_output:
			'npm warn: /srv/sites/workspaces/eastern-mediterranean-coins/node_modules/.cache/build is not writable',
	},
	{ type: 'turn_end', state: 'idle' },
];

/** How the daemon answers the next publish: `running` until told otherwise, `silent` never. */
type PublishMode = 'running' | 'success' | 'failed' | 'silent';

export interface SitebuilderStage {
	page: Page;
	/** What each blocking question of the page said, in order; every one is accepted. */
	dialogs: string[];
	publish: (mode: PublishMode) => void;
	/** Reload the tool as a user who holds it, and may not publish. */
	signInWithoutPublishRights: () => Promise<void>;
}

/** The daemon the screens are drawn from. `reset` before each walk. */
export function sitebuilderDaemon(): {
	answer: StandInAnswer;
	publish: (mode: PublishMode) => void;
	reset: () => void;
} {
	let mode: PublishMode = 'running';
	let deleted = false;
	let current = CURRENT;
	const site = (slug: string, name: string) => ({
		slug,
		manifest: { slug, name, domain: DOMAIN },
		session: { state: slug === SITE ? 'idle' : 'running', session_id: null },
	});
	const production = { url: `https://${DOMAIN}/`, release: CURRENT };
	const sites = () => [
		...(deleted ? [] : [site(SITE, SITE_NAME)]),
		site('field-notes', 'Field notes'),
		{ slug: BROKEN, manifest: null, problem: 'manifest_unreadable', production },
		{ slug: GONE, manifest: null, problem: 'workspace_missing', production },
	];
	const routes: [RegExp, (request: Request) => Response | Promise<Response>][] = [
		[/^GET \/v1\/sites$/, () => Response.json({ data: sites() })],
		[
			/^DELETE \/v1\/sites\//,
			() => {
				deleted = true;
				return Response.json({
					deleted: SITE,
					purged_prod: true,
					removed_surfaces: ['preprod'],
					skipped_surfaces: [
						{
							surface: 'prod',
							reason: `/srv/www/${DOMAIN}/public does not declare itself this instance’s`,
						},
					],
				});
			},
		],
		[/\/sessions$/, () => Response.json({ data: [], session_id: SESSION })],
		[
			/\/events$/,
			() =>
				new Response(
					EVENTS.map(
						(body, seq) => `data: ${JSON.stringify({ seq, ts: '2026-12-23T10:15:00Z', body })}\n\n`,
					).join(''),
					{ headers: { 'Content-Type': 'text/event-stream' } },
				),
		],
		[
			/\/preview$/,
			() =>
				Response.json({
					url: `https://pre.${DOMAIN}/`,
					release: '20261223T113000321Z-c0ffee',
					production_url: production.url,
				}),
		],
		[/\/releases$/, () => Response.json({ releases: RELEASES, current, url: production.url })],
		[
			/\/rollback$/,
			async (request) => {
				current = ((await request.json()) as { release: string }).release;
				return Response.json({ release: current, url: production.url });
			},
		],
		// never answered: the engine gives up on it, and cannot know whether the site went live
		[
			/\/publish$/,
			() =>
				mode === 'silent'
					? new Promise<never>(() => {})
					: Response.json({ publish_id: 'p1' }, { status: 202 }),
		],
		[
			/\/publishes\/p1$/,
			() =>
				Response.json({
					outcome: mode === 'silent' ? 'running' : mode,
					url: production.url,
					error: mode === 'failed' ? PUBLISH_ERROR : null,
				}),
		],
	];
	return {
		answer: (request, pathname) => {
			const call = `${request.method} ${pathname}`;
			const route = routes.find(([pattern]) => pattern.test(call));
			return route
				? route[1](request)
				: Response.json({ title: `not staged: ${call}` }, { status: 404 });
		},
		publish: (next) => {
			mode = next;
		},
		reset: () => {
			mode = 'running';
			deleted = false;
			current = CURRENT;
		},
	};
}

export interface ToolScreen {
	name: string;
	/** The element the shot is taken around (the screen is taller than the phone). */
	focus?: string;
	show: (stage: SitebuilderStage) => Promise<void>;
}

const WAIT = { timeout: 15_000 };

async function openSite(page: Page, label: string): Promise<void> {
	await page.evaluate((text: string) => {
		const row = [...document.querySelectorAll<HTMLElement>('.sb_site')].find((li) =>
			li.textContent?.includes(text),
		);
		if (!row) throw new Error(`no site '${text}' in the list`);
		row.click();
	}, label);
	await page.waitForSelector('.sb_site.is_selected', WAIT);
}

/** Wait for a chat line of `selector` that says `text`. */
async function says(page: Page, selector: string, text: string): Promise<void> {
	await page.waitForFunction(
		(sel: string, wanted: string) =>
			[...document.querySelectorAll(sel)].some((el) => el.textContent?.includes(wanted)),
		WAIT,
		selector,
		text,
	);
}

/** It is in the document AND a reader scrolling to it finds it there, with nothing over it. */
async function onScreen(page: Page, selector: string): Promise<void> {
	const node = await page.waitForSelector(selector, WAIT);
	const found = await node?.evaluate((el) => {
		el.scrollIntoView({ block: 'center' });
		const box = el.getBoundingClientRect();
		const top = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
		return el.contains(top) ? null : `y ${Math.round(box.y)}, height ${Math.round(box.height)}`;
	});
	if (found) throw new Error(`${selector} is in the page but not to be seen (${found})`);
}

/** A failure stands in the conversation and nowhere else: no toast repeats it. */
async function saidOnce(page: Page): Promise<void> {
	const toasts = await page.$$eval('.bubbles_notification_container .bubble', (bubbles) =>
		bubbles.map((bubble) => bubble.textContent),
	);
	if (toasts.length > 0) throw new Error(`a toast says it too: ${JSON.stringify(toasts)}`);
}

async function press(page: Page, selector: string): Promise<void> {
	await page.waitForSelector(`${selector}:not([disabled])`, WAIT);
	await page.click(selector); // scrolls to it and clicks where it is: a covered button is not pressed
}

function expectDialogs(dialogs: string[], ...wanted: string[]): void {
	const said = dialogs.splice(0);
	const missing = wanted.filter((text, index) => !said[index]?.includes(text));
	if (missing.length > 0 || said.length !== wanted.length) {
		throw new Error(`the page asked ${JSON.stringify(said)}, expected ${JSON.stringify(wanted)}`);
	}
}

/** In the order a user would meet them; each starts from what the one before left. */
export const SITEBUILDER_SCREENS: readonly ToolScreen[] = [
	{
		name: 'site_list',
		show: async ({ page }) => {
			await page.waitForFunction(() => document.querySelectorAll('.sb_site').length === 4, WAIT);
			await says(page, '.sb_site', '⚠');
		},
	},
	{
		name: 'conversation',
		focus: '.sb_pane_chat',
		show: async ({ page }) => {
			await openSite(page, SITE_NAME);
			await page.waitForSelector('.sb_rollback', WAIT);
			await page.type('.sb_prompt', 'Make a home page with the newest coins');
			await press(page, '.sb_send');
			await page.waitForSelector('.sb_turn_end', WAIT);
		},
	},
	{
		name: 'releases',
		focus: '.sb_pane_preview',
		show: async ({ page, dialogs }) => {
			await page.waitForSelector('.sb_rollback button', WAIT);
			expectDialogs(dialogs);
		},
	},
	{
		name: 'release_taken_back',
		focus: '.sb_pane_chat',
		show: async ({ page, dialogs }) => {
			await press(page, '.sb_rollback button');
			await says(page, '.sb_production_state', EARLIER);
			await says(page, '.sb_notice', EARLIER);
			expectDialogs(dialogs, EARLIER);
		},
	},
	{
		name: 'publish_running',
		focus: '.sb_pane_chat',
		show: async ({ page, dialogs }) => {
			await press(page, '.sb_publish');
			await says(page, '.sb_notice', SITE);
			expectDialogs(dialogs, DOMAIN);
		},
	},
	{
		name: 'publish_unknown',
		focus: '.sb_pane_chat',
		show: async ({ page, dialogs, publish }) => {
			publish('success');
			await says(page, '.sb_notice', DOMAIN);
			const errors = await page.$$eval('.sb_error', (lines) => lines.length);
			publish('silent');
			await press(page, '.sb_publish');
			await page.waitForFunction(
				(before: number) => document.querySelectorAll('.sb_error').length === before + 1,
				WAIT,
				errors,
			);
			await onScreen(page, '.sb_error:last-of-type');
			await saidOnce(page);
			expectDialogs(dialogs, DOMAIN);
		},
	},
	{
		name: 'publish_failed',
		focus: '.sb_pane_chat',
		show: async ({ page, dialogs, publish }) => {
			publish('failed');
			await press(page, '.sb_publish');
			await says(page, '.sb_error', PUBLISH_ERROR);
			await saidOnce(page);
			expectDialogs(dialogs, DOMAIN);
		},
	},
	{
		name: 'broken_site',
		show: async ({ page }) => {
			await openSite(page, BROKEN);
			await page.waitForSelector('.sb_rollback', WAIT);
			await page.waitForSelector('.sb_notice', WAIT);
		},
	},
	{
		name: 'site_without_workspace',
		show: async ({ page }) => {
			await openSite(page, GONE);
			await page.waitForSelector('.sb_rollback', WAIT);
			await page.waitForSelector('.sb_notice', WAIT);
		},
	},
	{
		// the questions are the browser's own (window.confirm): their text is checked, and
		// what is drawn is what the tool says afterwards
		name: 'deleted',
		show: async ({ page, dialogs }) => {
			await openSite(page, SITE_NAME);
			await press(page, '.sb_delete');
			await says(page, '.sb_error', DOMAIN);
			expectDialogs(dialogs, SITE, DOMAIN);
		},
	},
	{
		name: 'no_publish_rights',
		show: async ({ page, signInWithoutPublishRights }) => {
			await signInWithoutPublishRights();
			await page.waitForSelector('.sb_empty', WAIT);
			const offered = await page.$$eval('.sb_pane, .sb_publish', (nodes) => nodes.length);
			if (offered > 0) throw new Error('the workspace is drawn for a user who may not use it');
			await saidOnce(page);
		},
	},
];
