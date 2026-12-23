/**
 * THE ONE SHELL DOOR OF psql's `\copy … TO PROGRAM` (RCZ-158).
 *
 * `\copy (…) TO PROGRAM '<program>'` hands `<program>` to `/bin/sh -c` on the psql
 * CLIENT host. Two engine doors write a gzip that way — the ontology export
 * (ontology/data_io.ts runCopyExport) and the hierarchy export
 * (area_maintenance/widgets/export_hierarchy.ts exportCopyCommand) — and each once
 * inlined its output path BARE: `gzip -c > /Users/ana/My Dedalo/…` redirected to
 * `/Users/ana/My` (created or TRUNCATED outside the export dir) and a path holding
 * `$(…)` or a backtick ran that substitution as the server account. Both screened
 * only the quote bytes.
 *
 * THE RULE. The path is DOUBLE-QUOTED for the shell, inside psql's single-quoted
 * argument. Inside sh double quotes only `$`, `` ` ``, `\` and `"` keep a meaning
 * (POSIX 2.2.3), and psql's own quoted-argument syntax gives `'` and `\` one — so
 * exactly those bytes, plus control characters (a newline ends the meta-command),
 * are REFUSED, by name, before anything runs. Every other byte — a space, `;`,
 * `&`, `|`, `<`, `>`, `(`, `)`, `*`, `?`, non-ASCII — is a literal file-name
 * character there: any directory an operator can name that way works. A relative
 * path is refused too (the program's working directory is psql's, not ours).
 *
 * ONE RULE FOR BOTH DIRECTIONS (RDA-734). The import side (data_io_import.ts
 * confinedPath, filePathRefusal) hands its path to `\copy … FROM '<file>'` and asks
 * {@link hostilePathByte} too: a stricter screen there let the export, the staging and
 * the recovery snapshots succeed under a directory the import then refused — after the
 * registry write, and again for the restore. `setOntologyIoPath` judges the directory
 * once, before anything runs.
 *
 * Gate: test/unit/copy_program_shell_native.test.ts (the program run by a real
 * `/bin/sh` in a scratch dir with a space and every metacharacter, nothing written
 * outside it; every refused byte refused) + the real hierarchy dump into such a dir
 * (export_hierarchy_export_native).
 */

import { isAbsolute } from 'node:path';

/** The bytes that keep a meaning inside psql '…' + sh "…" (see the header). */
const SHELL_HOSTILE: ReadonlySet<string> = new Set(["'", '"', '\\', '$', '`']);

/** The first hostile byte of `path` (a SHELL_HOSTILE byte or a C0/DEL control), or null. */
export function hostilePathByte(path: string): string | null {
	for (const char of path) {
		const code = char.charCodeAt(0);
		if (SHELL_HOSTILE.has(char) || code < 0x20 || code === 0x7f) return char;
	}
	return null;
}

/** Why `path` cannot be the target of a TO PROGRAM redirect, or null when it can. */
export function copyProgramPathRefusal(path: string): string | null {
	if (!isAbsolute(path)) return `the path is not absolute: ${JSON.stringify(path)}`;
	const hostile = hostilePathByte(path);
	if (hostile !== null) {
		return `the path holds ${JSON.stringify(hostile)}, which a psql TO PROGRAM shell command cannot carry: ${JSON.stringify(path)}`;
	}
	return null;
}

/**
 * The shell program that gzips psql's stdout into `outFile` (then `sync`s, when asked),
 * the path double-quoted — or null when {@link copyProgramPathRefusal} refuses it.
 */
export function gzipToFileProgram(
	outFile: string,
	options: { sync?: boolean } = {},
): string | null {
	if (copyProgramPathRefusal(outFile) !== null) return null;
	return `gzip -c > "${outFile}"${options.sync === true ? ' && sync' : ''}`;
}
