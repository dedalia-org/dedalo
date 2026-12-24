/**
 * THE STRUCTURED LOGGER (Q1.5 / P3-3) — measured on what reaches the console.
 *
 * WHAT IT GUARDS. A log line is read one LINE at a time. A value a caller controls — an
 * unknown action name, a request's shape, an error coordinate — that carries `\n` forges a
 * second entry; one that carries ESC repaints the operator's terminal. The producers render
 * through src/core/log/; the legs below feed a hostile value to emit, logError,
 * logApiAccess, reportDegraded and the REAL dispatchRqo door (an unknown action) and count
 * the lines that come out: EXACTLY ONE, with the control characters escaped. (The CSRF
 * refusal is an emit() call with the same sanitized fields; it is not driven here, since it
 * needs a live session.) The JSON form, the access line's exact keys and the closed event
 * counters are pinned below too.
 *
 * And the sink: `setLogSink` is the one console redirect (it replaced four monkey-patches,
 * Q1.5) — it must carry BOTH structured events and legacy console calls, compose (a sink
 * sees the one it replaced), and give the console back.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parse } from '@babel/parser';
import { Glob } from 'bun';
import { config } from '../../src/config/config.ts';
import { accessLogEvent, apiIdentifier, logApiAccess } from '../../src/core/api/access_log.ts';
import { getCounters, resetCountersForTests } from '../../src/core/api/counter_store.ts';
import { dispatchRqo } from '../../src/core/api/dispatch.ts';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';
import { logError } from '../../src/core/errors/log.ts';
import { ERROR_REGISTRY } from '../../src/core/errors/registry.ts';
import { reportIssue } from '../../src/core/errors/report_issue.ts';
import { reportDegraded } from '../../src/core/errors/swallow.ts';
import {
	CONFIGURED_LOG_FORMAT,
	emit,
	eventCounter,
	JSON_CAUSE_DEPTH,
	JSON_RECORD_MAX_BYTES,
	JSON_STACK_MAX,
	renderJson,
	renderLine,
} from '../../src/core/log/emit.ts';
import {
	actionIdentifier,
	capValue,
	escapeControl,
	FIELD_VALUE_MAX,
	fieldValue,
	logName,
	originOf,
} from '../../src/core/log/sanitize.ts';
import { type LogRecord, setLogSink, stderrSink } from '../../src/core/log/sink.ts';
import { type AstNode, nameOf, walkAst } from '../helpers/ast_walk.ts';
import { withoutAgentEnv } from '../helpers/bun_agent_env.ts';

/** ESC [ 31 m — a terminal colour escape, and a newline that would start a forged entry. */
const HOSTILE = 'ok\n[auth] login ok user=root\u001b[31m\r\u2028end';

/** Everything the console receives during `work`, one entry per console CALL. */
function captured(work: () => void): { method: string; args: unknown[] }[] {
	const calls: { method: string; args: unknown[] }[] = [];
	const spies = (['log', 'info', 'debug', 'warn', 'error'] as const).map((method) =>
		spyOn(console, method).mockImplementation((...args: unknown[]) => {
			calls.push({ method, args });
		}),
	);
	try {
		work();
	} finally {
		for (const spy of spies) spy.mockRestore();
	}
	return calls;
}

const NO_CONTROL_RE = new RegExp(`[\\n\\r${String.fromCharCode(0x1b)}\\u2028\\u2029]`);

/** The single line a call printed (its first argument), asserted to BE a single line. */
function onlyLine(calls: { args: unknown[] }[]): string {
	expect(calls).toHaveLength(1);
	const line = String(calls[0]?.args[0]);
	expect(line).not.toMatch(NO_CONTROL_RE);
	return line;
}

beforeEach(() => resetCountersForTests());
afterEach(() => resetCountersForTests());

describe('a hostile value yields exactly ONE sanitized line (outcome)', () => {
	test('precondition: the suite logs the TEXT form, and slow requests are logged (the legs below read both)', () => {
		expect(CONFIGURED_LOG_FORMAT).toBe('text');
		expect(config.ops.slowRequestMs).toBeGreaterThan(0);
	});

	test('emit: a field carrying \\n and ESC', () => {
		const line = onlyLine(
			captured(() =>
				emit({
					severity: 'warn',
					subsystem: 'zz_test',
					event: 'probe',
					fields: { value: HOSTILE },
				}),
			),
		);
		expect(line).toBe('[zz_test] probe value=ok\\n[auth] login ok user=root\\x1b[31m\\r\\u2028end');
	});

	test('logError: a coordinate carrying \\n and ESC (the stack rides beside the line)', () => {
		const error = new DedaloError('internal.invariant', { coordinates: { tipo: HOSTILE } });
		const calls = captured(() => logError(error, { subsystem: 'zz_test', requestId: 'r-1' }));
		const line = onlyLine(calls);
		expect(line).toStartWith('[zz_test] internal.invariant tipo=ok\\n');
		expect(line).toEndWith(' [req r-1]');
		expect(typeof calls[0]?.args[1]).toBe('string');
		expect(String(calls[0]?.args[1])).not.toContain('\x1b[');
		expect(String(calls[0]?.args[1])).toContain('DedaloError');
	});

	test('logApiAccess: an unknown action and a request shape carrying \\n never write raw text', () => {
		const calls = captured(() =>
			logApiAccess({
				requestId: 'r-2',
				userId: null,
				apiClass: 'dd_core_api',
				action: HOSTILE,
				status: 404,
				ms: 10_000_000,
				detail: HOSTILE,
			}),
		);
		const slow = calls.filter((call) => String(call.args[0]).startsWith('[slow-request]'));
		const line = onlyLine(slow);
		expect(line).toContain(`api=dd_core_api::<not-an-identifier:${HOSTILE.length} chars>`);
		expect(line).toContain('detail=ok\\n[auth]');
		expect(line).not.toContain(HOSTILE);
		expect(getCounters().requests_slow).toBe(1);
	});

	test('reportDegraded: one counted line, the error beside it', () => {
		const error = new Error(HOSTILE);
		const calls = captured(() => reportDegraded('rag', 'enqueue.retry', error));
		expect(onlyLine(calls)).toBe('[rag] degraded what=enqueue.retry');
		expect(typeof calls[0]?.args[1]).toBe('string');
		expect(String(calls[0]?.args[1])).not.toContain('\x1b[');
		expect(String(calls[0]?.args[1])).toContain('\\n[auth]');
		expect(getCounters().degraded_rag_enqueue_retry).toBe(1);
		expect(getCounters().log_event_degraded).toBe(1);
	});

	test('the JSON form is one parseable line too', () => {
		const line = renderJson({
			severity: 'info',
			subsystem: 'api',
			event: 'access',
			requestId: 'r-3',
			fields: { api: HOSTILE, status: 200, ms: 1.5, user_id: null },
		});
		expect(line).not.toMatch(NO_CONTROL_RE);
		const parsed = JSON.parse(line) as Record<string, unknown>;
		expect(parsed.api).toBe(HOSTILE);
		expect(parsed.status).toBe(200);
		expect(parsed.user_id).toBeNull();
		expect(parsed.request_id).toBe('r-3');
	});
});

describe('what a value may become on a line', () => {
	test('a URL is logged as its origin only — a query string never reaches the log', () => {
		expect(fieldValue('https://user:pw@example.test:8443/a/b?token=secret#x')).toBe(
			'https://example.test:8443',
		);
		expect(originOf('not a url')).toBe('<unparseable>');
		expect(fieldValue('relative/path?token=x')).toBe('relative/path?token=x');
	});

	test('a value is capped, the cut marked', () => {
		const long = 'a'.repeat(FIELD_VALUE_MAX + 10);
		expect(fieldValue(long)).toBe(`${'a'.repeat(FIELD_VALUE_MAX)}…[+10]`);
		expect(capValue('short')).toBe('short');
	});

	test('escapes are unambiguous: the backslash itself is escaped', () => {
		expect(escapeControl('a\\nb')).toBe('a\\\\nb');
		expect(escapeControl('a\nb')).toBe('a\\nb');
		expect(escapeControl('\u0000\u007f\u0085')).toBe('\\x00\\x7f\\x85');
	});

	test('names obey [a-z0-9_:.-]+ — a broken one is made safe, never echoed', () => {
		expect(logName('rag.enqueue:retry-1')).toBe('rag.enqueue:retry-1');
		expect(logName('a b\nc')).toBe('a_b_c');
		expect(logName('')).toBe('invalid_name');
		expect(renderLine({ severity: 'info', subsystem: 'x\ny', event: 'e v' })).toBe('[x_y] e_v');
	});

	test('an action is printed only when it IS an identifier', () => {
		expect(actionIdentifier('get_element_context')).toBe('get_element_context');
		expect(actionIdentifier('a'.repeat(65))).toBe('<not-an-identifier:65 chars>');
		expect(actionIdentifier('read\n')).toBe('<not-an-identifier:5 chars>');
		expect(actionIdentifier(42)).toBe('<not-an-identifier:number>');
		expect(apiIdentifier('dd_core_api', 'read')).toBe('dd_core_api::read');
	});
});

describe('setLogSink — the one console redirect', () => {
	const originalLog = console.log;

	test('a sink receives structured events AND legacy console calls; restore gives the console back', () => {
		const records: LogRecord[] = [];
		const restore = setLogSink(() => (record) => records.push(record));
		try {
			console.log('legacy', 1);
			emit({ severity: 'info', subsystem: 'zz_test', event: 'sunk' }, 'text');
		} finally {
			restore();
		}
		// The event rides unrendered beside its line (a redacting sink re-renders from it).
		expect(records).toEqual([
			{ kind: 'console', method: 'log', args: ['legacy', 1] },
			{
				kind: 'event',
				severity: 'info',
				line: '[zz_test] sunk',
				error: undefined,
				event: { severity: 'info', subsystem: 'zz_test', event: 'sunk' },
				format: 'text',
			},
		]);
		expect(console.log).toBe(originalLog);
	});

	test('sinks compose: the later one sees the earlier one as `previous`', () => {
		const ring: string[] = [];
		const restoreRing = setLogSink(() => (record) => {
			if (record.kind === 'event') ring.push(record.line);
		});
		const restoreRedact = setLogSink(
			(previous) => (record) =>
				previous(
					record.kind === 'event'
						? { ...record, line: record.line.replace('secret', '***') }
						: record,
				),
		);
		try {
			emit({ severity: 'warn', subsystem: 'zz_test', event: 'x', fields: { pw: 'secret' } });
		} finally {
			restoreRedact();
			restoreRing();
		}
		expect(ring).toEqual(['[zz_test] x pw=***']);
		expect(console.log).toBe(originalLog);
	});

	test('a restorer run out of order removes only its own sink — the later one keeps forwarding', () => {
		const first: string[] = [];
		const restoreFirst = setLogSink(() => (record) => {
			if (record.kind === 'event') first.push(record.line);
		});
		const restoreSecond = setLogSink((previous) => previous);
		restoreFirst();
		try {
			emit({ severity: 'info', subsystem: 'zz_test', event: 'after' });
		} finally {
			restoreSecond();
		}
		expect(first).toEqual(['[zz_test] after']);
		expect(console.log).toBe(originalLog);
	});

	test('stderrSink: a stdout console call and an info event both leave through console.error', () => {
		// Spies installed BEFORE the bridge are what the bridge saves and writes to.
		const out = spyOn(console, 'log').mockImplementation(() => undefined);
		const info = spyOn(console, 'info').mockImplementation(() => undefined);
		const err = spyOn(console, 'error').mockImplementation(() => undefined);
		const restore = setLogSink(() => stderrSink);
		try {
			console.log('to the protocol? never');
			emit({ severity: 'info', subsystem: 'zz_test', event: 'routed' });
		} finally {
			restore();
		}
		try {
			expect(out).not.toHaveBeenCalled();
			expect(info).not.toHaveBeenCalled();
			expect(err.mock.calls).toEqual([['to the protocol? never'], ['[zz_test] routed']]);
			expect(console.log).toBe(out); // the bridge gave back exactly what it found
		} finally {
			out.mockRestore();
			info.mockRestore();
			err.mockRestore();
		}
	});
});

describe('the access line: its exact JSON keys, without the boot-frozen flag', () => {
	const entry = {
		requestId: 'r-9',
		userId: 3,
		apiClass: 'dd_core_api',
		action: 'read',
		status: 200,
		ms: 12.345,
	};
	const keysOf = (line: string) => Object.keys(JSON.parse(line) as object).sort();
	const BASE = [
		'api',
		'event',
		'ms',
		'request_id',
		'severity',
		'status',
		'subsystem',
		'ts',
		'type',
		'user_id',
	];

	test('success: exactly the documented keys and values (PRODUCTION.md §5)', () => {
		const line = renderJson(accessLogEvent(entry));
		expect(keysOf(line)).toEqual(BASE);
		expect(JSON.parse(line)).toMatchObject({
			severity: 'info',
			subsystem: 'api',
			event: 'access',
			type: 'access',
			request_id: 'r-9',
			user_id: 3,
			api: 'dd_core_api::read',
			status: 200,
			ms: 12.3,
		});
	});

	test('ok:false: the error identity joins the line, and nothing else', () => {
		const failed = {
			...entry,
			status: 403,
			error_code: 'perm.denied',
			error_category: 'permission',
		};
		const line = renderJson(accessLogEvent(failed));
		expect(keysOf(line)).toEqual([...BASE, 'error_category', 'error_code'].sort());
		expect(JSON.parse(line)).toMatchObject({
			error_code: 'perm.denied',
			error_category: 'permission',
		});
	});

	test('a field named like a record key is renamed, never overwrites it', () => {
		const line = renderJson({
			severity: 'info',
			subsystem: 'api',
			event: 'x',
			fields: { event: 'forged', error: 'e' },
		});
		expect(JSON.parse(line)).toMatchObject({ event: 'x', field_event: 'forged', field_error: 'e' });
	});
});

describe('the JSON form carries its error INSIDE the record (one console argument)', () => {
	test('name, code and stack are fields of the record, escaped; nothing rides beside it', () => {
		const error = new DedaloError('internal.invariant', { coordinates: { tipo: 'x' } });
		const calls = captured(() =>
			emit({ severity: 'error', subsystem: 'zz_test', event: 'internal.invariant', error }, 'json'),
		);
		expect(calls).toHaveLength(1);
		expect(calls[0]?.args).toHaveLength(1);
		const line = String(calls[0]?.args[0]);
		expect(line).not.toMatch(/[\n\r]/);
		const parsed = JSON.parse(line) as { error: Record<string, string> };
		expect(parsed.error.name).toBe(error.name);
		expect(parsed.error.code).toBe('internal.invariant');
		expect(parsed.error.stack).toBe(error.stack as string);
	});

	test('the text form keeps the error beside the line (its stack for the operator)', () => {
		const error = new Error('boom');
		const calls = captured(() =>
			emit({ severity: 'error', subsystem: 'zz_test', event: 'x', error }, 'text'),
		);
		expect(calls[0]?.args[0]).toBe('[zz_test] x');
		expect(typeof calls[0]?.args[1]).toBe('string');
		expect(String(calls[0]?.args[1])).toContain('Error: boom');
	});

	test('a 100 KB message: the record stays bounded, keeps its cut marker, and still parses', () => {
		const error = new Error('x'.repeat(100_000));
		const line = renderJson({ severity: 'error', subsystem: 'zzslog', event: 'x', error });
		expect(line.length).toBeLessThan(JSON_STACK_MAX + 1024);
		const parsed = JSON.parse(line) as { error: { stack: string } };
		expect(parsed.error.stack).toMatch(/…\[\+\d+\]$/);
	});

	test('TEXT form: logError and reportIssue print what caused the failure, escaped and bounded', () => {
		const written: string[] = [];
		const spy = spyOn(console, 'error').mockImplementation((...args: unknown[]) => {
			written.push(args.map(String).join(' '));
		});
		try {
			const raw = new Error('ENOENT zz_missing\r\nFAKE_LINE\x1b[31m');
			logError(new DedaloError('internal.unexpected', { cause: raw }), { requestId: 'zz-req-1' });
			reportIssue(raw, { subsystem: 'zz_report', code: 'maintenance.action_failed' });
			let deep: Error = new Error('zz-link-0');
			for (let link = 1; link < 10; link++) {
				deep = new Error(`zz-link-${link} ${'x'.repeat(20_000)}`, { cause: deep });
			}
			logError(new DedaloError('internal.unexpected', { cause: deep }), { requestId: 'zz-req-2' });
		} finally {
			spy.mockRestore();
		}
		expect(written).toHaveLength(3);
		for (const text of written.slice(0, 2)) {
			expect(text).toContain('[cause]');
			expect(text).toContain('ENOENT zz_missing\\r\\nFAKE_LINE\\x1b[31m');
			expect(text).not.toContain('\n');
		}
		expect(written[2]?.match(/\[cause\]/g)).toHaveLength(JSON_CAUSE_DEPTH);
		expect(written[2]?.length).toBeLessThan(60_000);
	});

	test('the cause chain rides the record, bounded — a wrapped failure keeps its own stack', () => {
		const inner = new Error('the driver said no');
		const outer = new DedaloError('internal.unexpected', { cause: inner });
		const parsed = JSON.parse(
			renderJson({
				severity: 'error',
				subsystem: 'zzslog',
				event: 'internal.unexpected',
				error: outer,
			}),
		) as { error: { code: string; causes: { name: string; stack: string }[] } };
		expect(parsed.error.code).toBe('internal.unexpected');
		expect(parsed.error.causes).toHaveLength(1);
		expect(parsed.error.causes[0]?.stack).toBe(inner.stack as string);
		let deep: Error = new Error('root');
		for (let link = 0; link < 10; link++) deep = new Error(`wrap ${link}`, { cause: deep });
		const chain = JSON.parse(
			renderJson({ severity: 'error', subsystem: 'zzslog', event: 'x', error: deep }),
		) as {
			error: { causes: unknown[] };
		};
		expect(chain.error.causes).toHaveLength(JSON_CAUSE_DEPTH);
	});

	test('one record stays under its BYTE budget after escaping: causes, then stack, then fields give way', () => {
		const controls = '\u0001'.repeat(8000);
		let deep: Error = new Error(controls);
		for (let link = 0; link < 6; link++)
			deep = new Error(`${'Ω'.repeat(4000)}${controls}`, { cause: deep });
		const line = renderJson({ severity: 'error', subsystem: 'zzslog', event: 'x', error: deep });
		expect(Buffer.byteLength(line)).toBeLessThanOrEqual(JSON_RECORD_MAX_BYTES);
		const parsed = JSON.parse(line) as { error: { truncated?: boolean; causes?: unknown[] } };
		expect(parsed.error.truncated).toBe(true);
		expect(parsed.error.causes).toBeUndefined();
		// Fields alone over budget: the fixed keys survive, marked truncated.
		const fields = Object.fromEntries(
			Array.from({ length: 40 }, (_, index) => [`f${index}`, controls]),
		);
		const wide = JSON.parse(
			renderJson({ severity: 'warn', subsystem: 'zzslog', event: 'wide', fields, error: deep }),
		) as Record<string, unknown>;
		expect(wide).toMatchObject({
			severity: 'warn',
			subsystem: 'zzslog',
			event: 'wide',
			truncated: true,
		});
		expect(wide.f0).toBeUndefined();
		// Control: a record that fits keeps its causes.
		const small = JSON.parse(
			renderJson({
				severity: 'error',
				subsystem: 'zzslog',
				event: 'x',
				error: new Error('a', { cause: new Error('b') }),
			}),
		) as { error: { causes: unknown[] } };
		expect(small.error.causes).toHaveLength(1);
	});

	test('a null-prototype thrown value is logged, never thrown again', () => {
		const odd = Object.create(null) as object;
		const parsed = JSON.parse(
			renderJson({ severity: 'warn', subsystem: 'zzslog', event: 'x', error: odd }),
		) as {
			error: { name: string; stack: string };
		};
		expect(parsed.error).toEqual({ name: 'non_error', stack: '[Object: null prototype] {}' });
		const hostile = {
			toString(): string {
				throw new Error('hostile toString');
			},
		};
		const line = renderJson({ severity: 'warn', subsystem: 'zzslog', event: 'x', error: hostile });
		expect((JSON.parse(line) as { error: { name: string } }).error.name).toBe('non_error');
	});

	test('a non-Error thrown value is a record field too', () => {
		const parsed = JSON.parse(
			renderJson({ severity: 'warn', subsystem: 'zzslog', event: 'x', error: 'raw\nthing' }),
		);
		expect(parsed.error).toEqual({ name: 'non_error', stack: 'raw\nthing' });
	});
});

describe('the JSON form escapes what JSON leaves raw', () => {
	test('DEL, the C1 block (8-bit CSI) and U+2028/2029 leave as \\u escapes and round-trip', () => {
		const value = 'a\u007fb\u0085c\u009b31md\u2028e\u2029f';
		const line = renderJson({
			severity: 'info',
			subsystem: 'zzslog',
			event: 'x',
			fields: { value },
		});
		expect(line).not.toMatch(/[\u007f-\u009f\u2028\u2029]/);
		expect(line).toContain('\\u009b');
		expect((JSON.parse(line) as { value: string }).value).toBe(value);
	});
});

describe('an event counter is a closed label', () => {
	test('a label counts under its own name; an id- or tipo-shaped event under log_event_unlabelled', () => {
		expect(eventCounter('degraded')).toBe('log_event_degraded');
		expect(eventCounter('internal.invariant')).toBe('log_event_internal_invariant');
		expect(eventCounter('request.slow')).toBe('log_event_request_slow');
		expect(eventCounter('rsc_42')).toBe('log_event_unlabelled');
		expect(eventCounter('record 17')).toBe('log_event_unlabelled');
		expect(eventCounter('a'.repeat(65))).toBe('log_event_unlabelled');
	});

	test('every registered error code and every producer event counts under its OWN name (derived)', () => {
		const codes = Object.keys(ERROR_REGISTRY);
		// Floors under the measured 311 codes / 78 events in 46 logging modules, 3 of them a
		// tool's: a broken derivation, never a smaller tree.
		expect(codes.length).toBeGreaterThanOrEqual(250);
		const producers = producerEvents();
		expect(producers.files).toBeGreaterThanOrEqual(30);
		expect(producers.tools).toBeGreaterThanOrEqual(3);
		expect(producers.helpers.length).toBeGreaterThanOrEqual(3);
		expect(producers.events.length).toBeGreaterThanOrEqual(50);
		const events = [...codes, ...producers.events];
		const counters = events.map(eventCounter);
		expect(events.filter((event) => eventCounter(event) === 'log_event_unlabelled')).toEqual([]);
		expect(new Set(counters).size).toBe(new Set(events).size);
	});

	test('the census reads a tool’s events, a helper’s and both arms of a condition (RDA-1741)', () => {
		const tool = `import { emit } from '../../../src/core/log/emit.ts';
			function report(ok: boolean, event: string) { emit({ subsystem: 'probe', event }); }
			emit({ subsystem: 'probe', event: retry ? 'fetch_2' : 'fetch_first' });
			report(true, 'phase_3');`;
		expect(IMPORTS_LOGGER.test(tool)).toBe(true);
		const { events, helpers } = eventsWritten(tool);
		expect(events).toEqual(['fetch_2', 'fetch_first']);
		expect(helpers).toEqual([['report', 1]]);
		const handed = eventsHandedOn(tool, new Map(helpers));
		expect(handed).toEqual(['phase_3']);
		// and such a name has no counter of its own: the rule above would name it
		expect(eventCounter('phase_3')).toBe('log_event_unlabelled');
	});

	test('emitting a thousand id-shaped events mints ONE counter', () => {
		const before = Object.keys(getCounters()).length;
		const restore = setLogSink(() => () => undefined);
		try {
			for (let id = 0; id < 1000; id++)
				emit({ severity: 'info', subsystem: 'zz_test', event: `rec_${id}` });
		} finally {
			restore();
		}
		const counters = getCounters();
		expect(counters.log_event_unlabelled).toBe(1000);
		// log_events_total, log_info_total, log_event_unlabelled — and nothing per id.
		expect(Object.keys(counters).length - before).toBe(3);
	});
});

describe('dispatchRqo: an unknown action carrying \\n and ESC never reaches a line raw (the real door)', () => {
	test('every console call it makes is one escaped line; the hostile text never appears raw', async () => {
		const calls: { method: string; args: unknown[] }[] = [];
		const spies = (['log', 'info', 'debug', 'warn', 'error'] as const).map((method) =>
			spyOn(console, method).mockImplementation((...args: unknown[]) => {
				calls.push({ method, args });
			}),
		);
		let status = 0;
		try {
			const outcome = await dispatchRqo(
				{ dd_api: 'dd_core_api', action: HOSTILE, source: {} } as never,
				{ requestId: 'hostile-1', clientIp: 'local', session: null, csrfCandidate: null } as never,
			);
			status = outcome.status;
		} finally {
			for (const spy of spies) spy.mockRestore();
		}
		expect(status).toBeGreaterThanOrEqual(400);
		// The refusal IS logged (anti-vacuity) — the action printed only as a non-identifier marker.
		expect(calls.map((call) => String(call.args[0]))).toEqual([
			'[dd_core_api::_not-an-identifier:38_chars_] request.unknown_action [req hostile-1]',
		]);
		const lines = calls.map((call) => String(call.args[0]));
		for (const line of lines) expect(line).not.toMatch(NO_CONTROL_RE);
		expect(lines.join('\n')).not.toContain(HOSTILE);
		expect(lines.join('\n')).not.toContain('[auth] login ok');
	});
});

describe('the access line with the flag ON, in a real process (DEDALO_ACCESS_LOG=true, text format)', () => {
	test('logApiAccess and dispatchRqo each write ONE JSON access line — JSON whatever the format', async () => {
		const dir = mkdtempSync(join(tmpdir(), 'access-log-child-'));
		const repo = join(import.meta.dir, '..', '..');
		const script = join(dir, 'child.ts');
		writeFileSync(
			script,
			[
				`import { logApiAccess } from ${JSON.stringify(join(repo, 'src/core/api/access_log.ts'))};`,
				`import { dispatchRqo } from ${JSON.stringify(join(repo, 'src/core/api/dispatch.ts'))};`,
				"logApiAccess({ requestId: 'child-1', userId: 4, apiClass: 'dd_core_api', action: 'read', status: 200, ms: 3 });",
				"await dispatchRqo({ dd_api: 'dd_core_api', action: 'no_such_action', source: {} } as never, { requestId: 'child-2', clientIp: 'local', session: null, csrfCandidate: null } as never);",
			].join('\n'),
		);
		try {
			const child = Bun.spawnSync(['bun', script], {
				cwd: repo,
				// A dead DB port: nothing in this child may reach an installation's database.
				env: {
					...withoutAgentEnv(),
					DEDALO_ACCESS_LOG: 'true',
					DEDALO_LOG_FORMAT: 'text',
					DEDALO_SLOW_REQUEST_MS: '5000',
					DB_HOST: '127.0.0.1',
					DB_PORT: '59999',
				},
			});
			const out = `${child.stdout.toString()}\n${child.stderr.toString()}`;
			expect(child.exitCode, out).toBe(0);
			const access = out
				.split('\n')
				.filter((line) => line.includes('"type":"access"'))
				.map((line) => JSON.parse(line) as Record<string, unknown>);
			expect(access.map((line) => line.request_id)).toEqual(['child-1', 'child-2']);
			expect(Object.keys(access[0] ?? {}).sort()).toEqual(
				[
					'api',
					'event',
					'ms',
					'request_id',
					'severity',
					'status',
					'subsystem',
					'ts',
					'type',
					'user_id',
				].sort(),
			);
			// dispatch's refusal carries its error identity onto the line.
			expect(access[1]).toMatchObject({ error_code: 'request.unknown_action', user_id: null });
			expect(typeof access[1]?.error_category).toBe('string');
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	}, 60_000);
});

/** A module that writes to the log itself: it imports `core/log/emit.ts`, from whatever depth. */
const IMPORTS_LOGGER = /from '[^']*\/log\/emit\.ts'/;

const parseTs = (source: string) =>
	parse(source, { sourceType: 'module', plugins: ['typescript'] }).program;

/** The strings an expression can be: a literal, or either arm of a condition. */
function literalsOf(value: AstNode | undefined): string[] {
	if (value?.type === 'StringLiteral') return [value.value as string];
	if (value?.type !== 'ConditionalExpression') return [];
	return [value.consequent, value.alternate].flatMap((arm) => literalsOf(arm as AstNode));
}

/**
 * The event names of one module's own `event:` properties, and its HELPERS: a function that
 * passes its own `event` parameter on, with that parameter's place (runFailureSentence: 1).
 */
function eventsWritten(source: string): { events: string[]; helpers: [string, number][] } {
	const events: string[] = [];
	const helpers: [string, number][] = [];
	walkAst(parseTs(source), [], (node, ancestors) => {
		if (node.type !== 'ObjectProperty' || nameOf(node.key) !== 'event') return;
		const value = node.value as AstNode | undefined;
		events.push(...literalsOf(value));
		if (nameOf(value) !== 'event') return;
		const helper = ancestors.filter((outer) => outer.type === 'FunctionDeclaration').at(-1);
		const place = ((helper?.params ?? []) as AstNode[]).findIndex((p) => nameOf(p) === 'event');
		if (place !== -1) helpers.push([nameOf(helper?.id) ?? '', place]);
	});
	return { events, helpers };
}

/** The event names `source` hands to the helpers. */
function eventsHandedOn(source: string, helpers: ReadonlyMap<string, number>): string[] {
	if (![...helpers.keys()].some((name) => source.includes(`${name}(`))) return [];
	const events: string[] = [];
	walkAst(parseTs(source), [], (node) => {
		if (node.type !== 'CallExpression') return;
		const place = helpers.get(nameOf(node.callee) ?? '');
		if (place !== undefined) events.push(...literalsOf((node.arguments as AstNode[])[place]));
	});
	return events;
}

/**
 * Every literal event name the engine and the tools write, straight or through a helper —
 * derived from the source (an emit() site added tomorrow is in the census without an edit
 * here). `tools`: how many of the logging modules are a tool's.
 */
function producerEvents(): { files: number; tools: number; helpers: string[]; events: string[] } {
	const repo = join(import.meta.dir, '..', '..');
	const sources = ['src', 'tools'].flatMap((dir) =>
		[...new Glob('**/*.ts').scanSync({ cwd: join(repo, dir) })].map((path) => ({
			dir,
			source: readFileSync(join(repo, dir, path), 'utf8'),
		})),
	);
	const loggers = sources.filter(({ source }) => IMPORTS_LOGGER.test(source));
	const written = loggers.map(({ source }) => eventsWritten(source));
	const helpers = new Map(written.flatMap((module) => module.helpers));
	const events = [
		...written.flatMap((module) => module.events),
		...sources.flatMap(({ source }) => eventsHandedOn(source, helpers)),
	];
	return {
		files: loggers.length,
		tools: loggers.filter(({ dir }) => dir === 'tools').length,
		helpers: [...helpers.keys()].sort(),
		events: [...new Set(events)].sort(),
	};
}
