# WC-2026-11-30-posterframe-extension-server-owned — a staged file is bound under the extension the server owns, never the client's

- **Date:** 2026-11-30 (RC deep audit 0b8b88f8e0, RCX-003 S1 + RCX-252 S3).
- **Decision:** a staged upload reaches the media tree only under an extension the SERVER owns
  and the bytes verify as. A client field may still be relayed, but only as a check.
- **Shape before:**
  - `dd_component_3d_api:move_file_to_dir` required `options.file_data.{name,key_dir,tmp_name}`
    and named the posterframe by the suffix of `file_data.name` (any `[a-z0-9]+`), so `a.svgz` /
    `a.rdf` / `a.atom` stored a staged SVG/XML as an inline active document;
  - the media action door accepted any `source.tipo` of the right model with any
    `source.section_tipo`, so a rule-granted section (`dd655` presets) carried a foreign
    component_3d;
  - the master ingest (`tool_upload process_uploaded_file`, `tool_import_files`, the MCP media
    tool, every `ingestAndPersist` caller) archived under `file_data.extension`, never compared
    with the staged name the receiver verified.
- **Shape after:**
  - `move_file_to_dir` requires `options.file_data.{key_dir,tmp_name}` (+ `target_dir`);
    `file_data.name` is IGNORED. The posterframe is stored at `DEDALO_AV_POSTERFRAME_EXTENSION`
    (a closed set, jpg/jpeg/png/webp, enforced when config loads: any other value STOPS THE
    BOOT naming the key — the catalog `choices`), and staged bytes that do not
    verify as it are refused `media.upload_rejected` (400), nothing moved. The refusal sentence
    for missing options reads `options.target_dir and options.file_data.{key_dir,tmp_name} are
    required`;
  - every media context (component API and media tools) refuses a component that is not a node
    of `section_tipo` (virtual-aware): `request.invalid_tipo` (400);
  - the ingest's extension is the staged name's suffix; a `file_data.extension` that contradicts
    it is refused `media.invalid_extension` (400) and the staged file stays where it was. The
    ingest does NOT re-read the bytes: the receiver verified them at upload time against that
    same suffix (`stagedTmpName` keeps it), so binding by the suffix binds what was verified.
  - READ-PATH CONSEQUENCE: every av/3d read builds the posterframe URL through the same
    `mediaSegmentExtension`. Before, an off-list configured value (e.g. `gif`) was served as-is;
    now it cannot reach the read path — the boot refuses it. Should config be mutated past load,
    the backstop answers `internal.invariant` (an operator fault), never a caller 400.
- **Compatibility:** the shipped client always sends a jpg canvas snapshot named `…jpg` and relays
  the receiver's own `file_data.extension`; neither changes behaviour for it. A caller that
  relied on renaming a staged file by extension is refused, by design.
- **Gates:** `test/unit/media_bind_extension_native.test.ts` (extension matrix over every media
  model, posterframe SVG refusal under four names, the off-list configured posterframe refused at
  config load and by the backstop, ingest mismatch refusal, the dd655 containment attack through
  the component API handler AND the media tool door), `test/unit/media_action_context_native.test.ts`
  (the options refusal sentence). TS-native; no oracle fixture involved.
