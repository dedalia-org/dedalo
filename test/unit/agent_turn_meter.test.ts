/**
 * Gate (RCX-030): every provider call of an agent run is RESERVED first, for
 * its whole possible cost — input ceiling + one turn's output — and settled
 * with that turn's reported usage. Before, a run reserved OUTPUT only
 * (max_tokens × MAX_ITERATIONS) and the resent history was charged after the
 * run, so the daily limit was passed by one run and multiplied by N in flight.
 *
 * Pure: a scripted provider and a recording meter. The ledger side (the
 * counter never passes the limit under concurrency) is pinned in
 * ai_spend_budget_native.test.ts §D (RCX-030 legs).
 */

import { describe, expect, test } from 'bun:test';
import { judgeTurnRequest, questionEntry } from '../../src/ai/agent/egress_door.ts';
import type {
	AgentAssistantTurn,
	AgentLlmProvider,
	JudgedTurnRequest,
} from '../../src/ai/agent/llm_provider.ts';
import {
	type AgentTurnMeter,
	IMAGE_TOKEN_CEILING,
	requestTokenCeiling,
	runAgent,
} from '../../src/ai/agent/loop.ts';
import { DedaloError, isDedaloError } from '../../src/core/errors/index.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { recordingMeter } from '../helpers/agent_meter.ts';

const USER: Principal = { userId: 7, isGlobalAdmin: false, isDeveloper: false };

class Scripted implements AgentLlmProvider {
	readonly name = 'scripted';
	readonly sentBytes: number[] = [];
	private index = 0;
	constructor(private readonly script: (AgentAssistantTurn | Error)[]) {}
	async createTurn(request: JudgedTurnRequest): Promise<AgentAssistantTurn> {
		this.sentBytes.push(Buffer.byteLength(JSON.stringify(request), 'utf8'));
		const step = this.script[Math.min(this.index++, this.script.length - 1)];
		if (step instanceof Error) throw step;
		return step as AgentAssistantTurn;
	}
}

const toolTurn: AgentAssistantTurn = {
	text: '',
	tool_uses: [{ id: 't1', name: 'no_such_tool', input: {} }],
	stop_reason: 'tool_use',
	usage: { input_tokens: 100, output_tokens: 10 },
};
const endTurn: AgentAssistantTurn = {
	text: 'done',
	tool_uses: [],
	stop_reason: 'end_turn',
	usage: { input_tokens: 200, output_tokens: 20 },
};

describe('one reservation per provider call, sized input + output, settled per turn', () => {
	test('each call reserves ≥ its own bytes + the output limit, then settles its usage', async () => {
		const meter = recordingMeter(1_000);
		const history = [
			{ role: 'user' as const, text: 'h'.repeat(50_000) },
			{ role: 'assistant' as const, text: 'a' },
		];
		const provider = new Scripted([toolTurn, endTurn]);
		await runAgent(USER, 'q', provider, { meter, history });
		expect(meter.log.reserved.length).toBe(2);
		expect(provider.sentBytes.length).toBe(2);
		for (const [index, reserved] of meter.log.reserved.entries()) {
			expect(reserved).toBeGreaterThanOrEqual((provider.sentBytes[index] as number) + 1_000);
		}
		expect(meter.log.settled).toEqual([110, 220]);
	});

	test('a refused reservation stops the run before the provider is called', async () => {
		const provider = new Scripted([endTurn]);
		const meter: AgentTurnMeter = {
			outputTokensPerTurn: 1_000,
			reserve: async () => {
				throw new DedaloError('ai.budget_exhausted');
			},
		};
		let code: string | undefined;
		try {
			await runAgent(USER, 'q', provider, { meter });
		} catch (error) {
			code = isDedaloError(error) ? error.code : String(error);
		}
		expect(code).toBe('ai.budget_exhausted');
		expect(provider.sentBytes.length).toBe(0);
	});

	test('a refusal mid-run stops it there: turns already made stay settled', async () => {
		const meter = recordingMeter(1_000);
		const limited: AgentTurnMeter = {
			outputTokensPerTurn: 1_000,
			reserve: async (tokens) => {
				if (meter.log.reserved.length >= 1) throw new DedaloError('ai.budget_exhausted');
				return meter.reserve(tokens);
			},
		};
		const provider = new Scripted([toolTurn, endTurn]);
		await expect(runAgent(USER, 'q', provider, { meter: limited })).rejects.toThrow();
		expect(provider.sentBytes.length).toBe(1);
		expect(meter.log.settled).toEqual([110]);
	});

	test('no reported usage, or a failed call, keeps the reservation (settles null)', async () => {
		const meter = recordingMeter();
		await runAgent(USER, 'q', new Scripted([{ ...endTurn, usage: undefined }]), { meter });
		await expect(
			runAgent(USER, 'q', new Scripted([new Error('provider down')]), { meter }),
		).rejects.toThrow();
		expect(meter.log.settled).toEqual([null, null]);
	});
});

describe('requestTokenCeiling', () => {
	test('an image is priced at the ceiling, not at its base64 length', () => {
		const huge = 'A'.repeat(2_000_000);
		const request = judgeTurnRequest(undefined, {
			system: 's',
			tools: [],
			transcript: [
				questionEntry(undefined, 'q', [{ media_type: 'image/png', data_base64: huge }], undefined),
			],
		});
		const ceiling = requestTokenCeiling(request);
		expect(ceiling).toBeGreaterThanOrEqual(IMAGE_TOKEN_CEILING);
		expect(ceiling).toBeLessThan(IMAGE_TOKEN_CEILING + 1_000);
	});

	test('text is bounded by its UTF-8 bytes (a multibyte script included)', () => {
		const text = '这是一枚古代钱币'.repeat(1_000);
		const request = judgeTurnRequest(undefined, {
			system: '',
			tools: [],
			transcript: [questionEntry(undefined, text, undefined, undefined)],
		});
		expect(requestTokenCeiling(request)).toBeGreaterThanOrEqual(Buffer.byteLength(text, 'utf8'));
	});
});
