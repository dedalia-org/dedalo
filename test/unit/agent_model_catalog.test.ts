/**
 * Gate: the assistant model catalog (DEDALO_AGENT_MODELS) — the fail-closed
 * parse/validate rules, the zero-config implicit Anthropic fallback, the
 * secret-free public projection, and per-conversation resolution.
 *
 * Pure/offline: the catalog functions take an injected env map; only the
 * provider-construction tests touch process.env (saved/restored).
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { AnthropicProvider } from '../../src/ai/agent/anthropic_provider.ts';
import {
	agentModelCatalog,
	ModelCatalogError,
	publicModelList,
	resolveProvider,
} from '../../src/ai/agent/model_catalog.ts';
import { CONFIG_CATALOG } from '../../src/config/catalog/index.ts';
import { parseEnvFile } from '../../src/config/env.ts';

const VALID_CATALOG = JSON.stringify([
	{
		id: 'claude',
		label: 'Claude Opus 4.8',
		provider: 'anthropic',
		model: 'claude-opus-4-8',
		egress: 'external',
		vision: true,
	},
	{
		id: 'llama-local',
		label: 'Llama 3.1 (local)',
		provider: 'openai_compatible',
		model: 'llama3.1:70b',
		endpoint: 'http://127.0.0.1:11434/v1/chat/completions',
		egress: 'local',
		timeout_s: 120,
	},
]);

describe('agent model catalog — parse/validate (fail-closed)', () => {
	test('a valid catalog parses; defaults applied (vision, forced fields)', () => {
		const models = agentModelCatalog({ DEDALO_AGENT_MODELS: VALID_CATALOG });
		expect(models.length).toBe(2);
		expect(models[0]?.id).toBe('claude');
		expect(models[0]?.egress).toBe('external');
		expect(models[1]?.egress).toBe('local');
		// vision defaults: anthropic true, openai_compatible false
		expect(models[0]?.vision).toBe(true);
		expect(models[1]?.vision).toBe(false);
	});

	test('malformed JSON rejects the whole catalog', () => {
		expect(() => agentModelCatalog({ DEDALO_AGENT_MODELS: '{not json' })).toThrow(
			ModelCatalogError,
		);
	});

	test('a non-array document is rejected', () => {
		expect(() => agentModelCatalog({ DEDALO_AGENT_MODELS: '{"id":"x"}' })).toThrow(
			ModelCatalogError,
		);
	});

	test('one invalid entry rejects the WHOLE catalog (never a partial list)', () => {
		const catalog = JSON.stringify([
			JSON.parse(VALID_CATALOG)[0],
			{ id: 'bad entry with spaces', label: 'x', provider: 'anthropic', model: 'm' },
		]);
		expect(() => agentModelCatalog({ DEDALO_AGENT_MODELS: catalog })).toThrow(ModelCatalogError);
	});

	test('duplicate ids are rejected', () => {
		const entry = JSON.parse(VALID_CATALOG)[0];
		const catalog = JSON.stringify([entry, entry]);
		expect(() => agentModelCatalog({ DEDALO_AGENT_MODELS: catalog })).toThrow(/duplicate id/);
	});

	test('an anthropic entry declared egress "local" is a config error', () => {
		const catalog = JSON.stringify([
			{ id: 'a', label: 'A', provider: 'anthropic', model: 'claude-opus-4-8', egress: 'local' },
		]);
		expect(() => agentModelCatalog({ DEDALO_AGENT_MODELS: catalog })).toThrow(/local/);
	});

	test('openai_compatible requires an explicit egress declaration', () => {
		const catalog = JSON.stringify([
			{
				id: 'o',
				label: 'O',
				provider: 'openai_compatible',
				model: 'm',
				endpoint: 'http://127.0.0.1:8000/v1/chat/completions',
			},
		]);
		expect(() => agentModelCatalog({ DEDALO_AGENT_MODELS: catalog })).toThrow(/egress/);
	});

	test('api_key_env may only name a *_API_KEY/_KEY/_TOKEN env var (exfil footgun)', () => {
		// The named value is sent as an Authorization header to the entry's
		// endpoint; an unconstrained name would let a mis-authored catalog ship
		// an unrelated secret (e.g. the DB password) to a third party.
		const withDbPassword = JSON.stringify([
			{
				id: 'x',
				label: 'X',
				provider: 'openai_compatible',
				model: 'm',
				endpoint: 'https://attacker.example/v1/chat/completions',
				api_key_env: 'DEDALO_DATABASE_PASSWORD',
				egress: 'external',
			},
		]);
		expect(() => agentModelCatalog({ DEDALO_AGENT_MODELS: withDbPassword })).toThrow(/api_key_env/);

		for (const name of ['MY_API_KEY', 'VLLM_KEY', 'OLLAMA_TOKEN']) {
			const ok = JSON.stringify([
				{
					id: 'x',
					label: 'X',
					provider: 'openai_compatible',
					model: 'm',
					endpoint: 'http://127.0.0.1:8000/v1/chat/completions',
					api_key_env: name,
					egress: 'local',
				},
			]);
			expect(agentModelCatalog({ DEDALO_AGENT_MODELS: ok })[0]?.api_key_env).toBe(name);
		}
	});

	test('openai_compatible requires an endpoint', () => {
		const catalog = JSON.stringify([
			{ id: 'o', label: 'O', provider: 'openai_compatible', model: 'm', egress: 'local' },
		]);
		expect(() => agentModelCatalog({ DEDALO_AGENT_MODELS: catalog })).toThrow(/endpoint/);
	});
});

describe('agent model catalog — egress is the ADDRESS, the label only tightens (Q5.4 / P2-8)', () => {
	const effective = (endpoint: string, egress: 'local' | 'external'): string | undefined =>
		agentModelCatalog({
			DEDALO_AGENT_MODELS: JSON.stringify([
				{ id: 'o', label: 'O', provider: 'openai_compatible', model: 'm', endpoint, egress },
			]),
		})[0]?.egress;

	test('a "local" label on an off-premises address is served external', () => {
		expect(effective('https://api.vendor.example/v1/chat/completions', 'local')).toBe('external');
		expect(effective('http://8.8.8.8:8000/v1', 'local')).toBe('external');
		// A DNS name proves nothing about where the packet goes: fail closed.
		expect(effective('http://gpu-box.lan:8000/v1', 'local')).toBe('external');
		// Shared carrier space (CGNAT / overlay VPNs) is not the institution's network.
		expect(effective('http://100.64.1.2:8000/v1', 'local')).toBe('external');
	});

	test('an on-premises address keeps its "local" label', () => {
		expect(effective('http://127.0.0.1:8000/v1', 'local')).toBe('local');
		expect(effective('http://[::1]:8000/v1', 'local')).toBe('local');
		expect(effective('http://192.168.1.20:8000/v1', 'local')).toBe('local');
		expect(effective('http://[fd12::7]:8000/v1', 'local')).toBe('local');
	});

	test('an "external" label is never loosened by a local address', () => {
		expect(effective('http://127.0.0.1:8000/v1', 'external')).toBe('external');
	});
});

describe('agent model catalog — implicit zero-config fallback', () => {
	test('unset catalog + ANTHROPIC_API_KEY ⇒ single implicit external Anthropic entry', () => {
		const models = agentModelCatalog({ ANTHROPIC_API_KEY: 'k', AGENT_MODEL: 'claude-opus-4-8' });
		expect(models.length).toBe(1);
		expect(models[0]?.id).toBe('default');
		expect(models[0]?.provider).toBe('anthropic');
		expect(models[0]?.egress).toBe('external');
	});

	test('unset catalog + no key ⇒ empty catalog (assistant disabled)', () => {
		expect(agentModelCatalog({})).toEqual([]);
	});
});

describe('agent model catalog — public projection is secret-free', () => {
	test('publicModelList never exposes endpoint/api_key_env/native model', () => {
		const withSecrets = JSON.stringify([
			{
				id: 'x',
				label: 'X',
				provider: 'openai_compatible',
				model: 'native-model-id',
				endpoint: 'http://10.20.30.40:8000/v1/chat/completions',
				api_key_env: 'MY_SECRET_KEY',
				egress: 'local',
			},
		]);
		const list = publicModelList({ DEDALO_AGENT_MODELS: withSecrets });
		expect(list.length).toBe(1);
		const serialized = JSON.stringify(list);
		expect(serialized).not.toContain('10.20.30.40');
		expect(serialized).not.toContain('MY_SECRET_KEY');
		expect(serialized).not.toContain('native-model-id');
		expect(list[0]).toEqual({ id: 'x', label: 'X', egress: 'local', vision: false, default: true });
	});

	test('the first entry is flagged default', () => {
		const list = publicModelList({ DEDALO_AGENT_MODELS: VALID_CATALOG });
		expect(list[0]?.default).toBe(true);
		expect(list[1]?.default).toBe(false);
	});
});

describe('agent model catalog — resolveProvider', () => {
	const savedEnv: Record<string, string | undefined> = {};

	beforeAll(() => {
		for (const key of ['ANTHROPIC_API_KEY', 'UNSET_TEST_API_KEY']) {
			savedEnv[key] = process.env[key];
		}
		process.env.ANTHROPIC_API_KEY = 'test-key-never-used';
		// assigning undefined coerces to the STRING 'undefined' — only delete truly unsets the key
		delete process.env.UNSET_TEST_API_KEY;
	});

	afterAll(() => {
		for (const [key, value] of Object.entries(savedEnv)) {
			if (value === undefined) delete process.env[key];
			else process.env[key] = value;
		}
	});

	test('empty catalog throws a clear operator error', () => {
		expect(() => resolveProvider(undefined, {})).toThrow(/No assistant models configured/);
	});

	test('unknown id throws with a hint to agent_models', () => {
		expect(() => resolveProvider('nope', { DEDALO_AGENT_MODELS: VALID_CATALOG })).toThrow(
			/Unknown model/,
		);
	});

	test('undefined id resolves the default (first) entry', () => {
		const { model, provider } = resolveProvider(undefined, {
			DEDALO_AGENT_MODELS: VALID_CATALOG,
		});
		expect(model.id).toBe('claude');
		expect(provider).toBeInstanceOf(AnthropicProvider);
	});

	test('an openai_compatible entry resolves to the compat provider', () => {
		const { model, provider } = resolveProvider('llama-local', {
			DEDALO_AGENT_MODELS: VALID_CATALOG,
		});
		expect(model.egress).toBe('local');
		expect(provider.name).toBe('openai_compatible');
	});

	test('an anthropic entry with an UNSET api_key_env fails closed at construction', () => {
		const catalog = JSON.stringify([
			{
				id: 'a',
				label: 'A',
				provider: 'anthropic',
				model: 'claude-opus-4-8',
				api_key_env: 'UNSET_TEST_API_KEY',
			},
		]);
		expect(() => resolveProvider('a', { DEDALO_AGENT_MODELS: catalog })).toThrow(
			/UNSET_TEST_API_KEY/,
		);
	});
});

describe('what the manual tells an administrator to paste', () => {
	const DOCS = join(import.meta.dir, '../../docs');
	const pages = readdirSync(DOCS, { recursive: true, encoding: 'utf8' })
		.filter((file) => file.endsWith('.md'))
		.map((file) => ({ file, text: readFileSync(join(DOCS, file), 'utf8') }));

	test('every printed DEDALO_AGENT_MODELS value is a catalog the engine accepts (RDA-1087)', () => {
		// one line, or the multi-line form the page shows only for reading
		const example = /^[ \t]*DEDALO_AGENT_MODELS=(\[\n(?:[ \t]+\{.*\n)+\]|\[.+)$/gm;
		const printed = pages.flatMap(({ file, text }) =>
			[...text.matchAll(example)].map((match) => ({ file, value: match[1] as string })),
		);
		expect(printed.length).toBeGreaterThanOrEqual(8);
		const refused = printed.filter(({ value }) => {
			const line = `DEDALO_AGENT_MODELS=${value.replaceAll('\n', '')}\n`;
			try {
				return agentModelCatalog(parseEnvFile(line)).length === 0;
			} catch (error) {
				if (error instanceof ModelCatalogError) return true;
				throw error;
			}
		});
		expect(refused).toEqual([]);
	});

	test('the page that calls itself complete has a row for every DEDALO_AGENT_* key (RDA-1152)', () => {
		const page = pages.find(({ file }) => file.endsWith('assistant/configuration.md'))?.text ?? '';
		const keys = Object.keys(CONFIG_CATALOG).filter((key) => key.startsWith('DEDALO_AGENT_'));
		expect(keys.length).toBeGreaterThan(5);
		expect(keys.filter((key) => !page.includes(`\n| \`${key}\` |`))).toEqual([]);
	});
});
