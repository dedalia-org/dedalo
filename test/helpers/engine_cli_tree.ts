/**
 * An ENGINE TREE that calls itself a chosen release identity — for the gates
 * that run the image-update channel CLI (scripts/ops/image_update_channel.ts
 * `check-target`) as the host does, a real `bun` process.
 *
 * WHY NOT THE CHECKOUT'S OWN CLI. Since the identity walk (RELEASE_IDENTITY
 * design step 9c) the CLI starts from what its tree CALLS ITSELF
 * (build_stamp.ts RELEASE_IDENTITY): `X.Y.Z-dev` on a branch, the tag's
 * identity on a release commit — and the full gate runs on that release commit
 * before a tag is pushed. A verdict read from the checkout's CLI would change
 * with where the suite happens to run. So the gate builds the engine it means:
 * a scratch copy of the engine sources whose build_info.txt is EXPANDED the way
 * `git archive` expands it (`<sha> <date> <describe>`) and whose version.ts
 * declares the identity's own triple — exactly an archive of that release (a dev identity pins the NEXT triple it is named after), read
 * by the real resolver (no seam, no flag the production CLI would carry).
 *
 * Writes only under the caller's scratch directory — and, for the /health stub
 * engine below, under its own mkdtemp directories in the OS tmp dir.
 */

import {
	cpSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUILD_INFO_PATH } from '../../src/core/update/build_stamp.ts';
import { parseReleaseVersion } from '../../src/core/update/release_identity.ts';

const REPO_ROOT = join(import.meta.dir, '..', '..');

/**
 * What the engine tree holds: everything a module run FROM it may import. No
 * `client/`, no `tools/` — a module of `src/` whose static closure leaves this
 * list cannot be imported from the tree
 * (test/unit/engine_tree_closure_native.test.ts walks every entry the gates run).
 */
export const ENGINE_FILES: readonly string[] = [
	'src',
	join('scripts', 'ops'),
	join('engineering', 'image_registries.json'),
	// the release catalog the engine imports (src/core/update/catalog_file.ts)
	join('install', 'update'),
];

/**
 * Build the tree under `scratchDir` and return the path of ITS check-target CLI.
 * `identity` is `X.Y.Z`, `X.Y.Z-beta.N` (an exact tag) or `X.Y.Z-dev` (an
 * untagged archive: git expands the describe field to nothing).
 */
export function engineCliAt(scratchDir: string, identity: string): string {
	const parsed = parseReleaseVersion(identity);
	if (parsed === null) throw new Error(`engineCliAt: '${identity}' is no release identity`);
	mkdirSync(scratchDir, { recursive: true });
	for (const path of ENGINE_FILES) {
		cpSync(join(REPO_ROOT, path), join(scratchDir, path), { recursive: true });
	}
	// A dev identity is named after the NEXT triple (version.ts DEDALO_NEXT_RELEASE,
	// release_identity.ts): pinning the data triple instead would make the engine
	// call itself by the wrong identity. A tagged identity IS its release: NEXT
	// and DATA both stand at its triple (VERSIONING_SPEC §5, §4 — a tagged build
	// carries its own data version, and NEXT is never below DATA).
	const version = join(scratchDir, 'src', 'core', 'update', 'version.ts');
	pinTriple(version, 'DEDALO_NEXT_RELEASE', parsed.triple);
	if (!parsed.dev) pinTriple(version, 'DEDALO_DATA_VERSION', parsed.triple);
	const describe = parsed.dev ? '' : `v${identity}`;
	writeFileSync(
		join(scratchDir, BUILD_INFO_PATH),
		`${'c'.repeat(40)} 2026-10-18T00:00:00+00:00 ${describe}\n`,
	);
	return join(scratchDir, 'scripts', 'ops', 'image_update_channel.ts');
}

/**
 * Re-pin the copied version.ts to `triple`, keeping the rest of the module
 * (its other exports are imported by the closure). Refuses when the pin's
 * shape moved: a silent no-op would leave the engine at the checkout's triple.
 */
function pinTriple(path: string, constant: string, triple: readonly number[]): void {
	const source = readFileSync(path, 'utf8');
	const pin = new RegExp(`(${constant}[^=]*=\\s*Object\\.freeze\\(\\[)[^\\]]*(\\])`);
	if (!pin.test(source))
		throw new Error(`engineCliAt: the triple pin ${constant} of ${path} changed shape`);
	writeFileSync(path, source.replace(pin, `$1${triple.join(', ')}$2`));
}

/**
 * A stub ENGINE for the CLI a tree above runs.
 *
 * Once the identity walk is legal, `check-target` asks the RUNNING engine's
 * `/health` (its own `SERVER_UNIX_SOCKET`) for `data_version.state`, and fails
 * closed (`data_version_unknown`) when no engine answers (RCY-075). A gate that
 * drives the real CLI therefore needs an engine to ask: this one answers GET
 * /health on a scratch unix socket, in its OWN process — the CLI is spawned
 * synchronously, so a server in the test's own event loop could never answer.
 * Hermetic: no DB, no network. Each stub set stops its own processes and
 * removes its own dirs (`stop`).
 */
export interface HealthStubs {
	/** An engine answering GET /health with `body` (HTTP `status`): its socket path. */
	healthStub(body: unknown, status?: number): Promise<string>;
	/** A WEDGED engine: accepts the connection, never answers. */
	hungStub(): Promise<string>;
	/** Stop every stub process and remove every scratch dir this set made. */
	stop(): void;
}

export function createHealthStubs(): HealthStubs {
	const processes: { kill: () => void }[] = [];
	const dirs: string[] = [];

	/** A separate bun process serving `fetch` (source text) on a scratch unix socket. */
	async function stubServing(fetchSource: string): Promise<string> {
		// Short prefix: macOS caps a unix socket path at 104 bytes.
		const dir = mkdtempSync(join(tmpdir(), 'dd_ic_'));
		dirs.push(dir);
		const socket = join(dir, 'engine.sock');
		const script = join(dir, 'stub.ts');
		writeFileSync(
			script,
			`Bun.serve({ unix: ${JSON.stringify(socket)}, idleTimeout: 0, fetch: ${fetchSource} });`,
		);
		processes.push(Bun.spawn([process.execPath, script], { stdout: 'ignore', stderr: 'ignore' }));
		for (let tries = 0; tries < 200 && !existsSync(socket); tries++) await Bun.sleep(25);
		if (!existsSync(socket)) throw new Error('the /health stub never bound its socket');
		return socket;
	}

	return {
		healthStub(body, status = 200) {
			return stubServing(
				`() => new Response(${JSON.stringify(JSON.stringify(body))}, { status: ${status}, headers: { 'content-type': 'application/json' } })`,
			);
		},
		hungStub() {
			return stubServing('() => new Promise(() => {})');
		},
		stop() {
			for (const stub of processes) stub.kill();
			for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
		},
	};
}
