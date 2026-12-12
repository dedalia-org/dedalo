/**
 * RCY-023 (owner ruling (c), 2026-12-12) — a JSON request carries no file it cannot
 * carry; a larger file takes the multipart door and is named by reference.
 *
 * The authenticated JSON body cap stays 8 MiB (D2, `SERVER_MAX_JSON_BODY_AUTH_BYTES`)
 * and the structural walk caps a request's strings at `SERVER_REQUEST_MAX_STRING_BYTES`.
 * Object identification (`dd_identify_api`, `options.image`) and the assistant
 * (`dd_mcp_api`, `options.images`) accept pictures inline only up to
 * `INLINE_IMAGE_MAX_BASE64_CHARS`; past it the request is refused TYPED,
 * `request.inline_file_too_large`, naming the multipart upload — never the string
 * budget's, the schema's or a bare body-too-large. A larger picture is uploaded
 * (multipart/form-data POST to the API path) and sent as `{key_dir, tmp_name}`.
 *
 * Legs:
 *  A. arithmetic over the tree: every handler's declared options-key budgets + the
 *     undeclared-remainder bag fit the CATALOG's JSON cap (read, not spelled).
 *  B. outcome: the largest inline request each handler accepts — worst-case
 *     multibyte history and question beside it — passes the body cap, the
 *     structural walk and the schema, and the handler's own parse accepts it.
 *  C. the real door (`handleRequest`): one char over, and at sizes the schema and
 *     the string budget would otherwise refuse first, the answer is the typed
 *     refusal naming multipart; at the ceiling it is not a request.* refusal.
 *  D. the multipart legs: a picture staged through the real upload door is read by
 *     reference — the same bytes, its type sniffed — for both handlers; another
 *     user's reference names nothing; a staged file over each handler's reference
 *     ceiling is refused.
 *
 * Mutants proven red (2026-12-12): see the commit message.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, rmSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { config } from '../../src/config/config.ts';
import {
	MAX_IMAGE_BASE64_CHARS,
	MAX_IMAGE_BYTES,
	readRequestImage,
} from '../../src/core/api/handlers/dd_identify_api.ts';
import {
	HISTORY_MAX_BYTES,
	IMAGES_MAX_TOTAL_BASE64_CHARS,
	parseAgentChatOptions,
	STAGED_IMAGE_MAX_BYTES,
} from '../../src/core/api/handlers/dd_mcp_api.ts';
import {
	assertInlineFilesFit,
	INLINE_IMAGE_MAX_BASE64_CHARS,
} from '../../src/core/api/inline_files.ts';
import {
	assertRequestStructure,
	requestStructureLimits,
} from '../../src/core/api/request_budget.ts';
import { rqoSchema } from '../../src/core/concepts/rqo.ts';
import { OPTIONS_KEY_BUDGETS, SCALAR_BOUNDS } from '../../src/core/concepts/scalar_bounds.ts';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';
import { ERROR_REGISTRY } from '../../src/core/errors/registry.ts';
import { stagingDir } from '../../src/core/media/ingest/add_file.ts';
import {
	createSession,
	destroySession,
	getSession,
	SESSION_COOKIE,
} from '../../src/core/security/session_store.ts';
import { handleRequest } from '../../src/server.ts';

const API_URL = 'http://localhost/dedalo/core/api/v1/json/';
const CTX = { requestId: 'api-json-image-budget', startedAt: 0 };
/** This file's own staging users (no other gate stages under them). */
const OWNER = 7311;
const STRANGER = 7312;
const KEY_DIR = 'assistant';

/** A real 1x1 PNG. */
const ONE_PX_PNG = Buffer.from(
	'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==',
	'base64',
);
/** A PNG of exactly `size` bytes (the real header, zero padding after IEND). */
function pngOfSize(size: number): Uint8Array {
	const bytes = new Uint8Array(size);
	bytes.set(ONE_PX_PNG);
	return bytes;
}

/** The catalog's authenticated JSON body cap (what the door enforces at the shipped default). */
const JSON_CAP = config.ops.apiJsonBodyAuthBytes;
const STRING_CAP = requestStructureLimits().maxStringBytes;

/** The handler files and the options keys each READS (`options.x`, `options?.x`, `options['x']`). */
function handlerKeysRead(): Map<string, Set<string>> {
	const dir = join(import.meta.dir, '../../src/core/api/handlers');
	const out = new Map<string, Set<string>>();
	for (const name of readdirSync(dir).filter((file) => file.endsWith('.ts'))) {
		const source = readFileSync(join(dir, name), 'utf8');
		const keys = new Set<string>();
		for (const match of source.matchAll(/options\??\.\s*([A-Za-z_][A-Za-z0-9_]*)/g)) {
			keys.add(match[1] as string);
		}
		for (const match of source.matchAll(/options\??\.?\[\s*'([A-Za-z_][A-Za-z0-9_]*)'\s*\]/g)) {
			keys.add(match[1] as string);
		}
		out.set(name, keys);
	}
	return out;
}

/** Worst-case multibyte text of `units` UTF-16 units (3 UTF-8 bytes each). */
const multibyte = (units: number): string => '€'.repeat(units);

/** The largest history the assistant accepts, in UTF-8 bytes on the wire. */
function largestHistory(): { role: string; text: string }[] {
	const entries = 64;
	const per = Math.floor(HISTORY_MAX_BYTES / entries);
	return Array.from({ length: entries }, (_, index) => ({
		role: index % 2 === 0 ? 'user' : 'assistant',
		text: multibyte(per),
	}));
}

function agentRqo(images: unknown): Record<string, unknown> {
	return {
		dd_api: 'dd_mcp_api',
		action: 'agent_chat',
		options: { question: multibyte(32_768), history: largestHistory(), images },
	};
}

function identifyRqo(image: unknown): Record<string, unknown> {
	return { dd_api: 'dd_identify_api', action: 'identify_by_image', options: { image } };
}

/** The refusal a call throws, or null. */
async function thrown(run: () => unknown): Promise<DedaloError | null> {
	try {
		await run();
		return null;
	} catch (error) {
		if (error instanceof DedaloError) return error;
		throw error;
	}
}

const tokens: string[] = [];
function sessionOf(userId: number): { cookie: string; csrf: string } {
	const token = createSession(userId, `api-json-image-${userId}`, userId === -1);
	tokens.push(token);
	const found = getSession(token);
	if (found === null) throw new Error('session not minted');
	return { cookie: `${SESSION_COOKIE}=${token}`, csrf: found.csrfToken };
}

async function postJson(body: string, userId = -1): Promise<{ status: number; error?: Wire }> {
	const s = sessionOf(userId);
	const response = await handleRequest(
		new Request(API_URL, {
			method: 'POST',
			headers: {
				'Content-Type': 'application/json',
				Cookie: s.cookie,
				'x-dedalo-csrf-token': s.csrf,
			},
			body,
		}),
		CTX,
	);
	const envelope = (await response.json()) as { error?: Wire };
	return {
		status: response.status,
		...(envelope.error === undefined ? {} : { error: envelope.error }),
	};
}
interface Wire {
	code?: string;
	message?: string;
	details?: Record<string, unknown>;
}

/** Stage `bytes` through the REAL multipart door as `userId`; the file_data it answers. */
async function upload(
	userId: number,
	bytes: Uint8Array,
	name: string,
): Promise<Record<string, unknown>> {
	const s = sessionOf(userId);
	const form = new FormData();
	form.set('key_dir', KEY_DIR);
	form.set('file_name', name);
	form.set('chunked', 'false');
	form.set('file_to_upload', new Blob([bytes as BlobPart], { type: 'image/png' }), name);
	const response = await handleRequest(
		new Request(API_URL, {
			method: 'POST',
			body: form,
			headers: { Cookie: s.cookie, 'x-dedalo-csrf-token': s.csrf },
		}),
		CTX,
	);
	expect(response.status, `upload ${name}`).toBe(200);
	const body = (await response.json()) as { file_data: Record<string, unknown> };
	return body.file_data;
}

const clearStaging = (): void => {
	for (const user of [OWNER, STRANGER]) {
		rmSync(dirname(stagingDir(user, KEY_DIR)), { recursive: true, force: true });
	}
};
beforeAll(clearStaging);
afterAll(() => {
	clearStaging();
	for (const token of tokens) destroySession(token);
});

describe('A. no handler declares more than one JSON request can carry', () => {
	test('every handler: its declared key budgets + the bag fit the catalog JSON cap', () => {
		const census = handlerKeysRead();
		expect(census.size, 'the handler census reached nothing').toBeGreaterThan(15);
		const over: string[] = [];
		let declaring = 0;
		for (const [name, keys] of census) {
			const declared = [...keys].filter((key) => Object.hasOwn(OPTIONS_KEY_BUDGETS, key));
			if (declared.length === 0) continue;
			declaring += 1;
			const total =
				declared.reduce((sum, key) => sum + (OPTIONS_KEY_BUDGETS[key]?.bytes ?? 0), 0) +
				SCALAR_BOUNDS.optionsBytes;
			if (total > JSON_CAP)
				over.push(`${name}: ${declared.join('+')} + bag = ${total} > ${JSON_CAP}`);
		}
		// floor: the two picture doors declare budgets
		expect(
			declaring,
			'no handler declares a key budget — the census is blind',
		).toBeGreaterThanOrEqual(2);
		expect(over).toEqual([]);
	});

	test('the inline ceiling is the handlers’ own, and the per-key budgets sit just above it', () => {
		expect(MAX_IMAGE_BASE64_CHARS).toBe(INLINE_IMAGE_MAX_BASE64_CHARS);
		expect(IMAGES_MAX_TOTAL_BASE64_CHARS).toBe(INLINE_IMAGE_MAX_BASE64_CHARS);
		expect(OPTIONS_KEY_BUDGETS.image?.bytes ?? 0).toBeGreaterThan(INLINE_IMAGE_MAX_BASE64_CHARS);
		expect(OPTIONS_KEY_BUDGETS.images?.bytes ?? 0).toBeGreaterThan(INLINE_IMAGE_MAX_BASE64_CHARS);
		expect(OPTIONS_KEY_BUDGETS.image?.bytes ?? Infinity).toBeLessThan(STRING_CAP);
		expect(OPTIONS_KEY_BUDGETS.images?.bytes ?? Infinity).toBeLessThan(STRING_CAP);
	});
});

describe('B. the largest accepted inline request passes every door', () => {
	const cases = {
		identify: identifyRqo('A'.repeat(MAX_IMAGE_BASE64_CHARS)),
		assistant: agentRqo([
			{ media_type: 'image/png', data_base64: 'A'.repeat(IMAGES_MAX_TOTAL_BASE64_CHARS) },
		]),
	};
	for (const [name, rqo] of Object.entries(cases)) {
		test(`${name}: under the body cap, the string budget and the schema`, () => {
			const body = JSON.stringify(rqo);
			expect(Buffer.byteLength(body), `${name} body`).toBeLessThanOrEqual(JSON_CAP);
			const parsed = JSON.parse(body) as unknown;
			expect(() => assertInlineFilesFit(parsed)).not.toThrow();
			expect(() => assertRequestStructure(parsed)).not.toThrow();
			expect(rqoSchema.safeParse(parsed).success, `${name} schema`).toBe(true);
		});
	}

	test('assistant: the handler’s own parse accepts it', async () => {
		const options = (cases.assistant.options ?? {}) as Record<string, unknown>;
		const parsed = await parseAgentChatOptions(options, OWNER);
		expect(parsed.ok).toBe(true);
	});

	test('one char over: the door and the handler both refuse TYPED, naming multipart', async () => {
		const overIdentify = identifyRqo('A'.repeat(MAX_IMAGE_BASE64_CHARS + 1));
		const overAgent = agentRqo([
			{ media_type: 'image/png', data_base64: 'A'.repeat(IMAGES_MAX_TOTAL_BASE64_CHARS - 10) },
			{ media_type: 'image/png', data_base64: 'A'.repeat(11) },
		]);
		for (const rqo of [overIdentify, overAgent]) {
			const error = await thrown(() => assertInlineFilesFit(rqo));
			expect(error?.code).toBe('request.inline_file_too_large');
			expect(error?.publicMessage ?? '').toContain('multipart');
		}
		const handler = await thrown(() =>
			parseAgentChatOptions((overAgent.options ?? {}) as Record<string, unknown>, OWNER),
		);
		expect(handler?.code).toBe('request.inline_file_too_large');
		const image = await readRequestImage({ image: 'A'.repeat(MAX_IMAGE_BASE64_CHARS + 1) }, OWNER);
		expect(image.ok).toBe(false);
		expect((image as { code: string }).code).toBe('request.inline_file_too_large');
	});
});

describe('C. the real door answers the typed refusal, never a generic one', () => {
	// 3.5M: the schema’s per-key budget would refuse it first (request.invalid_rqo);
	// 4.5M: the string budget would (request.budget_exceeded); both fit 8 MiB.
	const sizes = [MAX_IMAGE_BASE64_CHARS + 1, 3_500_000, 4_500_000];
	for (const size of sizes) {
		test(`an inline image of ${size} chars → request.inline_file_too_large (identify + assistant)`, async () => {
			for (const rqo of [
				identifyRqo('A'.repeat(size)),
				{
					dd_api: 'dd_mcp_api',
					action: 'agent_chat',
					options: {
						question: 'q',
						images: [{ media_type: 'image/png', data_base64: 'A'.repeat(size) }],
					},
				},
			]) {
				const body = JSON.stringify(rqo);
				expect(Buffer.byteLength(body)).toBeLessThan(JSON_CAP);
				const answer = await postJson(body);
				expect(answer.status).toBe(400);
				expect(answer.error?.code).toBe('request.inline_file_too_large');
				expect(answer.error?.details?.max_bytes).toBe(
					Math.floor((INLINE_IMAGE_MAX_BASE64_CHARS / 4) * 3),
				);
			}
		});
	}

	test('at the ceiling the request crosses the doors (any answer but a request.* refusal)', async () => {
		const answer = await postJson(JSON.stringify(identifyRqo('A'.repeat(MAX_IMAGE_BASE64_CHARS))));
		expect(answer.error?.code ?? 'ok').not.toMatch(/^request\./);
	});

	test('past the body cap the refusal is body_too_large, and its registered text names multipart', async () => {
		expect(ERROR_REGISTRY['request.body_too_large'].message).toContain('multipart');
		expect(ERROR_REGISTRY['request.inline_file_too_large'].message).toContain('multipart');
		const answer = await postJson(JSON.stringify(identifyRqo('A'.repeat(JSON_CAP + 1))));
		expect(answer.error?.code).toBe('request.body_too_large');
	});
});

describe('D. the multipart door: a picture by reference', () => {
	test('identify: image_ref reads the caller’s own staged bytes; a stranger’s ref names nothing', async () => {
		const staged = await upload(OWNER, ONE_PX_PNG, 'coin.png');
		const ref = { key_dir: staged.key_dir, tmp_name: staged.tmp_name };
		const image = await readRequestImage({ image_ref: ref }, OWNER);
		expect(image.ok).toBe(true);
		expect(Buffer.from((image as { bytes: Uint8Array }).bytes).equals(ONE_PX_PNG)).toBe(true);
		expect((image as { kind: string }).kind).toBe('png');
		const stranger = await readRequestImage({ image_ref: ref }, STRANGER);
		expect(stranger.ok).toBe(false);
		expect((stranger as { code: string }).code).toBe('identify.missing_image');
		for (const bad of [
			{ key_dir: '..', tmp_name: staged.tmp_name },
			{ key_dir: KEY_DIR, tmp_name: '../x' },
			'x',
		]) {
			const refused = await readRequestImage({ image_ref: bad }, OWNER);
			expect((refused as { code: string }).code, JSON.stringify(bad)).toBe(
				'identify.missing_image',
			);
		}
	});

	test('assistant: a {key_dir, tmp_name} attachment becomes the sniffed image; a stranger’s does not', async () => {
		const staged = await upload(OWNER, ONE_PX_PNG, 'shard.png');
		const ref = { key_dir: staged.key_dir, tmp_name: staged.tmp_name };
		const parsed = await parseAgentChatOptions({ question: 'what is this?', images: [ref] }, OWNER);
		expect(parsed.ok).toBe(true);
		const images = (parsed as { value: { images?: { media_type: string; data_base64: string }[] } })
			.value.images;
		expect(images?.[0]?.media_type).toBe('image/png');
		expect(images?.[0]?.data_base64).toBe(ONE_PX_PNG.toString('base64'));
		const stranger = await parseAgentChatOptions({ question: 'q', images: [ref] }, STRANGER);
		expect(stranger.ok).toBe(false);
	});

	test('a staged file over each handler’s reference ceiling is refused; AT it, read', async () => {
		const atAgent = await upload(OWNER, pngOfSize(STAGED_IMAGE_MAX_BYTES), 'at_agent.png');
		const overAgent = await upload(OWNER, pngOfSize(STAGED_IMAGE_MAX_BYTES + 1), 'over_agent.png');
		const refOf = (data: Record<string, unknown>) => ({
			key_dir: data.key_dir,
			tmp_name: data.tmp_name,
		});
		expect(
			(await parseAgentChatOptions({ question: 'q', images: [refOf(atAgent)] }, OWNER)).ok,
		).toBe(true);
		expect(
			(await parseAgentChatOptions({ question: 'q', images: [refOf(overAgent)] }, OWNER)).ok,
		).toBe(false);

		const atIdentify = await upload(OWNER, pngOfSize(MAX_IMAGE_BYTES), 'at_identify.png');
		const overIdentify = await upload(OWNER, pngOfSize(MAX_IMAGE_BYTES + 1), 'over_identify.png');
		expect((await readRequestImage({ image_ref: refOf(atIdentify) }, OWNER)).ok).toBe(true);
		const refused = await readRequestImage({ image_ref: refOf(overIdentify) }, OWNER);
		expect((refused as { code: string }).code).toBe('identify.image_too_large');
	});
});
