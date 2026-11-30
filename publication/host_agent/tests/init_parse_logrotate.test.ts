/**
 * parse/logrotate.ts — what the web server package's own rotation covers, READ from its file
 * (C6 campaign: `web.logs` was asked on every run of every OS for logs that file already rotates).
 * The two bodies are the packages' own, as Debian/Ubuntu and RHEL ship them.
 */
import { describe, expect, test } from 'bun:test';
import { parseLogrotatePatterns, rotatingPattern } from '../src/provision/init/parse/logrotate';

const DEBIAN_APACHE2 = `/var/log/apache2/*.log {
	daily
	missingok
	rotate 14
	compress
	delaycompress
	notifempty
	create 640 root adm
	sharedscripts
	prerotate
		if [ -d /etc/logrotate.d/httpd-prerotate ]; then
			run-parts /etc/logrotate.d/httpd-prerotate
		fi
	endscript
	postrotate
		if pgrep -f ^/usr/sbin/apache2 > /dev/null; then
			invoke-rc.d apache2 reload 2>&1 | logger -t apache2.logrotate
		fi
	endscript
}
`;

const EL_HTTPD = `# Note that logs are not compressed unless "compress" is configured,
# which can be done either here or globally in /etc/logrotate.conf.
/var/log/httpd/*log {
    missingok
    notifempty
    sharedscripts
    delaycompress
    postrotate
        /bin/systemctl reload httpd.service > /dev/null 2>/dev/null || true
    endscript
}
`;

describe('parse/logrotate: the patterns of a logrotate file', () => {
	test("the packages' own files: one pattern each; nothing inside a stanza is read as one", () => {
		expect(parseLogrotatePatterns(DEBIAN_APACHE2)).toEqual(['/var/log/apache2/*.log']);
		expect(parseLogrotatePatterns(EL_HTTPD)).toEqual(['/var/log/httpd/*log']);
	});

	test('several patterns, quoted, on several lines, the brace on its own line; a comment is not a pattern', () => {
		const text =
			'# /var/log/not/*.log {\n/var/log/a/*.log "/var/log/b b/x.log"\n/var/log/c/*_log\n{\n\trotate 4\n}\n/var/log/d/e.log { weekly }\n';
		expect(parseLogrotatePatterns(text)).toEqual([
			'/var/log/a/*.log',
			'/var/log/b b/x.log',
			'/var/log/c/*_log',
			'/var/log/d/e.log',
		]);
		expect(parseLogrotatePatterns('')).toEqual([]);
	});

	test('what a pattern rotates: one level, never a leading dot, never a subdirectory', () => {
		const debian = ['/var/log/apache2/*.log'];
		expect(rotatingPattern(debian, '/var/log/apache2/example.org_error.log')).toBe(
			'/var/log/apache2/*.log',
		);
		expect(rotatingPattern(debian, '/var/log/apache2//example.org_access.log')).toBe(
			'/var/log/apache2/*.log',
		);
		// The site's own directory is one level below: the distribution's rotation never reaches it.
		expect(rotatingPattern(debian, '/var/log/apache2/example.org/error.log')).toBeNull();
		expect(rotatingPattern(debian, '/var/log/apache2/.hidden.log')).toBeNull();
		expect(rotatingPattern(debian, '/var/log/apache2/example.err')).toBeNull();
		expect(rotatingPattern(debian, '/home/example.org/logs/error.log')).toBeNull();
		// RHEL's `*log` takes Apache's own names.
		expect(rotatingPattern(['/var/log/httpd/*log'], '/var/log/httpd/example.org_error_log')).toBe(
			'/var/log/httpd/*log',
		);
		expect(rotatingPattern(['/var/log/httpd/*log'], '/var/log/httpd/example.org.err')).toBeNull();
		expect(rotatingPattern([], '/var/log/apache2/a.log')).toBeNull();
		// A regex character in a pattern is a literal.
		expect(rotatingPattern(['/var/log/a+b/x?.log'], '/var/log/a+b/x1.log')).toBe(
			'/var/log/a+b/x?.log',
		);
		expect(rotatingPattern(['/var/log/a+b/x?.log'], '/var/log/aab/x1.log')).toBeNull();
	});
});
