# WC-2026-11-30-publication-host-fapolicyd-rules — the agent's fapolicyd refusal is `fapolicyd_denied`, and `/v1/status` names the rule file instead of a trust record

- **Date:** 2026-11-30 (install campaign C7, S4 RHEL 10.2, fapolicyd running with its defaults,
  HEAD 165b1f6a95, finding F2 — First use › Push API releases failed on v2 with
  `publication_host.rejected:trust_failed`: the instance's fapolicyd trust file listed 40 713
  files for ONE v2 release, fapolicyd's trust database answered `MDB_MAP_FULL … Cannot update
  trust database!`, and the agent's record said `fapolicyd did not load the new trust file within
  20000 ms`).
- **Decision:** the design established by f09326a038 for the work system — fapolicyd is allowed by
  ONE named rule file per purpose, BY DIRECTORY, never trust-database entries — now holds for the
  publication host too (`engineering/PUBLICATION_HOST_SPEC.md` §9.11).
- **Shape before:**
  - agent `POST …/releases/<api>` and `…/rollback` on a fapolicyd host: the agent started the
    root oneshot `dedalo-pubhost-trust-<instance>.service`; any outcome but `applied` /
    `unchanged` / `inactive` naming that release was refused `422 {reason: "trust_failed",
    trust: <the oneshot's record>}`;
  - agent `GET /v1/status`: `trust: {unit, record} | null` (null without fapolicyd);
  - the audit detail of `release.install` / `release.rollback` carried `trust: {code, outcome,
    entries, releases}` on such a host;
  - engine twin `AGENT_REASON_SENTENCES.trust_failed`: "…(fapolicyd) did not admit the release…
    inspect the trust record on that host".
- **Shape after:**
  - **agent** (`publication/host_agent/src/releases/fapolicyd.ts`): no unit is started and no
    file is named to anyone. On a fapolicyd host (env `FAPOLICYD_RULES_FILE`) the agent opens ONE
    language file of the committed release before it runs it (install: before the lint and the
    scratch boot; a reused release and a rollback: before the swap). `EPERM` is refused `422
    {reason: "fapolicyd_denied", fapolicyd: {rules_file, denied}}`; any other errno is not
    fapolicyd's answer and is left to the checks that follow. `fapolicyd_denied` REPLACES
    `trust_failed` in the agent's closed lists (`REASON_CODES`, `RELEASE_REFUSAL_REASONS`);
  - **status**: `fapolicyd: {rules_file} | null` REPLACES `trust`. No engine code read `trust`;
  - **audit**: the `trust` detail key is gone (nothing is trusted at a push);
  - **engine twin** (`src/core/publication_host/wire.ts`): `AGENT_REASON_SENTENCES.fapolicyd_denied`
    — names fapolicyd, the rule file's path, the three causes (missing, not loaded, a rule read
    before it) and what to run — replaces `trust_failed` (the key set must equal the agent's).
- **Compatibility:** an agent older than this change still answers `trust_failed`; this engine
  reads a reason outside its closed list as `unspecified` and records the bare code
  `publication_host.rejected`, as for any unknown reason (the troubleshooting page keeps a
  `trust_failed` row that says to update the publication host). An engine older than this change
  reads `fapolicyd_denied` the same way. A publication host is updated by running the guided
  install again: `provision apply` writes the rule file, then retires the trust file, its unit
  and its record (only the provisioner's own, unedited).
- **Reason:** the consumer is the operator reading the panel's "Last push" line. The old reason
  named a mechanism (a trust record) whose failure it could not explain; the new one is only ever
  sent for the one thing the agent measured — fapolicyd denied it a file — and says where to look.
- **Gates:** `publication/host_agent/tests/release_fapolicyd.test.ts` (one open per operation,
  before the scratch boot / the swap; EPERM → `fapolicyd_denied` with the file and the rule file,
  the release removed, the previous one serving; EACCES/ENOENT/EIO not blamed; no host without
  fapolicyd probes), `publication/host_agent/tests/provision_fapolicyd.test.ts` (the rule set,
  the upgrade, the owner law), `test/unit/publication_host_wire_native.test.ts` (the twin key
  set). No oracle fixture is involved: the agent protocol was never harvested (TS-native).
