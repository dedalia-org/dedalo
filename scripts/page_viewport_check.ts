/**
 * PAGE VIEWPORT CHECK — the main pages, rendered on a phone, judged.
 *
 * `bun run test:pages:phone [--page a,b] [--shots <dir>] [--port <n>]`
 *
 * The page half of test:tools:phone: same suite server door, same viewport and
 * same judge (scripts/lib/phone_judge.ts), but over the whole page and over
 * everything that answers a tap. Cases and allowed exceptions:
 * test/helpers/page_phone_ratchet.ts. An exception no page needs is red.
 *
 * Needs `bun run test:db:setup` once (the suite database).
 */

import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import puppeteer from 'puppeteer';
import { readEnv } from '../src/config/env.ts';
import { PAGE_PHONE_CASES, PAGE_PHONE_EXEMPT } from '../test/helpers/page_phone_ratchet.ts';
import { acquireSuiteRunLock } from '../test/helpers/suite_run_lock.ts';
import { PHONE_HIT_TARGET_PX } from '../test/helpers/tool_phone_ratchet.ts';
import {
	findFreePort,
	localSuiteFingerprint,
	repointProcessToSuiteDatabase,
	resolveSuiteDatabase,
	startClientTestServer,
	suiteServerPaths,
} from './client_test_server.ts';
import { guardDialogs, onConsoleError, onPageError } from './lib/browser_probe.ts';
import { judgePhone, PHONE_DEVICE } from './lib/phone_judge.ts';

const args = Bun.argv.slice(2);
const flag = (name: string): string | undefined => {
	const i = args.indexOf(name);
	return i === -1 ? undefined : args[i + 1];
};
const only = flag('--page')?.split(',');
const shotsDir = flag('--shots');
const unknown = (only ?? []).filter((name) => !(name in PAGE_PHONE_CASES));
if (unknown.length > 0) {
	console.error(
		`unknown page: ${unknown.join(', ')} (${Object.keys(PAGE_PHONE_CASES).join(', ')})`,
	);
	process.exit(1);
}
const queue = Object.entries(PAGE_PHONE_CASES).filter(([name]) => only?.includes(name) ?? true);
const total = queue.length;

// the repoint must precede the first dynamic import that connects
const { suiteDb } = resolveSuiteDatabase();
// the session store too: without the path, createSession writes into the installation's
repointProcessToSuiteDatabase(suiteDb, suiteServerPaths().sessionDbPath);
acquireSuiteRunLock(suiteDb, 'test:pages:phone'); // one suite run at a time

const { createSession, SESSION_COOKIE } = await import('../src/core/security/session_store.ts');
const { issueSessionMediaKey } = await import('../src/core/media/protection.ts');

const server = await startClientTestServer({
	suiteDb,
	expectedFingerprint: await localSuiteFingerprint(),
	port: await findFreePort(Number.parseInt(flag('--port') ?? '4390', 10)),
	log: (m) => console.log(m),
});
const executablePath = readEnv('PUPPETEER_EXECUTABLE_PATH');
const used = new Set<string>();
let red = 0;

/** One page in its own browser context: a first visit, no storage left by another case. */
async function runCase(
	browser: Awaited<ReturnType<typeof puppeteer.launch>>,
	[name, page_case]: (typeof queue)[number],
): Promise<void> {
	const problems: string[] = [];
	const notes = new Set<string>(); // information, not a verdict (a missing media file)
	const context = await browser.createBrowserContext();
	try {
		if (!page_case.anonymous) {
			const value = createSession(-1, 'root', true, issueSessionMediaKey());
			const domain = new URL(server.origin).hostname;
			await context.setCookie({ name: SESSION_COOKIE, value, domain, path: '/' });
		}
		const page = await context.newPage();
		guardDialogs(page);
		onConsoleError(page, (text, where) => notes.add(`${text}${where}`));
		onPageError(page, (text) => problems.push(`pageerror: ${text.slice(0, 600)}`), true);
		await page.emulate(PHONE_DEVICE);
		const settle = async (): Promise<void> => {
			await page.waitForNetworkIdle({ idleTime: 500, timeout: 20_000 }).catch(() => {});
			await new Promise((r) => setTimeout(r, 700));
		};
		await page.goto(`${server.origin}/dedalo/core/page/?${page_case.url}`, {
			waitUntil: 'networkidle0',
			timeout: 60_000,
		});
		// components build as they enter the viewport: scroll through like a user
		await page.evaluate(async () => {
			for (let y = 0, i = 0; y < document.documentElement.scrollHeight && i < 60; i++) {
				window.scrollTo(0, y);
				y += window.innerHeight * 0.8;
				await new Promise((r) => setTimeout(r, 150));
			}
		});
		await settle();
		await page.waitForSelector(page_case.ready, { timeout: 20_000 });
		await page.evaluate(() => window.scrollTo(0, 0));
		for (const selector of page_case.taps ?? []) {
			await page.waitForSelector(selector, { visible: true, timeout: 10_000 });
			await page.tap(selector);
			await settle();
		}
		const judged = await judgePhone(page, {
			root: page_case.root ?? 'body',
			errorPanel: '.api_error_panel, .content_data_error',
			minTarget: PHONE_HIT_TARGET_PX,
			anyTappable: true,
			fieldText: true,
			exempt: PAGE_PHONE_EXEMPT,
		});
		problems.push(...judged.problems);
		for (const selector of judged.used) used.add(selector);
		if (shotsDir) await page.screenshot({ path: join(shotsDir, `${name}.png`) });
	} catch (err) {
		problems.push(`did not render: ${(err as Error).message.split('\n')[0]}`);
	} finally {
		await context.close();
	}
	if (problems.length > 0) red++;
	const lines = [`\n${problems.length === 0 ? 'PASS' : 'FAIL'}     ${name}`];
	for (const p of new Set(problems)) lines.push(`    - ${p}`);
	if (problems.length > 0)
		for (const n of [...notes].slice(0, 4)) lines.push(`    · console: ${n}`);
	console.log(lines.join('\n'));
}

try {
	if (shotsDir) mkdirSync(shotsDir, { recursive: true });
	const browser = await puppeteer.launch({
		headless: true,
		args: ['--no-sandbox', '--disable-setuid-sandbox'],
		...(executablePath ? { executablePath } : { channel: 'chrome' as const }),
	});
	try {
		await Promise.all(
			[1, 2, 3].map(async () => {
				for (let next = queue.shift(); next; next = queue.shift()) await runCase(browser, next);
			}),
		);
	} finally {
		await browser.close();
	}
} finally {
	await server.stop();
}

if (only === undefined) {
	for (const { selector } of PAGE_PHONE_EXEMPT.filter((e) => !used.has(e.selector))) {
		red++;
		console.log(`\nFAIL     exception no page needs — delete it: ${selector}`);
	}
}
console.log(`\n${total} pages judged, ${red} red.`);
process.exit(red === 0 ? 0 : 1);
