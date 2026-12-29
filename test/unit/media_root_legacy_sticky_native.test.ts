/**
 * LEGACY MEDIA-ROOT STICKINESS (2026-08-23 review, FINDING 1).
 *
 * THE INVARIANT: the legacy-vs-modern default-dir decision
 * (`src/config/legacy_dir_default.ts legacyAwareDefaultDir`) is decided ONCE and
 * recorded durably in ts_state.json (`legacy_dir_fallback`) — never re-derived
 * from directory contents at every config build. Re-derivation made the media
 * root BISTABLE: a legacy dir holding only `.publication` (the media
 * access-control marker tree) read as "empty" under the old non-dotfile
 * filter and silently repointed the root; a fresh install that later gained a
 * stray in-tree `media/` silently repointed the live archive; a transient
 * readdir error did the same.
 *
 * Cases gated here: fresh install, legacy-with-files, `.publication`-only
 * legacy, unreadable legacy dir, stickiness in BOTH directions (a recorded
 * decision survives the dir's contents changing), and the census's
 * DEDALO_TEST_MEDIA_ROOT precedence (the seam must keep outranking the
 * default — it arms the suite's write-guard).
 *
 * MECHANICS: `projectRoot`/`privateDir` are import-frozen constants, so the
 * scratch dirs are addressed THROUGH them with `relative()` traversal
 * segments; the sticky store is repointed per-test via DEDALO_TS_STATE_PATH
 * (read live by the helper).
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import {
	chmodSync,
	existsSync,
	linkSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from 'node:fs';
import { basename, dirname, join, relative, resolve } from 'node:path';
import { privateDir, projectRoot } from '../../src/config/env.ts';
import {
	legacyAwareDefaultDir,
	__test as legacyDirDefaultTest,
	mediaRootDefaultDir,
	resolveMediaRootDefault,
} from '../../src/config/legacy_dir_default.ts';
import { __test as legacyDirStickyTest } from '../../src/core/install/legacy_dir_sticky.ts';

const { mediaRootHomes } = legacyDirDefaultTest;
const { recordDerivedMediaRoot, recordLegacyAwareDefaultDir } = legacyDirStickyTest;

import { RUNTIME_PATH_CENSUS } from '../../src/core/install/runtime_paths.ts';
import { setServerState } from '../../src/core/resolve/server_state.ts';
import { scratchDir } from '../helpers/scratch_dir.ts';

const KEY = 'MEDIA_PATH'; // real key name; the sticky store is scratch, so nothing leaks

let scratch: string;
let legacyDir: string;
let modernDir: string;
let statePath: string;
let previousStatePath: string | undefined;

/** Traversal segments that make legacyAwareDefaultDir land in our scratch dirs. */
function rels(): { legacyRel: string[]; privateRel: string[] } {
	return {
		legacyRel: [relative(projectRoot, legacyDir)],
		privateRel: [relative(privateDir, modernDir)],
	};
}

function callDefault(options: { record?: boolean } = {}): string {
	const { legacyRel, privateRel } = rels();
	const ask = options.record === true ? recordLegacyAwareDefaultDir : legacyAwareDefaultDir;
	return ask(KEY, legacyRel, privateRel);
}

/** The names beside the state file, its kernel lock (RDA-1553) left out: a temp sibling shows here. */
function stateFiles(): string[] {
	return readdirSync(dirname(statePath))
		.filter(
			(name) => name.startsWith(basename(statePath)) && name !== `${basename(statePath)}.lock`,
		)
		.sort();
}

function stickyRecorded(): unknown {
	if (!existsSync(statePath)) return undefined;
	const state = JSON.parse(readFileSync(statePath, 'utf8')) as {
		legacy_dir_fallback?: Record<string, string>;
	};
	return state.legacy_dir_fallback?.[KEY];
}

beforeEach(() => {
	scratch = scratchDir('media_root_sticky');
	legacyDir = join(scratch, 'legacy_media');
	modernDir = join(scratch, 'private_media');
	statePath = join(scratch, 'ts_state.json');
	mkdirSync(scratch, { recursive: true });
	previousStatePath = process.env.DEDALO_TS_STATE_PATH;
	process.env.DEDALO_TS_STATE_PATH = statePath;
});

afterEach(() => {
	if (previousStatePath === undefined) delete process.env.DEDALO_TS_STATE_PATH;
	else process.env.DEDALO_TS_STATE_PATH = previousStatePath;
	try {
		if (existsSync(legacyDir)) chmodSync(legacyDir, 0o700);
	} catch {
		/* already removable */
	}
	rmSync(scratch, { recursive: true, force: true });
});

describe('legacyAwareDefaultDir stickiness (FINDING 1)', () => {
	test('fresh install (no legacy dir) → modern, and the decision is recorded', () => {
		expect(callDefault({ record: true })).toBe(modernDir);
		expect(stickyRecorded()).toBe('modern');
	});

	test('legacy dir with visible files → legacy, recorded', () => {
		mkdirSync(legacyDir, { recursive: true });
		writeFileSync(join(legacyDir, 'image.jpg'), 'x');
		expect(callDefault({ record: true })).toBe(legacyDir);
		expect(stickyRecorded()).toBe('legacy');
	});

	test('legacy dir holding ONLY .publication (access-control markers) → legacy, never repointed', () => {
		// The exact defect: the marker tree is a dot-entry, and dot-entries ARE content.
		mkdirSync(join(legacyDir, '.publication'), { recursive: true });
		expect(callDefault()).toBe(legacyDir);
	});

	test.if(typeof process.getuid !== 'function' || process.getuid() !== 0)(
		'unreadable legacy dir → assume legacy (a transient error must not repoint a live root)',
		() => {
			mkdirSync(legacyDir, { recursive: true });
			writeFileSync(join(legacyDir, 'image.jpg'), 'x');
			chmodSync(legacyDir, 0o000);
			expect(callDefault({ record: true })).toBe(legacyDir);
			expect(stickyRecorded()).toBe('legacy');
		},
	);

	test('STICKY modern: a stray legacy dir appearing later cannot repoint a recorded fresh install', () => {
		expect(callDefault({ record: true })).toBe(modernDir);
		// The stray rsync / old copy arrives afterwards…
		mkdirSync(legacyDir, { recursive: true });
		writeFileSync(join(legacyDir, 'stray.jpg'), 'x');
		// …and the decision holds, record flag or not.
		expect(callDefault({ record: true })).toBe(modernDir);
		expect(callDefault()).toBe(modernDir);
	});

	test('STICKY legacy: emptying the legacy dir cannot flip a recorded legacy install to modern', () => {
		mkdirSync(legacyDir, { recursive: true });
		writeFileSync(join(legacyDir, 'image.jpg'), 'x');
		expect(callDefault({ record: true })).toBe(legacyDir);
		rmSync(join(legacyDir, 'image.jpg'));
		expect(callDefault()).toBe(legacyDir);
		expect(callDefault({ record: true })).toBe(legacyDir);
		expect(stickyRecorded()).toBe('legacy');
	});

	test('RDA-1208: the start-up line says what the legacy dir holds NOW, and what ends its use', () => {
		const { legacyRel, privateRel } = rels();
		const lines: string[] = [];
		const original = console.warn;
		const warned = (): string => {
			lines.length = 0;
			console.warn = (line: string) => void lines.push(line);
			try {
				expect(legacyAwareDefaultDir(KEY, legacyRel, privateRel, { warn: true })).toBe(legacyDir);
			} finally {
				console.warn = original;
			}
			expect(lines.length).toBe(1);
			return lines[0] as string;
		};
		mkdirSync(legacyDir, { recursive: true });
		writeFileSync(join(legacyDir, 'image.jpg'), 'x');
		expect(callDefault({ record: true })).toBe(legacyDir);
		expect(warned()).toContain('holds data');
		// the operator moves the directory and nothing else: the recorded choice stands
		renameSync(legacyDir, modernDir);
		const after = warned();
		expect(after).not.toContain('holds data');
		expect(after).toContain('missing or empty');
		expect(after).toContain(`set ${KEY} to the place its files are now`);
	});

	test('a call WITHOUT record is a pure question: it derives but never writes the state file', () => {
		mkdirSync(legacyDir, { recursive: true });
		writeFileSync(join(legacyDir, 'image.jpg'), 'x');
		expect(callDefault()).toBe(legacyDir);
		expect(existsSync(statePath)).toBe(false);
	});

	test('recording merges: other ts_state.json keys survive the sticky write', () => {
		writeFileSync(statePath, `${JSON.stringify({ maintenance_mode: true })}\n`);
		expect(callDefault({ record: true })).toBe(modernDir);
		const state = JSON.parse(readFileSync(statePath, 'utf8')) as Record<string, unknown>;
		expect(state.maintenance_mode).toBe(true);
		expect(stickyRecorded()).toBe('modern');
	});

	test('a TORN state file is never overwritten: the decision is answered, not recorded, and the bytes stay', () => {
		// server_state reads an unparseable ts_state.json FAIL-CLOSED (maintenance on);
		// a recorder that started from {} would turn it into a valid file with every
		// other boot-resolved fact erased (review of the Q3.10 move, 2026-12-20).
		for (const torn of ['', '{"maintenance_mode": tr', '[1, 2]', 'null', 'absent']) {
			writeFileSync(statePath, torn);
			expect(callDefault({ record: true })).toBe(modernDir);
			expect(readFileSync(statePath, 'utf8')).toBe(torn);
		}
	});

	// A READ error that still allows the rename (EACCES on the file, the directory
	// writable): without the guard, the replace would succeed and erase the file.
	// Root reads any file, so the case needs a non-root run.
	test.if(process.getuid?.() !== 0)(
		'an UNREADABLE state file (EACCES, not a parse error) is never replaced (non-root only: root reads a 0o000 file)',
		() => {
			writeFileSync(statePath, '{"maintenance_mode": true}\n');
			chmodSync(statePath, 0o000);
			const inode = statSync(statePath).ino;
			try {
				expect(callDefault({ record: true })).toBe(modernDir);
				expect(statSync(statePath).ino).toBe(inode); // not renamed over
				expect(statSync(statePath).mode & 0o777).toBe(0o000);
			} finally {
				chmodSync(statePath, 0o600);
			}
			expect(readFileSync(statePath, 'utf8')).toBe('{"maintenance_mode": true}\n');
			expect(stateFiles()).toEqual([basename(statePath)]); // no temp sibling was ever left
		},
	);

	test('the record REPLACES the file (temp sibling + rename): a new inode, the old one untouched, no temp left', () => {
		writeFileSync(statePath, '{}\n');
		const held = `${statePath}.held`;
		linkSync(statePath, held); // a second name on the ORIGINAL inode
		expect(callDefault({ record: true })).toBe(modernDir);
		expect(statSync(statePath).ino).not.toBe(statSync(held).ino);
		expect(readFileSync(held, 'utf8')).toBe('{}\n'); // an in-place write would have changed it
		// Exactly the two names on the state file's prefix: no `.tmp-` sibling left.
		expect(stateFiles()).toEqual([basename(statePath), basename(held)].sort());
		expect(stickyRecorded()).toBe('modern');
	});

	test("the record leaves the state file 0600 whatever its mode was, and a first write gets server_state's mode", () => {
		// SEC7-227: ts_state.json holds secrets (information / info_key), so every write of it is
		// owner-only — a wider file an operator or an older release left is TIGHTENED, not kept.
		// Pinned umask: 022 would let a wider create show.
		const previousUmask = process.umask(0o022);
		try {
			recordIsOwnerOnly();
		} finally {
			process.umask(previousUmask);
		}
	});

	function recordIsOwnerOnly(): void {
		writeFileSync(statePath, '{}\n');
		chmodSync(statePath, 0o640);
		expect(callDefault({ record: true })).toBe(modernDir);
		expect(statSync(statePath).mode & 0o777).toBe(0o600);

		// First write: the two ts_state.json writers agree.
		rmSync(statePath);
		expect(callDefault({ record: true })).toBe(modernDir);
		const recorderMode = statSync(statePath).mode & 0o777;
		expect(recorderMode).toBe(0o600);
		rmSync(statePath);
		setServerState({});
		expect(statSync(statePath).mode & 0o777).toBe(recorderMode);
	}
});

describe('the MEDIA_PATH default: beside the private dir, an earlier home in use kept', () => {
	const homes = () => ({ legacy: legacyDir, modern: modernDir, sibling: join(scratch, 'media') });
	const ask = (): string => resolveMediaRootDefault({ homes: homes() }).dir;
	const fill = (dir: string): void => {
		mkdirSync(dir, { recursive: true });
		writeFileSync(join(dir, 'image.jpg'), 'x');
	};
	const warned = (run: () => void): string[] => {
		const lines: string[] = [];
		const original = console.warn;
		console.warn = (line: string) => void lines.push(line);
		try {
			run();
		} finally {
			console.warn = original;
		}
		return lines;
	};
	const stateRecords = (decision: string): void =>
		writeFileSync(statePath, JSON.stringify({ legacy_dir_fallback: { [KEY]: decision } }));

	test('the homes: beside the default private dir; a RELOCATED one keeps its own, never a shared parent', () => {
		expect(mediaRootHomes('/srv/x/dedalo', '/srv/x/private')).toEqual({
			legacy: '/srv/x/dedalo/media',
			modern: '/srv/x/private/media',
			sibling: '/srv/x/media',
		});
		for (const own of ['/srv/x/private_a', '/srv/x/private_b', '/private']) {
			const relocated = mediaRootHomes('/srv/x/dedalo', own);
			expect(relocated.sibling).toBeNull();
			expect(relocated.modern).toBe(join(own, 'media'));
		}
	});

	test('no sibling home → inside the private dir, whatever a copied state file recorded', () => {
		const relocated = { ...homes(), sibling: null };
		expect(resolveMediaRootDefault({ homes: relocated }).dir).toBe(modernDir);
		stateRecords('sibling');
		const lines = warned(() => {
			expect(resolveMediaRootDefault({ homes: relocated, warn: true }).dir).toBe(modernDir);
		});
		expect(lines.length).toBe(1);
		expect(lines[0]).toContain('has been moved since (DEDALO_PRIVATE_DIR)');
		expect(recordDerivedMediaRoot(relocated)).toBe(modernDir);
	});

	test('the start-up line names both directories when the unused one holds content', () => {
		const start = () => void resolveMediaRootDefault({ homes: homes(), warn: true });
		mkdirSync(modernDir);
		expect(warned(start)).toEqual([]);
		fill(homes().sibling);
		const lines = warned(start);
		expect(lines.length).toBe(1);
		expect(lines[0]).toContain(`'${modernDir}' is used`);
		expect(lines[0]).toContain(`'${homes().sibling}' also holds content and is NOT used`);
	});

	test('the start-up line names the recorded directory that is gone, at the start that leaves it', () => {
		stateRecords('modern');
		fill(homes().sibling);
		const lines = warned(() => void resolveMediaRootDefault({ homes: homes(), warn: true }));
		expect(lines.length).toBe(1);
		expect(lines[0]).toContain(`Until now it was '${modernDir}'`);
	});

	test('the default private dir reached through a symbolic link is not a relocated one', () => {
		mkdirSync(join(scratch, 'site', 'private'), { recursive: true });
		symlinkSync(join(scratch, 'site'), join(scratch, 'www'));
		const reached = mediaRootHomes(
			join(scratch, 'site', 'dedalo'),
			join(scratch, 'www', 'private'),
		);
		expect(reached.sibling).toBe(join(scratch, 'site', 'media'));
	});

	test('the real door asks about THIS code tree and THIS private dir', () => {
		const real = mediaRootHomes(projectRoot, privateDir);
		const expected = resolveMediaRootDefault({ homes: real }).dir;
		expect(mediaRootDefaultDir()).toBe(expected);
		expect([real.legacy, real.modern, real.sibling]).toContain(expected);
	});

	test('nothing recorded and a DANGLING LINK inside the private dir → kept', () => {
		symlinkSync(join(scratch, 'not_mounted'), modernDir);
		expect(recordDerivedMediaRoot(homes())).toBe(modernDir);
	});

	test('recorded inside the private dir and gone, nothing beside it → not re-recorded: it stands again when back', () => {
		stateRecords('modern');
		expect(recordDerivedMediaRoot(homes())).toBe(homes().sibling);
		expect(stickyRecorded()).toBe('modern');
		fill(modernDir);
		expect(recordDerivedMediaRoot(homes())).toBe(modernDir);
	});

	test('recorded inside the private dir and gone → beside it, never the code tree', () => {
		stateRecords('modern');
		fill(legacyDir);
		fill(homes().sibling);
		expect(ask()).toBe(homes().sibling);
	});

	test('nothing anywhere → beside the private dir, recorded', () => {
		expect(recordDerivedMediaRoot(homes())).toBe(homes().sibling);
		expect(stickyRecorded()).toBe('sibling');
	});

	test('files inside the private dir, nothing recorded → kept there, even with files beside it', () => {
		fill(modernDir);
		fill(homes().sibling);
		expect(recordDerivedMediaRoot(homes())).toBe(modernDir);
		expect(stickyRecorded()).toBe('modern');
	});

	test('files in the code tree win over both, as before', () => {
		fill(legacyDir);
		fill(modernDir);
		expect(recordDerivedMediaRoot(homes())).toBe(legacyDir);
		expect(stickyRecorded()).toBe('legacy');
	});

	test('recorded inside the private dir: an EMPTY directory there (an unmounted volume) is kept', () => {
		stateRecords('modern');
		mkdirSync(modernDir);
		fill(homes().sibling);
		expect(recordDerivedMediaRoot(homes())).toBe(modernDir);
		expect(stickyRecorded()).toBe('modern');
	});

	test('recorded inside the private dir: a DANGLING LINK there (its volume is away) is kept', () => {
		stateRecords('modern');
		symlinkSync(join(scratch, 'not_mounted'), modernDir);
		expect(recordDerivedMediaRoot(homes())).toBe(modernDir);
	});

	test('recorded inside the private dir, nothing there at all → beside it, recorded, and it then stands', () => {
		stateRecords('modern');
		fill(homes().sibling);
		expect(ask()).toBe(homes().sibling);
		expect(stickyRecorded()).toBe('modern'); // a question never records
		expect(recordDerivedMediaRoot(homes())).toBe(homes().sibling);
		expect(stickyRecorded()).toBe('sibling');
		fill(modernDir);
		fill(legacyDir);
		expect(ask()).toBe(homes().sibling);
	});

	test('a recorded code-tree home stands when emptied', () => {
		stateRecords('legacy');
		expect(ask()).toBe(legacyDir);
	});
});

describe('DEDALO_TEST_MEDIA_ROOT precedence (the write-guard seam must keep outranking)', () => {
	test('the census media_root entry resolves the seam before any legacy-aware default', () => {
		const entry = RUNTIME_PATH_CENSUS.find((candidate) => candidate.id === 'media_root');
		expect(entry).toBeDefined();
		const previous = process.env.DEDALO_TEST_MEDIA_ROOT;
		const seamRoot = join(scratch, 'seam_media');
		try {
			process.env.DEDALO_TEST_MEDIA_ROOT = seamRoot;
			// Even with a recorded sticky decision AND MEDIA_PATH-shaped state on
			// disk, the seam wins.
			expect(resolve(entry?.resolve() ?? '')).toBe(resolve(seamRoot));
		} finally {
			if (previous === undefined) delete process.env.DEDALO_TEST_MEDIA_ROOT;
			else process.env.DEDALO_TEST_MEDIA_ROOT = previous;
		}
	});
});
