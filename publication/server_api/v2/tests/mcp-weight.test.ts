/**
 * RCY-276 — the MCP door serialises what the result budget charged, not ~4x more.
 *
 * A tool result is a JSON text inside a JSON-RPC message: the text was pretty-printed
 * (`JSON.stringify(data, null, 2)` — every array element on its own indented line), then the
 * SDK JSON-encoded that string again (every quote escaped). Measured: 10 rows with a
 * 100k-element relation array charged 4.0 MB and emitted 16 MB. The text is now compact and
 * the framing a tool result adds around its data (punctuation, the string's escapes) is
 * charged before the block is built (request-budget chargeSerialisedFraming).
 */
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { dbNames } from '../src/config';
import { __setTestDbExecute } from '../src/db/pool';
import type { DbRow } from '../src/db/types';
import { handleToolCall } from '../src/mcp/tools';
import {
	currentResultSpent,
	estimateResultBytes,
	withRequestBudget,
} from '../src/security/request-budget';
import { invalidateSchemaCache } from '../src/services/schema.service';

const DB = dbNames[0] as string;
const RELATION = JSON.stringify(Array.from({ length: 20_000 }, (_, i) => String(i + 1)));
// Quote-dense text: each `"` is 1 character read, 2 in the JSON text, 4 in the JSON-RPC message.
const QUOTED = '"'.repeat(5000);
let title = QUOTED;
const COLUMNS = ['section_id', 'title', 'rel'];
const rows = () =>
	Array.from({ length: 10 }, (_, i) => ({ section_id: i + 1, title, rel: RELATION }));

async function seam(_db: string, sql: string, params: unknown[]): Promise<DbRow[]> {
	if (sql.includes('INFORMATION_SCHEMA.COLUMNS')) {
		return params[0] === 'mcp_rel'
			? COLUMNS.map((name) => ({ COLUMN_NAME: name, DATA_TYPE: 'text' }))
			: [];
	}
	if (sql.includes('INFORMATION_SCHEMA')) return [];
	if (sql.includes('COUNT(*)')) return [{ total: 10 }];
	return rows();
}

beforeAll(() => __setTestDbExecute(seam));
afterAll(() => __setTestDbExecute(null));
afterEach(() => invalidateSchemaCache());

/** One tool call inside a request budget: what it charged and what the JSON-RPC result carries. */
async function measured(bytes = Number.MAX_SAFE_INTEGER) {
	return withRequestBudget(
		async () => {
			const result = await handleToolCall('search_records', {
				db: DB,
				table: 'mcp_rel',
				limit: 10,
			});
			const text = result.content[0]?.text ?? '';
			// What the SDK puts on the wire for the block: the text as a JSON string.
			return {
				text,
				charged: currentResultSpent()?.bytes ?? 0,
				serialised: Buffer.byteLength(JSON.stringify(text), 'utf8'),
			};
		},
		500,
		{ rows: 20_000, bytes },
	);
}

describe('RCY-276: the MCP result is charged at the size it is sent', () => {
	test('charged tracks the JSON-RPC text block it emits (was ~1/4 of it)', async () => {
		const { text, charged, serialised } = await measured();
		expect(text.slice(0, 80)).not.toStartWith('Error');
		// The same tolerance as every estimate (request-budget.ts): a little under, never a factor.
		expect(charged / serialised).toBeGreaterThan(0.95);
	});

	// RDA-460: weighed in UTF-16 units, the second encoding of non-ASCII data went uncharged.
	test.each(['Ελληνικά "λόγια"', '漢字"漢字"\n', '😀"'])(
		'non-ASCII data is charged as sent too: %s',
		async (sample) => {
			title = sample.repeat(3000);
			try {
				const { charged, serialised } = await measured();
				expect(charged / serialised).toBeGreaterThan(0.98);
				expect(charged / serialised).toBeLessThan(1.02);
			} finally {
				title = QUOTED;
			}
		},
	);

	test('the text is compact JSON — no indentation multiplying a relation array', async () => {
		const { text } = await measured();
		expect(text.includes('\n'), text.slice(0, 80)).toBe(false);
		expect((JSON.parse(text) as { data: unknown[] }).data).toHaveLength(10);
	});

	test('a result that fits as read but not as sent is refused with the size error, not emitted', async () => {
		// 10% over what is read: the rows fit; their JSON-RPC block (each quote x4, each array comma) does not.
		const { text } = await measured(Math.floor(1.1 * estimateResultBytes(rows())));
		expect(text.slice(0, 120)).toStartWith(
			'Error: This request would return more than one response may carry',
		);
	});
});
