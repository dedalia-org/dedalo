/**
 * THE INIT DRILL'S AVC WINDOWS ARE FLOORED (closure review cross-diffusion:r4,
 * S3 "init drill 'no-avc' leg has no floor: a window that reads nothing passes
 * green").
 *
 * 1. no-avc read `ausearch -ts <this machine's local time>` — a time with no
 *    date, on the DRIVER's clock — and passed when no foreign AVC line was in
 *    the window. A window that read nothing (another timezone, a wrong day, a
 *    dead auditd) passed exactly like a clean one. Now the window must hold the
 *    one denial the drill causes on purpose (system-layout-v2's control), and
 *    the start is the TARGET's clock, date and time (`date +'%F %T|%x %T'`).
 * 2. (cross-diffusion:r5) no-apparmor-denial floored only the JOURNAL read; the
 *    auditd read (where the kernel's denials go with auditd running) was
 *    appended with 2>/dev/null, so a failed or empty audit read passed green.
 *    Now the audit half has its own floor and a failed read is red.
 * 3. (VM tests 2026-12-25, F2) no-avc excuses no name_connect at all. It excused
 *    the booleans leg's relay probe while the v2 proxy went to a TCP port; the
 *    proxy goes to a unix socket now, so that denial is never one the drill asked
 *    for, and the leg measures no network boolean.
 *
 * HERMETIC: the verdicts are pure; no VM. The live half (ausearch accepting the
 * target's `%x %T`; the audit log's SERVICE_START/STOP naming our units) is
 * measured by the drill itself on an EL / Debian VM.
 */

import { describe, expect, test } from 'bun:test';
import {
	auditHalfVerdict,
	booleanProbeVerdict,
	countProbeDenials,
	noAvcVerdict,
	parseTargetStart,
	SELINUX_CONTROL_DIR,
	SELINUX_CONTROL_FILE,
} from '../../scripts/publication_host_init_drill.ts';

const CONTROL_AVC = `type=AVC msg=audit(1761040000.123:456): avc:  denied  { read } for  pid=1234 comm="httpd" name="${SELINUX_CONTROL_FILE}" dev="vda1" ino=42 scontext=system_u:system_r:httpd_t:s0 tcontext=system_u:object_r:dedalo_publication_v2_t:s0 tclass=file permissive=0`;
const CONTROL_GETATTR = `type=AVC msg=audit(1761040000.120:455): avc:  denied  { getattr } for  pid=1234 comm="httpd" path="${SELINUX_CONTROL_DIR}/${SELINUX_CONTROL_FILE}" scontext=system_u:system_r:httpd_t:s0 tcontext=system_u:object_r:dedalo_publication_v2_t:s0 tclass=file permissive=0`;
const PROXY_CONNECT_AVC =
	'type=AVC msg=audit(1761040001.000:460): avc:  denied  { name_connect } for  pid=1234 comm="httpd" dest=8080 scontext=system_u:system_r:httpd_t:s0 tcontext=system_u:object_r:http_cache_port_t:s0 tclass=tcp_socket permissive=0';
const FOREIGN_AVC =
	'type=AVC msg=audit(1761040002.000:470): avc:  denied  { write } for  pid=99 comm="php-fpm" name="sessions" scontext=system_u:system_r:httpd_t:s0 tcontext=unconfined_u:object_r:user_home_t:s0 tclass=dir permissive=0';
const SEPARATOR = '----';

describe('no-avc: the window is floored on the control denial', () => {
	test('a window holding only the control is clean', () => {
		expect(noAvcVerdict([SEPARATOR, CONTROL_GETATTR, CONTROL_AVC].join('\n'), true)).toBe(null);
	});

	test('a window that read NOTHING, or the wrong span, is refused, not green', () => {
		for (const window of ['<no matches>\n', PROXY_CONNECT_AVC])
			expect(String(noAvcVerdict(window, true))).toContain('the window read nothing');
	});

	test('no measured control: no floor, so no green', () => {
		expect(String(noAvcVerdict(CONTROL_AVC, false))).toContain('no floor');
	});

	test('every other denial is reported, the web server trying a TCP connection too', () => {
		for (const line of [FOREIGN_AVC, PROXY_CONNECT_AVC]) {
			const verdict = String(noAvcVerdict([CONTROL_AVC, line].join('\n'), true));
			expect(verdict).toContain('AVC denials during the drill');
			expect(verdict).toContain(line);
			expect(verdict).not.toContain(CONTROL_AVC);
		}
	});
});

describe('no-apparmor-denial: the audit half is floored on its own', () => {
	const FLOOR_OK = {
		code: 0,
		out: 'type=SERVICE_START msg=audit(1761040003.000:500): pid=1 uid=0 auid=4294967295 ses=4294967295 msg=\'unit=dedalo-publication-host-agent@pub comm="systemd" exe="/usr/lib/systemd/systemd" res=success\'\n',
	};
	const NO_MATCHES = { code: 1, out: '<no matches>\n' };

	test('our units in the audit log + no AVC records: measured clean', () => {
		expect(auditHalfVerdict(FLOOR_OK, NO_MATCHES)).toBe(null);
		expect(
			auditHalfVerdict(FLOOR_OK, { code: 0, out: 'type=AVC msg=audit(1:2): apparmor="DENIED"\n' }),
		).toBe(null);
	});

	test('an audit window without our units read nothing: refused', () => {
		expect(String(auditHalfVerdict(NO_MATCHES, NO_MATCHES))).toContain('its window read nothing');
		expect(
			String(
				auditHalfVerdict(
					{ code: 0, out: "type=SERVICE_START msg=audit(1:2): msg='unit=cron'\n" },
					NO_MATCHES,
				),
			),
		).toContain('its window read nothing');
	});

	test('a failed AVC read is red, never a clean one', () => {
		const verdict = auditHalfVerdict(FLOOR_OK, {
			code: 1,
			out: 'Error opening /var/log/audit/audit.log\n',
		});
		expect(String(verdict)).toContain('the audit half was not read');
		expect(String(auditHalfVerdict(FLOOR_OK, { code: 10, out: '' }))).toContain('not read');
	});
});

describe('booleans-measured: ON must be a clean answer', () => {
	const NAME = 'httpd_enable_homedirs';
	const V1 = '/dedalo/publication/server_api/v1/probe.php';

	test('200 without a denial is measured; a denial, or another status, is refused', () => {
		const good = { status: 200, avcs: 0 };
		expect(booleanProbeVerdict(NAME, V1, good, good)).toBe(null);
		expect(booleanProbeVerdict(NAME, V1, good, { status: 200, avcs: 1 })).toBe(null);
		expect(String(booleanProbeVerdict(NAME, V1, { status: 200, avcs: 2 }, good))).toContain(
			'still logged 2 AVC',
		);
		expect(String(booleanProbeVerdict(NAME, V1, { status: 404, avcs: 0 }, good))).toContain(
			'answered 404',
		);
		expect(String(booleanProbeVerdict(NAME, V1, good, { status: 403, avcs: 0 }))).toContain(
			'off: ',
		);
	});

	test('a probe window counts its denials, whoever caused them', () => {
		expect(countProbeDenials([SEPARATOR, FOREIGN_AVC, PROXY_CONNECT_AVC].join('\n'))).toBe(2);
		expect(countProbeDenials('<no matches>\n')).toBe(0);
	});
});

describe('the drill start is the TARGET clock, date and time', () => {
	test('both forms of one instant are parsed', () => {
		expect(parseTargetStart('2026-10-21 12:34:56|10/21/26 12:34:56\n')).toEqual({
			startedAt: '2026-10-21 12:34:56',
			auditStartedAt: '10/21/26 12:34:56',
		});
	});

	test('a time without a date, or a failed date call, is refused', () => {
		expect(() => parseTargetStart('12:34:56')).toThrow("the target's clock answered");
		expect(() => parseTargetStart('2026-10-21 12:34:56|12:34:56')).toThrow(
			"the target's clock answered",
		);
		expect(() => parseTargetStart('')).toThrow("the target's clock answered");
	});
});
