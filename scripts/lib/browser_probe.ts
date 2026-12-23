/**
 * BROWSER PROBE — the page-watching pieces scripts/feature_crawl.ts (test:crawl)
 * and the phone checks (tool_viewport_check.ts, page_viewport_check.ts) share: the dialog guard,
 * the uncaught-error and console-error listeners, the API `ok:false` listener and
 * the network settle. Each script keeps its own verdict; this is only how a page
 * is observed.
 */

import type { HTTPRequest, HTTPResponse, Page } from 'puppeteer';

/** A blocking alert/confirm freezes CDP (every later call times out): answer it at once. */
export function guardDialogs(page: Page, accept = false): void {
	page.on('dialog', (dialog) => {
		void (accept ? dialog.accept() : dialog.dismiss()).catch(() => {});
	});
}

/**
 * Open `url` and wait for the network to go idle. A page that never does is refused
 * NAMING the page and the requests still open: "Navigation timeout" alone cannot tell
 * a hung request from a slow machine.
 */
export async function gotoIdle(page: Page, url: string, timeout = 60_000): Promise<void> {
	const open = new Set<HTTPRequest>();
	const started = (request: HTTPRequest) => void open.add(request);
	const ended = (request: HTTPRequest) => void open.delete(request);
	page.on('request', started);
	page.on('requestfinished', ended);
	page.on('requestfailed', ended);
	try {
		await page.goto(url, { waitUntil: 'networkidle0', timeout });
	} catch (error) {
		const pending = [...open].map((r) => `${r.method()} ${r.resourceType()} ${r.url()}`);
		throw new Error(
			`${(error as Error).message.split('\n')[0]} — ${url}; ${pending.length} request(s) still open${pending.length > 0 ? `: ${pending.slice(0, 5).join(', ')}` : ''}`,
			{ cause: error },
		);
	} finally {
		page.off('request', started);
		page.off('requestfinished', ended);
		page.off('requestfailed', ended);
	}
}

/** Uncaught page errors — a verdict for both scripts. `stack` keeps the trace. */
export function onPageError(page: Page, sink: (text: string) => void, stack = false): void {
	page.on('pageerror', (err) => {
		const e = err as Error;
		sink(String((stack ? e.stack : e.message) ?? err));
	});
}

/** console.error lines (INFO, not a verdict), with the script location when known. */
export function onConsoleError(page: Page, sink: (text: string, where: string) => void): void {
	page.on('console', (msg) => {
		if (msg.type() !== 'error') return;
		const at = msg.stackTrace()[0];
		const where = at?.url ? ` @ ${at.url.replace(/^.*\/dedalo\//, '')}:${at.lineNumber}` : '';
		sink(msg.text().slice(0, 200), where);
	});
}

/**
 * Every JSON API answer with `ok:false`, named by its action and target. NOT
 * exported: a consumer holds the ApiFailureLog (watchApiFailures), whose read
 * drains first — a raw sink would let a call site read before the drain again.
 */
function onApiFailure(
	page: Page,
	origin: string,
	sink: (failure: ApiFailure) => void,
): () => Promise<void> {
	// Each failure reaches the sink only once its body is read (a CDP round trip
	// AFTER the response event): a judge that reads the sink without draining
	// first races it — an expected code filtered too early is reported, and a
	// failure that lands after the report is lost (a false green).
	const pending = new Set<Promise<void>>();
	page.on('response', (res: HTTPResponse) => {
		if (!res.url().includes('/api/') || !(res.headers()['content-type'] ?? '').includes('json'))
			return;
		const read: Promise<void> = res
			.json()
			.then((body: { ok?: boolean; error?: { code?: string } }) => {
				if (body?.ok !== false) return;
				let what = res.url().replace(origin, '');
				try {
					const rqo = JSON.parse(res.request().postData() ?? '{}');
					what = `${rqo.action ?? '?'} ${rqo.source?.model ?? ''} ${rqo.source?.section_tipo ?? ''}/${rqo.source?.tipo ?? ''}${rqo.source?.section_id ? `/${rqo.source.section_id}` : ''}`;
				} catch {}
				sink({ url: what, code: body.error?.code ?? 'unknown' });
			})
			.catch(() => {})
			.finally(() => pending.delete(read));
		pending.add(read);
	});
	/** Settle every body read already started (the sink has seen each of them). */
	return async () => {
		while (pending.size > 0) await Promise.all([...pending]);
	};
}

/** One `ok:false` API answer: the action and target it named, and its error code. */
export interface ApiFailure {
	url: string;
	code: string;
}

/**
 * A page's API failures behind ONE door with ONE read: `take` drains every body read
 * already started (onApiFailure's drain), then empties the log and returns what it
 * held. A judge therefore cannot read the list early — the race where an expected
 * code, filtered before its body landed, came back as a finding (and a late failure
 * was lost) cannot be written at a call site — and a page is judged from ONE list
 * (review of 436a158738: a second, peeking read beside `take` let a call site swap
 * the two and empty the log before the report).
 */
export interface ApiFailureLog {
	/** Drain, empty the log, return everything it held. */
	take(): Promise<ApiFailure[]>;
}

/** The failures of `taken` that `expected` does not accept (filter AFTER the take's drain). */
export function unexpectedFailures(
	taken: readonly ApiFailure[],
	expected?: (code: string) => boolean,
): ApiFailure[] {
	return expected === undefined ? [...taken] : taken.filter((f) => !expected(f.code));
}

/** Watch `page`'s API answers into an ApiFailureLog (see onApiFailure). */
export function watchApiFailures(page: Page, origin: string): ApiFailureLog {
	let failures: ApiFailure[] = [];
	const drain = onApiFailure(page, origin, (failure) => failures.push(failure));
	return {
		async take() {
			await drain();
			const held = failures;
			failures = [];
			return held;
		},
	};
}

/** Wait until the page's network has been idle for `idleMs` (bounded, never throws). */
export async function settle(page: Page, idleMs = 500, timeoutMs = 20_000): Promise<void> {
	await page.waitForNetworkIdle({ idleTime: idleMs, timeout: timeoutMs }).catch(() => {});
}

/**
 * Open a page and let it settle. Not `networkidle0`: Chrome never finishes a `no-store`
 * response nobody reads (a missing media file's 404), and one of those failed the page.
 */
export async function openSettled(page: Page, url: string): Promise<void> {
	await page.goto(url, { waitUntil: 'load', timeout: 60_000 });
	await settle(page);
}
