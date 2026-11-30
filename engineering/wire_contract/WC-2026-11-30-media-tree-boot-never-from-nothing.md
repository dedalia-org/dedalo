# WC-2026-11-30-media-tree-boot-never-from-nothing — boot repairs an installed media tree, never creates one; external tree entries refused under the test seam

- **Date:** 2026-11-30 (RC deep audit 0b8b88f8e0, RCX-097 W6 reviews 6–7).
- **Decision:** the boot pass (`provisionMediaTreeAtBoot`, `src/server.ts`) REPAIRS a media tree
  and never INSTALLS one. Installing the tree is the installer's job (`install/directories.ts`
  `checkDirectories` → `provisionMediaTree`, unchanged).
- **Shape before:** boot ran `provisionMediaTree({create:true})` on any configured root. A
  missing root or a bare directory (an unmounted volume's mount point; Docker's auto-created
  bind source) received the whole tree at every start. A restore's `counters_media` reconcile
  (WC-2026-11-30-counters-media-suspect-held) then read the invented empty tree as clean
  evidence, so its EMPTY rule could not fire after any boot.
- **Shape after:**
  - "installed" = at least one media type folder (`media/type_folders.ts mediaTypeFolders`,
    derived from the media types, the SAME list the reconcile walks) is a directory;
  - a root that is not installed: boot creates NOTHING, logs one `console.error` line
    `[media tree] boot created NOTHING: <reason>. Mount the media volume and restart; on a new
    install, run the installer …`, and returns a report `{created:[], result:false,
    problems:[{path:'', kind:'bare_root', severity:'error', detail:<reason>}]}`. Never a
    throw, never a refused boot (S1-15 unchanged);
  - the reason carries a DEVICE HINT (`stat().dev` of the root vs its parent): same device →
    "if the media lives on its own volume, that volume is NOT mounted (on a single-disk
    install, the tree was never installed)"; own device → "a mounted volume that holds no media
    tree". The hint strengthens the message and decides nothing: a single-disk install is
    legitimate. mountinfo (`processes_mount.ts`) is not used — it lists only what IS mounted,
    so it cannot name a missing volume;
  - a partial tree (≥ 1 type folder) is repaired exactly as before;
  - `MediaTreeProblemKind` gains `bare_root` (boot only) and `refused` (test seam only, below).
    The installer's `check_directories` `mediaTree.problems[].kind` can carry `refused` only
    under the test seam; no production response changes.
  - TEST SEAM (FILE-write law): with `DEDALO_TEST_MEDIA_ROOT` armed, an EXTERNAL tree entry (an
    absolute `DEDALO_TOOL_EXPORT_FOLDER_PATH` outside the root) is created only under a
    directory carrying the `.dedalo_test_media` marker (the path or an ancestor); otherwise one
    `refused` error, nothing written. Only the root was marker-checked before.
  - The suite builds an INSTALLED root: `test:db:setup` provisions it through
    `provisionMediaTree` and exits 1 on any error-severity problem (never `ready` over a
    half-built root); `restore_door_native` provisions `config.media.testRoot` in `beforeAll`
    and throws with the problems when the report fails.
- **Compatibility:** an existing install is unaffected (its tree holds type folders). A NEW
  install whose operator points `MEDIA_PATH` at an empty directory and starts the server without
  the installer now gets the error line instead of a tree — run the installer.
- **Gates:** `test/unit/media_tree_provision_native.test.ts` "repair, never install": an empty
  root at boot creates nothing, reports `bare_root`, logs the line (red on the old boot); a
  missing root is not created; a partial tree is repaired. `media_counter_reconcile_native`:
  after a boot on a bare root the reconcile still holds it EMPTY.
  `test_media_root_tripwire` RULE 2: an external export folder under no marked root is
  `refused`, the volume stays empty, the root's tree is still provisioned; a marked volume is
  the control. Mutants red: boot bare check removed (3 legs), `some`→`every` in the installed
  test (4), external refusal removed (1). TS-native; no oracle fixture involved.
