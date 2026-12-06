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
