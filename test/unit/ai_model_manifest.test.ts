/**
 * MODEL COMPLETION MANIFEST GATE.
 *
 * "The file exists and is not empty" is not "the file is complete": a download
 * killed mid-file leaves a non-zero partial that curl's own resume then skips,
 * and the browser dies inside the ONNX runtime with a protobuf parse error the
 * archivist cannot act on. The manifest is what makes completion knowable.
 */

import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import {
	expectedDigest,
	expectedSize,
	forgetFile,
	MANIFEST_FILE,
	readManifest,
	recordFileComplete,
} from '../../src/core/model_store/model_manifest.ts';

const MODEL = 'onnx-community/whisper-tiny-TEST';
let store = '';

beforeAll(() => {
	store = mkdtempSync(join(tmpdir(), 'dd_model_manifest_'));
	mkdirSync(join(store, MODEL, 'onnx'), { recursive: true });
});

afterAll(() => {
	if (store !== '') rmSync(store, { recursive: true, force: true });
});

describe('the manifest records completion', () => {
	test('an unseeded model has an empty manifest and no expected sizes', () => {
		expect(readManifest(store, MODEL)).toEqual({ files: {} });
		expect(expectedSize(store, MODEL, 'config.json')).toBeNull();
	});

	test('a recorded file yields its expected size', () => {
		recordFileComplete(store, MODEL, 'config.json', 42);
		expect(expectedSize(store, MODEL, 'config.json')).toBe(42);
		expect(existsSync(join(store, MODEL, MANIFEST_FILE))).toBe(true);
	});

	test('a second record does not erase the first', () => {
		recordFileComplete(store, MODEL, 'onnx/encoder_model.onnx', 1024);
		expect(expectedSize(store, MODEL, 'config.json')).toBe(42);
		expect(expectedSize(store, MODEL, 'onnx/encoder_model.onnx')).toBe(1024);
	});

	test('a corrupt manifest reads as empty, never throws', () => {
		const other = 'onnx-community/whisper-broken-TEST';
		mkdirSync(join(store, other), { recursive: true });
		writeFileSync(join(store, other, MANIFEST_FILE), 'not json{');
		expect(readManifest(store, other)).toEqual({ files: {} });
		expect(expectedSize(store, other, 'config.json')).toBeNull();
	});

	test('forgetting a file drops its claim without asserting a false one', () => {
		recordFileComplete(store, MODEL, 'onnx/decoder_model_merged.onnx', 2048);
		forgetFile(store, MODEL, 'onnx/decoder_model_merged.onnx');
		expect(expectedSize(store, MODEL, 'onnx/decoder_model_merged.onnx')).toBeNull();
		// the siblings' claims survive
		expect(expectedSize(store, MODEL, 'config.json')).toBe(42);
	});

	test('a VERIFIED record carries the digest and revision; a size-only record replaces it', () => {
		const sha256 = 'f'.repeat(64);
		const revision = '0'.repeat(40);
		recordFileComplete(store, MODEL, 'tokenizer.json', 7, { sha256, revision });
		expect(expectedDigest(store, MODEL, 'tokenizer.json')).toBe(sha256);
		expect(readManifest(store, MODEL).files['tokenizer.json']).toEqual({
			size: 7,
			sha256,
			revision,
		});
		// "verified" is never inherited: a later size-only claim describes the
		// file as it is NOW and drops the digest with it.
		recordFileComplete(store, MODEL, 'tokenizer.json', 8);
		expect(expectedDigest(store, MODEL, 'tokenizer.json')).toBeNull();
		expect(expectedSize(store, MODEL, 'tokenizer.json')).toBe(8);
	});

	test('an unsafe model id or file never escapes the store', () => {
		// A REAL directory outside the store: an absent one refuses by itself (RDA-1667).
		const outside = mkdtempSync(join(dirname(store), 'dedalo_model_outside_'));
		const outsideId = `../${basename(outside)}`;
		const planted = join(outside, MANIFEST_FILE);
		try {
			recordFileComplete(store, outsideId, 'config.json', 1);
			expect(existsSync(planted)).toBe(false);

			const bytes = JSON.stringify({ files: { 'config.json': { size: 9 } } });
			writeFileSync(planted, bytes);
			expect(readManifest(store, outsideId)).toEqual({ files: {} });
			expect(expectedSize(store, outsideId, 'config.json')).toBeNull();
			forgetFile(store, outsideId, 'config.json');
			expect(readFileSync(planted, 'utf8')).toBe(bytes);
		} finally {
			rmSync(outside, { recursive: true, force: true });
		}
	});

	test('a manifest that itself holds an unsafe file name answers nothing for it', () => {
		const planted = 'onnx-community/whisper-planted-TEST';
		const claim = { size: 5, sha256: 'e'.repeat(64) };
		mkdirSync(join(store, planted), { recursive: true });
		writeFileSync(
			join(store, planted, MANIFEST_FILE),
			JSON.stringify({ files: { '../../etc/passwd': claim, 'config.json': claim } }),
		);
		expect(expectedSize(store, planted, 'config.json')).toBe(5); // CONTROL: it is read
		expect(expectedSize(store, planted, '../../etc/passwd')).toBeNull();
		expect(expectedDigest(store, planted, '../../etc/passwd')).toBeNull();
	});
});
