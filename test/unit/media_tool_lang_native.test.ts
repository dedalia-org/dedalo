/**
 * RCY-062 / RCY-064 — THE ONE LANG RULE of a media tool request (tool_support.ts
 * mediaToolLang): the ONTOLOGY decides whether the media has a language, never the
 * payload. A non-translatable component's identity lang is null whatever the caller
 * sends (the client sends 'lg-nolan'; an MCP caller may send anything); a translatable
 * one takes the caller's lang only when it is a project language, falls back to the
 * request's data lang on an absent or neutral lang, and refuses anything else — never
 * a master stored under a language nobody reads.
 */

import { describe, expect, test } from 'bun:test';
import { config } from '../../src/config/config.ts';
import { mediaToolLang } from '../../src/core/media/tool_support.ts';
import { runWithRequestLangs } from '../../src/core/resolve/request_lang.ts';
import { refusalOfSync } from '../helpers/refusal.ts';

const projectLang = config.menu.projectsDefaultLangs[0] as string;

describe('mediaToolLang (RCY-062/064)', () => {
	test('non-translatable: null, whatever the caller sends', () => {
		for (const sent of [undefined, null, 'lg-nolan', projectLang, 'lg-zzz', 42]) {
			expect(mediaToolLang(false, sent), String(sent)).toBeNull();
		}
	});

	test("translatable: a project lang is kept; absent or 'lg-nolan' is the request's data lang", () => {
		expect(mediaToolLang(true, projectLang)).toBe(projectLang);
		runWithRequestLangs({ applicationLang: projectLang, dataLang: projectLang }, () => {
			expect(mediaToolLang(true, undefined)).toBe(projectLang);
			expect(mediaToolLang(true, 'lg-nolan')).toBe(projectLang);
		});
	});

	test('translatable: a lang outside the project languages is REFUSED, not stored', () => {
		for (const sent of ['lg-zzz', 'lg-abcdefghijklm', 'spa', 42]) {
			expect(refusalOfSync(() => mediaToolLang(true, sent)).code, String(sent)).toBe(
				'request.invalid_options',
			);
		}
	});
});
