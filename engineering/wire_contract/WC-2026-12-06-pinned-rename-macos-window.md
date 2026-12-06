# WC-2026-12-06-pinned-rename-macos-window — the by-path fallback of a cross-directory pinned rename is a recorded platform limit; a swap in its window is detected and refused

- **Date:** 2026-12-06 (owner ruling 2026-12-06 #4; RCX-113 residual; lane W8).
- Code: `publication/site_builder/src/provision/pinned_path.ts` `renamePinned` (the fallback
  branch), header HONEST LIMIT — THE macOS WINDOW; gate seams `PinOptions.byHandle`,
  `PinOptions.onRenameWindow` (GATES ONLY).
- Related: pubhost review2 #1 (source-side swap-after-pin row), closed in fd639e3387.

## Shape before

A rename across two directories where `/proc/self/fd` is missing (a developer's macOS; never a
provisioned host, which needs systemd — a Linux host without /proc is refused) proved the source
directory's dev+ino by path, then renamed by path. A swap of the source directory between that
proof and `rename(2)` moved an entry from wherever the swapped-in link pointed, and the door
reported success.

## Shape after

Production Linux is unchanged: the source is renamed through `/proc/self/fd/<fd>/<name>`
(renameat on the pinned inode, no window). The fallback still cannot PREVENT a swap in the window
(Node has no `renameat`; macOS has no handle path): that is the accepted platform limit. It now
DETECTS one: the source entry's dev+ino is read before the directory proof, and the entry the
rename delivered is read after it, by bare name in the pinned destination. A mismatch (even a
swap that was swapped back) throws
`apply: refusing '<from>': '<dir>' was replaced during the rename — '<to>' may now hold an entry
from outside the tree: inspect it before anything else runs`. The moved entry is left where it is
(never deleted: it may be a root file) for the operator to inspect.

No wire key changes; one new refusal text on the provisioner's CLI.

## Gates

`publication/site_builder/tests/provision_host_io.test.ts` row "THE macOS WINDOW": drives the
fallback on every platform (`byHandle: false`, platform `darwin`), so Linux CI judges it too; a
clean fallback rename passes; a swap inside the window (`onRenameWindow`) throws the refusal naming
the destination. Mutants red: post-rename proof removed; window hook moved before the directory
proof. Linux run (CI image definition with acl, uid 1001): green.

## Addendum 2026-12-06 — the reference is the pinned directory's own entry (review of 1d9bcca543 #2–#5)

The reference dev+ino was read by multi-component PATH before the directory proof, so a swap
before that read, undone for the proof and redone in the window, made the reference the outside
twin and passed. It is now read by BARE NAME in the pinned source directory (`entryIdentity`),
right after the source walk and before the target walk — the `fstatat(dirfd, name)` of the
header's law: no path can redirect it. A swap anywhere between that read and the delivered-entry
read (before the proof and swapped back, in the window, or undone after the rename) is refused.
A missing source entry in the fallback refuses with `'<from>' does not exist` (code ENOENT), as
the walk does. New GATES-ONLY seams `onEntryRead` (before the reference read) and `onRenamed`
(after the rename, before the proof); a census row proves no production caller passes
PinOptions or a platform. Gates (`provision_host_io.test.ts`): "THE macOS WINDOW, swapped back"
(three-swap + ABA rows), "THE GATES-ONLY SEAMS" (census + 5 planted). Mutants red: reference by
path; delivered check replaced by a source-directory re-check; census disabled.

## Addendum 2026-12-06 — review of 61fbefb4c6 (S3 #2)

The GATES-ONLY options are now a structure, not a spelling census. Every pinned door resolves
its options through `optionsOf` (`publication/site_builder/src/provision/pinned_path.ts`). It
accepts no options (an empty object, the production path) or a pin registered by `gatePin`
(frozen, WeakSet). Anything else throws "gates-only options (…) reached a door from a caller
that is not a gate — refused", whatever the spelling, alias or wrapper. `renamePinned` lost its
4th `platform` parameter: the platform is a gate pin's `platform` field.

Gate: `tests/provision_host_io.test.ts`.
- Unregistered options at every door throw.
- An import census proves no `src/` module reaches `gatePin`: named, aliased, multi-line,
  namespace, dynamic `import()`/`require`, re-export or a bare name. Each form is a planted
  control and goes red; the production import is the clean control.

Mutants red: optionsOf admits anything; census misses the aliased binding.
