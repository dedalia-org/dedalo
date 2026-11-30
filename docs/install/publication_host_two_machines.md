# Publication host on two machines

> See also: [How it fits together](publication_host_concepts.md) · [One machine](publication_host_one_machine.md) · [Guided install reference](publication_host_init.md) · [Manual install](publication_host_manual.md) · [Troubleshooting](publication_host_troubleshooting.md)

The website runs on its own server, and the work system reaches its agent over mutual TLS
on a private address. You build the **kit** on the work host and carry one file to the
publication host, run the guided install there, then carry the **sealed pairing package**
back. The questions init asks are the same as on one machine
([answer the questions](publication_host_one_machine.md#3-answer-the-questions)), without
the socket group.

In the panel: **New publication host**, choose **On another server (mTLS over a private
network)** and type the agent's private address, then **Build kit** and **Download kit**
([New publication host](publication_host_operations.md#new-publication-host)).

## The kit {#the-kit}

On two machines, build ONE file on the work host — the **kit** — and carry only that. It holds
the [source](publication_host_init.md#the-source) (the agent's code with its production dependencies, installed for the kit,
without the tests), your draft and `install.sh`, plus a `MANIFEST` of every file's sha256. It
carries no secret: the database account and its password are created on the publication host
(by init itself where it can, [typed there otherwise](publication_host_one_machine.md#the-database-account-of-the-public-apis)),
and the agent's token is created there.

```bash
# work host, in the work checkout
bun run hostagent:pack -- --draft /root/museum_org.draft.json
```

(Or build it in the panel: [New publication host](publication_host_operations.md#new-publication-host) → **Build kit**, then
**Download kit**; the panel shows the kit's sha256.) The command checks the draft with the
agent's own rules (a draft init would refuse is refused here), writes `dedalo_publication_host_kit_museum_org.tar.gz` (`--out <file>` names another
path) and prints its sha256. The same checkout and draft always give the same file, so the same
sha256. The v1 sample is in the kit only when the draft serves v1.

```bash
# publication host, as root — copy the kit here over a channel you trust, then:
sha256sum dedalo_publication_host_kit_museum_org.tar.gz    # must print the sha256 the work host printed
tar -xzf dedalo_publication_host_kit_museum_org.tar.gz install.sh
sh install.sh museum_org --kit dedalo_publication_host_kit_museum_org.tar.gz \
  --kit-sha256 <the sha256 the work host printed>
```

`install.sh` hashes its own copy of the kit before anything reads it, and refuses a kit whose
sha256 is not the one you gave (without `--kit-sha256` it shows the sha256 and asks, on a
terminal). Only then does it list the archive (every name must be a plain relative path, every
member a file or a directory), extract it into its root-only stage, and check the result
against the `MANIFEST`: an altered, extra or missing file, or a symbolic link, stops it before
any of the kit's code runs. The kit's draft is the draft (`--kit` and `--draft` together are
refused). Re-runs need no kit.

Once the install converged, init offers to remove the kit you gave `install.sh`: on a terminal
it asks (the default is no); without one, `-- --yes` removes it. It removes only that file, and
only while it still has the sha256 `install.sh` verified — a file you replaced since, or a link,
is left in place and named. The kit holds no secret, so keeping it (to install another host) is
safe; the work host can always build it again.

## The firewall {#the-firewall}

Neither init nor `provision` opens a port: put the agent's port on a private interface and
allow the work host's address only (here `10.20.0.1`, and the agent's port `8471`):

```bash
# publication host, as root (firewalld)
firewall-cmd --permanent --add-rich-rule='rule family=ipv4 source address=10.20.0.1/32 port port=8471 protocol=tcp accept'
firewall-cmd --reload
# or, with ufw (Debian, Ubuntu):
ufw allow from 10.20.0.1 to any port 8471 proto tcp
```

Over IPv6 the rule names the IPv6 addresses: `rule family=ipv6 source
address=fd00:20::1/128 …`, or `ufw allow from fd00:20::1 to any port 8471 proto tcp`.

## Pairing with the sealed package {#pairing-with-the-sealed-package}

When the agent listens on TLS, init seals the engine fragment, the agent's
token and the engine TLS bundle into ONE encrypted file,
`/var/lib/dedalo_publication_host_init/museum_org/museum_org.pairing` (root `0600`), and shows
its one-time passphrase **once** on the terminal. Write the passphrase down: it is stored
nowhere, and without a terminal init writes no package (it prints the
[step 6](publication_host_manual.md#6-carry-the-engine-bundle-to-the-work-system-two-machines-only) and
[step 8](publication_host_manual.md#pair-it-with-the-work-system) commands instead). Carry the file to the work host
over a channel you trust, and the passphrase by a different one. On the work host, as root:

```bash
# work host, as root or an administrator; the command runs as dedalo
install -d -o dedalo -g dedalo -m 0700 /opt/dedalo/pairing
# … carry museum_org.pairing into /opt/dedalo/pairing/, then:
chown dedalo /opt/dedalo/pairing/museum_org.pairing && chmod 600 /opt/dedalo/pairing/museum_org.pairing
cd /opt/dedalo/master_dedalo && sudo -u dedalo /opt/dedalo/.bun/bin/bun run dedalo:pair-publication-host add museum_org --package /opt/dedalo/pairing/museum_org.pairing
```

The command runs as `dedalo`, so the copy must be in a directory that user can pass: not in
root's home (`/root` is `0550` on RHEL, Rocky and Alma, `0700` on Debian and Ubuntu), where it
answers *could not be read (EACCES)* however the file itself is owned.

The command asks for the passphrase without echo (or reads one line with
`--passphrase-stdin`), then runs the same checks and the same live proof as the manual
path. Or, as the Dédalo root user, upload the package and type its passphrase in the panel
([New publication host](publication_host_operations.md#new-publication-host) → **Pair from the sealed package**): the same
checks and live proof, for a package that completes a draft made there. Then delete both
copies of the package. A lost passphrase cannot be recovered:
`--decide pair.package=again` makes init write a new package. The manual path
(`--fragment`, `--bundle`, `--token-file`) stays.

The package seals the agent's token and the engine's TLS key, so the copy on the
publication host is not kept once it is used. When the agent has recorded a command from
the work host after the package was written (its audit trail: the first one is the rules
the work system applies after pairing), every later init run and `--dry-run` reports the
package as **stale** and offers to remove it (`remove` is the default on a terminal;
without one, `--decide pair.package=remove`). You may remove it earlier with the same
`--decide`. Init removes only the file it wrote (root `0600`, in the package format); the
journal records it, and a later run reports the package as gone.

## By hand

Without a terminal, or when you prefer loose files: carry the engine bundle
([step 6](publication_host_manual.md#6-carry-the-engine-bundle-to-the-work-system-two-machines-only)),
check the agent answers ([step 7](publication_host_manual.md#7-check-the-agent-answers)), and
pair it ([step 8](publication_host_manual.md#pair-it-with-the-work-system)). Then **First
use** in the panel, as on one machine
([how to know it worked](publication_host_one_machine.md#how-to-know-it-worked)).
