/**
 * ON-PREMISE ASR GATE.
 *
 * The institution's own recognition box lives at a private address — exactly the
 * addresses the outbound SSRF guard exists to refuse. That refusal is correct for
 * an EXTERNAL service and fatal for a local one, so the exemption is explicit,
 * config-gated and asserted in both directions here: private hosts are refused
 * until `DEDALO_TRANSCRIBER_ALLOW_PRIVATE_HOSTS=true` is set, and the cloud
 * metadata addresses (all of IPv4 link-local among them) stay refused either way.
 *
 * The other load-bearing assertion is that the audio travels as BYTES. A sidecar
 * on the LAN cannot fetch a public media URL, and publishing one to give it the
 * chance would defeat the reason the institution runs recognition locally.
 */

import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { join } from 'node:path';
import langList from '../../client/dedalo/core/common/js/lang.json';
import { INSTALL_LANG_CODES } from '../../src/core/install/lang_catalog.ts';
import { type LogRecord, setLogSink } from '../../src/core/log/sink.ts';
import { getAlpha2FromCode } from '../../src/core/resolve/lang_names.ts';
import { packIpv6 } from '../../src/core/security/ip_address.ts';
import {
	nat64DiscoveryState,
	setNat64DiscoveryForTests,
} from '../../src/core/security/ssrf_guard.ts';
import {
	isSafeLocalAsrUrl,
	localAsrProvider,
	localAsrStatusProvider,
	privateTranscriberHostsAllowed,
} from '../../src/core/tools/transcription_local_asr.ts';
import {
	MODEL_LANGUAGES,
	speech_language,
} from '../../tools/tool_transcription/transcribers/lib/speech_language.js';

/**
 * The exemption is read through the config chain. "Unset" is PINNED to '' — never
 * deleted: a deleted key falls back to ../private/.env through readEnv, so an
 * operator's own `DEDALO_TRANSCRIBER_ALLOW_PRIVATE_HOSTS=true` would silently turn
 * every "exemption off" case into an "exemption on" one.
 */
function setExemption(value: string | undefined): void {
	process.env.DEDALO_TRANSCRIBER_ALLOW_PRIVATE_HOSTS = value ?? '';
}

/** The guard's discovery cache as this file found it — restored after every case. */
const originalDiscovery = nat64DiscoveryState();

/**
 * No DECLARED NAT64 prefix: pinned to '' (a deleted key falls back to
 * ../private/.env through readEnv), so an operator's `DEDALO_NAT64_PREFIXES` cannot
 * change what these cases judge — the guard's own gate (ssrf_guard.test.ts) does
 * the same.
 */
const NAT64_SETTING = 'DEDALO_NAT64_PREFIXES';
const originalNat64 = process.env[NAT64_SETTING];

beforeEach(() => {
	process.env[NAT64_SETTING] = '';
});

afterEach(() => {
	setExemption(undefined);
	setNat64DiscoveryForTests(originalDiscovery);
	if (originalNat64 === undefined) delete process.env[NAT64_SETTING];
	else process.env[NAT64_SETTING] = originalNat64;
});

/** Seed the guard's RFC 7050 discovery cache with a /96 a resolver "reported". */
function seedDiscovered(network: string): void {
	setNat64DiscoveryForTests({
		prefixes: [{ network: packIpv6(network) as Uint8Array, prefixBits: 96 }],
		expiresAt: Date.now() + 10 * 60_000,
	});
}

describe('the private-host exemption', () => {
	test('is OFF by default — a LAN transcriber is refused until it is configured', () => {
		expect(privateTranscriberHostsAllowed()).toBe(false);
		expect(isSafeLocalAsrUrl('http://192.168.1.20:9000')).toBe(false);
		expect(isSafeLocalAsrUrl('http://localhost:9000')).toBe(false);
		expect(isSafeLocalAsrUrl('http://10.0.0.5:9000')).toBe(false);
		expect(isSafeLocalAsrUrl('http://172.16.4.4:9000')).toBe(false);
	});

	test('allows exactly the private ranges once it is on', () => {
		setExemption('true');
		expect(privateTranscriberHostsAllowed()).toBe(true);
		expect(isSafeLocalAsrUrl('http://192.168.1.20:9000')).toBe(true);
		expect(isSafeLocalAsrUrl('http://localhost:9000')).toBe(true);
		expect(isSafeLocalAsrUrl('http://[::1]:9000')).toBe(true);
	});

	test('NEVER allows the cloud metadata endpoint, exemption or not', () => {
		setExemption('true');
		expect(isSafeLocalAsrUrl('http://169.254.169.254/latest/meta-data/')).toBe(false);
		// …INCLUDING WEARING AN IPv6 SPELLING. The refusal was a literal string
		// match, and `[::ffff:169.254.169.254]` is the same address — which the
		// WHATWG parser then rewrites to `::ffff:a9fe:a9fe`, so neither form
		// matched. It read as merely 'private', which the exemption ALLOWS, and
		// the exemption being on is this provider's entire purpose.
		expect(isSafeLocalAsrUrl('http://[::ffff:169.254.169.254]/latest/meta-data/')).toBe(false);
		expect(isSafeLocalAsrUrl('http://[::ffff:a9fe:a9fe]/latest/meta-data/')).toBe(false);
		// the other two endpoints that hand out credentials
		expect(isSafeLocalAsrUrl('http://169.254.170.2/v2/credentials/')).toBe(false);
		expect(isSafeLocalAsrUrl('http://metadata.google.internal/computeMetadata/v1/')).toBe(false);
		expect(isSafeLocalAsrUrl('http://metadata.google.internal./computeMetadata/v1/')).toBe(false);
		// Other clouds' metadata endpoints, and link-local at all (never a LAN sidecar).
		for (const url of [
			'http://100.100.100.200/latest/meta-data/', // Alibaba Cloud
			'http://169.254.0.23/', // Tencent Cloud
			'http://192.0.0.192/', // legacy OCI
			'http://169.254.169.253:9000', // AWS VPC DNS: link-local, not a transcriber
			'http://169.254.0.1/',
			'http://169.254.255.255/',
			'http://[64:ff9b::6464:64c8]/', // NAT64 → 100.100.100.200
		]) {
			expect(isSafeLocalAsrUrl(url), url).toBe(false);
		}
		// Neighbours of the single-address entries stay ordinary private hosts.
		expect(isSafeLocalAsrUrl('http://100.100.100.201:9000')).toBe(true);
		expect(isSafeLocalAsrUrl('http://192.0.0.193:9000')).toBe(true);
		expect(isSafeLocalAsrUrl('http://169.253.255.255:9000')).toBe(true);
	});

	/**
	 * A resolver's RFC 7050 answer is UNTRUSTED (RFC 7050 §7). A fold that replaced the
	 * host with the IPv4 a discovered prefix claims would let a lying resolver LOOSEN
	 * this check; the forms are added, never substituted, so it can only tighten.
	 */
	test('a discovered NAT64 prefix never loosens the check — exemption off or on', () => {
		seedDiscovered('fd00::');
		// A ULA LAN host would read as "public 8.8.8.8" if the fold replaced it.
		expect(isSafeLocalAsrUrl('http://[fd00::808:808]:9000/')).toBe(false);
		seedDiscovered('fd00:ec2::');
		setExemption('true');
		// AWS's IPv6 metadata endpoint would read as "0.0.2.84" if the fold replaced it.
		expect(isSafeLocalAsrUrl('http://[fd00:ec2::254]/')).toBe(false);
	});

	test('a discovered NAT64 prefix still TIGHTENS: metadata through it is refused', () => {
		seedDiscovered('2c0f:f248:64::');
		setExemption('true');
		expect(isSafeLocalAsrUrl('http://[2c0f:f248:64::a9fe:a9fe]/')).toBe(false);
		setExemption(undefined);
		expect(isSafeLocalAsrUrl('http://[2c0f:f248:64::c0a8:114]:9000/')).toBe(false); // → LAN
		expect(isSafeLocalAsrUrl('http://[2c0f:f248:64::5db8:d822]/')).toBe(true); // → public
	});

	test('NEVER allows the metadata endpoint through an IPv4-carrying IPv6 address or a tunnel', () => {
		// Measured 2026-09-29: with the exemption ON, each of these read as merely
		// 'private' (which the exemption allows) because the refusal matched the
		// metadata address as a literal string. Judged on packed bytes now.
		setExemption('true');
		for (const url of [
			'http://[64:ff9b::a9fe:a9fe]/', // NAT64 well-known prefix
			'http://[64:ff9b::169.254.169.254]/',
			'http://[::ffff:0:a9fe:a9fe]/', // SIIT (RFC 2765) spelling
			'http://[::a9fe:a9fe]/', // IPv4-compatible spelling
			'http://[2002:a9fe:a9fe::]/', // 6to4 via a relay at the metadata address
			'http://[2002:c0a8:101::1]/', // 6to4 at all: a tunnel is never a LAN sidecar
			'http://[2001:0:a9fe:a9fe::]/', // Teredo
			'http://[fd00:ec2::254]/', // AWS IMDS over IPv6
			'http://[fd20:ce::254]/computeMetadata/v1/', // GCE metadata over IPv6
			'http://[fd20:00ce:0::0254]/', // …in a non-canonical spelling
			'http://[64:ff9b::a9fe:aa02]/', // NAT64 → the ECS endpoint 169.254.170.2
			'http://[64:ff9b:1::a9fe:a9fe]/', // local-use NAT64 (RFC 8215), /96 layout
			'http://[64:ff9b:1:a9fe:a9:fe00::]/', // …its /48 layout (u octet skipped)
			'http://[64:ff9b:1:0:a9:fea9:fe00:0]/', // …its /64 layout
			// Each layout ALONE, with a metadata address outside 169.254/16 (Alibaba's
			// 100.100.100.200): the /48 spelling above is also 169.254.0.0 read as /64,
			// so it could not tell whether the /48 layout is checked at all.
			'http://[64:ff9b:1:6464:64:c800::]/', // /48 layout only
			'http://[64:ff9b:1:64:64:64c8::]/', // /56 layout only
			'http://2852039166/', // 169.254.169.254 as one decimal number
		]) {
			expect(isSafeLocalAsrUrl(url), url).toBe(false);
		}
		// Positive controls: the exemption still admits genuine LAN sidecars, including
		// one reached through NAT64 or the mapped spelling (judged as the IPv4 it reaches).
		for (const url of [
			'http://[64:ff9b::c0a8:114]:9000', // → 192.168.1.20
			'http://[::ffff:c0a8:114]:9000',
			'http://[fd00:1::5]:9000', // a ULA sidecar
			'http://[64:ff9b:1::c0a8:114]:9000', // local-use NAT64 → 192.168.1.20
		]) {
			expect(isSafeLocalAsrUrl(url), url).toBe(true);
		}
	});

	test('an IPv4-carrying IPv6 address is judged as the IPv4 it reaches, exemption OFF', () => {
		expect(isSafeLocalAsrUrl('http://[64:ff9b::c0a8:114]:9000')).toBe(false); // → 192.168.1.20
		expect(isSafeLocalAsrUrl('http://[64:ff9b::5db8:d822]/')).toBe(true); // → 93.184.216.34
	});

	test('non-http protocols and malformed URLs are refused', () => {
		setExemption('true');
		expect(isSafeLocalAsrUrl('file:///etc/passwd')).toBe(false);
		expect(isSafeLocalAsrUrl('gopher://192.168.1.20')).toBe(false);
		expect(isSafeLocalAsrUrl('not a url')).toBe(false);
	});

	test('a public transcriber is allowed without the exemption', () => {
		expect(isSafeLocalAsrUrl('https://asr.example.org/api')).toBe(true);
	});
});

describe('localAsrProvider', () => {
	test('POSTs the audio BYTES and returns the job id as the pid', async () => {
		setExemption('true');

		let seen: { url: string; form: FormData } | null = null;
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit) => {
			seen = { url: String(url), form: init?.body as FormData };
			return new Response(JSON.stringify({ id: 'job-42' }), { status: 200 });
		}) as unknown as typeof fetch;

		try {
			const result = await localAsrProvider({
				uri: 'http://192.168.1.20:9000/',
				key: 'secret',
				engine: 'local_whisper',
				quality: 'large-v3',
				audioUrl: '',
				audioPath: '/media/av/audio_tr/rsc35_rsc167_506.wav',
				langTld2: 'es',
				userId: 7,
				entityName: 'myentity',
				readFile: async () => new Blob([new Uint8Array([1, 2, 3])]),
			});

			expect(result).toMatchObject({ ok: true, pid: 'job-42' });
			expect(seen!.url).toBe('http://192.168.1.20:9000/jobs');
			expect(seen!.form.get('language')).toBe('es');
			expect(seen!.form.get('model')).toBe('large-v3');
			// The audio is a file part, not a URL string anywhere in the request.
			expect(seen!.form.get('audio')).toBeInstanceOf(Blob);
		} finally {
			globalThis.fetch = originalFetch;
		}
	});

	test('refuses to submit without the audio path (never falls back to a URL)', async () => {
		setExemption('true');
		const result = await localAsrProvider({
			uri: 'http://192.168.1.20:9000',
			key: '',
			engine: 'local_whisper',
			quality: 'large-v3',
			audioUrl: 'https://public.example.org/media/audio.mp4',
			langTld2: 'es',
			userId: 7,
			entityName: 'myentity',
		});

		expect(result.ok).toBe(false);
		expect(result.msg).toContain('audio file path');
	});

	test('a refused URL explains what to configure', async () => {
		const result = await localAsrProvider({
			uri: 'http://192.168.1.20:9000',
			key: '',
			engine: 'local_whisper',
			quality: 'large-v3',
			audioUrl: '',
			audioPath: '/tmp/x.wav',
			langTld2: 'es',
			userId: 7,
			entityName: 'myentity',
		});

		expect(result.ok).toBe(false);
		expect(result.msg).toContain('DEDALO_TRANSCRIBER_ALLOW_PRIVATE_HOSTS');
	});

	test('P2-23: a THROWN failure answers the registered sentence; its text is the log line', async () => {
		// The outcome rides the background poll's job result and the tool's failure:
		// the raw text (a path, a host) belongs to the log only.
		setExemption('true');
		const raw = 'EACCES: permission denied, open /srv/private/audio.wav';
		const logged: LogRecord[] = [];
		const restoreSink = setLogSink(() => (record) => {
			logged.push(record);
		});
		try {
			const result = await localAsrProvider({
				uri: 'http://192.168.1.20:9000/',
				key: '',
				engine: 'local_whisper',
				quality: 'large-v3',
				audioUrl: '',
				audioPath: '/media/av/audio_tr/x.wav',
				langTld2: 'es',
				userId: 7,
				entityName: 'myentity',
				readFile: async () => {
					throw new Error(raw);
				},
			});
			expect(result).toEqual({
				ok: false,
				msg: 'A service this tool depends on is unavailable',
			});
			// the thrown value reached the log, as the cause of the site's typed issue
			const causes = logged.flatMap((record) =>
				record.kind === 'event' && record.line.includes('tool_transcription')
					? [(record.error as { cause?: unknown } | undefined)?.cause]
					: [],
			);
			expect(causes.some((cause) => cause instanceof Error && cause.message === raw)).toBe(true);
		} finally {
			restoreSink();
		}
	});
});

describe('a transcriber named by HOST NAME (RDA-249, RDA-307)', () => {
	const request = (uri: string, addresses: string[]) => ({
		uri,
		key: '',
		engine: 'local_whisper',
		quality: 'large-v3',
		audioUrl: '',
		audioPath: '/media/av/audio_tr/x.wav',
		langTld2: 'es',
		userId: 7,
		entityName: 'myentity',
		readFile: async () => new Blob(['audio']),
		lookup: async () => addresses.map((address) => ({ address })),
	});

	test('a sidecar on IPv4 only answers although the name resolves to ::1 first; one POST arrives', async () => {
		setExemption('true');
		let posts = 0;
		const sidecar = Bun.serve({
			hostname: '127.0.0.1',
			port: 0,
			fetch: async (req) => {
				posts += 1;
				const audio = (await req.formData()).get('audio') as Blob;
				return Response.json({ id: `job-${await audio.text()}` });
			},
		});
		try {
			const uri = `http://asr.zz-museum.test:${sidecar.port}`;
			expect(await localAsrProvider(request(uri, ['::1', '127.0.0.1']))).toMatchObject({
				ok: true,
				pid: 'job-audio',
			});
			expect(posts).toBe(1);
		} finally {
			await sidecar.stop(true);
		}
	});

	test('a name that resolves to a private address, exemption off: the key is named, on submit and on poll', async () => {
		const uri = 'http://asr.zz-museum.test:9000';
		const submitted = await localAsrProvider(request(uri, ['192.168.1.20']));
		expect(submitted.ok).toBe(false);
		expect(submitted.msg).toContain('DEDALO_TRANSCRIBER_ALLOW_PRIVATE_HOSTS=true');
		const polled = await localAsrStatusProvider({
			uri,
			key: '',
			avUrl: '',
			engine: 'local_whisper',
			userId: 7,
			entityName: 'myentity',
			pid: 'job-42',
			deleteResult: true,
			lookup: async () => [{ address: '192.168.1.20' }],
		} as Parameters<typeof localAsrStatusProvider>[0]);
		// no numeric status: the poll ends instead of waiting out its ceiling
		expect(polled).toEqual({ ok: false, msg: submitted.msg });
	});

	test('a name that resolves to an IPv6 carrying an IPv4 is judged as that IPv4 (RDA-1075)', async () => {
		const refusalFor = async (address: string) =>
			(await localAsrProvider(request('http://asr.zz-museum.test:9', [address]))).msg;
		// the policy's own refusal, whatever the exemption says
		setExemption('true');
		const forbidden = await refusalFor('169.254.169.254');
		const reached = await refusalFor('127.0.0.1');
		expect(forbidden).not.toBe(reached);
		for (const address of [
			'::ffff:169.254.169.254',
			'::FFFF:a9fe:a9fe',
			'64:ff9b::a9fe:a9fe',
			'64:ff9b::169.254.170.2',
			'::ffff:100.100.100.200',
		]) {
			expect({ address, msg: await refusalFor(address) }).toEqual({ address, msg: forbidden });
		}
		// the exemption still opens a private carrier: refused by the closed port, not by the policy
		expect(await refusalFor('::ffff:127.0.0.1')).toBe(reached);
		setExemption('false');
		expect(await refusalFor('::ffff:192.168.1.20')).toBe(await refusalFor('192.168.1.20'));
	});

	test('a name that resolves to nothing right now is a hiccup on a poll, not a refusal', async () => {
		expect(
			await localAsrStatusProvider({
				uri: 'http://asr.zz-museum.test:9000',
				key: '',
				avUrl: '',
				engine: 'local_whisper',
				userId: 7,
				entityName: 'myentity',
				pid: 'job-42',
				deleteResult: true,
				lookup: async () => [],
			} as Parameters<typeof localAsrStatusProvider>[0]),
		).toMatchObject({ status: 2, unreachable: true });
	});
});

describe('localAsrStatusProvider', () => {
	const request = {
		uri: 'http://192.168.1.20:9000',
		key: '',
		avUrl: '',
		engine: 'local_whisper',
		userId: 7,
		entityName: 'myentity',
		pid: 'job-42',
		deleteResult: true,
	};

	/** Answer the next status GET with `body`. */
	function stubFetch(body: unknown): () => void {
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async () =>
			new Response(JSON.stringify(body), { status: 200 })) as unknown as typeof fetch;
		return () => {
			globalThis.fetch = originalFetch;
		};
	}

	/** Fail the next status GET the way a stalled or erroring box would. */
	function stubFailure(mode: 'network' | number): () => void {
		const originalFetch = globalThis.fetch;
		globalThis.fetch = (async () => {
			if (mode === 'network') throw new Error('connect ETIMEDOUT');
			return new Response('{}', { status: mode });
		}) as unknown as typeof fetch;
		return () => {
			globalThis.fetch = originalFetch;
		};
	}

	test('a transport blip is NOT terminal — the running job keeps being polled', async () => {
		// The caller's loop reads any reply WITHOUT a numeric `status` as terminal
		// (transcription_asr.ts: NaN falls through to "status not valid"). So a flat
		// failure here abandoned a transcription still running on the sidecar: a
		// curator's hour of audio, dropped by one 30-second stall. The loop has its
		// own attempt ceiling, so 'keep waiting' cannot spin forever.
		setExemption('true');

		let restore = stubFailure('network');
		expect(await localAsrStatusProvider(request)).toMatchObject({ status: 2 });
		restore();

		restore = stubFailure(503);
		expect(await localAsrStatusProvider(request)).toMatchObject({ status: 2 });
		restore();
	});

	test('a job the sidecar no longer has IS terminal', async () => {
		// The converse, or 'keep waiting' becomes a way to poll a dead job until the
		// ceiling. 404/410 is the box SAYING the job is gone; nothing else does.
		setExemption('true');
		for (const status of [404, 410]) {
			const restore = stubFailure(status);
			expect(await localAsrStatusProvider(request)).toMatchObject({ status: 1 });
			restore();
		}
	});

	test('maps the sidecar states onto the shared poll codes', async () => {
		setExemption('true');

		let restore = stubFetch({ state: 'queued' });
		expect(await localAsrStatusProvider(request)).toEqual({ status: 2 });
		restore();

		restore = stubFetch({ state: 'running' });
		expect(await localAsrStatusProvider(request)).toEqual({ status: 2 });
		restore();

		restore = stubFetch({ state: 'error', error: 'model not found' });
		expect(await localAsrStatusProvider(request)).toEqual({
			status: 1,
			msg: 'model not found',
		});
		restore();
	});

	test('a finished job carries the segments through WITH their end and speaker', async () => {
		setExemption('true');
		const restore = stubFetch({
			state: 'done',
			segments: [
				{ start: 0, end: 4, text: 'Pues nos fuimos', speaker: 'INFORMANTE' },
				{ start: 4, end: 8, text: 'al pueblo de mi abuela.', speaker: 'INFORMANTE' },
			],
		});

		try {
			const status = (await localAsrStatusProvider(request)) as {
				status: number;
				transcription_data: { segments: { end: number; speaker: string }[] };
			};

			expect(status.status).toBe(3);
			// `end` and `speaker` are what the paragraph grouper breaks on; dropping
			// them here would silently cost the transcript its structure.
			expect(status.transcription_data.segments[0]!.end).toBe(4);
			expect(status.transcription_data.segments[0]!.speaker).toBe('INFORMANTE');
		} finally {
			restore();
		}
	});
});

/**
 * RDA-1417. The code a recogniser is given. The vendored runtime hears a run without a code as
 * English and throws on one it does not know, so the tool's table must be the runtime's own.
 */
describe('the language a recogniser is told', () => {
	test('the codes the tool takes are the ones the vendored runtime knows', async () => {
		const runtime = await Bun.file(
			join(import.meta.dir, '../../vendor/transformers/dist/transformers.js'),
		).text();
		const table = runtime.match(/var WHISPER_LANGUAGES = \[([\s\S]*?)\n\];/)?.[1] ?? '';
		const codes = [...table.matchAll(/\["([a-z]+)", "/g)].map((match) => match[1] as string);
		expect(codes.length, 'the runtime table was not found').toBeGreaterThan(90);
		expect([...MODEL_LANGUAGES].sort()).toEqual(codes.sort());
	});

	test('every language the engine has a two-letter code for keeps it', () => {
		const engine = Object.fromEntries(
			langList.map(({ dd_lang }) => [dd_lang, getAlpha2FromCode(dd_lang)]),
		);
		// the recogniser knows fewer languages than ISO 639-1 has codes for
		const known = Object.entries(engine).filter(
			([, code]) => code !== null && [...MODEL_LANGUAGES].includes(code),
		);
		expect(known.length).toBeGreaterThan(15);
		for (const [lang, code] of known) {
			expect(speech_language(langList, lang), lang).toBe(code);
		}
	});

	test('every language the installer offers can be transcribed', () => {
		// the installer stores Chinese as lg-chi; lg-zho is the same language
		for (const lang of INSTALL_LANG_CODES) {
			expect(speech_language(langList, lang), lang).not.toBeNull();
		}
		expect(speech_language(langList, 'lg-chi')).toBe('zh');
		expect(speech_language(langList, 'lg-zho')).toBe('zh');
	});

	test('languages lang.json lacks or spells otherwise, and the ones no model knows', () => {
		expect(speech_language(langList, 'lg-yor')).toBe('yo');
		expect(speech_language(langList, 'lg-swa')).toBe('sw');
		expect(speech_language(langList, 'lg-nob')).toBe('no'); // lang.json: nb
		expect(speech_language(langList, 'lg-jav')).toBe('jw'); // lang.json: jv
		expect(speech_language(langList, 'lg-hun')).toBe('hu'); // the server submit sent '' for it
		// known to lang.json, not to a model: null, never a substitute
		expect(speech_language(langList, 'lg-aar')).toBeNull();
		expect(speech_language(langList, 'lg-nolan')).toBeNull();
		expect(speech_language(null, 'lg-spa')).toBeNull();
	});
});
