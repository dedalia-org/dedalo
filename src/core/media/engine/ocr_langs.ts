/**
 * OCR LANGUAGES — the OCR door's refusal (requireTesseractModel) and the host
 * probe of installed models. The map itself is ./ocr_lang_table.ts (pure, read by
 * the installer's root process too); this module spawns, so it reads config.
 */

import { accessSync, constants, statSync } from 'node:fs';
import { DedaloError } from '../../errors/dedalo_error.ts';
import { isValidName } from '../../security/name_grammar.ts';
import { tesseractModelFor } from './ocr_lang_table.ts';
import { runBinary } from './spawn.ts';

/** The Tesseract model for a Dédalo language — REFUSING loudly when there is none. */
export function requireTesseractModel(dedaloLang: string): string {
	const model = tesseractModelFor(dedaloLang);
	if (model === null) {
		throw new DedaloError('request.invalid_options', {
			message: `ocr: no Tesseract language model for '${dedaloLang}'`,
			publicMessage: 'OCR is not available for this language.',
		});
	}
	return model;
}

// -------- host probe (system_info) --------
// Lives HERE, under src/core/media, not in the API handler: no handler spawns a
// binary itself (magick_policy_tripwire, "no API handler spawns a converter").

/** A regular file this process may execute (never just "a path is set"). */
export function isExecutableFile(path: string): boolean {
	if (path === '') return false;
	try {
		if (!statSync(path).isFile()) return false;
		accessSync(path, constants.X_OK);
		return true;
	} catch {
		return false;
	}
}

/** Bounded: `--list-langs` answers in milliseconds; a hung binary must not hang the panel. */
const LIST_LANGS_TIMEOUT_MS = 10_000;

/**
 * How long one `--list-langs` answer is reused (RCD-39). The probe sits behind an
 * authenticated, unthrottled call (get_system_info) and the upload OCR door: one
 * fork per call let N parallel requests fork N un-niced processes. A minute bounds
 * the fork rate to one per binary per minute while a language pack installed
 * after boot is still seen within that minute.
 */
export const TESSERACT_LIST_LANGS_TTL_MS = 60_000;

/**
 * One in-flight-or-settled probe: callers inside the TTL share its promise
 * (single-flight). `startedAt` is on the MONOTONIC clock (performance.now): a
 * wall-clock step backwards must not stretch the TTL.
 */
interface ListLangsProbe {
	tesseractPath: string;
	startedAt: number;
	models: Promise<Set<string>>;
}

/**
 * The last probe. ONE slot, keyed by the binary path (config-stable: a host
 * fact, never a user, a session or a language). A failed probe (empty set) is
 * memoized like a good one: a broken binary must not fork per call either. A
 * REJECTED spawn (Bun.spawn throwing ENOENT/EACCES/ETXTBSY, e.g. mid package
 * upgrade) is folded into that empty set too, so the memo never holds a
 * rejected promise that would fail every caller for the whole TTL.
 */
let lastListLangsProbe: ListLangsProbe | null = null;

/**
 * The probe a caller at `now` may share: same binary, started inside the TTL. A
 * `now` BEFORE the probe started (a clock that stepped back) is expired, never
 * reused: the bound is "within a minute", whatever the clock did.
 */
function reusableProbe(tesseractPath: string, now: number): ListLangsProbe | null {
	const probe = lastListLangsProbe;
	if (probe === null || probe.tesseractPath !== tesseractPath) return null;
	const elapsed = now - probe.startedAt;
	return elapsed >= 0 && elapsed < TESSERACT_LIST_LANGS_TTL_MS ? probe : null;
}

/** The bare model names (`spa`, `chi_sim`) of a `--list-langs` output; headers never match. */
function parseListLangs(output: string): Set<string> {
	const models = new Set<string>();
	for (const line of output.split('\n')) {
		const name = line.trim();
		if (isValidName('lowerIdent', name)) models.add(name);
	}
	return models;
}

/**
 * The Tesseract models installed on this host (`tesseract --list-langs`), or an
 * empty set when the binary is missing or fails. Tesseract 4/5 print the list on
 * stdout under a `List of available languages …` header; older builds used
 * stderr — both are read, and only bare model names (`spa`, `chi_sim`) count
 * (the header and `script/Latin` entries never match).
 *
 * Single-flight + TTL (RCD-39): every caller inside TESSERACT_LIST_LANGS_TTL_MS
 * of a probe of the SAME binary shares that probe — concurrent callers await the
 * one in-flight spawn. Each caller gets its own copy of the set. Never rejects: a
 * spawn that throws answers the empty set. `now` is a MONOTONIC clock seam
 * (performance.now ms) for the gate.
 */
export async function installedTesseractModels(
	tesseractPath: string,
	now: number = performance.now(),
): Promise<Set<string>> {
	if (!isExecutableFile(tesseractPath)) return new Set();
	let probe = reusableProbe(tesseractPath, now);
	if (probe === null) {
		// The spawn stays IN this function: it is magick_policy_tripwire's census key.
		const models = runBinary([tesseractPath, '--list-langs'], {
			nice: false,
			timeoutMs: LIST_LANGS_TIMEOUT_MS,
		})
			.then((result) =>
				result.ok ? parseListLangs(`${result.stdout}\n${result.stderr}`) : new Set<string>(),
			)
			.catch(() => new Set<string>());
		probe = { tesseractPath, startedAt: now, models };
		lastListLangsProbe = probe;
	}
	return new Set(await probe.models);
}

/** The application langs whose Tesseract model is installed, in application order. */
export function ocrLangsOf(
	applicationLangs: readonly string[],
	installed: ReadonlySet<string>,
): string[] {
	return applicationLangs.filter((lang) => {
		const model = tesseractModelFor(lang);
		return model !== null && installed.has(model);
	});
}
