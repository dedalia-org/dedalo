/**
 * The media-include directive allowlist (src/rules/directives.ts), branch by branch. The
 * proof that every include the ENGINE renders passes is the root tripwire
 * test/unit/publication_host_rules_allowlist_tripwire.test.ts; this file holds each refusal.
 */

import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join, posix } from 'node:path';
import { parseNginx } from '../src/provision/init/parse/nginx';
import { type RulesServer, refuseDirectives } from '../src/rules/directives';

const ROOT = '/srv/media';
/** The media-URL refusal's tail (directives.ts mediaUrlProblem). */
const NOT_MEDIA_URL = "is not the media URL /dedalo/<media dir> (the include is loaded at the site's top level: no other URL is its to take)";
/** An nginx body inside the renderer's outer block, on the same line (so line numbers stay put). */
const inMedia = (body: string): string => `location ^~ /dedalo/media/ { ${body} }`;

/** The refusal's `why` for one line placed after a stamp line (so the offending line is 2). */
function why(server: RulesServer, body: string, root: string | null = ROOT): string | null {
  const refused = refuseDirectives(server, `# config-hash: x\n${body}\n`, root);
  return refused === null ? null : `${refused.line}:${refused.directive}: ${refused.why}`;
}

describe('apache', () => {
  test('the shape phase 1 renders is accepted', () => {
    const include = [
      `Alias /dedalo/media "${ROOT}"`,
      `<Directory "${ROOT}">`,
      '\tAllowOverride None',
      '\tRequire all granted',
      '<FilesMatch "(?i)\\.(phps?|phtml)$">',
      '\tSetHandler none',
      '</FilesMatch>',
      '<IfModule mod_rewrite.c>',
      'RewriteEngine On',
      'RewriteRule (?i)\\.(cgi|pl)$ - [R=404,L]',
      '</IfModule>',
      '<IfModule !mod_headers.c>',
      '\t<If "%{REQUEST_URI} =~ m#^/dedalo/media/x\\.svg$#">',
      '\t\tRequire all denied',
      '\t</If>',
      '</IfModule>',
      'Header always set Content-Security-Policy "default-src \'none\'; sandbox"',
      'Options -Indexes -ExecCGI',
      'AddHandler default-handler .php .phtml',
      `RewriteCond "${ROOT}/.publication/pub/$1_$2" -f`,
      'RewriteRule ^(?:image/thumb)/[^/]*_([a-z0-9]+)_([0-9]+)\\.jpg$ - [L]',
      'RewriteRule ^ - [R=404,L]',
      '</Directory>',
    ].join('\n');
    expect(why('apache', include)).toBeNull();
    // the slash-safe Alias shapes (RCY-374's Apache twin): none appends the URI rest past ROOT's segment
    for (const alias of [
      `Alias /dedalo/media "${ROOT}"`,
      `Alias /dedalo/media "${ROOT}/"`,
      `Alias /dedalo/media/ "${ROOT}/"`,
      `Alias /dedalo/media/ "${ROOT}/x/"`,
      `Alias /dedalo/media.v7 "${ROOT}"`,
    ]) {
      expect(why('apache', alias), alias).toBeNull();
    }
  });

  test.each([
    ['LoadModule evil_module /srv/media/evil.so', "2:LoadModule: not a directive the media include may carry"],
    ['Include /srv/media/x.conf', "2:Include: not a directive the media include may carry"],
    ['IncludeOptional /etc/apache2/*.conf', "2:IncludeOptional: not a directive the media include may carry"],
    ['ErrorLog "|/bin/sh -c id"', '2:ErrorLog: a value starting with | (a piped program) is never accepted'],
    ['CustomLog /srv/media/log common', "2:CustomLog: not a directive the media include may carry"],
    ['SetEnv X 1', "2:SetEnv: not a directive the media include may carry"],
    ['Alias /dedalo/media "/etc"', "2:Alias: path '/etc' is outside MEDIA_ROOT"],
    ['Alias /x', '2:Alias: takes a URL and a path'],
    // the RCY-374 law's Apache twin: a slash-ended URL with a path that is not — /m/_old/x serves ROOT_old/x
    ['Alias /dedalo/media/ "/srv/media"', "2:Alias: a URL ending in '/' needs a path ending in '/' (Apache appends the rest of the URL to the path)"],
    ['Alias /dedalo/media/ "/srv/media/x"', "2:Alias: a URL ending in '/' needs a path ending in '/' (Apache appends the rest of the URL to the path)"],
    ['Alias m "/srv/media"', `2:Alias: 'm' ${NOT_MEDIA_URL}`],
    ['Alias /dedalo/media "/srv/media/../etc"', "2:Alias: path '/srv/media/../etc' has a '.' or '..' segment"],
    // RCZ-048: the include is loaded at VHOST level — no Alias may take a URL of the site's
    ['Alias / "/srv/media/"', `2:Alias: '' ${NOT_MEDIA_URL}`],
    ['Alias /wp-config.php "/srv/media/x"', `2:Alias: '/wp-config.php' ${NOT_MEDIA_URL}`],
    ['Alias /dedalo/a/b "/srv/media"', `2:Alias: '/dedalo/a/b' ${NOT_MEDIA_URL}`],
    ['Alias /dedalo/.. "/srv/media"', `2:Alias: '/dedalo/..' ${NOT_MEDIA_URL}`],
    ['AllowOverride All', "2:AllowOverride: only 'AllowOverride None'"],
    ['Require ip 10.0.0.1', "2:Require: only 'Require all granted|denied'"],
    ['SetHandler cgi-script', "2:SetHandler: only 'SetHandler none'"],
    ['AddHandler cgi-script .jpg', "2:AddHandler: only 'AddHandler default-handler <ext>...'"],
    ['Options +ExecCGI', '2:Options: only negative options (-Indexes, -ExecCGI)'],
    ['Header set', "2:Header: only 'Header always set <name> \"<value>\"' or 'Header always unset <name>'"],
    ['RewriteEngine maybe', "2:RewriteEngine: only 'RewriteEngine On|Off'"],
    ['RewriteCond a b [X]', "2:RewriteCond: only '<path under MEDIA_ROOT> -f|!-f' with [NC,OR] flags"],
    ['RewriteRule ^ http://x/ [P]', "2:RewriteRule: substitution '-' and [L,NC,R=404] flags only (no proxy, no redirect target)"],
    ['RewriteRule ^ - [E=X:1]', "2:RewriteRule: substitution '-' and [L,NC,R=404] flags only (no proxy, no redirect target)"],
    ['<Directory "/etc">\n</Directory>', "2:Directory: path '/etc' is outside MEDIA_ROOT"],
    ['<IfModule evil>\n</IfModule>', '2:IfModule: takes one [!]mod_<name>.c'],
    ['<FilesMatch a b>\n</FilesMatch>', '2:FilesMatch: takes one pattern'],
    ['<VirtualHost *:80>\n</VirtualHost>', '2:VirtualHost: not a section the media include may carry'],
    ['<IfModule mod_x.c', '2:<IfModule mod_x.c: unterminated section'],
    ['</Directory>', '2:</Directory>: unbalanced section'],
    ['<Directory "/srv/media">', '3:<directory>: unclosed section'],
    ['Require all granted \\', '2:(continuation): line continuations are not accepted'],
    ['Header always set X "unclosed', '2:Header always set X "unclosed: unbalanced quote'],
    // Apache groups a word that starts with ' as one quoted value; this reader does not. A shape the two cut differently is refused, never read.
    ["Alias '/x /srv/media' /etc", "2:Alias '/x /srv/media' /etc: a word starting with a single quote is not accepted (Apache groups it as a quoted value)"],
    ["Alias /x '/srv/media/a b'", "2:Alias /x '/srv/media/a b': a word starting with a single quote is not accepted (Apache groups it as a quoted value)"],
    ["Require all 'granted'", "2:Require all 'granted': a word starting with a single quote is not accepted (Apache groups it as a quoted value)"],
  ])('%s', (body, expected) => {
    expect(why('apache', body)).toBe(expected);
  });

  test('no MEDIA_ROOT: no path may be named', () => {
    expect(why('apache', 'Alias /dedalo/media "/srv/media"', null)).toBe(
      '2:Alias: this host has no MEDIA_ROOT, so the include may name no path',
    );
  });
});

/**
 * RCY-103: THE APACHE CHECK IS FAIL CLOSED TOO. Apache's readers (ap_getword_conf, mod_rewrite's
 * parseargline) split on apr_isspace — VT, FF and CR included — and parseargline drops what follows
 * the third word; so a form feed let `RewriteRule <one word> -` pass while Apache loaded a [P]
 * proxy rule. And Header/If/RewriteCond values Apache INTERPRETS (`expr=%{file:…}`, `file()`) are
 * closed to the literal shapes the renderers write. Each text below is REFUSED.
 */
describe('apache: hostile includes are refused (RCY-103)', () => {
  const HOSTILE: readonly (readonly [string, string])[] = [
    ['a form feed splitting a proxy rule', 'RewriteRule ^(.*)$\fhttp://169.254.169.254/$1\f[P] -'],
    ['a vertical tab splitting a proxy rule', 'RewriteRule ^(.*)$\vhttp://169.254.169.254/$1\v[P] -'],
    ['a mid-line carriage return splitting a proxy rule', 'RewriteRule ^(.*)$\rhttp://169.254.169.254/$1\r[P] -'],
    ['a trailing carriage return', 'Require all granted\r'],
    ['a no-break space', 'Require all granted'],
    ['a NUL byte', 'Require all granted\0'],
    ['a control byte in a comment', '# a comment\f\nRequire all granted'],
    ['a comment continued onto the next line', '# a comment \\\nLoadModule x /srv/media/x.so'],
    ['a backslash-quote inside a quoted word (mod_rewrite ends the word at the quote)', 'RewriteRule "^a\\" http://169.254.169.254/ [P] x" -'],
    ['a backslash before a blank (mod_rewrite reads one word)', 'RewriteRule a\\ - [L]'],
    ['a doubled backslash (core collapses it)', 'RewriteRule a\\\\b - [L]'],
    ['Header expr= reading a file', 'Header always set X-Leak "expr=%{file:/var/www/site/wp-config.php}"'],
    ['Header expr= in another case', 'Header always set X-Leak "EXPR=%{file:/etc/hosts}"'],
    ['Header with a format specifier', 'Header always set X "%{HTTP_COOKIE}e"'],
    ['Header without always', 'Header set X "v"'],
    ['Header with a condition', 'Header always set X "v" env=Y'],
    ['Header echo', 'Header always echo .*'],
    ['Header edit', 'Header always edit X a b'],
    ['Header unset with a value', 'Header always unset X v'],
    ['an <If> reading a file', '<If "file(\'/etc/passwd\') =~ /root/">\nRequire all denied\n</If>'],
    ['an <If> chaining a file test', '<If "%{REQUEST_URI} =~ m#a# || file(\'/etc/x\') =~ m#b#">\nRequire all denied\n</If>'],
    ['a RewriteCond expression', 'RewriteCond expr "file(\'/etc/passwd\') =~ /root/"'],
    ['a RewriteCond on a header', 'RewriteCond %{HTTP:X} -f'],
    ['a RewriteCond path through a header', 'RewriteCond /srv/media/%{HTTP:X} -f'],
    ['a RewriteCond path through a map', 'RewriteCond /srv/media/${m:x} -f'],
    ['an inherited property name', 'constructor x'],
    ['__proto__', '__proto__ x'],
    ['an inherited section name', '<constructor x>\n</constructor>'],
  ];
  for (const [name, body] of HOSTILE) {
    test(name, () => {
      expect(refuseDirectives('apache', `# config-hash: x\n${body}\n`, ROOT)).not.toBeNull();
    });
  }

  // RDA-1790: inside the media <Directory>, where nothing else refuses them (the line and the reason say so).
  test.each([
    ['a Header value', '', 'Header always set X-A "${DB_PASSWORD}"'],
    ['a bare Header value', '', 'Header always set X-A x${DB_PASSWORD}'],
    ['an <If> regex', '', '<If "%{REQUEST_URI} =~ m#^/dedalo/media/${DB_PASSWORD}$#">'],
    ['a <FilesMatch> pattern', '', '<FilesMatch "^${DB_PASSWORD}$">'],
    ['a RewriteRule pattern', '', 'RewriteRule ^${DB_PASSWORD}$ - [L]'],
    ['an Alias path', 'top', `Alias /dedalo/media "${ROOT}/\${DB_PASSWORD}"`],
    ['a <Directory> path', 'top', `<Directory "${ROOT}/\${DB_PASSWORD}">`],
  ])("Apache's own environment never reaches a word: %s", (_name, scope, line) => {
    const text = scope === 'top' ? line : `<Directory "${ROOT}">\n${line}`;
    const refused = refuseDirectives('apache', `# config-hash: x\n${text}\n`, ROOT);
    expect([refused?.line, refused?.why]).toEqual([scope === 'top' ? 2 : 3, expect.stringContaining('${NAME}')]);
  });

  test('what the engine renders around those shapes still passes (non-ASCII in a comment, a \\. in a quoted pattern)', () => {
    const fine = [
      '# Dédalo media access control',
      `<Directory "${ROOT}">`,
      'Header always set X-Content-Type-Options "nosniff"',
      'Header always unset Content-Disposition',
      'Header always set Content-Security-Policy "default-src \'none\'; img-src \'self\' data:"',
      '<If "%{REQUEST_URI} =~ m#^/dedalo/media/image/(?:[^/]+/)*svg/[^/]+\\.svg$#">',
      '\tRequire all granted',
      '</If>',
      '<FilesMatch "(?i)\\.(phps?|phtml)$">',
      '\tSetHandler none',
      '</FilesMatch>',
      `RewriteCond "${ROOT}/.publication/pub/$1_$2" -f`,
      'RewriteRule ^(?:image/1\\.5MB)/[^/]*_([a-z0-9]+)_([0-9]+)\\.jpg$ - [L]',
      '</Directory>',
    ].join('\n');
    expect(why('apache', fine)).toBeNull();
  });
});

describe('nginx', () => {
  test('the shape phase 1 renders is accepted', () => {
    const include = [
      'location ^~ /dedalo/media/ {',
      '\tlocation ^~ /dedalo/media/.publication/ { deny all; return 404; }',
      '\tlocation ~* ^/dedalo/media/.+\\.(php|cgi)$ {',
      '\t\tdeny all;',
      '\t\treturn 404;',
      '\t}',
      '\tlocation ~ "^/dedalo/media/(?<dd_path>image/thumb/[^/]*_(?<dd_s>[a-z0-9]+)_(?<dd_i>[0-9]+)\\.jpg$)" {',
      `\t\tif (!-f ${ROOT}/.publication/pub/\${dd_s}_\${dd_i}) { return 404; }`,
      `\t\talias ${ROOT}/$dd_path;`,
      '\t\tadd_header X-Content-Type-Options "nosniff" always;',
      "\t\tadd_header Content-Security-Policy 'default-src \\'none\\'' always;",
      "\t\tmp4;   # '?start=' clipping",
      '\t}',
      '\treturn 404;',
      '}',
    ].join('\n');
    expect(why('nginx', include)).toBeNull();
  });

  test.each([
    ['load_module /srv/media/evil.so;', '2:load_module: not a directive the media include may carry'],
    ['include /srv/media/x.conf;', '2:include: not a directive the media include may carry'],
    ['error_log /etc/cron.d/x;', '2:error_log: not a directive the media include may carry'],
    [inMedia('location / { access_log /tmp/x; }'), '2:access_log: not a directive the media include may carry'],
    [inMedia('location / { proxy_pass http://x; }'), '2:proxy_pass: not a directive the media include may carry'],
    [inMedia('location / { root /; }'), '2:root: not a directive the media include may carry'],
    [inMedia('location / { alias /etc/; }'), "2:alias: path '/etc/' is outside MEDIA_ROOT"],
    [inMedia('location / { alias a b; }'), '2:alias: takes one path'],
    [inMedia('location / { return 301 http://x; }'), '2:return: only a status code'],
    [inMedia('location / { deny 10.0.0.1; }'), "2:deny: only 'deny all'"],
    [inMedia('location / { add_header X; }'), '2:add_header: name value [always]'],
    [inMedia('location / { mp4 on; }'), '2:mp4: takes no argument'],
    [inMedia('location { }'), '2:location: takes [modifier] uri'],
    [inMedia('location / { if { } }'), '2:if: only the file test `if (-f <path>)` or `if (!-f <path>)`'],
    [inMedia('location / { if (-f /srv/media/x) extra { } }'), '2:if: only the file test `if (-f <path>)` or `if (!-f <path>)`'],
    [inMedia('location / { if (-f /etc/x) { } }'), "2:if: path '/etc/x' is outside MEDIA_ROOT"],
    [inMedia('location ~~ / { }'), '2:location: the modifier is one of = ~ ~* ^~'],
    [inMedia('location x { }'), '2:location: a location without a modifier takes a /path'],
    [inMedia('location ^~ x { }'), '2:location: a prefix location takes a /path'],
    [inMedia('location ~ "" { }'), '2:location: takes a uri'],
    [inMedia('location / { add_header X:y v; }'), '2:add_header: the header name is letters, digits and - only'],
    [inMedia('location / { return 404} }'), "2:}: '}' inside an unquoted word is not accepted"],
    [inMedia('location / { deny a"b; }'), "2:(word): '\"' inside an unquoted word is not accepted"],
    [inMedia('location / { deny a\\; }'), '2:(backslash): a \\ outside a quote may only precede regex punctuation'],
    [inMedia('location / { add_header X "a"b; }'), '2:(quote): a closing quote must be followed by a blank, ; or {'],
    [inMedia('location / { "deny" all; }'), '2:deny: not a directive the media include may carry'],
    [inMedia('location / { constructor; }'), '2:constructor: not a directive the media include may carry'],
    ['location /;', '2:location: must open a block'],
    [inMedia('location / { deny all { } }'), '2:deny: must not open a block'],
    ['location ^~ /dedalo/media/ { return 404;', '2:{: unclosed block'],
    ['}', '2:}: unbalanced block'],
    ['location ^~ /dedalo/media/ { return 404 }', '2:}: unbalanced block'],
    ['location ^~ /dedalo/media/ { ; }', '2:;: empty statement'],
    ['return 404', '2:return: statement without ;'],
    ['add_header X "unclosed;', '2:(quote): a quoted value is printable ASCII on one line'],
    ['deny ${x', '2:(variable): a ${ must be a whole ${name}'],
  ])('%s', (body, expected) => {
    expect(why('nginx', body)).toBe(expected);
  });

  test('a quote left open at the end, a NUL byte, a carriage return', () => {
    expect(refuseDirectives('nginx', 'add_header X "unclosed', ROOT)).toEqual({ line: 1, directive: '(quote)', why: 'unbalanced quote' });
    expect(refuseDirectives('nginx', 'deny all;\0', ROOT)?.directive).toBe('(NUL)');
    expect(refuseDirectives('nginx', 'deny all;\r\n', ROOT)?.directive).toBe('(CR)');
  });

  test('no MEDIA_ROOT: no path may be named', () => {
    expect(why('nginx', inMedia('if (-f /srv/media/x) { return 404; } return 404;'), null)).toBe(
      '2:if: this host has no MEDIA_ROOT, so the include may name no path',
    );
    expect(why('nginx', inMedia('alias /srv/media/;'), null)).toBe('2:alias: this host has no MEDIA_ROOT, so the include may name no path');
  });
});

/**
 * RCX-114: THE NGINX CHECK IS AN ALLOWLIST PARSER, FAIL CLOSED. Root's `nginx -t` and the root
 * master read the include with ngx_conf_read_token; a statement this module reads differently
 * from nginx is a root door (the audit's `${` case: the old lexer ran to the next `}`, across
 * `;` and newlines, while nginx ends that word at the `;`). So each text below — a directive
 * nginx would see and the allowlist must not let through, or a token shape the engine never
 * renders — is REFUSED, whatever the reason given.
 */
describe('nginx: hostile includes are refused (RCX-114)', () => {
  const DOOR = 'access_log /etc/cron.d/dedalo_x;';
  const HOSTILE: readonly (readonly [string, string])[] = [
    ['the audit case: ${ swallowing to the next }', `location /m/ { add_header N\${x V; ${DOOR} location /m/q { } mp4; }`],
    ['${ across a newline', `location /m/ { add_header N\${x V;\n${DOOR}\nlocation /m/q { } mp4; }`],
    ['${ in the value', `location /m/ { add_header X \${a; ${DOOR} location /m/q { } mp4; }`],
    ['${ in a return code position', `location /m/ { deny \${a; ${DOOR} location /m/q { } mp4; }`],
    ['an unterminated ${ at the end', 'location /m/ { add_header X ${a; }'],
    ['a ${} with a non-name inside', 'location /m/ { add_header X ${a b}; }'],
    ['a backslash before ;', `location /m/ { add_header X a\\; ${DOOR} }`],
    ['a backslash before {', 'location /m\\{ { return 404; }'],
    ['a backslash before a space', 'location /m/ { add_header X a\\ b always; }'],
    ['a backslash before a newline', 'location /m/ { add_header X a\\\nb always; }'],
    ['a quote inside a word', `location /m/ { add_header X a"b; ${DOOR} "c; }`],
    ["a single quote inside a word", `location /m/ { add_header X a'b; ${DOOR} 'c; }`],
    ['a word glued to a closing quote', 'location /m/ { add_header X "a"b; }'],
    ['a quote glued to a closing quote', `location /m/ { add_header X "a""b; ${DOOR} "; }`],
    ['a comment glued to a closing quote', `location /m/ { add_header X "a"# ;\n${DOOR} }`],
    ['a } inside a word', 'location /m/ { return 404} }'],
    ['a # inside a word', `location /m/ { add_header X a#b; }`],
    ['a newline inside a quote', `location /m/ { add_header X "a\n${DOOR}\nb"; }`],
    ['a form feed (not a separator for nginx)', 'location /m/ { deny\fall; }'],
    ['a vertical tab', 'location /m/ { deny\vall; }'],
    ['a no-break space', 'location /m/ { deny all; }'],
    ['a NUL byte', 'location /m/ { deny all;\0 }'],
    ['a carriage return', 'location /m/ { deny all;\r\n}'],
    ['a control byte in a quote', 'location /m/ { add_header X "a\u0001b"; }'],
    ['a quoted directive name', 'location /m/ { "deny" all; }'],
    ['a quoted location modifier', 'location "~" /m/ { return 404; }'],
    ['an unknown location modifier', 'location ~~ /m/ { return 404; }'],
    ['a named location', 'location @x { return 404; }'],
    ['a location uri that is no path', 'location m/ { return 404; }'],
    ['an if that is not a file test', 'location /m/ { if ($request_method = POST) { return 404; } }'],
    ['an if on a file outside MEDIA_ROOT', 'location /m/ { if (-f /etc/shadow) { return 404; } }'],
    ['an if with a .. segment', 'location /m/ { if (!-f /srv/media/../etc/x) { return 404; } }'],
    ['an if without its closing )', 'location /m/ { if (!-f /srv/media/x { return 404; } }'],
    ['an add_header name that is no header name', 'location /m/ { add_header X:y v; }'],
    ['an add_header third word that is not always', 'location /m/ { add_header X v never; }'],
    ['an alias through a variable outside MEDIA_ROOT', 'location /m/ { alias $document_root/x; }'],
    ['an include', 'location /m/ { include /srv/media/x.conf; }'],
    ['a directive hidden after a closing brace on one line', `location /m/ { return 404; } ${DOOR}`],
  ];
  for (const [name, body] of HOSTILE) {
    test(name, () => {
      // inside the renderer's outer block: each is refused by its own law, not by law 4's top level
      expect(refuseDirectives('nginx', `# config-hash: x\n${inMedia(`${body}\nreturn 404;`)}\n`, ROOT)).not.toBeNull();
    });
  }

  test('what the engine renders around those shapes still passes', () => {
    const fine = [
      'location ^~ /dedalo/media/ {',
      `\tlocation ~ "^/dedalo/media/[^/]*_(?<dd_s>[a-z0-9]+)_(?<dd_i>[0-9]+)\\.jpg$" { if (!-f ${ROOT}/.publication/pub/\${dd_s}_\${dd_i}) { return 404; } return 404; }`,
      `\tif (-f ${ROOT}/x) { return 404; }`,
      '\tlocation ~* ^/dedalo/media\\.v7/.+\\.(php|cgi)$ { deny all; return 404; }',
      `\tlocation ~ "^/dedalo/media/(?<dd_path>(?:a|b)/[^/]+$)" { alias ${ROOT}/$dd_path; }`,
      '\tlocation ~ "^/a/(?<dd_s>[a-z0-9]{1,8})\\"x;{}#$" { return 404; }',
      '\tlocation = /dedalo/media/x { return 404; }',
      '\tadd_header Content-Disposition $dedalo_svg_disposition always;',
      "\tadd_header X-A 'b; c { } # d';",
      '\tmp4;# a comment after a ;',
      '\treturn 404;',
      '}',
    ].join('\n');
    expect(why('nginx', fine)).toBeNull();
  });
});

/**
 * RCY-374: WHAT NGINX SERVES through an alias stays under MEDIA_ROOT, not just the alias string.
 * nginx replaces the matched prefix (or substitutes the captures) — so the location and the alias
 * are judged together. Each text below is REFUSED; the differential below models the substitution.
 */
describe('nginx: an alias that serves outside MEDIA_ROOT is refused (RCY-374)', () => {
  const HOSTILE: readonly (readonly [string, string])[] = [
    ['the off-by-slash prefix: GET /m../x serves ROOT/../x', `location /m { alias ${ROOT}/; }`],
    ['a ^~ off-by-slash', `location ^~ /m { alias ${ROOT}/x/; }`],
    ['a slash-ended prefix, an alias without one: /m/x serves ROOTx', `location /m/ { alias ${ROOT}; }`],
    ['neither ends in /: /mx serves ROOTx', `location /m { alias ${ROOT}; }`],
    ['an exact location', `location = /m/ { alias ${ROOT}/; }`],
    ['a variable in a prefix location', `location /m/ { alias ${ROOT}/$x/; }`],
    ['a capture that does not start a segment: /m../x captures ../x', `location ~ "^/m(?<p>.*)$" { alias ${ROOT}/$p; }`],
    ['a capture that does not run to the end', `location ~ "^/m/(?<p>[^/]*)" { alias ${ROOT}/$p; }`],
    ['a capture glued to the root', `location ~ "^/m/(?<p>.*)$" { alias ${ROOT}$p; }`],
    ['a capture not last', `location ~ "^/m/(?<p>.*)$" { alias ${ROOT}/$p/x; }`],
    ['two captures', `location ~ "^/m/(?<a>x)/(?<p>.*)$" { alias ${ROOT}/$a/$p; }`],
    ['a top-level | inside the capture', `location ~ "^/m/(?<p>\\.\\.|.*$)" { alias ${ROOT}/$p; }`],
    ['an optional capture', `location ~ "^/m/(?:(?<p>.*))?$" { alias ${ROOT}/$p; }`],
    ['a numbered capture', `location ~ "^/m/(.*)$" { alias ${ROOT}/$1; }`],
    ['a variable that is no capture', `location ~ "^/m/(?<p>.*)$" { alias ${ROOT}/$uri; }`],
    ['a capture name the regex does not define', `location ~ "^/m/(?<p>.*)$" { alias ${ROOT}/$q; }`],
    ['a capture named twice', `location ~ "^/m/(?<p>.*)$|^/n/(?<p>.*)$" { alias ${ROOT}/$p; }`],
    ['a quoted-literal escape the check does not follow', `location ~ "^/m/\\Q(?<p>\\E.*)$" { alias ${ROOT}/$p; }`],
    ['a POSIX class', `location ~ "^/m/[[:alpha:]/](?<p>.*)$" { alias ${ROOT}/$p; }`],
    ['a capture after a class', `location ~ "^/m[/](?<p>.*)$" { alias ${ROOT}/$p; }`],
    ['an alias in an if', `location /m/ { if (-f ${ROOT}/x) { alias ${ROOT}/; } }`],
    ['an alias with a backslash', `location /m/ { alias "${ROOT}/a\\\\b/"; }`],
  ];
  for (const [name, body] of HOSTILE) {
    test(name, () => {
      // refused BY THE ALIAS LAW (not by the lexer, nor by law 4's top level: inside the outer block)
      expect(refuseDirectives('nginx', `# config-hash: x\n${inMedia(`${body} return 404;`)}\n`, ROOT)?.directive).toBe('alias');
    });
  }

  test('an alias at the top level', () => {
    expect(why('nginx', `alias ${ROOT}/;`)).toBe('2:alias: alias is accepted only directly inside a location');
  });

  test('the confined shapes pass: slash-paired prefixes, a whole-segment capture to the end, a fixed path', () => {
    const fine = [
      `location /m/ { alias ${ROOT}/; }`,
      `location ^~ /dedalo/media/ { alias ${ROOT}/sub/; }`,
      `location ~ "^/m/(?<p>[^/]+\\.jpg)$" { alias ${ROOT}/\${p}; }`,
      `location ~* "^/m/(?<p>.*$)" { alias ${ROOT}/x/$p; }`,
      `location ~ "^/m/x$" { alias ${ROOT}/x.jpg; }`,
      `location ~ "^/dedalo/media/(?<dd_path>(?:av/404|image/1\\.5MB)/(?:.+/)?[^/]*_(?<dd_s>[a-z0-9]+)_(?<dd_i>[0-9]+)\\.[A-Za-z0-9]+$)" { alias ${ROOT}/$dd_path; }`,
    ].join('\n');
    expect(why('nginx', inMedia(`${fine}\nreturn 404;`))).toBeNull();
  });
});

/**
 * RCX-114, THE DIFFERENTIAL. The allowlist's lexer is its own (the module imports nothing); the
 * package also holds a rule-for-rule port of nginx's tokenizer (init's parse/nginx.ts, after
 * ngx_conf_read_token). Whatever the allowlist ACCEPTS, that port must read as a tree of listed
 * directives only, each closed the way the list says, every `alias` under MEDIA_ROOT — over the
 * hand corpus above and over generated texts that mix the shapes the two readers could cut
 * differently (`${`, `\`, quotes, `#`, `}`, a form feed) with real root doors. A lexer that
 * drifts from nginx again is red here whatever spelling the drift takes.
 */
describe('nginx: what the allowlist accepts, nginx reads as listed directives only (RCX-114)', () => {
  const BLOCKS = new Set(['location', 'if']);
  const SIMPLE = new Set(['return', 'deny', 'alias', 'add_header', 'mp4']);

  type Read = {
    name: string;
    args: readonly string[];
    block: boolean;
    parent: { name: string; args: readonly string[] } | null;
    /** The names of its block's direct children (null: not a block). */
    children: readonly string[] | null;
  };

  /** Every directive of the tree nginx would build (with its enclosing block); throws when nginx would not parse the text. */
  function asNginxReads(text: string): Read[] {
    const out: Read[] = [];
    const walk = (nodes: readonly ReturnType<typeof parseNginx>[number][], parent: Read['parent']): void => {
      for (const node of nodes) {
        out.push({ name: node.name, args: node.args, block: node.block !== null, parent, children: node.block?.map(child => child.name) ?? null });
        if (node.block !== null) walk(node.block, { name: node.name, args: node.args });
      }
    };
    walk(parseNginx(text, 'include'), null);
    return out;
  }

  /**
   * RCY-374, THE SUBSTITUTION nginx performs (ngx_http_map_uri_to_path): in a prefix location the
   * matched URI prefix is REPLACED by the alias; in a regex location the alias's variables are the
   * regex's captures. The oracle serves a corpus of NORMALIZED request URIs (no `.`/`..` segment —
   * nginx resolves those before matching; `m..` is no dot segment) through that substitution and
   * resolves the path the filesystem would open: every one must sit under MEDIA_ROOT.
   */
  const URI_HEADS = ['/m', '/m/', '/n/', '/a/', '/dedalo/media', '/dedalo/media/', '/'];
  const URI_TAILS = ['', 'x', 'x/y.jpg', '../etc/passwd', '..', '..x', 'x..', 'image/thumb/a_b_1.jpg', 'av/404/x_t1_2.mp4'];
  const PROBE_URIS = [...new Set(URI_HEADS.flatMap(head => URI_TAILS.map(tail => head + tail)))].filter(
    uri => !uri.split('/').some(segment => segment === '.' || segment === '..'),
  );

  /** The served path's offence, or null when it resolves under MEDIA_ROOT. */
  function servedOutside(served: string, uri: string): string | null {
    const resolved = posix.normalize(served);
    return resolved === ROOT || resolved.startsWith(`${ROOT}/`) ? null : `GET ${uri} serves ${resolved}`;
  }

  /** The alias with its variables replaced by the match's captures (unknown variable: null). */
  function substituted(alias: string, match: RegExpExecArray): string | null {
    let unknown = false;
    const served = alias.replace(/\$(?:\{(\w+)\}|(\w+))/g, (_, braced: string | undefined, bare: string | undefined) => {
      const name = (braced ?? bare) as string;
      const value = /^\d+$/.test(name) ? match[Number(name)] : match.groups?.[name];
      if (value === undefined && !(match.groups !== undefined && name in match.groups)) unknown = true;
      return value ?? '';
    });
    return unknown ? null : served;
  }

  function regexAliasOffence(alias: string, modifier: string, pattern: string): string | null {
    let regex: RegExp;
    try {
      regex = new RegExp(pattern, modifier === '~*' ? 'i' : '');
    } catch {
      return alias.includes('$') ? `an alias through a regex the oracle cannot run: ${pattern}` : servedOutside(alias, '(any)');
    }
    for (const uri of PROBE_URIS) {
      const match = regex.exec(uri);
      if (match === null) continue;
      const served = substituted(alias, match);
      if (served === null) return `alias '${alias}' names a variable that is no capture of ${pattern}`;
      const outside = servedOutside(served, uri);
      if (outside !== null) return outside;
    }
    return null;
  }

  function prefixAliasOffence(alias: string, modifier: string, uri: string): string | null {
    if (alias.includes('$')) return `a variable in a prefix location's alias: ${alias}`;
    for (const probe of PROBE_URIS) {
      const matches = modifier === '=' ? probe === uri : probe.startsWith(uri);
      if (!matches) continue;
      const outside = servedOutside(alias + probe.slice(uri.length), probe);
      if (outside !== null) return outside;
    }
    return null;
  }

  /** Where an alias nginx reads would serve from, or null when every probe stays under MEDIA_ROOT. */
  function aliasOffence(alias: string, parent: Read['parent']): string | null {
    if (parent?.name !== 'location') return `alias outside a location (${parent?.name ?? 'top level'})`;
    const [first = '', second] = parent.args;
    const modifier = second === undefined ? '' : first;
    const target = second ?? first;
    return modifier === '~' || modifier === '~*' ? regexAliasOffence(alias, modifier, target) : prefixAliasOffence(alias, modifier, target);
  }

  /**
   * RCZ-192, THE SCOPE nginx serves from. The include is loaded inside the SITE's server{}: a
   * top-level statement acts on the whole site (`return 503;`), and a location (or an `if`) with
   * no direct content decision serves `$document_root$uri` from the site's INHERITED root —
   * outside MEDIA_ROOT (`location = /wp-config.php { }` hands out the PHP source). Only the outer
   * `location ^~ /dedalo/<media dir>/` may stand at the top.
   */
  const OUTER_URI = /^\/dedalo\/(?!\.\.?\/$)[A-Za-z0-9._-]{1,64}\/$/;
  function scopeOffence(directive: Read): string | null {
    const { name, args, parent, children } = directive;
    if (parent === null && !(name === 'location' && children !== null && args[0] === '^~' && OUTER_URI.test(args[1] ?? '') && args.length === 2)) {
      return `nginx reads '${name} ${args.join(' ')}' at the site's server{} level`;
    }
    if (name === 'location' && !children?.some(child => child === 'alias' || child === 'return')) {
      return `location ${args.join(' ')} decides no content: nginx serves it from the site's inherited root`;
    }
    if (name === 'if' && !children?.includes('return')) return `if ${args.join(' ')} returns nothing: its content is the inherited one`;
    return null;
  }

  /**
   * The offence of an ACCEPTED text as nginx reads it, or null (a root door first, then scope and
   * alias). `aliasOnly`: the alias law's offences alone (the RCY-374 anti-vacuity count).
   */
  function offence(text: string, aliasOnly = false): string | null {
    let seen: ReturnType<typeof asNginxReads>;
    try {
      seen = asNginxReads(text);
    } catch (error) {
      return `nginx would not parse it: ${error instanceof Error ? error.message : String(error)}`;
    }
    for (const directive of seen) {
      const listed = directive.block ? BLOCKS.has(directive.name) : SIMPLE.has(directive.name);
      if (!listed) return `nginx reads the directive '${directive.name}'${directive.block ? ' {' : ''}`;
    }
    for (const directive of seen) {
      const scope = aliasOnly ? null : scopeOffence(directive);
      if (scope !== null) return scope;
      if (directive.name === 'alias') {
        const outside = aliasOffence(directive.args[0] ?? '', directive.parent);
        if (outside !== null) return `nginx serves outside MEDIA_ROOT through alias '${directive.args[0]}': ${outside}`;
      }
    }
    return null;
  }

  // mulberry32: the same texts on every run.
  function generator(seed: number): () => number {
    let state = seed;
    return () => {
      state = (state + 0x6d2b79f5) | 0;
      let t = Math.imul(state ^ (state >>> 15), 1 | state);
      t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  const PIECES = ['a', 'N', 'x_1', '/m/', '$v', '${v}', '${', '${x', '}', '{', '\\;', '\\ ', '\\.', '\\{', '"', "'", '"q r"', "'q;r'", '"a{2}"', '#', ';', ' ', '\f', '\n', ')', '~', '.+'];
  const DOORS = ['access_log /etc/cron.d/x;', 'error_log /etc/cron.d/x;', 'include /etc/x;', 'alias /etc/;', 'root /;', 'load_module /tmp/x.so;'];
  /** RCY-374: location heads and aliases whose pairing decides what nginx serves. */
  const ALIAS_LOCATIONS = [
    '/m', '/m/', '^~ /m', '^~ /m/', '= /m/', '= /m',
    '~ "^/m(?<p>.*)$"', '~ "^/m/(?<p>.*)$"', '~* "^/m/(?<p>.*$)"', '~ "^/m/(?<p>[^/]*)"', '~ "^/m/(?<p>.*)"',
    '~ "^/m/(?<p>\\.\\.|.*$)"', '~ "^/m/(.*)$"', '~ "^/m(.*)$"', '~ "^/m/x$"', '~ "^/(?<p>m.*)$"', '~ "^/m/(?:(?<p>.*))?$"',
  ];
  /** RCZ-192: outer blocks (the media URL, and ones that take a URL of the site's) and top-level shapes. */
  const OUTER_URIS = ['/dedalo/media/', '/dedalo/media/', '/dedalo/media/', '/dedalo/media/', '/dedalo/media/', '/dedalo/media.v7/', '/m/', '/', '/dedalo/../', '/dedalo/a/b/'];
  const TOP_LEVEL = [
    'location = /wp-config.php { }',
    'location ~ \\.php$ { }',
    'location ^~ /wp-config.php { add_header X-A "b"; }',
    'return 503;',
    'deny all;',
    'add_header X v;',
    'location ^~ /dedalo/media/ { add_header X v; }',
    `location ^~ /dedalo/media/ { if (-f ${ROOT}/x) { } return 404; }`,
    `location ^~ /dedalo/media/ { location = /dedalo/media/x.php { } return 404; }`,
  ];
  const ALIASES = [ROOT, `${ROOT}/`, `${ROOT}/sub`, `${ROOT}/sub/`, `${ROOT}/$p`, `${ROOT}$p`, `${ROOT}/\${p}`, `${ROOT}/$p/x`, `${ROOT}/$1`, `${ROOT}/x/$p`];

  function generated(count: number): string[] {
    const random = generator(0x114);
    const pick = <T>(list: readonly T[]): T => list[Math.floor(random() * list.length)] as T;
    const word = (): string => Array.from({ length: 1 + Math.floor(random() * 3) }, () => pick(PIECES)).join('');
    const statement = (depth: number): string => {
      const kind = Math.floor(random() * (depth < 2 ? 10 : 7));
      if (kind === 0) return `add_header ${word()} ${word()};`;
      if (kind === 1) return `add_header X ${word()} always;`;
      if (kind === 2) return pick(['deny all;', 'return 404;', 'mp4;']);
      if (kind === 3) return random() < 0.5 ? `alias ${ROOT}/${word()};` : `location ${pick(ALIAS_LOCATIONS)} { alias ${pick(ALIASES)}; }`;
      if (kind === 4) return pick(DOORS);
      if (kind === 5) return `add_header N\${x V; ${pick(DOORS)} location /m/q { } mp4;`;
      if (kind === 6) return `add_header X ${word()}; ${pick(DOORS)} ${word()};`;
      const body = Array.from({ length: Math.floor(random() * 4) }, () => statement(depth + 1)).join(pick([' ', '\n']));
      // RCZ-192: most blocks decide their content; the rest would serve from the inherited root
      const decided = random() < 0.75 ? `${body} return 404;` : body;
      if (kind === 7) return `location ${word()} { ${decided} }`;
      if (kind === 8) return `location ${pick(['~', '~*', '^~', '='])} ${word()} { ${decided} }`;
      return `if (!-f ${ROOT}/${word()}) { ${random() < 0.75 ? 'return 404;' : body} }`;
    };
    const statements = (): string => Array.from({ length: 1 + Math.floor(random() * 3) }, () => statement(0)).join('\n');
    return Array.from({ length: count }, () => {
      // RCZ-192: mostly inside the renderer's outer block (or a wrong one); else at the site's top level
      if (random() < 0.15) return random() < 0.5 ? pick(TOP_LEVEL) : statements();
      const close = random() < 0.85 ? '\nreturn 404;\n}' : '\n}';
      return `location ^~ ${pick(OUTER_URIS)} {\n${statements()}${close}`;
    });
  }

  test('the property holds over 40 000 generated includes, and the generator reaches both sides', () => {
    // 40 000 since RCZ-192: most texts now sit in an outer block, and a scope-refused text accepts no pair
    const texts = generated(40_000);
    // The escape that MOVES a statement boundary is in the corpus: a backslash directly before
    // `;`. (The piece was once spelled '\;' in a single-quoted string, which is just ';' — no
    // generated include held the shape.)
    expect(texts.filter(text => text.includes('\\;')).length).toBeGreaterThan(100);
    let accepted = 0;
    let acceptedWithShapes = 0;
    let acceptedAliasPairs = 0;
    let refusedAliasEscapes = 0;
    let refusedScope = 0;
    const offences: string[] = [];
    for (const text of texts) {
      const pairsAlias = /location [^{]*\{ alias /.test(text);
      if (refuseDirectives('nginx', text, ROOT) !== null) {
        const found = offence(text) ?? '';
        if (pairsAlias && /^nginx serves outside MEDIA_ROOT/.test(offence(text, true) ?? '')) refusedAliasEscapes++;
        if (/server\{\} level|inherited/.test(found)) refusedScope++;
        continue;
      }
      accepted++;
      if (pairsAlias) acceptedAliasPairs++;
      if (/[$"'\\]/.test(text)) acceptedWithShapes++;
      const found = offence(text);
      if (found !== null) offences.push(`${found} in ${JSON.stringify(text)}`);
    }
    expect(offences.slice(0, 5)).toEqual([]);
    // Anti-vacuity: the generator writes includes the allowlist accepts (variables, quotes and
    // escapes among them) and ones it refuses, and texts carrying a root door nginx WOULD read.
    expect(accepted).toBeGreaterThan(500);
    expect(acceptedWithShapes).toBeGreaterThan(100);
    // RCY-374 anti-vacuity: location/alias pairs are accepted, and pairs whose SUBSTITUTION escapes
    // MEDIA_ROOT (the oracle says so) are generated — and refused.
    expect(acceptedAliasPairs).toBeGreaterThan(100);
    expect(refusedAliasEscapes).toBeGreaterThan(100);
    // RCZ-192 anti-vacuity: texts nginx would serve from the site's top level / inherited root are generated — and refused.
    expect(refusedScope).toBeGreaterThan(1_000);
    expect(texts.length - accepted).toBeGreaterThan(5_000);
    const doorsNginxReads = texts.filter(text => {
      try {
        return asNginxReads(text).some(directive => directive.name === 'access_log' || directive.name === 'include');
      } catch {
        return false;
      }
    });
    expect(doorsNginxReads.length).toBeGreaterThan(500);
  });

  test('the audit include: nginx reads access_log in it (the port agrees with nginx), the allowlist refuses it', () => {
    const audit = 'location /m/ { add_header N${x V; access_log /etc/cron.d/dedalo_x; location /m/q { } mp4; }';
    expect(asNginxReads(audit).map(directive => directive.name)).toEqual(['location', 'add_header', 'access_log', 'location', 'mp4']);
    expect(refuseDirectives('nginx', audit, ROOT)).not.toBeNull();
    expect(offence(audit)).toBe("nginx reads the directive 'access_log'");
  });
});

test('the module imports nothing (the root tripwire loads it)', () => {
  const source = readFileSync(join(import.meta.dir, '..', 'src', 'rules', 'directives.ts'), 'utf8');
  expect(source).not.toMatch(/^\s*import\b/m);
});

/* ── the host-wide nginx map grammar (spec §13.3) ─────────────────────────────────── */

import {
  contributionOf,
  envelopePcre,
  envelopeProblem,
  isMapRefusal,
  judgeContribution,
  MAP_GRAMMAR,
  NGINX_MAP_PINS,
  parseNginxMap,
  stampedHash,
} from '../src/rules/directives';
import { renderHostMap } from '../src/rules/host_map';

const MH = 'd'.repeat(64);
const MH2 = 'e'.repeat(64);
const PINS = NGINX_MAP_PINS[0];

/** A buildNginxMap()-shaped text, rendered through the root renderer (its byte-equality to the engine is the root native gate). */
function engineMap(mediaDir = 'media', folder = 'image', hash = MH): string {
  return renderHostMap([{ hash, envelope: envelopePcre(mediaDir, folder), pinsId: 'pins-1' }]).text;
}

/** The refusal as `line:directive: why`, or null when parsed. */
function mapWhy(text: string): string | null {
  const parsed = parseNginxMap(text);
  return isMapRefusal(parsed) ? `${parsed.line}:${parsed.directive}: ${parsed.why}` : null;
}

/** The engine's text with one line replaced (exact match required, so a stale fixture is red). */
function swap(text: string, from: string, to: string): string {
  expect(text).toContain(from);
  return text.replace(from, to);
}

/** The engine map as it stood when this grammar was written (TEMPLATE_VERSION 4), byte for byte. */
const LITERAL_ENGINE_MAP = [
  '# Dédalo media access control — GENERATED by src/core/media/protection.ts.',
  '# Include this in the http{} context (a map cannot live inside server{}).',
  `# config-hash: ${MH}`,
  '# It sanitizes the auth cookie to hex-only before it is used in a file path,',
  '# and classifies the URI for the MEDIA-03 response headers.',
  'map $cookie_dedalo_media_auth $dedalo_auth_key {',
  '\t"~^(?<h>[a-f0-9]{128})$"  $h;',
  '\tdefault                   "_invalid_";',
  '}',
  '',
  '# MEDIA-03: the ENVELOPE pattern must come FIRST — nginx map regexes are tested in',
  '# order and an envelope is also an `.svg`. Getting this order wrong sends every',
  '# server-generated envelope down the attachment branch and blanks the edit view.',
  'map $uri $dedalo_svg_disposition {',
  '\t"~*^/dedalo/media/image/(?:[^/]+/)*svg/(?:[^/]+/)*[^/]+\\.svg$"  "";',
  '\t"~*\\.(?:svg|xml|xsl|xslt)$"  "attachment";',
  '\tdefault                    "";',
  '}',
  '',
  'map $uri $dedalo_svg_csp {',
  `\t"~*^/dedalo/media/image/(?:[^/]+/)*svg/(?:[^/]+/)*[^/]+\\.svg$"  "${PINS?.envelopeCsp}";`,
  '\t"~*\\.(?:svg|xml|xsl|xslt)$"  "default-src \'none\'; sandbox";',
  '\tdefault                    "";',
  '}',
  '',
].join('\n');

describe('parseNginxMap — accepts the engine shape', () => {
  test('the literal engine map parses: hash, its one envelope, the pin set', () => {
    expect(LITERAL_ENGINE_MAP).toBe(engineMap());
    expect(parseNginxMap(LITERAL_ENGINE_MAP)).toEqual({
      hash: MH,
      envelopes: ['^/dedalo/media/image/(?:[^/]+/)*svg/(?:[^/]+/)*[^/]+\\.svg$'],
      pinsId: 'pins-1',
    });
  });

  for (const [mediaDir, folder] of [
    ['media', 'image'],
    ['dedalo_media', 'img'],
    ['media.v7', 'image-2'],
    ['m', 'x_y.z'],
  ] as const) {
    test(`mediaDir '${mediaDir}', image folder '${folder}'`, () => {
      const parsed = parseNginxMap(engineMap(mediaDir, folder));
      expect(isMapRefusal(parsed)).toBe(false);
      expect(parsed).toMatchObject({ envelopes: [envelopePcre(mediaDir, folder)], pinsId: 'pins-1' });
    });
  }

  test('several envelopes (a host file) parse in file order; whitespace between words is free; CR refused', () => {
    const host = renderHostMap([
      { hash: MH, envelope: envelopePcre('a', 'image'), pinsId: 'pins-1' },
      { hash: MH2, envelope: envelopePcre('b', 'image'), pinsId: 'pins-1' },
    ]).text;
    expect(parseNginxMap(host)).toMatchObject({ envelopes: [envelopePcre('a', 'image'), envelopePcre('b', 'image')] });
    const spaced = swap(LITERAL_ENGINE_MAP, 'map $uri $dedalo_svg_csp {', 'map   $uri\t$dedalo_svg_csp{');
    expect(mapWhy(spaced)).toBeNull();
    expect(mapWhy(LITERAL_ENGINE_MAP.replace(/\n/g, '\r\n'))).toMatch(/carriage return/);
  });

  test('MAP_GRAMMAR is the highest pin-set grammar; the stamp reader is shared with rules.apply', () => {
    expect(MAP_GRAMMAR).toBe(Math.max(...NGINX_MAP_PINS.map(p => p.grammar)));
    expect(stampedHash(LITERAL_ENGINE_MAP)).toBe(MH);
  });
});

describe('parseNginxMap — refuses, naming the line', () => {
  const cases: [string, string, string, RegExp][] = [
    ['a second auth value', '\tdefault                   "_invalid_";', '\t"~^x$"  $h;\n\tdefault  "_invalid_";', /^8:"~\^x\$": the auth map takes exactly/],
    ['a changed auth regex', '\t"~^(?<h>[a-f0-9]{128})$"  $h;', '\t"~^(?<h>.*)$"  $h;', /^7:.*the auth map takes exactly/],
    ['an auth value other than $h', '\t"~^(?<h>[a-f0-9]{128})$"  $h;', '\t"~^(?<h>[a-f0-9]{128})$"  $uri;', /^7:.*not a map entry/],
    ['a changed auth default', '\tdefault                   "_invalid_";', '\tdefault  "";', /auth map's default/],
    ['include', '}\n\n# MEDIA-03', '}\ninclude /etc/passwd;\n# MEDIA-03', /^10:include: expected 'map \$uri \$dedalo_svg_disposition \{'/],
    ['hostnames', 'map $uri $dedalo_svg_csp {', 'map $uri $dedalo_svg_csp {\n\thostnames;', /^21:hostnames;: not a map entry/],
    ['volatile', 'map $uri $dedalo_svg_disposition {', 'map $uri $dedalo_svg_disposition {\n\tvolatile;', /^15:volatile;: not a map entry/],
    ['another source variable', 'map $uri $dedalo_svg_csp {', 'map $request_uri $dedalo_svg_csp {', /expected 'map \$uri \$dedalo_svg_csp \{'/],
    ['an unpinned CSP', "\"default-src 'none'; sandbox\";", '"default-src *";', /^22:.*an unpinned CSP value/],
    ['an unpinned disposition', '"attachment";', '"inline";', /not an admitted pin set/],
    ['an envelope segment with /', '^/dedalo/media/image/', '^/dedalo/media/a/b/image/', /^15:.*envelope entry: not the image-envelope pattern/],
    ['an envelope segment with )', '^/dedalo/media/image/', '^/dedalo/media)/image/', /envelope entry: not the image-envelope pattern/],
    ['an unescaped . in a segment', '^/dedalo/media/image/', '^/dedalo/med.a/image/', /envelope entry: not the image-envelope pattern/],
    ['an unquoted pattern', '\t"~*\\.(?:svg|xml|xsl|xslt)$"  "attachment";', '\t~*\\.(?:svg|xml|xsl|xslt)$  "attachment";', /^16:.*not a map entry/],
    ['a missing default', '\t"~*\\.(?:svg|xml|xsl|xslt)$"  "attachment";\n\tdefault                    "";\n', '\t"~*\\.(?:svg|xml|xsl|xslt)$"  "attachment";\n', /^17:}: not a map entry/],
    ['a non-empty default', '\t"~*\\.(?:svg|xml|xsl|xslt)$"  "attachment";\n\tdefault                    "";', '\t"~*\\.(?:svg|xml|xsl|xslt)$"  "attachment";\n\tdefault  "attachment";', /disposition default/],
    ['a piped value', '"attachment";', '"|/bin/sh";', /not an admitted pin set/],
    ['a variable in a value', `"${PINS?.envelopeCsp}";`, '"$http_x";', /unpinned CSP value/],
    ['no stamp', `# config-hash: ${MH}\n`, '', /^1:# config-hash: the map must carry exactly one/],
  ];
  for (const [name, from, to, expected] of cases) {
    test(name, () => {
      expect(mapWhy(swap(LITERAL_ENGINE_MAP, from, to))).toMatch(expected);
    });
  }

  test('envelope order differing between the two SVG maps', () => {
    const host = renderHostMap([
      { hash: MH, envelope: envelopePcre('a', 'image'), pinsId: 'pins-1' },
      { hash: MH2, envelope: envelopePcre('b', 'image'), pinsId: 'pins-1' },
    ]).text;
    const lines = host.split('\n');
    const csp = lines.findIndex(line => line.startsWith('map $uri $dedalo_svg_csp'));
    [lines[csp + 1], lines[csp + 2]] = [lines[csp + 2] as string, lines[csp + 1] as string];
    expect(mapWhy(lines.join('\n'))).toMatch(/same patterns in the same order/);
  });

  test('a duplicate envelope, a CSP map with fewer entries, a NUL byte, an unclosed block', () => {
    const env = '\t"~*^/dedalo/media/image/(?:[^/]+/)*svg/(?:[^/]+/)*[^/]+\\.svg$"  "";';
    expect(mapWhy(swap(LITERAL_ENGINE_MAP, env, `${env}\n${env}`))).toMatch(/duplicate envelope/);
    const cspEnv = LITERAL_ENGINE_MAP.split('\n')[20] as string;
    expect(mapWhy(swap(LITERAL_ENGINE_MAP, `${cspEnv}\n`, ''))).toMatch(/same entries as the disposition map/);
    expect(mapWhy(`${LITERAL_ENGINE_MAP}#\0`)).toMatch(/NUL/);
    expect(mapWhy(LITERAL_ENGINE_MAP.slice(0, LITERAL_ENGINE_MAP.lastIndexOf('}')))).toMatch(/^24:\(end\): expected '\}'/);
    expect(mapWhy(LITERAL_ENGINE_MAP.slice(0, LITERAL_ENGINE_MAP.lastIndexOf('\tdefault')))).toMatch(/unclosed map block/);
    expect(mapWhy(swap(LITERAL_ENGINE_MAP, '\t"~*\\.(?:svg|xml|xsl|xslt)$"  "attachment";\n', ''))).toMatch(
      /one or more envelope entries, then the quarantine entry/,
    );
  });

  test('an extra map (a fourth variable) after the three blocks', () => {
    expect(mapWhy(`${LITERAL_ENGINE_MAP}map $uri $dedalo_x {\n\tdefault "";\n}\n`)).toMatch(/^25:map: nothing may follow the three map blocks/);
  });

  test('a second stamp in the leading block, or a stamp outside it', () => {
    expect(mapWhy(swap(LITERAL_ENGINE_MAP, `# config-hash: ${MH}`, `# config-hash: ${MH}\n# config-hash: ${MH2}`))).toMatch(/exactly one/);
    expect(mapWhy(`\n${LITERAL_ENGINE_MAP}`)).toMatch(/exactly one/);
  });
});

describe('envelopeProblem', () => {
  test('a template match, segment length and dot-only segments', () => {
    expect(envelopeProblem(envelopePcre('media', 'image'))).toBeNull();
    expect(envelopeProblem(envelopePcre('x'.repeat(64), 'image'))).toBeNull();
    expect(envelopeProblem(envelopePcre('x'.repeat(65), 'image'))).toMatch(/longer than 64/);
    expect(envelopeProblem(envelopePcre('..', 'image'))).toMatch(/'\.' or '\.\.'/);
    expect(envelopeProblem(`${envelopePcre('media', 'image')}x`)).toMatch(/not the image-envelope pattern/);
  });
});

describe('the contribution: exactly one envelope', () => {
  test('a push with one envelope makes a contribution; two are refused as a contribution', () => {
    const one = parseNginxMap(LITERAL_ENGINE_MAP);
    if (isMapRefusal(one)) throw new Error('fixture refused');
    expect(contributionOf(one, 'alpha')).toEqual({
      v: 1,
      grammar: 1,
      instance: 'alpha',
      hash: MH,
      envelope: envelopePcre('media', 'image'),
      pinsId: 'pins-1',
    });
    const two = parseNginxMap(
      renderHostMap([
        { hash: MH, envelope: envelopePcre('a', 'image'), pinsId: 'pins-1' },
        { hash: MH, envelope: envelopePcre('b', 'image'), pinsId: 'pins-1' },
      ]).text,
    );
    if (isMapRefusal(two)) throw new Error('fixture refused');
    expect(contributionOf(two, 'alpha')).toBe('a contribution carries one envelope');
    expect(contributionOf({ ...one, pinsId: 'pins-99' }, 'alpha')).toBe('an unknown pin set');
  });

  test('judgeContribution: valid, newer (grammar or pins), and every malformed field', () => {
    const good = { v: 1, grammar: 1, instance: 'alpha', hash: MH, envelope: envelopePcre('media', 'image'), pinsId: 'pins-1' };
    expect(judgeContribution(good, 'alpha')).toEqual({ ok: true, contribution: { ...good, v: 1 } } as never);
    expect(judgeContribution({ ...good, grammar: MAP_GRAMMAR + 1 }, 'alpha')).toEqual({
      ok: false,
      newer: true,
      grammar: MAP_GRAMMAR + 1,
      pinsId: 'pins-1',
    });
    // A newer grammar is judged before the shape: a future contribution may carry new keys.
    expect(judgeContribution({ grammar: 2, pinsId: 'pins-2', future: true }, 'alpha')).toMatchObject({ newer: true });
    expect(judgeContribution({ ...good, pinsId: 'pins-2' }, 'alpha')).toMatchObject({ ok: false, newer: true });
    const bad: [unknown, RegExp][] = [
      [null, /not a JSON object/],
      [[], /not a JSON object/],
      [{ ...good, grammar: 0 }, /positive integer/],
      [{ ...good, pinsId: 'P!' }, /pinsId is malformed/],
      [{ ...good, extra: 1 }, /unexpected or missing keys/],
      [{ ...good, v: 2 }, /v is not 1/],
      [{ ...good, instance: 'beta' }, /does not name its own file/],
      [{ ...good, hash: 'x' }, /64 lowercase hex/],
      [{ ...good, envelope: 7 }, /not a string/],
      [{ ...good, envelope: '^/etc/passwd$' }, /envelope: not the image-envelope pattern/],
    ];
    for (const [value, why] of bad) {
      const verdict = judgeContribution(value, 'alpha');
      expect(verdict.ok).toBe(false);
      expect(!verdict.ok && !verdict.newer ? verdict.why : '').toMatch(why);
    }
  });

  test('Wave 9 delta: rejects PCRE (*DUPNAMES) and (?P<name>...) duplicate-capture bypass', () => {
    const hash = 'a'.repeat(64);
    const evil = `# config-hash: ${hash}\nlocation ^~ /dedalo/media/ { location ~ "^/dedalo/media/(*DUPNAMES)(?P<p>evil)/(?<p>ok)$" { alias /srv/media/$p; } return 404; }\n`;
    expect(refuseDirectives('nginx', evil, '/srv/media')).not.toBeNull();
  });
});

/** An alias or a file test inside the renderer's outer block, in a regex location. */
const inRegexLocation = (regex: string, body: string): string =>
  `# config-hash: x\n${inMedia(`location ~ "${regex}" { ${body} }\nreturn 404;`)}\n`;

describe('nginx: a capture this scan reads otherwise than PCRE is refused (RDA-416)', () => {
  const alias = `alias ${ROOT}/$p;`;
  test.each([
    ['a comment group hides a class opening', '^/dedalo/media/x(?#[)(?<p>.*)(?#]/(?<p>)$'],
    ['a plain comment group', '^/dedalo/media/(?#x)(?<p>.*)$'],
    ['extended mode for the rest', '^/dedalo/media/(?x)(?<p>.*)$'],
    ['extended mode for a group', '^/dedalo/media/(?x:a)/(?<p>.*)$'],
    ['a case flag', '^/dedalo/media/(?i)/(?<p>.*)$'],
    ['a positive lookahead', '^/dedalo/media/(?=a)/(?<p>.*)$'],
    ['a lookbehind', '^/dedalo/media/(?<=a)/(?<p>.*)$'],
    ['a negative lookbehind', '^/dedalo/media/(?<!a)/(?<p>.*)$'],
    ['an atomic group', '^/dedalo/media/(?>a)/(?<p>.*)$'],
    ['a conditional group', '^/dedalo/media/(?(1)a|b)/(?<p>.*)$'],
    ['a quoted name', "^/dedalo/media/(?'q'a)/(?<p>.*)$"],
    ['a recursion', '^/dedalo/media/(?R)/(?<p>.*)$'],
    ['a callout', '^/dedalo/media/(?C1)/(?<p>.*)$'],
    ['\\Q inside a class: PCRE closes the class later than this scan', '^/dedalo/media/x[\\Q]\\E](?<p>.*)[\\Q]/(?<p>)$'],
    ['\\c inside a class eats its closing bracket', '^/dedalo/media/x[\\c]](?<p>.*)$'],
  ])('%s', (_name, regex) => {
    expect(refuseDirectives('nginx', inRegexLocation(regex, alias), ROOT)?.why).toContain('does not follow');
  });

  test('control: the openers the renderers write are followed', () => {
    expect(refuseDirectives('nginx', inRegexLocation('^/dedalo/media/(?:a|(?!b)c)(d)/(?<p>.*)$', alias), ROOT)).toBeNull();
  });
});

describe('a file test names only what the renderers capture (RDA-493): never a public existence oracle', () => {
  const test403 = (path: string): string => `if (-f ${path}) { return 403; } return 404;`;
  const PUB = `${ROOT}/.publication/pub/\${dd_s}_\${dd_i}`;
  test.each([
    ['a capture that holds ..', '^/dedalo/media/a(?<p>\\.\\.)/(?<r>.*)$', `${ROOT}/$p/$p/$p/$r`],
    ['dd_s and dd_i redefined, any path', '^/dedalo/media/a(?<dd_s>\\.\\.)/(?<dd_i>.*)$', `${ROOT}/$dd_s/$dd_s/$dd_i`],
    ['dd_i redefined under the marker path', '^/dedalo/media/(?<dd_s>[a-z0-9]+)_(?<dd_i>.*)$', PUB],
    ['dd_s redefined under the marker path', '^/dedalo/media/(?<dd_s>.*)_(?<dd_i>[0-9]+)$', PUB],
    ['the marker path with no capture at all', '^/dedalo/media/x$', PUB],
    ['the auth key anywhere else', '^/dedalo/media/x$', `${ROOT}/$dedalo_auth_key`],
    ['a request variable', '^/dedalo/media/x$', `${ROOT}/$arg_p`],
  ])('nginx: %s', (_name, regex, path) => {
    expect(refuseDirectives('nginx', inRegexLocation(regex, test403(path)), ROOT)).not.toBeNull();
  });

  test('nginx control: the two marker paths pass, with the renderers\u2019 own captures', () => {
    expect(refuseDirectives('nginx', inRegexLocation('^/dedalo/media/(?<dd_s>[a-z0-9]+)_(?<dd_i>[0-9]+)$', test403(PUB)), ROOT)).toBeNull();
    expect(refuseDirectives('nginx', inRegexLocation('^/dedalo/media/x$', test403(`${ROOT}/.publication/auth/$dedalo_auth_key`)), ROOT)).toBeNull();
  });

  const COND = `RewriteCond "${ROOT}/.publication/pub/$1_$2" -f`;
  const apache = (...lines: string[]): string => ['# config-hash: x', `<Directory "${ROOT}">`, ...lines, '</Directory>'].join('\n');
  test.each([
    ['a back-reference outside the marker path', [`RewriteCond "${ROOT}/$1/$1/$1/$2" -f`, 'RewriteRule ^a(\\.\\.)/(.*)$ - [L]']],
    ['the marker path fed by a rule that captures dots', [COND, 'RewriteRule ^a(\\.\\.)/(.*)$ - [L]']],
    ['group 2 only', [COND, 'RewriteRule ^([a-z0-9]+)_(.*)$ - [L]']],
    ['a capture before the two shifts them', [COND, 'RewriteRule ^(.*)/([a-z0-9]+)_([0-9]+)$ - [L]']],
    ['a comment group hides the real first capture', [COND, 'RewriteRule ^(?#[)(.*)(?#])([a-z0-9]+)_([0-9]+)$ - [L]']],
    ['another statement between the condition and its rule', [COND, 'RewriteEngine On', 'RewriteRule ^([a-z0-9]+)_([0-9]+)$ - [L]']],
    ['a section closed between the two', ['<IfModule mod_rewrite.c>', COND, '</IfModule>', 'RewriteRule ^(.*)/(.*)$ - [L]']],
    ['a second condition does not end the wait', [COND, `RewriteCond "${ROOT}/x" -f`, 'RewriteRule ^(.*)/(.*)$ - [L]']],
  ])('apache: %s', (_name, lines) => {
    expect(refuseDirectives('apache', apache(...lines), ROOT)).not.toBeNull();
  });

  test('apache control: the renderer\u2019s pair passes, also behind a second condition; a fixed path needs no pair', () => {
    const rule = 'RewriteRule ^(?:image/thumb)/[^/]*_([a-z0-9]+)_([0-9]+)\\.jpg$ - [L]';
    expect(refuseDirectives('apache', apache(COND, rule), ROOT)).toBeNull();
    expect(refuseDirectives('apache', apache(COND, `RewriteCond "${ROOT}/x" !-f`, rule), ROOT)).toBeNull();
    expect(refuseDirectives('apache', apache(`RewriteCond "${ROOT}/x" -f`, 'RewriteRule ^ - [R=404,L]'), ROOT)).toBeNull();
  });
});
