/**
 * Gate (RCX-027): the PROVIDER DOOR judges the WHOLE outgoing request.
 *
 * Before: the egress gate judged tool calls/results only; the client-built UI
 * context summary (field values of the open record) and the resent history
 * (a LOCAL model's answers quoting restricted records) reached an EXTERNAL
 * provider verbatim. Now every transcript entry is minted with a clearance by
 * src/ai/agent/egress_door.ts and `judgeTurnRequest` refuses the request at
 * the boundary unless every entry is cleared for the egress; providers accept
 * only a judged request (type brand + runtime check).
 *
 * Matrix: each source carrying a protected value under external egress never
 * reaches the provider (summary dropped, unsealed answer withheld, gated tool
 * result refused); local conversations keep everything; seals are bound to
 * user + text; an unminted or copied entry is refused by construction.
 * Pure: a scripted provider, opaque tipos, no DB, no network.
 */

import { describe, expect, spyOn, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AnthropicProvider } from '../../src/ai/agent/anthropic_provider.ts';
import type { AgentEgressOptions } from '../../src/ai/agent/egress.ts';
import * as egressDoor from '../../src/ai/agent/egress_door.ts';
import {
	historyEntries,
	judgeTurnRequest,
	questionEntry,
	recordContentEntry,
	sealAnswer,
	sealIsValid,
	WITHHELD_ANSWER,
} from '../../src/ai/agent/egress_door.ts';
import type {
	AgentAssistantTurn,
	AgentLlmProvider,
	AgentTranscriptEntry,
	JudgedTurnRequest,
} from '../../src/ai/agent/llm_provider.ts';
import { runAgent } from '../../src/ai/agent/loop.ts';
import { AGENT_PROVIDER_KINDS, resolveProvider } from '../../src/ai/agent/model_catalog.ts';
import { OpenAiCompatProvider } from '../../src/ai/agent/openai_compat_provider.ts';
import { isDedaloError } from '../../src/core/errors/index.ts';
import type { Principal } from '../../src/core/security/permissions.ts';
import { TEST_METER } from '../helpers/agent_meter.ts';

const CURATOR: Principal = { userId: 7, isGlobalAdmin: false, isDeveloper: false };
const OTHER: Principal = { userId: 8, isGlobalAdmin: false, isDeveloper: false };
const PROTECTED = 'Informant: Maria SECRET-NAME, born 1931';

const EXTERNAL: AgentEgressOptions = { external: true, policy: async () => 'restricted' as const };
const LOCAL: AgentEgressOptions = { external: false, policy: async () => 'restricted' as const };

class RecordingProvider implements AgentLlmProvider {
	readonly name = 'recording';
	readonly seen: string[] = [];
	private index = 0;
	constructor(private readonly script: AgentAssistantTurn[]) {}
	async createTurn(request: JudgedTurnRequest): Promise<AgentAssistantTurn> {
		this.seen.push(JSON.stringify(request));
		const turn = this.script[Math.min(this.index, this.script.length - 1)];
		this.index++;
		return turn as AgentAssistantTurn;
	}
}

const END: AgentAssistantTurn = { text: 'ok', tool_uses: [], stop_reason: 'end_turn' };

function codeOf(error: unknown): string | undefined {
	return isDedaloError(error) ? error.code : undefined;
}

describe('external egress: no source carries a protected value to the provider', () => {
	test('the UI context summary is dropped; the address stays', async () => {
		const provider = new RecordingProvider([END]);
		await runAgent(CURATOR, 'summarise this', provider, {
			meter: TEST_METER,
			egress: EXTERNAL,
			uiContext: { section_tipo: 'secret7', section_id: 42, summary: PROTECTED },
		});
		const sent = provider.seen[0] as string;
		expect(sent).not.toContain('SECRET-NAME');
		expect(sent).toContain('section_tipo=secret7');
		expect(sent).toContain('summarise this');
	});

	test('an unsealed (local-model) answer in history is withheld', async () => {
		const provider = new RecordingProvider([END]);
		await runAgent(CURATOR, 'go on', provider, {
			meter: TEST_METER,
			egress: EXTERNAL,
			history: [
				{ role: 'user', text: 'who is the informant?' },
				{ role: 'assistant', text: PROTECTED },
			],
		});
		const sent = provider.seen[0] as string;
		expect(sent).not.toContain('SECRET-NAME');
		expect(sent).toContain(JSON.stringify(WITHHELD_ANSWER).slice(1, -1));
		expect(sent).toContain('who is the informant?');
	});

	test('a forged seal, or a seal minted for another user, withholds the answer', async () => {
		for (const seal of ['f'.repeat(64), sealAnswer(OTHER.userId, PROTECTED)]) {
			const provider = new RecordingProvider([END]);
			await runAgent(CURATOR, 'go on', provider, {
				meter: TEST_METER,
				egress: EXTERNAL,
				history: [
					{ role: 'user', text: 'q' },
					{ role: 'assistant', text: PROTECTED, seal },
				],
			});
			expect(provider.seen[0]).not.toContain('SECRET-NAME');
		}
	});

	test('a gated tool result on a restricted section is refused before the next turn', async () => {
		const provider = new RecordingProvider([
			{
				text: '',
				tool_uses: [
					{
						id: 't1',
						name: 'dedalo_read_record',
						input: { section_tipo: 'secret7', section_id: 1 },
					},
				],
				stop_reason: 'tool_use',
			},
			END,
		]);
		await runAgent(CURATOR, 'read it', provider, { meter: TEST_METER, egress: EXTERNAL });
		expect(provider.seen[1]).toContain('mcp.egress_restricted');
	});
});

describe('seals: what an external run produced may go back to an external run', () => {
	test('an external run seals its answer for its user; the seal round-trips', async () => {
		const provider = new RecordingProvider([{ ...END, text: 'public answer' }]);
		const run = await runAgent(CURATOR, 'q', provider, { meter: TEST_METER, egress: EXTERNAL });
		const answer = run.history.at(-1);
		expect(answer?.role).toBe('assistant');
		expect(sealIsValid(CURATOR.userId, 'public answer', answer?.seal)).toBe(true);
		expect(sealIsValid(OTHER.userId, 'public answer', answer?.seal)).toBe(false);
		expect(sealIsValid(CURATOR.userId, 'public answer!', answer?.seal)).toBe(false);

		const next = new RecordingProvider([END]);
		await runAgent(CURATOR, 'and then?', next, {
			meter: TEST_METER,
			egress: EXTERNAL,
			history: run.history,
		});
		expect(next.seen[0]).toContain('public answer');
		expect(next.seen[0]).not.toContain(WITHHELD_ANSWER.slice(0, 30));
	});

	test('a local run seals nothing (its answers may quote restricted records)', async () => {
		const run = await runAgent(CURATOR, 'q', new RecordingProvider([END]), {
			meter: TEST_METER,
			egress: LOCAL,
		});
		expect(run.history.at(-1)?.seal).toBeUndefined();
	});
});

describe('local egress keeps every source (never gated)', () => {
	test('summary and unsealed history reach a local model verbatim', async () => {
		const provider = new RecordingProvider([END]);
		await runAgent(CURATOR, 'q', provider, {
			meter: TEST_METER,
			egress: LOCAL,
			uiContext: { section_tipo: 'secret7', summary: PROTECTED },
			history: [
				{ role: 'user', text: 'u' },
				{ role: 'assistant', text: `${PROTECTED} (history)` },
			],
		});
		expect(provider.seen[0]).toContain('SECRET-NAME, born 1931');
		expect(provider.seen[0]).toContain('(history)');
	});
});

describe('the judge refuses by construction', () => {
	const q = () => questionEntry(EXTERNAL, 'q', undefined, undefined);

	test('an entry nobody minted is an invariant violation, local or external', () => {
		const raw: AgentTranscriptEntry = { role: 'user', text: PROTECTED };
		for (const egress of [EXTERNAL, LOCAL, undefined]) {
			let code: string | undefined;
			try {
				judgeTurnRequest(egress, { system: 's', tools: [], transcript: [q(), raw] });
			} catch (error) {
				code = codeOf(error);
			}
			expect(code).toBe('internal.invariant');
		}
	});

	test('a spread copy of a minted entry loses its clearance', () => {
		const copy = { ...q() };
		expect(() =>
			judgeTurnRequest(EXTERNAL, { system: 's', tools: [], transcript: [copy] }),
		).toThrow();
	});

	test('a local-only entry in an external request is egress_restricted', () => {
		const localHistory = historyEntries(LOCAL, [{ role: 'assistant', text: PROTECTED }], 7);
		let code: string | undefined;
		try {
			judgeTurnRequest(EXTERNAL, { system: 's', tools: [], transcript: [...localHistory, q()] });
		} catch (error) {
			code = codeOf(error);
		}
		expect(code).toBe('mcp.egress_restricted');
	});

	// EVERY real provider, derived from the source: a class that `implements
	// AgentLlmProvider` under src/ must have a factory here, so a new provider
	// without this leg is red. Each is built with a transport that records any
	// byte it would send (its own fetch seam, and the process fetch).
	const SRC = join(import.meta.dir, '..', '..', 'src');
	const FAKE_KEY_ENV = 'ZZ_EGRESS_DOOR_FAKE_KEY';
	const REAL_PROVIDERS: Record<string, (sent: () => void) => AgentLlmProvider> = {
		OpenAiCompatProvider: (sent) =>
			new OpenAiCompatProvider({
				endpoint: 'http://127.0.0.1:1/v1',
				model: 'm',
				fetchImpl: (async () => {
					sent();
					return new Response('{}');
				}) as unknown as typeof fetch,
			}),
		AnthropicProvider: (sent) => {
			const provider = new AnthropicProvider({ apiKeyEnvKey: FAKE_KEY_ENV, model: 'm' });
			// The SDK client is the only way out: a recording stand-in.
			(provider as unknown as { client: unknown }).client = {
				messages: {
					stream: () => {
						sent();
						throw new Error('unreachable: the door must refuse first');
					},
				},
			};
			return provider;
		},
	};

	function providerClassesInSource(): string[] {
		const found: string[] = [];
		for (const entry of readdirSync(SRC, { recursive: true }).map(String)) {
			if (!entry.endsWith('.ts')) continue;
			const text = readFileSync(join(SRC, entry), 'utf8');
			for (const match of text.matchAll(
				/class\s+(\w+)[^{]*\bimplements\s+[^{]*\bAgentLlmProvider\b/g,
			)) {
				found.push(match[1] as string);
			}
		}
		return found.sort();
	}

	/** One catalog entry per provider kind, as a deployer would write it. */
	function entryFor(kind: (typeof AGENT_PROVIDER_KINDS)[number]): Record<string, unknown> {
		return kind === 'anthropic'
			? { id: 'census-a', label: 'census', provider: kind, model: 'm', api_key_env: FAKE_KEY_ENV }
			: {
					id: 'census-o',
					label: 'census',
					provider: kind,
					model: 'm',
					endpoint: 'http://127.0.0.1:1/v1',
					egress: 'local',
				};
	}

	/** What resolveProvider REALLY builds, per kind — the outcome, not a spelling. */
	function resolvedProviderClasses(): Record<string, string> {
		process.env[FAKE_KEY_ENV] = 'census-not-a-key';
		try {
			const built: Record<string, string> = {};
			for (const kind of AGENT_PROVIDER_KINDS) {
				const { provider } = resolveProvider(undefined, {
					DEDALO_AGENT_MODELS: JSON.stringify([entryFor(kind)]),
				});
				built[kind] = provider.constructor.name;
			}
			return built;
		} finally {
			delete process.env[FAKE_KEY_ENV];
		}
	}

	test('the provider census: every kind resolveProvider builds has a refusal leg', () => {
		const built = resolvedProviderClasses();
		expect(Object.keys(built).sort()).toEqual([...AGENT_PROVIDER_KINDS].sort());
		// A kind built as an object literal (`Object`) or a class without a factory: red.
		expect([...new Set(Object.values(built))].sort()).toEqual(Object.keys(REAL_PROVIDERS).sort());
	});

	test('the provider census sees every real provider class in source (an extra floor)', () => {
		const classes = providerClassesInSource();
		expect(classes.length).toBeGreaterThanOrEqual(2);
		expect(classes).toEqual(Object.keys(REAL_PROVIDERS).sort());
	});

	for (const name of Object.keys(REAL_PROVIDERS)) {
		test(`${name} refuses a request the judge did not produce — no byte sent`, async () => {
			process.env[FAKE_KEY_ENV] = 'census-not-a-key';
			let sent = false;
			const globalFetch = spyOn(globalThis, 'fetch').mockImplementation((async () => {
				sent = true;
				return new Response('{}');
			}) as unknown as typeof fetch);
			try {
				const provider = (REAL_PROVIDERS[name] as (sent: () => void) => AgentLlmProvider)(() => {
					sent = true;
				});
				const unjudged = {
					system: 's',
					tools: [],
					transcript: [q()],
				} as unknown as JudgedTurnRequest;
				let code: string | undefined;
				try {
					await provider.createTurn(unjudged);
				} catch (error) {
					code = codeOf(error);
				}
				expect(code).toBe('internal.invariant');
				expect(sent).toBe(false);
			} finally {
				globalFetch.mockRestore();
				delete process.env[FAKE_KEY_ENV];
			}
		});
	}
});

/**
 * RCY-083 (RC delta re-audit 2026-12-11): the door exported a mint that stamped
 * 'external_ok' with NO policy input (`preJudgedUserEntry`), and identify
 * vision sent record labels of forbidden sections through it. Record content
 * minted outside the loop is cleared by the record egress policy, per source.
 */
describe('record content outside the loop: cleared by the record egress policy (RCY-083)', () => {
	const PUBLIC_EXTERNAL: AgentEgressOptions = {
		external: true,
		policy: async () => 'public' as const,
	};
	const FORBID_PEOPLE: AgentEgressOptions = {
		external: true,
		policy: async (sectionTipo) => (sectionTipo === 'zzpeople' ? 'restricted' : 'public'),
	};
	const sources = [
		{ sectionTipo: 'zzcoins', sectionId: 1 },
		{ sectionTipo: 'zzpeople', sectionId: 9 },
	];
	const judge = async (egress: AgentEgressOptions, from = sources): Promise<string> => {
		const entry = await recordContentEntry(egress, PROTECTED, undefined, from);
		try {
			judgeTurnRequest(egress, { system: 's', tools: [], transcript: [entry] });
			return 'admitted';
		} catch (error) {
			return codeOf(error) ?? String(error);
		}
	};

	test('ONE restricted source keeps the whole entry from an external provider', async () => {
		expect(await judge(FORBID_PEOPLE)).toBe('mcp.egress_restricted');
	});
	test('every source public: cleared for the external provider', async () => {
		expect(await judge(PUBLIC_EXTERNAL)).toBe('admitted');
		expect(await judge(FORBID_PEOPLE, [{ sectionTipo: 'zzcoins', sectionId: 1 }])).toBe('admitted');
	});
	test('a local provider is never gated', async () => {
		expect(await judge(LOCAL)).toBe('admitted');
	});

	test('CENSUS: the door exports exactly these — a new mint is a new escape hatch until it is judged here', () => {
		// Every export that STAMPS a clearance is listed with the input that
		// decides it. An unconditional 'external_ok' mint (the RCY-083 shape)
		// cannot be added without this list changing in the same commit.
		const MINTS_AND_JUDGES: Record<string, string> = {
			questionEntry: "the user's own words: the run's egress (summary dropped when external)",
			historyEntries: 'user words: the run egress; assistant answers: a valid seal only',
			assistantEntry: "this run's own model turn: the run's egress",
			toolResult: "executeTool's result (read tools gated by egress.ts): the run's egress",
			toolResultsEntry: "the run's gated tool results: the run's egress",
			recordContentEntry: 'record content: the record egress policy over EVERY source record',
			restrictedSources: 'classifier (mints nothing)',
			judgeTurnRequest: 'THE judge',
			assertJudgedTurn: "the providers' runtime brand check",
			sealAnswer: 'seal (mints nothing)',
			sealIsValid: 'seal check (mints nothing)',
			WITHHELD_ANSWER: 'placeholder text',
			historyAnswer: 'empty answer → placeholder text (mints nothing)',
		};
		expect(Object.keys(egressDoor).sort()).toEqual(Object.keys(MINTS_AND_JUDGES).sort());
	});
});
