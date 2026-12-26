/**
 * WHAT A HOST RUN RECORDS (terminal installer phase 4, 2026-10-12) — the two
 * shapes the host state file adds to the ONE state schema (run_files_core.ts
 * InstallPreflight.host / InstallCreated.host, both optional so the engine
 * child's state stays the engine's).
 *
 *  - HostPreflight: the FACTS the first host_preflight measured (the OS row,
 *    the web server and its version, what already exists), FROZEN for the
 *    whole install — every later step's commands are computed from these, so
 *    the commands a resume runs are the ones the run showed (critique A2) —
 *    plus the digest of every step's command list at that moment.
 *  - HostCreated: what THIS install created. `--abort` trusts only this: a
 *    user, database, site file, unit or certificate that existed before the
 *    install is never touched. Packages and repositories are RECORDED and TOLD,
 *    never removed (shared host state — removing a repository while keeping its
 *    packages would leave them without security updates: critique B4).
 *
 * Types only.
 */

import type { HostFacts } from './facts.ts';

export interface HostPreflight {
	facts: HostFacts;
	/** sha256 of each step's command list (the Review's) when the facts were frozen. */
	commands_digest: Record<string, string>;
}

/** The image a docker/trial install runs, as stack_image pulled (or built) and verified it. */
export interface StackImage {
	repository: string;
	version: string;
	/** The registry digest cosign verified (official images); null for a custom or local image. */
	digest: string | null;
	verify: 'cosign' | 'none';
}

/** What the docker/trial host steps created (host/stack/ fills it). */
export interface StackCreated {
	/** .dedalo.env, compose.override.yaml, the generated nginx site (host paths). */
	env_file: boolean;
	override: boolean;
	generated_conf: boolean;
	/** Certificate files (and deploy/certs itself, when created) — host paths. */
	certs: string[];
	/**
	 * A key and certificate the operator already kept as plain files in deploy/certs,
	 * by content (path → sha256): the step moves them into a served generation, and
	 * --abort puts them back. Absent: there were none.
	 */
	flat_certs?: Record<string, string>;
	/** Docker volumes this install created (none of them existed before it). */
	volumes: string[];
	containers_started: boolean;
	image: StackImage | null;
}

export interface HostCreated {
	/** Package repositories this install added (told on --abort, never removed). */
	repos: string[];
	/** Packages this install added (told on --abort, never removed). */
	packages: string[];
	/** The service user THIS install created (null: none — an existing account is never recorded). */
	user: string | null;
	/** The service group THIS install created (null: none — an existing group is never recorded). */
	group: string | null;
	/**
	 * The install folder, when this install created or adopted it: `root` (made
	 * by root under a root-owned parent), `user` (made by the service user under
	 * its own ancestor), `adopted` (an empty foreign folder handed to the user —
	 * its owner and mode before, restored by --abort). null: used as it is.
	 */
	install_dir: {
		path: string;
		how: 'root' | 'user' | 'adopted';
		owner: string;
		group: string;
		mode: number;
	} | null;
	/** Directories this install created as ROOT (host paths, created ancestors included), parents first. */
	dirs: string[];
	/** Directories this install created AS THE SERVICE USER (inside the install folder, or its own ancestors). */
	user_dirs: string[];
	/** /opt/dedalo/bun/<pin> was created by this install (shared — refcounted). */
	bun_dir: boolean;
	/** The release tree <install_dir>/dedalo was created by this install. */
	release_dir: boolean;
	pg_role: boolean;
	pg_database: boolean;
	/** Files written under /opt/dedalo/instances/<i>/bin. */
	scripts: string[];
	/** Shared template unit files this install wrote (refcounted across instances). */
	units: string[];
	/** Per-instance drop-in files this install wrote. */
	dropins: string[];
	/** Units this install enabled. */
	enabled: string[];
	/** The web server's user was added to the instance group by this install (nginx; an Apache install before E4). */
	web_group_member: boolean;
	/**
	 * Apache (owner ruling E4): the backend account dw_<i> THIS install created
	 * (removed by --abort), and the SELinux port label it added. Absent on a
	 * record written before E4: none.
	 */
	web_backend_user?: boolean;
	web_backend_port_label?: boolean;
	/** Web server files this install wrote (the site file, the challenge root). */
	site_files: string[];
	/**
	 * An --abort removed web server files and the server has not reloaded yet (recorded
	 * before the first removal, cleared by the reload): the next --abort tests and reloads
	 * even though no file is left (RDA-381). Absent: no.
	 */
	web_reload_owed?: boolean;
	/** The Let's Encrypt certificate name this install issued, or null. */
	cert_name: string | null;
	/**
	 * local_ca: the certificate directory THIS install created (removed whole by
	 * --abort — every file in it is the generator's), or null. Absent on a
	 * record written before it existed: none.
	 */
	tls_dir?: string | null;
	/**
	 * The fapolicyd rule file THIS install wrote (/etc/fapolicyd/rules.d/40-dedalo-instance-<i>.rules),
	 * removed by --abort; null/absent: none.
	 */
	fapolicyd_rules?: string | null;
	selinux_fcontexts: string[];
	/** The host-wide SELinux module was installed by this install (refcounted). */
	selinux_module: boolean;
	watchdog_armed: boolean;
	backup_timer: boolean;
	/** The engine child's private dir (its own state lives in <dir>/install). */
	engine_run_dir: string | null;
	/**
	 * The instance HAS SERVED (campaign 3 C3-11; MEASURED since campaign 3c D1):
	 * production — set once `systemctl start` of the unit returned, or when a
	 * later run measures that the unit ever ran or the engine answered
	 * (`servedProbe`); docker/trial — the same, by stack_up: once `up -d
	 * dedalo` returned, or measured that the engine's container ever started
	 * or the engine answered. Never cleared,
	 * not even by that step's undo. Until then no request ever reached it, so an
	 * abort may take apart a completed engine install too (the child's --abort,
	 * attested unserved — and the child proves its database unchanged since it
	 * sealed). From then on the instance is LIVE: an abort keeps it (critique B3).
	 */
	served: boolean;
	/**
	 * host_first_boot / stack_up ISSUED the start (checkpointed right before
	 * `systemctl start` / `up -d dedalo`): whether it took effect is not known until measured — an abort or
	 * an interruption's hint asks the step's `servedProbe` (campaign 3c D1: a
	 * Ctrl-C 7 ms into the step, the unit never started, was kept as "served").
	 * Absent on a record written before it existed: nothing issued.
	 */
	start_issued?: boolean;
	/** docker/trial only. */
	stack?: StackCreated;
}

/** A host run's empty `created` (nothing yet). */
export function emptyHostCreated(): HostCreated {
	return {
		repos: [],
		packages: [],
		user: null,
		group: null,
		install_dir: null,
		dirs: [],
		user_dirs: [],
		bun_dir: false,
		release_dir: false,
		pg_role: false,
		pg_database: false,
		scripts: [],
		units: [],
		dropins: [],
		enabled: [],
		web_group_member: false,
		site_files: [],
		cert_name: null,
		tls_dir: null,
		fapolicyd_rules: null,
		selinux_fcontexts: [],
		selinux_module: false,
		watchdog_armed: false,
		backup_timer: false,
		engine_run_dir: null,
		served: false,
		start_issued: false,
	};
}
