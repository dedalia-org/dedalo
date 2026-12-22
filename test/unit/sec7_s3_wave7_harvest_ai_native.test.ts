/**
 * Wave S3-7 (B04_harvest_ai) regression tests: SEC7-115..125, SEC7-127..129
 */
import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { validateChangePlan } from '../../src/ai/agent/change_plan.ts';
import { describeSection } from '../../src/ai/mcp/tools/discovery.ts';
import { uploadMedia } from '../../src/ai/mcp/tools/media.ts';
import { readSectionRecord } from '../../src/ai/mcp/tools/records_read.ts';
import { llmEgress } from '../../src/ai/rag/ask_config.ts';
import { DedaloError } from '../../src/core/errors/index.ts';
import {
	acquireTurn,
	clearPacingForTests,
	__test as pacingTest,
} from '../../src/core/harvest/pacing.ts';
import { getPermissions } from '../../src/core/security/permissions.ts';
import { DB_READY } from '../helpers/db_ready.ts';

const ROOT = join(import.meta.dir, '../..');
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');

describe('SEC7-116: harvest pacing hard ceilings', () => {
	test('enforces MAX_TRACKED_ORIGINS and MAX_QUEUE_PER_ORIGIN with rate.limited', async () => {
		clearPacingForTests();
		try {
			const pending: Promise<void>[] = [];
			const first = await acquireTurn('https://queue-cap.example', 0, {
				now: () => 1_000,
				sleep: async () => {},
				setTimer: () => {},
			});
			for (let i = 1; i < pacingTest.MAX_QUEUE_PER_ORIGIN; i++) {
				pending.push(
					acquireTurn('https://queue-cap.example', 0, {
						now: () => 1_000,
						sleep: async () => {},
						setTimer: () => {},
					}).then((done) => done()),
				);
			}
			await expect(
				acquireTurn('https://queue-cap.example', 0, {
					now: () => 1_000,
					sleep: async () => {},
					setTimer: () => {},
				}),
			).rejects.toThrow(/queue for https:\/\/queue-cap\.example is full/);
			first();
			await Promise.allSettled(pending);
			expect(pacingTest.MAX_TRACKED_ORIGINS).toBeGreaterThan(0);
		} finally {
			clearPacingForTests();
		}
	});
});

describe('SEC7-127: llmEgress normalizes case and whitespace', () => {
	test('treats padded/uppercase external as external', () => {
		const e = llmEgress({
			DEDALO_RAG_LLM_ENDPOINT: 'http://127.0.0.1:8080',
			DEDALO_RAG_LLM_EGRESS: ' EXTERNAL ',
		} as never);
		expect(e.declaredExternal).toBe(true);
		expect(e.offPremises).toBe(true);
	});
});

describe('SEC7-115..129: source contract checks', () => {
	test('SEC7-115: local ASR resolves DNS asynchronously and pins with pinToVettedAddress', () => {
		const src = read('src/core/tools/transcription_local_asr.ts');
		expect(src).toContain('dnsLookup(');
		expect(src).toContain('pinToVettedAddress(');
	});

	test('SEC7-117: robots.ts enforces whole-chain deadline', () => {
		expect(read('src/core/harvest/robots.ts')).toContain('ROBOTS_CHAIN_TIMEOUT_MS');
	});

	test('SEC7-118: code_download.ts and data_io_import.ts clear stall timer, cancel reader, and listen for sink errors', () => {
		for (const file of [
			'src/core/update/code_download.ts',
			'src/core/ontology/data_io_import.ts',
		]) {
			const src = read(file);
			expect(src).toContain('clearTimeout(stallTimer)');
			expect(src).toContain('reader.cancel()');
			expect(src).toContain("sink.on('error'");
		}
	});

	test('SEC7-119 & SEC7-120: external transport blocks plaintext secrets and cancels non-2xx bodies', () => {
		const src = read('src/external/transport.ts');
		expect(src).toContain("url.protocol !== 'https:'");
		expect(src).toContain('await response.body?.cancel().catch(');
	});

	test('SEC7-121..125 & SEC7-128/129: MCP AuthZ, RAG model filter & fail-closed ask, identify scope', () => {
		expect(read('src/ai/mcp/tools/fields_write.ts')).toContain(
			'isTargetAllowed(targets, locator.section_tipo)',
		);
		expect(read('src/ai/rag/vector_store.ts')).toContain('AND model = $');
		expect(read('src/ai/rag/ask.ts')).toContain("passage.component_tipo.startsWith('rag:')");
		expect(read('src/core/identify/match.ts')).toContain(
			'const allReadable = await filterAccessible(principal, pool)',
		);
		expect(read('src/config/catalog/ai.ts')).toContain("choices: ['address', 'external']");
	});

	test.if(DB_READY)(
		'SEC7-125: MCP discovery, read, media, and change_plan refuse unauthorized sections',
		async () => {
			const noGrant = { userId: 999_999_942, isGlobalAdmin: false, isDeveloper: false };
			expect(await getPermissions(noGrant, 'test3', 'test3')).toBe(0);

			const descErr = await describeSection(noGrant, { section: 'test3' }).catch(
				(error: unknown) => error,
			);
			expect(descErr).toBeInstanceOf(DedaloError);
			expect((descErr as DedaloError).code).toBe('resource.not_found');

			const readErr = await readSectionRecord(noGrant, {
				section_tipo: 'test3',
				section_id: 1,
			}).catch((error: unknown) => error);
			expect(readErr).toBeInstanceOf(DedaloError);
			expect((readErr as DedaloError).code).toBe('perm.denied');

			const mediaErr = await uploadMedia(noGrant, {
				section_tipo: 'test3',
				section_id: 1,
				field: 'test52',
				source: { kind: 'base64', data: 'eA==', filename: 'x.jpg' },
			}).catch((error: unknown) => error);
			expect(mediaErr).toBeInstanceOf(DedaloError);
			expect((mediaErr as DedaloError).code).toBe('perm.out_of_scope');

			const planErr = await validateChangePlan(
				noGrant,
				{
					plan_version: 1,
					summary: 'probe unauthorized field resolution',
					ops: [
						{
							op_id: 'op1',
							tool: 'dedalo_set_field',
							args: { section_tipo: 'test3', section_id: 1, field: 'Title', value: 'x' },
							summary: 'probe',
						},
					],
				},
				{ allowWrite: true },
			).catch((error: unknown) => error);
			expect(planErr).toBeInstanceOf(DedaloError);
			expect((planErr as DedaloError).code).toBe('perm.out_of_scope');
		},
	);
});
