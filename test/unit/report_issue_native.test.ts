/**
 * report_issue_native — the ONE builder of a report's failure entry (P2-23, decision 1;
 * src/core/errors/report_issue.ts, WC-2026-12-20-report-issue-entries).
 *
 * Pins the OUTCOME: an issue is the converter's registered body + the request id + an
 * engine-authored subject, the thrown value reaches the LOG (with that request id) and
 * never the entry — not its message, not its stack, not under DEDALO_DEBUG_API_ERRORS
 * (an issue is stored data; the converter's `debug` block is stripped). A typed throw
 * keeps its code and only a PUBLIC code's vetted sentence speaks; an untyped throw takes
 * the site's code. `reportEntryText` is the text form for terminal / fold surfaces.
 *
 * Hermetic: no database; the log is read through the sink seam (setLogSink), each capture
 * restoring its own sink (the stack is process-global: a leaked sink would swallow every
 * later file's output); the debug switch is pinned here, never read from a private file.
 */
import { afterAll, describe, expect, test } from 'bun:test';
import { fromOutcome, wireEntries } from '../../src/core/area_maintenance/widgets/support.ts';
import { toErrorBody, toErrorEnvelope } from '../../src/core/errors/convert.ts';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';
import {
	isReportIssue,
	type ReportIssue,
	reportEntryText,
	reportIssue,
} from '../../src/core/errors/report_issue.ts';
import {
	consoleSink,
	currentLogSink,
	type LogRecord,
	setLogSink,
} from '../../src/core/log/sink.ts';
import { runWithRequestContext } from '../../src/core/security/request_context.ts';

/** A message no entry may carry: a path, a credential-looking token and SQL. */
const RAW = 'ENOENT /srv/dedalo/private/secret_7Q.key: relation "matrix_zz" does not exist';

/** Capture the log records while `fn` runs (the sink seam, nothing printed); its own sink restored. */
function captured<T>(fn: () => T): { value: T; records: LogRecord[] } {
	const records: LogRecord[] = [];
	const restore = setLogSink(() => (record) => {
		records.push(record);
	});
	try {
		return { value: fn(), records };
	} finally {
		restore();
	}
}

/** Run `fn` with DEDALO_DEBUG_API_ERRORS pinned (never the desk's private file: CI leaves it unset). */
function withDebugFlag<T>(value: 'true' | 'false', fn: () => T): T {
	const previous = process.env.DEDALO_DEBUG_API_ERRORS;
	process.env.DEDALO_DEBUG_API_ERRORS = value;
	try {
		return fn();
	} finally {
		if (previous === undefined) delete process.env.DEDALO_DEBUG_API_ERRORS;
		else process.env.DEDALO_DEBUG_API_ERRORS = previous;
	}
}

afterAll(() => {
	// no capture outlives this file: the process's sink is the console's again
	expect(currentLogSink()).toBe(consoleSink);
});

function inRequest<T>(requestId: string, fn: () => T): T {
	return runWithRequestContext(
		{ principal: null, session: null, requestId, clientIp: '127.0.0.1' } as never,
		fn,
	);
}

/** Every string anywhere in the entry, for the "no raw text" check. */
function serialized(issue: ReportIssue): string {
	return JSON.stringify(issue);
}

describe('reportIssue — the registered body, the request id, the subject; the text to the log', () => {
	test('an untyped throw: the site code, its registry sentence, request id + subject; RAW only in the log', () => {
		const { value: issue, records } = captured(() =>
			inRequest('req_issue_1', () =>
				reportIssue(new Error(RAW), {
					subsystem: 'zz_report',
					subject: 'matrix_zz backfill',
					code: 'maintenance.action_failed',
				}),
			),
		);
		expect(issue.code).toBe('maintenance.action_failed');
		expect(issue.request_id).toBe('req_issue_1');
		expect(issue.subject).toBe('matrix_zz backfill');
		expect(typeof issue.message).toBe('string');
		expect(issue.message.length).toBeGreaterThan(0);
		expect(serialized(issue)).not.toContain('ENOENT');
		expect(serialized(issue)).not.toContain('secret_7Q');
		expect(isReportIssue(issue)).toBe(true);
		// the log line carries the request id and the original text
		const events = records.filter((record) => record.kind === 'event');
		expect(events).toHaveLength(1);
		const line = events[0]?.kind === 'event' ? events[0].line : '';
		expect(line).toContain('req_issue_1');
		expect(line).toContain('zz_report');
		const logged = events[0]?.kind === 'event' ? events[0].error : undefined;
		expect(String((logged as Error | undefined)?.cause)).toContain(RAW);
	});

	test('no site code: internal.unexpected, never the exception text', () => {
		const { value: issue } = captured(() =>
			reportIssue(new Error(RAW), { subsystem: 'zz_report' }),
		);
		expect(issue.code).toBe('internal.unexpected');
		expect(issue.request_id).toBe('');
		expect(issue.subject).toBeUndefined();
		expect(serialized(issue)).not.toContain('ENOENT');
	});

	test('a typed throw keeps its code; an OPERATOR code never speaks its publicMessage, a PUBLIC one does', () => {
		const { value: operator } = captured(() =>
			reportIssue(
				new DedaloError('request.invalid_data', {
					message: RAW,
					publicMessage: 'zz vetted operator sentence',
				}),
				{ subsystem: 'zz_report', code: 'maintenance.action_failed' },
			),
		);
		expect(operator.code).toBe('request.invalid_data');
		expect(serialized(operator)).not.toContain('zz vetted operator sentence');
		expect(serialized(operator)).not.toContain('ENOENT');
		const { value: open } = captured(() =>
			reportIssue(
				new DedaloError('request.invalid', {
					message: RAW,
					publicMessage: 'zz vetted public sentence',
				}),
				{ subsystem: 'zz_report' },
			),
		);
		expect(open.code).toBe('request.invalid');
		expect(open.message).toBe('zz vetted public sentence');
		expect(serialized(open)).not.toContain('ENOENT');
	});

	test('a thrown non-Error (a string) is reported, never echoed', () => {
		const { value: issue } = captured(() =>
			reportIssue(RAW, { subsystem: 'zz_report', code: 'maintenance.action_failed' }),
		);
		expect(serialized(issue)).not.toContain('ENOENT');
	});

	test('DEDALO_DEBUG_API_ERRORS never reaches an issue: no debug block, no stack', () => {
		// the switch ON (pinned): its effect on the converter is real, and the issue drops it
		const typed = new DedaloError('maintenance.action_failed', { cause: new Error(RAW) });
		const { converted, body, issue } = withDebugFlag('true', () => ({
			converted: toErrorEnvelope(typed, { requestId: 'req-1' }).body.error,
			body: toErrorBody(typed),
			issue: captured(() =>
				reportIssue(new Error(RAW), { subsystem: 'zz_report', code: 'maintenance.action_failed' }),
			).value,
		}));
		expect(Object.hasOwn(converted, 'debug'), 'the switch ON attaches debug').toBe(true);
		expect(Object.hasOwn(issue, 'debug')).toBe(false);
		// a body put in a tool's data, which a job stores in its file (RDA-1258)
		expect(Object.hasOwn(body, 'debug')).toBe(false);
		expect(serialized(issue)).not.toContain('at ');
		expect(serialized(issue)).not.toContain('stack');
	});
});

describe('the LOG line names the reporting site (a background run has no request id)', () => {
	test("a code-less plain Error: the site coordinates and subject are the line's fields", () => {
		const { records } = captured(() =>
			reportIssue(new Error(RAW), {
				subsystem: 'zz_report',
				subject: 'zz field x',
				coordinates: { section_tipo: 'test3', section_id: 41 },
			}),
		);
		const line = records.find((record) => record.kind === 'event');
		const text = line?.kind === 'event' ? line.line : '';
		expect(text).toContain('section_tipo=test3');
		expect(text).toContain('section_id=41');
		expect(text).toContain('subject=');
		expect(text).toContain('zz field x');
	});

	test("a TYPED throw keeps its own coordinates AND gains the site's", () => {
		const { records } = captured(() =>
			reportIssue(
				new DedaloError('maintenance.action_failed', { coordinates: { step: 'zz_own' } }),
				{
					subsystem: 'zz_report',
					coordinates: { target: 'zz_site' },
				},
			),
		);
		const line = records.find((record) => record.kind === 'event');
		const text = line?.kind === 'event' ? line.line : '';
		expect(text).toContain('step=zz_own');
		expect(text).toContain('target=zz_site');
	});
});

describe("a maintenance outcome's findings on the wire (support.ts wireEntries / fromOutcome)", () => {
	test('a stray Error a writer pushed raw becomes an issue (its text to the log); a sentence or an issue passes intact', () => {
		const sentence = 'zz backup directory writable: no';
		const issue = captured(() =>
			reportIssue(new Error(RAW), { subsystem: 'zz_report', subject: 'zz item' }),
		).value;
		const { value: entries, records } = captured(() =>
			wireEntries([sentence, issue, new Error(RAW)]),
		);
		expect(entries[0]).toBe(sentence);
		expect(entries[1]).toBe(issue);
		expect(isReportIssue(entries[2])).toBe(true);
		expect(JSON.stringify(entries)).not.toContain('ENOENT');
		const logged = records.find((record) => record.kind === 'event');
		const loggedError = logged?.kind === 'event' ? (logged.error as Error | undefined) : undefined;
		expect(String(loggedError?.cause)).toContain('ENOENT');
	});

	test('an ok outcome serves its findings as wire entries; a failed one folds their TEXT lines, never the raw text', () => {
		const served = captured(() =>
			fromOutcome({ ok: true, msg: 'zz done', errors: ['zz one', new Error(RAW)] }),
		).value;
		expect(served.errors?.[0]).toBe('zz one');
		expect(isReportIssue(served.errors?.[1])).toBe(true);
		expect(JSON.stringify(served)).not.toContain('ENOENT');
		let refused: unknown;
		captured(() => {
			try {
				fromOutcome({ ok: false, msg: 'zz failed', errors: [new Error(RAW)] });
			} catch (error) {
				refused = error;
			}
		});
		expect(refused).toBeInstanceOf(DedaloError);
		const body = JSON.stringify(toErrorBody(refused as DedaloError));
		expect(body).toContain('zz failed');
		expect(body).not.toContain('ENOENT');
		expect(body).not.toContain('[object Object]');
	});
});

describe('reportEntryText — the text form', () => {
	test('a sentence as written; an issue as subject: sentence (code, request id)', () => {
		expect(reportEntryText('zz fixed sentence')).toBe('zz fixed sentence');
		const { value: issue } = captured(() =>
			inRequest('req_issue_2', () =>
				reportIssue(new Error(RAW), {
					subsystem: 'zz_report',
					subject: 'zz item',
					code: 'maintenance.action_failed',
				}),
			),
		);
		const text = reportEntryText(issue);
		expect(text.startsWith('zz item: ')).toBe(true);
		expect(text).toContain('(maintenance.action_failed, request req_issue_2)');
		expect(text).not.toContain('ENOENT');
		const { value: bare } = captured(() =>
			reportIssue(new Error(RAW), { subsystem: 'zz_report', code: 'maintenance.action_failed' }),
		);
		expect(reportEntryText(bare)).toBe(`${bare.message} (maintenance.action_failed)`);
	});

	test('isReportIssue tells an issue from a sentence and from a raw body', () => {
		expect(isReportIssue('x')).toBe(false);
		expect(isReportIssue(null)).toBe(false);
		expect(isReportIssue({ code: 'x' })).toBe(false);
	});
});
