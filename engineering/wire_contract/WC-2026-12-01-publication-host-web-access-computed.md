# WC-2026-12-01-publication-host-web-access-computed — the agent computes the web server's access; the panel reports it

- **Date:** 2026-12-01 (C10 install campaign, all three VMs; C9 F4, C8 S1 F1 before it).
- **Why:** the panel's *Media reachable by the web server* stayed `unknown`
  `unverified_owner_group`, and *Probe media* said `web_traversable: false`, on hosts where the
  web server's account reached the media through an access list (the `setfacl` lines the guided
  install prints) or a group. The agent read only the mode bits for others, so it answered a
  question the kernel does not ask. It cannot switch identity, but every fact the kernel decides
  by is readable to it: each directory's owner, group and mode, its POSIX access list
  (`getfacl`), and the account's uid and groups (`/etc/passwd`, `/etc/group`). It now computes
  the kernel's discretionary rule (owner → named user under the mask → owning/named groups
  under the mask → others) for the web server's account through every level from `/` down to
  `.publication/pub` of the root's real path (`publication/host_agent/src/media/web_access.ts`).
- **Shape before:**
  - agent `media.probe` / `status.media`: `web_traversable` = every directory from the media root
    to `.publication/pub` grants o+x;
  - panel `media_web_traversable`: `false` → `blocked` `not_web_traversable` in COPY mode,
    `unknown` `unverified_owner_group` in SHARED mode; `proven_by_public_gate` replaced only
    `unverified_owner_group`.
- **Shape after:**
  - agent: `web_traversable` = the web server's account (www-data on Debian/Ubuntu, else
    `apache`/`nginx`) may search every level `/` → `.publication/pub`. `false`: a level refuses
    it, with a `problems[]` line naming the level, its owner/group/mode, and the
    `setfacl -m u:<account>:x <dir>` that grants it. `null`: not measured — mode `none`, root
    absent, an access list getfacl could not read, an account `/etc/passwd` does not list (each
    said in `problems[]`). Without getfacl installed the mode bits are the list (said in the
    line). New REQUIRED field `web_account: string | null` — the account it was judged for.
  - agent exec door: one more closed command, `mediaAccessLists(paths)` = `getfacl
    --absolute-names --numeric -- <paths>`, refused for any path outside the configured media
    root's chain (`mediaChain`) and when no media root is configured.
  - panel `media_web_traversable`: `false` → `blocked` `not_web_traversable` in BOTH modes;
    `null` → `unknown` `unmeasured`; the detail `unverified_owner_group` is retired.
    `proven_by_public_gate` now replaces `unknown` `unmeasured` (a fresh ok public-gate proof),
    and never a `blocked` row.
  - widget `probe`: `data.probe` carries `web_account` — a POSIX account name, else
    `malformed`; nine known fields.
  - labels: `publication_hosts_note_media_web_traversable_unknown` reworded (no longer "reads
    only the permission bits"); new `publication_hosts_note_media_web_traversable_blocked`.
- **Compatibility:** none carried. The engine requires `web_account` (`agent_client.ts
  isMediaProbe`): a status from an agent installed before this change is unreadable until the
  agent's code is updated. Engine and agent ship from one tree. SELinux is not judged (it labels
  the web server's domain, not its account), as before.
- **Gates:** `publication/host_agent/tests/media_probe.test.ts` (ACL entry grants, group
  membership grants, named-group under mask, named user closes others, levels from `/`, the real
  path, no getfacl, unknown only for unreadable facts; real setfacl/getfacl on Linux),
  `publication/host_agent/tests/exec.test.ts` (the door's confinement, the closed set of eight),
  `test/unit/publication_host_host_status_native.test.ts`,
  `test/unit/publication_host_probe_native.test.ts`,
  `test/unit/publication_host_probe_client.test.ts`,
  `test/unit/publication_host_widget_native.test.ts`,
  `test/unit/publication_hosts_client_labels.test.ts`.

## Addendum 2026-12-01 — network and FUSE mounts are not computed (review 2 #3)

- A level of the chain on a network or FUSE filesystem (`nfs`, `nfs4`, `cifs`, `smb3`, `autofs`,
  `fuse`, `fuse.*` — `init/parse/mounts.ts isNetworkFs`, read from the agent's
  `/proc/self/mountinfo`; a bind keeps the type of what it binds) is decided by ITS SERVER (NFS:
  the ACCESS call, idmapping, NFSv4 access lists getfacl cannot show; sshfs: the remote side), not
  by what this host displays. The agent no longer computes it: `web_traversable: null`, with a
  `problems[]` line naming the level and its type; the panel reads `unknown` `unmeasured`, which a
  fresh ok public-gate proof turns `ok` `proven_by_public_gate`. A LOCAL level above it that refuses
  the account is still `false`. An unreadable mount table is `null`, said.
- No getfacl on the host: the refused line names the package first (`install the acl package (apt
  install acl / dnf install acl), then grant it …`): setfacl ships with getfacl.
- Gates: `media_probe.test.ts` (nfs4 / nfs / fuse.sshfs / cifs root → null; local refusal above →
  false; mount table unreadable → null; the production adapter `createNodeProbeFs` over recorded
  system files and a recorded exec door), `exec.test.ts` (both getfacl branches hermetic),
  `publication_host_host_status_native.test.ts` (shared null + ok proof → proven_by_public_gate).
