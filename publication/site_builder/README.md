# Dédalo Site Builder

A standalone service that lets Dédalo users build their own public websites over the
**Publication API v2** by talking to a coding agent (Claude Code, OpenCode; Pi planned).
Each site is a git-versioned workspace; an agent edits it, the daemon builds it to static
files, serves it on a **pre-production** surface, and — on an admin-gated **publish** —
promotes the exact previewed bytes to **production**.

It follows the same isolation model as `publication/server_api/v2`, one step further: one
INSTANCE per museum — its own generated environment file, its own systemd unit, its own OS
user and its own roots — and **no access to the engine's Postgres or `../private/`**. The only data a generated site reads is the read-only Publication API.

## Architecture

```
Engine (tool_sitebuilder)  ──HTTP + bearer──►  Site Builder daemon (this service)
                                                   │
                                    ┌──────────────┼───────────────┐
                                    ▼              ▼               ▼
                              agent driver     git workspace    build → dist/
                              (Claude Code)    SITES_ROOT/<slug>       │
                                    │                                  ▼
                                    ▼                        preprod release + symlink
                          MCP → Publication API v2                     │
                          (read-only published data)          publish │ (gated)
                                                                       ▼
                                                            prod release + symlink
```

- **The engine is the only client** and the only authorizer. It authenticates Dédalo
  users, decides who may build and who may publish, then calls here with the shared
  `SERVICE_TOKEN` and the acting user's identity. The daemon verifies the token, trusts
  the engine's decision, and records the actor in an append-only audit log.
- **Sessions** are chains of agent turns; every turn's normalized events are appended to a
  JSONL log and streamed to the engine over SSE. One active turn per site; a global
  concurrency cap across sites.
- **Builds** run the site's install/build commands (Bun) with no shell, capture a log, and
  promote the static output to preprod by an atomic symlink swap — no web-server reload.
- **Publish** copies the current preprod release to production (same bytes the user
  previewed) and flips the prod symlink. Production is a copy, so deleting a workspace
  never breaks a live site. **Rollback** re-activates any retained release.

### A site's two surfaces live in that site's own webspace

A site answers on its own DOMAIN, and everything served for it lives in one directory named
after that domain — the WEBSPACE the provisioner creates and points its two vhosts at:

```
<webspace>/                      by default <WEBSPACE_BASE>/<domain>, or whatever the
    .releases/pre/<release>/     declaration's `sites[].webspace` override states
    .releases/web/<release>/     immutable copies of past builds and publishes
    pre  -> .releases/pre/<release>      the draft vhost's document root
    web  -> .releases/web/<release>      the public vhost's document root
```

**The daemon does not work out where that directory is — it is TOLD.** The provisioner
derives every one of those paths once (`derive()`, from the declaration, including the
`sites[].webspace` override) and publishes them as a generated artifact,
`<config dir>/sites.json`, root-owned `0644`, stamped and drift-checked like the unit and
the vhosts. The daemon reads that table (`SITE_TABLE_FILE`, `src/sites/site_table.ts`) and
derives nothing: the strings it publishes into are, byte for byte, the strings the vhosts
were rendered from.

That is a correction, not a flourish. The two sides used to derive the placement
independently — the provisioner honouring the override, the daemon always computing
`<WEBSPACE_BASE>/<domain>` — and for a site that uses the override (the committed reference
declaration has one) they named two different directories: the vhosts served one and the
daemon wrote into the other, with every file on the host looking correct and the published
page never changing.

A site with no row in the table, or whose webspace does not exist, or exists and declares
itself ANOTHER instance's, is refused by name — at create, at build, at publish and at
delete — rather than published into (or deleted from) a directory no web server serves. The
daemon never creates a webspace: it is a document root, and a document root is the
provisioner's to make.

## Running it locally

```bash
bun install
bun run start               # or: bun run --watch src/index.ts
bun test                    # hermetic: no network, no real agent CLI, no engine
bunx tsc --noEmit
```

From the repo root the same are wired as `bun run sitebuilder:install` /
`start:sitebuilder` / `test:sitebuilder`.

**The configuration has one resolution path**, on a laptop and on a museum's host alike:
`src/config.ts` PARSES a named environment file — `$DEDALO_SITE_ENV_FILE`, else `.env.test`
under `NODE_ENV=test`, else this package's `.env` — merges a three-key ambient allowlist
(`DEDALO_SITE_INSTANCE`, `NODE_ENV`, `LOG_LEVEL`), and layers `$CREDENTIALS_DIRECTORY` on
top, where the credential always wins. It does not read the rest of `process.env`, so an
exported `SITES_ROOT` in a shell cannot repoint a daemon, and an unknown key anywhere in
that source is a named refusal rather than a value that quietly does nothing.

Two consequences for a development run. `DEDALO_SITE_INSTANCE` is REQUIRED and its roots
(`SITES_ROOT`, `AUDIT_DIR`, `WEBSPACE_BASE`) must each carry a
`.dedalo_site_instance` marker naming it — the daemon refuses to boot against a directory
that has not said whose it is — and `SITE_TABLE_FILE` must name a readable site table
stamped for the same instance, because every path the daemon publishes into comes out of
it. (In the suite the fixture renders that table with the provisioner's own renderer; on a
host `provision apply` writes it.) And the default listener is the per-instance UNIX SOCKET the
provisioner renders, so a local run that wants a port sets `LISTEN_KIND=tcp` (with `PORT`)
in its own `.env`. On a provisioned host that file is generated and is not written by hand
(below).

## Installing it on a host — one declaration, everything else derived

There is no installer script and no config template to copy, and their absence is the
design rather than a gap. A host used to be described by six hand-written files —
`install.sh`, a systemd unit, two nginx vhosts, an Apache vhost and `sample.env` — each
stating the same deployment facts independently, and therefore each able to disagree with
the others. It did: the service identity was hardcoded in two of them, and the unit's
`ReadWritePaths=` named roots that did not follow the installer's own overrides, so
overriding a root produced a clean install and a read-only filesystem at publish time, on
a museum's live site, with every file on disk looking correct.

**A deployment fact is now stated once, in one declaration, and every host artifact is a
pure function of it:**

```
/etc/dedalo_sites/instances/<instance>/instance.json      the ONE thing an operator writes
```

`src/provision/schema.ts` is that file's grammar, `src/provision/layout.ts` derives every
name, path, owner, group and mode from it, and `src/provision/render/` turns the result
into the exact bytes of each artifact — the systemd unit, the daemon's environment file,
one vhost per site per surface, per declared site and per door the agent units (a socket, a
target and a service template whose `User=` is that site's own identity), the two slices where
all of the museum's runs share a memory and CPU limit (`src/drivers/agent_slice.ts`), the polkit rule that
lets this museum's daemon stop and kill a live run of its declared sites (never start one —
F2: polkit cannot bind the run-as uid; PID 1 starts a run when the daemon connects to the
site's socket), and the pairing fragment the paired engine's `.env` receives. Each rendered file carries a hash of its own body on the first line, so a hand
edit is drift the next run reports by name rather than a change that survives until
someone re-runs the provisioner and silently loses it.

Read `engineering/SITE_BUILDER_INSTANCES.md` for what an instance IS — the uid/gid/mode
matrix, the marker law, the credential path, and the isolation boundary between museums.

**Every site is its own uid (LEAD-1b).** The daemon's uid holds the shared bearer, the
provider keys and the audit handle; each declared site has its OWN identity,
`dedalo-a-<instance>_<k>`, which every run of that site is — in an instance of a unit root
rendered for the site and the door, with its own memory/CPU/task/wall-clock caps, its own
HOME, and a private network namespace whose only way out is the site's hostname-only egress
gate (`src/drivers/confinement.ts`, `src/drivers/network_profile.ts`, `src/egress/gate.ts`).
The daemon starts nothing: it connects, once, to the site's socket, sends the run's argv and
environment as a frame, relays the output, and frees the site only when PID 1 reports the
run dead. It opens no run once it is shutting down (a start would cancel its own stop), and
it refuses any site whose uid or private group another account or group on the host also
holds. Nothing separates a process from itself, so a run that was the daemon could read
all three whatever the unit's `Protect*` directives said; a run of one site cannot reach
another site's live run, gate or HOME either. Where a host cannot do this — a laptop, a
container — the daemon REFUSES the session unless `AGENT_CONFINEMENT=none` is declared, and
then every turn announces itself into its own durable log. What is not drawn (a site's run
can READ, never write, a sibling site's workspace through the shared instance group) and
what would change it is recorded beside the derivation in `src/provision/layout.ts`.

The same identity runs its SITE BUILD and the daemon's `git` commands on it: an install
script, a build command and a git filter are all agent-authored text inside the workspace,
and `src/util/spawn.ts` refuses a spawn whose cwd is inside `SITES_ROOT` unless it came
through the confinement. The shared tree states its modes explicitly
(`src/util/shared_tree.ts`) so the site identities can actually write it, and the audit
trail is `0600` so they cannot read that.

Opening that tree also makes a plant possible, so the same module is the ONE way the daemon
writes into it: paths here are built by `confinedPath`, which is lexical — it proves a
spelling, not an inode — so every daemon-side write creates its directories one level at a
time and opens each of them, and the file, with `O_NOFOLLOW`, setting the mode on the
descriptor. A symlink where the daemon writes (`site.json.tmp`, `AGENTS.md`, `.builder/`,
`.git/info/exclude`, either driver's MCP config, the session log) is refused, loudly, with
nothing written; so is a HARD link, which `O_NOFOLLOW` cannot see and which the link count
on the open handle answers instead — the file is emptied after that question, never as a
side effect of the open. Without it, a turn could have had the daemon truncate the
instance's own audit trail, refill it and re-mode it readable. A directory's mode belongs to
the call that CREATED it: a nested private path never re-modes the private directory above
it, which is how the first version of this handed `.builder/` back to the agent on every
build. The census that keeps every writer here is TOTAL over `src/`, keyed by DESTINATION
and matched by BASE NAME (every `*Sync` spelling, `Bun.write`, `createWriteStream` and
`openSync` included — the version that required the bare name was answered by a
`writeFileSync`), and an exemption must state either that its destination is outside
`SITES_ROOT` and every workspace or that the call refuses a planted name by construction.

AND THE READS GO THROUGH THE SAME DOOR, because a confused deputy has two directions. A
`readFile` on a lexical path follows a planted link exactly as a write did, and the daemon
then serves the bytes over the museum's API: a link at `.builder/builds/<id>.log` was
measured being returned by `GET /sites/<slug>/builds/<id>` as the build's own output, with
the daemon's `SERVICE_TOKEN` in it. The build record, the build log, `site.json`, the
session transcript, the meta sidecar and the session index are read through
`readFileShared`/`readFilePrivate`/`readdirShared`, an absent file answers `null` and a
planted one throws — and a second census, in the same gate and with the same scope, holds
every path-based content read in `src/`. The daemon's own state additionally asks WHO OWNS
the inode, in both directions: `O_NOFOLLOW` proves the name and the link count proves there
is no second one, but neither says whose file it is, and an agent-authored file in the
daemon's place would take the museum's key with the mode the agent chose.

### What lands on the host, byte for byte

`deploy/examples/` holds one committed declaration and the complete rendered output of it,
so the question "what will this actually put on my machine?" is answered by reading files
rather than by running anything:

| Path | What |
|---|---|
| `deploy/examples/instance.example.json` | the reference declaration — generic, never a real museum |
| `deploy/examples/rendered/` | everything that declaration provisions, in a tree that mirrors the host (`rendered/etc/…` is `/etc/…`) |
| `deploy/examples/rendered-apache/` | the same declaration with `web.server` set to `apache`, for httpd hosts |
| `deploy/examples/rendered.index` | the census: which artifact lands where, owned by whom, with which mode |

Those files are generated and gated, never edited:
`tests/provision_examples.test.ts` renders the declaration afresh and byte-compares every
one of them, in both directions — an artifact with no committed example and a committed
example no renderer produces both redden. To move them, change a renderer or the
declaration and re-render:

```bash
UPDATE_EXAMPLES=1 bun test ./tests/provision_examples.test.ts   # writes, then fails on purpose
git diff deploy/examples/                                       # read what moved
bun test ./tests/provision_examples.test.ts                     # green again
```

### Credentials

No rendered artifact ever contains a secret — not the unit, not the environment file, not
a vhost, not the pairing fragment. Credentials live in root-owned `0600` files the service
user cannot open, and reach the process through systemd `LoadCredential=`, so the values
are absent from `/proc/<pid>/environ` and from every file the daemon could read on its
own. A declaration names credential KEYS and PATHS; it never carries a value.

### The provisioner

One command, six verbs, and `--help` is generated from the verb table so it cannot document
one that does not exist:

```bash
sudo bun run --cwd /opt/dedalo/provision/publication/site_builder provision check  --all  # plan; write nothing; exit 1 on drift
sudo bun run --cwd /opt/dedalo/provision/publication/site_builder provision apply  --instance <i>  # converge; write only what drifted
sudo bun run --cwd /opt/dedalo/provision/publication/site_builder provision render --instance <i>  # print the artifacts; write nothing
sudo bun run --cwd /opt/dedalo/provision/publication/site_builder provision list   --all  # the declared instances and their sites
sudo bun run --cwd /opt/dedalo/provision/publication/site_builder provision adopt  --instance <i> --from /opt/dedalo/master_dedalo/publication/site_builder  # also --declare <fragment.json>
sudo bun run --cwd /opt/dedalo/provision/publication/site_builder provision remove --instance <i>  # refuses while a site is published; --purge-published gets past it
```

To prove a release on a real host (systemd, the web server, SELinux), run as root `deploy/probes/provisioned_site_probe.sh` of that copy:
it provisions an instance of its own, `sbprobe`, creates, builds, publishes and reads a site as an engine does, and removes it.
It exits `0` only when every line passed.

Root runs the root-owned copy of this package, never the one in an engine checkout
([how to make it](../../docs/administration/site_builder.md)).

`plan()` is a pure function of `(layout, manifest, observed host)`, `apply` executes an
already-decided plan and decides nothing, and `check` takes no io at all — which is what
makes it safe on a production host at any hour. The ordering rules that matter (the group
before the user that names it, a root's marker before its children, the vhost configtest
before the reload) are properties of the plan ARRAY, so they are gated without a host.

**`adopt`** brings a museum that predates all of this under the same mechanism, and it is
not a second code path: it INFERS a declaration from the install on disk — the identity out
of the installed unit, the roots out of its `.env`, the sites out of their own `site.json`,
all verbatim so nothing moves — moves the five plaintext credentials into root-owned `0600`
files, renames the old `.env` to `.env.pre-instance` (never deletes it), and then calls the
same `plan()`/`apply()` as every other host. The facts a pre-instance install never recorded
anywhere (the paired engine, the web server's group, how the public vhost terminates TLS,
whether the drafts are behind a password) are supplied by `--declare`, a JSON fragment merged over the inference and validated by the
ordinary schema. Before writing anything it captures what every surface of every site is
serving and proves it agrees with what the site claims; **afterwards it proves the same
thing again, and a run that cannot is a failure whatever else succeeded.**

**`remove`** decommissions, and refuses by default while any site is still published — a
served link pointing at a RELEASE, not merely a link existing. Even with `--purge-published`
every tree with a museum's bytes in it is ARCHIVED, renamed beside itself as
`<path>.retired-<utc>`, except the per-site agent HOMEs (`<state base>/<instance>/agents`,
transcripts included), which are left in place and named; only files the provisioner can prove it wrote (by their body-hash
stamp) are removed, and the uid is never freed — the account is retired (locked and
expired) and kept, because every archived byte is owned by that number.

## HTTP API (all under `BASE_PATH`, bearer auth except `/health`)

| Method | Path | Purpose |
|---|---|---|
| GET | `/health` | liveness + driver availability (no auth) |
| GET | `/v1/capabilities` | drivers, templates, limits |
| POST/GET/DELETE | `/v1/sites[/:slug]` | site CRUD (create takes `slug`, `name`, `domain`) |
| POST/GET | `/v1/sites/:slug/sessions` | start a turn / list sessions |
| GET | `/v1/sessions/:id/events?after=N` | SSE event stream (replay + tail) |
| POST | `/v1/sessions/:id/messages` | follow-up turn (resumed) |
| POST | `/v1/sessions/:id/stop` | interrupt the running turn |
| POST/GET | `/v1/sites/:slug/build`, `/builds/:id` | build / status (`queued` with its `queue_position`, `running`, then how it ended) + the end of the log, once the build ended |
| POST | `/v1/sites/:slug/builds/:id/cancel` | end a build that still waits for its turn |
| GET | `/v1/sites/:slug/preview` | preprod URL + current release |
| POST | `/v1/sites/:slug/publish` | promote preprod → production (requires `confirm: true` and the previewed `release`) |
| GET/POST | `/v1/sites/:slug/releases`, `/rollback` | prod history / rollback |
| GET | `/v1/audit?site=&limit=` | audit tail |

Every mutating call requires an `actor: { user_id, username }` in the body.
