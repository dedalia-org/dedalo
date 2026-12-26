/**
 * THE STDIO MCP SERVER'S STDOUT IS THE PROTOCOL, NOTHING ELSE (RCZ-161).
 *
 * Over stdio a client parses every stdout line as one JSON-RPC message. The boot
 * hooks log with console.log (`[rag] disabled …` / `[rag] save/delete hook
 * registered …`), so the first line of every session was not JSON and a strict
 * client dropped the connection. The entry point now sends its console to stderr.
 *
 * Outcome, on the REAL entry point spawned as a client spawns it: `initialize` is
 * answered, every stdout line parses as a JSON-RPC 2.0 message, and the operator
 * line is still said — on stderr (anti-vacuity: a run that logs nothing proves
 * nothing). Both states of the RAG switch, as each prints its own line.
 *
 * Mutant (red here): `reserveStdoutForProtocol()` removed from the entry.
 */

import { describe, expect, test } from 'bun:test';
import { join } from 'node:path';

const REPO = join(import.meta.dir, '..', '..');
const INITIALIZE = {
	jsonrpc: '2.0',
	id: 1,
	method: 'initialize',
	params: {
		protocolVersion: '2025-06-18',
		capabilities: {},
		clientInfo: { name: 'stdout-gate', version: '0' },
	},
};

/** Spawn the entry, send `initialize`, read until it is answered, then close stdin. */
async function session(
	ragEnabled: string,
): Promise<{ lines: string[]; stderr: string; ended: number | null }> {
	const child = await initialized(ragEnabled);
	// The client goes away: the server ends by itself (a leftover process per client otherwise).
	child.stdin.end();
	const ended = await Promise.race([child.exited, Bun.sleep(10_000).then(() => null)]);
	child.kill();
	await child.exited;
	const { out } = child;
	return {
		lines: out.split('\n').filter((line) => line !== ''),
		stderr: await child.errors,
		ended,
	};
}

/** The spawned server, once it answered `initialize`. */
async function initialized(ragEnabled: string) {
	// The preload already repointed this environment at the suite database.
	const child = Bun.spawn([process.execPath, 'run', 'src/ai/mcp/server.ts'], {
		cwd: REPO,
		env: { ...process.env, DEDALO_MCP_USER_ID: '-1', DEDALO_RAG_ENABLED: ragEnabled } as Record<
			string,
			string
		>,
		stdin: 'pipe',
		stdout: 'pipe',
		stderr: 'pipe',
	});
	const errors = new Response(child.stderr).text();
	child.stdin.write(`${JSON.stringify(INITIALIZE)}\n`);
	child.stdin.flush();
	let out = '';
	const decoder = new TextDecoder();
	for await (const chunk of child.stdout) {
		out += decoder.decode(chunk, { stream: true });
		if (out.includes('"serverInfo"') && out.endsWith('\n')) break;
	}
	return Object.assign(child, { out, errors });
}

describe('RCZ-161 — stdout carries JSON-RPC only', () => {
	for (const ragEnabled of ['true', 'false']) {
		test(`DEDALO_RAG_ENABLED=${ragEnabled}: every stdout line is a message; the boot line is on stderr`, async () => {
			const { lines, stderr, ended } = await session(ragEnabled);
			expect(ended).toBe(0);
			expect(lines.length).toBeGreaterThan(0);
			for (const line of lines) expect(JSON.parse(line).jsonrpc).toBe('2.0');
			expect(JSON.parse(lines[0] as string).result.serverInfo).toBeDefined();
			expect(stderr).toContain('[rag]');
		}, 60_000);
	}
});
