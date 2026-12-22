/**
 * Media-import matchers (PHP tool_import_files::get_media_section_match_from_souce
 * / get_media_section_match) — match an uploaded file to existing records by the
 * filename stored in a "target_filename" component.
 *
 * The basename comparison (extension-stripped, PHP pathinfo()['filename']) is the
 * pure, tested core; the DB walks (relation locators / value search) live in the
 * tool module.
 */

import { DedaloError } from '../errors/index.ts';
import { isValidName } from '../security/name_grammar.ts';

/** PHP pathinfo($path)['filename']: strip directory AND the final extension. */
export function fileBasename(path: string): string {
	const noDir = path.replace(/^.*[\\/]/, '');
	const dot = noDir.lastIndexOf('.');
	return dot > 0 ? noDir.slice(0, dot) : noDir;
}

/** Whether an uploaded file name matches a stored value by extension-stripped basename. */
export function basenamesMatch(storedValue: string, uploadedFullName: string): boolean {
	return fileBasename(storedValue) === fileBasename(uploadedFullName);
}

/**
 * A named-processor registry (PHP file_processor's SEC-053 dynamic include of
 * per-tool scripts, collapsed here to an allowlist of registered functions —
 * "only registered names run"). A processor transforms a staged file before
 * ingest; the dispatch + allowlist enforcement are what matter (an
 * unregistered name is refused, never executed).
 */
export interface FileProcessorOutput {
	/** The processor's own staged output file name, in the SAME staging dir as its source. */
	tmpName: string;
	/**
	 * The display name recorded for this output's media file (e.g.
	 * `<stem>_crop-0.<ext>`) — the human name the ingest stores, like PHP's
	 * set_media_file `name`. NOT what the target_filename role writes: that role
	 * records the ORIGINAL upload name (PHP crop_50 parity — see preparePortalUnit
	 * in tool_import_files' index.ts).
	 */
	fileName: string;
	/**
	 * The PORTAL component tipo this output must be added through, on the
	 * file's HOST record (no new top-level record — PHP crop_50 :139-148 uses
	 * the caller's own `section_id` for every `custom_arguments` destination).
	 * When set, the per-file loop adds one child through this exact portal
	 * (`import_files()`'s `preparePortalUnit`) instead of choosing one. Omit it
	 * for a processor whose outputs should go through the ordinary
	 * component_option path instead.
	 */
	portalComponentTipo?: string;
}

/**
 * A processor's input carries the file (`file_name`, `file_path`, `key_dir`), the
 * caller (`user_id`, `section_tipo`) and `section_id`: the HOST record's id when it
 * exists before the import, `null` when the import CREATES it — then it is born in
 * the file's one transaction, after the processor ran (RCZ-117).
 */
export type FileProcessor = (input: Record<string, unknown>) => Promise<{
	ok: boolean;
	message: string;
	/**
	 * A processor that SPLITS one upload into several new files (crop_50: one
	 * photo -> obverse + reverse) reports them here instead of transforming the
	 * source in place. The `import_files` per-file loop then runs each output
	 * through the ordinary portal + role + ingest path, exactly as if it had
	 * been uploaded directly — in the file's ONE transaction whenever an output
	 * adds a portal child or the host is created by the import (outputs with no
	 * portal on an existing host are rehearsed and written one by one, as an
	 * ordinary file is); the ingests follow the commit, each tried. The
	 * processor only ever produces files, it never creates a record itself.
	 */
	outputs?: FileProcessorOutput[];
}>;

const FILE_PROCESSORS = new Map<string, FileProcessor>();

/** Register a named processor (name must match ^[A-Za-z_][A-Za-z0-9_]{0,63}$). */
export function registerFileProcessor(name: string, fn: FileProcessor): void {
	if (!isValidName('asciiIdent64', name)) {
		throw new DedaloError('internal.invariant', {
			message: `invalid processor name: ${name}`,
		});
	}
	FILE_PROCESSORS.set(name, fn);
}

export function getFileProcessor(name: string): FileProcessor | null {
	if (!isValidName('asciiIdent64', name)) return null;
	return FILE_PROCESSORS.get(name) ?? null;
}
