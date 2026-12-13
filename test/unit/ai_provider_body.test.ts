/**
 * MODEL-PROVIDER BODIES ARE BOUNDED (RCY-238) — every AI provider's deadline
 * covers the response BODY, and the body is read within
 * AI_PROVIDER_RESPONSE_MAX_BYTES.
 *
 * The RAG ask provider cleared its abort timer when `fetch` resolved (on the
 * HEADERS): an endpoint — or a hung proxy — that sends headers and then stalls
 * held the ask forever (its spend reservation open), and a runaway one could
 * stream an unbounded JSON body into memory. Offline: each provider gets a
 * fetchImpl whose Response answers 200 headers and then (a) never sends a byte,
 * or (b) streams past the ceiling.
 */

import { afterAll, describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Glob } from 'bun';
import { AnthropicProvider } from '../../src/ai/agent/anthropic_provider.ts';
import { judgeTurnRequest, questionEntry } from '../../src/ai/agent/egress_door.ts';
import { OpenAiCompatProvider } from '../../src/ai/agent/openai_compat_provider.ts';
import { AI_PROVIDER_RESPONSE_MAX_BYTES } from '../../src/ai/bounds.ts';
import { SidecarEmbeddingProvider } from '../../src/ai/rag/embedding_provider.ts';
import { HttpLlmProvider } from '../../src/ai/rag/llm_provider.ts';
import { SidecarMultimodalProvider } from '../../src/ai/rag/multimodal_embedding_provider.ts';

const DEADLINE_MS = 150;
/** The SDK provider refuses to run keyless; an offline placeholder, read by name. */
const OFFLINE_KEY = 'OFFLINE_ANTHROPIC_PROVIDER_BODY_KEY';
process.env[OFFLINE_KEY] = 'offline-never-sent';
afterAll(() => {
	delete process.env[OFFLINE_KEY];
});
/** Generous: the old code never settled at all. */
const SETTLES_WITHIN_MS = 3_000;

/** 200 headers, then a body that never sends a byte (and never closes). */
function stallingFetch(): typeof fetch {
	return (async (_url: unknown, init?: RequestInit) => {
		const stream = new ReadableStream<Uint8Array>({
			start(controller) {
				init?.signal?.addEventListener('abort', () =>
					controller.error(init.signal?.reason ?? new Error('aborted')),
				);
			},
		});
		return new Response(stream, { status: 200, headers: { 'Content-Type': 'application/json' } });
	}) as unknown as typeof fetch;
}

/** 200 headers, then a body twice the provider ceiling; `pulled()` = bytes the reader took. */
function floodingFetch(): { fetchImpl: typeof fetch; pulled: () => number } {
	const chunk = new Uint8Array(1024 * 1024).fill(0x20);
	let sent = 0;
	const fetchImpl = (async () => {
		const stream = new ReadableStream<Uint8Array>({
			pull(controller) {
				if (sent >= 2 * AI_PROVIDER_RESPONSE_MAX_BYTES) {
					controller.close();
					return;
				}
				sent += chunk.byteLength;
				controller.enqueue(chunk);
			},
		});
		return new Response(stream, { status: 200, headers: { 'Content-Type': 'application/json' } });
	}) as unknown as typeof fetch;
	return { fetchImpl, pulled: () => sent };
}

/** Settle `run` (resolve or reject) within the bound; report how. */
async function settle(
	run: () => Promise<unknown>,
): Promise<{ outcome: 'resolved' | 'rejected' | 'hung'; value: unknown }> {
	let timer: ReturnType<typeof setTimeout> | undefined;
	const hung = new Promise<{ outcome: 'hung'; value: unknown }>((resolve) => {
		timer = setTimeout(() => resolve({ outcome: 'hung', value: null }), SETTLES_WITHIN_MS);
	});
	const ran = run().then(
		(value) => ({ outcome: 'resolved' as const, value }),
		(error: unknown) => ({ outcome: 'rejected' as const, value: error }),
	);
	const result = await Promise.race([ran, hung]);
	clearTimeout(timer);
	return result;
}

const PASSAGES = [
	{ sectionTipo: 'test3', sectionId: 1, componentTipo: 'test52', text: 'a', score: 1 },
];

const PROVIDERS: Record<
	string,
	{ run: (fetchImpl: typeof fetch) => Promise<unknown>; failsClosed: 'throws' | 'empty' }
> = {
	'rag ask (HttpLlmProvider)': {
		failsClosed: 'throws',
		run: (fetchImpl) =>
			new HttpLlmProvider({
				endpoint: 'http://llm.test/v1/chat',
				model: 'm',
				timeoutMs: DEADLINE_MS,
				fetchImpl,
			}).generate({
				system: 's',
				prompt: 'q',
				context: 'c',
				passages: PASSAGES as never,
			}),
	},
	'agent (OpenAiCompatProvider, non-streaming)': {
		failsClosed: 'throws',
		run: (fetchImpl) =>
			new OpenAiCompatProvider({
				endpoint: 'http://llm.test/v1/chat',
				model: 'm',
				timeoutMs: DEADLINE_MS,
				fetchImpl,
			}).createTurn(
				judgeTurnRequest(undefined, {
					system: 's',
					tools: [],
					transcript: [questionEntry(undefined, 'q', undefined, undefined)],
				}),
			),
	},
	'agent (OpenAiCompatProvider, streaming)': {
		failsClosed: 'throws',
		run: (fetchImpl) =>
			new OpenAiCompatProvider({
				endpoint: 'http://llm.test/v1/chat',
				model: 'm',
				timeoutMs: DEADLINE_MS,
				fetchImpl,
			}).createTurn(
				judgeTurnRequest(undefined, {
					system: 's',
					tools: [],
					transcript: [questionEntry(undefined, 'q', undefined, undefined)],
				}),
				() => {},
			),
	},
	'agent (AnthropicProvider, the SDK under the bounded transport)': {
		failsClosed: 'throws',
		run: (fetchImpl) =>
			new AnthropicProvider({
				model: 'offline',
				maxTokens: 100,
				apiKeyEnvKey: OFFLINE_KEY,
				idleTimeoutMs: DEADLINE_MS,
				fetchImpl,
			}).createTurn(
				judgeTurnRequest(undefined, {
					system: 's',
					tools: [],
					transcript: [questionEntry(undefined, 'q', undefined, undefined)],
				}),
			),
	},
	'text embeddings (SidecarEmbeddingProvider)': {
		failsClosed: 'empty',
		run: (fetchImpl) =>
			new SidecarEmbeddingProvider({
				endpoint: 'http://embed.test',
				timeoutMs: DEADLINE_MS,
				fetchImpl,
			}).embed(['a']),
	},
	'image embeddings (SidecarMultimodalProvider)': {
		failsClosed: 'empty',
		run: (fetchImpl) =>
			new SidecarMultimodalProvider({
				endpoint: 'http://mm.test',
				timeoutMs: DEADLINE_MS,
				fetchImpl,
			}).embedTextForImageSearch(['a']),
	},
};

describe('every model-provider body is bounded in time and size (RCY-238)', () => {
	for (const [name, provider] of Object.entries(PROVIDERS)) {
		test(`${name}: a body that stalls after the headers ends at the deadline`, async () => {
			const result = await settle(() => provider.run(stallingFetch()));
			expect(result.outcome).not.toBe('hung');
			if (provider.failsClosed === 'throws') expect(result.outcome).toBe('rejected');
			else expect(result.value).toEqual([]);
		});

		test(`${name}: a body past the ceiling is refused, not buffered`, async () => {
			const flood = floodingFetch();
			const result = await settle(() => provider.run(flood.fetchImpl));
			expect(result.outcome).not.toBe('hung');
			// Cancelled AT the ceiling: the body was really read up to it (so the cap,
			// not an earlier unrelated failure, is what refused it) and never to the
			// end of a 2× body.
			expect(flood.pulled()).toBeGreaterThanOrEqual(AI_PROVIDER_RESPONSE_MAX_BYTES);
			expect(flood.pulled()).toBeLessThan(AI_PROVIDER_RESPONSE_MAX_BYTES + 4 * 1024 * 1024);
			if (provider.failsClosed === 'throws') {
				expect(result.outcome).toBe('rejected');
				expect(String((result.value as { message?: string })?.message ?? '')).toMatch(
					/too_large|exceeds/,
				);
			} else expect(result.value).toEqual([]);
		}, 20_000);
	}
});

/** Never answers the headers: rejects only when its signal aborts; counts attempts. */
function silentFetch(): { fetchImpl: typeof fetch; attempts: () => number } {
	let attempts = 0;
	const fetchImpl = ((_url: unknown, init?: RequestInit) => {
		attempts++;
		return new Promise<Response>((_, reject) => {
			init?.signal?.addEventListener('abort', () =>
				reject(init.signal?.reason ?? new Error('aborted')),
			);
		});
	}) as unknown as typeof fetch;
	return { fetchImpl, attempts: () => attempts };
}

describe('AnthropicProvider: a provider that never sends its headers (RCY-238, per-attempt deadline)', () => {
	const turn = (fetchImpl: typeof fetch, maxRetries: number) =>
		new AnthropicProvider({
			model: 'offline',
			maxTokens: 100,
			apiKeyEnvKey: OFFLINE_KEY,
			idleTimeoutMs: DEADLINE_MS,
			maxRetries,
			fetchImpl,
		}).createTurn(
			judgeTurnRequest(undefined, {
				system: 's',
				tools: [],
				transcript: [questionEntry(undefined, 'q', undefined, undefined)],
			}),
		);

	test('no retries: ONE attempt, ended at the idle deadline with the typed refusal', async () => {
		const silent = silentFetch();
		const result = await settle(() => turn(silent.fetchImpl, 0));
		expect(result.outcome).toBe('rejected');
		expect((result.value as { code?: string })?.code).toBe('ai.provider_failed');
		expect(silent.attempts()).toBe(1);
	});

	test('with retries: every attempt has its own deadline — (maxRetries + 1) attempts, then the same refusal', async () => {
		const silent = silentFetch();
		const result = await settle(() => turn(silent.fetchImpl, 1));
		expect(result.outcome).toBe('rejected');
		expect((result.value as { code?: string })?.code).toBe('ai.provider_failed');
		expect(silent.attempts()).toBe(2);
	});
});

/**
 * THE CLASS, not a hand list: every file under src/ai that makes an outbound
 * call (a fetch seam defaulting to the global, or a direct fetch call) is a
 * provider the legs above drive, and no file outside the one reader parses a
 * response body itself. A new provider that skips `readProviderJson` /
 * `boundedTransport` turns this red until it is bounded and given a leg.
 */
describe('census — every AI provider body goes through provider_body.ts', () => {
	const ROOT = join(import.meta.dir, '../..');
	const files = [...new Glob('src/ai/**/*.ts').scanSync(ROOT)].sort();
	const code = (file: string) =>
		readFileSync(join(ROOT, file), 'utf8')
			.replace(/\/\*[\s\S]*?\*\//g, '')
			.replace(/(^|[^:])\/\/.*$/gm, '$1');

	/** The outbound file → the PROVIDERS legs that drive it. */
	const COVERED: Record<string, string[]> = {
		'src/ai/agent/openai_compat_provider.ts': [
			'agent (OpenAiCompatProvider, non-streaming)',
			'agent (OpenAiCompatProvider, streaming)',
		],
		'src/ai/rag/llm_provider.ts': ['rag ask (HttpLlmProvider)'],
		'src/ai/rag/embedding_provider.ts': ['text embeddings (SidecarEmbeddingProvider)'],
		'src/ai/rag/multimodal_embedding_provider.ts': ['image embeddings (SidecarMultimodalProvider)'],
		'src/ai/provider_body.ts': ['agent (AnthropicProvider, the SDK under the bounded transport)'],
	};
	/**
	 * Every package src/ai imports, classified. A NETWORK SDK reads its bodies
	 * itself, so its client must be built over `boundedTransport` — a regex over
	 * `fetch` cannot see it (the RCY-238 shape). An unclassified package is red.
	 */
	const PACKAGES: Record<string, 'network_sdk' | string> = {
		'@anthropic-ai/sdk': 'network_sdk',
		'@modelcontextprotocol/sdk':
			'the MCP SERVER side (stdio transport): inbound, no provider client',
		zod: 'schema validation, no I/O',
	};
	/** Each network-SDK client file → the PROVIDERS legs that drive it. */
	const SDK_COVERED: Record<string, string[]> = {
		'src/ai/agent/anthropic_provider.ts': [
			'agent (AnthropicProvider, the SDK under the bounded transport)',
		],
	};
	const packageOf = (specifier: string) =>
		specifier.startsWith('@')
			? specifier.split('/').slice(0, 2).join('/')
			: (specifier.split('/')[0] as string);
	const importsOf = (file: string) =>
		[...code(file).matchAll(/(?:from\s+|import\s*\(\s*)['"]([^'"]+)['"]/g)]
			.map((m) => m[1] as string)
			.filter(
				(spec) =>
					!spec.startsWith('.') &&
					!spec.startsWith('node:') &&
					spec !== 'bun' &&
					!spec.startsWith('bun:'),
			)
			.map(packageOf);

	/** The local names a file binds from a network SDK package (default + named imports). */
	const sdkBindings = (source: string): string[] => {
		const names: string[] = [];
		for (const m of source.matchAll(/import\s+([^'"]+?)\s+from\s+['"]([^'"]+)['"]/g)) {
			if (PACKAGES[packageOf(m[2] as string)] !== 'network_sdk') continue;
			const clause = (m[1] as string).replace(/\btype\b/g, '');
			const namespace = /\*\s+as\s+([\w$]+)/.exec(clause);
			if (namespace) {
				names.push(`${namespace[1]}.`);
				continue;
			}
			const [defaultName, named] = clause.split(/,(?=\s*\{)/);
			if (defaultName && !defaultName.includes('{')) names.push(defaultName.trim());
			for (const part of (named ?? (defaultName?.includes('{') ? defaultName : ''))
				.replace(/[{}]/g, '')
				.split(',')) {
				const local = part
					.split(/\s+as\s+/)
					.pop()
					?.trim();
				if (local) names.push(local);
			}
		}
		return names.filter((name) => /^[A-Z]/.test(name) || name.endsWith('.'));
	};
	/** `new <binding>(` — or, for a namespace binding `NS.`, `new NS.<Member>(`. */
	const constructionPattern = (name: string) =>
		name.endsWith('.')
			? new RegExp(`new\\s+${name.slice(0, -1)}\\.[A-Z][\\w$]*\\s*\\(`, 'g')
			: new RegExp(`new\\s+${name}\\s*\\(`, 'g');
	/**
	 * Every OTHER value use of an SDK binding: a subclass, an alias, the class
	 * handed to something else, a reflective construction, a withOptions clone —
	 * each builds a client the per-construction count cannot see. Type positions
	 * (`Pick<Anthropic, …>`, `: Anthropic`) are not values and pass.
	 */
	const strayBindingUses = (source: string): string[] => {
		const strays: string[] = [];
		for (const raw of sdkBindings(source)) {
			const name = raw.endsWith('.') ? raw.slice(0, -1) : raw;
			for (const [pattern, form] of [
				[`extends\\s+${name}\\b`, 'subclass'],
				[`(?:=|\\(|,)\\s*${name}\\s*[,);]`, 'alias / argument'],
				[`Reflect\\.construct\\(\\s*${name}\\b`, 'reflective construction'],
			] as const) {
				if (new RegExp(pattern).test(source)) strays.push(`${name}: ${form}`);
			}
		}
		if (sdkBindings(source).length > 0 && /\.withOptions\(/.test(source))
			strays.push('withOptions clone');
		return strays;
	};
	/** Per construction: `new <SdkClass>(` sites whose argument does not open with a fetch: boundedTransport(. */
	const unboundedConstructions = (source: string): number => {
		let unbounded = 0;
		for (const name of sdkBindings(source)) {
			for (const m of source.matchAll(constructionPattern(name))) {
				// the construction's own argument list, by balanced parentheses
				let depth = 0;
				let at = (m.index as number) + m[0].length - 1;
				const start = at;
				for (; at < source.length; at++) {
					if (source[at] === '(') depth++;
					else if (source[at] === ')' && --depth === 0) break;
				}
				if (!/fetch:\s*boundedTransport\(/.test(source.slice(start, at))) unbounded++;
			}
		}
		return unbounded;
	};
	const constructionsOf = (source: string): number =>
		sdkBindings(source).reduce(
			(total, name) => total + [...source.matchAll(constructionPattern(name))].length,
			0,
		);

	test('every imported package is classified; EVERY network-SDK client construction is built over boundedTransport and driven', () => {
		const sdkFiles: string[] = [];
		for (const file of files) {
			for (const pkg of importsOf(file)) {
				expect({ file, pkg, classified: PACKAGES[pkg] !== undefined }).toEqual({
					file,
					pkg,
					classified: true,
				});
				if (PACKAGES[pkg] === 'network_sdk' && !sdkFiles.includes(file)) sdkFiles.push(file);
			}
		}
		expect(sdkFiles.sort()).toEqual(Object.keys(SDK_COVERED).sort());
		for (const file of sdkFiles) {
			const source = code(file);
			expect({
				file,
				constructions: constructionsOf(source) >= 1,
				unbounded: unboundedConstructions(source),
				strays: strayBindingUses(source),
			}).toEqual({
				file,
				constructions: true,
				unbounded: 0,
				strays: [],
			});
		}
		for (const legs of Object.values(SDK_COVERED)) {
			for (const leg of legs) expect(Object.keys(PROVIDERS)).toContain(leg);
		}
	});

	test('POSITIVE CONTROL: a second, bare client in the covered file is counted', () => {
		const planted = `${code('src/ai/agent/anthropic_provider.ts')}\nconst spare = new Anthropic({ apiKey: 'x' });\n`;
		expect(unboundedConstructions(planted)).toBe(1);
		expect(constructionsOf(planted)).toBe(2);
	});

	test('POSITIVE CONTROL: a client built around the count is a stray use (subclass, alias, argument, reflect, clone, namespace)', () => {
		const base = code('src/ai/agent/anthropic_provider.ts');
		expect(strayBindingUses(base)).toEqual([]);
		for (const [plant, expected] of [
			['class Spare extends Anthropic {}\nnew Spare({ apiKey: "x" });', 'Anthropic: subclass'],
			['const C = Anthropic;\nnew C({ apiKey: "x" });', 'Anthropic: alias / argument'],
			['factory(Anthropic);', 'Anthropic: alias / argument'],
			['Reflect.construct(Anthropic, [{}]);', 'Anthropic: reflective construction'],
			['this.client.withOptions({});', 'withOptions clone'],
		] as const) {
			expect(strayBindingUses(`${base}\n${plant}\n`)).toContain(expected);
		}
		const namespaced =
			"import * as Sdk from '@anthropic-ai/sdk';\nconst c = new Sdk.Anthropic({ apiKey: 'x' });\n";
		expect({
			constructions: constructionsOf(namespaced),
			unbounded: unboundedConstructions(namespaced),
		}).toEqual({
			constructions: 1,
			unbounded: 1,
		});
	});

	/** Every way a ReadableStream body is consumed chunk by chunk. */
	const STREAM_CONSUMERS =
		/\.getReader\(\)|for\s+await\s*\([^)]*\bof\s+[\w$.]*body\b|\.pipeTo\(|\.pipeThrough\(|\.tee\(\)|readableStreamTo[A-Z]\w*\(/g;
	const streamConsumers = (source: string): number => [...source.matchAll(STREAM_CONSUMERS)].length;
	/** Consumers past the charges: each consumer needs its own chargeStreamBytes. */
	const unchargedStreams = (source: string): number =>
		Math.max(0, streamConsumers(source) - [...source.matchAll(/chargeStreamBytes\(/g)].length);

	/** Body reads that are not a provider response (reason inline). */
	const NOT_A_PROVIDER_BODY: Record<string, string> = {
		'src/ai/mcp/tools/media.ts':
			'the uploaded File an MCP client sent, size-checked by the upload door',
		'src/ai/rag/image_source.ts': 'Bun.file of a local derivative on disk',
	};

	test('anti-vacuity: the scan sees the AI tree', () => {
		expect(files.length).toBeGreaterThan(40);
	});

	test('every outbound file is a covered provider, and every cover is a real leg', () => {
		const outbound = files.filter((file) =>
			/\?\?\s*fetch\b|(?:[^.\w]|globalThis\.)fetch\s*\(/.test(code(file)),
		);
		expect(outbound).toEqual(Object.keys(COVERED).sort());
		for (const legs of Object.values(COVERED)) {
			for (const leg of legs) expect(Object.keys(PROVIDERS)).toContain(leg);
		}
	});

	test('no response body is parsed outside the one reader; a streamed body is charged chunk by chunk', () => {
		const outside = files.filter((file) => file !== 'src/ai/provider_body.ts');
		const reads = outside.filter((file) =>
			/\.(?:json|text|arrayBuffer|blob|formData)\(\)/.test(code(file)),
		);
		expect(reads).toEqual(Object.keys(NOT_A_PROVIDER_BODY).sort());
		// A stream consumer (SSE) reads its own chunks: each must be charged to the
		// one ceiling (chargeStreamBytes) — today the OpenAI-compatible agent stream.
		const streamed = outside.filter((file) => streamConsumers(code(file)) > 0);
		expect(streamed).toEqual(['src/ai/agent/openai_compat_provider.ts']);
		for (const file of streamed)
			expect({ file, uncharged: unchargedStreams(code(file)) }).toEqual({ file, uncharged: 0 });
	});

	test('POSITIVE CONTROL: a second, uncharged stream consumer in the streamed file is caught (every shape)', () => {
		const base = code('src/ai/agent/openai_compat_provider.ts');
		expect(unchargedStreams(base)).toBe(0);
		for (const plant of [
			'const r2 = body.getReader();',
			'for await (const chunk of response.body) {}',
			'await response.body.pipeTo(sink);',
			'response.body.pipeThrough(decoder);',
			'const [a, b] = response.body.tee();',
			'await Bun.readableStreamToText(response.body);',
		]) {
			expect({ plant, uncharged: unchargedStreams(`${base}\n${plant}\n`) }).toEqual({
				plant,
				uncharged: 1,
			});
		}
	});
});
