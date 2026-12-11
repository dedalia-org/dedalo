/**
 * RCX-054 — a `.env` line with an inline `# comment` is REFUSED by the one
 * parser (src/config/env.ts parseEnvFile), never read with the tail kept.
 *
 * The readers of the same file disagree on such a line (compose strips the
 * tail, systemd's EnvironmentFile= and the deploy shell readers keep it), and
 * the engine kept it: `TRUSTED_PROXY_HOPS=2   # note` was NaN → the default 1.
 * The refusal is the one grammar they all agree on.
 *
 * Legs:
 *  (a) runtime: every ambiguous spelling throws EnvFileSyntaxError naming the
 *      line + key and NOT the value; every unambiguous one parses as written.
 *  (b) docs: every ```dotenv / ```env block under docs/ and engineering/
 *      parses through parseEnvFile, and no fenced line that reads as a `.env`
 *      line of a catalog key (`KEY=<one word>   # …`) carries an inline comment
 *      — the docs are what operators paste.
 */
import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { CONFIG_CATALOG } from '../../src/config/catalog/index.ts';
import { EnvFileSyntaxError, parseEnvFile, projectRoot } from '../../src/config/env.ts';

function refusal(content: string): EnvFileSyntaxError | undefined {
	try {
		parseEnvFile(content);
		return undefined;
	} catch (error) {
		if (error instanceof EnvFileSyntaxError) return error;
		throw error;
	}
}

describe('RCX-054 (a) parseEnvFile refuses an inline comment', () => {
	const ambiguous: readonly string[] = [
		'TRUSTED_PROXY_HOPS=2             # count of proxies',
		'DB_POOL_MAX=40 # budget',
		'DEDALO_MEDIA_ACCESS_MODE=private\t# tab before the hash',
		'SESSION_TTL_SECONDS=7200 #2h',
		'DB_PASSWORD="s3cret" # quoted, then a comment',
		"DB_PASSWORD='s3cret' # single-quoted, then a comment",
		'DB_PASSWORD="unterminated',
		"DB_PASSWORD='",
		// RCY-409: an EMPTY value followed by a comment — the trimmed value is `# note`,
		// which used to parse as the VALUE `# note` (a key "set" to its own comment).
		'DEDALO_AGENT_WRITE_SECTIONS= # nothing yet',
		'DEDALO_AGENT_WRITE_SECTIONS=\t#x',
	];
	for (const line of ambiguous) {
		test(`refused: ${line}`, () => {
			const error = refusal(`# header\n\n${line}\n`);
			expect(error).toBeInstanceOf(EnvFileSyntaxError);
			expect(error?.line).toBe(3);
			expect(error?.key).toBe(line.slice(0, line.indexOf('=')));
			// the value may be a secret: the message never carries it
			expect(error?.message).not.toContain('s3cret');
			expect(error?.message).not.toContain('7200');
		});
	}

	const unambiguous: ReadonlyArray<readonly [string, string]> = [
		['URL=https://example.org/a#fragment', 'https://example.org/a#fragment'],
		['A=a#b', 'a#b'],
		['A="value # with hash"', 'value # with hash'],
		["A='value # with hash'", 'value # with hash'],
		['A="say \\"hi\\""', 'say "hi"'],
		['A=', ''],
		['A=""', ''],
		['A=two words', 'two words'],
	];
	test('RCY-199: a malformed key name is never echoed (the line may be a pasted secret)', () => {
		for (const line of ['p@ss w0rd-s3cret=x # c', 'MY KEY s3cret=1 # c', '$(echo s3cret)=1 # c']) {
			const error = refusal(`${line}\n`);
			expect(error).toBeInstanceOf(EnvFileSyntaxError);
			expect(error?.key).toBe('a malformed key name');
			expect(error?.message).not.toContain('s3cret');
		}
		// a well-formed key is still named, so the operator can find the line
		expect(refusal('GOOD_KEY=1 # c\n')?.key).toBe('GOOD_KEY');
	});

	for (const [line, expected] of unambiguous) {
		test(`parsed as written: ${line}`, () => {
			expect(parseEnvFile(`${line}\n# a comment line\n`).A ?? parseEnvFile(line).URL).toBe(
				expected,
			);
		});
	}
});

/** Every markdown file under a docs root. */
function markdownFiles(root: string): string[] {
	const out: string[] = [];
	for (const name of readdirSync(root)) {
		const path = join(root, name);
		if (statSync(path).isDirectory()) out.push(...markdownFiles(path));
		else if (name.endsWith('.md')) out.push(path);
	}
	return out;
}

interface FencedBlock {
	readonly file: string;
	readonly lang: string;
	readonly startLine: number;
	readonly lines: readonly string[];
}

function fencedBlocks(file: string): FencedBlock[] {
	const blocks: FencedBlock[] = [];
	const lines = readFileSync(file, 'utf-8').split('\n');
	let open: { lang: string; startLine: number; lines: string[] } | undefined;
	for (let index = 0; index < lines.length; index++) {
		const line = lines[index] as string;
		const fence = /^\s*```(\S*)/.exec(line);
		if (fence !== null) {
			if (open === undefined) open = { lang: fence[1] ?? '', startLine: index + 1, lines: [] };
			else {
				blocks.push({ file, ...open });
				open = undefined;
			}
		} else if (open !== undefined) open.lines.push(line);
	}
	return blocks;
}

describe('RCX-054 (b) the docs never show an inline-commented .env line', () => {
	const files = ['docs', 'engineering'].flatMap((root) => markdownFiles(join(projectRoot, root)));
	const blocks = files.flatMap(fencedBlocks);

	test('the scan is not vacuous', () => {
		expect(
			blocks.filter((block) => block.lang === 'dotenv' || block.lang === 'env').length,
		).toBeGreaterThan(10);
	});

	test('every ```dotenv / ```env block parses', () => {
		const red: string[] = [];
		for (const block of blocks) {
			if (block.lang !== 'dotenv' && block.lang !== 'env') continue;
			const error = refusal(block.lines.join('\n'));
			if (error !== undefined) {
				red.push(
					`${block.file.slice(projectRoot.length + 1)}:${block.startLine + error.line} ${error.key}`,
				);
			}
		}
		expect(red).toEqual([]);
	});

	test('no fenced `CATALOG_KEY=<word>   # …` line in any block language', () => {
		const red: string[] = [];
		for (const block of blocks) {
			block.lines.forEach((line, offset) => {
				const match = /^\s*([A-Z][A-Z0-9_]*)=(\S*)\s+#/.exec(line);
				if (match !== null && CONFIG_CATALOG[match[1] as string] !== undefined) {
					red.push(
						`${block.file.slice(projectRoot.length + 1)}:${block.startLine + offset + 1} ${match[1]}`,
					);
				}
			});
		}
		expect(red).toEqual([]);
	});
});
