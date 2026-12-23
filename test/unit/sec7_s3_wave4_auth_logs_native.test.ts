/**
 * Wave S3-4 regression gate — SEC7-064..SEC7-080 (B01_auth_logs).
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { serializedSizeExceeds } from '../../src/core/concepts/scalar_bounds.ts';
import { toFailureRecord } from '../../src/core/errors/convert.ts';
import { parseArgon2Params } from '../../src/core/security/argon2_params.ts';
import {
	buildAccountThrottleKey,
	buildSourceThrottleKey,
	buildThrottleKey,
} from '../../src/core/security/session_store.ts';

const ROOT = join(import.meta.dir, '../..');
const read = (rel: string) => readFileSync(join(ROOT, rel), 'utf8');

describe('SEC7 S3 Wave 4 — B01_auth_logs invariants', () => {
	test('SEC7-064: parseArgon2Params caps PHC salt/digest lengths; hashNewPassword rejects interactive pre-hashed pass-through', () => {
		const giantSalt = 'A'.repeat(200);
		expect(
			parseArgon2Params(`$argon2id$v=19$m=65536,t=3,p=4$${giantSalt}$${'B'.repeat(43)}`),
		).toBeNull();
		const giantDigest = 'B'.repeat(400);
		expect(
			parseArgon2Params(`$argon2id$v=19$m=65536,t=3,p=4$${'A'.repeat(22)}$${giantDigest}`),
		).toBeNull();
		const valid = parseArgon2Params(
			`$argon2id$v=19$m=65536,t=3,p=4$${'A'.repeat(22)}$${'B'.repeat(43)}`,
		);
		expect(valid).not.toBeNull();

		const pw = read('src/core/security/password_hash.ts');
		expect(pw).toContain('!allowPrehashed && isPolicyArgon2Hash(value)');
	});

	test('SEC7-065 / SEC7-066: throttled/held login & reset denials suppress unbounded matrix_activity floods', () => {
		const auth = read('src/core/security/auth.ts');
		expect(auth).not.toContain(
			"await logLoginActivity('deny', 'Too many failed attempts (throttled)'",
		);
		const reset = read('src/core/security/password_reset.ts');
		expect(reset).not.toContain("return answer('throttled_source');");
		expect(reset).toContain("if (code !== 'password_reset.too_many_attempts')");
	});

	test('SEC7-067: pair/account/source throttle keys are dimension-tagged and escaped', () => {
		const pair = buildThrottleKey('login', 'src', '1.2.3.4');
		const src = buildSourceThrottleKey('login', '1.2.3.4');
		const acct = buildAccountThrottleKey('login', 'src');
		expect(pair).not.toBe(src);
		expect(pair).not.toBe(acct);
		expect(src).not.toBe(acct);
		expect(pair).toContain('|pair|');
		expect(buildThrottleKey('login', 'a|b', '1.2.3.4')).toContain('a\\|b');
	});

	test('SEC7-068: upload_endpoint revalidates session after parseUploadRequest completes', () => {
		const srv = read('src/server.ts');
		expect(srv).toContain('() =>\n\t\tliveSessionFromCookie(cookieHeader)');
		const ep = read('src/core/media/ingest/upload_endpoint.ts');
		expect(ep).toContain(
			'const activeSession = revalidateSession === undefined ? session : revalidateSession();',
		);
	});

	test('SEC7-069: isThrottled queries over full WINDOW + LOCKOUT horizon', () => {
		const ss = read('src/core/security/session_store.ts');
		expect(ss).toContain('LOGIN_ATTEMPT_WINDOW_SECONDS + LOGIN_LOCKOUT_SECONDS');
	});

	test('SEC7-070: getJobEvents enforces session liveness, maintenance mode, client abort, and max lifetime', () => {
		const js = read('src/core/api/job_stream.ts');
		expect(js).toContain('MAX_STREAM_LIFETIME_MS');
		expect(js).toContain('sessionRefusal');
		expect(js).toContain('isSessionActiveForUser(sessionToken, principal.userId)');
		const u = read('src/core/api/handlers/dd_utils_api.ts');
		expect(u).toContain('sessionToken: context.sessionToken');
	});

	test('SEC7-071: dispatch excludes login from idempotency ledger and refuses caching bearer tokens', () => {
		const d = read('src/core/api/dispatch.ts');
		expect(d).toContain("if (actionKey === 'dd_utils_api:login') return null;");
		expect(d).toContain(
			'result.setSessionToken !== undefined || result.setMediaAuthCookie !== undefined',
		);
	});

	test('SEC7-072: serveModelRequest sets private immutable Cache-Control on both 200 and 304', () => {
		const ms = read('src/core/model_store/model_store.ts');
		expect(ms).toContain('if (response.status === 200 || response.status === 304)');
	});

	test('SEC7-073: serializedSizeExceeds bails early on wide containers', () => {
		const huge = new Array(10_000).fill('x');
		expect(serializedSizeExceeds(huge, 100)).toBe(true);
		expect(serializedSizeExceeds({ a: 1, b: 'ok' }, 100)).toBe(false);
	});

	test('SEC7-074 / SEC7-075 / SEC7-076 / SEC7-077 / SEC7-078 / SEC7-079 / SEC7-080 invariants', () => {
		const utils = read('src/core/api/handlers/dd_utils_api.ts');
		expect(utils).toContain("reportDegraded('upload', 'staging_scan_failed', error)");
		expect(utils).not.toContain("console.error('[list_uploaded_files]");

		for (const f of [
			'src/diffusion/writers/rdf.ts',
			'src/diffusion/writers/xml.ts',
			'src/diffusion/writers/markdown.ts',
		]) {
			expect(read(f)).toContain("const name = path.split('/').pop() ?? path;");
		}

		const rec = toFailureRecord(new Error('boom'));
		expect('debug' in rec.error).toBe(false);

		const srv = read('src/server.ts');
		expect(srv).not.toContain('reason: poison.reason');

		// SEC7-078 (vacuity_census.ts) is deferred to standalone recensus commit because
		// gate_vacuity_tripwire pins censusFingerprint() + base proof in code (dev-only CI tool).

		expect(read('tools/tool_ontology_parser/server/tool_ontology_parser.ts')).not.toContain(
			'${config.ops.ontologyDataIoDir}',
		);
		expect(read('src/core/ontology/data_io.ts')).not.toContain(
			"unable to create the ontology IO directory '${ioPath}'",
		);

		expect(read('tools/tool_sitebuilder/server/daemon_client.ts')).toContain('sanitizedDetail');
		expect(read('tools/tool_sitebuilder/server/index.ts')).toContain('domain.length > 253');
	});
});
