/**
 * Unit gate — the install language catalog + derivation (DEC-19 lang config).
 * Pure, no DB. Covers: the catalog = the UI-label catalog files, default (lg-eng +
 * lg-spa) when absent, refuse on empty/invalid, default interface/data
 * membership, and the derived map/array shapes.
 */

import { describe, expect, test } from 'bun:test';
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import {
	deriveLangConfig,
	INSTALL_DEFAULT_LANG_CODES,
	INSTALL_LANG_CATALOG,
	INSTALL_LANG_CODES,
} from '../../src/core/install/lang_catalog.ts';
import { getAlpha2FromCode, ownAlpha2FromCode } from '../../src/core/resolve/lang_names.ts';

const LABEL_CATALOG_DIR = join(import.meta.dir, '../../src/core/labels/catalog');

describe('install lang catalog', () => {
	test('the install catalog is EXACTLY the shipped UI-label catalogs (every translated lang is offered)', () => {
		const shipped = readdirSync(LABEL_CATALOG_DIR)
			.filter((name) => /^lg-[a-z0-9_]+\.json$/.test(name))
			.map((name) => name.slice(0, -'.json'.length))
			.sort();
		expect(shipped.length).toBeGreaterThan(0);
		expect([...INSTALL_LANG_CODES].sort()).toEqual(shipped);
		for (const code of INSTALL_LANG_CODES) expect(INSTALL_LANG_CATALOG[code]).toBeTruthy();
	});

	test('every language offered, in the manual, or known to the client has its ISO 639-1 code (RDA-921)', () => {
		// a language with none is dropped by the RDF import and held back by the RDF publication
		const manual = readFileSync(join(import.meta.dir, '../../src/config/catalog/langs.ts'), 'utf8');
		const inManual = [...manual.matchAll(/^>\| (lg-[a-z]+) \|/gm)].map(
			(match) => match[1] as string,
		);
		expect(inManual).toContain('lg-ces');
		const unmapped = [...INSTALL_LANG_CODES, ...inManual].filter(
			(code) => getAlpha2FromCode(code) === null,
		);
		expect(unmapped).toEqual([]);
		const client = JSON.parse(
			readFileSync(join(import.meta.dir, '../../client/dedalo/core/common/js/lang.json'), 'utf8'),
		) as { dd_lang: string; tld2?: string }[];
		const twoLetter = client.filter(({ tld2 }) => tld2?.length === 2);
		expect(twoLetter.length).toBeGreaterThan(100);
		const differ = twoLetter.filter(({ dd_lang, tld2 }) => getAlpha2FromCode(dd_lang) !== tld2);
		// Bokmål travels as Norwegian, as PHP mapped it
		expect(differ.map(({ dd_lang }) => dd_lang)).toEqual(['lg-nob']);
		// the whole ISO 639-1 set but 'nb' (Bokmål, above) and the withdrawn 'sh' / 'bh'
		const iso = (
			'aa ab ae af ak am an ar as av ay az ba be bg bi bm bn bo br bs ca ce ch co cr cs cu cv cy da de dv dz ' +
			'ee el en eo es et eu fa ff fi fj fo fr fy ga gd gl gn gu gv ha he hi ho hr ht hu hy hz ia id ie ig ii ' +
			'ik io is it iu ja jv ka kg ki kj kk kl km kn ko kr ks ku kv kw ky la lb lg li ln lo lt lu lv mg mh mi ' +
			'mk ml mn mr ms mt my na nd ne ng nl nn no nr nv ny oc oj om or os pa pi pl ps pt qu rm rn ro ru rw sa ' +
			'sc sd se sg si sk sl sm sn so sq sr ss st su sv sw ta te tg th ti tk tl tn to tr ts tt tw ty ug uk ur ' +
			'uz ve vi vo wa wo xh yi yo za zh zu'
		).split(' ');
		const letters = [...'abcdefghijklmnopqrstuvwxyz'];
		const mapped = new Set(
			letters.flatMap((a) =>
				letters.flatMap((b) => letters.map((c) => getAlpha2FromCode(`lg-${a}${b}${c}`))),
			),
		);
		expect(iso.length).toBe(182);
		expect(iso.filter((code) => !mapped.has(code))).toEqual([]);
		// two names for one language: one of them owns the code (an element name of the xml writer)
		expect([ownAlpha2FromCode('lg-zho'), ownAlpha2FromCode('lg-chi')]).toEqual(['zh', null]);
	});

	test('absent langs → the default languages (lg-eng, lg-spa), no errors', () => {
		const r = deriveLangConfig({});
		expect(r.errors).toEqual([]);
		// The default is English + Spanish, literally — every other catalog language
		// is optional, offered but never on by default.
		expect([...INSTALL_DEFAULT_LANG_CODES]).toEqual(['lg-eng', 'lg-spa']);
		expect(r.projectsDefaultLangs).toEqual(['lg-eng', 'lg-spa']);
		expect(Object.keys(r.applicationLangs)).toEqual(['lg-eng', 'lg-spa']);
		// the default is a strict subset of what the installer offers
		expect(INSTALL_LANG_CODES.length).toBeGreaterThan(INSTALL_DEFAULT_LANG_CODES.length);
		// map carries the labels
		expect(r.applicationLangs['lg-eng']).toBe(INSTALL_LANG_CATALOG['lg-eng']);
		// defaults fall to the first catalog code
		expect(r.applicationLangsDefault).toBe('lg-eng');
		expect(r.dataLangDefault).toBe('lg-eng');
		expect(r.structureLang).toBe('lg-spa');
	});

	test('picked subset drives BOTH the map and the code list (consistent)', () => {
		const r = deriveLangConfig({
			langs: ['lg-spa', 'lg-cat'],
			appLangDefault: 'lg-cat',
			dataLangDefault: 'lg-spa',
		});
		expect(r.errors).toEqual([]);
		expect(r.projectsDefaultLangs).toEqual(['lg-spa', 'lg-cat']);
		expect(r.applicationLangs).toEqual({ 'lg-spa': 'Castellano', 'lg-cat': 'Català' });
		expect(r.applicationLangsDefault).toBe('lg-cat');
		expect(r.dataLangDefault).toBe('lg-spa');
	});

	test('comma string input is accepted and de-duped', () => {
		const r = deriveLangConfig({ langs: 'lg-eng, lg-spa , lg-eng' });
		expect(r.errors).toEqual([]);
		expect(r.projectsDefaultLangs).toEqual(['lg-eng', 'lg-spa']);
	});

	test('EXPLICIT empty set → error (never silently ship all)', () => {
		expect(deriveLangConfig({ langs: [] }).errors.length).toBeGreaterThan(0);
		expect(deriveLangConfig({ langs: '' }).errors.length).toBeGreaterThan(0);
	});

	test('a code outside the catalog → error', () => {
		const r = deriveLangConfig({ langs: ['lg-eng', 'lg-zzz'] });
		expect(r.errors.some((e) => e.includes('lg-zzz'))).toBe(true);
	});

	test('a malformed code → error', () => {
		const r = deriveLangConfig({ langs: ['english'] });
		expect(r.errors.some((e) => e.includes('english'))).toBe(true);
	});

	test('a default DATA language not in the picked set → error', () => {
		const r = deriveLangConfig({ langs: ['lg-eng'], dataLangDefault: 'lg-spa' });
		expect(r.errors.some((e) => e.includes('lg-spa'))).toBe(true);
	});

	test('a default INTERFACE language not in the picked set → error', () => {
		const r = deriveLangConfig({ langs: ['lg-eng'], appLangDefault: 'lg-spa' });
		expect(r.errors.some((e) => e.includes('lg-spa'))).toBe(true);
	});
});
