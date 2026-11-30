/**
 * Gate (RCX-031): the RAG chunker emits NO chunk over max_tokens, whatever the
 * script or punctuation of the text, and the generative `ask` never sends a
 * passage over its budget whole.
 *
 * Before: sentences split only on a terminator FOLLOWED by whitespace, and the
 * oversize fallback re-split on the same sentences — a CJK paragraph or an
 * unpunctuated OCR/ASR transcription came out as ONE chunk of any size (70k
 * tokens measured), sent whole to the model by fitTokenBudget. Orphan
 * absorption could also push a full chunk past the bound.
 *
 * Pure: no embedder (structural), no DB.
 */

import { describe, expect, test } from 'bun:test';
import { CHUNK_TOKENS_CEILING } from '../../src/ai/bounds.ts';
import { fitTokenBudget } from '../../src/ai/rag/ask.ts';
import { chunk, estimateTokens, packSegments, splitSentences } from '../../src/ai/rag/chunker.ts';
import type { RagPassageHit } from '../../src/ai/rag/retrieval.ts';

const MAX = 450;

const ADVERSARIAL: Record<string, string> = {
	cjk_paragraph: '这是一枚古代钱币的详细描述。'.repeat(20_000),
	japanese_no_terminator: 'これは古い硬貨の説明です'.repeat(8_000),
	unpunctuated_words: Array.from({ length: 50_000 }, (_, i) => `word${i % 97}`).join(' '),
	one_run_no_whitespace: 'x'.repeat(300_000),
	mixed_lines: `${'línea sin punto '.repeat(3_000)}\n\n${'。'.repeat(5_000)}\n${'a.b'.repeat(40_000)}`,
	headed: `[h1] Título\n${'ocr text without stops '.repeat(10_000)}\n[h2] Sub\n${'口'.repeat(90_000)}`,
};

describe('every emitted chunk is at most max_tokens', () => {
	for (const [name, text] of Object.entries(ADVERSARIAL)) {
		test(name, () => {
			const chunks = chunk(text, { maxTokens: MAX, minTokens: 40, strategy: 'structural' });
			expect(chunks.length).toBeGreaterThan(1);
			const worst = Math.max(...chunks.map((c) => c.tokenCount));
			expect(worst).toBeLessThanOrEqual(MAX);
			for (const c of chunks) expect(estimateTokens(c.text)).toBe(c.tokenCount);
		});
	}

	test('nothing is lost: the chunks carry every non-space code point', () => {
		const text = ADVERSARIAL.cjk_paragraph as string;
		const chunks = chunk(text, { maxTokens: MAX, minTokens: 40, strategy: 'structural' });
		const kept = chunks.map((c) => c.text.replace(/\s+/gu, '')).join('');
		expect(kept).toBe(text.replace(/\s+/gu, ''));
	});

	test('a configured size past the ceiling (ontology or catalog) is clamped', () => {
		const chunks = chunk(ADVERSARIAL.one_run_no_whitespace as string, {
			maxTokens: 1e12,
			strategy: 'structural',
		});
		expect(Math.max(...chunks.map((c) => c.tokenCount))).toBeLessThanOrEqual(CHUNK_TOKENS_CEILING);
		const tiny = chunk('abc def ghi '.repeat(100), { maxTokens: 0, strategy: 'structural' });
		expect(tiny.length).toBeGreaterThan(0);
	});

	test('orphan absorption never merges past max_tokens (the bound wins over the floor)', () => {
		const full = 'a'.repeat(MAX * 4); // exactly MAX tokens
		const orphan = 'b'.repeat(120); // 30 tokens, under the 40 floor
		const packed = packSegments([full, orphan], MAX, 40);
		expect(packed.length).toBe(2);
		for (const piece of packed) expect(estimateTokens(piece)).toBeLessThanOrEqual(MAX);
		// …while an orphan that fits is still absorbed.
		expect(packSegments(['a'.repeat(400), orphan], MAX, 40).length).toBe(1);
	});

	test('packing measures the JOINED chunk: many short CJK sentences summing to exactly max', () => {
		// 8 no-space chars: estimate 2 each; 225 of them sum to MAX (450) — joined
		// with newlines they estimate ~2.25 per sentence, well past the bound.
		const sentences = Array.from({ length: MAX / 2 }, (_, i) => `漢字漢字漢字${String(i % 10)}。`);
		for (const sentence of sentences) expect(estimateTokens(sentence)).toBe(2);
		expect(sentences.reduce((sum, s) => sum + estimateTokens(s), 0)).toBe(MAX);
		const packed = packSegments(sentences, MAX, 40);
		expect(packed.length).toBeGreaterThan(1);
		for (const piece of packed) expect(estimateTokens(piece)).toBeLessThanOrEqual(MAX);
		expect(packed.join('\n')).toBe(sentences.join('\n')); // nothing lost or reordered
	});

	test('CJK terminators end a sentence without following whitespace', () => {
		expect(splitSentences('一。二！三？四')).toEqual(['一。', '二！', '三？', '四']);
		expect(splitSentences('3.14 is pi. Next')).toEqual(['3.14 is pi.', 'Next']);
	});
});

describe('fitTokenBudget never sends a passage over the budget whole', () => {
	test('an oversize TOP passage (stored before the bound) is cut to the budget', () => {
		const passage = { snippet: '钱'.repeat(280_000) } as unknown as RagPassageHit;
		const kept = fitTokenBudget([passage, passage], 'system', 'q', 12_000);
		expect(kept.length).toBe(1);
		expect(estimateTokens(kept[0]?.snippet ?? '')).toBeLessThanOrEqual(12_000);
		expect((kept[0]?.snippet ?? '').length).toBeGreaterThan(0);
	});
});
