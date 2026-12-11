/**
 * THE TWO PROVISIONERS' SECRET GUARDS ARE ONE RULE (second review of C7b, S3 #2).
 *
 * publication/host_agent and publication/site_builder are separate packages with separate trees on a
 * host, so each carries its own `secretShapedAssignment`, the last check on every line its
 * `provision` CLI prints. site_builder's header says it applies "the same rule as" host_agent's, but
 * each package tests only its own copy against its own hand-picked cases. If a fix widens one copy,
 * the other prints that credential shape while every gate stays green.
 *
 * This gate runs ONE union corpus, every must-refuse and must-pass line from both packages' tests,
 * through BOTH copies and expects the same answer, so the two cannot drift apart unnoticed. The one
 * difference is deliberate: each package's own token PLACEHOLDER is its own and stays outside the
 * union. A placeholder is not a value, and each package tests its own.
 */
import { describe, expect, test } from 'bun:test';
import { secretShapedAssignment as hostAgentGuard } from '../../publication/host_agent/src/provision/cli.ts';
import { secretShapedAssignment as siteBuilderGuard } from '../../publication/site_builder/src/provision/cli.ts';

const SECRET = 'hunter2hunter2';
const HEX32 = '0123456789abcdef0123456789abcdef';

/** [line, the name both must answer (null = not a disclosure)]. */
const CORPUS: readonly (readonly [string, string | null])[] = [
	// NAME=value, anywhere in the line
	[`SERVICE_TOKEN="${HEX32}"`, 'SERVICE_TOKEN'],
	['would: x API_KEY=abcdefghijk', 'API_KEY'],
	['ANTHROPIC_API_KEY="sk-ant-notarealkey"', 'ANTHROPIC_API_KEY'],
	['  SERVICE_TOKEN=deadbeefdeadbeef', 'SERVICE_TOKEN'],
	['# PREPROD_PASSWORD=hunter2istooshort', 'PREPROD_PASSWORD'],
	['write env: X_SECRET="abcdefghijkl" — 1 file', 'X_SECRET'],
	[`Environment=X_TOKEN=${SECRET}`, 'X_TOKEN'],
	[`Environment="ANTHROPIC_API_KEY=${SECRET}"`, 'ANTHROPIC_API_KEY'],
	[`Environment=DEDALO_SECRET=${SECRET}`, 'DEDALO_SECRET'],
	// directive-shaped (RCY-371)
	[`SetEnv DB_PASSWORD ${SECRET}`, 'DB_PASSWORD'],
	[`    fastcgi_param MYSQL_PASSWORD ${SECRET};`, 'MYSQL_PASSWORD'],
	[`env[API_TOKEN] = ${SECRET}`, 'API_TOKEN'],
	[`RequestHeader set X-Api-Key ${SECRET}`, 'X-Api-Key'],
	[`proxy_set_header Authorization "Bearer${SECRET}";`, 'Authorization'],
	[`AuthLDAPBindPassword ${SECRET}`, 'AuthLDAPBindPassword'],
	[`+AuthLDAPBindPassword ${SECRET}`, 'AuthLDAPBindPassword'],
	// not disclosures
	['TLS_KEY_FILE="/etc/dedalo_publication_host/test/tls/server.key"', null],
	['PUBLICATION_API_KEY_FILE="/etc/dedalo_sites/instances/example/secrets/K"', null],
	['SERVICE_TOKEN=short', null],
	['SERVICE_TOKEN=', null],
	['STATE_ROOT="/srv/x"', null],
	['DEPLOYMENT_MODE="nginx"', null],
	['# KEY=VALUE, no quoting to disagree about, and', null],
	['LoadCredential=ANTHROPIC_API_KEY:/etc/x/secrets/ANTHROPIC_API_KEY', null],
	['Environment=DEDALO_SITE_BUILDER_TOKEN_FILE=/etc/dedalo_sites/x/secrets/T', null],
	['SetEnv DB_PASSWORD ***', null],
	['SetEnv DB_PASSWORD short', null],
	[`fastcgi_param SCRIPT_FILENAME ${SECRET};`, null],
	['fastcgi_param DB_PASSWORD /run/secrets/db;', null],
	[`RequestHeader set X-Forwarded-Proto ${SECRET}`, null],
	[`ProxyPass /api ${SECRET}`, null],
	['passwd and group come from local files', null],
];

describe('host_agent and site_builder answer every line of the union corpus alike', () => {
	for (const [line, name] of CORPUS) {
		test(JSON.stringify(line), () => {
			expect({ host_agent: hostAgentGuard(line), site_builder: siteBuilderGuard(line) }).toEqual({
				host_agent: name,
				site_builder: name,
			});
		});
	}
});
