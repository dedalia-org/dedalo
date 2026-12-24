/**
 * init/report.ts (spec §1.2 TTY + output law, §4.1): the three lists, the sanitizer, the
 * redactor. Every rule is held by a line it must change AND a neighbour it must leave alone; the
 * redacted output must pass cli.ts `guarded` (the placeholder sits below its secret floor).
 */

import { describe, expect, test } from 'bun:test';
import { guarded } from '../src/provision/cli';
import { compare } from '../src/provision/init/compare';
import { completeDraft, vhostSha8 } from '../src/provision/init/draft';
import { shownOperatorLines } from '../src/provision/init/operator_lines';
import { questionLines } from '../src/provision/init/questions';
import {
  leftLine,
  REDACTED,
  redactLine,
  renderLists,
  renderNeedsAction,
  sanitizeLine,
} from '../src/provision/init/report';
import { notDoneThisRun } from '../src/provision/init/run';
import type { HostFacts, Item } from '../src/provision/init/types';
import { compareCtx, debianHost, declaredFresh, draft, vhost } from './fixtures/init_drafts';

const SECRET = 'Zq7pX2kN9wLm4vRt';

function item(id: string, list: Item['list'], extra: Partial<Item> = {}): Item {
  return { id, list, area: 'host', title: id, facts: [], commands: [], after: [], blocking: false, optional: false, operatorFile: false, hostWide: false, ...extra };
}

describe('sanitizeLine: nothing an operator file or a child prints can drive the terminal', () => {
  test.each([
    ['CSI colour', 'a\x1b[31mred\x1b[0m b', 'ared b'],
    ['OSC 52 (clipboard) ended by BEL', `x\x1b]52;c;${btoa('rm -rf /')}\x07y`, 'xy'],
    ['OSC ended by ST', 'x\x1b]0;title\x1b\\y', 'xy'],
    ['DCS to the end of the line', 'x\x1bPq#0;2;0;0;0', 'x'],
    ['two-byte escape', 'x\x1bcy', 'xy'],
    ['C1 CSI introducer', 'x\x9b31my', 'x31my'],
    ['carriage return, bell, DEL', 'a\rb\x07c\x7fd', 'abcd'],
    ['a tab becomes one space', '\tServerName\texample.org', ' ServerName example.org'],
  ])('%s', (_name, input, expected) => {
    expect(sanitizeLine(input)).toBe(expected);
  });

  test('a newline is kept (multi-line facts are split by the caller)', () => {
    expect(sanitizeLine('a\nb')).toBe('a\nb');
  });
});

describe('redactLine: the value goes, the directive and its name stay', () => {
  test.each([
    ['SetEnv', `  SetEnv DB_PASSWORD ${SECRET}`, `  SetEnv DB_PASSWORD ${REDACTED}`],
    ['SetEnv, any name', `SetEnv APP_MODE ${SECRET}`, `SetEnv APP_MODE ${REDACTED}`],
    ['PassEnv', 'PassEnv DB_USER DB_PASSWORD', `PassEnv ${REDACTED}`],
    ['SetEnvIf', `SetEnvIf Host example SECRET=${SECRET}`, `SetEnvIf ${REDACTED}`],
    ['FPM env[]', `env[DB_PASS] = ${SECRET}`, `env[DB_PASS] = ${REDACTED}`],
    ['FPM php_admin_value[] credential key', `php_admin_value[mysql.default_password] = ${SECRET}`, `php_admin_value[mysql.default_password] = ${REDACTED}`],
    ['Apache php_value credential key', `php_value session.auth_key ${SECRET}`, `php_value session.auth_key ${REDACTED}`],
    ['fastcgi_param', `fastcgi_param DB_HOST ${SECRET};`, `fastcgi_param DB_HOST ${REDACTED};`],
    ['proxy_set_header Authorization', `proxy_set_header Authorization "Bearer ${SECRET}";`, `proxy_set_header Authorization ${REDACTED}`],
    ['RequestHeader set Cookie', `RequestHeader set Cookie "sid=${SECRET}"`, `RequestHeader set Cookie ${REDACTED}`],
    ['shell assignment', `DB_PASSWORD=${SECRET}`, `DB_PASSWORD=${REDACTED}`],
    ['JSON key', `"api_token": "${SECRET}"`, `"api_token": ${REDACTED}`],
    ['PHP define()', `define('MYSQL_DEDALO_PASSWORD_CONN', '${SECRET}');`, `define('MYSQL_DEDALO_PASSWORD_CONN', ${REDACTED});`],
    ['a unified-diff prefix does not hide it', `+SetEnv DB_PASSWORD ${SECRET}`, `+SetEnv DB_PASSWORD ${REDACTED}`],
    // RCY-371: directive forms the denylist missed
    ['AuthLDAPBindPassword', `  AuthLDAPBindPassword ${SECRET}`, `  AuthLDAPBindPassword ${REDACTED}`],
    ['AuthLDAPBindPassword in a diff', `-AuthLDAPBindPassword "${SECRET}"`, `-AuthLDAPBindPassword ${REDACTED}`],
    ['systemd Environment=', `Environment=DB_PASSWORD=${SECRET}`, `Environment=DB_PASSWORD=${REDACTED}`],
    ['systemd Environment=, several and quoted', `Environment="A=${SECRET}" B=${SECRET}`, `Environment="A=${REDACTED}" B=${REDACTED}`],
    ['RequestHeader set X-Api-Key', `RequestHeader set X-Api-Key ${SECRET}`, `RequestHeader set X-Api-Key ${REDACTED}`],
    ['proxy_set_header X-Auth-Token', `proxy_set_header X-Auth-Token ${SECRET};`, `proxy_set_header X-Auth-Token ${REDACTED}`],
    ['Header always set X-Secret', `Header always set X-Secret ${SECRET}`, `Header always set X-Secret ${REDACTED}`],
    // RCZ-191: THE CLASS, not a list — any directive whose second word is a credential NAME or $var,
    // every *_param, every *_set_header, and URL userinfo (each row measured unchanged before).
    ['Apache Define', `Define DB_PASSWORD ${SECRET}`, `Define DB_PASSWORD ${REDACTED}`],
    ['nginx set $var', `set $db_password ${SECRET};`, `set $db_password ${REDACTED};`],
    ['nginx set inside the old guide location', `location /publication_api/v1/ { set $dbpass ${SECRET}; fastcgi_param DB_PASSWORD $dbpass; }`, `location /publication_api/v1/ { set $dbpass ${REDACTED}; fastcgi_param DB_PASSWORD ${REDACTED};`],
    ['a directive init has never heard of', `  my_module_secret_directive API_TOKEN "${SECRET}"`, `  my_module_secret_directive API_TOKEN ${REDACTED}`],
    ['uwsgi_param', `uwsgi_param DB_PASSWORD ${SECRET};`, `uwsgi_param DB_PASSWORD ${REDACTED};`],
    ['scgi_param', `scgi_param DB_PASSWORD ${SECRET};`, `scgi_param DB_PASSWORD ${REDACTED};`],
    ['grpc_set_header Authorization', `grpc_set_header Authorization "Bearer ${SECRET}";`, `grpc_set_header Authorization ${REDACTED}`],
    ['ProxyPass URL userinfo', `ProxyPass /x http://admin:${SECRET}@127.0.0.1:8080/`, `ProxyPass /x http://admin:${REDACTED}@127.0.0.1:8080/`],
    ['proxy_pass URL userinfo', `proxy_pass http://admin:${SECRET}@127.0.0.1:8080;`, `proxy_pass http://admin:${REDACTED}@127.0.0.1:8080;`],
    ['a token written as the URL user', `git clone https://${SECRET}@example.org/x.git`, `git clone https://${REDACTED}@example.org/x.git`],
    // RDA-453: both servers accept a quoted argument anywhere, the NAME included.
    ['a quoted header name', `RequestHeader set "Authorization" "Basic ${SECRET}"`, `RequestHeader set "Authorization" ${REDACTED}`],
    ['a single-quoted header name', `RequestHeader set 'X-Api-Key' '${SECRET}'`, `RequestHeader set 'X-Api-Key' ${REDACTED}`],
    ['proxy_set_header, quoted name', `proxy_set_header "Authorization" "Basic ${SECRET}";`, `proxy_set_header "Authorization" ${REDACTED}`],
    ['Define, quoted name', `Define "DB_PASSWORD" "${SECRET}"`, `Define "DB_PASSWORD" ${REDACTED}`],
    ['set, single-quoted variable', `set '$db_password' ${SECRET};`, `set '$db_password' ${REDACTED};`],
    // RDA-538: an escaped quote does not end the value; a value with blanks, or a short one, is still one.
    ['an escaped quote in the value', `set $dbpass "ab\\"${SECRET}";`, `set $dbpass ${REDACTED};`],
    ['a single-quoted value with an escaped quote', `set $dbpass 'ab\\'${SECRET}';`, `set $dbpass ${REDACTED};`],
    ['a value with blanks', `set $dbpass "my ${SECRET} phrase";`, `set $dbpass ${REDACTED};`],
  ])('%s — alone and behind every unified-diff prefix', (_name, input, expected) => {
    for (const prefix of /^[+-]/.test(input) ? [''] : ['', ' ', '+', '-']) {
      const out = redactLine(`${prefix}${input}`);
      expect(out).toBe(`${prefix}${expected}`);
      expect(out).not.toContain(SECRET);
    }
  });

  test.each([
    ['php_value with a plain key', 'php_value upload_max_filesize 64M'],
    ['proxy_set_header Host', 'proxy_set_header Host $host;'],
    ['a plain assignment', 'DEPLOYMENT_MODE=apache'],
    ['a vhost line', '<VirtualHost *:443>'],
    ['ServerName', 'ServerName museum.example.org'],
    ['ProxyPass (a URL, not a password)', 'ProxyPass /dedalo/publication/server_api/v2 http://127.0.0.1:3100'],
    ['ProxyPassReverse', 'ProxyPassReverse /dedalo/publication/server_api/v2 http://127.0.0.1:3100'],
    ['Header set X-Frame-Options', 'Header always set X-Frame-Options DENY'],
    ['proxy_set_header X-Forwarded-For', 'proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;'],
    ['EnvironmentFile', 'EnvironmentFile=/etc/dedalo/v2.env'],
    ['AuthType', 'AuthType Basic'],
    ['a sentence that starts with the word', 'passwd and group come from local files'],
    ['a capitalised one', 'Token files are kept 0600'],
    // RCZ-191 class neighbours: a non-credential NAME, prose naming a credential word, a URL with a port.
    ['nginx set of a path', 'set $dedalo_root /var/www/dedalo;'],
    ['Define of a path', 'Define DEDALO_ROOT /var/www/dedalo'],
    ['prose naming a key', 'copy the key file to /etc/ssl'],
    ['proxy_pass with a port, no userinfo', 'proxy_pass http://127.0.0.1:3100;'],
    ['grpc_set_header Host', 'grpc_set_header Host $host;'],
  ])('left alone: %s', (_name, input) => {
    expect(redactLine(input)).toBe(input);
  });

  test('a redacted line passes the cli guard; the raw one does not', () => {
    const printed: string[] = [];
    const sink = guarded(line => printed.push(line));
    const raw = `DB_PASSWORD=${SECRET}`;
    expect(() => sink(raw)).toThrow(/refusing to print/);
    sink(redactLine(raw));
    expect(printed).toEqual([`DB_PASSWORD=${REDACTED}`]);
    expect(REDACTED.length).toBeLessThan(8);
  });

  // RCZ-191: both doors close the same class — every raw form is refused by the guard, every
  // redacted form passes it.
  test.each([
    `Define DB_PASSWORD ${SECRET}`,
    `set $dbpass ${SECRET};`,
    `uwsgi_param DB_PASSWORD ${SECRET};`,
    `scgi_param DB_PASSWORD ${SECRET};`,
    `grpc_set_header Authorization "Bearer ${SECRET}";`,
    `ProxyPass /x http://admin:${SECRET}@127.0.0.1:8080/`,
    `proxy_pass http://admin:${SECRET}@127.0.0.1:8080;`,
    // RDA-453 / RDA-538
    `RequestHeader set "X-Api-Key" "${SECRET}"`,
    `proxy_set_header 'Authorization' 'Basic ${SECRET}';`,
    `Define "DB_PASSWORD" "${SECRET}"`,
    `SetEnv 'DB_PASSWORD' '${SECRET}'`,
    `-set $dbpass ${SECRET};`,
    `+Define DB_PASSWORD "ab\\"${SECRET}"`,
    // RDA-820: a value compared in a condition, and a directive whose own name is the credential
    `if ($http_x_api_key != "${SECRET}") { return 403; }`,
    `if ($arg_token !~ "^${SECRET}$") { return 403; }`,
    `+    if ($cookie_token ~* ${SECRET}) {`,
    `RewriteCond %{HTTP:X-Api-Key} !=${SECRET}`,
    `RewriteCond "%{HTTP:X-Api-Key}" "!=${SECRET}" [NC]`,
    `<If "%{HTTP:X-Api-Key} != '${SECRET}'">`,
    `<If "req('X-Api-Key') -ne '${SECRET}'">`,
    `SessionCryptoPassphrase ${SECRET}`,
    `secure_link_secret ${SECRET};`,
    // RDA-1551: a name that does not say it, a header inside one argument, `_pw`, a condition the other way round
    `secure_link_md5 "$secure_link_expires$uri$remote_addr ${SECRET}";`,
    `AuthBasicFake demo ${SECRET}`,
    `more_set_input_headers "Authorization: Basic ${SECRET}";`,
    `php_admin_value mysqli.default_pw ${SECRET}`,
    `php_admin_value[mysqli.default_pw] = ${SECRET}`,
    `<If "'${SECRET}' == %{HTTP:X-Api-Key}">`,
    // RDA-1585: a credential name after another name's sign
    `RewriteRule ^ - [E=DB_PASSWORD:${SECRET}]`,
    `RewriteRule ^x$ http://10.0.0.5/y?api_key=${SECRET} [P]`,
    `a=b:MY_TOKEN=${SECRET}`,
  ])('the class at both doors: %s', raw => {
    const printed: string[] = [];
    const sink = guarded(line => printed.push(line));
    expect(() => sink(raw)).toThrow(/refusing to print/);
    sink(redactLine(raw));
    expect(printed.join('\n')).not.toContain(SECRET);
  });
});

describe("an operator's own lines, as init shows them (RDA-1551): only what is known to be harmless", () => {
  const shown = (server: 'apache' | 'nginx', ...texts: string[]) => shownOperatorLines(texts.map((text, at) => ({ line: at + 1, text })), server).map(row => row.text);

  test('nginx: a directive nobody listed, a name with a plain value, several statements on a line, a statement over two lines, a comment', () => {
    expect(
      shown(
        'nginx',
        'location ~ ^/dedalo/v1/(.+\\.php)$ {',
        `  set $x ${SECRET};fastcgi_param DB_HOST ${SECRET}; include fastcgi_params;`,
        `  invented_directive main ${SECRET};`,
        '  invented_directive main',
        `     ${SECRET};`,
        '  fastcgi_param SCRIPT_FILENAME $document_root$fastcgi_script_name;',
        `  # set $x ${SECRET};`,
        '}',
      ),
    ).toEqual([
      'location ~ ^/dedalo/v1/(.+\\.php)$ {',
      `  set $x ${REDACTED};fastcgi_param DB_HOST ${REDACTED}; include fastcgi_params;`,
      `  invented_directive ${REDACTED};`,
      `  invented_directive ${REDACTED}`,
      `     ${REDACTED}`,
      '  fastcgi_param SCRIPT_FILENAME $document_root$fastcgi_script_name;',
      `  # set $x ${REDACTED};`,
      '}',
    ]);
  });

  test('Apache: the same, and the flags of a RewriteRule', () => {
    expect(
      shown(
        'apache',
        '<Directory "/var/www/dedalo">',
        '  Require all granted',
        `  InventedDirective demo ${SECRET}`,
        `  RequestHeader set X-Plain "${SECRET}"`,
        `  RewriteRule ^ - [E=PLAIN:${SECRET},L]`,
        '  SetEnv PLAIN $ecret1234',
        '  SetEnv PLAIN ${FROM_ENVVARS}',
        '  InventedDirective \\',
        `    ${SECRET}`,
        '</Directory>',
      ),
    ).toEqual([
      '<Directory "/var/www/dedalo">',
      '  Require all granted',
      `  InventedDirective ${REDACTED}`,
      `  RequestHeader set X-Plain ${REDACTED}`,
      `  RewriteRule ^ - [E=PLAIN:${REDACTED},L]`,
      `  SetEnv PLAIN ${REDACTED}`,
      '  SetEnv PLAIN ${FROM_ENVVARS}',
      `  InventedDirective ${REDACTED}`,
      `    ${REDACTED}`,
      '</Directory>',
    ]);
  });
});

describe('comparisons that hold no credential (RDA-820)', () => {
  test.each([
    'if ($host != "example.org-is-long") { return 301; }',
    'if ($http_x_api_key != "") { return 401; }',
    'RewriteCond %{REQUEST_FILENAME} !-f',
    'RewriteCond %{HTTPS} !=on',
    'proxy_set_header X-Forwarded-For $proxy_add_x_forwarded_for;',
    // RDA-1585: PHP-FPM's usual line forwards a header; it holds no value, and it stopped init
    'RewriteRule .* - [E=HTTP_AUTHORIZATION:%{HTTP:Authorization}]',
    'secure_link_md5_is_no_directive_here',
  ])('unchanged, and printed: %s', raw => {
    const printed: string[] = [];
    guarded(line => printed.push(line))(redactLine(raw));
    expect(printed).toEqual([raw]);
  });

  test.each([
    ['DB_PASSWORD=$ecret1234', `DB_PASSWORD=${REDACTED}`],
    ['password: $ecret1234', `password: ${REDACTED}`],
    [`<If "'$ecret1234' == %{HTTP:X-Api-Key}">`, `<If "${REDACTED} == %{HTTP:X-Api-Key}">`],
    ['"db": {.password=ab12cd34}', `"db": {.password=${REDACTED}`],
    ['http://h/y?1key=ab12cd34', `http://h/y?1key=${REDACTED}`],
  ])('a credential that starts with $, or a name that starts with a digit or a dot: %s', (line, shown) => {
    expect(redactLine(line)).toBe(shown);
  });

  test('a short credential in a query string is redacted too (the guard reads 8 characters or more)', () => {
    expect(redactLine('RewriteRule ^x$ http://10.0.0.5/y?api_key=ab12cd [P]')).toBe(`RewriteRule ^x$ http://10.0.0.5/y?api_key=${REDACTED} [P]`);
  });

  test("mod_rewrite's pattern without an operator is redacted; the condition's flags and the closing parenthesis stay", () => {
    expect(redactLine(`RewriteCond %{HTTP:X-Api-Key} !^${SECRET}$ [NC]`)).toBe(`RewriteCond %{HTTP:X-Api-Key} ${REDACTED} [NC]`);
    expect(redactLine(`if ($http_x_api_key != ${SECRET}) {`)).toBe(`if ($http_x_api_key != ${REDACTED}) {`);
  });
});

describe('renderLists: three lists, whole, in order', () => {
  const items: Item[] = [
    item('host.os', 'right', { title: 'Debian 12', facts: ['debian 12: supported'] }),
    item('accounts.agent', 'change', { title: 'create the agent user', commands: ['useradd --system demo_agent'] }),
    item('web.vhost_reference', 'decision', {
      title: 'reference the include from the vhost',
      operatorFile: true,
      blocking: true,
      diff: { path: '/etc/apache2/sites-enabled/museum.conf', unified: `@@ -1 +1,2 @@\n SetEnv DB_PASSWORD ${SECRET}\n+Include /etc/x.conf\n` },
      why: 'the site serves the APIs only once its vhost loads the include',
      options: [
        {
          id: 'act',
          label: 'do it',
          resolves: 'act',
          effect: 'init adds the line\nand reloads the web server',
        },
        { id: 'manual', label: 'by hand', resolves: 'manual', effect: 'you add the line yourself' },
      ],
      defaultOption: 'act',
    }),
    item('selinux.home_traverse', 'decision', {
      title: 'let httpd into the home',
      hostWide: true,
      optional: true,
      options: [
        { id: 'boolean', label: 'setsebool', resolves: 'act', effect: 'every home is opened' },
      ],
    }),
  ];

  test('the headers carry the counts; lists 1 and 2 keep the id as their tag; a DECISION prints its title, flags in words, why, numbered options with their effect, and its id only in the --decide hint', () => {
    const lines = renderLists(items, { answers: new Map(), interactive: true });
    expect(lines.filter(line => /^[123]\. /.test(line))).toEqual(['1. already right (1)', '2. will change (1)', '3. needs your decision (2)']);
    expect(lines).toContain('  [host.os] Debian 12');
    expect(lines).toContain('      - debian 12: supported');
    expect(lines).toContain('      $ useradd --system demo_agent');
    expect(lines).toContain(
      '  reference the include from the vhost (nothing is changed until this is settled; changes a file of yours)',
    );
    expect(lines).toContain('      diff /etc/apache2/sites-enabled/museum.conf:');
    expect(lines).toContain(`         SetEnv DB_PASSWORD ${REDACTED}`);
    expect(lines).toContain('        +Include /etc/x.conf');
    expect(lines).toContain(
      '      Why: the site serves the APIs only once its vhost loads the include',
    );
    expect(lines).toContain('      1) do it (recommended)');
    expect(lines).toContain('           init adds the line');
    expect(lines).toContain('           and reloads the web server');
    expect(lines).toContain('      2) by hand');
    expect(lines).toContain('           you add the line yourself');
    expect(lines).toContain(
      '      to answer it without being asked: --decide web.vhost_reference=<act | manual>',
    );
    expect(lines).toContain(
      '  let httpd into the home (optional; affects every site on this server)',
    );
    expect(lines).toContain(
      '      to answer it without being asked: --decide selinux.home_traverse=boolean',
    );
    // The id of a decision appears ONCE, in its hint; an option's code never heads a line.
    expect(lines.filter((line) => line.includes('web.vhost_reference'))).toHaveLength(1);
    expect(lines.some((line) => /^\s+(act|manual|boolean): /.test(line))).toBe(false);
    expect(lines.join('\n')).not.toContain(SECRET);
    // Order: list 1 before list 2 before list 3.
    const at = (text: string) => lines.findIndex(line => line.includes(text));
    expect(at('[host.os]')).toBeLessThan(at('2. will change'));
    expect(at('[accounts.agent]')).toBeLessThan(at('3. needs your decision'));
  });

  // C11 S3#4: a kept (or --decide) answer is not asked — never under "needs your decision", never
  // counted there; shown apart with what it shows (the diff) and the answer with what it does.
  test('C11 S3#4: an answered decision is not under "needs your decision": counted out, shown apart with its diff and the answer', () => {
    const lines = renderLists(items, { answers: new Map([['web.vhost_reference', 'act']]), interactive: true });
    expect(lines.filter(line => /^[123]\. /.test(line))).toEqual(['1. already right (1)', '2. will change (1)', '3. needs your decision (1)']);
    const at = lines.indexOf('   answered already (1) — not asked:');
    expect(at).toBeGreaterThan(lines.findIndex(line => line.startsWith('  let httpd into the home')));
    const block = lines.slice(at + 1);
    expect(block[0]).toBe('  reference the include from the vhost');
    expect(block).toContain('        +Include /etc/x.conf');
    expect(block).toContain('      your answer: do it — init adds the line');
    expect(block.some(line => /^\s+\d\) /.test(line))).toBe(false); // no options to choose from
    expect(lines.join('\n')).not.toContain('your answer)');
    expect(lines.join('\n')).not.toContain(SECRET);
  });

  test('a multi-line fact is indented under its bullet; a title cannot carry an escape', () => {
    const lines = renderLists([item('x.y', 'right', { title: 'evil\x1b]52;c;AAAA\x07title', facts: ['first\nsecond'] })], { interactive: true });
    expect(lines).toContain('  [x.y] eviltitle');
    expect(lines).toContain('      - first');
    expect(lines).toContain('        second');
  });

  test('empty lists still print their headers', () => {
    expect(renderLists([], { interactive: true })).toEqual(['1. already right (0)', '2. will change (0)', '3. needs your decision (0)']);
  });

  test('leftLine names what is left by title, in words — never an id, never a bare count', () => {
    const line = leftLine(items, true);
    expect(line).toBe(
      'init will do: create the agent user. you decide: reference the include from the vhost; let httpd into the home',
    );
    for (const row of items) expect(line).not.toContain(row.id);
    expect(line).not.toMatch(/\d/);
    expect(leftLine([items[0] as Item], true)).toBe(
      'everything is already right: nothing is left to do',
    );
    // A long list names the first five and says how many more: the report above lists them all.
    const many = Array.from({ length: 8 }, (_unused, n) =>
      item(`a.b${n}`, 'change', { title: `step ${'abcdefgh'[n]}` }),
    );
    expect(leftLine(many, true)).toBe(
      'init will do: step a; step b; step c; step d; step e; and 3 more (listed above)',
    );
  });

  // Review C9-2 #5: the SKIP half of notDoneThisRun (resolve()'s `after` cascade), from the run's own
  // resolution — no item compare emits today carries both a skip option and a dependent, so this is
  // the function's gate (the held-back half has its run-level leg in init_run case 9b).
  test('review C9-2 #5: notDoneThisRun — a skipped decision drops what runs after it; the independent change is still named', () => {
    const rows: Item[] = [
      item('x.decide', 'decision', { title: 'the optional thing', optional: true, options: [
        { id: 'act', label: 'do it', resolves: 'act', effect: 'init does it' },
        { id: 'skip', label: 'leave it', resolves: 'skip', effect: 'nothing' },
      ], action: { kind: 'provision_apply', instance: 't' } as never }),
      item('x.dependent', 'change', { title: 'the dependent change', after: ['x.decide'], action: { kind: 'provision_apply', instance: 't' } as never }),
      item('x.independent', 'change', { title: 'the independent change', action: { kind: 'provision_apply', instance: 't' } as never }),
    ];
    const answers = new Map([['x.decide', 'skip']]);
    const notDone = notDoneThisRun(rows, answers);
    expect([...notDone].sort()).toEqual(['x.decide', 'x.dependent']);
    expect(leftLine(rows, true, answers, notDone)).toBe('init will do: the independent change');
    // control: answered act, nothing is dropped
    expect([...notDoneThisRun(rows, new Map([['x.decide', 'act']]))]).toEqual([]);
  });

  test('review C9 #7: a change the run will NOT do (dropped by a skip, held back by a blocking manual) is never under "init will do"', () => {
    expect(leftLine(items, true, new Map(), new Set(['accounts.agent']))).toBe(
      'you decide: reference the include from the vhost; let httpd into the home',
    );
    expect(leftLine(items, true, new Map([['web.vhost_reference', 'act']]), new Set(['web.vhost_reference']))).toBe(
      'init will do: create the agent user. you decide: let httpd into the home',
    );
  });

  test('C9 S4 F7: an ANSWERED decision is no longer "you decide" — act joins what init will do, manual what only you can do', () => {
    expect(leftLine(items, true, new Map([['web.vhost_reference', 'act'], ['selinux.home_traverse', 'boolean']]))).toBe(
      'init will do: create the agent user; reference the include from the vhost; let httpd into the home',
    );
    expect(leftLine(items, true, new Map([['web.vhost_reference', 'manual']]))).toBe(
      'init will do: create the agent user. you decide: let httpd into the home. only you can do: reference the include from the vhost',
    );
  });
});

describe('P2: list 4 "needs your action", the typed hint, the end-of-run summary', () => {
  const manualOnly = item('declaration.vhost', 'decision', {
    title: 'the vhost that serves example.org',
    blocking: true,
    facts: [`SetEnv DB_PASSWORD ${SECRET}`],
    commands: ['create the vhost'],
    why: 'init never creates a vhost',
    options: [
      { id: 'manual', label: 'by hand', resolves: 'manual', effect: 'what choosing it does' },
    ],
    defaultOption: 'manual',
  });
  const typed = item('web.vhost.0123abcd', 'decision', {
    title: 'add the include',
    operatorFile: true,
    options: [
      {
        id: 'act',
        label: 'do it',
        resolves: 'act',
        confirm: 'typed',
        effect: 'what choosing it does',
      },
      { id: 'manual', label: 'by hand', resolves: 'manual', effect: 'what choosing it does' },
    ],
    defaultOption: 'act',
  });

  test('a manual-only decision is printed under list 4, without options, with its why; an option that asks for a typed yes says so', () => {
    const lines = renderLists([manualOnly, typed], { interactive: true });
    expect(lines.filter(line => /^[1234]\. /.test(line))).toEqual([
      '1. already right (0)',
      '2. will change (0)',
      '3. needs your decision (1)',
      '4. needs your action (1) — init cannot do these; they are not asked',
    ]);
    const at = (text: string) => lines.findIndex(line => line.includes(text));
    expect(at('the vhost that serves example.org')).toBeGreaterThan(at('4. needs your action'));
    expect(at('--decide web.vhost.0123abcd=')).toBeLessThan(at('4. needs your action'));
    expect(lines).toContain('      Why: init never creates a vhost');
    expect(lines).toContain('      init cannot do this: do it by hand (the commands above), then run init again');
    expect(lines.some((line) => line.includes('1) by hand'))).toBe(false);
    expect(lines).toContain('      1) do it (recommended, asks you to type yes)');
    expect(lines.join('\n')).not.toContain(SECRET);
    expect(leftLine([manualOnly, typed], true)).toBe(
      'you decide: add the include. only you can do: the vhost that serves example.org',
    );
  });

  test('without a terminal a manual-only decision stays in list 3 with its options and its --decide: --yes resolves no decision, so "they are not asked" would be false (review lane A)', () => {
    const lines = renderLists([manualOnly, typed], { interactive: false });
    expect(lines.filter(line => /^[1234]\. /.test(line))).toEqual(['1. already right (0)', '2. will change (0)', '3. needs your decision (2)']);
    expect(lines.join('\n')).not.toContain('needs your action');
    expect(lines).toContain(
      '      init cannot do this: do it by hand (the commands above), then run init again',
    );
    expect(lines).toContain(
      '      without a terminal it stays open until: --decide declaration.vhost=manual',
    );
    expect(lines.join('\n')).not.toContain(SECRET);
    expect(leftLine([manualOnly, typed], false)).toBe(
      'you decide: the vhost that serves example.org; add the include',
    );
  });

  test('renderNeedsAction: each item with its (redacted) facts and commands, then the re-run command; nothing for none', () => {
    const lines = renderNeedsAction([manualOnly], 'sh /home/example.org/host_agent/deploy/install.sh test');
    expect(lines).toEqual([
      'needs your action (1) — init cannot do these; do them, then run init again:',
      '  the vhost that serves example.org',
      '      Why: init never creates a vhost',
      `      - SetEnv DB_PASSWORD ${REDACTED}`,
      '      $ create the vhost',
      '      what this means and how to fix it: https://dedalo.dev/docs/v7/install/publication_host_troubleshooting/#init-declaration-vhost',
      'then re-run: sh /home/example.org/host_agent/deploy/install.sh test',
    ]);
    expect(renderNeedsAction([], 'x')).toEqual([]);
  });
});

/* ── RCY-371: an operator line an item carries as a COMMAND is redacted too ─────────────── */

describe('web.manual_lines on a vhost init may not edit: its "remove line N: …" commands are redacted wherever printed', () => {
  // The old manual guide's blocks, as the parser marks them (every line of the block).
  const GUIDE = [
    { line: 11, text: '  location /dedalo/publication/server_api/v1/ {' },
    { line: 12, text: `    fastcgi_param DB_PASSWORD ${SECRET};` },
    { line: 13, text: `    SetEnv DB_PASSWORD ${SECRET}` },
    { line: 14, text: `    AuthLDAPBindPassword ${SECRET}` },
    { line: 15, text: `    Environment=DB_PASSWORD=${SECRET}` },
    { line: 16, text: `    RequestHeader set X-Api-Key ${SECRET}` },
    { line: 17, text: `    proxy_set_header Authorization "Bearer ${SECRET}";` },
    { line: 18, text: '  }' },
    // RDA-1551: a directive init has never heard of, and a value on a line of its own
    { line: 19, text: `  my_module_door main ${SECRET};` },
    { line: 20, text: '  RewriteRule ^/x/(.*)$ http://127.0.0.1:3100/$1 [P,L]' },
    { line: 21, text: '  my_other_module one \\' },
    { line: 22, text: `    ${SECRET}` },
  ];
  const items = (): Item[] => {
    const facts: HostFacts = {
      ...debianHost(),
      web: {
        ...debianHost().web,
        // a file a deploy user owns: reported, never edited — the lines become COMMANDS
        vhosts: [vhost({ manualLines: GUIDE, ourReference: true, fileTrust: ['/etc/apache2/sites-available/example.org-le-ssl.conf is not root\'s (uid 1000)'] })],
      },
    };
    const completion = completeDraft(draft(), facts);
    return compare(facts, completion, declaredFresh(), compareCtx());
  };

  test('compare builds it blocking, with one command per line: the line numbers kept, every value gone', () => {
    const manual = items().find(row => row.id === `web.manual_lines.${vhostSha8(vhost())}`);
    expect(manual?.blocking).toBe(true);
    expect(manual?.commands).toEqual([
      'remove line 11:   location /dedalo/publication/server_api/v1/ {',
      `remove line 12:     fastcgi_param DB_PASSWORD ${REDACTED}`,
      `remove line 13:     SetEnv DB_PASSWORD ${REDACTED}`,
      `remove line 14:     AuthLDAPBindPassword ${REDACTED}`,
      `remove line 15:     ${REDACTED}`,
      `remove line 16:     RequestHeader set X-Api-Key ${REDACTED}`,
      `remove line 17:     proxy_set_header Authorization ${REDACTED}`,
      'remove line 18:   }',
      `remove line 19:   my_module_door ${REDACTED}`,
      'remove line 20:   RewriteRule ^/x/(.*)$ http://127.0.0.1:3100/$1 [P,L]',
      `remove line 21:   my_other_module ${REDACTED}`,
      `remove line 22:     ${REDACTED}`,
    ]);
  });

  test('renderLists, renderNeedsAction and the --questions census print no credential, and the cli guard lets every line through', () => {
    const all = items();
    const manual = all.filter(row => row.id.startsWith('web.manual_lines.'));
    expect(manual).toHaveLength(1);
    const printed = [
      ...renderLists(all, { answers: new Map(), interactive: true }),
      ...renderLists(all, { answers: new Map(), interactive: false }),
      ...renderNeedsAction(manual, 'sh install.sh demo'),
      ...questionLines([], manual.map(row => ({ title: row.title, commands: row.commands })), [], manual.map(row => ({ title: row.title, commands: row.commands }))),
    ];
    expect(printed.join('\n')).toContain('remove line 12:');
    expect(printed.filter(line => line.includes(SECRET))).toEqual([]);
    const sink = guarded(() => {});
    for (const line of printed) sink(line);
  });
});
