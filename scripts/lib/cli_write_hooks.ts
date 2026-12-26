/**
 * THE WRITE-SIDE HOOKS OF A COMMAND (RDA-1594, RDA-1613). A command that writes records is a
 * write process of its own (src/write_process_boot.ts): with the hooks unregistered its writes
 * succeed and the RAG queue never hears of them, so a restored, repaired or shared record
 * keeps its old vectors. Every command whose code reaches the record event calls this before
 * its first write — an apply only: a dry run registers nothing and opens nothing.
 *
 * The registrations announce themselves with `console.log`; a command's stdout is its answer
 * (`--json`), so those lines go to stderr.
 *
 * It also opens the cache channel's connection (RDA-1445), which keeps the process alive:
 * the command must end with `process.exit`.
 *
 * Gate: test/unit/mcp_stdio_write_hooks_native.test.ts derives the commands from their code.
 */
import { setLogSink, stderrSink } from '../../src/core/log/sink.ts';
import { registerWriteProcessHooks } from '../../src/write_process_boot.ts';

export async function registerCliWriteHooks(): Promise<void> {
	const restoreSink = setLogSink(() => stderrSink);
	try {
		await registerWriteProcessHooks('awaited');
	} finally {
		restoreSink();
	}
}
