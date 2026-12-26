# Running a publication host

> See also: [Publication host agent](publication_host.md) · [How it fits together](publication_host_concepts.md) · [Troubleshooting](publication_host_troubleshooting.md)

Keeping a publication host running once it is installed: upgrades, certificates and tokens,
the work system's **Publication hosts** panel, the Publication API releases, copy mode and
the public check of the media gate. A *step N* named on this page is a step of the [manual install](publication_host_manual.md).

## Maintaining a publication host

Unless a step names the work host, every command below runs on the publication host as
root.

Run `provision check museum_org` and `provision apply museum_org` through the copy of
`install.sh` kept for root (by init, or by `--keep` in [step 4](publication_host_manual.md#4-provision)):

```bash
# publication host, as root
sh /var/lib/dedalo_publication_host_init/museum_org/kept/install.sh museum_org check
sh /var/lib/dedalo_publication_host_init/museum_org/kept/install.sh museum_org apply
```

It checks that every file of the installed agent code belongs to root, and that no other
account can change it, before Bun runs any of it. Running `bun run provision check` or `apply` from the
site's copy of the code skips that check.

### Upgrading the agent's code

**Guided:** on the work host, run step 1's install command again, then run `install.sh`
with `--source` as on the first run (on two machines, copy the source's five entries again
first). init shows the new code's digest, installs it beside the old one, swaps them, and
restarts the agent (and, if you choose, runs `provision apply` for every instance sharing that
code, which gives each its copy of the new code); the old code comes back if the restart fails. **By hand:**

1. On the work host, run step 1's install command again (it deletes `node_modules/` first, so
   no development package survives).
2. On the publication host, copy the tree again with the same `rsync`, `chown` and `chmod`
   as in step 1.
3. Refresh root's copy of `install.sh` from the new code:
   `sh /home/museum.org/host_agent/deploy/install.sh museum_org --keep`. It checks the new tree
   first, as in [step 4](publication_host_manual.md#4-provision). It prints the old and the new
   sha256 when it replaces the copy, or says that nothing changed.
4. Run `provision check museum_org`, then `provision apply museum_org`. The agent does not
   run the tree you copied: it runs root's own copy of it, under
   `/var/lib/dedalo_publication_host/_host/runtime/museum_org/`. `apply` checks that every file
   of the new tree belongs to root, copies it into a new directory there and then points
   `current` at it. If `apply` stops before that, the agent keeps running the previous copy,
   unchanged, and the next `apply` finishes the job. It then restarts the agent and removes the
   previous copy; nothing else to do.
   Every instance that shares this code gets it at its own `provision apply <instance>`.

### Upgrading a site's Bun

**Guided:** when the work system's pin moves, run `install.sh` with `--source` again: it
downloads and checks the new Bun against the new `.bun-sha256` and restarts the site's two Bun
services. **By hand:** repeat the download, check and `install` of [the site's Bun](publication_host_manual.md#one-bun-per-site) with the new
version, point `bun_bin` in the declaration at the new file when its path changed, then run `apply`
through root's kept copy:

```bash
# publication host, as root
sh /var/lib/dedalo_publication_host_init/museum_org/kept/install.sh museum_org apply
```

Where fapolicyd runs, a Bun in a **new directory** is refused there, with that reason: no rule names
the directory yet. Run `install.sh` with `--kit` (or `--source`) instead: it brings a Bun of its own,
which writes the rule and loads it.

The two Bun services do not run the site's Bun
directly but root's copy of it (with the agent's code, under
`/var/lib/dedalo_publication_host/_host/runtime/museum_org/`): `apply` replaces that copy and
restarts both services itself.

The other sites keep their own Bun until you upgrade them. The **Publication hosts** panel
shows a site whose Bun differs from the work system's pin in red
([Bun version](#the-publication-hosts-panel)).

### Renewing the certificates

Two machines only. The agent's server certificate and the work system's client certificate
are valid for 397 days, and are reissued when an `apply` runs within 30 days of their expiry.
The certificate authority is valid for 3650 days, and is reissued within 365 days of its
expiry, which reissues both certificates with it. Only `apply` renews them: nothing does it by
itself.

Run the check monthly (from cron or a systemd timer), through root's kept copy:

```bash
# publication host, as root
sh /var/lib/dedalo_publication_host_init/museum_org/kept/install.sh museum_org check --exit-code
```

Exit
code 1 means something is to do; it prints `would: issue the … certificate (tls)`. Then run
`apply` the same way. When it prints *THE ENGINE BUNDLE CHANGED*, carry the new bundle (step 6) and run
`replace` (step 8).

### Rotating the token

1. Remove `/etc/dedalo_publication_host/museum_org/credentials/SERVICE_TOKEN`.
2. Run `provision apply museum_org`: it mints a new token, rewrites the fragment with the
   new fingerprint and restarts the running agent, which reads its token only when it starts.
   The guided install does the same: a re-run of `install.sh` after step 1 rotates the token
   (add `-- --decide pair.package=again` on two machines for a new sealed package).
3. Run `replace` (step 8) with the new token and fragment. On one machine the guided install
   does this step too: it sees that the token is new and asks before it replaces what the work
   system holds (without a terminal, add `-- --decide pair.engine=replace`).

### Revoking a leaked engine bundle

The agent trusts its certificate authority, not one client certificate, so reissuing only the
client certificate leaves the leaked one valid until it expires. Rotate the authority
instead:

1. Remove `/etc/dedalo_publication_host/museum_org/tls/ca.pem` and
   `/etc/dedalo_publication_host/museum_org/tls/ca.key`.
2. Run `provision apply museum_org`: a new authority, new certificates, and the agent
   restarted. If `apply` stops with an error, fix what it names and run it again: the agent
   trusts the old authority until it is restarted, and `provision check museum_org` keeps
   reporting that restart until it is done.
3. Carry the new bundle (step 6) and run `replace` (step 8).

### The audit trail

The agent records every command a work system sends in `audit/audit.jsonl` under its state
root. The file is append-only: the kernel refuses any write to it that is not an append, even
from its owner. `provision apply` also installs a root timer,
`dedalo-publication-host-<instance>-audit-rotate.timer`. Every hour it checks the trail and
rotates it once it is a calendar month old or 64 MiB, whichever comes first:

- the full trail is sealed as `audit/segments/audit.<number>.jsonl.gz`: compressed, owned by
  root, read-only (`0400`) and immutable (`chattr +i`);
- a new, empty trail takes its place in one step. The rotation first waits for every entry
  the agent is writing, so no line is lost or left out of the seal;
- a rotation interrupted at any step (a crash, a power cut) is finished by the next run, and
  never seals the same lines twice. Every run also makes sure the trail is append-only again;
- while the trail is swapped, the `audit/` directory is closed to every account but root, so
  no other account can open the new trail before it is append-only. An entry the agent writes
  in that moment waits and lands once. If a step fails, the run puts the protections back and
  reopens the directory before it stops. If the run is killed in that moment (the OOM killer, a
  power cut), the directory stays closed until root's rotation runs again: a killed rotation is
  restarted after 30 seconds, and the agent's service starts that rotation before it starts
  itself, at boot too. An agent that still finds
  the directory closed waits up to 10 seconds, then stops with a message that names the closed
  directory and the command that reopens it;
- the run refuses to start (exit code `2`) when a directory above the trail could be moved by
  an account other than root, and names that directory;
- the sealed segment starts with the SHA-256 of the segment before it, and
  `audit/chain.head` names the newest one. Editing, truncating or deleting any segment breaks
  this chain. So does losing the current trail: after the first rotation `audit.jsonl` always
  starts with a line root wrote, which names the segment before it.

Check the chain as root:

```shell
R=/var/lib/dedalo_publication_host/_host/audit_rotator/<instance>/current
$R/bun --no-env-file --no-install --config=$R/empty.bunfig.toml $R/src/audit_rotate_main.ts verify --audit-dir <state_root>/audit
```

`$R` is root's own copy of the rotation code, which `apply` installs and refreshes. Each version of
the copy has its own directory, and `current` points at the one in use. `apply` copies a new
version completely before it moves `current`, so a rotation never runs a partly copied version. Root never runs
the code in `agent_dir`, which is why `apply` refuses an `agent_dir` holding any file or directory
that an account other than root owns or can write.

It prints `intact`, or each break by segment and exits `1`. Every rotation runs the same check,
and a rotation that is refused or fails prints `[audit-rotate] BROKEN` and exits `1`, so a
broken chain or a refused rotation also fails the timer's unit: `systemctl status
dedalo-publication-host-<instance>-audit-rotate.service`.

`audit.jsonl: missing` or `audit.jsonl: has no START line` means that the current trail was deleted
or replaced, for example by a restore that brought back the segments without it. The entries written
since the last segment may be lost: put the file back from a backup if you have it. If you do not,
run `provision apply`, which creates a missing trail again, empty. The trail then goes on, but the
break is recorded in the next segment and every later check names it.

`chain.head: missing` or `beyond chain.head` means that this file was deleted, or restored from an
older backup than the segments. Nothing is rotated until it is right again, so no sealed segment can
be replaced; the agent keeps writing its trail. Put back the `chain.head` that belongs to the newest
segment. If you have no copy, first run `zcat` on the segments to see that none is missing or
altered: the file you write is what every later check will trust. Then write it as root from the
newest segment (here number 3):

```shell
cd <state_root>/audit
sum=$(sha256sum segments/audit.000003.jsonl.gz | cut -d ' ' -f 1)
printf '{"seq":3,"name":"audit.000003.jsonl.gz","sha256":"%s","sealed_at":"%s"}\n' "$sum" "$(date -u +%FT%TZ)" > chain.head
chmod 0444 chain.head
```

Run the check again: it must print `intact`. If the newest file in `segments/` is a
`audit.<number>.pruned.json`, the declared retention removed that segment: use the `sha256` written in
that file.

If the segments are lost too and no backup has them, take the number and the name from `after` in the
first line of `audit.jsonl`, and write `"sha256":"lost"`. Rotations then go on, and every later
check prints `BROKEN` and names the lost segments.

To read a segment, use `zcat`. Its
first line is the seal record, the entries follow.

Nothing is deleted by default: the trail is the host's audit record. A declaration with
`audit_retention_months` ([the declaration](publication_host_manual.md)) deletes the segments
sealed that many months ago or more. For each one it leaves a root
`audit.<number>.pruned.json` with the segment's name and SHA-256, so the chain still checks out
and says how many segments the declared retention removed.

## The Publication hosts panel

In **Maintenance**, the **Publication hosts** panel (group *Publication*) lists every
paired host. The **Media access control** panel links to it. For each host it shows:

| Check | What it tells you |
| --- | --- |
| Registry entry | the host's record in the work system is readable |
| Credentials | the token and the engine bundle are present and private to the Dédalo user (their values are never shown) |
| Reachable | the agent answered |
| Pairing | the agent still publishes the expected fingerprint; when it does not, the work system stops before sending its token |
| Agent version | which agent release runs there |
| Bun version | the publication host runs exactly the Bun version the work system pins (its `.bun-version` file, see [the site's Bun](publication_host_manual.md#one-bun-per-site)). Green when they are equal; red when they differ in any way, even a patch or a prerelease tail, with the two versions shown (for example `1.4.1 != 1.4.2`); unknown (with a dash) when the host cannot be reached or proved, reports no version, or the work system pins none. The panel shows the expected version (this work system) and the reported one (the host) beside the media rule hashes |
| Media mode | `shared`, `copy` or `none`, as declared on the publication host. With `none` the host serves no media, so there are no media rules to apply: the **Apply media rules** button is disabled |
| Media mount, Media read-only | the shared media mount is present, and the agent cannot write to it. Read-only is measured by trying to write as the agent, whose sandbox alone forbids it in shared mode, so green does not prove the mount itself is read-only: check its `ro` flag with `findmnt` on the media root |
| Media reachable by the web server | every directory from `/` down to the publication markers lets the web server's account (www-data on Debian and Ubuntu, apache or nginx on Red Hat's family) pass. The agent works it out as the system does: each directory's owner, group, permission bits and access list (setfacl), and the groups the account belongs to. Red means one directory is closed to that account: every published file answers "not found" although the agent reads it fine. In copy mode, restarting the agent repairs the folders it created (see [copy mode](#copy-mode-a-verified-copy-of-the-published-media)); any other directory you open yourself, with the `setfacl` line Probe media prints. Unknown means a fact could not be read (an access list, or an account the system's user files do not list), or the media is on a network mount (NFS, SMB, sshfs), where the file server decides who passes; once a record with media is published, **Probe public gate** proves it through the web server itself and the row turns OK. **Probe media** names the directory |
| Media rules | the media rules installed there are the ones the work system would generate now (expected and reported hash side by side) |
| Media map | nginx with a provisioned map only: the host-wide `http{}` map this work system would push, the one the host loads, and how many instances share it. A host map that differs only because another instance on the same host runs another Dédalo version is shared, not drift |
| API v1, API v2 | the current and the previous release of each Publication API |

Only the Dédalo **root** user can act. Other administrators see the checks read-only,
without the hosts' network addresses.

- **Apply media rules** renders the publication-host media rules for that host's web server
  and mount (as the host reports them) and its public quality folders (the host's own list,
  or the work system's), then sends them. The host runs its web server's configuration test
  before reloading, and keeps the previous rules if the test fails. The site's virtual host
  must include the rules file (step 9). On nginx the media rules also need the host's
  `http{}` map. On a host provisioned with `"nginx_map": "conf_d"` (the guided install sets it
  when `conf.d` is included in `http{}`), **Apply media rules** pushes that map first, into the
  host-wide include `apply` provisioned, and stops before the rules if the map is refused: one
  map serves every instance on the host, and the root service that renders it keeps every
  instance's part. On such a host never place the map by hand. Without it, install the map
  once as described in
  [media protection](../core/system/media_protection.md#a-separate-publication-server-with-shared-media-storage),
  step 4; until then `nginx -t` fails and the host keeps its previous rules.
- **Probe media** checks that the media mount is present, readable, and not writable by the
  agent (see *Media read-only* above).
- **Push API releases** sends the work system's Publication API releases to the host (see
  [Keeping the Publication APIs in step](#keeping-the-publication-apis-in-step-with-the-work-system)).
- **Roll back API** switches a Publication API (v1 or v2) back to its previous release. It can take several minutes; the panel then says it is still running and shows the result when it ends. If another release is serving than the one the panel showed, nothing changes: reload the panel and look again.
- **Edit settings** changes the host's public website address, its public quality folders
  and the two probe files reserved for the public-address check. It never changes the
  address the work system connects to: that only changes by pairing again.
- **Remove host** forgets the host.

When a row is red, [Troubleshooting › In the panel](publication_host_troubleshooting.md#in-the-panel) names the cause and the
fix.

### New publication host

Below the hosts, the Dédalo **root** user (and no one else) sees **New publication host**: the
drafts this work system keeps for hosts not yet paired, and a form to make one. The
command-line paths (`bun run hostagent:pack`, `dedalo:pair-publication-host`) do the same
things and stay.

1. **Create a draft.** Type the site's domain and choose **Where the public website runs**:
   **On this server (another vhost)**, the default, or **On another server (mTLS over a private
   network)**, where you type the publication host's private address: an IPv4 such as
   `10.20.0.2`, or a unique local IPv6 such as `fd00:20::2` (`[fd00:20::2]` and upper case are
   accepted and stored in the short form). Choose which APIs it serves (v2 only, the default, or
   v1 and v2), then **Propose**. The panel proposes the instance (the domain with `.` and `-` as
   `_`: `museum.org` → `museum_org`; a domain that starts with a digit gets `site_` in front,
   `192-168-65-7.sslip.io` → `site_192_168_65_7_sslip_io`, and a very long one is shortened
   with a short code made from the whole domain), the layout (`/home/<domain>`, or `/opt` and `/srv`), the
   agent, v1 and v2 accounts, the v2 service, on two machines the agent's port, and on one machine
   the work system's media directory and the group that may reach the agent (a group of its own
   for the account that runs Dédalo, `<account>_pubagent`, which `provision init` creates after
   asking). Propose fills only the fields that are
   empty or still hold its own earlier proposal: a value you typed is kept, and the answer names
   the fields it kept. Something that is not a domain is refused and nothing is proposed. Change
   any field, then **Save draft**. The
   draft is checked with the agent's own rules, and against the other instances on the same
   machine (accounts, ports, service names, directories); a refusal names the field. Fields that
   only the publication host can know (the web server unit, the PHP-FPM install, the site's
   virtual host) are left to `provision init`, which shows each value before it changes
   anything. For a website on this server, **Propose** sets **Web server** to the one this Dédalo
   itself runs behind, read from the site file its installer wrote: the publication site is one
   more site of that server. When this server does not tell (Dédalo was not set up by its
   installer), and for a website on another server, it proposes Apache: choose nginx yourself
   when that is what the publication host runs. **Propose** also fills in the names of the MariaDB databases this Dédalo publishes
   to, and says which exist: keep the ones this website serves. A Dédalo that publishes to no
   database yet is proposed a new one, the same `web_<entity>` the guided install proposes, and
   the panel says it is new: the publication host creates it empty (fields left empty: the
   guided install asks for the names). A draft holds no password and no token, and no database account: the guided
   install creates a read-only account for the public APIs on the publication host, never the
   one Dédalo uses, and asks for an account only where it cannot create one
   ([the database account of the public APIs](publication_host_one_machine.md#the-database-account-of-the-public-apis)).
2. **Install.**
    - **On this server.** Under the draft, **Install on this server** shows one block, with
      **Copy**. Run it on this server, as root. It writes the draft to
      `/root/<instance>.draft.json` (only root can write it, which `install.sh` requires); then
      it runs the installer's `--publication-host <instance> --draft /root/<instance>.draft.json`
      command from the RELEASE ARCHIVE of the version this Dédalo runs, checked against the
      sha256 that release was published with: you set `URL` and `SHA` first, the panel never
      fills them in, and root runs nothing from this server's own Dédalo tree
      ([why, and what it refuses](publication_host_one_machine.md#run-it)). `--pair-name <name>`
      is added when the draft's name is not its instance. The agent's `install.sh` shows the
      source's digest and asks before anything runs as root. No kit and no package: init pairs the host itself at the end. The draft
      in the block carries a `work` block naming this work system as it knows itself: its
      checkout, the account it runs as, its pinned Bun and its private directory. init pairs with
      it even when no `dedalo-ts` service runs it. A running `dedalo-ts` service always wins over
      the block; a stopped or failed one yields to it. When a value is outside what init accepts
      (a checkout path with a space or a non-ASCII letter, an account name with a dot), the block
      leaves the `work` block out and says why in a comment, and init prints the pairing
      command for you to complete. Until the host is paired, a re-run needs the same `--draft`, because the block
      lives only in the draft. The kit stays available, folded under **Or install from a kit**.
    - **On another server.** **Build kit**, then **Download kit**. The panel builds the
      [kit](publication_host_two_machines.md#the-kit) from the release the code updater installed and verified; a work system
      cloned from git builds it from its own files and shows it as an *unreleased build*. The first build
      installs the agent's dependencies and can take a minute. The panel shows the kit's
      **sha256**: carry the kit to the publication host and run `sha256sum`, `tar -xzf …
      install.sh` and `sh install.sh <instance> --kit <file> --kit-sha256 <sha256>` as
      [above](publication_host_two_machines.md#the-kit).
3. **Pair.** On this server, `provision init` pairs the host itself; the draft then reads
   *Paired as* `<name>`. If a pairing precondition fails (the account is not in `engine_group`,
   or does not own the private directory), init names it and prints the pairing command with
   every value filled in. On another server, init writes the sealed package and shows its
   passphrase once. Under the draft, **Pair from the sealed package**: choose the `.pairing`
   file, type the passphrase, **Pair**. The package must be this draft's: its instance and the
   agent address inside it must be the draft's (the same address, however it is spelled), or
   nothing is dialled. Then the agent must prove the package's fingerprint over mTLS before
   anything is stored. The passphrase and the package are never kept. Delete the package on the
   publication host afterwards.
4. **First use.** A paired draft offers **First use**. After one confirmation it runs, in the
   order of [step 10](publication_host_manual.md#10-first-use-rules-releases-public-check), **Apply media rules**, **Push
   API releases** (for this host only) and **Probe public gate**, and shows each outcome: done,
   still running (the releases keep installing; the host's row shows when they land), failed,
   or, for the public check, unknown. A failed step does not stop the next one; only an expired
   session or a lost permission does. The panel reloads once at the end. Set the public URL and
   the probe files with **Edit settings** first, or the public check says **unknown**.

**Remove draft** forgets a draft (and its kit); a host already paired stays paired.

## Media folders on nginx

On nginx with `"nginx_map": "conf_d"`, all the instances of a host share one media map. The map
says in which folder each work system keeps the drawings the browser may show in the page. The
host takes that folder from the instance's declaration, never from what the instance sends:

```json
"media": { "mode": "shared", "root": "/srv/dedalo/media_mib", "url_dir": "media_mib", "image_folder": "image" }
```

`url_dir` is the work system's `DEDALO_MEDIA_DIR` and `image_folder` its image folder. Without the
keys they are `media` and `image`, so most hosts need neither. A draft or an install package made
by the work system's panel already carries them when they are not the default.

**After an upgrade from v7.0.0-beta.10 or earlier.** Run `provision apply` once for each instance.
Until then the map goes on as it was: the folders already accepted are served, and a new or
changed folder is refused. If the host already serves another folder than the declaration names,
`apply` stops before it writes anything and prints the key and the value to add, for example
`media.url_dir` and `"url_dir": "media_mib"`. Add it to `/etc/dedalo_publication_host/<instance>.json`
and apply again. With several instances, update the agent's code of all of them before you add a
key: an older agent refuses a declaration with a key it does not know.

**When the work system really moves to another folder.** **Apply media rules** is refused
(`map_envelope_undeclared`) and the old folder stays in the map. On the publication host, as root:

1. Set the new names in the declaration.
2. Remove the entry of this instance, and only that one, from
   `/var/lib/dedalo_publication_host/_host/nginx_map/bindings.json`. Keep the file valid JSON.
3. Run `provision apply` for the instance, then **Apply media rules** in the panel.

## Publication API releases

### A host of v7.0.0-beta.10 or earlier

Until v7.0.0-beta.10 the v2 API was in the state root (`<state root>/publication_api/v2/`,
`shared/v2.env` included), usually in the site's home. The next `provision apply` moves it:

1. It copies `v2.env` byte for byte to `/etc/dedalo_publication_host/<instance>/v2.env`, and every
   complete release to the new place, and points `links/current` at the release in use.
2. It writes the services that read the new places and restarts them.
3. Once the v2 service is seen running from there, it removes the old directory.

`provision check` lists these steps first. You push nothing again for v2, and an `apply` that stops
half-way loses nothing: v2 can still start, and the next `apply` finishes. It stops before changing
anything, and says why, in two cases:

- There are two different `v2.env` files, the old one and one in the new place. Compare them as
  root, keep the right one in the new place, remove the other, and apply again.
- A release is being installed at that moment. Wait for it to end and apply again.

The old directory stays, and `provision check` says so, while the v2 service is stopped or while the
directory holds a file Dédalo did not put there. Change your own scripts and backups that name the
old `v2.env`. To go back to an older agent, first copy `v2.env` back to its old place as root, then
push the v2 API again.

To take an instance off the host by hand, remember both new places too: they are not under the
state root.

### Where the releases are

Each API keeps its releases side by side, with its configuration outside them:

```
<state root>/publication_api/v1/
  shared/      the v1 API configuration
  releases/<release>/
  links/current → ../releases/<release>

/etc/dedalo_publication_host/<instance>/v2.env      the v2 API configuration
/var/lib/dedalo_publication_host/_host/api_v2/<instance>/
  releases/<release>/
  links/current → ../releases/<release>
```

- The v2 service runs always, so neither its code nor its configuration is in the site's home:
  the site's account can replace neither.

- A release is named `<version>_<digest>` (for example `7.0.3_a1b2c3d`), so two builds of
  the same version stay distinguishable.
- Your web server and the v2 service point at `links/current`. Switching releases is one atomic
  rename, so a request never sees half a release.
- A release arrives complete: the v2 release carries its own libraries, so the host needs
  no package registry.
- An upload that stops is given up after 30 seconds without a byte, for a release and for a copied
  media file. Nothing changes on the host, and the next upload can start. A slow upload that keeps
  arriving is not cut.
- Only the newest releases are kept (three by default, `releases_retained` in step 2). The
  current and the previous one are never removed, so a rollback is always possible.
  A v2 release already on the host is tried in the scratch copy again before it goes back into service: one that no
  longer starts (its settings changed since) is refused and the running release is not touched.
- The configuration in `shared/` survives every release. A release that tries to ship its
  own copy of the v1 configuration is refused.

## Keeping the Publication APIs in step with the work system

After every confirmed code update or code restore (a rollback to an earlier version) of
the work system, the work system sends the matching Publication API releases to each paired publication host: v2
first, then v1. The two are independent. The publication hosts panel shows the work
system's own release beside each host's two API releases, and shows each failure in red
without hiding the API that succeeded.

A database restore does not change the code, so it sends nothing: the panel shows any lag,
and **Push API releases** realigns it.

- **What is sent is exactly what the update verified.** When the code updater installs a
  release, it records a checksum of every Publication API file. Before every push, each
  file is checked again. If any file changed on disk since then (a hand edit, a partial
  copy), the push is refused, the panel names the file, and nothing is sent.
- **A work system with no verified release pushes an unreleased build.** A work system
  cloned from git was never installed by the code updater, so it has no verified release.
  **Push API releases** then builds the Publication APIs from the work system's own files as
  they are on disk, uncommitted changes included, and names the build by a checksum of
  exactly those files: `<version>_<checksum>-unreleased`, for example
  `7.0.0_a1b2c3d-unreleased`. The panel says *unreleased build* before the push, in the
  question it asks, in the result and beside the host's release; the publication host
  stores and reports the same marked name. An unreleased build is sent only when the root
  user presses **Push API releases** or **First use**, never by itself. For a public
  website, install the work system with the code updater: a verified release is always
  used when there is one, and nothing replaces it with an unreleased build.
- **The publication host never downloads packages.** The work system assembles the v2
  libraries once per release in its code backup directory and sends them inside the
  release.
- **When a host was down during the update,** use **Push API releases** in the panel once
  it is back. A scheduled check reports any host whose APIs are behind, but it never sends
  code by itself.
- **Restoring an older version** of the work system sends the older APIs too, so the API
  always matches the data it publishes.

## Copy mode: a verified copy of the published media

Choose the `copy` media mode in the instance declaration when the publication host
cannot mount the work system's media storage. The agent then keeps its own copy:

- **Only what is public is copied.** That means files in the public quality folders,
  belonging to published records. Originals and working files never leave the work
  system. The rule is the same one the web server applies in shared mode, so both modes
  serve exactly the same files.
- **The copy is served through the same rules.** The agent keeps the publication markers
  beside the copy. Apply the media rules to a copy host exactly as you would to a shared
  one: the panel renders them for the copy's directory.
- **Publishing** sends new files shortly after the record is published. A periodic check
  (every ten minutes) compares the host's file list with what should be there and sends
  anything missed, as long as the reconcile scheduler is on
  (`DEDALO_RECONCILE_SCHEDULER_ENABLED`). Every file is verified by checksum before it
  replaces anything.
- **Unpublishing removes the bytes, and proves it:**

    1. The record's marker is removed first, so its files answer "not found" on the very
       next request, as soon as the publication server accepts the removal. While its agent
       cannot be reached the marker stays, and the files are **still public**.
    2. The files are deleted.
    3. The deletion is confirmed against the host's file list.

    Until it is confirmed, the panel shows the deletion as pending. If it is still not
    confirmed after one check period, the panel turns red. A deletion is never reported as
    done before it is confirmed.

- **The copy is readable by the web server.** The agent sets the folders it creates to
  `0755`, the publication markers to `0644` and the files to `0644`, whatever the service's
  `umask`; its own working folder (`.publication/copy`) stays `0700`. Every time the agent
  starts in copy mode it checks its folders in the background, once it is already serving,
  puts back any whose permissions drifted, and records one `media.repair` line in its audit
  log. It never changes a folder owned by another user: such a folder is listed in that line
  when it closes the copy to the web server, and copying into it is refused until you fix its
  owner or permissions. Before this, the agent's folders were created without the execute
  bit for others, so every published file answered "not found"; restarting the updated agent
  repairs such a copy.
- **Reconcile media copy** in the panel runs the comparison on demand.

## Checking the gate from the public side

Installed rules prove nothing until a visitor's request is refused. The work system
checks this through the public address, exactly as a visitor would.

1.  In the publication hosts panel, use **Edit settings** to set the host's **public
    URL** (the site's origin only, such as `https://www.museum.org`, with no path) and
    two **probe files**, written as they appear in a file's address after
    `/dedalo/<media folder>/`. Use `https://`: the field proposes it, and adds it to a name
    typed without a scheme. An `http://` address is accepted, for a site served only over
    http on an intranet, and the save then shows a notice:

    - a file of a **published** record, in a public quality;
    - a file of an **unpublished** record, in a public quality.

    A file inside a `deleted` folder is refused: it is never served, so its *not found* proves nothing.

    Choose records whose publication state you do not expect to change.

2.  Before each check, the work system confirms the two files still mean what you said:
    the first record is still published, the second is not, and both are in a public
    quality. If they no longer do, the check says **unknown** and names the reason, and no
    request is sent. Choose new files.

3.  The check passes only when the published file loads and the unpublished one answers
    404. A definite wrong answer from either file is a **failure** (red), with both answers
    shown, even when the other file could not be checked. Otherwise, a file that could not
    be reached or validated makes the check **unknown**, never a pass. On a **copy** server
    the unpublished file is normally not there at all, so its "not found" proves nothing:
    the check then says **unknown** (see [Troubleshooting](publication_host_troubleshooting.md#public-check)).

**Redirects.** The check follows one redirect, and only one kind: from the `http://`
address to the `https://` address of the same host, path and query (on the standard https
port). That second request is checked like the first (a public address, pinned) and may not
redirect again. The check then passes or fails on the https answer, and adds the note *http
redirects to https — set the public URL to https://…*: set it, and each check needs one request
fewer. Any other redirect (to another host, from https to http, a second hop) is not followed:
it counts as the answer, so the published file **fails** (*… must be 2xx: redirected to
<address>, not followed …*), and the address it pointed to is named.

The check runs after every rules apply, after every batch of copy-mode changes, on demand
(**Probe public gate**), and on a schedule (every fifteen minutes, while the reconcile
scheduler is on). The panel's **Public gate** row shows the last answer and when it was
taken.

!!! note "A public address that points inside the network"
    If the public address resolves, from the work system, to an internal address (internal
    DNS, a NAT shortcut), the check refuses it and says **unknown**: *not a public host …
    a private address*. It never treats an internal address as public: a check that
    reached the site from inside would show what an insider sees, not what the public
    sees.

## Uninstalling a publication host {#uninstall}

To retire an instance, or to abandon an install that failed after it installed the agent:

```bash
# publication host, as root, at a terminal
sh /var/lib/dedalo_publication_host_init/museum_org/kept/install.sh museum_org uninstall
```

It lists everything it is going to remove and everything it leaves, then asks once. Before you
answer yes, nothing is changed; without a terminal it only prints the list. It removes, in this order:

1. the two lines init added to the site's virtual host;
2. the services of the instance, stopped and disabled;
3. the web include and the v1 API's PHP-FPM pool, each tested with the server's own
   configuration test and put back if the test fails;
4. the other files `provision apply` wrote for this instance. The files shared by every publication
   host of the server go only with the last instance;
5. the instance's accounts and groups. Before that, the folders with their files are closed to every
   account but root. An account that can log in, is not a system account, or is used by another
   instance is kept.

A web server that is stopped is not started: the changed files are tested, and it reads them when you
next start it.

A file without the mark `provision apply` writes in its files is never removed: it is left and named.
A marked file that was edited by hand stops the command before anything changes; move the file
aside and run it again.

**It never removes published data.** The published databases and the published media stay, and the list
names them with the command that deletes each one, for you to run if you want to. It also leaves, and
names, the instance's declaration, the API releases and the audit trail, the certificates and the token,
the agent's code, and [what init keeps](publication_host_init.md#what-init-keeps-and-what-a-hand-run-provision-sees). Remove the declaration last: `uninstall` reads it. Then remove the host in the work
system's **Publication hosts** panel.

If a step fails, the command stops there and says why. Put it right and run the same command again: it goes on
with what is left. PHP-FPM does not start without any pool: when the instance's pool is the only one of
that PHP version, give PHP-FPM another pool, or stop and disable it if nothing else uses it, and run
the command again.
