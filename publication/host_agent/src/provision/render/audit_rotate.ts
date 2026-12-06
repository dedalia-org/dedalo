/**
 * ROOT'S AUDIT ROTATION (owner ruling 2026-12-06 #5) — `<agent unit>-audit-rotate.service` (a
 * root oneshot, kind `audit_rotate_unit`) and its `.timer` (kind `audit_rotate_timer`, enabled and
 * started by the plan), both root:root 0644 beside the instance's own units.
 *
 * The service runs the FIXED entry src/audit_rotate_main.ts from the agent's code tree — root's,
 * read-only to the agent (layout: agent_dir), already the tree fapolicyd lets the pinned Bun open
 * (fapolicyd_instance.ts) — with that Bun, `--no-env-file --no-install`, an EMPTY environment:
 * nothing the agent's account can write is run or read as code. It rotates the trail when it is a
 * calendar month old or 64 MiB (audit_chain.ts), seals the segment (gzip, 0400, chattr +i), keeps
 * the hash chain, and fails the unit when the chain does not verify. Deleting old segments happens
 * ONLY when the declaration says `audit_retention_months` (`--delete-after-months`).
 *
 * The timer fires hourly (the 64 MiB bound is checked within the hour; the month bound is exact to
 * the hour) and `Persistent=` catches a run missed while the host was off.
 *
 * SANDBOX: it writes the audit directory only (ProtectSystem=strict + ReadWritePaths), opens no
 * network socket (AF_UNIX only, every IP denied), and a run that hangs (an append holding the
 * trail's lock past the rotator's bound is refused first) is killed at TimeoutStartSec. Every
 * directive is dated by render/systemd_floors.ts. PURE, ZERO-DEPENDENCY.
 */
import { dirname, join } from 'node:path';
import type { AgentLayout } from '../layout';
import { checkDirectives } from './systemd_floors';
import type { Artifact, Renderer, RenderFacts } from './types';
import { artifact } from './types';

/** The fixed entry, relative to the agent's code tree. */
export const AUDIT_ROTATE_ENTRY = join('src', 'audit_rotate_main.ts');

export function auditRotateUnitName(layout: AgentLayout): string {
	return `${layout.agentUnitName}-audit-rotate`;
}

export function auditRotateUnitPath(layout: AgentLayout): string {
	return join(dirname(layout.agentUnitPath), `${auditRotateUnitName(layout)}.service`);
}

export function auditRotateTimerPath(layout: AgentLayout): string {
	return join(dirname(layout.agentUnitPath), `${auditRotateUnitName(layout)}.timer`);
}

/** The ExecStart command: the pinned Bun, the fixed entry, the audit directory, the declared retention only. */
export function auditRotateCommand(layout: AgentLayout): string {
	const retention =
		layout.auditRetentionMonths === null
			? ''
			: ` --delete-after-months ${layout.auditRetentionMonths}`;
	return `${layout.bunBin} --no-env-file --no-install ${join(layout.agentDir, AUDIT_ROTATE_ENTRY)} rotate --audit-dir ${layout.state.audit}${retention}`;
}

export function auditRotateUnitBody(layout: AgentLayout): string {
	const lines = [
		`# Rotates and seals instance ${layout.instance}'s audit trail (${layout.state.auditFile}); started by its timer.`,
		'[Unit]',
		`Description=Dédalo publication host ${layout.instance}: rotate and seal the audit trail`,
		'',
		'[Service]',
		'Type=oneshot',
		'User=root',
		'Group=root',
		`WorkingDirectory=${layout.agentDir}`,
		`ExecStart=${auditRotateCommand(layout)}`,
		'TimeoutStartSec=15min',
		'Environment=',
		'UMask=0022',
		'NoNewPrivileges=yes',
		'PrivateTmp=yes',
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
