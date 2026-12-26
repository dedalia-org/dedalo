/**
 * Gate: stateless multi-turn — the caller resends text-only history; the loop
 * threads it AHEAD of the current question as plain transcript entries (no
 * tool traffic is ever replayed), prepends the volatile context block to THIS
 * turn only, and returns the ready-to-resend history for the next turn.
 */
// Migrated to the generic `test` TLD 2026-08-20 (AGENTS.md hard rules): the ui-context tipo is an opaque string here (no DB read), rewritten to the phase-2 `test` clone through src/core/test_data/test_tld_tipo_map.json.

import { describe, expect, test } from 'bun:test';
import { toMessages } from '../../src/ai/agent/anthropic_provider.ts';
import type { AgentHistoryEntry } from '../../src/ai/agent/egress_door.ts';
import type {
	AgentAssistantTurn,
	AgentLlmProvider,
	AgentTranscriptEntry,
} from '../../src/ai/agent/llm_provider.ts';
import { runAgent } from '../../src/ai/agent/loop.ts';
import { HISTORY_MAX_BYTES, HISTORY_MAX_ENTRIES } from '../../src/core/concepts/agent_history.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { TEST_METER } from '../helpers/agent_meter.ts';

/** What the door leaves for the entries a client adds before it sends a history back. */
const CLIENT_ROOM = { entries: 8, bytes: 16_384 };

const SUPERUSER: Principal = { userId: -1, isGlobalAdmin: true, isDeveloper: true };

class ScriptedProvider implements AgentLlmProvider {
	readonly name = 'scripted';
	readonly seenTranscripts: AgentTranscriptEntry[][] = [];
	readonly seenSystems: string[] = [];
	private turnIndex = 0;

	constructor(private readonly script: AgentAssistantTurn[]) {}

	async createTurn(request: {
		system: string;
		transcript: AgentTranscriptEntry[];
	}): Promise<AgentAssistantTurn> {
		this.seenTranscripts.push([...request.transcript]);
		this.seenSystems.push(request.system);
		const turn = this.script[Math.min(this.turnIndex, this.script.length - 1)];
		this.turnIndex++;
		return turn as AgentAssistantTurn;
	}
}

const ANSWER: AgentAssistantTurn = { text: 'THE ANSWER', tool_uses: [], stop_reason: 'end_turn' };

describe('multi-turn threading (stateless)', () => {
	test('history entries map onto plain transcript entries AHEAD of the question', async () => {
		const provider = new ScriptedProvider([ANSWER]);
		await runAgent(SUPERUSER, 'third question', provider, {
			meter: TEST_METER,
			history: [
				{ role: 'user', text: 'first question' },
				{ role: 'assistant', text: 'first answer' },
			],
		});
		const transcript = provider.seenTranscripts[0] as AgentTranscriptEntry[];
		expect(transcript.length).toBe(3);
		expect(transcript[0]).toEqual({ role: 'user', text: 'first question' });
		// assistant history becomes a plain end_turn turn with NO tool traffic
		expect(transcript[1]).toEqual({
			role: 'assistant',
			turn: { text: 'first answer', tool_uses: [], stop_reason: 'end_turn' },
		});
		expect((transcript[2] as { text: string }).text).toBe('third question');
	});

	test('the result returns ready-to-resend history (prior + this turn)', async () => {
		const provider = new ScriptedProvider([ANSWER]);
		const run = await runAgent(SUPERUSER, 'q2', provider, {
			meter: TEST_METER,
			history: [
				{ role: 'user', text: 'q1' },
				{ role: 'assistant', text: 'a1' },
			],
		});
		expect(run.history).toEqual([
			{ role: 'user', text: 'q1' },
			{ role: 'assistant', text: 'a1' },
			{ role: 'user', text: 'q2' },
			{ role: 'assistant', text: 'THE ANSWER' },
		]);
	});

	test('the context block rides on THIS turn only — never into history', async () => {
		const provider = new ScriptedProvider([ANSWER]);
		const run = await runAgent(SUPERUSER, 'what is in this record?', provider, {
			meter: TEST_METER,
			uiContext: { section_tipo: 'test6813', section_id: 42, mode: 'edit' },
		});
		const transcript = provider.seenTranscripts[0] as AgentTranscriptEntry[];
		const sent = (transcript[0] as { text: string }).text;
		expect(sent).toContain('<current_ui_context>');
		expect(sent).toContain('section_tipo=test6813');
		expect(sent.endsWith('what is in this record?')).toBe(true);
		// history keeps the BARE question (byte-stable resends = warm cache)
		expect(run.history[0]).toEqual({ role: 'user', text: 'what is in this record?' });
		// and the system prompt never carries it
		expect(provider.seenSystems[0]).not.toContain('<current_ui_context>');
	});

	test('usage accumulates across turns when the provider reports it', async () => {
		const withUsage = (turn: AgentAssistantTurn, input: number, output: number) => ({
			...turn,
			usage: { input_tokens: input, output_tokens: output },
		});
		const provider = new ScriptedProvider([
			withUsage(
				{
					text: '',
					tool_uses: [{ id: 't1', name: 'not_a_tool', input: {} }],
					stop_reason: 'tool_use',
				},
				100,
				10,
			),
			withUsage(ANSWER, 200, 20),
		]);
		const run = await runAgent(SUPERUSER, 'q', provider, { meter: TEST_METER });
		expect(run.usage).toEqual({ input_tokens: 300, output_tokens: 30 });
	});
});

describe('a returned history can always be sent back (RDA-483/484)', () => {
	const answering = (text: string): AgentLlmProvider => ({
		name: 'fixed',
		createTurn: async () => ({
			text,
			tool_uses: [],
			stop_reason: text === '' ? 'refusal' : 'end_turn',
		}),
	});
	const ask = (history: AgentHistoryEntry[], text = 'answer') =>
		runAgent(SUPERUSER, 'q', answering(text), { meter: TEST_METER, history });

	test('forty turns never pass the entry limit, open on a question and keep the newest', async () => {
		let history: AgentHistoryEntry[] = [];
		for (let turn = 0; turn < 40; turn++) {
			history = (await ask(history, `answer ${turn}`)).history;
			// Room for the entries the client adds of its own (a plan's outcome).
			expect(history.length + CLIENT_ROOM.entries).toBeLessThanOrEqual(HISTORY_MAX_ENTRIES);
			expect(history[0]?.role).toBe('user');
		}
		expect(history.at(-1)?.text).toBe('answer 39');
		expect(history.length).toBeGreaterThan(40);
	});

	test('the text limit trims too', async () => {
		const long: AgentHistoryEntry[] = Array.from({ length: 10 }, (_, i) => ({
			role: i % 2 === 0 ? 'user' : 'assistant',
			text: 'x'.repeat(HISTORY_MAX_BYTES / 10),
		}));
		const { history } = await ask(long);
		const size = history.reduce((sum, entry) => sum + entry.text.length, 0);
		expect(size).toBeLessThanOrEqual(HISTORY_MAX_BYTES - CLIENT_ROOM.bytes);
		expect(history.at(-1)?.text).toBe('answer');
	});

	test('a turn with no text leaves a marker, and one already stored empty is sent as the marker', async () => {
		const run = await ask([], '');
		expect(run.stop).toBe('refusal');
		expect(run.answer).toBe('');
		expect(run.history.at(-1)).toEqual({
			role: 'assistant',
			text: '[This turn ended without a text answer.]',
		});
		const seen: AgentTranscriptEntry[][] = [];
		await runAgent(
			SUPERUSER,
			'again',
			{
				name: 'spy',
				createTurn: async (request) => {
					seen.push([...request.transcript]);
					return { text: 'ok', tool_uses: [], stop_reason: 'end_turn' };
				},
			},
			{
				meter: TEST_METER,
				history: [
					{ role: 'user', text: 'q' },
					{ role: 'assistant', text: '' },
				],
			},
		);
		for (const message of toMessages(seen[0] ?? [])) expect(message.content).not.toEqual([]);
	});
});
