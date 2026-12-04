/**
 * DEV — one command for the whole loop: `bun run dev`.
 *
 * Runs two things side by side:
 *
 *   1. the CSS watcher (scripts/build_css.ts --watch) — recompiles LESS on save;
 *   2. the server under `bun --watch`, wrapped in the SUPERVISOR loop.
 *
 * WHY THE SUPERVISOR EXISTS (do not remove it): a code update (or restore) swaps the tree
 * and then exits the process with code 75, because config and the module graph are read
 * once at import and the only way into the new code is a fresh process. In production
 * systemd's `Restart=always` does this; in dev, this loop is that supervisor. Exit 78 (the
 * server refused to start: not installed) is NOT restarted either. Any OTHER exit code is
 * a real failure and propagates — we do not restart on a crash, which would hide it.
 *
 * WHY CSS NEEDS ITS OWN WATCHER: `bun --watch` follows the TypeScript module graph, and no
 * TS module imports a `.less` file — so it neither rebuilds CSS nor restarts on a CSS change.
 * That is the right behavior: `static_asset.ts` serves CSS with `Bun.file()`, straight from
 * disk on every request, so a recompiled stylesheet is live on the next browser reload with
 * no server restart at all. The two watchers are genuinely independent.
 *
 * SUPERVISION IS DECLARED BY THE CALLER, NOT HERE: the package.json `dev` script launches this
 * file as `DEDALO_SUPERVISED=true bun run scripts/dev.ts`, and the server child below inherits
 * the process environment (no `env` option on the spawn), so the code updater sees the
 * declaration this loop backs (src/core/update/supervision.ts). One declaration, no second
 * copy — gate: supervision_declaration_tripwire.test.ts.
 *
 * Ctrl-C stops both. The CSS watcher is killed on every exit path, so it cannot outlive the
 * server and leave an orphan holding the LESS tree — and the reverse: a CSS watcher that dies
 * (a missing development dependency) stops the server too (see below).
 */

// IMPORTED, never re-typed. The supervisor must key on the SAME exit code the server
// actually uses to ask for a restart; a hand-copied `75` here is precisely the stale-copy
// drift that `install_restart_supervisor_tripwire.test.ts` exists to catch.
import { RESTART_EXIT_CODE } from '../src/core/update/restart.ts';

// The install path as TEXT, read once before any update. A code update renames the live tree
// into backups/code/… and our inherited cwd follows that inode; respawning by this path lands
// in the NEW tree (a bare respawn booted the old one from the backup → ../private/.env missing → 78).
const ROOT = process.cwd();

// shortcut: not respawned after an update, so it keeps watching the backed-up tree until `bun run dev` restarts.
const cssWatcher = Bun.spawn(['bun', 'run', 'scripts/build_css.ts', '--watch'], {
	cwd: ROOT,
	stdio: ['ignore', 'inherit', 'inherit'],
});

let shuttingDown = false;
let server: Bun.Subprocess | null = null;

/**
 * Kill BOTH children. The server matters most: it holds SERVER_UNIX_SOCKET, and an orphan
 * that outlives this process makes the next `bun run dev` die on the double-start guard
 * ("another server instance is already listening — refusing to steal its socket"). A
 * terminal Ctrl-C signals the whole foreground group so the server would get it anyway, but
 * a `kill <pid>` from a script or an editor's stop button signals only US — so we forward it
 * explicitly rather than relying on the process group.
 */
function stopChildren(): void {
	if (!cssWatcher.killed) cssWatcher.kill();
	if (server !== null && !server.killed) server.kill();
}

/**
 * A DEAD CSS WATCHER STOPS THE LOOP. The watcher never exits on its own: a LESS error is
 * printed and it keeps watching (build_css.ts). So an exit is a real failure — above all a
 * missing development dependency (`Cannot find package 'less'`, TODO-052) — and a loop that
 * kept serving without it would look healthy while every stylesheet edit is silently lost.
 * Stopping makes `bun run dev` fail where the developer (and the installer's serve check,
 * src/core/install/dev_serve.ts) sees it.
 */
void cssWatcher.exited.then((code) => {
	if (shuttingDown) return;
	shuttingDown = true;
	console.error(
		`[dev] the CSS watcher stopped (exit ${code}) — \`bun run dev\` stops with it (see its error above)`,
	);
	stopChildren();
	process.exit(code === 0 ? 1 : code);
});

for (const signal of ['SIGINT', 'SIGTERM'] as const) {
	process.on(signal, () => {
		shuttingDown = true;
		stopChildren();
		process.exit(0);
	});
}

try {
	while (!shuttingDown) {
		server = Bun.spawn(['bun', 'run', '--watch', 'src/server.ts'], {
			cwd: ROOT,
			stdio: ['inherit', 'inherit', 'inherit'],
		});
		const code = await server.exited;
		server = null;

		// RESPAWN on exactly RESTART_EXIT_CODE, and on nothing else: a graceful ^C exits 0 and
		// must QUIT, a crash exits non-zero and must NOT hot-loop (it would hide the crash).
		if (code !== RESTART_EXIT_CODE) {
			shuttingDown = true;
			stopChildren();
			process.exit(code);
		}
		console.log(
			`[supervisor] restart requested (exit ${RESTART_EXIT_CODE}, code update) — rebooting`,
		);
	}
} finally {
	stopChildren();
}
