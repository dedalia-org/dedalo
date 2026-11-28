# WC-2026-11-28-hand-install-sibling-judged-by-bytes — a hand-installed sibling is judged by its files, not by a record it never had

- **Date:** 2026-11-28 (RC delta audit RCD-34).
- **Decision:** owner rulings C32/C33 (the sibling law, 2026-11-14) — amended; no new ruling needed:
  the audit's own recommendation "judge manual-stamped siblings by drop-in bytes".
- **Shape before:** `siblingUnitsBlockers` (host_units' line, `host_units_refresh.ts`'s `blockers` /
  `next`) judged every OTHER registered instance with `templates: true` by rendering its install
  record. An instance built by `docs/install/manual_install.md` has a registry entry and NO record,
  so it was always `{instance, reason: "its install record cannot be read (…) — finish, abort or
  re-render that instance first"}`: every shared-template upgrade on that host deferred forever, and
  none of the three remedies applied (nothing to finish or abort; the re-render reads the record).
- **Shape after:** no record AND the server drop-in's first line `# dedalo-install <i> manual` → a
  hand sibling (`src/core/install/host/production/manual_sibling.ts`). Its expected files are this
  release's page render: the installer's drop-in + manifest renders over the page's `@@NAME@@`
  placeholders and fixed places (stamp `manual`), then the page's `render` substitution from the
  registry entry (`user`, `group`, `install_dir`, `backup_dir`, `bun_pin`) and this host's PostgreSQL
  bin dir; the site-builder `Wants=` variation read from its backup drop-in. Byte-equal → ready (no
  blocker). Otherwise `{instance, reason: "its units were written by hand and are not this release's
  Install by hand render (<files>)", remedy: "rewrite <files> from this release's Install by hand
  page (manual_install.md › host_units), then run systemctl daemon-reload as root — …"}`, no
  `refresh`. Registry `bun_pin: null` → `reason` names the entry, no remedy key. Any other
  unreadable record keeps the fail-closed blocker; its sentence is now `… — finish or abort that
  install first (its own units refresh reads that record)` (the unsatisfiable "re-render" dropped).
- **Reason:** a printed remedy that cannot be carried out kept template hardening off every mixed
  host.
- **Gate reconciliation:** TS-only; no parity gate or fixture touched (no re-harvest). Gate:
  `install_host_steps_native` (RCD-34 test: current hand sibling → upgraded; site-builder variation
  ready; stale server drop-in / manifest → blocked with the page remedy; remedy carried out → upgraded;
  no pin; control without the stamp → fail closed). `docs_manual_install_tripwire` binds the
  placeholder render to the page's bytes.
