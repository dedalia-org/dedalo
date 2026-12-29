# PUBLICATION HOST — a separate publication machine, controlled from the work system

> **Status 2026-10-08: BUILT — phases 1 to 6 (§8); phase 7, the guided install
> (`provision init`, §9), in integration.** This file is the definition the code implements;
> each phase's BUILT line in §8 names its modules and the command that proves it.
> Media-access details extend `engineering/MEDIA_PROTECTION.md`.

## 1. Topology and scope

Two machines, one institution:

- **Work host** (internal): the engine, the maintenance panel, the matrix Postgres,
  the media master tree. The ONLY writer of everything.
- **Publication host** (public): the website(s), the Publication APIs v1 (PHP) and v2
  (Bun), the published MariaDB, and the published media — either a copy (§5.2) or a
  read-only view of shared storage (§5.1).

The single-host install (work + publication on one machine) is unchanged and stays
first-class. A publication host is an ADDITION the panel learns about, never a mode the
single host must take.

### 1.1 Single machine, two hostnames (small institutions)

The same architecture on one server: two vhosts, one media tree, no network channel.

```
dedalo.museum.org (work)   → engine; media mode `private` (Rule A only, engine .htaccess)
www.museum.org   (public)  → website + API v1 + API v2; media = the §5.1 profile
                             rendered with --root <the real media path>
```

- **Why a separate hostname even here:** origin isolation. With the back-office under the
  website's origin, any XSS or compromised website plugin acts with a logged-in curator's
  session against `/dedalo/core/api/` (same origin → CORS does not apply). Separate
  hostnames also keep work cookies off the public site and let the back-office be
  firewalled alone. Moving to two machines later only moves the `www` vhost.
- **Media path into the public vhost:** the generated include's `Alias` points straight at
  the real media root. No symlink (it needs `FollowSymLinks` and isolates nothing) and no
  mount (same filesystem, same Apache). OPTIONAL hardening: read-only BIND mounts of only
  the public quality folders + `.publication/pub` into a separate root, rendered with that
  root, so a rule mistake cannot expose what is not mounted (cost: one fstab line per
  public quality; root-only ops, not panel-drivable).
- **Isolation by users, not network:** engine (`dedalo`, owns `../private` 0700, media RW,
  Postgres via unix socket + peer auth); web server reads media read-only (group);
  PHP-FPM pool user with `open_basedir` excluding media and `../private`; API v2 its own
  user; APIs use a read-only MariaDB user; systemd `ProtectSystem=strict`,
  `ReadWritePaths=` minimal, `NoNewPrivileges=yes` on the Bun services.
- **Control:** the SAME agent (§2, §6) listening on a local unix socket (the
  `publication/site_builder` precedent). One code path for one or two machines: the
  registry (phase 3) treats "local" as an ordinary publication host whose address is a
  socket. The panel's path for it needs no kit and no package (§9.14 *One machine first*):
  one block, run as root on this server, and init pairs the host itself.
- Backups must leave the machine (one disk carries work and public data).

### 1.2 One machine on Apache: shared media through the work instance's backend (2026-12-13)

Owner pick (a), after the work installer gave every Apache instance its OWN backend (E4:
`dedalo-web@<i>`, account `dw_<i>` whose only group is the instance group, one listener
`127.0.0.1:<port>`; `src/core/install/host/web/apache_backend.ts`). The host's Apache account
is then in NO instance group and cannot read the media, by design — so it never serves them.

```
www.museum.org (host Apache, publication vhost)
  <Location /dedalo/<mediaDir>/>  ProxyPass http://127.0.0.1:<port>/dedalo/<mediaDir>/
                                  Host rewritten to publication-media.dedalo.invalid
        │
        ▼
dedalo-web@<i> (dw_<i>, instance group)          one listener, two name-based vhosts
  1st (default): the work site — secret header, proxies, Rule A media gate
  2nd ServerName publication-media.dedalo.invalid — no secret; RedirectMatch 404 outside
      /dedalo/<mediaDir>/; IncludeOptional <rulesDir>/publication/dedalo_media_publication.apache.conf
      (the §5.1 Rule-B include, pushed by the agent's rules.apply)
```

- **Who owns what.** The work installer owns the backend, its `backend.conf` and its
  publication vhost (`PUBLICATION_MEDIA_HOST`, `PUBLICATION_RULES_FILE`). The agent owns
  `<rulesDir>/publication/` (agent : instance group, `2750`; the backend reads it by group)
  and the include in it. The work routes sit INSIDE the first vhost: a main-server
  Alias/`<Directory>` would be inherited by the publication vhost.
- **Declaration.** `media.backend {unit, user, group, port, config, httpd, path}` — `shared`
  mode on Apache only (`layout.ts deriveMediaBackend`). `provision init` fills it from the
  work installer's registry (`/var/lib/dedalo-install/instances/<i>.json` with a
  `web_backend_port`) when the declared shared root is that instance's MEDIA_PATH
  (`observe.ts observeWorkBackends`). The plan refuses — never creates — a missing backend
  account, group, httpd or configuration, and pins the last two as root's code.
- **What the agent does differently.** Root's rules oneshot writes into `RULES_DIR`, configtests with
  `<httpd> -t -f <backend.conf>` as the backend's account (`dw_<i>`), reloads
  `dedalo-web@<i>`, and the media-access probe judges `dw_<i>`. The host's own web unit and
  configtest stay provision's, for the vhost include.
- **Why the reserved Host.** A client's Host never reaches the backend (the proxy rewrites
  it), so the work site's name selects nothing through the publication site; the backend
  listens on loopback only, and its default vhost still demands the secret header.
- **Twins.** The spellings both packages share are held equal by
  `test/unit/pubhost_media_backend_twins.test.ts`; the whole topology (host Apache from the
  agent's own `apacheWebInclude` → real backend → Rule B) by
  `test/unit/web_site_gate_drill.test.ts` (h)/(i).
- **OPEN.** A declaration that DROPS `media.backend` leaves `<rulesDir>/publication/` and its
  include behind (retire.ts has no tree kind for it yet). Harmless while it stays (Rule B
  reads the live marker store; loopback only), but not removed. The EL10/SELinux live drill
  of this topology is Phase D.

## 2. The control channel (trust law)

The panel controls the publication host through a **publication agent**: a small Bun
daemon on the publication host (`publication/host_agent/`, its own package, its own
`.env`, its own tests — the `publication/site_builder` precedent).

1. **Direction is work → publication, only.** The publication host never opens a
   connection to the work host. The firewall states it; the agent holds no work-host
   credential and no work-host address.
2. **The channel is private and mutually authenticated (decided in phase 2).** Over a
   network: **mTLS** on a non-public port, firewalled to the work host's address, never
   routed through the public vhost. The provisioner runs a private CA on the publication
   host and issues a server certificate (SAN = the declared listen address, never a hostname
   or wildcard — the listen-host grammar below) plus ONE
   engine client certificate and key. The agent pins exactly that client CA (`Bun.serve`
   `requestCert` + `rejectUnauthorized`, constants in `src/boot.ts`, never configuration).
   A TLS listener whose certificate, key or client CA is missing, unreadable or not PEM
   refuses to BOOT. It never serves unverified. The engine's half leaves the host as one
   root-only `0600` file (`engine_bundle.pem`: client certificate, client key, CA) that the
   operator carries to the work host. WireGuard stays a RECOMMENDED network layer
   underneath, not a substitute: the agent cannot verify a tunnel, but it can verify a
   certificate. On a single machine (§1.1): a unix socket, mode 0660, group = the
   engine's. **Plain TCP does not exist**: the listener is `unix` or `tls` and nothing
   else. The agent's suite listens on a unix socket, and its mTLS gates bind TLS on
   `127.0.0.1` with their own scratch CA.
   **The listen-host grammar** is ONE function, `publication/host_agent/src/provision/layout.ts`
   `listenHostProblem` (zero-dependency; the declaration's zod schema, `derive()`, the init
   draft, the panel's `save_draft`/`propose_draft` and the pairing all call it): a canonical
   non-zero IPv4 dotted quad (`LISTEN_HOST_PATTERN`; its privacy is not checked — the
   operator's interface and firewall), OR a private IPv6 — ULA `fc00::/7`, or `::1` as the twin
   of the loopback IPv4 the first form admits — written bare in its RFC 5952 canonical form
   (`canonicalIpv6`: the WHATWG URL IPv6 serializer, `node:net` `isIPv6` first). Refused by name:
   link-local `fe80::/10` (DECISION 2026-11-25: bindable only with a zone id, which the cert SAN,
   an https URL — WHATWG refuses `%` — and the registry cannot carry; the message points to a
   ULA), brackets and zone ids, `::`, multicast, the IPv4-mapped and IPv4-compatible forms
   ("write the IPv4 itself"), and global, documentation and site-local addresses ("not a
   private IPv6"). The FAMILY refusal is named before the SPELLING one, so `::ffff:10.0.0.2` is
   refused as mapped, never told to respell itself; an accepted family in another spelling is
   refused with its canonical form, because downstream compares text. Every comparison of two
   hosts (`siblings.ts`, the engine's same-machine, paired-record, pairing-binding and
   registry-slot checks) goes through `comparableHost`/`sameListenHost`. Gates:
   `publication/host_agent/tests/provision_listen_ipv6.test.ts` (the grammar, the IP SAN with
   `checkIP`, a real mTLS handshake on `[::1]`), `test/unit/publication_host_ipv6_native.test.ts`
   (draft canonicalization, pairing, registry, a real `pairWith` → registry → `dialAgent` run
   against a mock agent on `[::1]`).
   The agent trusts any client certificate its OWN instance CA signed, so reissuing the
   engine bundle revokes nothing. Revoking a leaked bundle = rotating the CA (remove
   `tls/ca.pem` + `tls/ca.key`, `provision apply`): new CA and leaves, and the running
   agent is restarted (it loads TLS once, at boot).
3. **Pairing is proved, not assumed.** Every request except `GET /health` carries
   `Authorization: Bearer <token>` (≥ 32 chars, constant-time compare). The bearer is
   checked BEFORE route matching, so unauthenticated 401/404/405 answers are
   indistinguishable. `/health` publishes `instance_fingerprint =
   sha256('dedalo-publication-host:' + instance + '\n' + token)` (lowercase hex) and never
   the instance name. The engine recomputes it (`src/core/publication_host/pairing.ts`);
   `test/unit/publication_host_pairing_tripwire.test.ts` twins that with
   `publication/host_agent/src/security/pairing.ts`. The prefix is this protocol's own,
   not the site builder's `dedalo-site-instance:`: a proof for one protocol is never valid
   for the other. A wrong instance and a wrong token produce the same mismatch. Rotating
   the token (remove `credentials/SERVICE_TOKEN`, `provision apply`) mints a new one and
   restarts a running agent, which reads it once, at start (`LoadCredential=`). The three
   layers do three jobs. The certificate proves the caller is the paired engine's
   machine. The bearer proves it holds this host's secret. The fingerprint proves both
   sides mean the SAME host, so a mis-pasted env file names the mismatch instead of
   silently driving another institution's host.
4. **Closed command set.** The agent executes ONLY the commands in §6. There is no
   "run script", no shell, and no route that takes a filesystem path outside the agent's own
   roots: the copy-mode media commands (§6) take a path RELATIVE to `MEDIA_ROOT`, refused
   unless it stays there (no absolute, `.`/`..` or empty segment; a put also no hidden
   segment; nothing under the agent's own top-level `.publication/` or instance marker; no
   symlinked directory leading out — the real path is checked before anything is created
   or removed). Every child process
   goes through `publication/host_agent/src/exec.ts`, whose public API is a closed set of
   named commands with no free argv. A package test fails if any other module spawns.
5. **Least privilege, no root at runtime.** The agent runs as its own user and writes
   only under its state root (`publication_api/`, `rules_staging/`, `audit/`) and its API v2 tree
   (`<host_base>/api_v2/<instance>`: `releases/`, `staging/`, `links/`), plus the media root in
   `copy` mode and, on nginx `conf_d`, its own host map contribution: the unit's
   `ReadWritePaths=` (`render/unit_agent.ts`), nothing else. It holds NO
   sudo grant and runs with `NoNewPrivileges=yes` (SEC7-042/044). Its one grant, rendered and
   hash-stamped by the provisioner, is a **polkit** rule allowing `start` — nothing else — of
   `dedalo-pubhost-rules-<instance>.service`: root's oneshot, running root's own copy of
   `rules/rules_apply_main.ts` (`<host_base>/rules_applier/<instance>/current/`), which re-reads the
   candidate the agent staged in `rules_staging/`, judges it with its own directive allowlist,
   installs it, runs the configtest (`<bin> -t`, because a configtest must read root-only TLS keys;
   `<bin>` is the first real file in the closed per-server list `WEB_CONFIGTEST_CANDIDATES` —
   apache: `/usr/sbin/apache2ctl` (Debian/Ubuntu, where `apachectl` is a symlink),
   `/usr/sbin/apachectl` (RHEL); nginx: `/usr/sbin/nginx`), reloads the web unit and records the
   run in `rules/result.json`. The rule also allows `restart` and `stop` of its OWN v2 unit (`stop`: owner ruling 2026-12-16, RCZ-199), and `start`/`stop` of the v2 scratch
   template unit `<v2 unit>-scratch@<slot>` (one of the instance's four SCRATCH SLOTS `0`-`3` only,
   each on its own socket `/run/dedalo_publication_v2/<instance>/scratch<slot>/v2.sock` —
   `layout.ts` `v2Sockets`/`v2ScratchSocket`, owner ruling 2026-12-16, RCZ-049: v2 has no port;
   RCY-104; the `publication/site_builder`
   precedent; RCX-267, RCY-373: EVERY v2 install and rollback first lists its scratch units with
   an unprivileged `systemctl list-units --all` and stops each SLOT through
   the same pair, under the per-API lock where none is legitimately live — a scratch the agent died
   before stopping, or one whose `systemctl stop` failed after its refused release dir was removed,
   never keeps running. A listed instance that is NO SLOT — a port instance of an agent from before
   RCZ-049, a failed instance `--all` keeps — is never asked for (polkit
   would refuse it, and the sweep must not refuse every install after it): the install goes on,
   the agent's journal names it with root's command, the audit line carries it (`scratch_left`),
   and `provision apply` clears it as root (§9.3: `scratch-clear` = `systemctl stop` + `reset-failed`
   of every listed instance that is no slot, never a slot — that is the agent's, possibly a
   live install's). The sweep and the rule are gated as one contract against the RENDERED rule:
   `publication/host_agent/tests/scratch_sweep_grant.test.ts`) — and,
   on an nginx host whose http{} map is provisioned (§9.7), `start` of
   `dedalo-pubhost-map.service`, a root oneshot that takes no argument. fapolicyd adds NO pair
   (§9.11: the releases run by a rule file root wrote at provision time, so the agent asks root
   for nothing at a push). There is no shell and no free argv. The media include the agent installs
   is checked against a closed directive allowlist
   (`publication/host_agent/src/rules/directives.ts`) before root parses it: no module
   load, no include, no log or piped directive, no path outside MEDIA_ROOT. What remains
   runs at request time as the web-server user, the trust §2.6 already gives the paired
   engine.
   The nginx check is an allowlist PARSER, fail closed (RCX-114): root reads the include
   with nginx's own tokenizer, so a token is accepted only in a shape both readers cut the
   same way (a `${` that is not a whole `${name}`, a `\` before a separator, a quote inside
   or glued to a word, a byte that is not printable ASCII are refused, never interpreted), a
   statement only when its unquoted first word is a listed directive, and its arguments only
   in that directive's grammar (`if` is the file test under MEDIA_ROOT, nothing else). What an
   `alias` SERVES must stay under MEDIA_ROOT, not only its string (RCY-374): nginx replaces the
   matched prefix with the alias, so `location /m { alias <ROOT>/; }` serves `/m../x` from
   `<ROOT>/../x`. An alias stands only directly inside a location: a prefix one (none or `^~`)
   whose URI and alias both end in `/`, with no variable; or a regex one, as a fixed path or
   `<path>/$<name>` where `(?<name>…)` directly follows a literal `/`, holds no top-level `|`
   and runs to the end of the URI. Apache's `Alias` is held to the same law: mod_alias appends
   the rest of the URI to the path, so a URL ending in `/` needs a path ending in `/`
   (`Alias /m/ "<ROOT>"` would serve `/m/_old/x` from the sibling `<ROOT>_old/x`).
   SCOPE IS PART OF THE SHAPE (RCZ-048, RCZ-192): the include is loaded at the hosting site's
   vhost/server{} level, so a statement that judges well but stands outside the media scope acts on
   the whole site (a top-level `<If>`/`<FilesMatch>` with `SetHandler none`, an nginx
   `location = /wp-config.php { }` with no content decision, serve the site's PHP source). Apache:
   at the top level only `Alias` (its URL pinned to the engine's media URL) and a confined
   `<Directory <under MEDIA_ROOT>>`; every other listed directive or section only inside it.
   nginx: at the top level only the outer `location ^~ /dedalo/<segment>/`; each directive only
   in its listed blocks; a `location` closes only after a direct `alias` (the alias law) or a
   `return`, an `if` only after a `return`.
   The Apache check follows the same three laws (RCY-103): Apache's readers split words on
   apr_isspace (blank, tab, LF, VT, FF, CR) and mod_rewrite drops every word after the third, so
   a directive line is printable ASCII and tab only (a comment line may carry non-ASCII text,
   never a control byte or a final `\`), a `\` may not precede a blank, a quote or a `\`, a directive
   line holds no `${` (Apache replaces `${NAME}` with a `Define` or an environment variable of its own
   before the directive sees it: a header would send the web server's secrets), and a name is looked up among the list's own entries. The values Apache INTERPRETS are closed to the
   renderers' literal shapes: `Header always set|unset <name> ["<value>"]` with no `%` format and
   no `expr=` (`expr=%{file:…}` would send any readable file to every visitor), `<If>` only
   `%{REQUEST_URI} =~|!~ m#…#[i]` terms joined by `||`/`&&` (no `file()`), `RewriteCond` only
   `<path under MEDIA_ROOT> -f|!-f`. A value of the REQUEST stands in a file test only in a marker path:
   Apache `.publication/pub/$1_$2`, followed at once by the rule whose groups 1 and 2 are the section and
   the record id; nginx `.publication/pub/${dd_s}_${dd_i}` (those two captures) and
   `.publication/auth/$dedalo_auth_key`. nginx's comment group `(?#…)` is refused (RDA-416/493). Gates: `publication/host_agent/tests/rules_directives.test.ts`
   (hand corpora, the nginx differential modelling the alias substitution) and
   `test/unit/publication_host_rules_allowlist_tripwire.test.ts` (an Apache differential over a
   port of Apache's readers).
   **Pushed release code never runs as the agent user.** The agent uid holds the
   TLS server key and the bearer, writes the candidates root's rules oneshot reads, and starts
   that oneshot. Release code running as that uid would hold all of it. So
   `exec.ts` `v2ScratchBoot` repoints `links/scratch` (API v2's tree) at the committed `releases/<id>` and
   `systemctl start`s `<v2 unit>-scratch@<port>`: the release under test runs as the v2
   user in v2's sandbox, with `v2.env` read by systemd. No named command runs `BUN_BIN`
   (pinned in `publication/host_agent/tests/exec.test.ts`).
6. **Trust model (stated, not hoped).** A compromised work host means a compromised
   publication host, because `release.install` runs code the work host pushed. The reverse
   does not hold: the publication host has no work-host credential and no work-host
   address (1.). The agent therefore validates SHAPE (the sha256 stamp, the bundle grammar
   of §3, path confinement) and the PRIVILEGE BOUNDARY (the media include's directive
   allowlist of item 5, and release code that never runs as the agent user), and never the
   INTENT of the paired engine. A check on which release the only writer chose would protect
   nothing, so there is no downgrade refusal. A check that keeps the engine's trust from
   becoming ROOT is not one of those: the engine is trusted with what the web-server and
   v2 users can do, never with root.
   Every `current` swap is recorded `from → to` in the agent's append-only audit log.
   **The log is rotated and sealed by root, never by the agent** (owner ruling 2026-12-06 #5;
   `publication/host_agent/src/audit_chain.ts`, WC-2026-12-06-pubhost-audit-rotation). Apply
   installs `<agent unit>-audit-rotate.{service,timer}` (`render/audit_rotate.ts`): an hourly
   root oneshot that runs the fixed entry `src/audit_rotate_main.ts` with an empty environment
   from ROOT'S OWN COPY, `<host_base>/audit_rotator/<instance>/current/` (RCY-100, the host-map renderer
   pattern: `src/provision/audit_rotator.ts`): the entry's value-import closure
   (`AUDIT_ROTATOR_FILES`, held equal to the computed closure by
   `tests/provision_audit_rotator.test.ts`), a copy of the verified Bun as `<dir>/bun`, an empty
   `empty.bunfig.toml` (`--config=`, so no preload) and a `VERSION` record of the copied bytes'
   digest written LAST — the closure AND the Bun, so a Bun-only upgrade reaches the copy too;
   plan reinstalls when the record is absent or names other bytes, SWITCHED WHOLE like the runtime
   copy (see *Root copies switched whole* below). Never
   agent_dir, never the pinned Bun path: no byte a non-root principal can write is executed by
   root (the census in the same gate: every `User=root` unit's Exec paths and WorkingDirectory
   lie under `<host_base>/`). Root copies from agent_dir, so plan refuses an agent_dir holding
   ANY entry a non-root principal could replace (`agentTreeTrustRefusals`, RCY-259 — owner,
   group/other write, judged on every walked entry), and any symbolic link standing on the path of
   a file root copies (RCZ-167: the walk never descends a link, and the copy's O_NOFOLLOW guards
   only the last component). It rotates at a calendar month or
   64 MiB. No line is lost to it, by a LOCK (`src/audit_append.ts`): every agent append takes
   a shared flock on the live file and re-checks that its descriptor still names the path;
   root takes an exclusive flock, which waits for every append in flight, and holding it
   stamps the next file's START line, links the live file aside and renames a ready
   agent-owned file over the path (no instant without a trail). `audit/` is `0700` (fchmod on a
   directory descriptor) from before the ready file exists until it carries `+a`, so no agent
   descriptor on the new inode can exist without O_APPEND; agent appends wait the window out
   (EACCES retried within their deadline — RCZ-047). Before the link the live
   bytes are made durable (fsync) and their length and sha256 recorded (root `0400`, RCY-101),
   and before the lock goes the set-aside inode is seized (root `0400`, `chattr +a`); the seal
   proves the file still begins with exactly the recorded bytes, or refuses and keeps it as
   evidence. A run that finishes a crashed rotation clears `+a` before seizing again (the
   kernel refuses chown/chmod on an append-only inode). A capture whose swap never renamed is
   PROVED against the live file (it must still begin with the captured bytes) and kept until the
   next capture re-proves it; a mismatch is refused as evidence and every later run reports
   BROKEN (RCZ-253). The entry refuses (exit 2), before any operation, an audit directory — or
   any ancestor — that is not root-owned or is group/other-writable, and every owner/mode change
   is fchown/fchmod on a descriptor, never by path (RCZ-052); the unit has `PrivateDevices=yes`
   and `CapabilityBoundingSet=CAP_CHOWN CAP_DAC_OVERRIDE CAP_FOWNER CAP_LINUX_IMMUTABLE`. The old inode is sealed under
   an exclusive lock again: gzip, root `0400`, `chattr +i`, `audit/segments/audit.<n>.jsonl.gz`.
   Each segment starts with the sha256 of the previous sealed file; `audit/chain.head` names
   the newest and the sha256 of the content it sealed, so a run that crashed after the head
   only removes the leftover (never seals it twice); one that crashed after the link but before
   the rename is undone and redone under the lock (never the stale START). Every run re-asserts `chattr +a` on the
   live file, then reopens `audit/` to `0755` — even after a refused recovery; a swap step that
   throws (the process alive) is repaired at once in that order and still reported BROKEN, and a
   capture the head's segment already sealed (a crash in the pre-RCZ-253 cleanup order) is
   dropped and said, never proved against the new live file. A run KILLED inside the closed
   window leaves `audit/` root `0700`: the rotate service reruns a killed run (`Restart=on-abnormal`,
   30 s; never a BROKEN exit), and the agent unit `Wants=`/`After=` it, so
   root's rotator recovers and reopens it before every agent start (boot included), and the
   agent's boot preflight waits a root `0700` `audit/` out within 10 s, then refuses naming the
   closed window — never "does not exist" (EACCES is said as EACCES). The
   file starts with a `start` line, which readers skip (`audit.ts`) and init reads as
   "rotated: not known" (`init/pair.ts`). With a `chain.head`, a live file that is missing, or whose
   first line is no `start` continuing the head, is BROKEN; sealing it keeps the entries and records
   the gap in the seal header (`start_problem`), so the break stays (RDA-1764). Retention keeps all; only the declaration's
   `audit_retention_months` deletes, leaving a tombstone the chain verifies. Gate:
   `publication/host_agent/tests/audit_chain.test.ts` (real rotate drill, a concurrent
   appender, an append held mid-lock across the swap and one opened before it — seams, not
   timers —, a crash at every step, chain verify, every tamper red); on a real EL kernel and
   filesystem, the EL drill's `audit-rotate` leg.
7. **The provisioner's inputs are root's alone.** Root renders the polkit rule
   and the units from the declaration and runs the code it names, so each input must be
   changeable by root only (uid 0; the user table is never consulted). The code paths
   (`agent_dir`, its entry point, `php_bin`, `bun_bin`, the configtest binary) are judged in
   `publication/host_agent/src/provision/plan.ts` (`trustProblem`, `ancestorsBelow`). The
   declaration is judged in `src/provision/cli.ts` `declarationTrustProblems` on `check` and
   `apply`, BEFORE it is read: a regular file by lstat (a symlink is refused, never
   followed), uid 0, `mode & 022 == 0`, and every ancestor up to and including `/` a real
   directory with the same owner and mode. The sibling declarations the multi-instance
   isolation check reads are judged the same way before each is read (a sibling a non-root
   user can edit steers that check), and so are the config base and its ancestors even
   when it holds no sibling or `--declaration` points elsewhere (whoever can write there can
   remove a sibling and hide a clash). A failure is a plan refusal (exit 3); `render` is
   exempt (no root, writes nothing). Residual: the read after the check is a plain read,
   not an fstat of an `O_NOFOLLOW` descriptor; it is closed only because the checked chain
   is root-only.
   **Root-owned runtime copy; agent_dir is source-only** (owner ruling 2026-12-16, RCZ-057:
   "(a) root-owned copy. Agent + v2 units run a root copy of bun + agent tree under
   <host_base>/<i>/; agent_dir is source-only"). The copy lives at `<host_base>/runtime/<i>/`,
   NOT the ruling's literal `<host_base>/<i>/` (owner noted 2026-12-17: instance names like
   `locks`/`nginx_map` would collide). The agent unit and both v2 units exec
   `<host_base>/runtime/<instance>/current/bun` (`layout.agentRuntimeDir`; `runtime/` because a bare
   `<host_base>/<instance>` collides with the host-wide `locks`/`nginx_map`/`map_renderer`/
   `audit_rotator` names, all valid instance names); the agent runs that copy's
   `src/index.ts` with `--no-env-file --no-install --config=<copy>/empty.bunfig.toml`, v2 still
   runs its RELEASE tree (only its Bun moved). `src/provision/agent_runtime.ts` derives the
   file set (`package.json`, `src/` whole, each production dependency's `node_modules/<name>/`
   transitively from the manifests; a link or special file refuses), `plan.ts`
   `planAgentRuntime` installs it with the `runtime-install` action (root:root, dirs 0755,
   files 0644, bun 0755, VERSION last) only after the per-file trust walk of agent_dir
   (RCY-259), replaces it by digest (set + bun), restarts the agent on a reinstall and v2 when
   the copied Bun changed. SWITCHED WHOLE (review finding 7): `runtime/<instance>/` is the
   instance's real directory (`layout.agentRuntimeRoot`, root 0755); each version is installed
   into a FRESH `<digest>/` beside the serving one (VERSION last, fsynced), then the root-owned
   link `current` is pointed at it by rename (`ProvisionIo.switchLink`); the previous version and
   any leftover are removed in the plan's tail, after the restarts (a leftover version with
   nothing to install restarts both units: an earlier switch's follow-through did not run). A
   `current` that is not root's link to a root-owned, group/other-closed version directory is
   refused (`runtimeLinkVerdict`), never replaced. Versions live INSIDE the instance's directory,
   not as `runtime/<instance>.<digest>` siblings, because fapolicyd's `dir=` and SELinux file
   contexts match the resolved path: the fapolicyd runtime rule and row P name
   `agentRuntimeRoot`, row P/bun `<root>/[0-9a-f]{64}/bun` — no rule widens. Gate:
   `tests/provision_host_io.test.ts` "an apply stopped mid-install …" (real io: the previous
   version serves byte-for-byte, the next apply clears the half-made one and switches) and "interrupted twice and more …"
   (the clear renames onto `<digest>.dedalo-provision.retired`: a retirement of that name cut short
   is finished by the install first, never left to the tail — final review #8/#9). The copy is hashed
   as it is written and must make the digest its directory is named by before VERSION and the switch
   (agent_dir changed after the plan: refused, never named — review round 3 #4; gate "agent_dir changed
   between plan and apply …"); a switch temp link left by a killed apply is the next switch's to clear,
   never a removal after it (round 3 #0).
   **Root copies switched whole** (coordinator ruling 2026-12-17 under the owner's delegation): the
   host map renderer (`<host_base>/map_renderer/`, `layout.host.mapRendererRoot`) and each audit
   rotator (`<host_base>/audit_rotator/<instance>/`, `layout.auditRotatorRoot`) have the runtime
   copy's shape and go through its ONE door — `plan.ts` `planRootCopy` (one `runtime-install` per
   copy: label, mode, whether the Bun is in the digest — the renderer's is not, it is host-wide and
   ordered by revision), `apply.ts` `installRuntimeVersion` / `switchLink` / `clearVersionDir`, the
   same leftovers, resume and tail removals. Their units name `current`
   (`layout.host.mapRendererDir`, `layout.auditRotatorDir`), so a run never reads a copy taken
   while its source changed: those bytes do not make the digest, get no VERSION and are never
   switched in. The renderer's `identities.json` (and its write temp) stays at the real directory,
   kept by the removals. A host still holding today's in-place copy migrates on the next apply:
   no `current` → install; the flat files are removed (`remove-leftover`) and the flat `src/` retired —
   every removal under a copy's root in the TAIL, after `daemon-reload` and the restarts, because the
   unit systemd has loaded still names the flat Bun until the reload (review of the versioned copies,
   finding 0). The reload is RESUMABLE: `exec.unitState` observes `NeedDaemonReload` for the units
   the plan renders (`plan.ts managedUnitNames`: agent, v2, audit-rotate service + timer, the host map
   unit when managed — never the web server's or PHP-FPM's), and a yes plans `daemon-reload` with no
   write, so an apply killed between its unit writes and its reload is finished by the next. MIXED
   VERSIONS (residual, the RCY-267 one extended): an agent older than renderer revision 7 reads no
   flat `map_renderer/VERSION`, judges the renderer absent and puts a flat copy back — the two
   apply runs revert each other until every instance on the host runs revision 7 or later. Upgrade
   every instance on a host together (as for agents older than RCY-267). fapolicyd
   names the real directories (unchanged paths); SELinux rows Q and R the real directories, Q/bun
   and R/bun `<root>/[0-9a-f]{64}/bun`. Gates: `provision_host_io.test.ts` "the audit rotator's copy,
   switched whole: interrupted, or its source changed during the copy …" (real io: the live copy is
   the previous version byte-for-byte; the next apply converges, plan `[]`), `provision_apply.test.ts`
   "a root copy: a fresh version directory …" and "the renderer's copy on a real tree …" (migrated
   beside identities.json, interrupted then converged, a `current` that is not root's switch
   refused), `provision_host_io.test.ts` "the audit rotator's migration, killed at daemon-reload …"
   and "the audit rotator's `current` that is not root's switch …", `provision_plan.test.ts`
   "migrating both copies while their units change …" and "NeedDaemonReload of a unit this plan
   renders …", "a new version of each root copy on an enforcing host …" (the copy root's recursive
   restorecon after the install: a fresh version's Bun is bin_t only once relabelled), `init_exec.test.ts`
   "unitState.needsReload …". A leftover that is itself a provisioner temp (`x.dedalo-provision.tmp`)
   is removed as one, never renamed (the removal of `x` may have taken it). A `current` that is not
   root's switch is said before an unreadable source (all three copies). Init rollback (owner ruling
   2026-12-17, Q7): after `restoreTrees` puts agent_dir back, `provision apply` runs again for
   this instance (when its apply ran in the run) and for every sibling sharing agent_dir
   (`code_install.sharedBy`; each with its own declaration and lock), so no runtime copy is left
   differing from its restored source; a failing re-apply is said, never thrown over the first
   failure (gates: `tests/init_act.test.ts` Q7 legs, `tests/init_run.test.ts` case 12b). Forward
   path, same invariant (owner ruling 2026-12-17): `declaration.shared_code=act` runs each sibling
   sharing agent_dir OR bun_bin through its own `provision apply` (`unit_restart.applyFirst`, own
   declaration + lock, before this instance's restart) instead of restarting its old copy; a
   sibling apply that does not finish fails the step (rollback + re-apply). Printed apply commands
   name the kept install.sh only once it exists before the run (`CompareCtx.keptInstall`);
   before that, a refusal prints the Q9 first-run instruction and an item init runs itself prints
   none (gates: `tests/init_act.test.ts` sibling legs, `tests/init_compare.test.ts`,
   `tests/init_run.test.ts` case 12 + P2). No unit names `agent_dir`,
   `bun_bin` or a home path (gate: `tests/provision_agent_runtime.test.ts`, the unit census
   over every committed example; the copy BOOTS from the derived set alone). SELinux rows
   `P` (usr_t) / `P/bun` (bin_t); fapolicyd treats the copy as a runtime directory. The
   agent's reach of agent_dir/bun_bin is no longer judged (Access below).
   **Bun per site.** `bun_bin` is each instance's own Bun, at the work host's `.bun-version`,
   in `/home/<site>/.bun/` and root-owned (root copies it into the runtime copy, and runs it
   for its own `provision` commands), so sites upgrade independently; the panel's `bun_version` check (§2.1) reds on any drift. The
   binary is installed from the release archive checked against the committed hash table
   `.bun-sha256`, generated only from Bun's signed `SHASUMS256.txt.asc` (§9.10), never a
   download piped into a root shell: the panel check compares a SELF-REPORTED version, so it
   proves drift, not integrity.
   **The instance lock.** `provision apply` takes `provision init`'s instance lock exclusive
   and `provision check` shared, BEFORE reading the declaration (§9.6): a hand-run apply can
   never interleave with init, and a check during either answers exit 5 (busy), not drift.
   **Development dependencies.** `plan` refuses an `agent_dir` whose `node_modules/` holds
   any of the agent package's devDependencies (`plan.ts AGENT_DEV_DEPENDENCIES`, held equal
   to `package.json`), like `.test-tmp/`: the deployment install is `bun run
   hostagent:install` (frozen, production-only).
   **Access.** Root-only is necessary, not sufficient: the services run as non-root
   accounts and must still READ what they run. `plan` judges each runner with the
   credentials its rendered unit gives it (`access.ts` `unitCredentials`; the agent's and
   v2's `Group=`/`SupplementaryGroups=` are ONE value, `agentUnitGroups`/`v2UnitGroups`, that
   the renderer emits its lines from and `plan` judges with — `provision_access.test.ts`
   parses the rendered units back against it; v1
   its database groups via the pinned `id -g`/`id -G` command), on the single mode class the
   kernel consults: x above root's runtime copy (agent, v2; RCZ-057 — agent_dir and
   `bun_bin` are sources only root reads, so a root-only checkout is fine; the walk of
   agent_dir is the TRUST walk's, and over `AGENT_TREE_WALK_CAP` or an unlistable dir it
   refuses, never skips); r+x on `php_bin` (agent); x above the state root (all three). Mode bits only, so an ACL grant is refused: the check errs toward refusal, never
   toward a unit that dies with `EACCES`. On a unix listener `engineGroupRefusal` refuses an
   `engine_group` that `agent_user`/`v1.user`/`v2.user` holds, primary or supplementary, or that is
   `v2.group` (by name). Membership of the work system's account is unknown to the
   declaration and NOT checked: the operator's socket request as that account is the proof.
   **Several instances on one host** (`siblings.ts`, judged on every `check`/`apply` against
   every sibling declaration, BOTH directions, so the instance applied second is refused):
   disjoint principals (agent, v1, v2 users); a group that OPENS an instance (`v2.group` reads
   `v2.env`, `engine_group` its socket, the v2 socket group its v2) held by none of the other's side — its `v2.group`,
   `engine_group`, or any primary or supplementary group of its agent/v1/v2 users, compared by
   gid through `provision`'s own `getent group`/`id -g`/`id -G` (RCY-271; one `engine_group`
   shared by two instances of one work system is the normal case); a loopback TLS agent listener
   never on another's port (RCY-265); and ONE v2 SOCKET TREE per instance,
   `/run/dedalo_publication_v2/<instance>/` (live + slots, derived from the instance name, so two
   instances' trees never meet — one declaration per instance is the gate). **Owner ruling
   2026-12-16 (RCZ-049): v2 listens on a per-instance unix socket, the web server proxies to it
   (Apache `ProxyPass unix:<socket>|http://localhost<path>/`, nginx `proxy_pass
   http://unix:<socket>:<path>/`), and the loopback ports go away.** Each v2 unit's socket lives in
   its OWN systemd `RuntimeDirectory=` (created at start, removed at stop: no stale socket, no
   free-slot bookkeeping), v2 creates it 0660 (`UNIX_SOCKET`, set by env(1) in `ExecStart=`; v2
   refuses it in standalone mode and takes the caller only from `X-Forwarded-For`): the server is
   only ever told a socket path, on every host. Where systemd is built with its BPF framework,
   `SocketBindDeny=any` (§9.9) also refuses any v2 unit an IP bind, and the root-reaching AGENT any
   beyond its own TLS listener port (a unix agent all); elsewhere (RHEL 9, Ubuntu 24.04) systemd
   ignores the line. A declaration that still names `v2.port`
   is refused with what to do. **Owner ruling 2026-12-17 (Q5/Q6, RCZ-049): WHO connects.** Q5 —
   a per-instance group, `<instance>_v2sock` (`layout.ts` `v2SocketGroup`, derived, never
   declared; `v2.group` or `engine_group` naming it is refused), holds exactly the web server's
   account and the agent. The joining account is the SITE server's (`webUserFor(site.family,
   web.server)`), never a media backend's (`layout.agentWeb`): the v2 proxy (`ProxyPass unix:` /
   `proxy_pass http://unix:`) lives in the site's web include, so only the site server's workers
   ever connect; a media backend serves media files and never proxies v2 (engineering fact, ruled
   with Q11). Both v2 units run with it as `Group=` (`v2.group` moves to
   `SupplementaryGroups=`), so systemd creates the runtime directory v2-owned with that group,
   `MODES.v2Runtime` 0710, and the socket carries it (v2's egid); the agent holds it through its
   unit's `SupplementaryGroups=` (its account untouched). `provision apply` creates the group
   (`groupadd --system`) and puts the web account in it (`usermod -aG`) — the one named exception
   to "apply never creates accounts" (§9.1, Q11) — first in the tail, then
   configtests and reloads the web server, whose new workers take the group — through two doors
   that admit only THIS instance's group (`v2SocketGroup(instance)`, re-derived from the instance
   the action carries; another instance's `_v2sock` is refused, Q11) and only a web server account (`exec.ts`
   `v2SocketGroupProblem`/`v2SocketMemberProblem`; the closed set is 33). A membership already
   there is right, never redone. No site: the group holds the agent only and `check` names the
   operator's `usermod -aG` for the account of the web server they proxy with. A sibling's
   account holding the group is refused like any opening group. DAC only, no ACL. Q6 — under
   SELinux the instance's socket tree `/run/dedalo_publication_v2/<instance>(/.*)?` gets its own
   file type `dedalo_publication_v2_run_t` (§9.8, row Y), and the policy module lets `httpd_t`
   search it, write its socket file and `connectto` `unconfined_service_t` (no domain of ours:
   the 2026-10-09 decision stands). The v1 PHP-FPM pool, which runs pushed v1 code in the
   distribution's master, is not fenced (OPEN, RCZ-049: an owner topology question). The release
   install proves each 200 it acts on came from the unit itself (below, §3) — the check that holds
   even where systemd lacks its BPF framework (§9.9). A group that OPENS an instance is never the
   host-wide `dedalo_pubhost` (every agent unit holds it, `derive()` refuses it), and the groups a
   unit is GRANTED at run time (`Group=`/`SupplementaryGroups=`) count as held (RCZ-171). One work
   instance's media backend serves ONE publication instance: two declarations naming the same
   `media.backend.unit` or rules directory are refused (RCZ-054 — the backend loads one include;
   owner ruling 2026-12-16: two publication instances on one media backend is not a wanted
   topology, so a refusal, never a namespace).

Rejected alternatives, for the record: manual operation (drift, no panel visibility,
unpublish depends on a human); SSH scripts from the engine (a shell credential for a
public host in the engine's hands); a hosting panel's API (far wider than the job);
publication-host pull (reverses the firewall direction).

Rejected for the transport (phase 2): bearer over WireGuard alone. A leaked bearer would
then be enough to drive the host. With mTLS it is useless without the engine's client key.

### 2.1 The engine side (phase 3)

- **Registry.** `<private>/publication_hosts.json` (0600), `{"version":1,"hosts":[…]}`,
  one record per host keyed by `name` (`^[a-z][a-z0-9_]{1,31}$`). A record holds the
  agent's instance, the expected pairing fingerprint, the address (`tls` host + port, or
  `unix` socket), and the three panel-editable fields: `public_url`, `qualities`
  (null = the engine's public qualities) and the `probe` paths (phase 6). It holds no
  secret. `public_url` is an http(s) bare origin (`isPublicUrlOrigin`): the panel proposes
  `https://`, prefixes it to a scheme-less entry, and accepts `http://` (an http-only
  intranet site) with a save notice (`PUBLIC_URL_HTTP_NOTICE`), never a refusal. A `tls` host
  is stored in RFC 5952 form when it is IPv6 (`validatedTlsHost`, on load and save); a zone id
  is a shape error. It is written tmp → fsync → rename under a lock
  (`src/core/publication_host/registry.ts`). An absent file means no host. A file that is
  unreadable, malformed or carries a duplicate name makes the panel show `registry_invalid`;
  it is never treated as empty and never as a partial list. The registry decides where the
  engine dials, so it is read only as a regular file (opened `O_NOFOLLOW|O_NONBLOCK`: no
  symlink, no FIFO) of mode exactly 0600 owned by the engine user; anything else is
  `unreadable`. The lock file is opened `O_NOFOLLOW` too. It is not `ts_state.json`,
  whose writer is not atomic and resets to defaults when the file is corrupt.
- **Secrets.** Each host has `<private>/publication_hosts/<name>/` (0700) holding `token`,
  plus `engine_bundle.pem` for a TLS host only (a unix pairing stores none:
  `writeHostSecrets(name, token, null)` removes a stale one), each 0600 and owned by the
  engine user (`src/core/publication_host/secrets.ts`). Every read `lstat`s the root and the host dir
  first (a symlink, a non-directory or a mode other than 0700 is refused, never read as
  absence) and opens the file `O_NOFOLLOW|O_NONBLOCK`. They never appear in the registry,
  `ts_state.json`, a panel payload, a log, the activity audit or an error detail. The panel
  reports only their presence. They are not in `.env` because that file is append-only and
  frozen at boot (a rotated token would need a restart), and its fixed key names cannot
  express N hosts.
- **Adding a host is an operator ceremony on the work host, never a typed address.**
  `scripts/publication_host_pair.ts` runs as the user that runs Dédalo, the owner of
  `<private>` (`sudo -u <engine user> …`). It refuses any other uid, root included,
  because root-owned 0600 secrets would be unreadable by the engine. It reads the agent's
  `engine.env.fragment` and `engine_bundle.pem`. The token comes from the pasted fragment
  line, a 0600 `--token-file` or `--token-stdin`, and never from argv. The CLI refuses
  placeholders, contradictions and credential files readable by others, and proves the
  pairing live (the `/health` fingerprint, no bearer). The proof reads its TLS material from
  the secrets store (the one door reads it nowhere else), so it uses a temporary 0600 copy
  under the reserved name `pairing_<hex>` in `<private>/publication_hosts/`, removed whatever
  the outcome; a killed run leaves it until a later run sweeps it, after an hour. Only after
  the proof does it write the secrets under the host's name and the registry record, under
  one registry lock. `--dry-run` keeps nothing and sweeps nothing. `--public-url <origin>` (add /
  replace) is the site's public origin as `provision init` judged it from the vhost, scheme and
  port included; init passes it on every pairing it runs or prints, and a first pairing records it
  over the panel draft's `https://<domain>` guess (`pair_flow.ts recordedPublicUrl`; a re-pair keeps
  the registry's own). An address typed into a web form would be an SSRF and
  credential-exfiltration surface. The panel edits only `public_url`, `qualities` and the
  probe paths, and it can remove a host. ONE exception, still without a typed address: the
  panel's `pair_package` (§9.14) pairs a two-machine host from the sealed package, whose
  address must equal the listener of a draft the panel itself created and is proved live. The
  pairing itself is ONE implementation, `src/core/publication_host/pair_flow.ts` `pairWith`
  (fragment grammar, address policy, token, bundle rule, fingerprint, slot, live proof, the
  locked commit), which the CLI and the panel both call.
- **One door.** `src/core/publication_host/transport.ts` is the only engine code that
  dials an agent. It is the fourth outbound door (`engineering/OUTBOUND_SPEC.md` §2.1):
  exact address, mTLS or unix, bounded, redirects refused.
- **Pairing before the bearer** (`src/core/publication_host/agent_client.ts`, the
  `tools/tool_sitebuilder/server/daemon_client.ts` order): an unauthenticated `GET /health`,
  the fingerprint compared, and only then the bearer request. A mismatch (for example, the
  agent re-provisioned with a new token) is `publication_host.pairing_mismatch`. The
  bearer is never sent and nothing is applied. The fingerprint is public (the agent
  publishes it on `/health`), so this check detects drift and misrouting, not an impostor:
  impostor resistance comes from the mTLS CA pin (a TLS host) and the socket filesystem
  check (a unix host, `socket_perms`, `engineering/OUTBOUND_SPEC.md` §2.1). Read-path
  residual: a read (`status`, `media.probe`) reuses a cached proof keyed on the registry's
  fingerprint and address; every mutation proves live.
- **Errors** are the `publication_host.*` family: `unconfigured`, `registry_invalid`,
  `unreachable`, `pairing_mismatch`, `auth`, `rejected` (an agent 4xx refusal), `failed`
  (an agent 5xx), `busy` (an agent 409, OR the work host's own registry lock held past its
  wait by the pairing command or another panel write — `wire.ts` `registryError`, logged as
  `registry_reason: locked`) and `timeout`. The agent's problem `reason` maps to a public
  sentence (`src/core/publication_host/wire.ts`). The agent's prose is logged, never shown.
- **The panel** is the `publication_hosts` maintenance widget (category `publication`,
  `src/core/area_maintenance/widgets/publication_hosts.ts`, wire entry
  `engineering/wire_contract/WC-2026-10-03-publication-hosts-widget.md`). For each host it
  shows the checks `registry`, `secrets`, `reachable`, `pairing`, `agent_version`,
  `bun_version`, `media_mode`, `media_mount`, `media_read_only`, `media_web_traversable`,
  `rules_hash`, `api_v1` and `api_v2`, the expected vs reported rule hash (§5.1), the expected vs reported Bun version
  (row field `bun: {expected, reported}`), and each API's current/previous release.
  `bun_version` (`src/core/publication_host/host_status.ts`) compares the agent's `status`
  `bun_version` with the work host's pin (repo-root `.bun-version`, read by the update
  panel's `bunPinOf`): exact equality is `ok`; any difference (patch, minor, a prerelease or
  build tail) is `blocked`, as is a value not shaped like a Bun version (`malformed`); an
  unreachable or unproved agent (`status_unavailable`), an empty value (`not_reported`) and
  an unpinned work host (`unpinned`) are `unknown`. `media_web_traversable` reads the probe's
  `web_traversable` (§6): `false` is `blocked` `not_web_traversable` in BOTH modes (the agent
  computes the kernel's discretionary answer for the web server's account — owner, group, mode
  and access list of each level, the account's groups — so a level that refuses that account
  makes every published file 404 while the agent itself may read it fine; WC-2026-12-01-
  publication-host-web-access-computed retired the shared-mode `unknown`
  `unverified_owner_group`); `null` on a serving host is `unknown` `unmeasured` (root absent, or
  a fact the agent could not read: an access list, an account the group database files do not
  list) — turned `ok` `proven_by_public_gate` by `attachProbe` while the public-URL probe (§7)
  holds a fresh `ok`: a published file fetched through the web server was reached by that very
  identity; mode `none` is `ok`. `media_mount` of a SHARED host that lists its
  store and counts no marker is decided WITH THE WORK SYSTEM'S OWN STORE (review febefad040 F3;
  `HostStatusInput.workStore`, read once per panel by `media/protection.ts markerStoreFacts`):
  zero markers is what a host nothing was published to answers and exactly what an unmounted
  export answers (the mountpoint directory stays, empty), and a wrong `media.root` — the agent
  cannot tell which, the work system can. It has published n and the host counts none →
  `blocked` `no_markers_of_<n>:<cause>` (n past 1000 reads `1000_or_more`: the count stops there); nothing is published yet but its `.publication` is
  there and the host's root has none → `blocked` `store_not_seen:<cause>`; its own `pub/` could
  not be listed → `unknown` `work_store_unreadable`; ONLY "the work system published nothing AND
  the host sees nothing" is `ok` `nothing_published_yet`. `<cause>` is the probe's
  `own_filesystem`: `root_not_a_mount` (the root is on its parent's device: nothing is mounted
  there), `mount_without_the_store` (a filesystem is mounted, not this work system's media),
  `mount_unknown`. `reported` is null unless the status is
  trusted and shaped, so agent text never reaches the row. Exact equality because the
  engine and the agent share Bun-coupled behaviour (`Bun.sql`, `Bun.serve`). A
  failure minted before anything was dialled (the local token-vs-registry pairing check,
  the registry lock's `busy`; coordinate `stage: 'local'`) never reads `ok` on `reachable`
  or `pairing`. The actions `apply_rules`, `probe`, `rollback_api`, `set_host_fields` and `remove_host` are
  ROOT-ONLY: the Dédalo root user, as in the `media_control` precedent. A global admin
  who is not root is refused `perm.superuser_required` AT THE DOOR (RCX-295:
  `publication_hosts.*` are superuser doors, so no handler runs and nothing is read on that
  admin's behalf), and no agent call is made; it reads the checks
  without the host's network address. `media_control` carries one read-only line
  linking to the panel.

## 3. Publication API deployment

> **Addendum 2026-10-09 — the Publication API v1 is OPTIONAL** (§3.1). Read it first: the
> v1 tree below exists only on an instance that declares v1.

Each API is its own deployable on the publication host, code from the engine's verified
release, state outside the code:

```
<pub root>/publication_api/v1/          shared/server_config_api.php   releases/<release>/   links/current -> ../releases/<release>
<host_base>/api_v2/<instance>/          releases/<release>/   links/current -> ../releases/<release>   staging/
<config_base>/<instance>/v2.env         root:root 0600
```

- **API v2 is outside the site's home, in every layout** (owner decision 2026-12-23, item 15;
  `wire_contract/WC-2026-12-23-pubhost-api-v2-outside-home.md`). Its unit is always restarted: under the
  home, an account that can rename a directory above the tree chose the code it runs, or its settings.
  Configuration is under /etc, code under /var/lib, below directories only root writes; the agent owns
  `releases/`, `staging/` and `links/` and nothing above them, so it installs and switches releases with no
  new privilege. v1 stays in the state root: its pool runs as the site's v1 account from PHP-FPM.
- **The move of an existing host** (`src/provision/v2_move.ts`, doors `v2_move_io.ts`) is part of `apply`:
  copy `v2.env` byte for byte and every whole release, make `current`, then the units, daemon-reload and
  restarts, and only once v2 stays active from the new place, and a second look finds nothing that is not
  carried, remove the old tree. Stopped after any action, both the loaded and the on-disk v2 unit name a
  whole tree, and the next apply finishes. Refused before any write: two different `v2.env`, an unreadable
  one, a release switch in progress. Kept, and reported: the old tree while v2 is stopped or while it holds
  a file nobody of ours put there. Root reads the old tree through descriptors, no link followed, and
  copies only what is the agent's or root's. THE LATEST SWITCH WINS (RDA-784/799): the old agent may push
  or roll back until its restart, so the copied `current` keeps the TIME of the old one, a later old switch
  replaces it (with a v2 restart), and only a release still owed is copied: one pruned here is not carried
  back. An old `current` that changes between the plan and its action stops the run ("run provision apply again").
- **Renaming `v2.unit`** is a refusal while the former unit file, stamped for this instance and named by the
  installed `agent.env`, is there (RDA-800): two services would serve one socket. It names the commands that retire it.
- **The v2 unit's start limit** (owner decision 2026-12-23, item 16) is 5 starts in 40 s, not 300 s:
  `burst x (RestartSec 3 + 5 s for a start that fails)`, the shortest interval that still stops every loop
  of a start failing within 5 s (v2 opens no database connection at its start, so a release that cannot run
  exits at once). The agent has no grant to reset the unit and gets none: its restart, the one that puts a
  good release back, is accepted at most 40 s after the loop began. A slower crash never meets the limit.
  The agent's own unit keeps 300 s.

- Apache `Alias` (v1) and the systemd unit (`WorkingDirectory`, `EnvironmentFile=` v2.env)
  point at `links/current`. v2 reads only `process.env`, so `EnvironmentFile` needs no code change.
- **Release id** = `<version>_<digest7>`, validated `^\d+(\.\d+){1,3}_[0-9a-f]{7}$`
  (e.g. `7.0.3_a1b2c3d`). Developer-channel installs keep the version, so only the digest
  tells two releases apart. Re-installing an existing id only re-points `current`.
- **Unreleased build** (owner decision 2026-11-29,
  `wire_contract/WC-2026-11-29-publication-api-unreleased-build.md`). A work system with NO
  install digest (a git checkout) has no verified release; root's explicit push then builds
  the bundles from its own tree and names them `<version>_<digest7>-unreleased`. The digest is
  `sha256` over the census of `publication/server_api/**` as it stands (the manifest writer's
  walk: path + per-file sha256), computed by the builder and re-checked file by file at pack
  time. The two id grammars are disjoint; the agent accepts both (`releases/store.ts`
  `RELEASE_ID`), keeps the mark in the release directory name, `current`, `/v1/status` and the
  audit (`kind`), and so never holds an unreleased build as anything else. A tree WITH a digest
  never becomes unreleased: its drift / missing manifest / digest mismatch still refuse. Only
  `push_apis` (root) may push one; the confirmed-boot hook and the reconcile registry may not
  (`unreleased_needs_root_push`). Engine: `src/core/publication_host/release_id.ts`,
  `unreleased_build.ts`. Gate: `test/unit/publication_host_unreleased_build_native.test.ts`.
  **The panel's kit (§9.14) follows the same decision**: with no verified release, root's
  `build_kit` (and only it: `allowUnreleased`) builds the kit from the tree's own kit source —
  the agent package minus test material, the Bun pins, the `SOURCE_MANIFEST` files the draft
  ships — named `<version>_<digest7>-unreleased` by the digest of exactly those files (its own
  domain), each re-hashed when read. The kit carries the top-level file `UNRELEASED_BUILD` (one
  line: the id), listed in its `MANIFEST`; `install.sh` prints it after `verify_kit`
  (`kit_unreleased_notice`). A host on a marked id reads `api_vN` **warn**, `unreleased build
  <id>`. Gate: `test/unit/publication_host_unreleased_kit_native.test.ts`,
  `publication/host_agent/tests/init_install_kit.test.ts`.
- **Bundle = gzip'd ustar, parsed in-process** (`publication/host_agent/src/releases/ustar.ts`).
  There is no system `tar`, so there are no GNU-vs-BSD differences, and validation and
  extraction are one code path. Only entry types `0` (file) and `5` (dir) are allowed,
  plus PAX `x` records that carry only `path`. Total bytes (`MAX_BUNDLE_BYTES`), entry
  count (`MAX_BUNDLE_ENTRIES`) and path length (1024) are capped. No absolute, `..` or
  duplicate path is allowed. An offending entry is refused BEFORE it is written, and
  staging is removed. The stream's sha256 must equal the declared one. Phase 4 writes the
  engine-side writer and its round-trip twin test.
- **No registry egress.** A v2 bundle carries its production `node_modules`, built on the
  work host with the pinned Bun (phase 4). The agent never runs `bun install`.
  `bun build --compile` is not an option: v2 reads `swagger-ui-dist` assets from
  `node_modules` at runtime (`src/routes/docs.ts`). Its dependencies are pure JS, so the
  tree is platform-neutral.
- **v1 config stays outside the release.** v1 resolves its config at the fixed path
  `dirname(__FILE__,2)/config_api/`. After extraction the agent links
  `releases/<r>/config_api/server_config_api.php` (and `server_config_headers.php` when
  `shared/` has one) → `shared/`. A v1 bundle that carries either file is refused
  (`reserved_path`).
- **No secret ever ships** (RCY-256). ONE policy (`src/core/publication_host/secret_policy.ts`)
  judges every byte the engine ships to a publication host — the kit (§9.12) and both API
  bundles, verified or unreleased: a NAME (last segment) that is a credential (`isSecretPath`:
  `.env.*`, `*.pem|key|p12|pfx|jks`, `id_rsa|ecdsa|ed25519*`, `SERVICE_TOKEN`, `credentials`),
  any env file but `.env.example` (`.env~`, `.envrc`…), or any copy of the v1 operator config
  (`server_config_api*`; the tracked `sample.server_config_api.php` is not one); or CONTENT
  holding a PEM private key. The publication manifest's tolerance is an exact-basename rule
  (`.env`, `server_config_api.php`), not a secret rule, and an unreleased build ships the tree as
  it stands — so the bundle builder judges the manifest's names before it packs (after the
  agent-reserved check), v2's installed `node_modules` by name, and every file's bytes as it
  packs them: refused `secret`, every offender named, no bundle left (the cache sidecar is
  version 2: a pre-policy bundle is rebuilt, never served).
- **v1 config is private to its owner.** `server_config_api.php` holds the site's database
  credentials and every site's PHP-FPM pool may share the web server's group, so the
  declaration names v1's OWN pool user (`v1.user`; never `www-data`, `apache`, `nginx`, `www`,
  `nobody` — `FORBIDDEN_V1_USERS`; with `site` the provisioner renders that dedicated pool,
  §9.4), the file is `<v1.user>` mode 0400/0600, and an
  install with the file readable by group or others, or root-owned (the pool is never root), is
  refused (`shared_config_exposed`; `isPrivateV1Config`).
  `v1/shared/` is `root:root 0711`: the agent only stats and links there, joins no v1 group,
  never reads the file. Agent, v1 and v2 are three distinct non-root users (derive).
- **Install** = stream into staging with the stamp verified → commit into `releases/<id>` →
  (fapolicyd) the agent opens one language file of the committed release, refusing
  `fapolicyd_denied` on EPERM (§9.11) → (v1) `php -l` lint of the COMMITTED tree (on staging, fapolicyd
  with `allow_filesystem_mark = 1` denied php the files — outside the directory the rule file names: measured, RHEL 10.2, 2026-10-09) →
  (v2) boot the release in a free scratch slot (its runtime directory absent) and probe its health over its socket → atomic `current` swap
  (temporary symlink + `rename`) → (v2) restart the unit, then health. Every v2 health verdict
  (scratch, restart, the already-current reuse) also proves WHO answered (RCY-104, narrowed by
  RCZ-295): the socket file is a socket owned by the uid the unit runs as (`systemctl show
  --property=User` + `id -u`), and every directory from it up to `/` is owned by root or that uid
  and writable by no one else (or sticky) — `lstat`, never following a link (`exec.ts`
  `v2SocketOwnership`, `releases/listeners.ts`). PROVED: the process that bound the socket ran
  as that uid, and no other account could have replaced it. NOT PROVED: which process of that uid
  (there is no peer credential in Bun) — a scratch and the live unit share the uid, each on its own
  socket. A 200 failing that proof is unhealthy
  (`scratch_health_failed` / `health_failed`), never audited ok. A failure before
  the swap leaves the old release serving. A failed post-restart health swaps `current`
  back and restarts the unit on the previous release; on a FIRST release (no previous) it removes
  `current` — STOPPING the v2 unit first, then unlinking (owner ruling 2026-12-16, RCZ-199: polkit
  grants `stop` of the agent's own v2 unit), so no refused release serves from a removed tree. A
  stop that fails is said: `current` is still removed and the refusal and audit note say the unit
  may still run the refused release until an operator stops it (never "not serving"). **Rollback** = swap back to the
  newest non-current release. Keep `RELEASES_RETAINED` releases (default 3, minimum 2).
  Pruning never removes the current or the previous release.
  Durability (RDA-436): the staged tree, `releases/`, the sha record and `links/` are forced to disk
  in that order (`releases/durable.ts`), so a record never vouches for files a power cut took; a
  malformed record counts as none, and a directory with no record is an install that never finished:
  never the "previous" release (RDA-837). The order of releases follows the CONFIRMED verdict, not the
  switch, so a release that failed live is not the previous one either (RDA-851). A release extracted now
  gets its record only UNDER the promotion's (`.promoting.json`), and one whose install fails before the
  switch is removed: it never served, so it is never the previous one (RDA-1784). A restart systemd
  refuses for its start limit is asked again inside the same health bound (RDA-802). The switch is journalled in `links/.promoting.json`
  (`releases/promotion.ts`) until the health verdict: an agent stopped in between settles it at boot
  under the API's claim, restoring the previous release when the new one is not healthy (RDA-494).
  A body that stops arriving is given up, and its lock released, after 30 s without a byte
  (`BODY_IDLE_MS`, the engine's own `IDLE_CEILING_MS`; owner decision 2026-12-23) or at the engine's own
  deadline for that request, whichever comes first (RDA-435; `util/body.ts` `bodyWithin`, a bundle and a
  media file alike; a JSON body too, in `readCapped`, `JSON_BODY_MS` in all, RDA-1549; `publication_host_timeout_nesting` holds the numbers equal). Only the sender's silence
  counts: the time the agent takes over a chunk (disk, extraction, fsync) does not.
- **Why `shared/`:** the engine's code updater keeps only `.git` across a tree swap
  (`PRESERVE_ROOT_ENTRIES`, `src/core/update/code_update.ts`), so any state stored inside
  a code tree dies on update.
- **Lockstep (built, phase 4).** The API release equals the engine release that published
  the data, in both directions: a restore confirms through the same boot sentinel, so it
  pushes the older release too.
  - **Release id** = `<DEDALO_VERSION>_<INSTALLED_DIGEST[0:7]>` (the digest is
    `src/core/update/install_stamp.ts`'s). An install with no digest (a development
    checkout, or a tree installed before this feature) has no verified release: the
    confirmed-boot hook and the reconcile refuse (`unreleased_needs_root_push`), and only root's
    explicit `push_apis` proceeds, under a marked `-unreleased` id (above).
  - **What ships is what was verified.** The verified zip is deleted after the swap, so
    `updateCode` writes a per-file sha256 manifest of `publication/server_api/**` at
    extract time, beside the install stamp
    (`<installed tree>/src/core/update/publication_manifest.json`, written and checked by
    `src/core/update/publication_manifest.ts`). Before packing, every file is re-hashed
    against it. A missing manifest, a manifest digest that is not the installed one, or
    any drift (a file edited, added or removed) REFUSES the push. The refusal names the
    files, and nothing is sent.
  - **v2 `node_modules` are built on the work host** with the pinned Bun
    (`process.execPath install --frozen-lockfile --production …`) in
    `<backup root>/.pubapi_build/<release>/v2/`, cached per release id, then packed. This
    is the no-egress law above.
  - **One deterministic writer** (`src/core/publication_host/bundle_writer.ts`): ustar +
    gzip, entries sorted, mtime/uid/gid 0, modes 0644/0755, types `0`/`5` only, and a PAX
    `path` record only when a path exceeds 100 bytes. The same tree always gives the same
    sha256. A round-trip twin gate feeds the writer's output into the agent's own reader,
    so the two deployables cannot disagree on the format. The bundle builder is
    `src/core/publication_host/api_bundles.ts`.
  - **One reconciler, three triggers** (`reconcilePublicationApis`,
    `src/core/publication_host/api_reconcile.ts`):
    (1) detached and best-effort once `confirmBootedCodeUpdate` has flipped the sentinel
    (wired in `src/server.ts`); a smoke boot pushes nothing (a box that is not installed never boots: PRODUCTION §7.1);
    (2) the root-only panel action `push_apis`;
    (3) a scheduled DRY-RUN reconcile that reports drift; its apply is refused, so a
    timer never pushes code.
  - **Per host: v2, then v1, independently.** Each API's outcome is recorded per host in
    `<private>/publication_hosts_runtime/<host>.json` (`apis.<api> = {state, release, error, at}`,
    `src/core/publication_host/runtime.ts`) and shown red on failure. A partial success is
    visible, never hidden. The panel shows the engine release beside each host's two API
    releases and flags a mismatch.

### 3.1 v1 optional, v2-only sites (2026-10-09)

The Publication API v1 is legacy (websites built for v6) and will be removed. It is
OPTIONAL now so that its removal later is a DELETION, never a redesign: every v1 branch is
already guarded by one fact, and deleting v1 deletes those branches.

- **The declaration rule.** v1 is the `v1` block. A declaration WITHOUT it is a v2-only
  instance with no PHP anywhere: no PHP-FPM pool, no PHP runtime, no v1 account, no v1
  tree under the state root, no v1 web handler, no v1 log rotation. The v1-only keys —
  `php_bin`, `site.fpm`, `site.api_paths.v1`, `paths.fpm_pool_dir`, `paths.v1_var_base` —
  are refused by name without it; with it, `php_bin` is required (and `site.fpm` with a
  site). A v2-only site declares `site.os_family` (`debian` | `el`, which places the site's
  web logs and their log group); beside `site.fpm` it is optional and must agree with the
  flavour (`remi` is `el`). `site.web_logs: "elsewhere"` (optional, the only value; init
  reads the vhost and the web server package's rotation and writes it, `init/web_logs.ts`)
  states that every log file of the vhost is rotated by another rotation, or that it names
  none: the home layout then provisions neither `<web_log_base>/<domain>` nor its
  `dedalo_<instance>_web` rotation (`siteLogsProvisioned`), and a rotation file recorded by an
  earlier apply is retired. Apply never parses the vhost: it reads the stated fact. `derive()` carries `layout.v1 = null`, `site.v1 = null` and
  `servedApis = ['v2']`; every consumer (renderers, plan, apply, SELinux table, access law,
  siblings, init) branches on those nulls.
- **The agent.** `PHP_BIN` is rendered only for a v1 instance; its absence IS "v2-only"
  (`src/config.ts` `servedApis`). The agent then refuses a v1 install or rollback before
  reading the body: 422 release-refused, closed reason `api_not_served`.
- **The wire** (`engineering/wire_contract/WC-2026-10-09-publication-host-v2-only-site.md`):
  `GET /v1/status` carries a required `served_apis` (`["v1","v2"]` or `["v2"]`); `apis`
  keeps both keys, an unserved one `{current: null, previous: null}`.
- **The engine.** The reconciler builds and pushes no v1 bundle to a host whose status does
  not serve v1 (`result: 'not_served'`, never drift, never a failed push); the panel's v1
  row on such a host is *Not served*, a neutral state.
- **The databases (owner 2026-11-28).** The draft-only key `databases` (`{v2?: [name…],
  v1?: name}`, strict) carries ONLY the NAMES of the MariaDB databases the public APIs read:
  the panel fills them from the work system's diffusion targets
  (`diffusion/api/info.ts publicationTargetDatabases`), on one machine and in a kit. Never an
  account or a password. **Owner decision 2026-11-30: init creates the databases and the
  account itself.** Where the account init runs as (root) is the administrator of this
  server's MariaDB through its socket file — `facts.mariadb.admin`, three read-only questions
  judged by `init/grants.ts judgeAdmin` — the item `api_config.database_account` creates each
  named database that is missing, the READ-ONLY account `<entity>_ro` at `'localhost'` with a
  password init generates (`init/api_config.ts generatedPassword`: 40 characters from
  `node:crypto` holding an upper-case letter, a lower-case one, a digit and one of `-_.+:`, so
  that a password-rule plugin takes it; those signs mean nothing to any reader of the two
  files), and `GRANT SELECT` on those databases and nothing else; it then connects AS the
  account before any configuration file is written. Neither the account's name nor a password
  is asked; the password goes to MariaDB on the client's stdin and into the two API
  configuration files (their usual owners and modes), never to the screen, a log or the
  journal. An account of that name that ALREADY exists — at ANY host part, `'%'` included: a
  second row at `'localhost'` would shadow it — is a decision: keep its password (the
  recommended answer: only that password is asked, checked against MariaDB first) or give it a
  new one — the one answer confirmed by typing yes, the only one that sends `ALTER USER`; both
  name the rows that exist, never a new one. When the OTHER API's configuration file is
  already on the server, the account it names is the one settled (`run.ts heldAccounts`, the
  password never leaving run.ts): MariaDB accepts the file's password → nothing is asked and
  init gives that account what the new file reads (a database, its `SELECT`); MariaDB refuses
  it → the same keep-or-reset decision. init never rewrites a configuration file that exists.
  When MariaDB REFUSES init's statements (a password rule, a read-only server), the step's
  journaled failure carries the client's exit code and what it answered; the next run reads it
  (`run.ts lastAccountRefusal`) and the item becomes a decision that recommends **by hand**
  (init sends nothing and asks the account as below) beside "try again" — the same failing
  act is never simply repeated. **By hand** — as before: a READ-ONLY account of the APIs'
  own is asked once for both APIs, with why and its `CREATE USER` / `GRANT SELECT` statements
  (`init/api_questions.ts`, `init/api_ask.ts`) — whenever init is not that administrator (no
  socket file, no client, root asks for a password, privileges init cannot confirm), when v1
  reaches MariaDB over the network, when the account exists at a host part init cannot write,
  or when the derived name is not an account name; the plan and the conversation say which.
  With the other API already configured and init not the administrator, that file's account
  is used when MariaDB accepts it, else asked. init never revokes: a wider grant is reported by
  the last screen's check. The draft-only blocks (`work`, `databases`)
  are kept in init's journal (`draft.kept`, `init/draft_kept.ts`) for a re-run without
  `--draft`. Gates: `test/unit/publication_host_databases_native.test.ts`,
  `publication/host_agent/tests/init_api_questions.test.ts`, `tests/init_run.test.ts`,
  `tests/init_database_account.test.ts`.
- **The entity (2026-11-29).** The draft-only key `entity` (a string, `VALUE_GRAMMARS.entity`)
  carries the work system's own entity name (its `DEDALO_ENTITY`): the panel writes it into the
  draft FILE (the one-machine block and the kit's `draft.json`: `drafts.ts draftFileJson`) and
  init writes it as API v1's `API_ENTITY`. Never asked; kept in the journal with the other
  draft-only keys. A name outside the grammar is left out by the panel (init then writes the
  instance name, as before), and refused by init in a hand-written draft.
- **`provision init --questions` (2026-11-29, clarity plan P5).** A dry run that lists every
  question this host would be asked — each with its why and, for a choice, what each option
  does — by running init's own asking code on a prompter that answers nothing real
  (`init/questions.ts`): the census cannot name a question the run does not ask.
  `tests/init_run.test.ts` holds it equal to what a real run asked, and holds the shrink-only
  ratchet of a panel-built one-machine draft on the reference host (six questions today: the
  socket group, the vhost edit, the confirmation, the MariaDB socket file, the read-only
  account and its password).
  Through the trampoline it CHANGES NOTHING (C9 #5): `install.sh … -- --questions` arms its undo
  only once it HOLDS the instance's install lock (a run refused there undoes nothing: the state is
  the holder's), recording what THIS run provably made — INIT_BASE / the state dir when root_dir's
  own mkdir made them, the install lock file when its open made it (review8 #4/#5/#6). It stages
  into its own `<state>/questions.<pid>` (never clears the install stage), runs Bun with HOME inside
  that stage, keeps a copy (`cp -p`) of the pubhost-init rule file, runs init as a CHILD, and on
  every way out (EXIT; INT/TERM/HUP exit through it; discard_typed_ahead re-arms) puts the rule file
  back (beside it + rename) and has fapolicyd reread it, removes its stage, then its lock file, and the
  state dir and INIT_BASE it made by `rmdir` only — what another process (another instance's run)
  put there stays, and is said. A rule file that cannot be put back is said as it is: the live
  file still holds this run's rules, the stage stays as the copy (`rules.before`), the command to
  restore it is printed (sh-quoted, the undo's own beside + rename, `&&`-chained up to the removal of
  the kept stage), and the dirs left are said to hold that copy (review10 #5, review12 #4). Removing the
  lock file while holding it is safe for every locker because the lock is LOCK-THEN-RECHECK
  (review10 #4/#6): after `flock -n 9`, `take_install_lock` compares fd 9's device+inode
  (`/proc/self/fd/9`) with the path's; a mismatch (the file was unlinked between open and lock) or
  a state dir gone before the open lets fd 9 go, and main takes INIT_BASE, the state dir and the
  lock again from the top (3 turns, then exit 3 "run again"); what this run's mkdir made on ANY
  turn is recorded. HOLD_LOCK_MADE is decided by the create itself (`set -C`, O_EXCL), and the open never
  creates (`exec 9<`, read-only; flock needs no write) (review13 #3). root_dir
  returns 1 (taken again) when the dir vanishes before its stat or another process makes it as its
  mkdir runs (EEXIST); any other mkdir failure dies with mkdir's own words (review12 #3/#5/#6/#7). An unloaded instance rule file is refused, not loaded (installed
  Bun, `installed_bun_gate`). Gate: `tests/init_install_sh_questions.test.ts` — INIT_BASE tree,
  rules dir and loaded-rules snapshots equal before/after, including the refusal of an unloaded
  instance rule file, a held lock (and what its holder writes meanwhile), the lock file or the
  state dir / INIT_BASE removed under the run as it takes them, another instance appearing mid-run, INT/TERM/HUP (dash), a
  terminal-confirmed digest, the child's env/argv as received.
  fapolicyd is never restarted by the listing where it can be avoided (C10 S4 F1: two restarts
  changed its MainPID): both loads (the staged Bun's rule, then the rules as they were) are
  `fagenrules --load` — compiled, the SAME daemon signalled to reread — and the OUTCOME is probed
  until it shows (≤ 5 s, the signal is answered asynchronously): after the setup the staged Bun
  may read its code, after the undo it may not any more (it was denied before, or no rule file
  would have been written; one denial is logged by that probe). Only a missing or failing
  `fagenrules`, or an outcome that never shows, falls back to `systemctl try-restart fapolicyd`;
  once the setup needed that, the undo restarts too (the reload is known not to work there).
  Both loads failing: the setup dies, the undo says the daemon may still let the run's Bun run and
  gives a restart as the remedy, never the step that just failed (review6). Every line says which
  way it went (`fapolicyd_load`, FAPOLICYD_LOAD reload|restart). A run that INSTALLS goes through
  the SAME door (C11 S4 F1, beta9 ruling: every real `--source` run stopped and started the daemon
  1-2 times, MainPID=0 for up to 0.8 s each — the host unenforced): `fapolicyd_load` is the ONE way
  install.sh has fapolicyd read rules.d — the rule write (want allow), its undo (removed: want
  deny, the denial the gate measured before it wrote; an earlier file put back, or one this run
  left unchanged: none — what that file lets run is its own, never probed for: beta9 review of
  8baab869cf #7, 'deny' after an earlier file that admits the stage never showed and the
  fallback restarted the daemon for nothing), the installed Bun's unloaded rule file (allow). `fagenrules --load` is bounded like a probe (`timeout --foreground -k 1 PROBE_S`,
  `FAPOLICYD_FAGENRULES` the seam); the restart (`fapolicyd_restart`) is only its fallback —
  fagenrules missing, failing or unfinished, or the outcome never shown — and is said in a line
  with why (`install.sh: <why>: RESTARTING fapolicyd instead …`), every line after saying which way
  it went. init's own load before `bun.install` runs the extracted Bun (`init/bun_admit.ts`) is the
  same: reload, the extracted Bun's `--version` probed every 250 ms up to 5 s, restart only as the
  fallback, said — and bounded the same (beta9 review of 8baab869cf #1/#6): the load and every
  probe stop at `FAPOLICYD_PROBE_TIMEOUT_MS` (= PROBE_S, held equal by a test); a probe stopped by
  it ends the probing, NOT confirmed, `bun.install` fails and the daemon is NOT restarted; a probe
  is read by fapolicyd's denial signature (exit 126/127) — any other exit means the Bun ran, and its
  failure is the version check's to say, never a reason to restart; an extracted Bun that is not
  root's alone is refused before anything is written. Census (`init_install_sh.test.ts` "census: fapolicyd_restart is called only by
  fapolicyd_load"): no other executed line restarts fapolicyd (`questions_restore_line` only prints
  a root remedy) — nor RUNS `fagenrules --load` outside the door (quoted text, which only prints
  the words, aside; the door's one call is under `timeout`), and `PROBE_S` equals init's
  `FAPOLICYD_PROBE_TIMEOUT_MS` (review of 8baab869cf #2). Gates: the reload legs (on every
  successful path NO systemctl call but is-active — the stand-ins log every verb, so a restart,
  stop or start by any route is seen, not only `try-restart`; the fake daemon's read state
  probed), the fallback legs (one restart, the line). Every probe is bounded (review7 #3: the undo
  probes inside the EXIT trap): `timeout --foreground -k 1 PROBE_S` (5 s), and a probe stopped by
  it ends the probing — the load is then NOT confirmed, never read as allowed or denied, and the
  line says so with its remedy (`systemctl restart fapolicyd`); at the setup the run stops. One
  load is bounded by one probe. `timeout` (coreutils) joins install.sh's tool census. Every
  `systemctl try-restart fapolicyd` is bounded as the work system's installer bounds it
  (`timeout --foreground FAPOLICYD_RESTART_LIMIT`, 300 s, the same value and reason): a restart
  that does not finish is NOT confirmed — the setup stops, the undo says so with the remedy.
  The INSTALLING paths read a probe the same way (checkpoint review 071c84322e-bb6fea9c8c #3,
  `fapolicyd_read_known`): a timed-out probe is NOT confirmed, never "still denies" — at the
  first probe the run stops before any rule file or restart; after a load it names the file
  loaded. A restart that does not finish there stops the run with "did not restart (within N s)".
  A refused installing run never leaves the staged Bun's trust rule in rules.d (ruling on
  9670b68a47: "a later run removes it" assumes a later run). From its write until the gate is
  through (the window), every way out first undoes the file THIS run wrote — a death through
  `gate_die`; INT/TERM/HUP through `gate_signal` (review 8b19d99a87 #4/#6: the undo then dies of
  the same signal); and any other EXIT (an `exit`, or a `die` in the gate or anything it calls)
  through `gate_exit` (review cc24d90150 #1/#2) — then `fapolicyd_load`
  (`staged_rules_undo`): no earlier file → removed; an earlier file with other text → this run's
  copy (`STAGED_KEPT`) put back; one with this run's text → left, and fapolicyd made to read rules.d
  again when this run had it read (its load may have read the file; #7). An undo it cannot confirm
  is NOT confirmed, and the line names the file and the root command for what is ACTUALLY left
  (review cc24d90150 #4: once the file is right, only the restart) — never deleting an earlier file
  it should have put back (#5): its text is moved beside the stage (`<rules name>.before`, which no
  run clears), the command is `cp -p <kept> <file> && rm -f <kept> && systemctl restart
  fapolicyd`, and every later run refuses — checked FIRST in `fapolicyd_gate`, before fapolicyd's
  state or the probe (review cc24d90150 #3: a probe the leftover rule lets through would pass over
  it) — without choosing between the two texts. A signal during the undo says what is left to do.
  Census (#1): the window and every function it calls are walked; every `die`/`exit` there is
  `gate_die` or a named exemption (the --questions branch: its EXIT undo; write_init_rules' two
  refusals before anything of this run is written; the first probe, before the window).
  Review 51124c2a30: no walked callee touches the traps (`trap`, `staged_window`, `arm_exit`), and
  a leg measures, for the library caller (no `STAGED_HOLD`), the traps armed at the restart and
  lifted once through. Under main (`STAGED_HOLD`) the window does not end at the gate, and main
  never `exec`s init while it holds a rule (review4 802b6157df: no trap survives an exec, so a Bun
  that never started — fapolicyd still denying it, ENOEXEC, a missing binary, 126/127 — left the
  rule, said by nothing): `staged_handover` writes the hand-over mark `<stage>/init_handover`
  (`INIT_HANDOVER_NAME`, one constant on both sides), runs init as a FOREGROUND child — standard
  input and terminal the run's, default signal dispositions, in the run's foreground group, so a
  terminal or a group/cgroup signal reaches init itself — and only notes INT/TERM/HUP meanwhile
  (the shell is not killed under init). The decision is the mark, never the status: init removes
  it from a `stage` cwd (`init/handover.ts`, through `InitIo.takeHandover`) only once it can own
  the rule — `init/run.ts`, right after its footgun guards and INIT_BASE's ancestry passed
  (`worldOfRun`), the point from which its way out withdraws the rule; the CLI entry takes nothing.
  Every earlier exit (USAGE — a bad flag, an unknown `--decide` —, no world, a guard or ancestry
  refusal) leaves the mark (gate: `init_run.test.ts` "the hand-over mark"). Removed → init
  took the rule over, the window ends and the run ends with init's status or the noted signal; still
  there → `staged_rules_undo` once, said as "init did not start (status N) <what it found>. <undo>".
  A signal sent to the shell's pid ALONE is acted on when init returns (a foreground wait runs no
  trap). Without a held rule main still `exec`s init. From the take on, init's way out covers the
  signals too (`init/stop_signals.ts`, beta9 review5 S2): SIGTERM, SIGHUP and a SIGINT outside a
  question (one at a question is the question's, whose Ctrl-C ends the run through its
  `finally`) withdraw the rule, then the handler comes off and the signal is raised again, so
  init ends AS that signal (gates: `init_run.test.ts` per signal, `init_stop_signals.test.ts` on
  the real process). That holds in a CONVERGED run's tail too — the kit question and the last
  screen, after the stage is gone and before the end's own withdrawal: the handler judges the rule
  by its actual state (the file there and ours), never by the run's `converged` flag (gate:
  `init_run.test.ts` "at the kit question / during the last screen of a CONVERGED run"). The
  production doors are gated on a real filesystem (`init_handover.test.ts`). A rule init deliberately KEEPS is said, never inferred: init writes
  `<stage>/init_rule_kept` (`INIT_RULE_KEPT_NAME`, root 0600, one line: why) — today only when its
  way out finds another run holding the instance, whose rule file it may be running by. The mark proves only that init STARTED, never that it cleaned up: after init returns — any status or signal — `staged_handover` reads what is there. If `<stage>/init_rule_kept` (`INIT_RULE_KEPT_NAME`) is present, the rule is init's: it is kept, the reason line is said ('install.sh: init kept <file> (init_rule_kept): <reason>'), and this run's copy of an earlier file (`STAGED_KEPT`) is dropped, never put back over it. Otherwise, if this run's rule or that copy is still there, `staged_rules_undo` runs once, said as 'install.sh: init ended (status N[, SIGx noted]) without keeping <file> (no init_rule_kept from init): <undo>'. A verdict left by an earlier init is removed before init starts. Gate: init_install_sh_questions.test.ts, the backstop and REAL-init describes (a variant that takes the mark at its entry passes on the backstop alone). A run that writes the verdict leaves the stage it is in: only a run that holds the instance lock and converged removes the stage, and such a run never keeps the rule (gate: `init_run.test.ts` "the kept verdict outlives the run"). The
  census (`--questions`) writes no verdict: its file is install.sh's (`questions_undo`). The undo's own traps are armed before
  it clears the window's marker or forks, so a signal at any point is never silent. Its line follows
  what it found — "with <file> written", "with <file> unchanged", "before writing <file>" — and a
  write that failed (nothing of this run in rules.d, nothing read) is nothing to undo: no load.
  Once through, init owns the file (it removes it when its run ends).
  After init returns and the rule is settled (`staged_stage_settle`, C11 S4 F4), the stage — THIS
  run's: it cleared and made it under the install lock it still holds — is removed, whatever init's
  status or signal (a refusal, a Ctrl-C, a failure), unless init's verdict `init_rule_kept` is in
  it (that stage outlives the run) or the undo is NOT confirmed (this run's copy of an earlier file
  may still be in it); a converged init removed it already. Without a held rule (no fapolicyd)
  main still `exec`s init, and the stage stays until the next run clears it. A status 2 (init
  refused its command line) is followed by `then re-run: <this run's command>`, to correct.
  A stated limit (C11 S4 F2, beta9 ruling): a `--decide` VALUE the emitted decision does not offer
  is refused by init itself — `compare.ts unknownAnswers` needs the items init emits after it
  observed the host, so after the stage and, under fapolicyd, one rule reload (no restart). install.sh
  carries no second copy of that grammar. The run then ends 2 with init's words, the re-run line,
  fapolicyd never restarted, the stage removed, rules.d as before (gate: init_install_sh_questions
  "a --decide value init refuses").
- **A run that did not converge keeps its answers (owner decision 2026-11-30, "Yes, keep
  them").** `init/answers_pending.ts`: once a terminal run confirmed its plan, its ACTING,
  NON-SECRET answers — decisions answered at the terminal with an option that is not `manual`
  or `skip` (typed confirmations included), the VISIBLE API-configuration values
  (`VALUE_LABELS`; never a `secret()` answer), and the yes to *Apply these N changes?* per
  change — are written to `<INIT_BASE>/<instance>/answers_pending.json` (root 0600, the
  journal's row; atomic write), each with `planFingerprint` (title, commands, diff, action,
  options and their actions/commands — not the facts, which describe the host a failed run
  changed) or, for a value, its label and offered default. The next terminal run (and the
  `--questions` census, through the same `keptPrompter`) answers a question from it only when
  the fingerprint is today's, says each one (`kept from the run of <time>: …`), and drops a
  stale one; *Apply?* is skipped only when every runnable item was confirmed unchanged. `--yes`
  without a terminal never uses one. Cleared on convergence and by `--abort` (under the
  instance lock, before the journal is read; for an instance init never ran here, no lock and
  nothing created; it says which runs' answers it removed, and nothing else is done). Through
  `install.sh <i> -- --abort` the trampoline forgets them itself, before any source, kit,
  declaration or Bun (C9 S3 F4: a failed first run has no kept copy), under the instance's
  install lock, with the same three answers — a file is read only in the writer's exact shape
  (`kept_answers_read`), else said unreadable as init says it (`forget_kept_answers`; gate:
  `tests/init_install_sh.test.ts` *install.sh --abort*); ignored, and said, when the identity (instance + site
  domain) differs. This supersedes `answers_kept.ts`'s "never an answer that makes init act"
  for the non-converged window only. Gates: `tests/init_answers_pending.test.ts`, the
  `init_run` legs *a run that did not converge keeps …*.
- **Every stop links its fix (2026-11-29, clarity plan §3.5).** `init/help.ts`: each item id and
  each refusal (the closed `REFUSAL_IDS`, `refused.<why>`) has one entry on the troubleshooting
  page at `#init-<id>` (`.` and `_` written `-`; a per-file id has its family's entry). init
  prints that address under every decision (beside its `--decide` line), under every item that
  needs the operator's action and as the last line of every refusal. `DOCS_BASE` is the
  manual's `site_url`. Gates: `test/unit/publication_host_operator_doc.test.ts` (ids ⇄ anchors,
  both ways, refusals included; the address), `publication/host_agent/tests/init_help.test.ts`
  (run.ts refuses with every id and no other), `tests/init_run.test.ts` (the printed lines).
- **A name already registered is asked about (2026-11-29).** When the work system's pairing
  command answers that the name is held by another agent, a run on a terminal asks right then
  (`pair.ts registeredDecisionItem`: a numbered choice, `replace` confirmed by typing yes, no
  option recommended) and on `replace` runs the pairing again; any other answer, or no
  terminal, leaves the refusal naming `--decide pair.engine=replace`.
- **`provision init`.** The draft-only key `apis` (`v2_only` | `v1_and_v2`) chooses; absent,
  the draft's own `v1` block decides exactly as in a declaration (no block = v2-only).
  `v2_only` beside a v1 key is refused by name. A v2-only run discovers no PHP (no FPM
  install, no PHP binary run, no `php.conf` read) and emits no PHP item (`host.php_mode`,
  `host.fpm_install`, `host.fpm_cli`, `host.remi_label`, `declaration.fpm`,
  `declaration.v1_user`, `account.v1_user`, `api_config.v1_db_transport`,
  `selinux.db_connect`, `api_config.v1_config`); `declaration.apis` states the choice, and
  `web.modules` does not require `proxy_fcgi`. v2-only is the recommended shape for a new
  site; the committed example is
  `publication/host_agent/deploy/examples/instance.site_v2_only.example.json`.

## 4. Media URL

Published records and the APIs (`MEDIA_BASE_URL`, default `/dedalo/media`) already carry
`/dedalo/<mediaDir>/…` URLs. The publication host serves media at **the same URL path**.
No rewriting of published data, and the MEDIA-03 envelope pattern
(`imageEnvelopePcre`, URL-derived) holds unchanged on both hosts.

## 5. Media modes (per publication host, declared on the host, shown in the panel)

| mode | who holds the bytes | gate on the publication host |
|---|---|---|
| `copy` | the agent: a copy of the published public-quality files only | the SAME §5.1 profile, rendered for the copy root; the agent mirrors the `pub/` markers (§5.2) |
| `shared` | shared storage: work host RW, publication host RO | Rule B only, rendered for the host's mount root |
| `none` | nobody — the host serves no published media | — |

The mode is declared on the publication host (the agent's `MEDIA_MODE`, written by its
provisioner) and reported by `status`. The panel shows it and never sets it: changing
what a public machine mounts is a root operation on that machine.

The work host's own mode (`MEDIA_PROTECTION.md` §6) is independent. With a separate
publication host, `private` (Rule A only) is the recommended work-host mode: the work
media is then never anonymously reachable.

### 5.1 `shared` — the `publication_host` rule profile

The work host's generated rules embed the WORK host's media root and include Rule A, so
they are wrong on the publication host twice: the root path differs (every request
fails closed → 404), and the `auth/` markers (live work-session credentials) must never
be honoured publicly. The publication host gets its own profile, rendered by the engine
from the same templates:

- **Contents:** the always-on hardening block, rule 0 (marker store never served), Rule B
  against `<host root>/.publication/pub/`, default deny as 404. **No Rule A.**
- **Apache:** a vhost include (`Alias /dedalo/<mediaDir>` + `<Directory "<root>">` with
  `AllowOverride None`), so the work host's `.htaccess` on the shared tree is never read.
  On one machine with a per-instance backend (§1.2) the SAME include is loaded by the
  backend's publication vhost, and the host vhost proxies the media path to it.
  `RewriteEngine` is NOT wrapped in `<IfModule>`: a host without mod_rewrite refuses to
  start rather than serving ungated.
- **nginx:** a server{} include holding ONE outer `location ^~ /dedalo/<mediaDir>/` with
  the hardening (`nginxHardeningLocations`, shared with the work conf) and the Rule B
  location (`alias`ing into the root) NESTED inside, and `return 404` as its default. The
  `^~` is load-bearing: a plain-prefix catch-all loses to any server-level regex location
  (an operator's `location ~* \.(jpg|mp4)$`), which then serves masters and unpublished
  files from `root`. The existing http{} map file is reused unchanged (the SVG header maps).
- **Mount placement:** the mount must NOT sit under any server/vhost document root (second
  layer behind the `^~`; on Apache the `<Directory>` gate is filesystem-scoped anyway).
- **Inputs:** `root` (absolute, `^/[A-Za-z0-9._/-]+$`, no `..`) and the public qualities
  (through `filterPublicQualities` — never a master tier). An empty quality list is
  refused: a host that may serve nothing is a misconfiguration, not a mode.
- **Hash:** its own `# config-hash:`, the hash of the rendered include and
  `TEMPLATE_VERSION` (`getPublicationHostConfigHash` — call it, never re-derive it) —
  what the agent reports and the panel compares. The Apache and nginx
  includes of the same inputs carry different hashes. The panel's EXPECTED hash calls it
  with `server` and `root` taken from the agent's `status`, and `qualities` taken from the
  host's registry record (null = the engine's `getPublicQualities()`). `apply_rules` renders
  the include from the same inputs with `buildPublicationHostApacheConf` /
  `buildPublicationHostNginxConf` and sends `rules.apply`
  (`src/core/publication_host/rules.ts`).

**Exports.** Export to the publication host, read-only with `root_squash`, ONLY the public
quality folders and `.publication/pub/`, mounted under one root with the same relative
layout. Never originals, unpublished qualities, `.publication/auth/` or `dbs/`. A
compromised publication host reads everything it can mount.

**Attribute caching.** NFS/SMB cache attributes (≈60 s by default): an unpublish stays
visible, a publish stays hidden, until it expires. Mount `.publication/pub` separately
with `lookupcache=none,noac` (NFS) or `actimeo=0` (SMB). Media folders keep normal caching.

### 5.2 `copy` — the media copy target (built, phase 5)

The engine keeps a copy host equal to the published set by recomputing it from ground
truth, the `media_index` law.

- **Desired set** (`desiredPublicFiles`, `src/diffusion/targets/mediastore/media_copy.ts`):
  every file under a type folder of the host's public qualities (recursive) that meets
  three conditions:
  - its path matches Rule B's own generated pattern (`ruleBPathPattern`: the filename
    grammar, a section's `initial_media_path` segments crossed before the quality, never a
    master tier, a hidden or a `deleted` segment at any depth, never a private tier's
    public-named bucket — RCZ-271);
  - it is not a file the hardening 404s (working, script and active-document extensions);
  - its key `$1_$2` has a `pub/<key>` marker.

  The walk never lists a tree Rule B can never serve (`copy_scope.ts`: master tiers,
  `deleted/` stores, hidden and private tiers); `media_protection_tripwire` runs every
  gate row through the classifier and that scope.

  This is Rule B's own decision, so `copy` and `shared` serve the same set by
  construction. Originals never leave the work host.
- **The gate is the same.** The agent mirrors the `pub/` markers beside the copy
  (`media.mark`), and the copy root is served with the §5.1 profile. Both modes share one
  gate code path. A copy host never relies on "everything present is public".
- **Transfer:**
  - `media.put`: stream → temp file → sha256 and size verified → atomic rename. The path
    is confined under the agent's media root, and the agent checks its shape too (§6:
    grammar-valid name, no working file, never a master tier or a `deleted/` store —
    defence in depth: the planner never sends one; `media_protection_tripwire` drives it
    over the same gate rows, RCZ-271).
  - `media.delete`.
  - `media.manifest`: path, size and sha256. The agent computes each sha256 at put time
    and persists it.

  The engine caches its own hashes by `(relpath, size, mtimeMs)` in
  `<private>/media_copy/sha_cache.ndjson`, so multi-GB AV is not rehashed every round.
- **Correctness = reconcile, latency = hook.**
  - A scheduled reconcile (`MEDIA_COPY_RECONCILE` in `src/diffusion/api/reconcile.ts`;
    auto-apply, because it is a pure derivation of `pub/` ∩ public files; an operator's
    apply is root-only) diffs the desired set against the agent's manifest and markers.
  - A best-effort hook on every `pub/` transition
    (`src/diffusion/targets/mediastore/pub_transitions.ts`, emitted by the marker store in
    `src/diffusion/targets/mediastore/media_index.ts` whenever the gate's decision flips)
    wakes a per-host serialized worker
    (`src/diffusion/targets/mediastore/media_copy_worker.ts`).
  - The worker runs in-process, not as a diffusion runner, so long AV transfers never hold
    the runner slots that publishing uses.
  - The hook reaches only sinks of its OWN process, and a diffusion job runs in a spawned
    runner (`src/diffusion/runner.ts`). So the runner starts a relay
    (`MediaCopyRelay`, `startRunnerMediaCopyRelay` in `src/diffusion/api/media_copy.ts`):
    an unpublish it flips is sent as `mark false` to every copy host at once (no lane, no
    round, no transfer in the runner), drained before exit (bounded,
    `MEDIA_COPY_RELAY_DRAIN_MS`). Whatever a relay misses (killed, out of time, an
    out-of-machine runner) the reconcile's apply withdraws FIRST, outside the lane
    (`withdrawStrayMarkers`: every agent marker with no local `pub/`, one manifest page),
    so it never waits behind a running first-copy or AV round.
  - Cross-process ordering uses the advisory target lock (`mediaCopyTargetLockKey(host)`,
    `src/core/diffusion_bridge/target_lock.ts`).
  - `pub/<key>` is re-checked immediately before each put, so a put never lands after its
    record was unpublished.
- **Unpublish is a verified deletion**, in this order
  (`src/diffusion/targets/mediastore/media_copy_apply.ts`):
  1. `media.mark false`. The gate answers 404 on the next request, so withdrawn consent
     takes effect at the first command.
  2. The files are deleted.
  3. Their absence is confirmed against the manifest.

  Until it is confirmed, the deletion is pending in
  `<private>/publication_hosts_runtime/<host>.json` (`media_copy.pending_deletions[]`,
  `last_verified_at`). Each host has its OWN runtime file, lock and size bound (RCZ-164):
  what one host cannot delete never refuses another host's writes. A round records its
  deletions a window at a time (an eighth of the file) and records no new path once the
  host's pending deletions would pass its own bound (its file less one window, 14 MiB:
  about 100,000 media paths) — the only limit on what one host may owe. The paths held back are
  not sent and wait for a later round (`pending`, their number in the log); the windows after
  them, the paths already pending, the verifies, the grants and the puts still run. One older than a reconcile period is `blocked` (red) in the panel
  (`src/core/publication_host/media_copy_status.ts`). A failed delete never re-exposes the
  record, because its marker is already gone, and it is never reported as done. A path
  the agent answers it could not delete (`media.delete` `failed: {path, error}[]`) is
  data, not a stop: it stays pending, every later batch, grant and put still runs, and the
  round settles `failed` / `delete_failed` (the per-path errno in the log).
- **A put that fails for its own file** (unreadable here, or refused by the agent for that
  path) is named in the log and passed over: the files after it are sent and the round settles
  `failed` / `put_failed`. After a few refusals in a row the rest of that DIRECTORY waits for the
  next round, and directory after directory refused with nothing landing between ends the puts of
  this round: that is the host. The next round tries the files that failed LAST, so bad files never
  starve the ones behind them, and a file this machine cannot read never counts against its folder
  or the host (`put_failures.ts`). What a round left untried is counted and logged per folder. An error about the host still stops at once.
- **A withdrawn record's marker with no file behind it owes nothing** once the last answered look
  found no file there: a shared-mode host whose mode could not be read for a moment is not left red.
- No DB table: the copy state is the agent's manifest plus the host's runtime file.
- **Database pool cost** (built, phase 5): the cross-process `media:<host>` target lock
  is one main-pool transaction per unit, and a unit spans only agent CONTROL calls — a
  put's unit is the `pub/<key>` re-check plus at most two `media.mark` calls (60 s agent
  timeout each); the hash, the re-stat and the transfer run outside it, whatever the file
  size. A grant, withdraw or pre-empt unit spans at most `MEDIA_COPY_UNIT_KEYS` (50) keys
  — at most two live-proved `media.mark` calls each — and a delete unit one
  `media.delete` batch (`MEDIA_DELETE_BATCH` paths, one request); the lock is released
  between units and the round pre-empts between grant units, so a first sync or a mass
  unpublish never holds a connection for the whole plan. A host's units are serialized in one in-process lane, so copy costs at most one
  main-pool connection per copy host, never for a transfer's duration; a busy lock is
  waited for holding no connection. A withdrawal (`mark false`) is sent at once, outside
  every lane and lock — the agent's per-key lock and the grant's post-`mark` re-check make
  that order-safe (`media_copy_apply.ts` header). The reverse wait holds: a host's lane
  starts no unit while an immediate withdrawal begun before it is in flight, so the round
  that verifies a withdrawn marker always runs after its pending record
  (`media_copy_worker.ts`, gate `media_copy_worker_native`).
- **Modes are applied, never requested** (agent, 2026-11-10, T0-6). The agent runs under
  `UMask=0027`, so a mode passed to `mkdir`/`writeFile` is cut to 0750/0640 — and a 0750
  dir has no search bit for the web server's user (`www-data`/`nginx`/`apache`, not in the
  agent's group): Rule B's `-f` marker stat fails and every published file 404s. The agent
  therefore APPLIES modes (create, then `fchmod` on an `O_NOFOLLOW` handle, agent
  `media/fs_modes.ts`): every public media dir level it mints, `.publication/` and
  `.publication/pub/` 0755; `pub/` markers 0644; `.publication/copy/` (incoming files, the
  sha index) 0700. Agent-owned levels keep these EXACT modes. A level the agent does not
  own is never chmod'ed and is judged by NEED (`fs_modes.ts meetsNeed`): a public dir needs
  o+x (0775, 0711 serve), the private `.publication/copy/` must grant no group/other bit, a
  marker is only stat'ed. One that fails its need refuses the put/mark 409
  `media_level_foreign` (§6). On every copy-mode boot, AFTER the listener is up, the agent
  REPAIRS the tree: a streaming async walk (`opendir`, each inode on its own `O_NOFOLLOW`
  descriptor; directories only plus the `pub/` markers, links never followed nor descended)
  — agent-owned dirs to 0755, `.publication/copy/` and below to 0700, markers to 0644. It
  runs beside puts and marks safely: every writer applies the SAME constant to the same
  path, so no interleaving narrows a mode; a marker unlinked mid-walk is skipped. When the
  walk ends: one audit row `media.repair {root, dirs_fixed, markers_fixed, foreign,
  foreign_more, failed, failed_more}` (lists capped at the first 20 paths, the rest
  counted; outcome `failed` while a foreign or unopenable entry remains) — written only
  when something was fixed or listed. Never a boot refusal: a foreign dark dir is listed
  (and is the probe's problem), an unopenable one is `failed` with its errno. Idempotent —
  a healthy tree costs one readdir per dir and no write. The probe's `web_traversable` (§6)
  and the panel's `media_web_traversable` check keep a dark tree visible.
- **Never through a link** (built, phase 5): a file is opened only when no link lies
  between the media root's realpath and it. A public quality folder reached through a link
  (itself or a directory above it, e.g. `av/` on another volume) stays desired — its keys
  stay marked, the agent's copies are kept — but nothing in it is hashed or put; the round
  settles `failed` / `linked_quality` until it is mounted in place (a bind mount is not a
  link). A link at ANY DEPTH below a quality folder (a bucket `av/404/1000`, one file) is the
  same case (RCZ-195): never followed, named in `plan.linked`, the agent's copies under it
  kept even while it is broken, their keys kept while published here, and it counts as
  evidence for the vanished-quality floor. A type folder or a quality folder under a
  section's initial_media_path reached through a link is the same: its files are named,
  never put. The vanished-quality floor judges each QUALITY FOLDER the host holds files
  under (`<type>/<quality>` and every `<type>/<initial…>/<quality>`) on its own evidence —
  files elsewhere in the type folder never vouch for an unmounted one. An empty one is
  refused only when the host holds a file there whose record is still published here and
  that file (by name — component, record, language) is nowhere in its quality here (the
  signature of an unmounted volume; another component's file never vouches for it); a folder
  emptied by a record deletion (files moved to `deleted/`), an unpublish or a moved
  initial_media_path has its copies deleted. Narrower than a FollowSymLinks shared host, the safe direction (`media_copy.ts`
  header).

## 6. Agent command set (closed)

Every route is under `BASE_PATH` `/publication/host_agent`. Only `/health` is public.
Every route is a literal path: no path carries a parameter, so the per-API release routes
are spelled out one per API (the copy-mode media path travels in the query of
`media.put`, never as a path segment). The route column is gated against
`publication/host_agent/src/router.ts` in both directions
(`publication/host_agent/tests/spec_routes.test.ts`).

| command | route | effect |
|---|---|---|
| (pairing) | `GET /health` | liveness + `instance_fingerprint` (§2.3); unauthenticated |
| `status` | `GET /v1/status` | agent + Bun version, platform, fingerprint, per-API `current`/`previous` release, applied rule hash, media probe, state-root free bytes |
| `media.probe` | `GET /v1/media/probe` | mount present, read-only, `pub/` readable (as the agent), `web_traversable` and `web_account` (the web server's account — www-data on Debian/Ubuntu, else `apache`/`nginx` — may SEARCH every directory from `/` down to `.publication/pub` of the media root's real path, so it can stat a marker: the agent computes the kernel's discretionary answer from each level's owner, group, mode and POSIX access list — `getfacl`, the exec door's `mediaAccessLists`, confined to exactly that chain — and the account's uid and groups from /etc/passwd and /etc/group (`src/media/web_access.ts`); without getfacl installed the mode bits are the list, said in the line. `false` = a level refuses the account, with a `problems[]` line naming it and the `setfacl` that grants it — every published file 404s; `null` = not measured — mode `none`, root absent, an access list, the account or the mount table could not be read, or a level is on a network/FUSE filesystem (its server decides: never computed from what this host displays), said in `problems[]`; SELinux labels the web server's domain, not its account, and is not judged), marker count (`pub_markers`: exact below `PUB_COUNT_REUSE_MIN` = 10 000 markers; above it a count at most `PUB_COUNT_MAX_AGE_MS` = 60 s old, of the SAME `pub/` — a replaced or remounted store, a racy same-tick count and a lost read grant are never answered from the cache — RCZ-183, `media/probe.ts`: Bun's opendir lists the whole directory, so a ~1M-marker store cost a full read per engine poll), `publication_dir` (`<root>/.publication` is a directory) and `own_filesystem` (the root is on another device than its parent directory — `st_dev`, not the mount table: the agent's unit runs in its own mount namespace, where systemd binds the paths it grants, so the root is a mount point there whatever is mounted on the host, while a bind keeps the device of what it binds). The agent judges neither of the last two: they are the facts the panel's `media_mount` needs (§2.3). The engine REQUIRES every field: a probe or status from an agent that predates one is unreadable (`agent_client.ts isMediaProbe`) — engine and agent ship from one tree, no skew window is carried (TS-era beta) |
| `rules.apply {server, text, hash}` | `POST /v1/rules/apply` | (root's oneshot, §1 point 5) write the include, `configtest`, reload; on a failed configtest restore the previous file, re-run configtest, never reload; when the server dies at a reload that returned 0, restore the previous file, configtest, RESTART the web unit and check it is up: `reload_failed` with `restored` and `active`, no `applied_hash`, no `reload_pending` (`wire_contract/WC-2026-12-23-publication-host-rules-rolled-back.md`); when the reload itself fails, `reload_failed` with `applied_hash` and `reload_pending` |
| `rules.map {text, hash}` | `POST /v1/rules/map` | nginx only (§9.7). Validate the pushed http{} map against the closed map grammar, write THIS instance's contribution (one envelope) into the host-wide sticky `contrib/` store, start the root map renderer (`dedalo-pubhost-map.service`) and answer from its `result.json`: `{hash, host_hash, contributions, reloaded}`. The agent never writes the live map. `map_unmanaged` (409) when the host's `web.nginx_map` is `none`; `server_mismatch` on apache |
| `release.install {api: v1, release, sha256, bundle}` | `POST /v1/releases/v1` | §3 install of a v1 release; the bundle is the request body; a release the host already holds is promoted with NO body (D9: recorded sha = `X-Bundle-Sha256`, body unread) — an absent body (`Content-Length: 0`, `req.body === null`) is refused `body_invalid` only when the release must be staged |
| `release.install {api: v2, release, sha256, bundle}` | `POST /v1/releases/v2` | §3 install of a v2 release, auto-rollback on failed health; the bundle is the request body; a release the host already holds is promoted with NO body (D9: recorded sha = `X-Bundle-Sha256`, body unread) — an absent body (`Content-Length: 0`, `req.body === null`) is refused `body_invalid` only when the release must be staged |
| `release.rollback {api: v1}` | `POST /v1/releases/v1/rollback` | swap v1 `current` back to the previous release. A rollback is a toggle, so the engine names the release it leaves (`X-Current-Release`, optional): another one serving is `current_changed` (409) and nothing changes — a retry after a lost answer cannot undo it (RDA-838) |
| `release.rollback {api: v2}` | `POST /v1/releases/v2/rollback` | prove the previous release in a scratch slot (as every re-promotion), swap v2 `current` back to it, restart, health; `X-Current-Release` as for v1 |
| `media.put {path, sha256, size}` | `PUT /v1/media/file` | `copy` mode only. `?path=` relative to `MEDIA_ROOT`; headers `X-Sha256`, `X-Size`, `X-Dedalo-Actor`; the raw file is the body. Shape-checked (≥ type/quality/file, no hidden segment, grammar-valid name, no working file, never under `original`/`modified` or a `deleted` store in any letter case, confined); streamed to `.publication/copy/incoming/`, size + sha256 verified, then an atomic rename that happens ONLY while `pub/<key>` exists (re-checked under the key lock `media.mark` takes). The same bytes already present answer `unchanged`, body unread. Every dir level it walks gets its mode applied (§5.2); a level another user owns whose mode fails the need is refused 409 `media_level_foreign` (never chmod'ed; the engine's sentence names the operator fix) |
| `media.delete {paths}` | `POST /v1/media/delete` | `copy` mode only. 1–1000 relative paths, shape only: a stray, a master, a hidden entry or a symlink that landed must stay removable (a link is unlinked as itself, its target never touched); only the agent's top-level `.publication/` and instance marker are refused, and one refused path refuses the request. Answers `deleted` / `absent` / `failed` per path; verification is the next `media.manifest` |
| `media.mark {key, published}` | `POST /v1/media/mark` | `copy` mode only. Writes / removes `MEDIA_ROOT/.publication/pub/<key>` (`^[a-z0-9]+_[0-9]+$`), the marker the gate stats. Once `published:false` has answered, no put for that key can land. `.publication/` and `pub/` 0755, the marker 0644, applied; a foreign level failing the need is refused 409 `media_level_foreign` as for `media.put` |
| `media.manifest {cursor, limit}` | `GET /v1/media/manifest` | `copy` mode only. One path-ordered walk of `MEDIA_ROOT` minus the agent's top-level `.publication/` and instance marker: regular files with no hidden segment as `entries` `{path, size, sha256}`; EVERY other non-directory entry (symlinks, never followed; fifos, sockets, devices; hidden files; files under hidden directories) as `irregular` paths, on the page where they fall. A leaf whose path is outside the shared path grammar (a C0/DEL byte, a backslash, over 1024 bytes: nothing the engine can put or name in a delete) is in neither list: it is counted in `unaddressable` `{count, sample}` on the page where it falls — the exact count, the first 100 names in path order (`UNADDRESSABLE_SAMPLE_MAX`), and one `[media.manifest] unaddressable {…}` journal line (JSON-escaped) per page that has any. An entry whose name is not valid UTF-8 is counted there too, a directory with all below it as one (RDA-786) — reported only: never counted toward `limit`, never a cursor, never deleted by the agent (RCX-205: one such name in `entries` made the engine refuse every manifest of that host; W8b #9/#11: a whole-name list had no bound, so a root full of such names outgrew the 16 MB cap again). The engine does not read the key yet (`parseMediaManifestPage` drops it); until it does, the journal line is the operator's report. `limit` 1–5000 (default 1000) counts `entries` and `irregular`; opaque `next`; `markers` (every `pub/` key) on the first page only — unless `markers=0`, which leaves them off (RCX-210: on a large archive that one page outgrew the engine's 16 MiB response cap). The engine ALWAYS asks `markers=0` and ignores any `markers` key a page carries (RCY-355, `agent_client.ts manifestCommand`): its markers come from `media.markers` only. The disk is the truth: a sha comes from the agent's index (`.publication/copy/sha_index.ndjson`) only while size and mtime match, else it is re-hashed. An unreadable directory fails the call, never hides files |
| `media.markers {cursor, limit}` | `GET /v1/media/markers` | `copy` mode only (RCX-210). The `pub/` markers named like a key, sorted, `limit` 1–5000 (default 1000) per page; `next` = the last key of the page when more follow (a key, validated as one), else null. Bounded per response whatever the published-record count. One walk reads `pub/` ONCE (W8b #15: every page re-read and re-sorted the whole directory, quadratic at ~1M markers): the first page (no cursor) always reads afresh and keeps the sorted list; a later page slices it at the cursor while no `media.mark` ran since and `pub/` is unchanged (dev, ino, mtime, ctime in ns), else it re-reads; the list is dropped at the walk's last page or after 10 min (`markerKeys`, `publication/host_agent/tests/media_copy.test.ts`). The engine's ONE reader of the markers (RCY-355): `collectMediaMarkers` (`hostMediaMarkers`, and `hostMediaManifest` before its files walk), `limit` 5000, a 4 MiB cap a page, under the operator ceilings (`DEDALO_PUBLICATION_MEDIA_MANIFEST_MAX_ENTRIES` as the marker count, `…_MAX_CHARS` as key characters, ⌈count / 5000⌉ + 1 pages), refusing a cursor that does not advance (repeated or earlier) — `test/unit/publication_host_media_markers_native.test.ts` (more than 16 MiB of markers converge). |

Errors are `application/problem+json` (RFC 9457, type base
`https://dedalo.dev/publication-host/problems/`, `Cache-Control: no-store`). Every
mutating call names its actor in the `X-Dedalo-Actor` header and is audited.

**Copy mode, agent side (phase 5).** A host whose `MEDIA_MODE` is not `copy` answers every
media route 409 `media_mode`. On a copy host a file lands only while its record's marker
exists, and the marker check and the rename share the per-key lock of `media.mark`, so an
unpublish that has answered can never be overtaken by a put that was still streaming. The
engine therefore publishes as `mark(true)` → puts and unpublishes as `mark(false)` →
`delete` → `manifest` (verified absence, §5.2). Nothing under the copy root is invisible
to that verification except the agent's own top-level entries: anything that is not a
plain regular file is reported as `irregular`, and the engine deletes it as drift. A link
or dotfile planted at a public path can therefore never outlive an unpublish unseen. The
copy root is served by the §5.1 `publication_host` profile rendered over it: Rule B gates
on the same markers, and rule 0 keeps `.publication/` (markers, incoming files, the sha
index) unserved. A copy host's request-body cap is the larger of `MAX_BUNDLE_BYTES` and the
64 GiB media-file cap.

## 7. Verification — the public-URL probe (built, phase 6)

A rule hash proves rules are INSTALLED, not that they GATE. The engine fetches, through the
publication host's **public URL**, a published file (must answer 200) and an unpublished
one (must answer 404): `src/core/publication_host/probe.ts` (`validateProbePaths`,
`probePublicGate`).

- **The public URL is a bare origin** (`http(s)://host[:port]`, no path, query, fragment or
  credentials). The probe requests `<origin>/dedalo/<mediaDir>/<path>`. https is the default
  the panel proposes; http is accepted with a notice (§2.1), for an http-only intranet site.
- **The operator chooses the two files.** They are the registry's `probe.published` and
  `probe.unpublished`: paths relative to `/dedalo/<mediaDir>/`, edited in the panel. There
  are no scratch records. A production database holds no test records, and a probe file
  the engine invented would prove the engine, not the site.
- **Before every probe, the engine proves the two files mean what they claim:**
  - the published path's key has `pub/<key>`;
  - the unpublished path's key has none;
  - both are regular files of the work media tree, in a public quality
    (`filterPublicQualities`, never a master tier), not working files;
  - both match `MEDIA_FILENAME_GRAMMAR`.

  A failed validation is `unknown` with its reason, and no request is sent. So a
  "published" file whose record was later unpublished makes the probe `unknown`, never
  `ok`.
- **Through the PUBLIC door** (`fetchGuardedText`, `engineering/OUTBOUND_SPEC.md` §2):
  vetted and pinned, a one-byte `Range` request under a tiny byte cap. **Redirects
  (2026-11-25): ONE http → https upgrade is followed, nothing else.** The door refuses every
  redirect; the probe reads the refused `Location` (`refusedRedirectLocation`, never a log
  coordinate) and follows it only when `httpsUpgradeOf(requested, location)` names the exact
  https twin of the requested URL: same host, http → https, the https default port (from 80 or
  any explicit port; an explicit https port is refused), same path and query, no credentials,
  no fragment. The URL followed is BUILT from the probe's own URL, never from the `Location`
  text, and goes through `fetchGuardedText` again (re-vetted, re-pinned, the host name kept for
  Host and SNI); a redirect on that second request is refused, so there is never a second hop
  (the re-call pattern, `engineering/OUTBOUND_SPEC.md` §2). Any other redirect (another host, a
  downgrade, a chain) is not followed: its 3xx IS the answer (so the published side is
  `failed`), and the detail names where it pointed (`…: redirected to <target>, not followed
  (only one http → https upgrade of the same host, path and query is)`; credentials removed,
  the target capped at 200 characters). When an upgrade was followed, the detail carries `http
  redirects to https — set the public URL to https://<host>` on ANY verdict, `ok` included
  (kept when the copy-host check turns a 404 into `unknown`). Each side may now take two
  requests, so its worst-case time is twice the per-request deadline (gate:
  `test/unit/publication_host_probe_native.test.ts`, the upgrade cases and the `httpsUpgradeOf`
  table). A
  `public_url` that resolves to a non-public address is `unknown` (*not a public host … a
  private address*), never a pass. The guard is not relaxed for the institution's own
  site: a probe that reached an internal address would prove what an insider sees, not
  what the public sees.
- **Copy hosts: a 404 must be the gate's, not absence's.** On a `copy`-mode host the
  unpublished file is never copied (§5.2 desired set; the agent refuses an unmarked put),
  so its URL answers 404 with or without Rule B. After a 404 the engine asks the agent
  (`probe.ts` `agentCopyHolding`): not a copy host (`status.media.mode`; or, when the agent
  is unreachable or times out, an `n/a` runtime row stamped within the last 24 hours,
  `COPY_STATE_STALE_MS`) → the 404 stands; an agent that REFUSES the status (pairing
  mismatch, bad credential, an answer that cannot be read), or one unreachable for longer than
  that → `unknown`, whatever the runtime says (SEC7-190); a copy host whose `media.manifest` lists the
  file (a pending deletion — the exposure this probe exists to see) → the 404 proves the
  gate; a copy host that does not hold it, or an agent that cannot tell → `unknown`
  (*the copy host does not hold the unpublished probe file …*), never `ok`. A 2xx is
  `failed` whatever the agent holds. Not built: a synthetic unmarked canary the agent
  holds so a copy host proves its gate on every run (needs synthetic bytes and a planner
  exemption; never an unpublished record's real bytes on the public machine).
- **Verdict** (`probe.ts` `verdict()`, in this order): a definite bad answer on either side
  (published not 2xx, unpublished not 404) is `failed` (red), with both statuses recorded,
  even when the other side is `unknown`; otherwise any transport or validation failure is
  `unknown`, never `ok`; otherwise (published 2xx AND unpublished 404) `ok`. An `ok` may carry
  a `detail` (the upgrade note above); the panel's OK sentence appends it.
- **When it runs:** after every successful `apply_rules`, after every copy-mode
  publish/unpublish batch, on demand (the root-only `probe_public` action), and on a
  schedule (`PUBLICATION_PROBE_RECONCILE`, report-only: it records the observation and
  changes nothing on the host). Results go to `<private>/publication_hosts_runtime/<host>.json`
  as `probe = {state, at, published_status, unpublished_status, detail}`; a proof older
  than two periods reads `warn` in the panel.
- **Drill:** `bun run test:pubhost:probe` (`scripts/publication_host_probe_drill.ts`) drives
  `probePublicGate` against a REAL Apache and a REAL nginx serving the §5.1 include. It
  checks a gated host, an open gate, a stopped server, invalid probe files and a public
  name that resolves to a private address.

## 8. Phases

| # | deliverable | depends on |
|---|---|---|
| 1 | `publication_host` rule profile (Apache + nginx), a CLI rendering it, the lockstep tripwire extended, a real-engine drill. Usable by hand before any agent exists. **Built:** `src/core/media/publication_host_rules.ts`, `bun run media:publication-host-rules`, `bun run test:media:pubhost`. | — |
| 2 | The agent: pairing, `status`, `rules.apply`, `media.probe`, `release.install/rollback`. **Built:** `publication/host_agent/` (daemon + root-run provisioner: mTLS material, units, sudoers, polkit, engine bundle), `src/core/publication_host/pairing.ts` + its twin tripwire, `bun run hostagent:test`, `bun run test:pubhost:agent`. Operator pages: `docs/install/publication_host.md` (the hub of the page set). | 1 |
| 3 | Engine side: publication-host registry, the paired agent channel (the fourth outbound door), client, and the `publication_hosts` maintenance panel (`media_control` links to it; the media mode is declared on the host, §5). **Built:** `src/core/publication_host/` (registry, secrets, door, agent client, host status, expected rules), `scripts/publication_host_pair.ts`, `src/core/area_maintenance/widgets/publication_hosts.ts` + `client/dedalo/core/area_maintenance/widgets/publication_hosts/`, `test/unit/publication_host_door_tripwire.test.ts`, `engineering/wire_contract/WC-2026-10-03-publication-hosts-widget.md`. Operator pages: `docs/install/publication_host_manual.md` (*Pair it with the work system*), `docs/install/publication_host_operations.md` (*The Publication hosts panel*). | 2 |
| 4 | Updater pushes the API bundles after an engine update. **Built:** `src/core/update/publication_manifest.ts` (extract-time manifest), `src/core/publication_host/bundle_writer.ts`, `src/core/publication_host/api_bundles.ts`, `src/core/publication_host/api_reconcile.ts` (confirm hook, `push_apis`, scheduled dry run), `src/core/publication_host/runtime.ts`, `bun run test:pubhost:engine` (`[lockstep]` rows). §3 *Lockstep*. | 2, 3 |
| 5 | `copy` mode: the media copy target + reconcile. **Built:** agent `media.put` / `media.delete` / `media.mark` / `media.manifest` (§6), `src/diffusion/targets/mediastore/media_copy.ts` (desired set, planner), `src/diffusion/targets/mediastore/media_copy_apply.ts`, `src/diffusion/targets/mediastore/media_copy_worker.ts`, `mediaCopyTargetLockKey` in `src/core/diffusion_bridge/target_lock.ts`, the `pub/` transition seam `src/diffusion/targets/mediastore/pub_transitions.ts`, `bun run test:pubhost:agent` (`[copy]` rows). §5.2. | 2, 3 |
| 6 | Public-URL probe, on change and scheduled. **Built:** `src/core/publication_host/probe.ts`, `bun run test:pubhost:probe` (`scripts/publication_host_probe_drill.ts`). §7. | 3 |
| 7 | The guided install, `provision init` (§9): discovery, comparison, confirmed action, the dedicated v1 pool, the web include, SELinux labels, the systemd profile, the locks, B4/B5; and the host-wide nginx map (§9.7). **In integration:** `publication/host_agent/deploy/install.sh`, `publication/host_agent/src/provision/init/` (B4 `verify.ts`, B5 `pair.ts`), `publication/host_agent/src/provision/selinux.ts`, the root map renderer `publication/host_agent/src/rules/host_map_main.ts`; drills `bun run test:pubhost:init` (Debian, local-only) and `bun run test:pubhost:init:el` (EL VMs, local-only, §9.11); the panel's New publication host (§9.14: `src/core/publication_host/drafts.ts`, `src/core/publication_host/kit_build.ts`, `src/core/publication_host/pair_flow.ts`). | 2, 3 |

Decided per phase, in its own plan: host registry storage (phase 3:
`<private>/publication_hosts.json` + per-host secret dirs, §2.1), transport (phase 2: mTLS +
bearer + pairing fingerprint, §2), bundle source and triggers (phase 4: the installed tree
under its extract-time manifest; the confirm hook, the panel, a dry-run schedule, §3), copy
worker placement (phase 5: in-process, not a diffusion runner, §5.2), probe file
provisioning (phase 6: operator-chosen, engine-validated, §7).

## 9. `provision init` — the guided install (phase 7)

The root-run guided install that does the operator page's steps 0–9
(`docs/install/publication_host_init.md`): it discovers the host, compares it with
what the declaration needs, prints three lists (*already right*, *will change*, *needs your
decision*), and acts only on what the operator confirmed. `provision apply` stays the one
writer of every provisioned file; init orders it, and adds what apply may not do: create
accounts, make the site home root's, edit the operator's vhost, set SELinux booleans, write the
two API configuration files, prove the agent (B4) and pair it (B5).

### 9.1 Decisions (final)

- **Accounts.** init creates the missing accounts after confirmation and never modifies an
  existing one. `provision apply` never creates accounts. **The ONE named exception (owner
  ruling 2026-12-17, Q11):** `provision apply` creates and converges this instance's v2 socket
  group `<instance>_v2sock` and the web server's account's membership in it (§1, the Q5/Q6
  ruling) — a group DERIVED from the instance, never declared, with no account and no uid of its
  own; its one member change is `usermod -aG` of `www-data`/`apache`/`nginx` into exactly that
  group. Both doors re-derive the name from the instance the action carries and refuse any other
  (another instance's `_v2sock` included), and a converged host plans neither. **Web server config.** init edits the
  operator's vhost only on a typed answer, with backup, configtest and rollback; which vhost
  (and its address-family twins) is §9.17, and how every decision is asked is §9.16. **Bun** is
  downloaded on the publication host and verified (§9.10). **Pairing** through the work
  system's own CLI always exists: on one machine (unix listener, exactly one running
  `dedalo-ts`/`dedalo-ts@<site>` unit) B5 runs it as the engine user, token on stdin only; on
  two machines (tls) B5 writes the sealed pairing package (§9.12) that the work system's CLI
  opens; with `--no-pair`, without a terminal, or without a work unit on a socket listener it
  prints the operator page's step 6/8 commands — the loose-file pairing always stays available.
  **Database passwords** are typed only on the publication host.
- **v1 runs in its own dedicated, stamped PHP-FPM pool** per instance (`fpm_pool`, §9.4), as
  `v1.user`, with its own socket, `open_basedir` and temporary directory
  (`/var/lib/dedalo_publication_host/<instance>/v1/`); the website's PHP is never edited.
- **Layout.** The default is the per-site home `/home/<domain>/{dedalo, host_agent, .bun}` (the declaration's `site.home` — also settable in the panel's draft form, `home` layout only — replaces `/home/<domain>` with a custom directory such as `/home/www/vhosts/museum.org`);
  the site's web server logs are OUTSIDE it, in the distribution's log directory per site
  (`/var/log/{apache2,httpd,nginx}/<domain>/`, `root:root 0755`, created by `apply` and rotated
  by the stamped `/etc/logrotate.d/dedalo_<instance>_web`: a sandboxed web unit — Ubuntu 26.04's
  `apache2.service`, `ProtectHome=read-only` — cannot open a log under `/home`), with the home made `root:root` `HOME_ROOT_MODE` (0755) by init as a *will change*
  item with the exact command; `/srv/dedalo_publication_host/<instance>` +
  `/opt/dedalo_publication_host/{host_agent,bun}` is the alternative and the automatic fallback
  when the home cannot be given to root (symlink, non-root ancestry, network or `noexec`
  filesystem, a web/FPM unit sandbox hiding `/home`).
- **Supported:** Debian 12/13, Ubuntu 24.04/26.04, RHEL/Rocky/Alma 9 and 10, SELinux enforcing,
  permissive or disabled (`OS_SUPPORT`, `publication/host_agent/src/provision/init/parse/os.ts`). Not: Ubuntu 22.04
  (polkit 0.105), RHEL/Rocky/Alma 8 (systemd 239 < the units' 249, kernel 4.18 < Bun's 5.1),
  CentOS Stream, Oracle Linux, musl — each a blocking `host.os` naming the manual guide. EL 8
  never reaches it: `deploy/install.sh` `family_of` refuses an EL major below 9 and
  `refuse_kernel` a kernel below `BUN_KERNEL_FLOOR` before any Bun is fetched (Bun is not
  run on a kernel it does not support; `tests/init_install_sh.test.ts`). EL 9
  ships PHP and nginx as `dnf module` streams, EL 10 has none (`OsSupport.dnfModules`: the
  printed install commands differ): its `php-fpm` is `OsSupport.appStreamPhp` (8.3), and another
  AppStream PHP is an alternative package `php<v>-fpm` with the same paths (flavour `el`; measured
  RHEL 10.2: `php8.4-fpm`, conflicting with `php-fpm < 8.4`, so over an installed el PHP
  `host.fpm_install` prints `--allowerasing` and says it replaces it); neither ships `mod_php` (only Remi's `php<NN>-php`).
- **One host-wide nginx map** (§9.7). **Locks** shared with apply and check (§9.6). **The Bun
  table's signature** is verified when the pin moves (§9.10).

### 9.2 Entry

`publication/host_agent/deploy/install.sh` is the ONLY entry point (first run with `--source`
or `--kit` (§9.13), re-runs on the declared bun_bin/agent_dir). Re-runs run ROOT'S OWN
COPY `<INIT_BASE>/<instance>/kept/install.sh` (owner ruling 2026-12-16, RCZ-053: "The install.sh
re-run runs from a root copy under INIT_BASE/<i>/ after a trust walk of agent_dir"): init.keep_ref
copies it from the source with the templates (`readStagedSource` refuses a source without it),
and before Bun starts it walks the declared agent tree in shell (`agent_tree_trusted`, `find -P`):
every file/directory owned by uid 0 and not g/o-writable, no special file, no symlink that is
absolute or leaves the tree — exit 3 naming the first offender (gate:
`tests/init_install_sh_questions.test.ts`, the RCZ-053 legs). The same kept copy is root's entry
for `provision apply` (owner ruling 2026-12-17, Q8): `sh <INIT_BASE>/<instance>/kept/install.sh
<instance> apply` (`keptApplyCommand`; `apply` takes nothing after it, `check` only `--exit-code`) reads
the declaration, runs the same walk (`installed_trusted`) and, where fapolicyd runs, the door a re-run's
Bun passes (`installed_verb_gate`: `apply` has the instance's rule file read, `check` refuses and changes
nothing), then execs the declared Bun with `--no-env-file --no-install
--config=<INIT_BASE>/<instance>/empty.bunfig.toml` on `<AGENT>/src/provision/cli.ts apply
<instance>`, `env -i`, from the instance's state dir; every apply command init prints names it.
`check` is the same entry (owner decision 2026-12-17: one entry for every host): `… <instance>
check` → `cli.ts check <instance>`, same walk first (`provision_verb`; gates: the RCZ-053 `check:`
legs).
A manually installed host keeps the copy once (owner ruling 2026-12-17, Q10): `sh
<agent_dir>/deploy/install.sh <instance> --keep` reads bun_bin and agent_dir from the root-owned
declaration `<CONFIG_BASE>/<instance>.json` (`trusted_chain`; each `"key": "/path"` exactly once on
its own line, else refused), requires the running script to be agent_dir's own, runs
`installed_trusted` BEFORE anything is written, then writes `kept/install.sh` (agent_dir's bytes),
root 0600, under the instance's install lock; no Bun runs. REFRESH (review finding 8; coordinator
ruling 2026-12-17 under the owner's delegation: Q10's "refuses when a kept copy exists" was a
coordinator condition, not the owner's, and is withdrawn): a later `--keep` — after the
same `installed_trusted` — replaces a kept copy whose bytes differ, printing old and new sha256,
and leaves an identical one alone (said so); an untrusted tree is still refused. DURABLE AND WHOLE
(finding 6): the copy is `sync`ed before its rename and the directory after; install.sh ends with
`INSTALL_SH_TRAILER` (= `init/constants.ts`), its first lines refuse a copy of itself whose last
line is not it (exit 3, nothing run), `--keep` never keeps one, init's `keep_ref` refuses one before
writing any template and `keptInstallOf` never names one (the first-run instruction instead). An
empty kept file cannot refuse itself (sh runs nothing): durability and those two TS checks are what
cover it. Gates: `tests/init_install_sh_questions.test.ts` "--keep … (Q10)",
`tests/init_install_sh.test.ts` "refuses a copy of itself cut short", `tests/init_act.test.ts`
keep_ref, `tests/init_run.test.ts` the cut kept copy legs.
ONE SOURCE (owner ruling 2026-12-17, Q12): there is no rerun.env — every run of the kept copy
(re-run, `apply`, `check`) and `--keep` read bun_bin and agent_dir from the root-owned,
trust-chained declaration (`read_declared_paths` → `decl_path_value`), so a changed bun_bin is the
Bun the next run starts; no declaration = "the first run needs --source". init.keep_ref keeps only
the copies and refuses a bun_bin/agent_dir the copy could not read back (`RERUN_PATH_PATTERN`).
Gates: the RCZ-053 legs "after the declaration's bun_bin changes, the next apply runs the NEW Bun"
and "no declaration"; `tests/init_act.test.ts` keep_ref (no rerun.env).
A bare `bun run … provision` from a tree is developer use. A host without a kept copy (owner
ruling 2026-12-17, Q9, no fallback): `rerunCommand` tells the operator to run once with
`--source`/`--kit` (that run keeps it) — it never names agent_dir's install.sh; only a quoted
first command that itself carries `--source`/`--kit` is printed back. Root never runs code or config a non-root
account can write: before Bun starts it stages the closed source manifest
(`publication/host_agent/src/provision/init/constants.ts` `SOURCE_MANIFEST`) into root-owned
0700 directories, refusing special files and escaping symlinks, shows the source digest for
consent (whoever can write the source can become root through init — stated to the operator),
verifies Bun against `.bun-sha256` before `--version`, and starts Bun with `cd <stage>`,
`env -i`, `--no-env-file`, `--no-install` and an empty bunfig. Those are the real controls; the
in-process checks of the init orchestrator are footgun guards against hand starts. The stage is
one path per instance, so it is cleared only under install.sh's own flock
(`<INIT_BASE>/<instance>/install.lock`, `INSTALL_LOCK_NAME`), taken non-blocking before the
clear and held across the exec until init exits: a second install.sh for the instance refuses
instead of wiping a stage a running init reads (a file of its own, never init's `init.lock`).

### 9.3 Command sets

Every spawn stays in `publication/host_agent/src/exec.ts`. `provisionExec()` is the closed set
of **33** commands the provisioner may run (read-only probes, the web/FPM configtests, the
SELinux label commands of apply, `rm -rf --one-file-system` of a RETIRED tree — only a
root-owned 0700 directory named `*.dedalo-provision.retired`, §9.15 — the four commands of
the provisioner's own SELinux policy module, §9.8: `semodule --list-modules=full`, `semodule -X
400 -E dedalo_publication_host` in a fresh root 0700 directory, `semodule -X 400 -i` of its one
root-owned source file, `semodule -X 400 -r dedalo_publication_host` — and the two of the v2
scratch template's instances: `systemctl list-units --all --plain --no-legend <v2
unit>-scratch@*.service` (read-only, observeHost), and `systemctl stop` then `systemctl
reset-failed` of ONE `<unit>-scratch@<n>.service` (`SCRATCH_INSTANCE_PATTERN`; the plan's
`scratch-clear`, only for a listed instance that is no slot, §1 item 5) — and the two of v2's
socket group (owner ruling 2026-12-17, Q5/Q6, RCZ-049): `/usr/sbin/groupadd --system
<instance>_v2sock` (`v2SocketGroupProblem(instance, group)`: exactly `v2SocketGroup(instance)`, Q11) and `/usr/sbin/usermod -aG
<instance>_v2sock <web account>` (`v2SocketMemberProblem`: `www-data`, `apache` or `nginx`
only)); none creates an account.
`uninstallExec()` is a third closed set, of **3** commands, for `provision uninstall` alone (§9.18):
`systemctl stop`, `disable` and `reset-failed` of one bare unit, `/usr/sbin/userdel <name>` and
`/usr/sbin/groupdel <name>` (never `-r`; never root, a web server's or everybody's account, nor `dedalo_pubhost`).
Every command of these sets spawns with a finite timeout (SIGKILL, exit 124): `COMMAND_TIMEOUT_MS`,
`UNIT_JOB_TIMEOUT_MS` for the systemd jobs (`ROOT_UNIT_START_WAIT_MS` for the agent's start of root's
oneshots), `RELABEL_TIMEOUT_MS` for `semanage import` /
`restorecon` / `semodule -E|-i|-r` / the tree removal — init runs several of
them while it holds the host web lock (`tests/provision_exec.test.ts`). `initExec()` is a separate closed
set of **35** commands for init alone (discovery, the account creators, `a2enmod`/`a2dismod`
on Debian, `setsebool`, the Bun unpack, the three of the agent's socket group on one machine —
`/usr/sbin/groupadd --system <account>_pubagent`, `/usr/sbin/usermod -aG <account>_pubagent
<account>` (an account into its own dedicated group, never root, no other group) and the restart
of a `dedalo-ts` / `dedalo-ts@<site>` unit — and the pairing child `setsid --wait runuser -u <engine
user> -- <bun> --no-install <checkout>/scripts/publication_host_pair.ts …`, whose token reaches
stdin only — the two read-only doors of init's last screen, below, the two `SHOW DATABASES`
doors, below them, the three doors through which init creates the databases and the APIs'
account itself (two that read, one that changes MariaDB), below those, the sweep of the option directories a killed run left, and the read-only
`accessAs` door — `/usr/sbin/runuser -u <agent account> -g <group> [-G <group>]… -- /usr/bin/test
-e <dir>/.` (pass) or `… -- /usr/bin/find <dir>/. -mindepth 1 -maxdepth 1 -print -quit` (list): whether that identity can pass or
list one directory of a shared media root. The program DOES the lookup and the read, so the
kernel answers and an ACL counts; the read stops at the first entry (a marker store holds one file per
published record, so a full listing per identity per observe is unbounded work) — never `test -x`/`-r`, which uutils' test (Ubuntu 26.04's
coreutils) answers from the permission bits alone (C8 campaign S3 F1: a granted agent stayed
"needs your action" on every re-run) (`init/media_access.ts`, `account.media_access`,
`account.media_web_access`)). The two sets are disjoint (`publication/host_agent/tests/init_exec.test.ts`); the
counts here are held to the code (`publication/host_agent/tests/spec_privileges.test.ts`). The
`provision apply`'s fapolicyd ops (§9.11) have their own closed set, `fapolicydExec()`: `systemctl
is-active --quiet fapolicyd.service`, `fagenrules --load`, `fapolicyd-cli --update`, `systemctl
try-restart fapolicyd.service` and init's own `fagenrules --load` bounded by `FAPOLICYD_PROBE_TIMEOUT_MS`
(5 s, install.sh's PROBE_S — init's `bun.install`: the Bun it extracts and installs runs only after
fapolicyd has READ the rule that admits it, `init/bun_admit.ts`; its outcome probe, the extracted
Bun's `--version`, is initExec's `bunVersionProbe`, bounded the same), fixed argv, root PATH,
`FAPOLICYD_COMMAND_TIMEOUT_MS` for the rest (`publication/host_agent/tests/exec.test.ts`).
Root's audit rotation (§1 item 6) has its own closed set, `auditAttrExec()`, used by
`src/audit_rotate_main.ts` alone: the four flips `chattr -a|+a|-i|+i -- <absolute path>`
(`appendOnly`, `immutable`), root PATH, `FAPOLICYD_COMMAND_TIMEOUT_MS`; a failure throws.

**The two doors of init's last screen** (clarity plan P4, 2026-11-29; `init/final_screen.ts`).
Both only read, neither changes the run's exit code, and nothing they send leaves the host.

- `publicProbe` — ONE request through the web server of this host, as a visitor's browser sends
  it: `/usr/bin/curl -q --silent --show-error --output /dev/null --write-out
  '%{http_code}\t%{content_type}\t%{redirect_url}' --connect-timeout 3 --max-time 8 --max-redirs 0
  --proto =<scheme> --noproxy '*' --resolve <domain>:<port>:<address> [--insecure] --
  <scheme>://<domain>[:<port>]<path>`. `-q` is first (no curlrc is read); there is no
  `--location` and `--max-redirs` is 0, so a redirect is reported and never followed; the site's
  name resolves to `<address>` and nowhere else, with no proxy. Judged before the spawn: the
  scheme (`https`, or `http` for a vhost without TLS), the domain (`DOMAIN_PATTERN`), the port
  (1-65535), the address (a dotted IPv4: the vhost's own literal address, else `127.0.0.1`), the
  path (`PUBLIC_PROBE_PATH_PATTERN`: the API paths' alphabet, no `..`, no query). `--insecure` is
  passed only after a first request ended with curl's "certificate not trusted" exits: the routes
  are still judged and the certificate is reported once. The body is never read. Spawn ceiling
  `PUBLIC_PROBE_TIMEOUT_MS`. The addresses fetched are `provision/public_urls.ts`'s — the ONE list
  the work system's panel builds its documentation buttons from
  (`test/unit/publication_host_final_urls_native.test.ts`).
- `mariadbShowGrants` — `<client> --defaults-file=<file> --batch --skip-column-names
  --connect-timeout=5 --execute='SHOW GRANTS'`, `<client>` the first of
  `MARIADB_CLIENT_CANDIDATES` that exists (none: exit 127, nothing written, nothing spawned).
  It asks MariaDB what the account the public APIs connect as may do, **as that account**.
  THE PASSWORD IS IN THE OPTION FILE ONLY: `client.cnf`, created `0600` with `O_EXCL` inside a
  directory the door makes with `mkdtemp` (`0700`) under root's `/run` and removes — file and
  directory — before it returns, whatever the client answered. Never argv, never the
  environment, never stdin, never a log or the journal. `--defaults-file` is the first argument
  and replaces every other option file, so neither `/etc/mysql` nor root's `~/.my.cnf` decides
  which account answers. Judged before anything is written: user, host, port, socket and the
  password, each under the grammar the API configuration is written with
  (`MARIADB_DOOR_GRAMMARS` ≡ `init/api_config.ts` `VALUE_GRAMMARS`: the password holds no quote,
  no backslash, no whitespace, so `password='…'` reads back as typed); a refusal never quotes
  the value. Its answer is read by `init/grants.ts` and NEVER printed as it came — `SHOW GRANTS`
  carries the account's password hash: only privilege names, the object and the account are
  taken from a line, each under its own grammar. Any privilege beyond `SELECT` (`USAGE` is "no
  privilege") is a WARNING naming it with the exact `REVOKE`, and so is `SELECT` beyond the
  databases the APIs read (`*.*`, an unescaped `_`/`%` name pattern, another database) — and
  when that wide grant is also the one the APIs read through, the narrow `GRANT` is printed
  BEFORE the `REVOKE`, so following the screen never takes the APIs' read away. The rows are
  read as the client's batch mode writes them (every backslash doubled: `web\_museo` arrives as
  `web\\_museo`), undone before any grammar (C6 2026-11-30: read as it came, init's own grant
  was "another database" and its printed `REVOKE` named no grant); an
  account that does not exist yet, a MariaDB that does not answer, or a host with no client is a
  note. Never a refusal. Called only for an account whose configuration THIS run wrote (its
  password is in memory only then). A STOP never leaves the file: while the directory exists,
  `SIGINT`/`SIGTERM` listeners remove it first and then re-raise the signal (once no other
  listener owns it); they come off after the current turn, so a signal caught while the client
  ran is delivered, not swallowed. A `SIGKILL` or a power cut cannot be caught:
  `sweepMariadbOptionDirs`, run at the start of every real init, removes
  `/run/dedalo_mariadb_grants.XXXXXX` directories — real directories (never followed), owned by
  the account init runs as, older than `MARIADB_OPTION_STALE_MS` (four times the door's ceiling,
  so another instance's check in progress is left alone) — and says each one it removed. Gate:
  `publication/host_agent/tests/init_exec_last_screen.test.ts`.
- `mariadbShowDatabases` and `mariadbAdminDatabases` (C6 2026-11-30: a database named at init
  that did not exist was accepted in silence, and the first push of API v2 was refused) — the
  same client, argv, one-use option file and stop guard, with the one other fixed statement
  `--execute='SHOW DATABASES'`. `mariadbShowDatabases` connects **as the APIs' account** (the
  same request as `mariadbShowGrants`, asked only once the grants answered): MariaDB lists a
  database to an account only when it exists and the account may read it, so a named database
  missing from the list is said on the last screen as what it is — it does not exist yet (a
  `SELECT` of the account covers the name: the `CREATE DATABASE IF NOT EXISTS … CHARACTER SET
  utf8mb4 COLLATE utf8mb4_unicode_ci` is printed, never a `REVOKE`), or the account has no `SELECT` on it (that statement
  and the `GRANT`). `mariadbAdminDatabases(socket)` connects through the LOCAL socket as the
  account init runs as (root, MariaDB's `unix_socket` administrator): its option file carries
  the socket and `protocol=socket` and NOTHING else — no account, no password. init calls it in
  the API-configuration conversation, before the account exists, to know which named databases
  are there instead of asking: the statements it prints for the operator then carry a `CREATE
  DATABASE` for exactly the missing ones. An answer that is not exit 0 (root has a password
  there, MariaDB is on another machine, no client) means "not known": every named database then
  gets its `CREATE DATABASE IF NOT EXISTS`. These doors' two statements only read. Gates:
  `init_exec_last_screen.test.ts`, `init_grants.test.ts`, `init_api_questions.test.ts`.
- `mariadbAdminGrants`, `mariadbAdminAccounts` and `mariadbAdminProvision` (owner decision
  2026-11-30: init creates the databases and the APIs' account itself). The first two are
  read-only and use the administrator's option file of `mariadbAdminDatabases` (the socket and
  `protocol=socket`, nothing else): `--execute='SHOW GRANTS'` and `--execute='SELECT User,
  Host FROM mysql.user'` — EVERY account with its host part, names only, no hash (read at
  `'localhost'` alone, an existing `<entity>_ro`@`'%'` was "absent" and the account init then
  created shadowed it: its old password was refused through the socket, measured). With
  `mariadbAdminDatabases` they are what `observe.ts` asks of a MariaDB whose socket file it
  found; `judgeAdmin` calls init the administrator only when all three answered and the
  account holds, on `*.*` WITH GRANT OPTION, `ALL PRIVILEGES` or at least `SELECT`, `CREATE`
  and `CREATE USER` (a MariaDB not upgraded since an old release lists them one by one) —
  known before the first statement, never learned from a failed one.
  `mariadbAdminProvision(request)` is THE ONE DOOR THAT CHANGES MARIADB, and `init/act.ts` its
  only caller. The same client and option file, argv `<client> --defaults-file=<file> --batch
  --skip-column-names --connect-timeout=5` with NO `--execute`: the statements reach the client
  on its STDIN, so THIS door puts the password in no argv, no environment and no file. (The
  proof that follows it holds the password as `mariadbShowGrants` does, above: in that door's
  one-use `0600` option file under root's `0700` `/run` directory, removed before it returns.)
  They are built by the door from the request alone (`src/exec.ts adminProvisionStatements`),
  each value under its grammar first (`DATABASE_NAME`, the account and secret grammars of
  `MARIADB_DOOR_GRAMMARS`, `MARIADB_HOST_PART` for a host part), names between backticks, the
  account, its host part and the password between single quotes: ``CREATE DATABASE IF NOT
  EXISTS `db` CHARACTER SET utf8mb4 COLLATE utf8mb4_unicode_ci`` per database (the character
  set and collation the work system's publication gives its tables; the by-hand statement init
  prints is the same one); `CREATE USER IF NOT EXISTS '<user>'@'<host>' IDENTIFIED BY
  '<password>'` (`create`, `reset`); `ALTER USER … IDENTIFIED BY …` (`reset` only: an existing
  account's password changes on the typed answer and on no other path); no statement naming a
  password (`keep`); ``GRANT SELECT ON `db`.* TO '<user>'@'<host>'`` per database and host
  part, a `_` written `\_`. `<host>` is `'localhost'` and nothing else for `create` (the door
  refuses any other); for `keep` and `reset` it is every host part the account ALREADY has, so
  that no second row is made beside an existing one. Nothing wider exists in the door: no
  `*.*`, no other privilege, no `REVOKE`. The client stops at the first statement MariaDB
  refuses; ITS OUTPUT NEVER COMES BACK AS IT CAME — on an error the client prints the
  statement it was running, password included — only `ERROR <number> at line <n>` (a timeout
  or a missing client: the exit code alone). Measured against MariaDB 12.2 with a
  `unix_socket` administrator (2026-11-30): the statements, `IF NOT EXISTS` leaving an existing
  password alone, the account refused a `CREATE TABLE` in a database it reads, the generated
  password taken under `simple_password_check`. Gates:
  `publication/host_agent/tests/init_admin_door.test.ts`, `tests/init_database_account.test.ts`.

### 9.4 Artifacts and validators

Six artifact kinds join the provisioner's census
(`publication/host_agent/src/provision/render/types.ts` `ARTIFACT_KINDS`):

| kind | path | validator, effect |
| --- | --- | --- |
| `web_include` | `<configBase>/<instance>/web.<server>.conf`, referenced once from the operator's vhost by a stamped `IncludeOptional` (nginx: a zero-match glob `include`) | `web` (post-rename configtest under the host web lock, restore on failure), `reload_web` |
| `fpm_pool` | the FPM flavour's pool directory, `dedalo_<instance>_v1.conf` | `fpm` (`php-fpm -t`), `reload_fpm` |
| `nginx_map_include` | `/etc/nginx/conf.d/dedalo_media_map.conf`, host-wide, stamped `_host` | `web`, `reload_web` |
| `host_map_unit` | `dedalo-pubhost-map.service`, host-wide, stamped `_host` | — |
| `logrotate` | `/etc/logrotate.d/dedalo_<instance>_web`, home layout only: rotates the site's web log directory `/var/log/<apache2\|httpd\|nginx>/<domain>/` (`plan.ts` creates it `root:root 0755`), which the distributions' own logrotate globs (one level) never reach | — |
| `logrotate_v1` | `/etc/logrotate.d/dedalo_<instance>_v1`, every site in either layout: rotates the v1 pool's own error log `<v1_var_base>/<instance>/v1/log/*.log` as the v1 user (`su <v1> root`: the directory is that account's, `v1VarWork`), the new file `0600 <v1>:root`; no reopen (PHP opens its `error_log` for every message) | — |

`web_include` and `fpm_pool` apply only with the optional declaration block `site`; the two
host-wide kinds only on nginx with `web.nginx_map: conf_d`. The Apache v1 handler sits inside
`<If "-f %{REQUEST_FILENAME}">` with the pattern `\.ph(?:ar|p|tml)$` — every name a captured
distribution handler claims, a stemless `.php` included (EL's `\.(php|phar)$` and Ubuntu 26.04's
`\.ph(?:ar|p|tml)$` match it) — so it beats EL's
server-wide `conf.d/php.conf` handler (a `<FilesMatch>`, which merges after `<Directory>`;
`<If>` merges last) inside the vhost; `mod_php`
is switched off in the v1 tree. A web or FPM master that dies on the reload after a passing
configtest (an SELinux denial the configtest cannot see) gets its backup restored, a configtest
and a restart (`rolled_back{reload}`).

### 9.5 Modes

The new rows of `MODES` (`publication/host_agent/src/provision/layout.ts`; owner:group mode):

| row | owner | group | mode |
| --- | --- | --- | --- |
| `v2Env` | root | root | 0600 |
| `v1Config` | v1 | root | 0400 |
| `webInclude` | root | root | 0644 |
| `fpmPool` | root | root | 0644 |
| `webLogs` | root | root | 0755 |
| `logrotate` (both logrotate kinds) | root | root | 0644 |
| `nginxMapInclude` | root | root | 0644 |
| `v1Var` | root | root | 0711 |
| `v1VarWork` | v1 | root | 0700 |
| `hostBase` | root | root | 0755 |
| `hostLocks` | root | root | 0700 |
| `hostProvisionLock` | root | root | 0600 |
| `hostWebLock` | root | root | 0600 |
| `hostNginxMap` | root | root | 0755 |
| `hostNginxContrib` | root | pubhost | 3770 |
| `hostMapRenderer` | root | root | 0755 |
| `initState` | root | root | 0700 |
| `journal` | root | root | 0600 |
| `initLock` | root | root | 0600 |

`pubhost` is the group `dedalo_pubhost`: created by init only (or by hand with `groupadd
--system dedalo_pubhost`; a hand-run `provision apply` without it is refused with that line),
given to every agent unit through `SupplementaryGroups=`, so no account is ever modified.

**Root writes only through trusted ancestors, and one pinned parent.** Every provisioner and
init write re-checks its ancestry at the moment of the write (`apply.ts` `hostIo`, `init/host_io.ts`):
every directory between the trust root and the target is a real directory and all but the
immediate parent are root's and closed to group/other writes. ONE exception, for an untrusted
GRANDPARENT under a root parent — the site log directory under Ubuntu's rsyslog `/var/log`
(`root:syslog 0775`), init's v1 configuration in `publication_api/v1/shared/`: the parent
is PINNED (`pinnedParentOf` / `withPinnedDir`: opened `O_DIRECTORY|O_NOFOLLOW`, the working
directory moved into that inode, the entry used by name), and it must be the parent the caller
EXPECTS (`PinExpectation`): the exact owner, group and mode of its `MODES` row (`v1Shared`
`root:root 0711`; for `v2.env`, `instanceDir` `root:root 0755`), or the facts `observeHost` saw — owner,
group, mode, device and inode, carried in the plan's action — for `/var/log/<server>`; and on the
same device as its own parent, so a filesystem mounted over the name is refused. A directory
substituted after the pin receives nothing (the write lands in the pinned inode). The plan judges
the polkit rules file's immediate parent like every other ancestor but for ONE owner: EL's polkit
package ships `/etc/polkit-1/rules.d` as `polkitd:root 0700` (measured, RHEL 9.8), and the daemon
that evaluates the file already decides every grant, so that directory — for that file only — may
be `POLKIT_DAEMON_USER`'s, never group- or world-writable (`plan.ts` `polkitDirTrusted`). Gates:
`tests/provision_host_io.test.ts`, `tests/init_host_io.test.ts`, `tests/provision_plan.test.ts`.

### 9.6 Locks and the journal

Every lock is `flock(2)` on a root-created file opened `O_NOFOLLOW`
(`publication/host_agent/src/provision/flock.ts`; the policy is
`publication/host_agent/src/provision/lock.ts`): the kernel drops a dead holder's lock, so
there is no stale-lock logic. Order: (1) the instance lock
`/var/lib/dedalo_publication_host_init/<instance>/init.lock` — init and apply exclusive, check
shared; apply waits 5 s then refuses naming the holder, check ends exit **5 (busy)**; (2) the
host provision lock (apply, around the host-wide items); (3) the host web lock, around every
configtest+reload of the web server or PHP-FPM, by root only (SEC7-063: an agent's rules
apply starts root's oneshot, which takes it; the agent cannot open the lock). The journal
(`journal.jsonl`, root 0600 beside the lock) records `begin` and a terminal phase per item and
never holds a secret; `--resume` continues an unfinished run, but correctness never depends on
it: every run re-discovers and re-compares.

### 9.7 The host-wide nginx media map

nginx's media include uses three variables only an http{} `map` can define, once per host, and
the map depends on the engine version and its `mediaDir`/image folder. On a host whose
declaration says `web.nginx_map: conf_d` the engine pushes `buildNginxMap()` as `rules.map`
(`POST /v1/rules/map`, §6) BEFORE the media include. The agent validates it against the closed
map grammar (`parseNginxMap`, `publication/host_agent/src/rules/directives.ts`) and writes only
its OWN contribution (one envelope) into the sticky store
`/var/lib/dedalo_publication_host/_host/nginx_map/contrib/` — under a name root's apply
PRE-CREATES empty for that agent (RCZ-200: no sibling can squat it before the first push; the
renderer skips an empty owner-valid file); the ROOT oneshot
`dedalo-pubhost-map.service` (`publication/host_agent/src/rules/host_map_main.ts`, one
root-owned code copy per host installed by apply, never downgraded: ordered by (map grammar,
`MAP_RENDERER_REVISION`), the revision raised with every change of the closure's bytes and its
digest pinned in the append-only `MAP_RENDERER_HISTORY` (RCY-267, `publication/host_agent/src/
provision/host_map_renderer.ts`; gate `tests/provision_host_map_renderer.test.ts`: the last entry
equals the computed digest, and every committed history in git is a prefix of today's); an older
agent's apply keeps the installed copy, and one revision with other bytes is never installed over —
`check` reports it as drift) re-validates every
contribution against the declared agent uids, merges them (`renderHostMap`), and is the only
writer of the live map nginx loads through the provisioned include. 
**Root declares who owns each envelope** (SEC7-202, owner decision 17): `media.url_dir` and
`media.image_folder` (optional, one folder name each, `MEDIA_SEGMENT_PATTERN`; absent = `media`,
`image`, or the folder `media.backend` serves) give the ONE envelope `/dedalo/<url_dir>/<image_folder>/`
an instance may contribute. `provision apply` writes it beside the uid in `identities.json`
(`{<instance>: {uid, envelope}}`), after the renderer that reads it; two instances may declare the
same one. A contribution with another envelope is refused (`map_envelope_undeclared`) and what was
served goes on. `bindings.json` (the first accepted envelope of each instance) stays as the record of
what is served: a binding that differs from the declaration STOPS that instance's `provision apply`
before any write, naming the key(s) and the values that declare what is served
(`plan.ts bindingRefusals`); apply never clears a declared instance's binding, so a deliberate move of
the folder also takes the operator removing that one entry. Fail closed on what an older apply wrote:
an entry with the uid alone declares nothing — the bound envelope goes on, any other, a first one
included, is refused; a sibling whose binding contradicts its own declaration is written that way and
reported, never dropped. The panel's draft files carry the two keys when the engine's folders are not
the defaults (`drafts.ts draftMedia`, `rules.ts engineMediaFolders`). An agent older than these keys
refuses a declaration that has one: update every instance's code first. Gates: the agent's
`tests/rules_host_map.test.ts`, `provision_plan.test.ts`, `provision_apply.test.ts`, `provision_schema.test.ts`,
`rules_map.test.ts`. A contribution of a grammar
or pin set the installed renderer does not know refuses THAT instance only
(`map_contribution_newer`, RCY-258): its previous entry keeps being served and every sibling still
renders, so no instance — a fabricated pin id included — can freeze the others' map. Root reads a
contribution through one door (`HostMapIo.readEntry`: `O_NOFOLLOW|O_NONBLOCK`, facts from `fstat`
of the opened file, RCY-106), so an entry swapped for a FIFO or a link after the `lstat` is refused
as what was opened (`map_contribution_foreign`), never waited on while the run holds the host web
lock; and the oneshot carries `TimeoutStartSec=` above its own bounded worst case. **Every caller
waits longer than what it waits for**: worst run (385 s) < both oneshots' `TimeoutStartSec=` (600 s)
+ 90 s to stop < the agent's `systemctl start` (`ROOT_UNIT_START_WAIT_MS`, 700 s; `rules.map` starts
the renderer up to twice) < the engine (`AGENT_TIMEOUTS_MS.rules` 730 s, `rules_map` 1,430 s) < the
panel's wait (`RULES_WAIT_MAX_MS`). Gate: `test/unit/publication_host_timeout_nesting.test.ts`.
`apply_rules` therefore answers `running` after a bounded wait and the panel follows the row's
`rules_apply` (`WC-2026-12-23-publication-host-apply-rules-running`); `rollback_api` does the same on
`rollback` (`WC-2026-12-23-publication-host-rollback-running`; both are `host_rounds.ts`, keyed by
kind, host and pairing, and Bun's own idle limit is off on the agent transport, so the table above
is the only deadline). A refusal names
an instance only when the entry is exactly `<instance>.json` (RCY-264): any other name is counted
`invalid` and never recorded, the owner is judged before the size, and refusals of undeclared names
are capped (`UNDECLARED_REFUSALS_CAP`) whatever the entry's type — a planted link, dir or FIFO is
undeclared first, never an uncapped foreign (RCZ-170) — so `result.json` stays bounded whatever a
sibling plants. A render nginx's configtest refused records the RESTORED set as `contributions`
(the previous result's), never the refused one (RCZ-051): an agent's status reports its hash loaded
only when nginx loaded it, so the engine re-pushes.
The oneshot has kernel and privilege hardening but NO filesystem write fence (RCY-105): its
`nginx -t` opens every log of the host's whole configuration — every instance's `web.log_dirs`
and vhosts no declaration names — and its body is host-wide, so no fence derived from
declarations is right for all of them (`render/host_map_unit.ts`; gate
`tests/host_map_unit_sandbox.test.ts`, which DERIVES the worst case by driving `runTxn` on every
path with each spawn charged its own kill bound — an `is-active` `ACTIVE_CHECK_TIMEOUT_MS`, 5 s,
RCZ-294). `rules.apply` runs the same transaction in root's oneshot (`rules/rules_apply_main.ts`,
which holds `webRestart`): a server the reload killed gets the previous include back, a configtest
and a restart, and the pending marker goes once it is up (RDA-411). The marker is KEPT, and the
answer says `reload_pending`, only when the reload command itself failed. The agent's in-process
transaction (test runs only) has no restart, so there a killed server keeps the marker (RCZ-198). The
renderer's spawns are a closed set (`src/exec.ts` `rendererExec`: `nginx -t`, `systemctl reload
nginx.service`, `systemctl is-active nginx.service`, `systemctl restart nginx.service`). After a
reload that returned 0 the unit is watched for the provisioner's window (`txn.ts`
`RELOAD_ACTIVE_POLL`, 20 × 250 ms); found down (an AVC or a bad module kills the master at the
reload, after a configtest that passed as unconfined root), the map is ROLLED BACK: the last
loaded file restored (or a first one removed), configtest, `restart`, confirmed active, outcome
`reload_failed` with the PREVIOUS contributions recorded as loaded; the rendered bindings and the
seed's sweep are not committed. The panel row carries the map as `nginx_map` AND as the check
`nginx_map` (`host_status.ts` `nginxMapCheck`: red for `agent_outdated`, a recorded refusal,
`none`, `drift`; ok for this instance's hash loaded or `unmanaged`).
Residual (stated): the map is keyed on `$uri` across every server block, so a paired engine of
one instance can weaken another site's SVG treatment for URIs under its own declared envelope
prefix. With `web.nginx_map: none` (the default) the agent reports `{managed: false}` and the
engine skips the map step; the operator places the map by hand.

### 9.8 SELinux

On EL with SELinux enforcing or permissive, `provision apply` registers the instance's file
contexts in ONE `semanage import` transaction (and unregisters a v2 port label (`http_port_t`) an
earlier apply recorded: v2 has no port since RCZ-049), relabels
with `restorecon`, and requires a following `restorecon -n` to report nothing pending — all
before any configtest or unit restart. The table is
`publication/host_agent/src/provision/selinux.ts` `selinuxRules`: label only what `httpd_t`
must reach, as narrowly as the access needs (search-only `-f d` rules on the directories httpd
traverses, `httpd_sys_content_t` on the v1 tree, `httpd_config_t` on the rules and the host
map, `httpd_log_t`/`httpd_sys_rw_content_t` for the v1 pool's log and temporary files (the
site's web logs under `/var/log/{httpd,nginx}/<domain>` are `httpd_log_t` by the policy's own rules),
`usr_t`/`bin_t` for the agent code and Bun; and on the v2 tree, under EVERY layout,
`dedalo_publication_v2_t` (below; owner decision 2026-10-09: one v2 type on every EL layout) —
systemd (`init_t`) reads the agent's `current`/`scratch` links there and httpd reads nothing; what the
agent creates there inherits the type). The tree is `<host_base>/api_v2/<instance>` since 2026-12-23
(§3); `v2.env` is under /etc and has no rule of ours. Before, both were in the state root, whose types
systemd may not read (`user_home_t`: measured, RHEL 9.8, found by the EL drill's first v2 push; `var_t`
under /srv: sesearch), which is why the module was written. In the new place systemd reads the default
type as well (measured by the EL drill, RHEL 9.8 and 10.3); the module stays for the other half, httpd
reading nothing there. Its body is unchanged.
The home layout's tree was first typed `data_home_t` — the one policy type, before the module,
that `init_t` reads (as a `gnome_home_type`, with write) and `httpd_t` reads only under
`httpd_read_user_content` (a `user_home_type`). The module's type keeps every constraint that
drove it and narrows both: `init_t` read-only, `httpd_t` nothing under any boolean, `fapolicyd_t`
reads it like any `file_type`, the v2 service and the agent are unconfined. Under /home the local
rule beats the policy's generic home-directory entries (a longer stem; matchpathcon, restorecon
and `semodule -B` keep it — measured RHEL 9.8), the home itself and its ancestors keep their
types (`home_root_t` by row H, `user_home_t` below it, both searchable by `init_t` through
`file_type:dir`), and the site user's login is untouched (the EL drill's `home-login-and-logs`).
An install `data_home_t` still types is re-typed IN PLACE by the next apply: a local rule on one of
our specs whose type is the one this instance's own `selinux.state` recorded there is ours, so the
import carries `-d` of the old type then `-a` of the new (one transaction, measured RHEL 9.8) and
the relabel follows; any other rule of another type on our spec stays the operator's, refused.
`data_home_t` is RETIRED (`selinux.ts` `RETIRED_SELINUX_TYPES`): admitted in a `-d` line only,
never registered again. The only rules on paths the provisioner did not
create are the exact `-f d` rule on the site home (one inode) and the consented shared media root
(below). No rule ever gives
`S/publication_api/v2` or `S/audit` an httpd-readable type. Booleans (`SELINUX_BOOLEANS`) are
init decisions only, host-wide, never `--yes`, the narrowest first; `httpd_graceful_shutdown`
is read, never written. A SHARED media root (a directory the provisioner did not create) is
labelled `httpd_sys_content_t` only on the declaration's consent field `media.selinux_label: true`
(shared mode only; init writes it on a `selinux.media_access=act` answer; removing it
unregisters the rule on the next apply), and only on a local or seclabel filesystem — a network
mount gets the fstab `context=` option or a `httpd_use_*` boolean instead. A root whose type is in
`HTTPD_READABLE_TYPES` is right as it is; one in neither that list nor `HTTPD_UNREADABLE_TYPES` is said to
be unknown, and leaving it alone is the recommended answer (RDA-1631). Never `setenforce`.

**The provisioner's policy module** (owner decisions 2026-10-09). No policy type fits a v2 tree
(systemd must read it, httpd must not), so the provisioner ships ONE module,
`dedalo_publication_host` (`publication/host_agent/src/provision/selinux_module.ts`), as CIL —
no compiler: libsemanage builds CIL on EL 9 and 10 (measured `semodule -i` of a `.cil`, RHEL 9.8
and 10.2). It defines ONE file type, `dedalo_publication_v2_t` (the reference policy's
`files_type()` attributes: `file_type`, `non_security_file_type`, `non_auth_file_type`), and
grants `init_t` read-only access to it (`dir` getattr open read search, `file` getattr open
read, `lnk_file` getattr read: `EnvironmentFile=`, `WorkingDirectory=`, `AssertPathIsDirectory=`).
No rule gives `httpd_t` anything on that tree (the policy's own `httpd_t file_type:dir { getattr
open search }` lets it traverse, never read a file — the EL drill's control). **Owner ruling
2026-12-17 (Q6, RCZ-049):** a SECOND file type, `dedalo_publication_v2_run_t`, on each instance's
v2 socket tree (`selinux.ts` row Y, `/run/dedalo_publication_v2/<instance>(/.*)?`, an fcontext of the
instance's own import; the shared base stays the policy's): systemd labels each `RuntimeDirectory=`
it creates from it and v2's socket inherits its directory's type. The module grants `init_t` create,
chown and removal there (`dir` getattr open read search create write add_name remove_name rmdir
setattr, `sock_file` getattr unlink) and `httpd_t` exactly the way to v2 (`dir` getattr open
search, `sock_file` getattr write) plus `allow httpd_t unconfined_service_t:unix_stream_socket
connectto` — httpd may connect to a stream socket of any unconfined service, but only through a
socket file it may write, and this type is the only one the module lets it write. No domain (the v2 service and the agent run `unconfined_service_t`: `init_t` executing
`bin_t` transitions there, and it is a `files_unconfined_type`), no boolean. It is needed exactly
when the layout's S9 table names its type (`selinux.ts` `moduleNeeded`: every layout) and is
host-wide: one source, `<host_base>/dedalo_publication_host.cil` (root `0644`,
stamped `; dedalo-provision: _host selinux_module <sha>`), shared by every instance that needs it.
`provision apply` writes the source when it differs and runs `semodule -X 400 -i` when the
installed module is absent or an older one of ours — BEFORE the `semanage import` that names the
type (libsemanage refuses an fcontext of an undefined type, measured), the relabel and every unit
start — then extracts it again (`semodule -X 400 -E`, which gives a CIL module back byte for
byte, measured) and holds it equal to the rendered source. A module of that name that is not
ours — at another priority, in another language, disabled, or whose extracted text is not one of
our stamped, unedited sources — is refused, never replaced; so is a source file that is not ours.
When neither this layout nor any sibling declaration needs it (siblings observed), ours is
removed with `semodule -X 400 -r` AFTER the import whose `-d` lines unregistered our last rule
naming the type (semodule refuses a removal while one does, measured), and its source with it;
unobserved siblings decide nothing (`provision check` says so). Since every layout needs it, a plan
for a declared instance never retires it: the retirement half (`plan.ts` `selinuxModulePlan`,
`needed` false) is the law for a host with no declaration needing it, which no door reaches yet
(no instance-removal command exists). init states it as
`selinux.v2_policy` (a *will change* item without an action of its own: `provision.apply` does
it; right once ours is installed and current, blocked by a foreign one).

### 9.9 systemd profile

ONE profile: `SYSTEMD_FLOOR` = 249 (`layout.ts`; `SocketBindDeny=any`, a second fence, below;
`LoadCredential=` delivers the token, `ProtectProc=` hides other processes). Every supported OS ships more (Debian 12 and EL 9 252,
Ubuntu 24.04 255, Debian 13 and EL 10 257, Ubuntu 26.04 259). There is no declaration field: below the floor
`host.systemd` blocks init and `plan` refuses. Every rendered directive form is dated in
`publication/host_agent/src/provision/render/systemd_floors.ts`; `checkDirectives` throws on an
undated form or one newer than the floor, so a renderer can never emit hardening a supported
host's systemd would silently skip. `ProtectHome=` is a host-wide fact: `read-only` on every agent unit
when any declaration on the host is home-bound, a fact of the declarations, not of which one was applied last.

**`SocketBindDeny=` is not enforced everywhere.** It needs a systemd built with its BPF framework
(`+BPF_FRAMEWORK` in `systemctl --version`). Measured 2026-12-25: Debian 13 and Ubuntu 26.04 refuse the
bind; RHEL 9 (252) and Ubuntu 24.04 (255) are built without it, accept the line and do nothing with it.
So no property rests on it. What keeps v2 off the network on every host is that the server is only told
a socket path (`UNIX_SOCKET`, set by env(1) in `ExecStart=`), the web server proxies to that socket, and
the agent asks its health there and proves who answered (§3). On those two hosts, code running as v2 or
as the agent that tried to bind a port of its own could.

### 9.10 The Bun hash table and its signature

`.bun-sha256` (repo root): `# bun-v<pin>`, `# signed-by: <release-key primary fingerprint>`, one
`<sha256>  <asset>.zip` line per `BUN_ASSETS` entry. `scripts/ci/bun_pin_hashes.ts` (run by
whoever bumps `.bun-version`) takes the hashes ONLY from the payload of Bun's clearsigned
`SHASUMS256.txt.asc`, verified with `gpgv` against the pinned fingerprint
(`BUN_RELEASE_KEY_FINGERPRINT`); the signed file is committed under `ci/bun/` and CI re-verifies
it (the CI image carries `gpgv`). install.sh and init check the archive against the table
before running it. Residual: the signed payload names no version; the download URL and the
post-verify `bun --version` bind it to the pin.

### 9.11 Verification

Package gates (`publication/host_agent/tests/init_*.test.ts`, `provision_*.test.ts`), the root
gates (`test/unit/publication_host_init_pair_native.test.ts` — B5 against the real pairing
command; `test/unit/publication_host_operator_doc.test.ts` — the operator page held to the
code; `test/unit/publication_host_init_v2_env_native.test.ts` — a rendered `v2.env` boots v2's
own config), and two drills, both local-only (no hosted runner can give either: CI jobs run
inside the CI image's container, with no privileged sibling and no SELinux kernel):

- **Debian** (`bun run test:pubhost:init`, `scripts/publication_host_init_drill.ts`): a
  disposable privileged container with systemd as PID 1, built on the CI image's Debian with
  apache2, nginx, php-fpm and polkitd; `install.sh` and the CLI as children only. Legs: fresh
  converge through a local https mirror, an all-right re-run, an injected configtest failure
  rolled back, `kill -9` mid-item then `--resume`, the second-variant pre-created API files, the
  nginx host map through a mock engine, the hand-map migration, a mixed-version map leg, and
  `agent-root-grant` (both families): the agent's ONE door to root — no sudoers file of the
  provisioner's, `NoNewPrivileges=yes` on each agent unit, `sudo -n <WEB_CONFIGTEST_BIN> -t` refused
  to each agent user, polkit refusing it a reload of the web unit and the start of a sibling's rules
  oneshot, and a `rules.apply` over the running nginx instance's socket applied and reloaded by
  `dedalo-pubhost-rules-<instance>.service`, proved by root's `result.json` and that unit's journal.
  `--in-place` runs the same legs AS ROOT ON a disposable Debian or Ubuntu VM instead (same
  `/etc/dedalo_init_drill_host` refusal as EL): systemd PID 1 from boot, a real `/`, and a
  kernel that ENFORCES AppArmor, which the container never does; its in-place-only leg
  `no-apparmor-denial` finds no `apparmor="DENIED"` line in the journal (or audit log) since the
  start and records which of the layout's processes are confined. `--capture` keeps that host's
  discovery outputs too. Green on Ubuntu 24.04.5 (aarch64, kernel 6.8, systemd 255, polkit 124),
  2026-10-09, 11/11 legs. Measured there: no profile confines apache2, nginx, php-fpm, polkitd,
  sudo or Bun (24.04 ships none; only rsyslogd of what runs is enforced), so the layout needs no
  `/etc/apparmor.d/local/` override; `kernel.apparmor_restrict_unprivileged_userns=1` touches
  nothing (systemd, as PID 1, builds every unit's namespaces); a stopped, disabled `apache2` stays
  listed `loaded inactive` beside a running nginx — observe proposes and reads the server that
  RUNS, and a `host.web` answer for the other one is observed again (`run.ts observedDraft`);
  `fs.protected_regular=2` (Ubuntu's default) refuses even root an `O_CREAT` open of an agent's
  existing contribution in the sticky `contrib/` — the agent's own write is a temp file renamed
  over it (`rules/map.ts`), and root only reads and unlinks there. Green on Ubuntu 26.04.1
  (aarch64, kernel 7.0, systemd 259, polkit 127, PHP 8.5), 2026-10-09, 12/12 legs, first run
  of the 11 with no fix. Measured there: `/usr/bin/sudo` and `/usr/sbin/visudo` are sudo-rs
  0.2.13 (`/usr/lib/cargo/bin/`; no `/etc/sudoers-rs`); (before SEC7-042/044, which retired the
  agent's sudo grant) sudo-rs's `visudo -cf` and `visudo -c`
  accept the rendered `Cmnd_Alias` + `NOPASSWD:` rule, check every `@includedir` file, and refuse a
  broken or duplicate one; the grant admits exactly `<bin> -t` from the agent's unit
  (`NoNewPrivileges=no`). `apache2.service` is sandboxed (`ProtectHome=read-only`,
  `ProtectSystem=full`, `InaccessiblePaths=/boot /root -/etc/sudoers -/etc/sudoers.d …`,
  `PrivateTmp=yes`, `Type=notify`, `ReadWritePaths=/var/log/apache2 …`): the sites' logs in
  `/var/log/apache2/<domain>` and the read-only home serve, reload and configtest cleanly — the
  same sandbox the container capture holds. Installing apache2, nginx and php8.5-fpm adds no
  AppArmor profile; of what runs only chronyd and rsyslogd are enforced, none of the layout's
  processes is confined, no `DENIED` line. The TWO-MACHINE path (no drill script: a docs-built
  work system made its own dev-channel code server, a release-built panel kit, `install.sh --kit`,
  CLI and panel pairing, token-rotation teardown, first use on v2-only and v1+v2) is green there
  too, 2026-10-09, with no fix: ufw's docs rule, sudo-rs on both sides, the agent's configtest
  grant from its unit during concurrent `rules.apply` on two instances under request load (no
  failed request across the reload), v1 on PHP 8.5 (clean under `error_reporting=-1` on the
  exercised paths), no fapolicyd item rendered. With `mariadb-server` installed, `mariadbd` IS
  enforced (Ubuntu ships its profile), and v1/v2 over its unix socket raise no `DENIED` line.
- **OWED (Phase D): the EL drill of the v2 socket (owner ruling 2026-12-17, Q5/Q6, RCZ-049).**
  Nothing here is measured yet: that systemd labels the runtime directories
  `dedalo_publication_v2_run_t` from the fcontext, that the module's `init_t` and `httpd_t` rules
  are complete (an empty AVC search with Apache and nginx proxying a pushed release over the
  socket, enforcing), that the web account's `_v2sock` membership reaches workers on a reload, and
  that no other account connects. Until a recorded EL run proves it, the Q6 rules are the design,
  not a measurement — an AVC there is a rule the module lacks, never a reason to widen httpd.
- **EL** (`bun run test:pubhost:init:el`, same script, `--family el --in-place`) on a
  disposable RHEL/Rocky/Alma 9 or 10 VM with SELinux enforcing, refusing any host without
  `/etc/dedalo_init_drill_host`. It proves the `<If>` handler (a `.php` and a `.phtml` probe
  answer as `v1.user` under `fpm-fcgi`) under the EL 9 and EL 10 `php.conf` and under Remi's
  mod_php, the relabelled home's sshd login, the site's logs outside the home, the home layout's v2
  tree `dedalo_publication_v2_t` (recorded as `home_v2_type`), the migration of a home-layout
  install typed `data_home_t` (`home-v2-migration`: re-typed by init's re-run, tree relabelled, a
  second re-run changes nothing, v2 restarts and answers, no AVC), a network media mount with the
  `context=` option, fapolicyd, a SYSTEM-layout v2-only site (`system-layout-v2`: the policy module of
  §9.8 installed and extracted equal to its source, the v2 tree `dedalo_publication_v2_t`, a pushed
  release started by systemd and answering, sesearch granting `init_t` and not `httpd_t`, and the
  control — one world-readable file served as `httpd_sys_content_t`, denied to httpd once it carries
  `dedalo_publication_v2_t`; it also records `system_default_readable`, whether `init_t` may read
  the default type beside the v2 tree: yes on both since the tree is under /var/lib), an empty AVC search (that control's one denial aside, and no other:
  v2 is proxied over a unix socket, so no network boolean is measured and no `name_connect` is
  excused), `systemd-analyze verify` with no warning naming a rendered unit, and, LAST, `uninstall`
  (§9.18, through the kept install.sh and its question: the first instance, and one whose audit
  timer's name passes 64 characters; exit 0, no unit file, timer or dangling link of theirs left, no
  AVC). The drill takes the sockets, links and units it uses from the package's own layout
  (`declarationFacts`), and `test/unit/publication_host_init_drill_layout.test.ts` holds them, its
  minimal v2 release and its list of booleans to what the renderers print: until 2026-12-25 it asked
  v2 on a TCP port the server had left. Its `--record` writes the EL
  drill record (`el_drill_record.json` under `engineering/`: ONE inputs digest, one entry per EL
  major, each its own run — commit, time, legs, measured types and floors — so recording one
  major never rewrites another's measurements). A host entry also proves its bytes, not its
  commit: `legs_inputs` (sha256 of the drill script and of every file a leg declares it proves,
  `Leg.inputs`), `legs_digest` over them, `sha` = the BASE HEAD only, and `tree_dirty` (those files
  differed from HEAD at the run); the root ratchet `test/unit/publication_host_el_drill_record.test.ts`
  then turns any change to an EL-relevant input (`EL_DRILL_INPUTS`, `src/provision/selinux.ts`;
  since 2026-11-25 it includes `src/provision/init/parse/redirect.ts`, which `parse/apache.ts`
  imports for the redirect-only classification of §9.17) or to a leg input red until the drill runs again, and names each supported major not yet recorded
  (`PENDING_EL_HOSTS`, shrink-only). `--capture <dir>` keeps the raw discovery outputs (the argv
  init's exec door runs) for the typed EL fixtures. Recorded: RHEL 9.8 and RHEL 10.2 (aarch64, enforcing), 2026-10-09.
  **fapolicyd** (default rules, measured RHEL 9.8): root may execute an untrusted Bun, but that
  Bun may not read the TypeScript it runs (libmagic types it `text/x-java`, a language type), and
  an unprivileged account may not run it at all. `install.sh` probes the read before the
  hand-over (`fapolicyd_gate`) and writes the staged Bun's own every-file rule — root must read the
  installer's code before any unit exists. That file is for ONE run (C8 campaign 2026-11-30, S4
  F2/F7): init withdraws it as the run ends, however it ends (converged, refused, failed, Ctrl-C;
  a dry run without the instance lock takes it, without waiting, for that alone, and leaves the
  file to a run that holds it). The `--questions` census is the exception: it creates, changes and
  removes NOTHING — no withdrawal, so no instance lock (C9 follow-up: the lock created
  `<INIT_BASE>/<instance>/init.lock`, which install.sh, removing only what it made, left behind);
  install.sh puts the file back as it was (`questions_undo`). `bun.install` rewrites the same file BEFORE
  its first exec (`init/bun_admit.ts`, S4 F1: fapolicyd's 90-deny-execute denied the extracted Bun
  and the installed one, exit 127, blamed on glibc): the extract directory joins the closed
  runtimes, `dirname(bun_bin)` is EXECUTE-ONLY (`FapolicydRules.executeOnly`: root's alone up to
  `/`, holding only Bun — the instance file's two laws), and fapolicyd RELOADS the rules, the outcome
  probed (`try-restart` only as the fallback, when the load fails or its effect never shows); a 126/127 under it names fapolicyd and the file. From there NOTHING is trusted file by file (C7
  campaign 2026-11-30, S4). Where fapolicyd is INSTALLED (`FAPOLICYD_CLI` a real file — `derive()`'s
  `DeriveHost.fapolicyd`, passed by `cli.ts` and init's draft; running or not) the layout carries
  `fapolicyd`: ONE RULE FILE, `/etc/fapolicyd/rules.d/40-dedalo-pubhost-<instance>.rules`, and the
  env key `FAPOLICYD_RULES_FILE`. **The set is derived, never named**
  (`src/provision/fapolicyd_instance.ts`, rendered by the one renderer `fapolicyd_rules.ts`):
  `allow perm=execute all : dir=<dirname(bun_bin)>/`; `allow perm=open dir=<that>/ : dir=<tree>/`
  for EVERY tree of Dédalo's that Bun reads (`instanceTrees`: `<agent_dir>`, `<state_root>`,
  `<config_base>/<instance>`, `<INIT_BASE>/<instance>`, `<host_base>` — the v2 releases are in it)
  and `: path=<config_base>/<instance>.json` (the declaration alone: its directory holds every
  instance's); an execute line for root's audit-rotator copy `<host_base>/audit_rotator/<instance>/`
  (RCY-100: the root rotation runs that directory's own Bun) and the same open lines; on nginx
  `conf_d` an execute line for root's host-map renderer directory and the same open lines; with v1 served, `allow perm=open all : dir=<…>/v1/releases/` and
  `: dir=<…>/v1/shared/` (PHP, and the config a release requires: php-fpm, `php -l`, the web
  server — every program may OPEN them; what that gives and why it is not narrowed by `exe=` is
  stated at `fapolicyd_rules.ts openTrees`: an interpreter that opens a script there runs it, no
  line gives `perm=execute`). **The trees are a census, not a list kept by hand** (review
  febefad040 F2): with the per-file trust retired this file is all that admits the installed
  Bun, which also runs `provision init` on a re-run, and 70-trusted-lang denies every program an
  untrusted language file wherever it lies — a re-run died hashing the PHP sample init keeps
  (`<INIT_BASE>/<instance>/kept/`). `tests/init_run.test.ts` records every path whose content
  init opens under the installed Bun in every case of the file, plus `apply.ts
  observedContentPaths`, and `runtimeOpenClass` holds each to: named by the rule, another
  instance's declaration, or the host's own (`HOST_OWN_READS`). `deploy/install.sh
  installed_bun_gate`: a re-run whose installed Bun is denied loads the instance's file when it
  is there (written, never loaded: init, which records the load, could not start) and otherwise
  sends the operator to the kit — never the every-file rule. And `allow perm=open all :
  path=<the instance's polkit rule>` (polkitd reads it
  as JavaScript; with `allow_filesystem_mark = 1` fapolicyd checks the sandboxed `polkit.service`,
  and a rule it may not open failed to load: every reload the agent asked for answered "Interactive
  authentication required" — measured, RHEL 10.2, 2026-10-09). BY DIRECTORY: a release installed
  tomorrow is covered by the file written today, so a push adds nothing and asks root for nothing.
  **Why not trust entries** (the design this replaced: `trust.d/dedalo_<instance>`, one `<path>
  <size> <sha256>` line per file of bun_bin, agent_dir and each API's current and previous
  release, rewritten by a root oneshot the agent started at every install and rollback): ONE v2
  release is 40 713 files with its `node_modules`; fapolicyd's trust database (LMDB, `db_max_size`
  auto = 15 MiB) answered `MDB_MAP_FULL … Cannot update trust database! … Previous trust database
  preserved`, so the first push of a fresh RHEL 10.2 host was refused `trust_failed` — and the
  record blamed a 20 s timeout (measured, C7 S4). The trade, stated: a trust entry carries a hash
  (`integrity = sha256` denies a file changed after it was trusted), a directory rule does not;
  the releases are written by the agent's account alone, the account that asked root to trust
  them, so the hash never held against it. **The name is the precedence**: fagenrules concatenates
  rules.d in version order and the first match decides; `40-dedalo-…` is read after `40-bad-elf`
  and before `41-shared-obj` (untrusted shared library: denied for every subject — a native
  module of a release or of the installer needs our allow first; measured, C7 S4, the work
  system's bootstrap), `42/43` (ELF), `70-trusted-lang` and `90-deny-execute`. **The runtime
  directory is judged, never assumed** (`judgeRuntimeDir`): the execute line lets every account
  run any program under it, so it and every directory above it is a real directory, root's,
  closed to group and others — read from the plan's own observed facts (`plan.ts runtimeLstat`).
  **And it holds the Bun alone** (review febefad040 F5, `runtimeStrangers`): the line names the
  directory whole, so a `bun_bin` declared in a shared program directory (`/usr/local/bin/bun`:
  root's alone, and full of other programs) gets NO rule — the plan refuses naming the strangers
  and where Bun belongs (`/opt/dedalo/bun/<version>/`). `bunx` and init's own temp of the binary
  are Bun's; root's host-map renderer directory is the plan's own and is not judged so
  (`HostState.fapolicyd.bunDirEntries`, listed by `observeHost`).
  **One writer**: `provision apply` — the plan writes on drift (`write`, label `fapolicyd_rules`,
  root 0644; a file of that name whose first line is not `# dedalo-fapolicyd-rules:
  pubhost-<instance>` is the operator's: refused, never rewritten) and, with the daemon running,
  the tail op `fapolicyd-rules-load` (`fagenrules --load`) BEFORE every start and restart, then
  `restart polkit` (it has no reload, and it loaded its rules file the moment the fs phase wrote
  it, before fapolicyd read ours). A failed load fails the apply with fagenrules' own first line
  (`apply.ts fapolicydFailure`). **The load is owed until it happened** (review febefad040 F1):
  apply writes `<config_base>/<instance>/fapolicyd_rules.loaded` — the sha256 of the rule file's
  bytes — only AFTER `fagenrules --load` exited 0, and the plan asks for the load (and the polkit
  restart) whenever a running daemon's record is not the digest of the file as rendered. So a
  file written by a run that died before its tail, or whose load failed, is loaded by the next
  run though its bytes are already right. A daemon that was stopped when the file was written
  compiles rules.d itself when it starts; the first run that finds it running loads once more and
  records it. **Owner**: root, group root OR fapolicyd's own group (the group
  its package gives the files under `/etc/fapolicyd`), mode 0644, is right — a file regrouped
  `root:fapolicyd` is not drift (measured, C7 S4: the first re-run after a push asked "Apply these
  2 changes?" to chown it back). **The agent passes nothing and starts nothing**
  (`src/releases/fapolicyd.ts`): on a fapolicyd host it PROVES the rule before a release runs — it
  opens one language file of the committed release (install: before the lint and the scratch
  boot; a reused release and a rollback: before the swap). EPERM on a file it owns is the
  allowlist, so the refusal is `fapolicyd_denied` (422, `fapolicyd: {rules_file, denied, errno}`),
  naming fapolicyd, the file, the errno and the rule file, with the previous release serving.
  `GET /v1/status` carries `fapolicyd: {rules_file}` (null without fapolicyd). **Retired, removed
  on upgrade**: a provision record that names the trust oneshot's unit (`trust_unit`) and the
  trust file (`fapolicyd_trust`) retires both (`retire.ts RETIRABLE_KINDS`: only a file stamped by
  this provisioner for THIS instance and that kind, unedited — anything else is refused and
  stays), systemd is told (`daemon-reload`), the oneshot's record
  `<config_base>/<instance>/fapolicyd_trust.json` goes, and a running daemon forgets the lines
  (`fapolicyd-update`, AFTER the rule load). fapolicyd uninstalled, the rule file is retired
  (kind `fapolicyd_rules`, ours by its first line). init's `host.fapolicyd` is right with nothing
  to run by hand; neither fapolicyd's `trust` backends nor its `integrity` mode decide anything
  for Dédalo any more, so the two items that judged them are gone (a question whose answer
  changes nothing); `host.fapolicyd_mounts` is right when `allow_filesystem_mark` is
  `0` (fapolicyd's default: it marks MOUNTS, so it never sees what a process in its own mount
  namespace opens — every unit here has one (ProtectSystem=, ProtectHome=, PrivateTmp=)) and an
  optional host-wide decision when it is `1` (the sandboxed web server is then checked, and
  denied the untrusted `.js` it serves). fapolicyd gates programs, shared libraries and
  `%languages` files only: a file libmagic types `text/plain` is never gated (measured). A start
  fapolicyd denies makes Bun fall back to `bun run`, whose `/tmp/bun-node-<build>` links systemd
  may not unlink from the unit's PrivateTmp (one AVC per denied start, measured); the v2 units
  run `bun src/index.ts` (a plain `bun run <file>` made those links at EVERY start, so every v2
  stop cost an AVC). The EL drill's fapolicyd leg must be re-recorded for this design (the EL
  record ratchet is red until it is: `EL_DRILL_INPUTS`).

### 9.12 The sealed pairing package (two machines)

At the end of a two-machine install (a `tls` listener, not `--no-pair`) B5 is the item
`pair.package`: init reads the engine fragment, the agent's `SERVICE_TOKEN` and the engine TLS
bundle as root and seals them into ONE file, `<INIT_BASE>/<instance>/<pair name>.pairing`
(root 0600), under a one-time passphrase. The passphrase is shown ONCE on the terminal through
the prompter (`Prompter.showOnce`) — never through the report output, the journal (which
records the item's name, path and outcome only), argv or a log; without an interactive terminal
the item stays open (optional) and the loose-file instructions are printed instead. A later
run reports the package as written (the journal); `--decide pair.package=again` writes a new
one with a new passphrase. One machine (unix listener) pairs directly and writes no package.

On the work host, as the engine user: `dedalo:pair-publication-host add <name> --package
<file>` (the file 0600, owned by the engine user; the passphrase asked on the terminal with no
echo, or one line on `--passphrase-stdin`). The package is opened in memory and its three parts
take EXACTLY the loose-file path — fragment grammar, address policy, token resolution, the
bundle rule (none on a socket, required on mTLS, never a second one named by the fragment),
the fingerprint check, the registry slot, the live proof, the locked commit
(`src/core/publication_host/pair_flow.ts` `pairWith`, which the panel's upload calls too,
§9.14). `--package` excludes `--fragment`, `--bundle`,
`--token-file` and `--token-stdin`. The decrypted secrets reach disk only through the existing
staging and commit.

**Format v1** — ONE implementation, `publication/host_agent/src/provision/pairing_package.ts`
(node:crypto only; written by init, imported by the pairing CLI and — `openPairingPackageAsync`,
the KDF off the event loop, the same checks — by the panel's upload):

| offset | bytes | field |
| --- | --- | --- |
| 0 | 8 | magic `DDPHPAIR` |
| 8 | 1 | version `1` |
| 9 | 1 | KDF `1` = scrypt |
| 10 | 1 | log2 N = `17` |
| 11 | 1 | r = `8` |
| 12 | 1 | p = `1` |
| 13 | 16 | salt |
| 29 | 12 | AES-256-GCM nonce |
| 41 | … | ciphertext |
| end − 16 | 16 | GCM tag |

The key is scrypt(passphrase, salt, 32 bytes, N = 2^17, r = 8, p = 1). The 41-byte header is
the GCM additional data, so no header byte can change unnoticed. Before the KDF runs the reader
refuses another magic, another version, any KDF or parameter other than exactly those (a file
never chooses its own work factor), a file shorter than header + tag or larger than 1 MiB, and a
passphrase outside its shape. A wrong passphrase and an altered file are ONE refusal (`auth`):
GCM cannot tell them apart. The plaintext is JSON with exactly the keys `format`
(`dedalo-publication-host-pairing`), `version` (`1`), `fragment`, `token`, `bundle` (non-empty
strings under per-part caps); any other key set is refused (`parts`). The passphrase is 24
characters of Crockford's base 32 (120 bits from `randomBytes`), shown as six groups of four;
input drops spaces and dashes, is upper-cased and reads O as 0 and I/L as 1. Gates:
`publication/host_agent/tests/pairing_package.test.ts` (format), `tests/init_run.test.ts` (the
passphrase on the terminal only, the file 0600, the re-run), and
`test/unit/publication_host_pair_cli_native.test.ts` (`--package` end to end against a mock
agent: a wrong passphrase, an altered byte, a non-matching token, a socket fragment and a 0644
package refused before any connection).

**After the pairing.** The package is a sealed copy of the agent's token and the engine TLS key:
it is not kept once used. Init reads the agent's audit trail as root: an entry after the
journal's `done` of `pair.package` (any action but the automatic `release.auto_rollback`) is a
command the work host sent with those credentials (the agent audits only authenticated
requests; the pairing's live proof is read-only and unaudited, the first rules apply after it
is not), so every later run and `--dry-run` turns `pair.package` into the decision **stale →
remove** (`remove` by default, `keep` skips; `--yes` never answers it, `--decide
pair.package=remove` does, and asks for it before any proof too). The action
`pair_package_remove` removes only init's own file — a regular root 0600 file whose header is
the format's (`packageHeaderProblem`); anything else is refused by name and left — renamed to
init's temp name, then removed (journaled; `--resume` finishes the temp). A package gone is
reported right. Gates: `publication/host_agent/tests/init_pair.test.ts`
(`engineContactSince`, `writtenPackageItem`), `tests/init_run.test.ts` (stale, decided,
removed, refused for another mode or format).

### 9.13 The kit (two machines)

`bun run hostagent:pack -- --draft <draft.json> [--out <file>]` (`scripts/publication_host_pack.ts`,
on the WORK host) builds ONE deterministic archive — the release bundle's writer
(`src/core/publication_host/bundle_writer.ts`: gzip with a fixed header around ustar, mtime 0,
uid/gid 0, normalized modes, tree order), so the same checkout and draft give the same bytes and
the same sha256, which it prints. Layout:

| path | content |
| --- | --- |
| `MANIFEST` | `# dedalo publication-host kit 1`, then `<sha256>  <path>` for every other file, byte order of the path |
| `draft.json` | the draft, byte for byte, after the agent's OWN `parseDraft` accepted it (a child Bun in the scratch copy: the kit's code and its own zod judge it) |
| `install.sh` | `publication/host_agent/deploy/install.sh` |
| `source/…` | the `SOURCE_MANIFEST` layout: `.bun-version`, `.bun-sha256`, `publication/host_agent/**` (the checkout's files git tracks or would add — never what `.gitignore` names — minus `tests/`, `.env.test`, `deploy/examples/`), the v2 `.env.example`, and the v1 sample ONLY when the draft serves v1 (`SOURCE_MANIFEST` marks it `optional`; a v1 instance whose source lacks it is the blocking `api_config.v1_config`) |

`node_modules` comes from a scratch copy of those files and `bun install --frozen-lockfile
--production --linker hoisted --ignore-scripts` there (the release bundles' argv) — never the
developer's tree; the only network access, and on the work host. Refused (exit 3): a draft
`parseDraft` refuses; a node_modules symlink, special file or development dependency; a path
outside the kit grammar (`KIT_PATH_PATTERN`, no `.`/`..` segment); a credential-shaped name
(`.env*` but `.env.example`, `*.pem`, `*.key`, `id_*`, `SERVICE_TOKEN`, `credentials`, any
`server_config_api*` copy) or a PEM private-key block — a kit carries no secret (D6). The policy
is `secret_policy.ts`, the SAME one the API bundles apply (§3, *No secret ever ships*).

`install.sh <instance> --kit <file> [--kit-sha256 <sha256>]` (exclusive with `--source`, `--draft`
and `--source-digest`) copies the kit into the root 0700 stage and hashes THAT copy before any
tar reads it: it must equal `--kit-sha256`, or the operator confirms it on a terminal (no
terminal and no `--kit-sha256`: refused). The kit sha256 is the trust anchor — it replaces the
source-digest consent — so the system tar (needed only here; release bundles never use one) reads
an archive the work host built. Defence in depth before extraction: `kit_names_ok` (every
`tar -tzf` name in the grammar, at most `KIT_MAX_ENTRIES`) and `kit_types_ok` (every
`tar -tvzf` member a file or a directory); extraction with `--no-same-owner
--no-same-permissions`; then `verify_kit`: regular files and directories only, the file set
EXACTLY the MANIFEST's (an extra, a missing file, a repeated line refused), every sha256 equal,
the draft, `install.sh` and `source/` present. Only then is `source/` the staged source and
`draft.json` the staged draft, and the run continues as a source run. The KIT_* constants live
in `init/constants.ts`; the sh twins are held equal by `publication/host_agent/tests/
init_install_kit.test.ts`, which also drives the three functions on altered trees; the packer
READS them from install.sh. The order of main's guards is gated by OUTCOME, never by where their
spellings sit (RCY-370, `init_install_sh_questions.test.ts`): no terminal and no `--kit-sha256` →
exit 3 with the kit's sha256 and nothing extracted; a real archive whose sha256 IS the one given
but holding a `..` member → `kit_names_ok`'s own refusal, one holding a symlink member →
`kit_types_ok`'s (a no-op guard would let tar or `verify_kit` speak instead); the `..` archive with
another sha256 → the hash's refusal, before tar reads it. Gates: that file; `test/unit/publication_host_kit_pack.test.ts`
(determinism, the closed content, the refusals, and the real checkout's kit extracted by the
system tar and accepted by install.sh's own functions, one altered byte refused); the init
drill's `kit-install` leg (the real packer, a real production install, an altered kit refused
by its sha256, the install from the kit, no tests or dev dependencies installed, the kit
offered for removal and removed, the files beside it untouched).

**The kit after the install.** `install.sh` hands init the kit it was given, absolute, with the
sha256 it verified (`--kit-file`, `--kit-digest-confirmed`: hand-over flags, refused after `--`).
Once the run converged (exit 0, nothing required open) init offers to remove it: confirmed on a
terminal (default no), removed under `--yes` without one, otherwise named. `InitIo.removeOperatorFile`
removes only a regular file (never a link) that still hashes to that sha256, unlinked by name
after the descriptor read proved it the same inode; no parent-trust rule (the kit may sit in
`/tmp`): an unlink removes a name, never a link's target or another name's data. Journaled
(`kit.remove`); a refusal never fails the converged run. Gates: `tests/init_run.test.ts`,
`tests/init_host_io.test.ts` (the real door), `tests/init_args.test.ts`,
`tests/init_install_sh.test.ts` (the hand-over).

### 9.14 The panel: "New publication host" (steps 4–5)

Root's Maintenance → Publication hosts carries a **New publication host** section
(`src/core/area_maintenance/widgets/publication_host_setup.ts`, the actions of the
`publication_hosts` widget; client `client/dedalo/core/area_maintenance/widgets/publication_hosts/js/render_new_host.js`;
wire entry `engineering/wire_contract/WC-2026-10-09-publication-host-panel-setup.md`). Every
action is ROOT-ONLY and refuses anyone else before any module loads. The CLI paths (`bun run
hostagent:pack`, `dedalo:pair-publication-host`) stay (D5).

**The draft** (`src/core/publication_host/drafts.ts`). The form makes a `provision init` draft
restricted to what the panel asks: `instance`, `layout` (`home` = `/home/<domain>`, the default;
`system` = `/opt` + `/srv`), `apis` (`v2_only`, the default, or `v1_and_v2` with `v1.user`),
`listen` (one machine = `unix` + `engine_group`, the DEFAULT; two machines = `tls` at a private
IPv4 or a ULA IPv6 (§2 grammar) and a port), `agent_user`, `web.server`, `site.domain`, `media` (mode + root) and `v2` (unit,
user). Everything discovery fills (the web unit, the PHP-FPM install, the OS family, the vhost,
nginx's map mode) is left to init. `propose_draft` starts the form from the domain: the
instance by the convention (`.` and `-` → `_`), init's own account and unit proposals
(`init/draft.ts` `DEFAULTS`; no v2 port since RCZ-049), the next free TLS port on that address (from 8471) among the drafts and paired hosts
there, the work system's own group (one machine) and its media root (one machine, shared).
The form asks *Where the public website runs*: *On this server (another vhost)*, first and
default, or *On another server (mTLS over a private network)*; a missing or unknown `machines`
option of `propose_draft` is one machine (gated, with the client select's default). A typed
listen host is canonicalized before it is judged (`readListenHost`: trimmed, brackets stripped,
lower case, RFC 5952 — `FD00:0::1` and `[fd00::1]` are `fd00::1`), and proposed TLS ports, the
same-machine and paired-record checks compare hosts canonically.

**One rule set (D1).** `save_draft` reads the draft field by field (every shape issue at once),
then judges it with the agent's OWN zero-dependency modules, in-process: `layout.ts` `derive()`
on a stand-in declaration (the draft, init's proposals, and neutral values for what only
discovery knows — a v1-floor PHP-FPM, a Debian-family web unit; never written into the draft)
and `siblings.ts` `siblingRefusals()` against the drafts on the same machine (both sockets =
the work system's; both TLS at one address, compared canonically). The registry's hosts on that machine are judged on
what the registry knows of them: their instance and their listener. A refusal is
`publication_host_setup.draft_invalid` with `details.fields` (the form's fields, declaration
paths) and one sentence per field (derive's `LayoutError.reason`). The registry name (`name`)
must be free in the registry and among the drafts. Honest limit: a value discovery fills is
judged by init on the publication host, not here; init may also change a proposed field (the
draft is a proposal). The agent modules the engine imports are admitted by
`tool_lossless_writeback_tripwire`'s `host-agent-package` class only while their import
closure stays inside the agent package (zod-free by closure).

**The store.** `<private>/publication_host_drafts.json` (0600, the atomic JSON kernel the
registry uses: bounded reads, temp → fsync → rename, flock) — NOT the registry: a draft dials
nothing and holds no credential. A corrupt or widened file is `drafts_state:
'drafts_invalid'` on the panel and `publication_host_setup.drafts_invalid` on every action,
never "no drafts". A draft's state is DERIVED: `paired` while the registry holds a host with
its instance (on TLS, at its address), `awaiting` otherwise. `remove_draft` drops a draft and
its cached kit; a paired host stays paired.

**One machine first (2026-11-25; root stage RCX-078, 2026-12-12; five steps, 2026-12-29).** Root's draft row of an
AWAITING one-machine (`unix`) draft carries `install: {draft_file, release, steps, work_missing}`
(`drafts.ts` `oneMachineInstall`; null for a paired draft, a two-machine draft, or when the
install facts could not be read). `steps` (`one_machine_steps.ts`) are five commands, each copied
alone and complete: `become_root` (`sudo -i`); `save_draft`, the draft written to
`/root/<instance>.draft.json` as a root-only 0600 file through a QUOTED heredoc (no expansion; the
terminator `DRAFT_HEREDOC_END` is asserted absent from the draft), because the agent's
`install.sh` refuses a `--draft` another account can write; `download`, the running version's
release archive and the `.sha256` beside it; `check`, `sha256sum -c` (C locale: the verdict is `OK`) and only then `install.sh`
taken OUT OF that archive to `/root/dedalo-install.sh`; `install`, the installer's
`--publication-host` verb (`units_refresh_command.ts publicationHostCommand`) on that archive and
the digest read from the `.sha256` file, plus `--pair-name <name>` when the registry name is not
the instance, so init's own pairing (§9.1 B5) lands under the name the panel shows. No step holds
a comment or reads a variable another step sets.
**Which archive** (`src/core/update/running_release_source.ts`): `<release identity>.zip` on the
first configured `CODE_SERVERS` entry, in the operator's order, whose `.sha256` for it answers a
digest (asked at panel load, https only, 4 s, only when a one-machine draft awaits). A server
that is not `master7`/`beta7` (`update_hosts.ts isOfficialUpdateUrl`) is named in the step. None
publishes it → `steps: null`, and the card shows the version and each server's outcome.
**Root runs nothing from the work system's tree** (owner ruling 2026-12-10, kept: the root stage
is a release archive checked against a PUBLISHED sha256, and the bootstrap itself now comes from
that archive). **The engine fills in the URL** (owner decision 2026-12-29, amending RCX-078 and
RCZ-196): it already writes every line root pastes, so a blank URL withheld nothing from a
compromised engine and left the operator to find what only Dédalo knows. It still never passes
a sha256: root reads that from the server. install.sh verifies the archive before
extracting it and refuses a mismatch, an empty `$SHA` or an empty `$URL` (exit 3); the verb
(`host/production/publication_host_verb.ts`) then judges its own tree with `assertVerifiedStage`
under its own name (`install.state_conflict`: a checkout is refused before anything runs),
installs the agent's production dependencies INTO the stage as root (`V2_DEPS_INSTALL_ARGS`,
bounded runner, cache `/var/lib/dedalo-install/bun-install-cache`, env = the fixed one plus a
named proxy/TLS/registry allow-list), and runs the STAGED agent `install.sh <instance> --source
<stage> --draft <file>` on the operator's terminal; its exit status is the verb's (1 refused, 77
not root). The verb accepts no other flag (`PUBLICATION_HOST_ALONE_SENTENCE`). Every value is
shell-quoted where it is not plainly safe (`shellWord`). The client shows each step with its own Copy
and folds the kit under *Or install from a kit*. `save_draft`'s sentence follows the topology
(`savedDraftSentence`: unix → run the install steps, no kit, no package; tls → build the kit,
install, pair with the sealed package).

**First use.** A paired draft card (paired by `pair_package` or by init's one-machine pairing:
the derived `paired` state) offers *First use*: client-side (`render_new_host.js`
`run_first_use`, `FIRST_USE_STEPS`), one confirm, then the widget's own `apply_rules {name}` →
`push_apis {hosts: [name]}` → `probe_public {name}` in the order of the operator page's step 10,
each its own root-only request, each outcome shown as it lands (push_apis `data: true` ok,
false failed; either of the first two `running`, then followed to its end; the probe's verdict as it is). A failed step does not stop the
next; a lost session or access (the `relogin` / `no_access_page` policies) does. The panel
reloads once at the end. It is three bounded requests, not one server action, because
`push_apis` alone may wait up to 60 s before answering `running` and the probe up to about 40 s
more: one request holding all three could outrun the server's idle timeout. No new action, no
new code. `pair_package`'s success sentence ends with `FIRST_USE_NEXT`, naming it. Wire:
`engineering/wire_contract/WC-2026-11-25-publication-host-one-machine-install.md`.

**The kit** (`src/core/publication_host/kit_build.ts`; the format is
`src/core/publication_host/kit.ts`, shared with the CLI packer). `build_kit` builds the §9.13
kit for a saved draft from the INSTALLED release: its source is the publication manifest's
kit census (`src/core/update/publication_manifest.ts` writes `publication/host_agent/**`,
`.bun-version` and `.bun-sha256` beside the API files at extract time), re-proved before the
build (`verifyKitSourceTree`) and re-hashed file by file as it is read. A dev checkout (no
verified release) builds a marked `-unreleased` kit from its own tree (§3, *Unreleased build*;
root's action only). A manifest an older updater wrote (no kit census) or a drifted file is
`publication_host_setup.kit_refused` with its `reason`, naming `bun run hostagent:pack`. The
agent's production dependencies are installed exactly as the API bundles' v2 dependencies are
(`installV2DepsReal`: the pinned Bun, frozen, production, hoisted, no scripts, the minimal
environment, the shared install cache under the code-backup build root) — the same egress,
no new door (`engineering/OUTBOUND_SPEC.md` §5). The draft is then judged by the agent's own
zod `parseDraft` in a child Bun inside the kit's copy, as the CLI packer does. Cache:
`<backup>/.pubapi_build/<release>/kits/<name>.tar.gz` + sidecar (written last; a hit needs
the release, the digest and the draft bytes AND a re-hash); builds of one name share one
promise. The answer is bounded like `push_apis`: a first build still running answers
`running`. `download_kit` returns the cached kit's bytes (base64, re-hashed at read, at most
64 MiB) with its sha256, which the panel shows for the operator to compare on the publication
host (`--kit-sha256`).

**The sealed-package pairing (two machines).** `pair_package {name, package_base64,
passphrase}`: the draft must exist, be awaiting, and listen on TLS (a one-machine draft pairs
itself during init); the package (at most 1 MiB) is opened IN MEMORY
(`openPairingPackageAsync`), its bytes zeroed afterwards; then `pairWith` as `add <name>` with
the panel's binding check — the fragment's instance must be the draft's (`draft_mismatch`) and
the agent address INSIDE the package must equal the draft's listener (`address_mismatch`),
both before the token is read and before anything is dialled — then the token ⇒ fingerprint
check, the registry slot, the live `/health` proof over mTLS (no bearer;
`publication_host.pairing_mismatch` when the agent publishes another fingerprint), and the
commit under the registry lock. Refusals are `publication_host_setup.pairing_refused` with a
closed `details.reason`. Audited: one activity row (WHAT `SAVE` on the maintenance area —
`AuditVerb`, `SAVE` for what the panel stores, `DELETE` for what it removes: the host, the
instance, the address — never a secret). The passphrase and the package are never
logged, echoed or stored; JS strings cannot be zeroed, so the passphrase and the decrypted
token and bundle strings are dropped with the request (honest limit). Gates:
`test/unit/publication_host_setup_native.test.ts` (drafts, multi-instance, the store, the kit
build and its refusals, the upload's refusals and the secret scan),
`test/unit/publication_host_widget_native.test.ts` (the action set, root only, the
one-machine default), `client/dedalo/test/client/js/test_publication_host_setup.js` (the
view, the install block and its Copy, First use).

**What an apply still owes** (`src/provision/restart_owed.ts`, G3-R7-publication#2-1, RDA-795/801).
A tail step makes a file count, and the next plan reads files, not loaded state. Before the first
file of an apply that ends in one of these steps (on a first apply, as soon as the instance
directory exists), `<config_base>/<instance>/restart.owed` (root:root 0644) names their units: the
restart of the agent and of v2 (also after a reissued CA or server certificate), the web and
PHP-FPM reloads, polkit's restart after the fapolicyd rules are loaded, and the start of root's
host-map renderer. It is removed only when the whole apply succeeded. While it stands, `plan()`
plans those steps again and `check` reports them, although every file already matches. A damaged
record owes all of them.

**The rollback copy is the last LOADED file** (RDA-817): while `<file>.dedalo-provision.bak` (or
`.created`) stands, the file on disk was written and never loaded. A later apply that writes other
text keeps that copy, so a failed configtest or reload goes back to what the server runs.

### 9.15 Retired artifacts (a declaration that drops something)

A plan cannot learn from a NEW declaration where the OLD one put things (a v2-only declaration
has no `site.fpm`, so it cannot name the old pool file). `provision apply` keeps a record of what
it provisioned that may later be retired, `<config_base>/<instance>/provisioned.json` (root:root
0644, `MODES.provisionRecord`), written TWICE by a run that moves it: before its files, as the UNION
of the previous record and what this run renders (RDA-841: a run that stops has already made files,
and they must be retirable), and by the tail's LAST action (`provision-record`), reduced to what is
rendered — a run that fails earlier keeps the union, so the next one retires again; an absent record equals an empty one (an instance with nothing retirable never gets the file).
`publication/host_agent/src/provision/retire.ts` owns the closed tables: the retirable kinds
(`RETIRABLE_KINDS`: `fpm_pool` with its FPM install's unit and binary, `logrotate`, `logrotate_v1`,
and the three fapolicyd kinds `trust_unit`, `fapolicyd_trust`, `fapolicyd_rules`) and trees
(`v1_api` = `<state_root>/publication_api/v1`, `v1_var` = `<v1_var_base>/<instance>`). Retired =
recorded − rendered: files by PATH (a pool that moves to another PHP version's directory is
retired, or two pools of one name would meet), trees by KIND (a relocated tree is the operator's
move, not a retirement). A kind joins the table with its removal rule, never by default: a web
include is `Include`d by the operator's vhost, so removing it would break the server.

**The guard.** A retired file is removed only when it still carries our stamp for THIS instance
and THAT kind with an unedited body; a retired tree only at the place this instance's layout puts
its kind, as a real directory with exactly the `MODES` owner, group and mode `apply` gave it,
under a trusted parent. Anything else refuses the whole plan, naming the path (init shows it as
the "edited by hand" decision). A record that is not this grammar refuses too, never guessed.

**The removal.** A file: renamed to the provisioner temp name and removed (`remove`, shown by
`check` as `would: remove … (retired: …)`). An FPM pool: under the host web lock, renamed to
`<pool>.dedalo-provision.bak`, then the FPM configtest — a master whose only pool was ours
refuses to start, so a failing test puts the pool back, tests again, and stops apply — then
`fpm-configtest` + `fpm-reload` of ITS install while it runs (a `retire` restore entry: put back
when the master dies at the reload, dropped after a good one; an install not running has nothing
to reload and the backup goes at once). Each retired install gets its own pair; a reload ranks
with its configtest in the tail sort, so pairs stay pairs, and a retired install's pair comes after
the web server's reload: a web reload rolled back still names the old pool, which still answers. The
old and the new pool never share a socket path (`layout.ts` `fpmLayout`: the Debian socket name carries
the PHP version, RDA-622) — an FPM refuses to start on a socket another master answers on. A tree: in the tail AFTER the units
restarted (the agent no longer serves v1), renamed to `<path>.dedalo-provision.retired` in its
trusted parent, made root:root 0700 through the entry doors (no other account reaches anything in
it by path any more), then `rm -rf --one-file-system` — the 25th provisioner command (§9.3),
admitted only for a root 0700 directory of that name; GNU rm walks descriptor-relative and never
follows a link. A leftover `.retired` (or a pool backup awaiting its reload) is finished by the
next run. SELinux rows need nothing new: the v1 specs leave `selinux.state`'s desired set and are
deleted by the registration lifecycle (§9.8) in the same import. Apply never removes an account (`provision uninstall` does, §9.18).
Gates: `publication/host_agent/tests/provision_retire.test.ts` (FakeHost: the plan, the
convergence and the empty second plan, the FPM failure and restore, the resume, a moved pool, the
guards one by one, SELinux), `tests/provision_host_io.test.ts` (a real tree: the v1 tree removed,
a planted link not followed), `tests/provision_exec.test.ts` (the door's argv and refusals).

### 9.16 Decisions: how each is asked (2026-11-25)

Before, every decision had to be TYPED, even one whose only answer was `manual`. Now ONE pure
module classifies a decision, `publication/host_agent/src/provision/init/decision_class.ts`
`classifyDecision`, read by the terminal prompter (`init/tty.ts`), the scripted prompter, the
report (`init/report.ts`) and the orchestrator (`init/run.ts` `settleDecisions`), so the rule
cannot drift between them. Four kinds, decided in this order:

1. **`needs_action`** — every option resolves `manual`: init can do nothing about it. Not
   asked; answered with its manual option and listed under *needs your action* with its facts,
   its commands and the re-run command.
2. **`typed`** — an option carries `ItemOption.confirm: 'typed'`. The operator picks an option
   like in any other decision (its number, or Enter for the recommended one); when the picked
   option is the marked one, init asks for a typed `yes`, so Enter ALONE never settles it. Only
   five things are typed (owner decisions 2026-11-28 and 2026-11-30), and NOTHING ELSE: an edit of
   a file of the operator's (`web.vhost.*`, `web.manual_lines.*`, `web.nginx_manual_map.*`), the
   site home given to root (`home.root`), the removal of the pairing package (`pair.package`), the
   replacement of an existing pairing (`pair.engine` `replace`), and a new password for a MariaDB
   account that already exists. An SELinux boolean or another host-wide setting is an ordinary
   numbered choice (kind 4). The mark is the PRODUCER's (`compare.ts`, `pair.ts`), never a label
   read later. Gate: `typedMarkProblems` over EVERY row compare emits (`tests/init_compare.test.ts`;
   it asserts it saw each kind, so it cannot pass empty), BOTH ways — an acting option whose action
   is in `TYPED_ACTION_KINDS` (`vhost_reference`, `vhost_manual_removal`, `nginx_map_seed`,
   `pair_package_remove`), that sits on an `operatorFile` item, or that is one of the other three
   above, must carry the mark, and no other option may.
3. **`auto`** — exactly ONE option in total, neither `manual` nor typed: resolved without
   asking and printed `[<id>] auto: the only option — <option>: <label>`. One acting option PLUS
   `manual` (or `skip`) is NOT `auto`: `manual` is a real alternative (kind 4).
4. **`choose`** — the rest: Enter takes the shown default; with none, Enter takes nothing.

The prompt is the same for `typed` and `choose`: `Your choice [1-<n>, Enter = <recommended>]: `
(no `Enter =` when nothing is recommended). A marked option then asks `<its label>: type yes to
confirm, anything else to go back: `. Both wordings are a contract: the drill's prompt table
(`scripts/publication_host_init_drill.ts` `PROMPTS`) reads them.

**Interactive runs only.** `--yes` and a run without a terminal consult none of this: no
decision is resolved for the operator (§9.1), so a manual-only decision stays an OPEN decision
in list 3, answered by `--decide <id>=<manual option>`, and the `--yes` refusal adds *init
cannot do <ids>: do it by hand (the commands above), then: <re-run>*. `--decide` answers any
decision before it is classified.

**A blocking `needs_action` stops the run before anything is done** — *N item(s) need your
action before anything is done: <ids> — do them (the commands are above), then: <re-run>*.
Without that, an unsupported OS or a missing vhost (§9.17) would let every change not chained
to it run, since nobody typed `manual`. An EXPLICIT `manual` (typed, or `--decide`) keeps the
older rule (`heldBackByManual`): the other changes run and those after it wait.

**The report** gains list **4. needs your action** — printed only when there is one, and only
on a terminal (a `--dry-run` on a terminal included: it previews the interactive run; the
`interactive` flag `renderLists` and `countLine` require is the prompter's terminal state, not
the dry-run state). A typed option is marked *asks you to type yes* beside its label
(`TYPED_MARK`); the count line ends `…, N need your
action`. After acting, `renderNeedsAction` lists the manual items left with their facts and
commands, then `then re-run: <command>` (`rerunCommand`: `sh <INIT_BASE>/<instance>/kept/install.sh
<instance>` — root's own copy, owner ruling 2026-12-16, RCZ-053 — once that copy exists
(Q12: no rerun.env), else (Q9) the operator's own command quoted back ONLY when it carries `--source`/`--kit`,
else `sh install.sh <instance> --source <dir> (or --kit <file>), once: …`: install.sh
writes it into the stage as `invocation` — one line, `cd <dir> && sh <script> <args…>`, each
word shell-quoted, `--dry-run`/`--questions`/`--abort` after `--` left out — and `invocationLine` takes it
only as that one bounded line without control characters; anything else falls back to naming
the first command, never printing it). A stop before the first question (a prerequisite only
the operator provides) shows only those prerequisites, then *once these are done, init asks
about: …* — never *need your decision*, since nothing was asked — and prints the report again
only when the operator answered something. Gates: `tests/init_run.test.ts` (C7/C8 S2 F2),
`tests/init_install_sh.test.ts` (`invocation_text` round-trip through sh).

Gates: `publication/host_agent/tests/init_decision_class.test.ts` (the classification),
`tests/init_tty.test.ts` (Enter takes the default, a marked option asks for a typed `yes`),
`tests/init_run.test.ts` (each kind at `settleDecisions` level and in whole runs; the blocking
stop; `--yes` keeps a blocking manual-only decision open; the dry run on a terminal),
`tests/init_report.test.ts` (list 4, the typed mark, the count line), `tests/init_pair.test.ts`
(`pair.package` remove is typed). The operator page quotes the printed lines
(`test/unit/publication_host_operator_doc.test.ts`).

### 9.17 The site's vhost: candidates, address-family twins, redirect-only blocks (2026-11-25)

**Discovery makes one row per vhost and port, not per listen address**
(`init/parse/apache.ts` `parseApacheS` keys the `-S` entries on file + line + port, with
`addresses[]`; `init/parse/nginx.ts` groups a server's `listen` lines by port and TLS-ness;
`init/observe.ts` → `Vhost.addresses`). A block under `*:443` and `[::]:443` (or `listen 443
ssl; listen [::]:443 ssl;`) is ONE row; repeated aliases are kept once. The report names a row
with every address (`draft.ts` `describeVhost`: `<file>:<line> port <p> on <a>, <b> (TLS)`).

**Candidates (`draft.ts` `chooseVhost`).** Only an EXACT ServerName (`server_name`) match is a
candidate: a vhost matched by alias or wildcard is named, never edited (security). Then:

- **Redirect-only rows are never candidates** (`Vhost.redirectOnly`). Apache (`readVhostBlock`):
  every request redirected to an absolute URL by `Redirect`, `RedirectPermanent`/`RedirectTemp`,
  `RedirectMatch` with a catch-all pattern, or `RewriteRule <catch-all> <absolute URL> [..R..]`
  with `RewriteEngine on` — at the block's top level or only inside `<IfModule>`. Its
  `RewriteCond`s must hold for EVERY request the block serves (`conditionsWholeSite`, weighed
  after the whole block against its names, TLS and ports; ANDed, `[OR]`/`[ornext]` joining one
  to the next as mod_rewrite does): a positive `SERVER_NAME`/`HTTP_HOST` test counts only when
  its OR chain matches the ServerName and every ServerAlias (case-insensitive); `HTTPS`,
  `REQUEST_SCHEME` and `SERVER_PORT` are checked against the block's own scheme and ports
  (`%{HTTPS} off` holds on :80, never on :443); the ACME `!…well-known` exception is allowed. A
  negated host test, a wildcard name, a block without ServerName, X-Forwarded-Proto, an unknown
  comparison form or a regex that does not compile keep the block a CANDIDATE — so a TLS site
  that redirects only `www.` stays the site. nginx: a server-level `return 30x <URL>`, `return
  <http(s) URL>` or `rewrite <catch-all> <absolute URL>`; one inside `if` or `location` does
  not count. The catch-all patterns and the absolute-URL test are ONE closed list,
  `init/parse/redirect.ts` (an unlisted form stays a candidate: the conservative side).
- **Only redirects claim the name** → the blocking `needs_action` decision `declaration.vhost`:
  *… only redirects claim it: the vhost they send to (the TLS one) is missing; init never
  creates a vhost* (§9.16: the run stops before anything is done).
- **Address-family twins.** On ONE port, rows with the same TLS-ness and pairwise-disjoint
  families (one IPv4/wildcard, one IPv6 — `addressFamily`: bracketed or colon-bearing is IPv6,
  everything else — `*`, `_default_`, an IPv4, a name — the IPv4/wildcard side) are ONE site.
  The IPv4/wildcard row leads (then file, line: a fixed choice, so item ids stay stable); the
  others are its twins (`DraftCompletion.vhostTwins`). No decision.
- **Crowded** (blocking, manual only) now means only real ambiguity: one family claimed twice
  on a port, or rows of one port that differ in TLS — which block the server answers with is
  not init's to guess (*port <p> has <n> different vhosts claiming ServerName <d>*).
- **Several sites on different ports** (a serving :80 and the TLS :443): a non-blocking
  `choose` decision proposing the TLS one, as before.

**Items, and the transaction choice (`compare.ts` `siteFiles`).** `web.vhost`,
`web.manual_lines` and `web.logs` cover EVERY block of the site (nginx `log_dirs` include the
twins'). One item — one operator-file transaction (re-read under the TOCTOU sha, backup,
configtest, reload, rollback) — per FILE: twins in ONE file are ONE edit (`vhost_reference`
`alsoLines`; `act.ts` `vhostAfter` inserts at every opener bottom-up, so earlier line numbers
stay valid, each insertion idempotent; `diff.ts` `lineEditDiff` shows them all), because two
items on one file would each carry discovery's sha and the second would always meet "changed
since shown". Twins in DIFFERENT files are one item each, run in order: a failure rolls THAT
file back and stops the run, so what can remain is the include in one family's block — a
configuration its configtest already passed — and the next run proposes the rest. No
cross-file transaction: it would need a multi-file journal begin and resume, and `act.ts`
`resumeOpen` settles ONE file by its sha. Each item's id is the sha8 of its file's LEAD row
(the chosen vhost in its own file, else that file's first twin): unique, since sha8 hashes the
realpath, and a one-block site keeps its old id.

Gates: `publication/host_agent/tests/init_parse_apache.test.ts`, `tests/init_parse_nginx.test.ts`
(the typed dual-stack fixtures under `tests/fixtures/init/typed/{apache,nginx}/dualstack/`; the
redirect MUTATION cases that must stay candidates and the forms that must stay redirect-only),
`tests/init_observe.test.ts` (observe → `completeDraft`: dual-stack sites resolve with no
decision; certbot :80 + a TLS www→bare rule chooses the TLS vhost), `tests/init_draft.test.ts`,
`tests/init_compare.test.ts`, `tests/init_act.test.ts`, `tests/init_diff.test.ts`. A change to
`parse/redirect.ts` trips the EL drill ratchet (§9.11).

### 9.18 `provision uninstall` (owner ruling 2026-12-24)

`sh <INIT_BASE>/<instance>/kept/install.sh <instance> uninstall` takes an instance off its host. The plan is
pure (`src/provision/uninstall_plan.ts`: what goes, in which order, what never does); `src/provision/uninstall.ts`
observes, prints the whole list, asks once at the terminal and performs it. No flag answers for the operator:
without a terminal it lists and exits 3.

- **Order.** The marked pair of lines in the vhost (`removeReference`, through `editOperatorFile`) → the services whose
  unit file carries our stamp → the web include, then the PHP pool (each set aside, configtest, reload, then removed;
  put back on failure; a web server that is stopped is tested, never reloaded nor started) → every other stamped file (rendered, or named by `provisioned.json`) → daemon-reload → the
  directories with files of the accounts closed to root 0700, so that a reused uid reaches nothing → the accounts →
  their groups → the fapolicyd rule file, last (it admits the Bun this program runs on).
- **Whose.** A file goes only with an intact stamp of this instance and kind. No stamp, or another instance's: left and
  named. An edited one: the run is refused before anything changes. `_host` files, and `dedalo_pubhost`, stay while
  another instance is declared (the group always stays). A unit file of ours whose name systemctl is not
  given (`PLANNED_UNIT_PATTERN`, `layout.ts`: the one pattern exec.ts and the plan share) refuses the run,
  by name: its service could not be stopped. Passed over in silence, the audit timer of an instance name
  of 22 characters or more stayed enabled (VM tests 2026-12-25, F6).
- **What the web server loads** is asked of the server itself: Apache's dump on `pickApacheDumpBinary`
  (`layout.ts`; `provision apply` and init use the same), never on the configuration test's binary, which on
  EL is `apachectl` and answers no dump. Apache installed without a dump binary: refused, named.
- **Accounts.** Only a system uid (below 1000) with a nologin shell that no sibling uses; a group only when nothing
  else is in it, the engine's own group (`…_pubagent`) and the socket group apart.
- **Data.** No database and no media is ever dropped: they are named with the command that would. The declaration, the
  state trees, the credentials, init's own directory, the host-wide one and the code stay, named. So does a fapolicyd rule
  file under our name that this run does not remove (fapolicyd uninstalled since, or not our file).
- **Again.** The plan is made from what is there, so a run after a partial one plans what is left. A failed
  `provision init` prints it first in its undo list once the declaration is on the host.

Gates: `tests/provision_uninstall.test.ts` (fake host, Debian and EL: outcome, list, refusals, a failure at every command
then a second run; the fake passes every argument through the real exec door's own checks first),
`tests/init_install_sh_questions.test.ts` (the entry). `userdel` under a running process, systemd's own answers, a real
configtest and reload, SELinux and fapolicyd need a real host: the EL drill's `uninstall` leg (§9.11), owed until it is
recorded; run by hand on RHEL 9.8, 2026-12-25, enforcing and with fapolicyd: exit 0, no AVC.
