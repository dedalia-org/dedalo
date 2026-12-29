# WC-2026-12-29-one-machine-install-steps — the one-machine install is five complete commands, not one block

- **Date:** 2026-12-29 (owner request: every command copied on its own, every value Dédalo knows
  filled in; the code server is the one the instance is configured to update from).
- **Decision:** amends WC-2026-11-25-publication-host-one-machine-install (its RCX-078 and
  2026-12-13 addenda). DEC-12 gates: `test/unit/publication_host_setup_native.test.ts` (the exact
  steps, RUN in a scratch root), `running_release_source_native.test.ts`,
  `publication_host_widget_native.test.ts`, `publication_host_verb_native.test.ts`,
  `operator_sudo_commands_tripwire.test.ts` (d5), the client suite
  `test_publication_host_setup.js`.
- **Shape before:** `get_value` (root only) `drafts[].install: {draft_file, command} | null`:
  one block of comments, draft and verb, with `"$URL"` and `"$SHA"` left to the operator.
- **Shape after:** `drafts[].install: {draft_file, release, steps, work_missing} | null`.
  - `release: {version, dev, archive: {url, host, official} | null, checked: [{host, outcome}]}`;
    `outcome` is `published` | `not_published` | `refused` | `no_answer` | `not_https`.
  - `steps: [{id, command}] | null`, ids in order `become_root`, `save_draft`, `download`,
    `check`, `install`. `null` exactly when `release.archive` is null.
  - `work_missing: string | null`: why the draft carries no `work` block (it was a comment).
  - REMOVED: `command`.
  - ADDED beside it: `drafts[].install_unprepared: boolean`, true when the draft awaits its steps
    and they could not be prepared (the reason is in the server log); `install` is then null.
  - `release.checked` ends at the first server that publishes the archive. The answer is
    remembered: 10 minutes when published, 1 minute otherwise.
- **`save_draft` msg** (one machine): "Run the install steps shown under it on this server, in order".
- **Reason:** Copy took comments and JSON with the command; the text named one code server and a
  GitHub digest listing that the running release did not have there; the operator cannot know the
  version's address, the engine can. The URL is filled in; the sha256 still is not (root reads it
  from the server), and root still runs nothing from the instance's tree.
- **Gate reconciliation:** TS-only channel, no parity gate, no re-harvest.
