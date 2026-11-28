# WC-2026-11-28-translation-target-lang-law — automatic translation writes only a language the component can hold

- **Date:** 2026-11-28 (RC delta audit RCD-18, S2).
- **Decision:** none needed — write-path law fix; the save door's P0-7 installed-data-lang rule
  applied to the one writer that bypassed it.

## Shape before

`tool_lang` / `tool_lang_multi` `automatic_translation` checked `target_lang` for non-emptiness
only; `translateAndWrite` wrote the provider's items tagged `lang: target_lang` through
`persistRecordKeys` (+ one TM row), never through the save door's `assertInstalledWriteLang`. So
`ok:true` was answered — and a slice stored — for a code the installation does not declare (no
read reaches it; later saves were admitted into it by the stored-slice allowance), for
`lg-nolan` on a translatable component, and for any language on a component whose every save is
`lg-nolan` (neither translatable nor `with_lang_versions`).

## Shape after

`assertTranslationTarget` (`src/core/tools/translation.ts`) runs first in `translateAndWrite`,
before any read, provider call or write. Refused with `request.invalid_options` (nothing
written, no TM row, provider not called):

- `target_lang` = `lg-nolan` (public: `target_lang 'lg-nolan' is not a translation language`);
- `target_lang` not a declared data language — `assertInstalledDataLang(lang, 'target_lang')`,
  THE membership rule (public: `target_lang '<lang>' is not a data language of this installation`);
- a component with `savesInRequestLang` false (public: `This component is not translatable`).

A transliterable component (`with_lang_versions`, component_iri) still takes per-language
versions of its `lg-nolan` base. `source_lang` is NOT asserted: it is only read, and a stored
slice in a since-undeclared language is legitimate translation input. Every legal request is
byte-unchanged.

## Reason

A slice in a language no read reaches is ok:true data loss; a lang-tagged slice on a
non-translatable component is the same. The client offers the tool only on translatable
components with the installation's languages, so no client-built request changes.

## Gate reconciliation

`test/unit/translation_target_lang_native.test.ts` (suite `test3`: test52 translatable, test162
non-translatable, test166 transliterable; runtime-minted records): L1 `lg-qaa`, L2 `lg-nolan`,
L3 non-translatable — refused, provider uncalled, record byte-unchanged, zero TM rows (red on the
unfixed code: all three written); L4 non-vacuity — declared target and transliterable version
written. No parity fixture involved.
