/**
 * THE ON-PREMISE ASR ENGINE — speech recognition on a machine the institution
 * owns, for the institutions whose staff computers cannot run it themselves.
 *
 * WHY IT IS SEPARATE FROM THE BABEL SEAM. The existing remote engine talks to an
 * EXTERNAL service: it is handed a public URL to fetch the audio from, and the
 * SSRF guard deliberately refuses loopback and private address ranges, because an
 * external service has no business asking the engine to fetch from inside the
 * network. An on-premise sidecar is the exact opposite case — it lives at
 * 192.168.x.x, it must never be reachable from outside, and handing it a public
 * media URL would be both pointless and a leak. So it gets its own provider:
 *
 *   - the audio is POSTed AS BYTES from the engine's own disk, so nothing about
 *     the recording is published and DEDALO_MEDIA_EXPORT_BASE is irrelevant;
 *   - private/loopback hosts are permitted, but ONLY behind an explicit,
 *     config-gated, named exemption (DEDALO_TRANSCRIBER_ALLOW_PRIVATE_HOSTS).
 *     Silence is never the permissive answer.
 *
 * The sidecar contract is deliberately tiny (documented in
 * engineering/TRANSCRIPTION.md), so faster-whisper, WhisperX, whisper.cpp or
 * anything else can sit behind it:
 *
 *   GET  <uri>/models          → { models: [ { name, label, languages, notes } ] }
 *   POST <uri>/jobs            → multipart { audio, language, model } → { id }
 *   GET  <uri>/jobs/<id>       → { state: 'queued'|'running'|'done'|'error',
 *                                  segments?: [ { start, end, text, speaker? } ],
 *                                  error?: string }
 *
 * Job states are adapted to the SAME status codes the existing background poll
 * understands (1 nothing / 2 working / 3 done), so completion, the transcript
 * write-back and the time-machine-audited save are shared with the other engine
 * instead of duplicated.
 */

import { lookup as dnsLookup } from 'node:dns/promises';
import { isIP } from 'node:net';
import { trimEndChars } from '../../config/linear_text.ts';
import { readString } from '../../config/readers.ts';
import { DedaloError } from '../errors/dedalo_error.ts';
import { type ReportIssueSite, reportIssue } from '../errors/report_issue.ts';
import { reportDegraded } from '../errors/swallow.ts';
import { emit } from '../log/emit.ts';
import {
	extractRfc6052Ipv4,
	type PackedCidr,
	packAddress,
	packedInBlock,
	packIpv6,
} from '../security/ip_address.ts';
import {
	claimedIpv4s,
	fetchBoundedText,
	isPrivateIp,
	isSsrfRefusal,
	isTunnelIpv6,
	type JudgedTarget,
	type PinnedFetchInit,
	packBlocks,
	pinToVettedAddress,
} from '../security/ssrf_guard.ts';
import type {
	TranscribeRequest,
	TranscribeResult,
	TranscriberStatusProvider,
	TranscriberStatusRequest,
	TranscriptionSegment,
} from './transcription_asr.ts';

/**
 * TRANSPORT BUDGETS for the sidecar (CARRY-14).
 *
 * These three calls carried no signal, no timeout and no byte ceiling: a sidecar
 * that accepted the connection and then stalled held a BACKGROUND JOB LANE — of
 * which the engine has three, shared by every class of background work — for as
 * long as it liked, and one that answered without bound fed the process without
 * bound. Neither is a write hazard (an awaited fetch blocks no event loop and
 * holds no transaction, per Wave 5's correction), but lane occupancy is exactly
 * how a museum's media processing stops.
 *
 * The submit budget is generous because it UPLOADS the recording — an hour of
 * WAV over a LAN is minutes, and a transcription job that dies at the door is
 * worse than one that takes a while. Poll and models are interactive and small.
 */
const SUBMIT_TIMEOUT_MS = 10 * 60_000;
const POLL_TIMEOUT_MS = 30_000;
const MODELS_TIMEOUT_MS = 15_000;
/** A transcript of a long recording is large; a job id or a model list is not. */
const TRANSCRIPT_MAX_BYTES = 32 * 1024 * 1024;
const SMALL_MAX_BYTES = 1 * 1024 * 1024;

/**
 * ONE BOUNDED CALL to the sidecar, as a TAGGED union: either the parsed `body`,
 * or the reason it failed reduced to an `httpStatus` (null when there was no
 * HTTP answer at all).
 *
 * The distinction is NOT decoration. The status poll's caller treats any reply
 * without a numeric `status` field as TERMINAL, so collapsing every failure into
 * one "did not answer" abandoned a transcription the sidecar was still working
 * on the first time the network hiccuped for 30 seconds. A missing job is
 * terminal; a blip is not, and only the status can tell them apart.
 *
 * TAGGED (`kind`) rather than probed (`'body' in answer`): all three callers
 * below decide on that tag, so the failure branch is a case the compiler knows
 * about instead of something a happy-path edit can quietly leave out.
 */
type SidecarAnswer =
	| { kind: 'body'; body: unknown }
	| { kind: 'failed'; httpStatus: number | null };

/** Every address a host name has now. */
type AsrLookup = (host: string) => Promise<{ address: string }[]>;

const resolveAllAddresses: AsrLookup = (host) => dnsLookup(host, { all: true, verbatim: true });

/**
 * SEC7-115: resolve the host and vet EVERY returned address — metadata and tunnel
 * addresses always refused, private ones unless exempted. The caller connects pinned
 * to the vetted addresses, so DNS rebinding cannot bypass the guard. ALL of them are
 * answered, in resolver order: `localhost` is `::1` first, and a recogniser that listens
 * on IPv4 only is reached on the second (RDA-249).
 */
async function vetResolvedAsrAddresses(rawHost: string, lookup: AsrLookup): Promise<string[]> {
	const resolved = await lookup(rawHost);
	if (resolved.length === 0) {
		// Not a policy refusal: a resolver with no answer now may have one at the next poll.
		throw new DedaloError('security.outbound_failed', {
			message: `local ASR hostname '${rawHost}' resolved to no addresses`,
			coordinates: { module: 'core/tools/transcription_local_asr.ts', reason: 'transport' },
		});
	}
	for (const entry of resolved) {
		if (isForbiddenAsrHost(entry.address)) {
			throw new DedaloError('security.ssrf_blocked', {
				message: 'local ASR hostname resolved to a forbidden metadata/tunnel address',
				coordinates: { module: 'core/tools/transcription_local_asr.ts', reason: 'forbidden_host' },
			});
		}
		if (isInternalAsrHost(entry.address) && !privateTranscriberHostsAllowed()) {
			throw new DedaloError('security.ssrf_blocked', {
				message: 'local ASR hostname resolved to a private address without exemption',
				coordinates: { module: 'core/tools/transcription_local_asr.ts', reason: 'private_host' },
			});
		}
	}
	return resolved.map((entry) => entry.address);
}

async function vetLocalAsrTarget(
	urlString: string,
	lookup: AsrLookup,
	callHeaders: RequestInit['headers'],
): Promise<JudgedTarget[]> {
	if (!isSafeLocalAsrUrl(urlString)) {
		throw new DedaloError('security.ssrf_blocked', {
			message: 'local ASR URL refused by policy',
			coordinates: { module: 'core/tools/transcription_local_asr.ts', reason: 'url_policy' },
		});
	}
	const target = new URL(urlString);
	const rawHost = target.hostname.replace(/^\[|\]$/g, '');
	if (isIP(rawHost) !== 0) return [{ url: target.toString() }];
	const addresses = await vetResolvedAsrAddresses(rawHost, lookup);
	return addresses.map((address) => {
		const pinned = new URL(target);
		const headers = new Headers(callHeaders);
		const init: PinnedFetchInit = { headers };
		pinToVettedAddress(pinned, address, headers, init);
		return { url: pinned.toString(), init };
	});
}

/**
 * The call itself: vetted, pinned, bounded. A POLICY refusal is thrown, never folded into
 * "did not answer" — it is the operator's to fix, and no later poll changes it (RDA-307).
 */
async function sidecarJson(
	url: string,
	init: RequestInit,
	timeoutMs: number,
	maxBytes: number,
	lookup: AsrLookup = resolveAllAddresses,
): Promise<SidecarAnswer> {
	try {
		const targets = await vetLocalAsrTarget(url, lookup, init.headers);
		const text = await fetchBoundedText(targets, { init, timeoutMs, maxBytes });
		return { kind: 'body', body: JSON.parse(text) };
	} catch (error) {
		if (isSsrfRefusal(error)) throw error;
		// The HTTP status when there was one, so a caller can tell "this job is
		// GONE" (terminal) from "the box hiccuped" (retry). Anything else — a
		// timeout, a refused connection, an unparseable body — has no status.
		const coordinates = (error as { coordinates?: { status?: unknown } }).coordinates;
		const status = typeof coordinates?.status === 'number' ? coordinates.status : null;
		return { kind: 'failed', httpStatus: status };
	}
}

/**
 * The sidecar's bearer header, or none at all. An unconfigured key must not
 * travel as an empty `Bearer ` — a sidecar that checks the header would refuse
 * the job outright rather than run it unauthenticated.
 */
function authHeaders(key: string): Record<string, string> | undefined {
	return key !== '' ? { Authorization: `Bearer ${key}` } : undefined;
}

/**
 * Whether a transcriber may live on a private/loopback address.
 *
 * OFF by default: with it off, this provider behaves exactly like the external
 * one and cannot be pointed at the engine's own network. An institution running
 * a recognition box on its LAN turns it on deliberately, and the reason is
 * recorded here rather than implied by a missing check.
 */
export function privateTranscriberHostsAllowed(): boolean {
	return (readString('DEDALO_TRANSCRIBER_ALLOW_PRIVATE_HOSTS') ?? '').trim() === 'true';
}

/**
 * Every form of the host a transcriber URI addresses — lowercased and unbracketed,
 * the host itself FIRST, then each IPv4 it may reach — or null when the URI is not
 * a usable http(s) address at all.
 *
 * An IPv6 address that CARRIES an IPv4 (mapped `::ffff:…`, NAT64 `64:ff9b::…`, a
 * declared or discovered NAT64 prefix) reaches that IPv4, so the IPv4 is judged too
 * — read on the PACKED bytes by the guard's own `claimedIpv4s`. The previous fold was
 * a second regex parser that knew only the mapped prefix, so with the private-host
 * exemption ON (this provider's whole purpose) `[64:ff9b::a9fe:a9fe]` read as an
 * ordinary private address and walked past the metadata refusal. (The SIIT and
 * IPv4-compatible spellings, `[::ffff:0:a9fe:a9fe]`, are NOT folded by the guard —
 * `LEGACY_IPV4_EMBEDDINGS` below catches those.)
 *
 * The forms are ADDED, never substituted: a policy below refuses when ANY form is
 * forbidden or internal. A fold that replaced the host would let a resolver's word
 * loosen the check — a discovered "NAT64 prefix fd00::/96" would turn the LAN host
 * `[fd00::808:808]` into the public 8.8.8.8 (RFC 7050 §7: that answer is untrusted).
 */
function asrUrlHosts(uri: string): string[] | null {
	const url = parseAsrUrl(uri);
	if (url === null) return null;
	const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
	return [host, ...carriedIpv4Forms(host)];
}

/** The URI as an http(s) URL, or null. */
function parseAsrUrl(uri: string): URL | null {
	let url: URL;
	try {
		url = new URL(uri);
	} catch {
		// swallow:probe unparseable ASR URL maps to null
		return null;
	}
	return url.protocol === 'http:' || url.protocol === 'https:' ? url : null;
}

/** The dotted IPv4s an IPv6 host may reach (none for any other host). */
function carriedIpv4Forms(host: string): string[] {
	const bytes = host.includes(':') ? packIpv6(host) : null;
	return bytes === null ? [] : claimedIpv4s(bytes);
}

/**
 * The cloud metadata endpoints, as PACKED blocks: ALL of IPv4 link-local
 * `169.254.0.0/16` (AWS/GCP/Azure/OpenStack `169.254.169.254`, the ECS task endpoint
 * `169.254.170.2`, Tencent's `169.254.0.23` — and link-local is never a sidecar on
 * the institution's LAN), Alibaba's `100.100.100.200`, the legacy OCI
 * `192.0.0.192`, AWS's IPv6 IMDS `fd00:ec2::254`, and Google Compute Engine's IPv6
 * metadata server `fd20:ce::254` (documented for IPv6-only VMs:
 * cloud.google.com/compute/docs/metadata/querying-metadata). Compared as bytes, so no
 * spelling of one differs from another; packed by the guard's `packBlocks`, so a
 * constant that does not parse fails the import instead of matching nothing.
 */
const METADATA_BLOCKS: readonly PackedCidr[] = packBlocks([
	'169.254.0.0/16',
	'100.100.100.200/32',
	'192.0.0.192/32',
	'fd00:ec2::254/128',
	'fd20:ce::254/128',
]);

/** The metadata endpoints that are only ever addressed by NAME. */
const METADATA_NAMES: ReadonlySet<string> = new Set(['metadata.google.internal']);

/**
 * The DEPRECATED IPv6 forms that embed an IPv4 in their last 32 bits: IPv4-compatible
 * `::/96` (RFC 4291 §2.5.5.1) and the SIIT "IPv4-translated" `::ffff:0:0:0/96` (RFC
 * 2765). The shared guard refuses both as non-routable, and `embeddedIpv4` does not
 * fold them (no current stack translates them) — but on THIS path "non-routable"
 * means "private", which the exemption ALLOWS. So they are checked here, bytes 12-15
 * against the metadata addresses, because an old or odd stack that still honours
 * one would put `[::ffff:0:a9fe:a9fe]` straight onto the metadata endpoint.
 */
const LEGACY_IPV4_EMBEDDINGS: readonly PackedCidr[] = packBlocks(['::/96', '::ffff:0:0:0/96']);

/**
 * RFC 8215's LOCAL-USE NAT64 block, `64:ff9b:1::/48`. A translator's prefix is carved
 * from it at any RFC 6052 length from /48 to /96, so an address inside it may carry
 * its IPv4 in any of those layouts. It is not global unicast, so the shared guard
 * calls it private — which the exemption ALLOWS — and the guard folds it only once
 * DNS64 discovery has named the prefix, which this synchronous check never asks for.
 * So, as with the deprecated embeddings above, every layout is checked here against
 * the metadata addresses: tighten-only, since a layout can only add a refusal.
 */
const LOCAL_USE_NAT64: readonly PackedCidr[] = packBlocks(['64:ff9b:1::/48']);
const LOCAL_USE_PREFIX_LENGTHS: readonly number[] = [48, 56, 64, 96];

/** Is this packed address one of the metadata endpoints? */
function isMetadataAddress(bytes: Uint8Array): boolean {
	return METADATA_BLOCKS.some((block) => packedInBlock(bytes, block));
}

/** The IPv4 a deprecated embedding carries in its last 32 bits, or null. */
function legacyEmbeddedIpv4(bytes: Uint8Array): Uint8Array | null {
	const legacy = LEGACY_IPV4_EMBEDDINGS.some((block) => packedInBlock(bytes, block));
	return legacy ? bytes.subarray(12, 16) : null;
}

/** The IPv4s a local-use NAT64 address may carry, one per layout (none outside the block). */
function localUseEmbeddedIpv4s(bytes: Uint8Array): Uint8Array[] {
	if (!LOCAL_USE_NAT64.some((block) => packedInBlock(bytes, block))) return [];
	return LOCAL_USE_PREFIX_LENGTHS.flatMap((bits) => extractRfc6052Ipv4(bytes, bits) ?? []);
}

/** Every IPv4 an address may stand for on an odd or local stack (see the two tables above). */
function embeddedIpv4Candidates(bytes: Uint8Array): Uint8Array[] {
	const legacy = legacyEmbeddedIpv4(bytes);
	return [...(legacy === null ? [] : [legacy]), ...localUseEmbeddedIpv4s(bytes)];
}

/**
 * Is this host (in any of its forms) one no transcriber can be, exemption or not?
 * The metadata endpoints hand out the instance's credentials to anything that can
 * address them — in ANY spelling, so they are compared as packed bytes, directly and
 * through the deprecated embeddings above. A 6to4 or Teredo address is a TUNNEL whose
 * embedded IPv4 is a relay, so no fold can say where it lands (`[2002:a9fe:a9fe::]`
 * rides a relay at the metadata address) — never a sidecar on the institution's LAN.
 */
function isForbiddenAsrHost(host: string): boolean {
	if (METADATA_NAMES.has(host.replace(/\.$/, ''))) return true;
	const bytes = packAddress(host);
	return bytes !== null && isForbiddenAsrAddress(bytes);
}

/** A tunnel, or a metadata address directly, through a deprecated embedding, or local-use NAT64. */
function isForbiddenAsrAddress(bytes: Uint8Array): boolean {
	if (bytes.length === 16 && isTunnelIpv6(bytes)) return true;
	return [bytes, ...embeddedIpv4Candidates(bytes)].some(isMetadataAddress);
}

/**
 * Is the target inside the engine's own network?
 *
 * For IP LITERALS this is comprehensive via the shared isPrivateIp (SSRF-02
 * closed the old bypasses: 0.0.0.0, 127.0.0.0/8, ::ffff:a.b.c.d, decimal/octal
 * IPs, 100.64/10, all of 169.254/16). For NAMES, the localhost family is
 * treated as private; any other name is treated as public here, because this
 * judges the host as WRITTEN. What a name RESOLVES to is judged, address by address
 * with this same function, by `vetResolvedAsrAddresses` before the socket opens.
 */
function isInternalAsrHost(host: string): boolean {
	if (isIP(host) !== 0) return isPrivateIp(host);
	const localNames = new Set([
		'localhost',
		'localhost.localdomain',
		'ip6-localhost',
		'ip6-loopback',
	]);
	return localNames.has(host) || host.endsWith('.local') || host.endsWith('.localhost');
}

/**
 * URL guard for the on-premise engine. http(s) only; private/reserved ranges
 * only when the exemption is on. Kept synchronous (no DNS) so it stays hermetic.
 *
 * SSRF-02 (2026-07-28 audit): the old string blocklist missed 0.0.0.0,
 * 127.0.0.0/8 (only .1), ::, ::ffff:, decimal/octal IPs, 100.64/10 and the rest
 * of 169.254/16 — so with the exemption OFF it still reached the engine's own
 * network through any of those IP-literal forms. The two helpers above carry
 * that vetting now; what is left here is the POLICY, in three sentences.
 */
export function isSafeLocalAsrUrl(uri: string): boolean {
	const hosts = asrUrlHosts(uri);
	if (hosts === null) return false;

	// The cloud metadata endpoints (and the tunnels that could ride to one) are
	// never a transcriber, exemption or not — in ANY form of the host.
	if (hosts.some(isForbiddenAsrHost)) return false;

	return hosts.some(isInternalAsrHost) ? privateTranscriberHostsAllowed() : true;
}

/** Join a base URI and a path without doubling or dropping the separator. */
function endpoint(uri: string, path: string): string {
	return `${trimEndChars(uri, '/')}/${path.replace(/^\/+/, '')}`;
}

/** A transcribe request that carries the audio's LOCAL path (bytes, not a URL). */
export interface LocalTranscribeRequest extends TranscribeRequest {
	/** Absolute path of the audio file on the engine's own disk. */
	audioPath?: string;
	/** Injectable reader (tests); defaults to Bun.file. */
	readFile?: (path: string) => Promise<Blob>;
	/** Injectable resolver (tests); defaults to the system's. */
	lookup?: AsrLookup;
}

/**
 * THIS REQUEST'S OWN PRECONDITIONS, decided before anything leaves the machine:
 * either the audio path to post, or the message the operator has to act on.
 *
 * A union rather than a boolean because the ready case CARRIES the value the
 * caller needs — which is what stops `localAsrProvider` re-checking a path that
 * has already been checked (and re-checking it with a `??` that would quietly
 * accept the very emptiness this refuses).
 */
type SubmitPrecondition = { kind: 'ready'; audioPath: string } | { kind: 'refused'; msg: string };

function submitPrecondition(req: LocalTranscribeRequest): SubmitPrecondition {
	if (!isSafeLocalAsrUrl(req.uri)) {
		return {
			kind: 'refused',
			// Naming the key is the difference between a dead end and a fix: with the
			// exemption OFF, a private/loopback sidecar is the expected mistake.
			msg: privateTranscriberHostsAllowed() ? INVALID_TRANSCRIBER_URL : PRIVATE_TRANSCRIBER_REFUSED,
		};
	}
	if (req.audioPath === undefined || req.audioPath === '') {
		return { kind: 'refused', msg: 'the on-premise transcriber needs the audio file path' };
	}
	return { kind: 'ready', audioPath: req.audioPath };
}

/**
 * The multipart body one submission carries: the audio bytes off the engine's
 * own disk, plus what the sidecar needs to transcribe them.
 */
async function submitForm(req: LocalTranscribeRequest, audioPath: string): Promise<FormData> {
	const read = req.readFile ?? (async (path: string) => Bun.file(path) as unknown as Blob);
	const form = new FormData();
	form.set('audio', await read(audioPath), 'audio_tr.wav');
	form.set('language', req.langTld2);
	form.set('model', req.quality);
	// Identity travels for the sidecar's own logging, never for authorisation:
	// the engine has already gated the request before reaching here.
	form.set('entity_name', req.entityName);
	form.set('user_id', String(req.userId));
	return form;
}

/**
 * Why a submission that produced no parsed body failed, in one line for the
 * operator.
 *
 * The SUBMIT side only ever needs the message: a submit that failed IS terminal
 * — nothing was started, so there is no job to keep waiting for. That is the
 * whole difference from `pollTransportStatus`, which must decide between "gone"
 * and "hiccup" because on the poll side a job may well still be running.
 */
function submitFailureMessage(httpStatus: number | null): string {
	return httpStatus === null ? 'the transcriber did not answer' : `transcriber HTTP ${httpStatus}`;
}

/** The job id the sidecar answered with, or null when it named none. */
function submittedJobId(body: unknown): string | number | null {
	const id = (body as { id?: string | number }).id;
	return id === undefined || id === null ? null : id;
}

/**
 * A transcriber call that THREW — this engine's and babel's (transcription_asr.ts
 * imports these from here: the reverse import would close a cycle). Each catch
 * reports the thrown value at this site (`reportIssue`: the log line, with the
 * request id) and answers the issue's registered sentence — or, for the SSRF guard's
 * refusal, the long-published `INVALID_TRANSCRIBER_URL` (the guard's own text names
 * the address it refused — an oracle). The outcome, which a background poll folds
 * into its job result, never carries the thrown text (P2-23).
 */
export const TRANSCRIBER_FAILURE: ReportIssueSite = {
	subsystem: 'tool_transcription',
	code: 'tool.dependency_unavailable',
};
export const INVALID_TRANSCRIBER_URL = 'invalid transcriber URL';
const PRIVATE_TRANSCRIBER_REFUSED = `${INVALID_TRANSCRIBER_URL} (a private/loopback address needs DEDALO_TRANSCRIBER_ALLOW_PRIVATE_HOSTS=true)`;

/** What a thrown sidecar call answers: logged here, its raw text never in the sentence. */
function sidecarRefusal(thrown: unknown): TranscribeResult {
	const issue = reportIssue(thrown, TRANSCRIBER_FAILURE);
	const msg = isSsrfRefusal(thrown) ? policyRefusalSentence(thrown) : issue.message;
	return { ok: false, msg };
}

/** The sentence of a refused address: a private one names the key that allows it. */
function policyRefusalSentence(error: unknown): string {
	const reason = (error as { coordinates?: { reason?: unknown } }).coordinates?.reason;
	return reason === 'private_host' ? PRIVATE_TRANSCRIBER_REFUSED : INVALID_TRANSCRIBER_URL;
}

/**
 * Submit a job to the on-premise engine: the audio bytes, the language and the
 * model, in one multipart POST. Returns the sidecar's job id as the pid, so the
 * rest of the pipeline (the client poll, the background completion poll, the
 * write-back) is byte-for-byte the same as for the external engine.
 */
/*
 * COVERAGE-EXEMPT — the PROVIDER CALL below (coverage plan §5.2; reason
 * registered in engineering/crap_coverage_exempt.json): it posts to a
 * third-party / sidecar service over the network. Never fetch in a test — a gate
 * would be non-hermetic and hostage to someone else's uptime. The pure halves in
 * these files (engine mapping, config resolution, URL safety, segment folding)
 * ARE gateable and are not covered by this exemption.
 */
export async function localAsrProvider(req: LocalTranscribeRequest): Promise<TranscribeResult> {
	const precondition = submitPrecondition(req);
	if (precondition.kind === 'refused') return { ok: false, msg: precondition.msg };

	try {
		const answer = await sidecarJson(
			endpoint(req.uri, 'jobs'),
			{
				method: 'POST',
				headers: authHeaders(req.key),
				body: await submitForm(req, precondition.audioPath),
			},
			SUBMIT_TIMEOUT_MS,
			SMALL_MAX_BYTES,
			req.lookup,
		);
		if (answer.kind === 'failed') {
			return { ok: false, msg: submitFailureMessage(answer.httpStatus) };
		}
		const pid = submittedJobId(answer.body);
		if (pid === null) return { ok: false, msg: 'transcriber returned no job id' };
		return { ok: true, pid, msg: 'ok' };
	} catch (error) {
		return sidecarRefusal(error);
	}
}

/**
 * WHAT THE SHARED COMPLETION POLL READS BACK (transcription_asr.ts): a NUMERIC
 * `status` — 1 nothing / 2 working / 3 done — plus what belongs to it. A reply
 * WITHOUT one is read as terminal (`Number(undefined)` is NaN), which is why
 * every branch of the poll below returns this shape and none returns a bare
 * failure.
 *
 * `unreachable` is carried SEPARATELY from the status because the two consumers
 * need opposite things from the same fact. The background completion loop must
 * keep waiting — the sidecar may still be working — while the CLIENT poll must
 * be able to say so: it fails only on `ok === false`, so a bare `{status:2}`
 * left a curator watching 'Processing' every four seconds, forever, against an
 * unplugged box, with nothing anywhere reporting the outage.
 */
interface PollStatus {
	status: 1 | 2 | 3;
	msg?: string;
	/** The poll never reached the sidecar (as opposed to it saying "still working"). */
	unreachable?: true;
	transcription_data?: { segments: TranscriptionSegment[] };
}

/**
 * THE JOB IS GONE vs THE BOX HICCUPED — a poll that got no parsed body,
 * translated into a status.
 *
 * The caller's loop reads any reply with no numeric `status` as terminal, so
 * returning a flat failure here abandoned a transcription still running on the
 * sidecar — a curator's hour of audio, dropped by one 30-second stall. Only
 * 404/410 actually says the job is not there; everything else is 'keep
 * waiting', and the loop's own attempt ceiling is what stops it going on
 * forever.
 */
function pollTransportStatus(httpStatus: number | null, pid: string): PollStatus {
	if (httpStatus === 404 || httpStatus === 410) {
		// SEC7-156: log sidecar job pid server-side only; never embed raw pid in client msg.
		emit({
			severity: 'warn',
			subsystem: 'local_asr',
			event: 'sidecar_job_gone',
			fields: { pid, http_status: httpStatus },
		});
		return { status: 1, msg: 'the transcriber no longer has this job' };
	}
	return {
		status: 2,
		unreachable: true,
		msg:
			httpStatus === null
				? 'the transcriber did not answer this poll — still waiting'
				: `transcriber HTTP ${httpStatus} on poll — still waiting`,
	};
}

/**
 * The sidecar's own job states, mapped onto the status codes the shared
 * completion poll understands:
 *   queued/running → 2 (keep waiting)
 *   done           → 3 + the segments
 *   error/unknown  → 1 (terminal, nothing to save)
 *
 * Segments are passed through with their `end` and `speaker` intact — the
 * paragraph grouper uses both, and dropping them here would silently cost the
 * transcript its structure.
 */
/** SEC7-156: log raw upstream error server-side; client wire door strips msg. */
function logSidecarJobError(state: string | undefined, error: string | undefined): void {
	if (!error) return;
	emit({
		severity: 'warn',
		subsystem: 'local_asr',
		event: 'sidecar_job_error',
		fields: { state: String(state), error: String(error) },
	});
}

function pollStateStatus(body: {
	state?: string;
	segments?: TranscriptionSegment[];
	error?: string;
}): PollStatus {
	if (body.state === 'queued' || body.state === 'running') return { status: 2 };
	if (body.state === 'done') {
		return {
			status: 3,
			transcription_data: { segments: Array.isArray(body.segments) ? body.segments : [] },
		};
	}
	logSidecarJobError(body.state, body.error);
	return {
		status: 1,
		msg: body.error ?? 'unknown transcriber state',
	};
}

/**
 * Poll a sidecar job. The two translations it needs — a transport failure into
 * "gone or hiccup", and a job state into a status code — are the two functions
 * above, so what is left here is the one call and the two arms of SidecarAnswer.
 */
export const localAsrStatusProvider: TranscriberStatusProvider = async (
	req: TranscriberStatusRequest & { lookup?: AsrLookup },
) => {
	if (!isSafeLocalAsrUrl(req.uri)) return { ok: false, msg: 'invalid transcriber URL' };

	try {
		const answer = await sidecarJson(
			endpoint(req.uri, `jobs/${encodeURIComponent(String(req.pid))}`),
			{ method: 'GET', headers: authHeaders(req.key) },
			POLL_TIMEOUT_MS,
			TRANSCRIPT_MAX_BYTES,
			req.lookup,
		);
		return answer.kind === 'failed'
			? pollTransportStatus(answer.httpStatus, String(req.pid))
			: pollStateStatus(
					answer.body as { state?: string; segments?: TranscriptionSegment[]; error?: string },
				);
	} catch (error) {
		return sidecarRefusal(error);
	}
};

/** The models the sidecar offers, for the UI's model picker. Empty on failure. */
export async function localAsrModels(
	uri: string,
	key: string,
): Promise<{ name: string; label?: string; languages?: string; notes?: string }[]> {
	if (!isSafeLocalAsrUrl(uri)) return [];
	return (await fetchLocalAsrModels(uri, key)) ?? [];
}

async function fetchLocalAsrModels(
	uri: string,
	key: string,
): Promise<{ name: string; label?: string; languages?: string; notes?: string }[] | null> {
	try {
		const answer = await sidecarJson(
			endpoint(uri, 'models'),
			{ headers: authHeaders(key) },
			MODELS_TIMEOUT_MS,
			SMALL_MAX_BYTES,
		);
		if (answer.kind === 'failed') return [];
		const body = answer.body as { models?: { name?: string }[] };
		return Array.isArray(body.models)
			? (body.models.filter((model) => typeof model.name === 'string') as { name: string }[])
			: [];
	} catch (error) {
		reportDegraded('transcription', 'local_asr_models_failed', error);
		return null;
	}
}
