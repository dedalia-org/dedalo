/**
 * THE MEDIA CREDENTIAL IS REVOCABLE (2026-08-24, `WC-2026-08-24-media-auth-session-scoped`).
 *
 * A logged-in user reads media through the WEB SERVER, not through this process: their
 * browser carries `dedalo_media_auth`, and Apache/nginx authorizes by stat()ing a
 * zero-byte marker named by that value. No application process is in the byte path —
 * that is what keeps multi-GB files on sendfile and Range — so while the marker exists,
 * the cookie works, and no session check, principal or password change is consulted.
 *
 * Until this landed the value was one per INSTALL per DAY. Every logged-in editor held
 * the identical cookie, so unlinking its marker on one logout would have locked out all
 * of them; nothing was unlinked, and the consequence was written into the logout handler
 * as a rule: "must NEVER unlink the auth marker". A stolen cookie therefore survived
 * logout AND a password reset for up to ~48 hours (today's and yesterday's markers are
 * both valid) — entirely outside the session store's reach. The password-reset flow,
 * whose whole purpose is cutting off whoever holds a stolen token, could not cut off
 * that one.
 *
 * The credential is now per SESSION and lives on the session row, which makes the marker
 * set a PROJECTION of the sessions table. What this gate holds is that every way a
 * session ends takes its marker with it, and — just as load-bearing — that ending ONE
 * session never touches another's, because that is the property whose absence made the
 * old design unrevokable in the first place.
 */

import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import {
	copyFileSync,
	existsSync,
	lstatSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	readFileSync,
	renameSync,
	rmSync,
	statSync,
	symlinkSync,
	utimesSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import {
	type MarkerOwner,
	markerOwnerText,
	parseMarkerOwner,
} from '../../src/core/media/marker_owner.ts';
import {
	currentMarkerOwner,
	dropAuthMarker,
	issueSessionMediaKey,
	layAuthMarker,
	MARKER_REAP_GRACE_MS,
	MEDIA_AUTH_COOKIE,
	overrideMediaProtectionPathsForTests,
	readOrCreateInstanceId,
	reconcileAuthMarkers,
} from '../../src/core/media/protection.ts';
import { getServerState, setServerState } from '../../src/core/resolve/server_state.ts';
import { setMaintenanceMode } from '../../src/core/security/maintenance_mode.ts';
import { SUPERUSER_ID } from '../../src/core/security/permissions.ts';
import {
	claimMissingSessionMediaKey,
	endSession,
	endUserSessions,
	reconcileStoreMarkers,
	sweepExpiredSessions,
} from '../../src/core/security/session_media.ts';
import {
	createSession,
	destroySession,
	foreignMarkerMinAgeMs,
	listActiveMediaKeys,
	listIssuedMediaKeys,
	SESSION_COOKIE,
	SESSION_DB_PATH,
	SESSION_STORE_ID,
	sessionMediaKeyOf,
} from '../../src/core/security/session_store.ts';
import { createRequestContext, handleRequest } from '../../src/server.ts';
import { markMediaRoot } from '../helpers/media_scratch_root.ts';

let scratch = '';
let authDir = '';

beforeEach(() => {
	scratch = mkdtempSync(join(tmpdir(), 'dedalo_media_revoke_'));
	markMediaRoot(join(scratch, 'media'));
	overrideMediaProtectionPathsForTests({
		mediaRoot: join(scratch, 'media'),
		authStorePath: join(scratch, 'private', 'media_auth.json'),
	});
	setServerState({ media_access_mode: 'private' });
	authDir = join(scratch, 'media', '.publication', 'auth');
});

afterEach(() => {
	setServerState({ media_access_mode: null, maintenance_mode: false });
	overrideMediaProtectionPathsForTests(null);
	rmSync(scratch, { recursive: true, force: true });
});

/** Log a user in the way login does: mint the key, then carry it on the session row. */
function loginAs(userId: number): { token: string; key: string } {
	const key = issueSessionMediaKey();
	if (key === null) throw new Error('no media key issued — the seam is not armed');
	return { token: createSession(userId, `user${String(userId)}`, false, key), key };
}

describe('media credential: one per session', () => {
	test('two logins get two different credentials, both live', () => {
		const first = loginAs(101);
		const second = loginAs(102);
		expect(second.key).not.toBe(first.key);
		expect(existsSync(join(authDir, first.key))).toBe(true);
		expect(existsSync(join(authDir, second.key))).toBe(true);
	});

	test('every key matches the strict hex grammar the generated rules capture', () => {
		// The generated Apache/nginx rules capture `[a-f0-9]{128}` and the value becomes
		// a literal FILENAME. If a key could take another shape, either the gate stops
		// matching (media 404s) or a path leaves the marker directory.
		for (let index = 0; index < 5; index++) {
			expect(loginAs(200 + index).key).toMatch(/^[a-f0-9]{128}$/);
		}
	});
});

describe('media credential: revocation', () => {
	test('LOGOUT revokes this session and leaves every other alone', () => {
		// The inversion. The old rule was "logout must never unlink the marker".
		const staying = loginAs(101);
		const leaving = loginAs(102);

		endSession(leaving.token);

		expect(existsSync(join(authDir, leaving.key))).toBe(false);
		expect(existsSync(join(authDir, staying.key))).toBe(true);
	});

	test('a PASSWORD RESET revokes every credential of that user', () => {
		// What the reset could not do before: a reset revoked the tokens and left the
		// media cookie working for up to ~48h, so an attacker locked out of the account
		// kept reading the whole media tree.
		const laptop = loginAs(101);
		const phone = loginAs(101);
		const someoneElse = loginAs(102);

		endUserSessions(101);

		expect(existsSync(join(authDir, laptop.key))).toBe(false);
		expect(existsSync(join(authDir, phone.key))).toBe(false);
		expect(existsSync(join(authDir, someoneElse.key))).toBe(true);
	});

	test('single-session eviction keeps the surviving session usable', () => {
		// endUserSessions(userId, keep) is what login calls under DEDALO_SINGLE_SESSION.
		// If the kept session lost its marker, the policy would log the user out of
		// their own media on every login.
		const old = loginAs(101);
		const fresh = loginAs(101);

		endUserSessions(101, fresh.token);

		expect(existsSync(join(authDir, old.key))).toBe(false);
		expect(existsSync(join(authDir, fresh.key))).toBe(true);
	});

	test('revocation is idempotent and never throws', () => {
		const session = loginAs(101);
		endSession(session.token);
		expect(() => {
			endSession(session.token);
		}).not.toThrow();
		expect(() => {
			dropAuthMarker(session.key);
		}).not.toThrow();
	});

	test('a marker path is never built from an unvetted value', () => {
		// The filename IS the credential, so the hex grammar is the traversal guard.
		const survivor = loginAs(101);
		// Files where the hostile values WOULD land: an absent one survives nothing (RDA-1777).
		const victims = ['../../../etc/passwd', 'ZZZ', 'a'.repeat(127)].map((value) =>
			resolve(authDir, value),
		);
		for (const victim of victims) {
			mkdirSync(dirname(victim), { recursive: true });
			writeFileSync(victim, 'victim');
		}
		for (const hostile of ['../../../etc/passwd', '', 'ZZZ', 'a'.repeat(127)]) {
			expect(() => {
				dropAuthMarker(hostile);
			}).not.toThrow();
			expect(() => {
				layAuthMarker(hostile);
			}).not.toThrow();
		}
		for (const victim of victims) {
			expect(readFileSync(victim, 'utf8'), victim).toBe('victim');
			rmSync(victim);
		}
		expect(existsSync(join(authDir, survivor.key))).toBe(true);
	});
});

/**
 * Age a marker past the login-in-flight grace (`MARKER_REAP_GRACE_MS`). A marker laid
 * milliseconds ago is indistinguishable from a login sitting between `layAuthMarker`
 * and its session INSERT, and the reconcile declines to guess — so a test about ORPHAN
 * collection has to produce a marker that is actually old.
 */
function ageMarker(key: string, ageMs = MARKER_REAP_GRACE_MS * 2): void {
	const old = (Date.now() - ageMs) / 1000;
	utimesSync(join(authDir, key), old, old);
}

/** Older than any session can live: nobody's marker, on any instance (RCY-114). */
function ageMarkerPastEverySession(key: string): void {
	const minAge = foreignMarkerMinAgeMs(MARKER_REAP_GRACE_MS);
	if (minAge === null) throw new Error('the suite runs with the absolute session cap on');
	ageMarker(key, minAge + 60_000);
}

describe('media credential: the marker set is a projection of the sessions table', () => {
	test('an ORPHAN marker is collected, a live one is kept', () => {
		// A marker can outlive its row only if the process died between the DELETE and
		// the unlink, or the session database was replaced underneath it.
		const live = loginAs(101);
		const orphan = 'c'.repeat(128);
		layAuthMarker(orphan);
		ageMarkerPastEverySession(orphan); // no store issued it: a legacy orphan
		expect(existsSync(join(authDir, orphan))).toBe(true);

		reconcileStoreMarkers();

		expect(existsSync(join(authDir, orphan))).toBe(false);
		expect(existsSync(join(authDir, live.key))).toBe(true);
	});

	test('the sweep prunes, revokes and reconciles in one pass', () => {
		const live = loginAs(101);
		const orphan = 'd'.repeat(128);
		layAuthMarker(orphan);
		ageMarkerPastEverySession(orphan);

		sweepExpiredSessions();

		expect(existsSync(join(authDir, orphan))).toBe(false);
		expect(existsSync(join(authDir, live.key))).toBe(true);
	});

	test('every live session key has a marker after a reconcile', () => {
		const sessions = [loginAs(101), loginAs(102), loginAs(103)];
		rmSync(join(scratch, 'media', '.publication'), { recursive: true, force: true });

		reconcileAuthMarkers(listActiveMediaKeys(), { issued: new Set(), foreignMinAgeMs: null });

		for (const session of sessions) {
			expect(existsSync(join(authDir, session.key))).toBe(true);
		}
	});
});

describe('RCY-114 — a shared media tree: a reconcile collects only what ITS store issued', () => {
	test('another instance’s live marker survives every sweep; this store’s orphan is collected; the ledger settles', () => {
		// Instance B shares the media tree: its editor's marker is no key of THIS store,
		// and older than the login grace (the hourly sweep found it), younger than any
		// session can live.
		const otherInstance = 'e'.repeat(128);
		layAuthMarker(otherInstance, SIBLING); // RCZ-261: the marker records instance B
		ageMarker(otherInstance);
		// This store's own orphan: a session whose row is gone and whose marker was left
		// behind (a crash between the unlink and the delete).
		const session = loginAs(101);
		const kept = loginAs(102);
		destroySession(session.token);
		layAuthMarker(session.key);
		ageMarker(session.key);
		ageMarker(kept.key);
		expect(listIssuedMediaKeys().has(session.key)).toBe(true);

		sweepExpiredSessions();

		expect(existsSync(join(authDir, otherInstance))).toBe(true);
		expect(existsSync(join(authDir, session.key))).toBe(false);
		expect(existsSync(join(authDir, kept.key))).toBe(true);
		// bounded: the settled key left the ledger, the live one stays
		expect(listIssuedMediaKeys().has(session.key)).toBe(false);
		expect(listIssuedMediaKeys().has(kept.key)).toBe(true);
	});
});

describe('RCZ-261 — a marker records its owner {instance, store}', () => {
	const self = (): MarkerOwner => mustOwner(currentMarkerOwner());
	/** The same instance, a store that is not the current one (replaced / restored). */
	const previousStore = (): MarkerOwner => ({ ...self(), storeId: OLD_STORE });

	test('the open store registers this install’s owner: the store id lives IN the store, the instance id in its sidecar', () => {
		const owner = self();
		expect(owner.storeId).toBe(SESSION_STORE_ID);
		expect(readFileSync(`${SESSION_DB_PATH}.instance`, 'utf8')).toBe(
			`${owner.instanceId} ${resolve(`${SESSION_DB_PATH}.instance`)}\n`,
		);
		const session = loginAs(101);
		expect(readFileSync(join(authDir, session.key), 'utf8')).toBe(markerOwnerText(owner));
	});

	test('a REPLACED store: the old store’s markers of this instance are gone after ONE reconcile', () => {
		const orphans = ['1'.repeat(128), '2'.repeat(128)];
		for (const key of orphans) {
			layAuthMarker(key, previousStore());
			ageMarker(key); // past the login grace, far younger than any session cap
		}
		const live = loginAs(101);
		expect(
			listIssuedMediaKeys().has(orphans[0] as string),
			'the current store never issued them',
		).toBe(false);

		reconcileStoreMarkers();

		for (const key of orphans) expect(existsSync(join(authDir, key))).toBe(false);
		expect(existsSync(join(authDir, live.key))).toBe(true);
	});

	test('a SIBLING instance’s live marker is untouched; an ownerless one waits out the cap', () => {
		const sibling = '3'.repeat(128);
		layAuthMarker(sibling, SIBLING);
		ageMarker(sibling);
		const legacy = '4'.repeat(128);
		layAuthMarker(legacy, null); // pre-RCZ-261: no owner line
		ageMarker(legacy);

		reconcileStoreMarkers();

		expect(existsSync(join(authDir, sibling))).toBe(true);
		expect(existsSync(join(authDir, legacy))).toBe(true);
		expect(readFileSync(join(authDir, sibling), 'utf8')).toBe(markerOwnerText(SIBLING));
		ageMarkerPastEverySession(legacy);
		reconcileStoreMarkers();
		expect(existsSync(join(authDir, legacy))).toBe(false);
	});

	test('a login inside the grace is never reaped, whichever store laid it', () => {
		const inFlight = '5'.repeat(128);
		layAuthMarker(inFlight, previousStore()); // fresh: younger than the login grace
		reconcileStoreMarkers();
		expect(existsSync(join(authDir, inFlight))).toBe(true);
	});

	test('a SYMLINK at a marker name is replaced, never written through; its target keeps its bytes', () => {
		const target = join(scratch, 'outside.txt');
		writeFileSync(target, 'UNTOUCHED');
		const key = '3'.repeat(128);
		mkdirSync(authDir, { recursive: true });
		symlinkSync(target, join(authDir, key));
		layAuthMarker(key, self());
		expect(readFileSync(target, 'utf8')).toBe('UNTOUCHED');
		expect(lstatSync(join(authDir, key)).isFile()).toBe(true);
		expect(readFileSync(join(authDir, key), 'utf8')).toBe(markerOwnerText(self()));
	});

	test('a FIFO at a marker name never blocks a read, nor the reconcile, and is no marker of this instance', () => {
		const key = '4'.repeat(128);
		mkdirSync(authDir, { recursive: true });
		const fifo = join(authDir, key);
		expect(Bun.spawnSync(['mkfifo', fifo]).exitCode).toBe(0);
		// The owner read in a CHILD with a deadline: a blocking open fails THIS assertion
		// (killed child) instead of hanging the test process.
		const probe = Bun.spawnSync(
			[
				process.execPath,
				'-e',
				`const { readMarkerOwner } = await import(${JSON.stringify(join(REPO_ROOT, 'src/core/media/marker_owner.ts'))}); console.log(JSON.stringify(readMarkerOwner(${JSON.stringify(fifo)})));`,
			],
			{ timeout: 5_000, stdout: 'pipe', stderr: 'pipe' },
		);
		expect(probe.signalCode ?? null, 'the read returned (no blocked open)').toBeNull();
		expect(probe.stdout.toString().trim(), probe.stderr.toString()).toBe('null');
		ageMarker(key);
		reconcileStoreMarkers();
		// not this instance's: kept until the foreign cap (never read as an owner line)
		expect(existsSync(fifo)).toBe(true);
	});

	test('a SOCKET at a marker name is replaced by a regular marker when stamped (its open fails: ENXIO / EOPNOTSUPP)', () => {
		const key = '7'.repeat(128);
		mkdirSync(authDir, { recursive: true });
		// bound under a short name (sun_path is ~104 bytes), then moved to the marker name
		const short = join(authDir, 's');
		const listener = Bun.listen({ unix: short, socket: { data() {} } });
		try {
			renameSync(short, join(authDir, key));
			expect(lstatSync(join(authDir, key)).isSocket()).toBe(true);
			const warns = spyOn(console, 'warn').mockImplementation(() => undefined);
			try {
				layAuthMarker(key, self());
			} finally {
				warns.mockRestore();
			}
		} finally {
			listener.stop(true);
		}
		expect(lstatSync(join(authDir, key)).isFile()).toBe(true);
		expect(readFileSync(join(authDir, key), 'utf8')).toBe(markerOwnerText(self()));
	});

	test('a FIFO at a marker name is replaced by a regular marker when stamped (it opens; fstat says not a file)', () => {
		const key = '6'.repeat(128);
		mkdirSync(authDir, { recursive: true });
		expect(Bun.spawnSync(['mkfifo', join(authDir, key)]).exitCode).toBe(0);
		const warns = spyOn(console, 'warn').mockImplementation(() => undefined);
		try {
			layAuthMarker(key, self());
		} finally {
			warns.mockRestore();
		}
		expect(lstatSync(join(authDir, key)).isFile()).toBe(true);
		expect(readFileSync(join(authDir, key), 'utf8')).toBe(markerOwnerText(self()));
	});

	test('a live key of this store is re-stamped as this store’s (a restored store’s live session)', () => {
		const session = loginAs(102);
		layAuthMarker(session.key, previousStore());
		reconcileStoreMarkers();
		expect(readFileSync(join(authDir, session.key), 'utf8')).toBe(markerOwnerText(self()));
	});
});

describe('RCZ-261 — the instance sidecar', () => {
	test('created once, stable, owner-only, bound to its own path', () => {
		const sidecar = join(scratch, 'store.sqlite.instance');
		const first = readOrCreateInstanceId(sidecar);
		expect(first).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
		expect(readOrCreateInstanceId(sidecar), 'stable across opens (a restored store)').toBe(first);
		expect(statSync(sidecar).mode & 0o777).toBe(0o600);
		// A private dir COPIED to build a second instance: the copy names the first path,
		// so the clone mints its own identity — it must never reap the original's markers.
		const clone = join(scratch, 'clone', 'store.sqlite.instance');
		mkdirSync(join(scratch, 'clone'));
		copyFileSync(sidecar, clone);
		const cloned = readOrCreateInstanceId(clone);
		expect(cloned).not.toBeNull();
		expect(cloned).not.toBe(first);
		expect(readOrCreateInstanceId(clone)).toBe(cloned);
		expect(readOrCreateInstanceId(sidecar), 'the original keeps its own').toBe(first);
		// Garbage is replaced by a fresh id (always fail-safe), never trusted.
		const broken = join(scratch, 'broken.instance');
		writeFileSync(broken, 'not an id');
		const minted = readOrCreateInstanceId(broken);
		expect(minted).not.toBeNull();
		expect(readOrCreateInstanceId(broken)).toBe(minted);
		expect(parseMarkerOwner('x y')).toBeNull();
		expect(parseMarkerOwner(markerOwnerText(SIBLING))).toEqual(SIBLING);
	});

	test('an UNWRITABLE sidecar: null, never thrown — markers fall back to ownerless, logins keep working', () => {
		const parentIsFile = join(scratch, 'a_file');
		writeFileSync(parentIsFile, 'x');
		const errors = spyOn(console, 'error').mockImplementation(() => undefined);
		try {
			expect(readOrCreateInstanceId(join(parentIsFile, 'store.sqlite.instance'))).toBeNull();
		} finally {
			errors.mockRestore();
		}
		const key = '5'.repeat(128);
		layAuthMarker(key, null);
		expect(readFileSync(join(authDir, key), 'utf8')).toBe('');
	});

	test('the marker owner has ONE writer: only session_store.ts calls registerMarkerOwner', () => {
		const glob = new Bun.Glob('{src,scripts,tools,publication}/**/*.ts');
		const callers: string[] = [];
		for (const file of glob.scanSync({ cwd: REPO_ROOT })) {
			const source = readFileSync(join(REPO_ROOT, file), 'utf8');
			if (
				/\bregisterMarkerOwner\s*\(/.test(source.replace(/function registerMarkerOwner\s*\(/, ''))
			)
				callers.push(file);
		}
		expect(callers).toEqual(['src/core/security/session_store.ts']);
		// positive control: the scan sees the declaration's own file
		expect(readFileSync(join(REPO_ROOT, 'src/core/media/protection.ts'), 'utf8')).toMatch(
			/export function registerMarkerOwner\s*\(/,
		);
	});
});

const REPO_ROOT = resolve(import.meta.dir, '../..');

/** Another instance on the same media tree. */
const SIBLING: MarkerOwner = {
	instanceId: '99999999-9999-4999-8999-999999999999',
	storeId: '88888888-8888-4888-8888-888888888888',
};
const OLD_STORE = '77777777-7777-4777-8777-777777777777';
function mustOwner(owner: MarkerOwner | null): MarkerOwner {
	if (owner === null) throw new Error('the session store registered no marker owner');
	return owner;
}

/** The markers on disk now (the dir may not exist yet). */
function markersOnDisk(): Set<string> {
	return new Set(existsSync(authDir) ? readdirSync(authDir) : []);
}

/** A session with NO media key — created before the column, or while protection was off. */
function legacySession(userId: number): string {
	return createSession(userId, `user${String(userId)}`, false, null);
}

describe('RCY-164 — the lazy re-key never leaves a credential without a row', () => {
	test('a session revoked before its response is never re-keyed, and no marker is left', () => {
		const token = legacySession(103);
		const before = markersOnDisk();
		destroySession(token); // the revocation commit ran while the request was in flight

		expect(claimMissingSessionMediaKey(token, 103)).toBeNull();
		expect(markersOnDisk()).toEqual(before);
	});

	// Review fold of RCY-339: another process flipped maintenance on (its reconcile already
	// ran) between this response's Gate 2b check and the lay — the re-key is judged AFTER.
	test('a re-key that lands after a maintenance flip is withheld at once; lifting re-lays it', () => {
		const token = legacySession(105);
		const before = markersOnDisk();
		setServerState({ maintenance_mode: true }); // the peer's flip: state first, reconcile done
		try {
			expect(claimMissingSessionMediaKey(token, 105)).toBeNull();
			expect(markersOnDisk()).toEqual(before);
			const key = sessionMediaKeyOf(token);
			expect(key, 'the row keeps its key (withheld, not lost)').not.toBeNull();
			// root is never withheld
			expect(claimMissingSessionMediaKey(legacySession(SUPERUSER_ID), SUPERUSER_ID)).not.toBeNull();
			setMaintenanceMode(false);
			expect(existsSync(join(authDir, key as string))).toBe(true);
		} finally {
			setMaintenanceMode(false);
		}
	});

	test('two first requests of one session converge on ONE key and ONE marker', () => {
		const token = legacySession(104);
		const before = markersOnDisk();

		const first = claimMissingSessionMediaKey(token, 104);
		const twin = claimMissingSessionMediaKey(token, 104);

		expect(first).not.toBeNull();
		expect(twin).toBe(first);
		expect(sessionMediaKeyOf(token)).toBe(first);
		const added = [...markersOnDisk()].filter((key) => !before.has(key));
		expect(added).toEqual([first as string]);
		// logout revokes the only credential the session ever had
		endSession(token);
		expect(existsSync(join(authDir, first as string))).toBe(false);
	});
});

/** One API response for this session cookie (+ an optional media cookie): its media Set-Cookie. */
async function mediaSetCookieOf(token: string, mediaKey: string | null): Promise<string | null> {
	const cookie = [`${SESSION_COOKIE}=${token}`];
	if (mediaKey !== null) cookie.push(`${MEDIA_AUTH_COOKIE}=${mediaKey}`);
	const response = await handleRequest(
		new Request('http://localhost/api/v1/json', {
			method: 'POST',
			headers: { cookie: cookie.join('; '), 'content-type': 'application/json' },
			body: JSON.stringify({ action: 'zz_no_such_action', dd_api: 'dd_core_api' }),
		}),
		createRequestContext({}),
	);
	await response.text();
	const media = response.headers
		.getSetCookie()
		.find((line) => line.startsWith(`${MEDIA_AUTH_COOKIE}=`));
	return media ?? null;
}

describe('RCY-339 / RCY-420 / E7 — maintenance withholds every non-root media credential', () => {
	test('entering maintenance unlinks the editors’ markers (rows kept), root keeps its; lifting re-lays them', () => {
		const root = loginAs(SUPERUSER_ID);
		const editor = loginAs(101);

		setMaintenanceMode(true);
		expect(existsSync(join(authDir, editor.key)), 'the web server refuses the editor').toBe(false);
		expect(existsSync(join(authDir, root.key)), 'root lifts maintenance').toBe(true);
		expect(sessionMediaKeyOf(editor.token), 'the session itself survives').toBe(editor.key);

		// the hourly sweep keeps it withheld, and the ledger keeps the key (re-laid on exit)
		sweepExpiredSessions();
		expect(existsSync(join(authDir, editor.key))).toBe(false);
		expect(listIssuedMediaKeys().has(editor.key)).toBe(true);

		setMaintenanceMode(false);
		expect(existsSync(join(authDir, editor.key)), 'no new login needed').toBe(true);
		expect(existsSync(join(authDir, root.key))).toBe(true);
	});

	test('a refused session’s response CLEARS its media cookie and never re-keys; root and a lifted state are served', async () => {
		const editor = loginAs(101);
		const legacy = legacySession(102);
		const legacyRoot = legacySession(SUPERUSER_ID);
		setMaintenanceMode(true);
		const before = markersOnDisk();

		const cleared = await mediaSetCookieOf(editor.token, editor.key);
		expect(cleared, 'cleared, not re-issued').toMatch(/^[^=]+=;.*Max-Age=0/);
		expect(await mediaSetCookieOf(legacy, null), 'no cookie minted').toBeNull();
		expect(sessionMediaKeyOf(legacy), 'no key claimed').toBeNull();
		expect(markersOnDisk(), 'no marker laid').toEqual(before);

		// root is never refused: its re-key still runs under maintenance
		const rootCookie = await mediaSetCookieOf(legacyRoot, null);
		expect(rootCookie).toContain(`${MEDIA_AUTH_COOKIE}=${sessionMediaKeyOf(legacyRoot)}`);

		// lifted: the same legacy editor is re-keyed (the control the refusal is measured against)
		setMaintenanceMode(false);
		const issued = await mediaSetCookieOf(legacy, null);
		const key = sessionMediaKeyOf(legacy);
		expect(key).not.toBeNull();
		expect(issued).toContain(`${MEDIA_AUTH_COOKIE}=${key}`);
		expect(existsSync(join(authDir, key as string))).toBe(true);
	});

	test('the check_config widget writes maintenance through the one door', async () => {
		const editor = loginAs(101);
		const { widget } = await import('../../src/core/area_maintenance/widgets/check_config.ts');
		const handler = widget.apiActions?.set_maintenance_mode;
		if (handler === undefined) throw new Error('set_maintenance_mode is not wired');
		await handler({ value: true }, {} as never);
		expect(existsSync(join(authDir, editor.key))).toBe(false);
		await handler({ value: false }, {} as never);
		expect(existsSync(join(authDir, editor.key))).toBe(true);
	});

	// Review fold: the reconcile runs AFTER the state write, so a media-tree fault there
	// threw with the flag already flipped — aborting the caller (an update run's rollback).
	test('a reconcile failure after the state write is logged, never thrown — the state stands', async () => {
		const sessionMedia = await import('../../src/core/security/session_media.ts');
		const failing = spyOn(sessionMedia, 'reconcileStoreMarkers').mockImplementation(() => {
			throw new Error('EROFS: injected media-tree fault');
		});
		// a degradation is a warning of the structured logger (reportDegraded)
		const warnings = spyOn(console, 'warn').mockImplementation(() => undefined);
		try {
			expect(() => setMaintenanceMode(true)).not.toThrow();
			expect(getServerState().maintenance_mode).toBe(true);
			expect(warnings.mock.calls.map((call) => String(call[0]))).toContain(
				'[maintenance] degraded what=media_marker_reconcile_failed',
			);
		} finally {
			failing.mockRestore();
			warnings.mockRestore();
			setMaintenanceMode(false);
		}
	});

	test('no other src/ file writes maintenance_mode (every setServerState patch is a plain literal without it)', () => {
		const root = join(import.meta.dir, '..', '..', 'src');
		const offenders: string[] = [];
		let inspected = 0;
		for (const file of readdirSync(root, { recursive: true }) as string[]) {
			if (!file.endsWith('.ts')) continue;
			if (file === 'core/security/maintenance_mode.ts' || file === 'core/resolve/server_state.ts') {
				continue;
			}
			const text = readFileSync(join(root, file), 'utf8');
			for (const call of text.matchAll(/setServerState\(([^)]*)\)/g)) {
				inspected += 1;
				const patch = call[1] ?? '';
				// a computed key or a spread could carry the flag past a spelling check
				if (/maintenance_mode|\[|\.\.\./.test(patch)) offenders.push(`${file}: ${patch}`);
			}
		}
		// floor: the walk met the other writers (install, maintenance widgets) — an empty
		// census would pass the emptiness verdict below while reading nothing
		expect(inspected).toBeGreaterThan(5);
		expect(offenders).toEqual([]);
	});
});
