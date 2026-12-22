/**
 * REPORT ISSUE — one failed item of a REPORT (P2-23; owner decision 1, 2026-12-20).
 *
 * A REPORT is a payload that lists per-item outcomes instead of failing as a whole: a
 * maintenance widget's `errors[]`, an importer's `failed[]`, a diffusion run's
 * `result.errors[]`. Such a payload rides an ok:true body (or a job record), and nothing
 * filters `data` on its way to the browser (SEC-18) — so a raw exception text put there
 * (a driver message, an fs path, a SQL fragment, an upstream's body) reaches whoever can
 * read the report.
 *
 * THE RULE. A report entry for a failure is built HERE and nowhere else:
 *  - the thrown value goes to the SERVER LOG, once, through logError, with the request id;
 *  - the wire carries the registered error body (`code`, `category`, the registry's
 *    sentence as `message`, `label_key`, `retryable`, declared `details` — the converter's
 *    own toErrorBody), the `request_id` that finds the log line, and an optional `subject`
 *    (WHICH item failed: a table, a tld, a row number, a file name — engine-known text,
 *    never the exception's).
 * A tool that declares reason keys embeds its per-item refusals with `toolErrorBody`
 * (src/core/tools/reason_keys.ts), which adds the tool's `reason_key`; this is the same
 * body for everything else. The client renders either with `report_issue_text`
 * (client/dedalo/core/common/js/render_api_error.js): label first, request id after.
 *
 * Gate: error_taxonomy_tripwire A5/A6 — raw exception text in a payload, judged on the
 * AST (Q1.4); test/unit/report_issue_native.test.ts pins the body.
 */

import { currentRequestId } from '../security/request_context.ts';
import { toDedaloError, toErrorBody } from './convert.ts';
import { DedaloError } from './dedalo_error.ts';
import { logError } from './log.ts';
import type { ErrorCode } from './registry.ts';
import type { ApiErrorBody } from './schema.ts';

/** Log-only identifiers of the failed item (DedaloError coordinates). */
type ErrorCoordinates = Readonly<Record<string, string | number>>;

/** One failed item of a report, as the wire carries it. */
export interface ReportIssue extends ApiErrorBody {
	/** The request whose log holds the thrown value ('' outside a request scope). */
	readonly request_id: string;
	/** WHICH item failed — engine-known text (table, tld, row, file), never the exception's. */
	readonly subject?: string;
}

/** Where a report issue was raised: the log's subsystem, and what to call the item. */
export interface ReportIssueSite {
	/** The `[subsystem]` of the log line. */
	readonly subsystem: string;
	/** The item that failed (see ReportIssue.subject). */
	readonly subject?: string;
	/**
	 * The registered code to report a NON-typed throw under (a driver / fs error): the
	 * surface's own failure code (e.g. `maintenance.action_failed`). A thrown DedaloError
	 * keeps its own code. Absent: `internal.unexpected`.
	 */
	readonly code?: ErrorCode;
	/** Log-only coordinates (the line's `k=v` fields): the item's ids, never the wire's. */
	readonly coordinates?: ErrorCoordinates;
}

/** The thrown value as the typed error the issue reports: its own, or the site's code. */
function typedIssue(error: unknown, site: ReportIssueSite): DedaloError {
	if (error instanceof DedaloError || site.code === undefined) return toDedaloError(error);
	return new DedaloError(site.code, { cause: error, coordinates: site.coordinates });
}

/**
 * The site's identity on the LOG line, whatever the thrown value's own coordinates: its
 * coordinates and its subject — what matches a report line to its log line when no request
 * id does (a background run).
 */
function siteFields(site: ReportIssueSite): ErrorCoordinates | undefined {
	const fields = {
		...site.coordinates,
		...(site.subject === undefined ? {} : { subject: site.subject }),
	};
	return Object.keys(fields).length === 0 ? undefined : fields;
}

/**
 * Report one failed item: the thrown value to the log (with the request id), the
 * registered body + request id + subject to the wire. Never returns exception text.
 */
export function reportIssue(error: unknown, site: ReportIssueSite): ReportIssue {
	const typed = typedIssue(error, site);
	const requestId = currentRequestId();
	logError(typed, {
		subsystem: site.subsystem,
		requestId: requestId === '' ? undefined : requestId,
		fields: siteFields(site),
	});
	// The converter's `debug` block (DEDALO_DEBUG_API_ERRORS) holds the exception and its
	// stack: an issue is DATA — kept in job results and stored reports that outlive the
	// switch — so it never carries one. The raw text is in the log line above.
	const { debug, ...body } = toErrorBody(typed);
	return {
		...body,
		request_id: requestId,
		...(site.subject === undefined ? {} : { subject: site.subject }),
	};
}

/** A report line: a fixed sentence the engine wrote, or an issue. */
export type ReportEntry = string | ReportIssue;

/**
 * A report entry as one line of TEXT — for the surfaces that print rather than render (a
 * terminal installer step, a joined `failAction` message, a log): a sentence as written;
 * an issue as `<subject>: <registry sentence> (<code>, request <id>)`. The client twin is
 * `report_issue_text` (render_api_error.js).
 */
export function reportEntryText(entry: ReportEntry): string {
	if (typeof entry === 'string') return entry;
	const subject = entry.subject === undefined ? '' : `${entry.subject}: `;
	const request = entry.request_id === '' ? '' : `, request ${entry.request_id}`;
	return `${subject}${entry.message} (${entry.code}${request})`;
}

/** Is this value a report issue (a registered body with a request id)? For consumers that also read legacy string lines. */
export function isReportIssue(value: unknown): value is ReportIssue {
	if (typeof value !== 'object' || value === null) return false;
	const issue = value as Partial<ReportIssue>;
	return typeof issue.code === 'string' && typeof issue.request_id === 'string';
}
