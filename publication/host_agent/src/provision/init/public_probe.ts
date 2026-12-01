/**
 * WHAT ONE PUBLIC URL ANSWERED, IN PLAIN WORDS (clarity plan §3.6: "the end is proved from
 * outside"). The exec door publicProbe (src/exec.ts) sends one request through the web server of
 * this host — the site's own name, resolved to this machine, no redirect followed — and prints
 * `<status>\t<content type>\t<redirect target>`. This module reads that line and judges it
 * against what the entry must be (public_urls.ts PublicUrlKind): ok, or what is wrong AND what
 * to do about it.
 *
 * A status alone is not the proof: a website that answers every unknown address with its own
 * page gives 200 for the API's script too, and the documentation page then opens blank. So the
 * Content-Type is judged with the status.
 *
 * PURE, ZERO-DEPENDENCY.
 */
import type { ExecResult } from '../exec_contract';
import type { PublicUrl, PublicUrlKind } from '../public_urls';

/** The probe's answer: what the web server said, or how the request itself ended. */
export type ProbeAnswer =
	| {
			readonly kind: 'answered';
			readonly status: number;
			readonly contentType: string;
			readonly redirect: string;
	  }
	| { readonly kind: 'no_answer'; readonly exit: number };

/** The door's result → the answer. A status of 000 is curl's "no response" (its exit says why). */
export function readProbe(result: ExecResult): ProbeAnswer {
	const [status = '', contentType = '', redirect = ''] = result.stdout.trim().split('\t');
	if (!/^[1-5]\d\d$/.test(status))
		return { kind: 'no_answer', exit: result.code === 0 ? -1 : result.code };
	return {
		kind: 'answered',
		status: Number(status),
		contentType: contentType.toLowerCase(),
		redirect,
	};
}

/** curl's exit codes for "the certificate is not trusted" (60) and its kin (the chain, the name). */
const CERTIFICATE_EXITS = new Set([51, 58, 60, 77]);

/** The request failed because the certificate is not trusted: the same request is sent once more without that check. */
export function certificateRefused(answer: ProbeAnswer): boolean {
	return answer.kind === 'no_answer' && CERTIFICATE_EXITS.has(answer.exit);
}

/**
 * curl's exit codes that say the same for EVERY address of the site: nothing accepts the
 * connection (7: refused, no route) or there is no curl (127). A timeout (28, or the door's 124)
 * is NOT one of them: one slow address says nothing about the next.
 */
const CONNECTION_EXITS = new Set([7, 127]);

/** The request never reached a web server, and no later address of the same site would either. */
export function connectionRefused(answer: ProbeAnswer): boolean {
	return answer.kind === 'no_answer' && CONNECTION_EXITS.has(answer.exit);
}

/** What the host looks like to the judgement: the names its fixes quote. */
export interface ProbeContext {
	/** The web server's unit, bare (`apache2`, `httpd`, `nginx`). */
	readonly webUnit: string;
	/** API v2's unit, bare. */
	readonly v2Unit: string;
	/** API v1's PHP-FPM unit, bare; null on a v2-only host. */
	readonly v1Unit: string | null;
	/** Where the request was sent (`127.0.0.1:443`). */
	readonly sentTo: string;
	/** The command that runs init again (it restores the vhost's include line). */
	readonly rerun: string;
}

export interface ProbeVerdict {
	readonly ok: boolean;
	/** `HTTP 200`, `no answer`… */
	readonly status: string;
	/** What is wrong, in plain words; '' when ok. */
	readonly problem: string;
	/** What to do about it; '' when ok. */
	readonly fix: string;
}

const EXPECTED_TYPE: Readonly<
	Record<PublicUrlKind, { readonly word: string; readonly named: string }>
> = Object.freeze({
	json: { word: 'json', named: 'JSON' },
	html: { word: 'text/html', named: 'an HTML page' },
	css: { word: 'text/css', named: 'a style sheet' },
	script: { word: 'javascript', named: 'a script' },
	yaml: { word: 'yaml', named: 'YAML' },
});

const wrong = (status: string, problem: string, fix: string): ProbeVerdict => ({
	ok: false,
	status,
	problem,
	fix,
});

/** The unit that serves `entry`'s API (v1: its PHP-FPM unit). */
function apiUnit(entry: PublicUrl, ctx: ProbeContext): string {
	return entry.api === 'v1' ? (ctx.v1Unit ?? ctx.webUnit) : ctx.v2Unit;
}

/** How the request ended without any answer, by curl's exit code. */
function noAnswer(exit: number, ctx: ProbeContext): ProbeVerdict {
	const status = 'no answer';
	if (exit === 127)
		return wrong(
			'not checked',
			'this server has no curl, so the address was not fetched',
			'install curl and run init again, or open the address in a browser',
		);
	if (exit === 7)
		return wrong(
			status,
			`nothing answers at ${ctx.sentTo}, where the site's vhost listens`,
			`start the web server: systemctl start ${ctx.webUnit}`,
		);
	if (exit === 28 || exit === 124)
		return wrong(
			status,
			`the web server at ${ctx.sentTo} did not answer in time`,
			`see what it is doing: systemctl status ${ctx.webUnit}`,
		);
	if (exit === 35)
		return wrong(
			status,
			`the web server at ${ctx.sentTo} did not complete a TLS connection`,
			"check the vhost's certificate lines, then reload the web server",
		);
	return wrong(
		status,
		`the request could not be sent (curl ended with exit ${exit})`,
		`see the web server's state: systemctl status ${ctx.webUnit}`,
	);
}

/** public_urls.ts V1_PUBLIC_ENTRIES' data call: its 404 is the routing's, not a missing API. */
const V1_DATA_CALL_ID = 'v1.json';

/** 404: nothing serves the address. A file a page loads has its own reading (the page itself answered). */
function notFound(entry: PublicUrl, ctx: ProbeContext, pageOk: boolean): ProbeVerdict {
	const status = 'HTTP 404';
	if (entry.loadedBy !== undefined && pageOk) {
		return wrong(
			status,
			'the page answers but this file it loads does not, so the page opens blank',
			'the API v2 release on this server lacks its documentation files: push API v2 again from the work system (Maintenance, Publication hosts, Push API releases)',
		);
	}
	if (entry.id === V1_DATA_CALL_ID) {
		return wrong(
			status,
			"the web server does not route API v1's data calls into its JSON door (json/index.php): the instance's web include lacks v1's routing rules",
			`run init again: it renders the web include with them and reloads the web server (${ctx.rerun})`,
		);
	}
	if (entry.api === 'v1') {
		return wrong(
			status,
			'the web server finds no API v1 at this address',
			`run init again so it restores the vhost's include line (${ctx.rerun}); if it stays, push API v1 again from the work system`,
		);
	}
	return wrong(
		status,
		'the web server does not hand this address to API v2: the vhost does not include this instance, or the website answers the address first',
		`run init again so it restores the vhost's include line: ${ctx.rerun}`,
	);
}

/** 5xx: the web server answered for an API that did not. */
function serverError(entry: PublicUrl, status: number, ctx: ProbeContext): ProbeVerdict {
	const unit = apiUnit(entry, ctx);
	const named = `HTTP ${status}`;
	if (status === 503 && entry.id === 'v2.health') {
		return wrong(
			named,
			'API v2 runs but cannot read one of its databases',
			// C11 S3#1: never "the password typed here" / "the statements init printed" — init may have
			// created the account itself, and MariaDB may be what is down. The account line below
			// says what MariaDB answered when init asked as that account; the log names the database.
			`the line about the MariaDB account below says what MariaDB answered when init asked as that account; API v2's log names the database it cannot read: journalctl -u ${apiUnit(entry, ctx)} -n 50`,
		);
	}
	if (status === 502 || status === 503 || status === 504) {
		return wrong(
			named,
			`the web server reaches no running API ${entry.api}`,
			`see why it is not running: systemctl status ${unit}`,
		);
	}
	return wrong(
		named,
		`API ${entry.api} answered with an error of its own`,
		`read its log: journalctl -u ${unit} -n 50`,
	);
}

/** 200 with the wrong kind of content: something else answers at the address. */
function wrongContent(entry: PublicUrl, contentType: string, ctx: ProbeContext): ProbeVerdict {
	const got = contentType === '' ? 'no content type' : contentType.split(';')[0];
	return wrong(
		'HTTP 200',
		`the answer is ${got}, not ${EXPECTED_TYPE[entry.kind].named}: the website, not API ${entry.api}, answers this address`,
		`run init again so it restores the vhost's include line (${ctx.rerun}), and check that no rule of the website catches ${entry.path}`,
	);
}

/**
 * ` to <target>` for a redirect, or '' when the target is not a plain http(s) address. Printed
 * without its query, fragment or parameters: a redirect to a sign-in page carries a token there
 * (`?token=…`), and the screen never prints one (the output guard would refuse the line).
 */
function redirectTarget(redirect: string): string {
	const bare = redirect.split(/[?#;]/, 1)[0] ?? '';
	if (!/^https?:\/\/[A-Za-z0-9._~:/@!$&()*+,=%[\]-]{1,300}$/.test(bare)) return '';
	return ` to ${bare}${bare === redirect ? '' : ' (its query left out)'}`;
}

/** An answer that is neither 200, 404 nor 5xx. */
function otherStatus(
	answer: Extract<ProbeAnswer, { kind: 'answered' }>,
	entry: PublicUrl,
): ProbeVerdict {
	const status = `HTTP ${answer.status}`;
	if (answer.status >= 300 && answer.status < 400) {
		return wrong(
			status,
			`the web server redirects this address${redirectTarget(answer.redirect)} (the redirect was not followed)`,
			`API ${entry.api} must answer at the address itself: remove the rule of the vhost that redirects ${entry.path}`,
		);
	}
	if (answer.status === 401 || answer.status === 403) {
		return wrong(
			status,
			'the web server refuses the request',
			`an access rule of the vhost (a password, an address list) covers ${entry.path}: the public APIs must be reachable without it`,
		);
	}
	return wrong(
		status,
		'an answer the API does not give at this address',
		"see the web server's error log for this request",
	);
}

/**
 * The verdict of one entry. `pageOk`: the page that loads this file answered right (meaningful on
 * an entry with `loadedBy` only).
 */
export function judgeProbe(
	entry: PublicUrl,
	answer: ProbeAnswer,
	ctx: ProbeContext,
	pageOk = false,
): ProbeVerdict {
	if (answer.kind === 'no_answer') return noAnswer(answer.exit, ctx);
	if (answer.status === 404) return notFound(entry, ctx, pageOk);
	if (answer.status >= 500) return serverError(entry, answer.status, ctx);
	if (answer.status !== 200) return otherStatus(answer, entry);
	if (!answer.contentType.includes(EXPECTED_TYPE[entry.kind].word))
		return wrongContent(entry, answer.contentType, ctx);
	return { ok: true, status: 'HTTP 200', problem: '', fix: '' };
}
