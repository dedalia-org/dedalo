# Publication host agent

> See also: [The web server site](reverse_proxy.md) · [Production install](production.md) · [Media protection](../core/system/media_protection.md) · [Installation](index.md)

Your public website, the Publication APIs and the published media can live on their own
server, away from the work system. The **publication host agent** is the small service on
that server that the work system controls. These pages install it, pair it with the work
system and keep it running.

!!! note "Driven from the maintenance panel"
    Once the agent is provisioned, it is paired with the work system: by `provision init` on
    [one machine](publication_host_one_machine.md#pairing-on-one-machine), through the
    [sealed package](publication_host_two_machines.md#pairing-with-the-sealed-package) on two, or
    [by hand](publication_host_manual.md#pair-it-with-the-work-system).
    The work system's **Publication hosts** panel then shows its state and applies its
    media rules. You can still install the media rules by hand, as described in
    [media protection](../core/system/media_protection.md#a-separate-publication-server-with-shared-media-storage).

!!! info "The Publication API v1 is optional"
    The Publication API **v2** is always installed. The Publication API **v1** is legacy: install
    it only for a website built for Dédalo v6 that still calls it. A declaration **without a
    `v1` block** is a v2-only instance, the recommended shape for a new site: no PHP-FPM pool, no
    PHP runtime, no v1 account, no v1 configuration file anywhere on the host. Every v1-only
    account, file, step and table row on these pages is marked **(v1 only)**; on a v2-only site,
    skip it. A v2-only host refuses a v1 release (`api_not_served`), and the work system never
    sends one there: the panel shows its v1 row as *Not served*.

## When you need it

- **Two machines.** The work system stays internal, and a second, public server runs the
  website. The agent is how the work system reaches that server.
- **One machine, two hostnames.** A small institution runs the work system on
  `dedalo.museum.org` and the website on `www.museum.org` on the same server. The
  separate hostname is what keeps a website flaw from acting with a curator's login. The
  same agent then listens on a local socket instead of the network.

A single install that serves its website from the work system's own hostname does not
need it.

## Choose your path

- **[One machine, from the panel](publication_host_one_machine.md)** — the common case: the
  work system and the website on one server. Copy one block from the panel, run it, answer a
  few questions, open the public URLs.
- **[Two machines](publication_host_two_machines.md)** — the website on its own server: the
  kit, the firewall and the pairing through the sealed package over mutual TLS.
- **[Manual install reference](publication_host_manual.md)** — steps 0 to 10 by hand, for an
  operator who does not use `provision init`, or who must do one of its steps by hand.
- **[Troubleshooting](publication_host_troubleshooting.md)** — every item init reports, by
  its id, and every refusal of `provision`, the agent, the pairing and the panel.

The pages the paths share:

- **[How it fits together](publication_host_concepts.md)** — the accounts, the socket and its
  group, the directories and the two layouts, what the agent may and may not do.
- **[Guided install reference](publication_host_init.md)** — everything `provision init` and
  `install.sh` look at, ask, keep and refuse.
- **[RHEL, Rocky and Alma](publication_host_rhel.md)** — the family's packages, PHP-FPM,
  SELinux and fapolicyd.
- **[Running a publication host](publication_host_operations.md)** — the Publication hosts
  panel, upgrades, certificates and tokens, API releases, copy mode and the public check.
