import { describe, expect, test } from 'bun:test';
import { parseStreamJsonLine } from '../src/drivers/claude_code';
import { parseOpencodeLine } from '../src/drivers/opencode';

describe('claude_code stream-json parser', () => {
  test('maps assistant text and tool_use blocks to events', () => {
    const line = JSON.stringify({
      type: 'assistant',
      message: {
        content: [
          { type: 'text', text: 'Building the map page.' },
          { type: 'tool_use', name: 'Write', input: { file_path: 'src/pages/map.ts' } },
        ],
      },
    });
    const events = parseStreamJsonLine(line);
    expect(events).toEqual([
      { type: 'text', text: 'Building the map page.' },
      { type: 'tool', name: 'Write', summary: 'Write: src/pages/map.ts' },
    ]);
  });

  test('maps the result message to a terminal result carrying the resume token', () => {
    const line = JSON.stringify({
      type: 'result',
      session_id: 'sess-123',
      total_cost_usd: 0.04,
      duration_ms: 8200,
    });
    expect(parseStreamJsonLine(line)).toEqual([
      { type: 'session', resumeToken: 'sess-123' },
      { type: 'result', ok: true, costUsd: 0.04, durationMs: 8200 },
    ]);
  });

  test('a result with is_error is a failure, in the CLI’s own words (RDA-481)', () => {
    const failure = (rest: object) => parseStreamJsonLine(JSON.stringify({ type: 'result', is_error: true, ...rest }));
    expect(failure({ subtype: 'success', result: 'Invalid API key' })).toEqual([{ type: 'failed', output: 'Invalid API key' }]);
    expect(failure({ subtype: 'error_during_execution', errors: ['one', 'two'] })).toEqual([{ type: 'failed', output: 'one\ntwo' }]);
    expect(failure({ subtype: 'error_max_turns' })).toEqual([{ type: 'failed', output: 'error_max_turns' }]);
  });

  test('a session id that could be read as an option is not a resume token (SEC7-197)', () => {
    expect(parseStreamJsonLine(JSON.stringify({ type: 'result', session_id: '--dangerously', duration_ms: 1 }))).toEqual([{ type: 'result', ok: true, costUsd: undefined, durationMs: 1 }]);
  });

  test('ignores blank lines, unparseable lines and unrelated frames', () => {
    expect(parseStreamJsonLine('')).toEqual([]);
    expect(parseStreamJsonLine('not json')).toEqual([]);
    expect(parseStreamJsonLine(JSON.stringify({ type: 'system', subtype: 'init' }))).toEqual([]);
  });
});

/** The CLI's own frames (its emitter, 2.6.4): `{type, timestamp, sessionID, …}`, the content under `part`. */
describe('opencode --format json parser', () => {
  const session = { type: 'session' as const, resumeToken: 'ses_01abc' };
  const frame = (type: string, rest: object) => parseOpencodeLine(JSON.stringify({ type, timestamp: 1, sessionID: 'ses_01abc', ...rest }));

  test('text, tools and errors are read, and every frame names the session (RDA-497)', () => {
    expect(frame('text', { part: { type: 'text', text: 'Done.' } })).toEqual([session, { type: 'text', text: 'Done.' }]);
    expect(frame('tool_use', { part: { tool: 'write', state: { status: 'completed', title: 'src/map.ts' } } })).toEqual([
      session,
      { type: 'tool', name: 'write', summary: 'write: src/map.ts' },
    ]);
    expect(frame('error', { error: { type: 'provider.auth', message: 'bad key' } })).toEqual([session, { type: 'failed', output: 'bad key' }]);
    expect(frame('error', { error: { name: 'APIError', data: { message: 'quota' } } })).toEqual([session, { type: 'failed', output: 'quota' }]);
    expect(frame('step_finish', { part: { type: 'step-finish' } })).toEqual([session]);
  });

  test('ignores what is not a frame, and a session id that is not a plain word', () => {
    for (const line of ['', 'not json', '3', 'null', '[]']) expect(parseOpencodeLine(line)).toEqual([]);
    expect(parseOpencodeLine(JSON.stringify({ type: 'text', sessionID: '--share', part: { text: 'x' } }))).toEqual([{ type: 'text', text: 'x' }]);
  });
});
