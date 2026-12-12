/**
 * CHILD OUTPUT CAP — a media helper's answer is bounded by BYTES at the one
 * spawn door (RCY-019, owner ruling E2; RCX-092 rides the same door).
 *
 * The defect: `engine/spawn.ts readAll` appended every chunk of stdout AND stderr
 * with no limit. ffprobe `-show_streams` on an upload whose track carries a
 * control-character tag writes six bytes per byte stored, so one ~300 MB AV
 * upload buffered a 1.9 G-char string and peaked the engine at ~6 GB RSS.
 *
 * What this file measures (outcomes, not spellings):
 *   A. a 'full' capture past its cap KILLS the child and throws `media.too_large`
 *      — the run ends long before the child's 200 MB is written, and the process
 *      heap does not grow with it;
 *   B. under the cap the answer comes back whole and the run is ok;
 *   C. a 'tail' capture (producers) keeps only `STREAM_TAIL_CHARS` of a long
 *      stdout and kills nothing; stderr is ALWAYS a tail;
 *   D. a real probe of an mp4 whose track carries a 120 KiB control-character
 *      handler_name answers in a few hundred bytes: the probe asks ffprobe for the
 *      named entries only, so a tag's size never reaches the engine;
 *   E. pdftotext's text goes through the same door under `DEDALO_PDF_TEXT_MAX_BYTES`.
 *
 * Mutation checks recorded at landing: (A) the overflow `throw` dropped → A red
 * (the run returns ok with a truncated answer); (D) `-show_entries` swapped back
 * to `-show_streams` → D red (answer > 700 KiB). The tag rides ONE ffmpeg argv element, and Linux caps a
 * single exec argument at MAX_ARG_STRLEN (128 KiB): 200 KiB was E2BIG in the CI
 * image (macOS has no per-argument cap), so the tag stays under it.
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deflateSync } from 'node:zlib';
import { config } from '../../src/config/config.ts';
import { DedaloError } from '../../src/core/errors/dedalo_error.ts';
import { probeFormat, probeStreams } from '../../src/core/media/engine/ffmpeg.ts';
import { extractText } from '../../src/core/media/engine/pdf.ts';
import { runBinary, STREAM_TAIL_CHARS } from '../../src/core/media/engine/spawn.ts';

const BUN = process.execPath;
/** A child that writes `bytes` to the named stream, in 64 KiB writes, then exits 0. */
function writerArgv(stream: 'stdout' | 'stderr', bytes: number): string[] {
	return [
		BUN,
		'-e',
		`const c=Buffer.alloc(65536,120);let n=${bytes};const w=(f)=>{while(n>0){const k=Math.min(n,c.length);n-=k;if(!process.${stream}.write(c.subarray(0,k))){process.${stream}.once('drain',()=>w(f));return}}f()};w(()=>process.exit(0))`,
	];
}

describe('A/B — a full capture is capped at the spawn door', () => {
	test('A: past the cap the child is killed and the run throws media.too_large', async () => {
		const before = process.memoryUsage().rss;
		const started = Date.now();
		let caught: unknown = null;
		try {
			await runBinary(writerArgv('stdout', 200 * 1024 * 1024), {
				nice: false,
				maxStdoutBytes: 1024 * 1024,
			});
		} catch (error) {
			caught = error;
		}
		expect(caught).toBeInstanceOf(DedaloError);
		expect((caught as DedaloError).code).toBe('media.too_large');
		// The public sentence names no path.
		expect((caught as DedaloError).publicMessage ?? '').not.toContain('/');
		// Killed at the first MiB, not after 200 MiB were piped through the engine.
		const grew = process.memoryUsage().rss - before;
		expect(grew).toBeLessThan(96 * 1024 * 1024);
		expect(Date.now() - started).toBeLessThan(20_000);
	});

	test('A: the default cap is config.media.childOutputMaxBytes', async () => {
		const cap = config.media.childOutputMaxBytes;
		expect(cap).toBe(4 * 1024 * 1024);
		await expect(runBinary(writerArgv('stdout', cap + 1), { nice: false })).rejects.toMatchObject({
			code: 'media.too_large',
		});
	});

	test('B: an answer under the cap comes back whole and ok', async () => {
		const result = await runBinary(writerArgv('stdout', 512 * 1024), {
			nice: false,
			maxStdoutBytes: 1024 * 1024,
		});
		expect(result.ok).toBe(true);
		expect(result.stdout.length).toBe(512 * 1024);
	});
});

describe('C — producer stdout and every stderr are tails, never kills', () => {
	test("C: 'tail' stdout keeps the last STREAM_TAIL_CHARS of a long answer", async () => {
		const result = await runBinary(writerArgv('stdout', 20 * 1024 * 1024), {
			nice: false,
			stdoutCapture: 'tail',
		});
		expect(result.ok).toBe(true);
		expect(result.stdout.length).toBe(STREAM_TAIL_CHARS);
	});

	test('C: an onStdout stream is a tail too, and every chunk still reaches the callback', async () => {
		let seen = 0;
		const result = await runBinary(writerArgv('stdout', 8 * 1024 * 1024), {
			nice: false,
			onStdout: (chunk) => {
				seen += chunk.length;
			},
		});
		expect(result.ok).toBe(true);
		expect(seen).toBe(8 * 1024 * 1024);
		expect(result.stdout.length).toBe(STREAM_TAIL_CHARS);
	});

	test('C: stderr is a tail whatever its size', async () => {
		const result = await runBinary(writerArgv('stderr', 20 * 1024 * 1024), { nice: false });
		expect(result.ok).toBe(true);
		expect(result.stderr.length).toBe(STREAM_TAIL_CHARS);
	});
});

const HAVE_FFMPEG =
	existsSync(config.media.binaries.ffmpeg) && existsSync(config.media.binaries.ffprobe);

describe('D — a probe asks for named entries only', () => {
	test.if(HAVE_FFMPEG)(
		'D: a 120 KiB control-character tag never reaches the probe answer',
		async () => {
			const dir = mkdtempSync(join(tmpdir(), 'dd_probe_cap_'));
			try {
				const clip = join(dir, 'tagged.mp4');
				const tag = '\u0001'.repeat(120 * 1024); // < MAX_ARG_STRLEN (128 KiB) on Linux
				const run = Bun.spawnSync([
					config.media.binaries.ffmpeg,
					'-loglevel',
					'error',
					'-f',
					'lavfi',
					'-i',
					'testsrc=size=64x48:rate=5',
					'-t',
					'1',
					'-metadata:s:v:0',
					`handler_name=${tag}`,
					'-metadata',
					`comment=${tag}`,
					'-y',
					clip,
				]);
				expect(run.exitCode).toBe(0);
				const streams = await probeStreams(clip);
				expect(streams?.streams?.[0]?.codec_type).toBe('video');
				expect(streams?.streams?.[0]?.r_frame_rate).toBe('5/1');
				expect(JSON.stringify(streams).length).toBeLessThan(8192);
				const format = (await probeFormat(clip)) as { format?: { duration?: string } } | null;
				expect(Number(format?.format?.duration)).toBeGreaterThan(0);
				expect(JSON.stringify(format).length).toBeLessThan(8192);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		},
		30_000,
	);
});

/**
 * The RCX-092 shape: `pages` page objects that all reference ONE flate-compressed
 * content stream of 380 lines × 300 glyphs — a ~150 KB file whose text is
 * `pages` × ~58 KB.
 */
function expandingPdf(pages: number): Uint8Array {
	const run = Array.from({ length: 380 }, () => `(${'X'.repeat(300)}) Tj 0 -2 Td`).join(' ');
	const stream = deflateSync(Buffer.from(`BT /F1 6 Tf 10 780 Td ${run} ET`));
	const objects: Buffer[] = [
		Buffer.from('<< /Type /Catalog /Pages 2 0 R >>'),
		Buffer.from(
			`<< /Type /Pages /Kids [${Array.from({ length: pages }, (_, i) => `${5 + i} 0 R`).join(' ')}] /Count ${pages} >>`,
		),
		Buffer.from('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>'),
		Buffer.concat([
			Buffer.from(`<< /Length ${stream.length} /Filter /FlateDecode >>\nstream\n`),
			stream,
			Buffer.from('\nendstream'),
		]),
	];
	for (let i = 0; i < pages; i++) {
		objects.push(
			Buffer.from(
				'<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] /Contents 4 0 R /Resources << /Font << /F1 3 0 R >> >> >>',
			),
		);
	}
	const parts: Buffer[] = [Buffer.from('%PDF-1.4\n')];
	const offsets: number[] = [];
	let length = parts[0]?.length ?? 0;
	objects.forEach((body, i) => {
		offsets.push(length);
		const chunk = Buffer.concat([Buffer.from(`${i + 1} 0 obj\n`), body, Buffer.from('\nendobj\n')]);
		parts.push(chunk);
		length += chunk.length;
	});
	const xref = [
		`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`,
		...offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`),
		`trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${length}\n%%EOF\n`,
	].join('');
	parts.push(Buffer.from(xref));
	return Buffer.concat(parts);
}

const HAVE_PDFTOTEXT = existsSync(config.media.binaries.pdftotext);

describe("E — a PDF's text is capped at DEDALO_PDF_TEXT_MAX_BYTES", () => {
	test.if(HAVE_PDFTOTEXT)(
		'E: a small PDF expanding past the cap is refused media.too_large, nothing returned',
		async () => {
			expect(config.media.pdfTextMaxBytes).toBe(32 * 1024 * 1024);
			const dir = mkdtempSync(join(tmpdir(), 'dd_pdf_cap_'));
			try {
				const pdf = join(dir, 'bomb.pdf');
				const bytes = expandingPdf(1200); // ~70 MB of text from ~150 KB
				expect(bytes.length).toBeLessThan(512 * 1024);
				writeFileSync(pdf, bytes);
				await expect(extractText(pdf, { method: 'text' })).rejects.toMatchObject({
					code: 'media.too_large',
				});
				// Control: the same shape under the cap extracts whole.
				const small = join(dir, 'small.pdf');
				writeFileSync(small, expandingPdf(3));
				const text = await extractText(small, { method: 'text', keepPageBreaks: true });
				expect(text.split('\f').filter((page) => page.includes('XXXX')).length).toBe(3);
			} finally {
				rmSync(dir, { recursive: true, force: true });
			}
		},
		60_000,
	);
});
