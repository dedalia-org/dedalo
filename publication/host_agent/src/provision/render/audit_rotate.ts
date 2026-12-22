/**
 * ROOT'S AUDIT ROTATION (owner ruling 2026-12-06 #5) — `<agent unit>-audit-rotate.service` (a
 * root oneshot, kind `audit_rotate_unit`) and its `.timer` (kind `audit_rotate_timer`, enabled and
 * started by the plan), both root:root 0644 beside the instance's own units.
 *
 * The service runs ROOT'S OWN COPY (provision/audit_rotator.ts, RCY-100): the fixed entry
 * src/audit_rotate_main.ts and its zero-dependency closure, and the verified Bun, all under
 * `<host_base>/audit_rotator/<instance>/current/` (layout auditRotatorDir: the version switched in
 * whole — a run never reads a copy half-written, agent_runtime.ts), installed by apply from a
 * judged agent_dir — NEVER bun_bin or agent_dir themselves, which in the home layout sit under an
 * account's home. `--no-env-file --no-install --config=<the copy's empty bunfig>`, an EMPTY
 * environment, the working directory the copy: nothing a non-root account can write is run or
 * read as code (gate: tests/provision_audit_rotator.test.ts, the root-unit census). It rotates the trail when it is a
 * calendar month old or 64 MiB (audit_chain.ts), seals the segment (gzip, 0400, chattr +i), keeps
 * the hash chain, and fails the unit when the chain does not verify. Deleting old segments happens
 * ONLY when the declaration says `audit_retention_months` (`--delete-after-months`).
 *
 * The timer fires hourly (the 64 MiB bound is checked within the hour; the month bound is exact to
 * the hour) and `Persistent=` catches a run missed while the host was off.
 *
 * A RUN KILLED IS RERUN (RCZ-047 follow-up): `Restart=on-abnormal`, `RestartSec=30s`. A rotator
 * killed inside its closed-directory window (a signal, TimeoutStartSec, the OOM killer) leaves
 * audit/ root 0700 while a RUNNING agent's appends wait out their deadline and fail; the rerun
 * recovers and reopens it within seconds, not at the next hourly tick. Abnormal only: a BROKEN
 * rotation (exit 1, evidence kept) or a refused directory (exit 2) is a verdict, never retried in a
 * loop. (An agent START also runs it first: render/unit_agent.ts Wants=/After=.) A oneshot
 * accepts Restart= other than `no` since systemd 244 (render/systemd_floors.ts dates the form).
 *
 * CONFINEMENT, NOT A SANDBOX (RCZ-052): the unit is root, and ProtectSystem=strict + ReadWritePaths
 * leave the audit directory writable — but also /dev, which `strict` does not cover. So
 * PrivateDevices=yes (a private /dev of pseudo-devices: no block device to reach by any name), and
 * a capability bound of exactly what a rotation uses (ROTATOR_CAPABILITIES). It
 * opens no network socket (AF_UNIX only, every IP denied), and a run that hangs (an append holding
 * the trail's lock past the rotator's bound is refused first) is killed at TimeoutStartSec. The
 * other half is the entry's own refusal of an audit directory another account can move
 * (audit_rotate_main.ts) and audit_chain.ts changing modes and owners only on descriptors.
 * Every directive is dated by render/systemd_floors.ts.
 * PURE, ZERO-DEPENDENCY.
 */
import { dirname, join } from 'node:path';

/**
 * RCZ-052: the capabilities a rotation uses, and no other: CAP_CHOWN (fchown of the next file to
 * the agent), CAP_DAC_OVERRIDE (read the agent's 0600 trail), CAP_FOWNER + CAP_LINUX_IMMUTABLE
 * (`chattr ±a` on the agent's file). Root without CAP_SYS_ADMIN, CAP_MKNOD, CAP_SYS_MODULE… cannot
 * turn a path race into anything beyond the audit directory.
 */
export const ROTATOR_CAPABILITIES =
	'CapabilityBoundingSet=CAP_CHOWN CAP_DAC_OVERRIDE CAP_FOWNER CAP_LINUX_IMMUTABLE';

import { AUDIT_ROTATOR_BUN, AUDIT_ROTATOR_BUNFIG, AUDIT_ROTATOR_ENTRY } from '../audit_rotator';
import { BUN_CONFIG_FLAG_PREFIX } from '../init/constants';
import type { AgentLayout } from '../layout';
import { checkDirectives } from './systemd_floors';
import type { Artifact, Renderer, RenderFacts } from './types';
import { artifact } from './types';

/** The fixed entry, relative to the copy (and to the agent's code tree it is copied from). */
export const AUDIT_ROTATE_ENTRY = AUDIT_ROTATOR_ENTRY;

export function auditRotateUnitName(layout: AgentLayout): string {
	return `${layout.agentUnitName}-audit-rotate`;
}

export function auditRotateUnitPath(layout: AgentLayout): string {
	return join(dirname(layout.agentUnitPath), `${auditRotateUnitName(layout)}.service`);
}

export function auditRotateTimerPath(layout: AgentLayout): string {
	return join(dirname(layout.agentUnitPath), `${auditRotateUnitName(layout)}.timer`);
}

/** The ExecStart command: root's copy of Bun, its empty bunfig, the copied entry, the audit directory, the declared retention only. */
export function auditRotateCommand(layout: AgentLayout): string {
	const dir = layout.auditRotatorDir;
	const retention =
		layout.auditRetentionMonths === null
			? ''
			: ` --delete-after-months ${layout.auditRetentionMonths}`;
	return `${join(dir, AUDIT_ROTATOR_BUN)} --no-env-file --no-install ${BUN_CONFIG_FLAG_PREFIX}${join(dir, AUDIT_ROTATOR_BUNFIG)} ${join(dir, AUDIT_ROTATE_ENTRY)} rotate --audit-dir ${layout.state.audit}${retention}`;
}

export function auditRotateUnitBody(layout: AgentLayout): string {
	const lines = [
		`# Rotates and seals instance ${layout.instance}'s audit trail (${layout.state.auditFile}); started by its timer.`,
		'[Unit]',
		`Description=Dédalo publication host ${layout.instance}: rotate and seal the audit trail`,
		// SEC7-171: wider than RestartSec=30s so repeated OOM/abnormal exits trip systemd's burst limit.
		'StartLimitIntervalSec=10min',
		'StartLimitBurst=3',
		'',
		'[Service]',
		'Type=oneshot',
		'User=root',
		'Group=root',
		`WorkingDirectory=${layout.auditRotatorDir}`,
		`ExecStart=${auditRotateCommand(layout)}`,
		'TimeoutStartSec=15min',
		// SEC7-171: bound memory and restart burst wider than RestartSec=30s.
		'MemoryHigh=256M',
		'MemoryMax=512M',
		// killed (signal, timeout, watchdog, core): rerun recovery — a BROKEN 1 or a refused 2 never loops
		'Restart=on-abnormal',
		'RestartSec=30s',
		'Environment=',
		'UMask=0022',
		'NoNewPrivileges=yes',
		'PrivateTmp=yes',
		'PrivateDevices=yes',
		ROTATOR_CAPABILITIES,
		'ProtectSystem=strict',
		`ReadWritePaths=${layout.state.audit}`,
		'ProtectKernelTunables=yes',
		'ProtectKernelModules=yes',
		'ProtectControlGroups=yes',
		'RestrictRealtime=yes',
		'RestrictSUIDSGID=yes',
		'LockPersonality=yes',
		'RestrictAddressFamilies=AF_UNIX',
		'IPAddressDeny=any',
		'StandardOutput=journal',
		'StandardError=journal',
		`SyslogIdentifier=${auditRotateUnitName(layout)}`,
		'',
	];
	return checkDirectives(lines).join('\n');
}

export function auditRotateTimerBody(layout: AgentLayout): string {
	const lines = [
		`# Starts ${auditRotateUnitName(layout)}.service hourly: a month old or 64 MiB, the trail is sealed.`,
		'[Unit]',
		`Description=Dédalo publication host ${layout.instance}: audit trail rotation`,
		'',
		'[Timer]',
		'OnCalendar=hourly',
		'Persistent=true',
		'',
		'[Install]',
		'WantedBy=timers.target',
		'',
	];
	return checkDirectives(lines).join('\n');
}

export const auditRotateUnitRenderer: Renderer = {
	kind: 'audit_rotate_unit',
	appliesTo: () => true,
	render(layout: AgentLayout, _facts: RenderFacts): Artifact[] {
		return [
			artifact(layout, {
				kind: 'audit_rotate_unit',
				path: auditRotateUnitPath(layout),
				mode: 'unitFile',
				body: auditRotateUnitBody(layout),
				effects: ['daemon_reload'],
			}),
		];
	},
};

export const auditRotateTimerRenderer: Renderer = {
	kind: 'audit_rotate_timer',
	appliesTo: () => true,
	render(layout: AgentLayout, _facts: RenderFacts): Artifact[] {
		return [
			artifact(layout, {
				kind: 'audit_rotate_timer',
				path: auditRotateTimerPath(layout),
				mode: 'unitFile',
				body: auditRotateTimerBody(layout),
				effects: ['daemon_reload'],
				service: { unit: `${auditRotateUnitName(layout)}.timer`, start: true },
			}),
		];
	},
};
