/**
 * Install-wizard SMTP probe — hermetic contract: validation refuses without
 * touching the network, and a transport failure (loopback refused port — no
 * external network involved) reports {ok:false} instead of throwing.
 */

import { describe, expect, test } from 'bun:test';
import { testMailerConnection } from '../../src/core/install/mailer_probe.ts';

describe('install mailer probe', () => {
	test('missing smtp_host → refused before any connection', async () => {
		const r = await testMailerConnection({});
		expect(r.ok).toBe(false);
		expect(r.msg).toBe('SMTP host is required');
	});

	test('blank smtp_host → refused too', async () => {
		const r = await testMailerConnection({ smtp_host: '   ' });
		expect(r.ok).toBe(false);
	});

	test('RDA-748: a relay that greets and then goes silent is given up within the bound', async () => {
		const relay = Bun.listen({
			hostname: '127.0.0.1',
			port: 0,
			socket: {
				open: (socket) => {
					socket.write('220 silent.example ESMTP\r\n');
				},
				data: () => {},
			},
		});
		try {
			const r = await testMailerConnection(
				{ smtp_host: '127.0.0.1', smtp_port: relay.port, smtp_secure: 'none' },
				undefined,
				() => '/scratch/mailer.log',
			);
			expect(r.ok).toBe(false);
			expect(r.msg).toContain('the relay did not answer in time');
		} finally {
			relay.stop(true);
		}
	}, 300_000);

	test('unreachable relay (loopback refused port) → {ok:false}, never throws', async () => {
		// P2-23: the msg is the probe sentence (class + bounded summary, the password
		// redacted); the FULL text goes to the probe's log writer, never the msg.
		const logged: string[] = [];
		const r = await testMailerConnection(
			{
				smtp_host: '127.0.0.1',
				smtp_port: 1, // nothing listens here; connect is refused immediately
				smtp_secure: 'none',
				smtp_user: 'probe-user',
				smtp_pass: 'Zz-Smtp-Probe-Secret',
			},
			undefined,
			(_what, text) => {
				logged.push(text);
				return '/scratch/mailer.log';
			},
		);
		expect(r.ok).toBe(false);
		expect(r.msg).toStartWith(
			'SMTP connection failed: the connection was refused or its TLS failed — check the port and the security mode. the mailer probe failed unexpectedly (',
		);
		expect(r.msg).toEndWith('full text logged to /scratch/mailer.log');
		expect(r.msg).not.toContain('Zz-Smtp-Probe-Secret');
		expect(r.msg).not.toContain('\n');
		expect(logged).toHaveLength(1);
		expect(logged[0]).not.toContain('Zz-Smtp-Probe-Secret');
	});
});
