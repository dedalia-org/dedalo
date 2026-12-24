# Dédalo publication host agent

A small Bun daemon that runs on an institution's **publication host**: the machine (or,
on a single server, the separate public hostname) that serves the website, the
Publication APIs v1 and v2, and the published media. The work system's engine is its only
client. It executes a closed set of commands (status, media probe, web-server rule
apply, API release install and rollback) and nothing else.

The definition is `engineering/PUBLICATION_HOST_SPEC.md`: §2 is the trust law, §3 the
release layout and bundle grammar, and §6 the command → route table. This README does not
restate them; it says how the package is built, provisioned and paired. The operator's
manual is the page set under `docs/install/publication_host.md` (the hub; the manual steps are
`docs/install/publication_host_manual.md`).

It follows `publication/site_builder`'s shape: a strict three-layer config, the bearer
checked before routing, an RFC 9457 problem envelope, an append-only audit, and a
provisioner that renders every host artifact from one declaration. **Nothing is imported
from either.** The agent is a separate deployable. Where code was reused it was copied,
and the copy's header names its source file.

## Trust model, in one paragraph

Direction is work → publication only: the agent holds no work-host address or credential.
A compromised work host IS a compromised publication host (`release.install` runs pushed
code). The agent validates the SHAPE of what it is sent (sha256 stamp, bundle grammar,
path confinement), never the intent of its paired engine, and it records every
`current` swap `from → to`. See spec §2.6.

## Transport

| Topology | Listener | Who can connect |
|---|---|---|
| two machines | TLS on `TLS_HOST:TLS_PORT`, `requestCert` + `rejectUnauthorized` (constants) | only a client certificate issued by this host's private CA (the engine's) |
| one machine (spec §1.1) | unix socket `SOCKET_PATH`, mode 0660, group = the engine's | only the engine's group |

There is no third kind: `LISTEN_KIND` is `unix` or `tls`, and **plain TCP does not
exist**, not even for tests. The hermetic suite listens on a unix socket (`.env.test`),
and the mTLS gates (`tests/boot_mtls.test.ts`) bind TLS on `127.0.0.1` with a CA they
generate in the scratch tree.

A TLS listener whose certificate, key or `TLS_CLIENT_CA_FILE` is missing, unreadable or
not PEM refuses to boot. Firewall the TLS port to the work host's address. WireGuard
underneath is recommended, never a substitute.

On every listener, `Authorization: Bearer <SERVICE_TOKEN>` is required on every route
except `GET /health`, and it is checked before routing. `/health` publishes
`instance_fingerprint` (`src/security/pairing.ts`), never the instance name.

## Privileges

The daemon never runs as root, has no `sudo` rule and runs with `NoNewPrivileges=yes`
(SEC7-042/044). It has one grant, rendered and hash-stamped by the provisioner:

| Grant | Allows | Why it cannot be narrower |
|---|---|---|
| polkit | `start` (nothing else) of `dedalo-pubhost-rules-<instance>.service`, root's rules oneshot; `restart` and `stop` of `V2_UNIT` (`stop`: a refused FIRST release is stopped before `current` is unlinked — owner ruling 2026-12-16, RCZ-199), `start`/`stop` of the `<V2_UNIT>-scratch@<slot>` template in one of the instance's four slots `0`-`3`, each on its own unix socket (RCY-104; v2 has no port: owner ruling 2026-12-16, RCZ-049); on nginx with a provisioned map (`NGINX_MAP_MODE=conf_d`), `start` of `dedalo-pubhost-map.service`; fapolicyd adds no pair (the releases run by the instance's rule file, by directory: `src/provision/fapolicyd_instance.ts`) | the same unit-scoped rule the site builder uses |

Root's rules oneshot runs ROOT'S OWN COPY of `src/rules/rules_apply_main.ts` under
`<host_base>/rules_applier/<instance>/current/`. It re-reads the candidate the agent staged in
`rules_staging/`, checks it against its own directive allowlist, installs it, runs the configtest
(which must read root-only TLS keys; with a media backend `<httpd> -t -f <backend.conf>`, as the
backend's account, never uid 0), reloads the web unit and writes `rules/result.json`
(root's, agent-readable), from which the agent answers. `provision apply` removes the sudoers file an
older version installed.

Every child process goes through `src/exec.ts`, a closed set of named commands
(`startRulesApply`, `webConfigtest`, `webReload`, `webActive`, `v2Restart`, `v2Stop`, `phpLint`, `v2ScratchBoot`, `startHostMap`; the
provisioner, which root runs, has its own closed sets, `provisionExec()` and `initExec()`). A package test
fails if any other `src/` module spawns. `process.env` is read only in `src/config.ts`,
and that is gated too.

The grant opens no path to root:

- `rules.apply` checks the media include against a closed directive allowlist
  (`src/rules/directives.ts`) before root parses it at configtest. It refuses module loads,
  includes, log or piped directives, and any path outside `MEDIA_ROOT`. For nginx it is an
  allowlist parser that fails closed: a token nginx's own tokenizer could cut differently
  (a `${` that is not a whole `${name}`, a `\` before a separator, a quote inside a word, a
  non-ASCII or control byte) is refused, and so is every statement that is not a listed
  directive with that directive's arguments. The Apache check follows the same laws: a
  directive line is printable ASCII and tab only (Apache also splits words on a vertical tab,
  a form feed and a carriage return), a `\` only where Apache's readers keep it, and the values
  Apache interprets are closed to the literal shapes the renderers write: `Header always
  set|unset <name> ["<literal>"]` (no `%`, no `expr=`), `<If>` only request-URI regex tests,
  `RewriteCond` only `<path under MEDIA_ROOT> -f`. An nginx `alias` is judged with its
  location, because nginx replaces the matched prefix with it: a prefix location and its alias
  both end in `/`, a regex location's alias ends in one named capture that starts a URI segment
  and runs to the end of the URI. SCOPE is judged too (the include sits at the site's vhost
  level): Apache accepts only `Alias` (the media URL) and a `<Directory>` under `MEDIA_ROOT` at
  the top, everything else inside it; nginx only the outer `location ^~ /dedalo/<dir>/`, and
  every location in it must end in an `alias` or a `return`.
- The provisioner runs as root and runs one program from a declared path, the pinned Bun
  (`bunVersion`). The exec door spawns it only when the file and every directory above it
  are root-owned, closed to group and other writes, and no symbolic link
  (`src/provision/root_program.ts`).
- `rules.map` (nginx, spec §9.7) never writes the file root's nginx loads. The agent
  validates the pushed http{} map against the closed map grammar (`parseNginxMap`, same
  module), writes only its own one-envelope contribution into the host's sticky
  `contrib/` store (under a name `provision apply` pre-creates for it, so no sibling squats it), and starts the root oneshot `dedalo-pubhost-map.service`
  (`src/rules/host_map_main.ts`, a root-owned copy of the zero-dependency renderer installed by
  `provision apply`), which re-validates every contribution against the declared agent uids and
  the one envelope each declaration names (`media.url_dir`, `media.image_folder`; SEC7-202),
  merges them and is the only writer of the live map. Root opens a contribution `O_NOFOLLOW |
  O_NONBLOCK` and judges the opened file (a FIFO or link swapped in is refused, never waited
  on); a contribution it cannot read as known refuses only that instance, never its siblings; a
  refusal names an instance only from an exact `<instance>.json` entry, and the list is bounded.
- The hourly `<agent unit>-audit-rotate.service` is a `User=root` oneshot. It runs ROOT'S OWN
  COPY under `<host_base>/audit_rotator/<instance>/current/` (the entry's closure, a copied Bun, an empty
  bunfig passed as `--config=`; switched whole like the runtime copy), never `agent_dir` or `bun_bin`; it refuses an audit directory
  (or ancestor) not root-owned or group/other-writable before any operation, changes owners and
  modes only on descriptors, and runs with `PrivateDevices=yes` and a four-capability bound
  (`src/provision/audit_rotator.ts`, `src/audit_rotate_main.ts`, `src/provision/render/audit_rotate.ts`).
- `v2ScratchBoot` never runs pushed release code as the agent user, which owns `rules_staging/`
  and holds the TLS key, the bearer and the polkit grant. It repoints `links/scratch` in
  API v2's tree at the committed `releases/<id>` and starts `<V2_UNIT>-scratch@<slot>`, so the release under
  test runs as the v2 user in v2's sandbox (spec §2.5), on the slot's socket
  `/run/dedalo_publication_v2/<instance>/scratch<slot>/v2.sock`.
- v2 listens on a unix socket, never a port (owner ruling 2026-12-16, RCZ-049): the live unit on
  `/run/dedalo_publication_v2/<instance>/live/v2.sock` (`V2_SOCKET`), each in its own
  `RuntimeDirectory=`; the web include proxies to it. Every health verdict sends
  `V2_HEALTH_URL`'s path over that socket and proves the socket's owner and directory chain
  (`src/releases/listeners.ts`). A declaration with `v2.port` is refused.
- Who connects to that socket (owner ruling 2026-12-17, Q5/Q6, RCZ-049): the instance's own group
  `<instance>_v2sock` (the v2 units' `Group=`; runtime directory 0710, socket 0660), holding the web
  server's account (the site server's, never a media backend's: the v2 proxy is in the site's
  include) and the agent (its unit's `SupplementaryGroups=`) and nobody else. `provision apply`
  creates the group and adds the web account (owner ruling 2026-12-17, Q11: the one exception to
  "apply never creates accounts") through two doors bound to the instance — exactly
  `v2SocketGroup(instance)`, never another instance's group, and only `www-data`/`apache`/`nginx`
  (`v2SocketGroupCreate`/`v2SocketGroupJoin`) — then reloads the web server. A converged host
  plans neither. Under SELinux the socket
  tree is `dedalo_publication_v2_run_t`, and the policy module lets `httpd_t` reach it and
  `connectto` `unconfined_service_t`; the EL drill that measures it is owed.

## On the host

```
<STATE_ROOT>/
  publication_api/v1/{releases/<id>/, shared/, links/current -> ../releases/<id>, staging/}
  rules/dedalo_media_publication.<apache|nginx>.conf    the include root's rules oneshot writes (with a media backend:
                                                        <dirname(backend.conf)>/publication/, RULES_DIR)
  rules/result.json                                     root's record of its last run (`loaded`: the stamp the web server holds)
  rules_staging/                                        the agent's candidate + request.json
  audit/audit.jsonl                                     append-only NDJSON (chattr +a in production)
  audit/segments/audit.<n>.jsonl.gz, audit/chain.head   root's sealed segments + hash chain (src/audit_chain.ts)

/var/lib/dedalo_publication_host/_host/                 host-wide, shared by every instance
  locks/{provision.lock,web.lock}                       flock(2): apply's host items; every configtest+reload
  nginx_map/{dedalo_media_map.nginx.conf,result.json,bindings.json,contrib/<instance>.json}
  map_renderer/                                         the root map renderer's code copy + its Bun;
                                                        identities.json (each instance's agent uid and the one
                                                        media envelope its declaration names)
  rules_applier/<instance>/                             root's rules-applier copy + its Bun + config.json (one per instance)
  audit_rotator/<instance>/                             root's audit-rotator copy + its Bun (one per instance)
  runtime/<instance>/                                   root's agent runtime copy (package.json, src/, production
                                                        node_modules/, bun): what the agent and v2 units run (RCZ-057)
    <digest>/ + current -> <digest>                     one directory per version; the units name current,
                                                        switched by rename once a version is whole (finding 7);
                                                        map_renderer/ and audit_rotator/<instance>/ alike
  api_v2/<instance>/{releases/<id>/, links/current -> ../releases/<id>, staging/}
                                                        API v2's code (root:root 0755; the agent fills the three)

/etc/dedalo_publication_host/<instance>/v2.env          API v2's environment (root:root 0600, read by systemd)
```

API v2 runs always and is restarted always, so neither its code nor its settings are below the site's home
(owner decision 2026-12-23, item 15). A host of v7.0.0-beta.10 or earlier has both in
`<STATE_ROOT>/publication_api/v2/`: `provision apply` carries `v2.env` (byte for byte) and every whole
release, points `current` at the one served, restarts v2 and, once v2 is seen running from the new place,
removes the old tree (`src/provision/v2_move.ts`). Stopped halfway, v2 still starts, and the next apply
finishes. It refuses while two different `v2.env` files exist or a release is being switched.

The state root carries a `.dedalo_host_agent_instance` marker naming the instance, and
the daemon refuses to boot against an unmarked root. A release id is `<version>_<digest7>`, or
`<version>_<digest7>-unreleased` for an unreleased build (a bundle a work system with no verified
release built from its own tree): the mark stays in the release directory name, in `/v1/status`
and in the audit record.
The v1 config files live in `v1/shared/` (`root:root 0711`) and are linked into each release
after extraction (spec §3). `server_config_api.php` must be owned by the declared `v1.user` (the
user of v1's OWN PHP-FPM pool, never the website's pool or the web server's user) and private to it, or the install is refused (`shared_config_exposed`). The agent never runs `bun install`: a v2 bundle carries its
production `node_modules`.

## Configuration

There is one resolution path, the same on a laptop and on a host. `src/config.ts` parses a
named env file (`.env.test` under `NODE_ENV=test`), merges a small ambient allowlist, and
layers `$CREDENTIALS_DIRECTORY` on top; the credential always wins. Every key and its
grammar are the zod schema in `src/config.ts`. `.env.test` is a complete, committed
example. An unknown key is a named refusal. `SERVICE_TOKEN` is a credential: on a host it
arrives through systemd `LoadCredential=`, never in a rendered file.

## Development

```bash
bun install
bun test              # hermetic: unix socket + loopback mTLS only, no sudo/systemctl
                      # (exec seam injected), scratch roots under .test-tmp/ (marker-guarded)
bunx tsc --noEmit
```

From the repo root: `bun run hostagent:install:dev` (`bun install --frozen-lockfile`,
with the dev dependencies `hostagent:test` needs), then `bun run hostagent:test` and
`bun run hostagent:start`. `bun run hostagent:install` is the deployment install
(`--frozen-lockfile --production`: the committed `bun.lock` exactly, runtime dependencies
only); a tree prepared with it cannot run `hostagent:test`, by design. The live end-to-end drill is `bun run test:pubhost:agent`. It
runs real mTLS, a user-mode Apache and nginx, and real v2 releases over the suite MariaDB,
on the CI instance tier.

## Provisioning

One declaration states the deployment, and the provisioner derives every artifact from it:
the agent's systemd unit, the v2 unit, root's rules-applier and audit-rotate units, the
environment file, the polkit rule, the mTLS material (private CA, server certificate) and the engine bundle; with the
optional `site` block also v1's own PHP-FPM pool (`render/fpm_pool.ts`) and the site's web
include (`render/web_include.ts`); on nginx with `web.nginx_map: conf_d` the host-wide map
include and the root map renderer's unit; on an SELinux host the file contexts
(`src/provision/selinux.ts`; a v2 port label an earlier apply registered is removed).

**The guided install** (spec §9) is `provision init`, started only through
`deploy/install.sh` (it stages the source root-only, verifies Bun against `.bun-sha256`, then
starts Bun with an empty environment). A re-run runs root's own copy,
`<INIT_BASE>/<instance>/kept/install.sh` (owner ruling 2026-12-16, RCZ-053), which walks the
installed agent tree before Bun starts and refuses any entry not root's, group/other-writable
or a link leaving the tree. It discovers the host, compares it with the draft,
prints *already right* / *will change* / *needs your decision* (and, on a terminal, *needs your
action*: how each decision is asked is `src/provision/init/decision_class.ts`, spec §9.16), and
acts after confirmation:
it creates the missing accounts, makes the site home root's, edits the operator's vhost (with
backup, configtest and rollback), sets SELinux booleans only on a typed answer, writes the API
configuration files, runs `provision apply` in-process, proves the agent (B4,
`src/provision/init/verify.ts`) and pairs it on one machine (B5, `src/provision/init/pair.ts`).
It runs on the `OS_SUPPORT` rows (`src/provision/init/parse/os.ts`): Debian 12/13, Ubuntu
24.04/26.04, RHEL/Rocky/Alma 9 and 10; EL 8 and a kernel below Bun's floor are refused by
`deploy/install.sh` before Bun is fetched; anything else (Ubuntu 22.04, CentOS Stream, Oracle
Linux) is a blocking `host.os` that names the manual install. Two-machine pairing is printed,
not run. The operator page's *Guided install* is its manual.

The declaration is `/etc/dedalo_publication_host/<instance>.json`. `--declaration <file>`
names another path. `check` and `apply` judge it before reading it
(`declarationTrustProblems`, `src/provision/cli.ts`): a regular file (lstat, never
followed), uid 0, mode `& 022 == 0`, and every ancestor up to and including `/` a real
directory with the same owner and mode, or the plan is refused (exit 3). Root grants from
it, so whoever could edit or replace it would choose whom the next `apply` grants
root-reachable permissions. The sibling declarations the isolation check reads, the config
base and its ancestors are judged the same way, even when `--declaration` points
elsewhere. `render` is exempt (no root, writes nothing). Its shape is `HostDeclaration` (`src/provision/layout.ts`), validated
strictly by `src/provision/schema.ts`. The complete, gated examples are
`deploy/examples/instance.example.json` (two machines, TLS, nginx),
`deploy/examples/instance.single_machine.example.json` (one machine, unix socket, Apache) and
the six `site` variants `instance.single_machine_site` (Debian Apache, home layout),
`instance.site_nginx` (`nginx_map: conf_d`, copy media), `instance.site_el9_selinux` (httpd,
Remi), `instance.site_el10` (httpd, AppStream), `instance.site_v2_only` (no v1, no PHP) and
`instance.site_apache_backend` (one machine, shared media through the work instance's backend).
`provision apply` never creates accounts (`provision init` does, after confirmation). Its ONE
exception (owner ruling 2026-12-17, Q11) is the v2 socket group above: derived from the instance,
with no account and no uid of its own, and the web server's account put in it. If the
agent user, the v1 or v2 user, a declared group or the host group `dedalo_pubhost` is
missing, `check` refuses and prints the `useradd` / `groupadd` line to run.

`plan` also refuses what would make a unit fail with `EACCES` later
(`accessRefusals`, `src/provision/access.ts`): each runner is judged with the credentials
systemd gives its unit (the agent: `Group=` engine_group on unix, its primary group on tls,
plus `SupplementaryGroups=`; v2: `v2.group` — `agentUnitGroups`/`v2UnitGroups`, the value the
unit renderers emit those lines from; v1: its `id -G` groups), on the one mode class
the kernel consults. The agent and v2 run ROOT'S RUNTIME COPY (`<host_base>/runtime/<instance>/`,
`src/provision/agent_runtime.ts`; owner ruling 2026-12-16, RCZ-057): they need x above it,
never any reach of `agent_dir` or `bun_bin` (sources only root reads; the lstat walk of
`agent_dir`, capped at `AGENT_TREE_WALK_CAP`, is the trust walk's: over the cap or an
unlistable dir refuses); the agent needs r+x on `php_bin`; all three need x above the state
root. Each line prints the narrowest `chmod`. Mode bits only:
an ACL grant is still refused. On unix, `engineGroupRefusal` refuses an `engine_group` that
is a group `agent_user`, `v1.user` or `v2.user` holds (primary or supplementary), or is `v2.group`; that the
work system's account is IN the group stays unprovable here (the operator page's step-7
socket request proves it).

```bash
bun run provision render <instance>    # print every artifact; writes nothing, no root needed
bun run provision check  <instance>    # development only; root runs its kept install.sh. Plan only; exit 0 (1 on drift with --exit-code), 3 when refused
bun run provision apply  <instance>    # development only; root runs its kept install.sh. Converge; writes only what drifted
bun run provision uninstall <instance> # development only; root runs its kept install.sh. Lists what it takes away, asks, removes it
```

The arguments are positional. The same command runs from the repo root as
`bun run hostagent:provision <verb> <instance>`. Exit codes: 0 ok (`check` also when it lists changes), 1 drift (`check --exit-code`),
2 usage, 3 refused, 4 failed, 5 busy (`check` only: init or apply holds the instance lock;
nothing was checked). `apply` takes the instance lock exclusive and `check` shared, before
reading the declaration (`src/provision/lock.ts`).

On an installed host, root's entry for `apply`, `check` and `uninstall` (`src/provision/uninstall.ts`, spec §9.18) is the kept installer (owner ruling
2026-12-17, Q8; `check` the same entry, one for every host): `sh <INIT_BASE>/<instance>/kept/install.sh
<instance> apply|check` (`keptVerbCommand`, `init/constants.ts`; `apply` takes nothing after it, `check` only `--exit-code`). It walks `agent_dir` (`agent_tree_trusted`) before
Bun runs any of it, then runs the installed `bun_bin` on `agent_dir/src/provision/cli.ts
apply|check <instance>` with no environment, no env file, no install and an empty bunfig. init keeps the
copy (`init.keep_ref`); a manual install keeps it once with `sh <agent_dir>/deploy/install.sh
<instance> --keep` (owner ruling 2026-12-17, Q10): bun_bin and agent_dir read from the root-owned
declaration (each `"key": "/path"` on its own line), the script required to be agent_dir's own,
the same walk (`installed_trusted`) before anything is written, then `kept/install.sh` root
0600, no Bun. A later `--keep` (review finding 8) replaces a kept copy whose bytes differ, under
the install lock, printing the old and new sha256, and leaves an identical one alone (said so).
The copy is written whole and durably (`sync` of the file before the rename, of the directory
after) and every run refuses an install.sh whose last line is not its trailer (finding 6:
`INSTALL_SH_TRAILER`; init's `keptInstallOf`/`keep_ref` judge the same line). One source (owner ruling 2026-12-17, Q12): every
run of the kept copy (re-run, apply, check) reads bun_bin and agent_dir from the trust-chained
declaration (`read_declared_paths`); there is no rerun.env. A bare `bun run provision …`
runs the tree it starts from without that walk: development use only. Everything init prints
for apply names the kept copy once one exists (before: the first-run instruction).

The order is: schema → layout → pure stamped renderers → plan → dumb apply. Each rendered
file carries a hash of its body, so a hand edit shows up as a refusal on the next `check`
and is never overwritten. `deploy/examples/rendered/<variant>/` (`tls-nginx`, `unix-apache`,
`site-apache-home`, `site-nginx-home`, `site-el9-selinux`, `site-el10`, `site-v2-only`,
`site-apache-backend`) is the full output for
each example in a tree that mirrors the host, and
`deploy/examples/rendered.index` lists each file's mode and owner. Both are generated and
gated (`tests/provision_examples.test.ts`). Re-render them with
`UPDATE_EXAMPLES=1 bun test tests/provision_examples.test.ts`, never by hand.

Besides the host artifacts, `apply` writes `/etc/dedalo_publication_host/<instance>/engine.env.fragment`
(secret-free): the keys the work host's pairing command reads (see *Pairing*), with the
expected pairing fingerprint rendered in. It is never appended to the engine's `.env`.

**Install the code without registry egress:** run `bun run hostagent:install` on the
work host (frozen, production-only), then copy `publication/host_agent/` (with its
`node_modules/`) to the publication host. Never copy from a tree where
`hostagent:install:dev` or `hostagent:test` ran: it carries the dev dependencies and
`.test-tmp/`.

**Bun, one per site:** `bun_bin` is the site's own Bun at the work system's
`.bun-version`, installed as root into `/home/<site>/.bun/` (root-owned, since it runs the
agent and its grants) from the release archive checked against the committed
`.bun-sha256` (generated from Bun's signed `SHASUMS256.txt.asc`, spec §9.10) — never a download
piped into a root shell. The panel's `bun_version` check reds on any
difference from the pin (drift, not integrity). The operator page has the commands.

## Pairing

1. `provision apply` on the publication host issues the mTLS material. It writes the
   engine's half as ONE file, `/etc/dedalo_publication_host/<instance>/engine_bundle/engine_bundle.pem`
   (root-owned, `0600`, in a `0700` directory). The file holds three PEM blocks, in this
   order: the client certificate, the client private key, the CA certificate. The client
   key exists nowhere else. When `apply` reissues the client certificate it prints
   `THE ENGINE BUNDLE CHANGED`, and the bundle must be carried again.
2. The operator carries the bundle to the work host. This is the one manual step, and it
   is deliberate: it crosses the isolation boundary.
3. Verify from the work host. First split the bundle for `curl`:

   ```bash
   umask 077
   sed -n '1,/-----END PRIVATE KEY-----/p' engine_bundle.pem > client.pem   # certificate + key
   sed '1,/-----END PRIVATE KEY-----/d'    engine_bundle.pem > ca.pem       # the CA
   curl --cacert ca.pem --cert client.pem \
     https://<TLS_HOST>:<TLS_PORT>/publication/host_agent/health
   ```

   Then compare `instance_fingerprint` with this value, computed on the publication host
   (as root):
   `printf 'dedalo-publication-host:%s\n%s' <instance> "$(cat <credential file>)" | sha256sum`.
   `<credential file>` is the path in the agent unit's `LoadCredential=` line
   (`provision render` shows it). The two must be equal; the same value is rendered as
   `DEDALO_PUBLICATION_HOST_FINGERPRINT` in `engine.env.fragment`. A wrong instance and a
   wrong token give the same mismatch.

On the work host, `scripts/publication_host_pair.ts`, run as the user that runs Dédalo
(`cd /opt/dedalo/master_dedalo && sudo -u dedalo /opt/dedalo/.bun/bin/bun run
dedalo:pair-publication-host …` in the production layout: from the checkout, with the pinned
Bun named in full, because `sudo` resets `PATH`), adds the host from the
fragment and this bundle after proving the pairing live. The token comes from the pasted
fragment line, `--token-file` or `--token-stdin`. The engine's channel, client and panel
are `src/core/publication_host/` and the `publication_hosts` maintenance widget (spec
§2.1). The engine-side recipe `src/core/publication_host/pairing.ts` is held equal to
`src/security/pairing.ts` by `test/unit/publication_host_pairing_tripwire.test.ts`.
