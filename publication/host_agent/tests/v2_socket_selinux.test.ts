/**
 * Q6 (owner ruling 2026-12-17, RCZ-049) — httpd_t reaches v2's unix socket under SELinux, with NO
 * new domain (the 2026-10-09 decision stands): a dedicated file type on the instance's socket tree
 * (selinux.ts row Y, a file context of the instance's import) and, in the provisioner's policy
 * module, exactly the rules httpd and systemd need on it plus httpd_t's connectto on v2's domain
 * (unconfined_service_t). Held off-host on the RENDERED text: the .cil body and the import lines.
 * The EL drill that proves them on a real policy is OWED (spec §9.11).
 */
import { describe, expect, test } from 'bun:test';
import { derive } from '../src/provision/layout';
import { fcontextEntry, IMPORT_LINE_PATTERN, importLines, restoreconTargets, selinuxRules, SELINUX_TYPES } from '../src/provision/selinux';
import { renderSelinuxModule, selinuxModuleBody, V2_DOMAIN, V2_RUN_TYPE } from '../src/provision/selinux_module';
import { unixDeclaration } from './fixtures/provision_declaration';

describe('the socket tree has its own type (row Y)', () => {
  test("one recursive rule on the instance's socket directory, never on the shared base", () => {
    const layout = derive(unixDeclaration());
    const rows = selinuxRules(layout).filter(r => r.type === V2_RUN_TYPE);
    expect(rows).toEqual([
      { row: 'Y', path: '/run/dedalo_publication_v2/test', fileType: 'a', type: V2_RUN_TYPE, recursive: true, spec: '/run/dedalo_publication_v2/test(/.*)?' },
    ]);
    expect(SELINUX_TYPES).toContain(V2_RUN_TYPE);
    expect(selinuxRules(layout).some(r => r.path === '/run/dedalo_publication_v2')).toBe(false);
    const [line] = importLines([fcontextEntry(rows[0] as (typeof rows)[number])]);
    expect(line).toBe(`fcontext -a -f a -t ${V2_RUN_TYPE} '/run/dedalo_publication_v2/test(/.*)?'`);
    expect(IMPORT_LINE_PATTERN.test(line as string)).toBe(true);
    // restorecon relabels it when it exists (a running v2); a missing one is filtered by the callers.
    expect(restoreconTargets(layout)).toContainEqual({ path: '/run/dedalo_publication_v2/test', recursive: true });
  });
});

describe('the policy module grants httpd the socket and nothing wider', () => {
  const body = selinuxModuleBody();
  const rules = body.split('\n').filter(line => line.startsWith('(allow '));

  test('the type is a normal file type of the module', () => {
    for (const line of [
      `(type ${V2_RUN_TYPE})`,
      `(roletype object_r ${V2_RUN_TYPE})`,
      `(typeattributeset file_type (${V2_RUN_TYPE}))`,
      `(typeattributeset non_security_file_type (${V2_RUN_TYPE}))`,
      `(typeattributeset non_auth_file_type (${V2_RUN_TYPE}))`,
    ]) {
      expect(body.split('\n')).toContain(line);
    }
  });

  test('httpd_t: search the tree, write the socket file, connectto v2’s domain — and no other httpd rule', () => {
    expect(V2_DOMAIN).toBe('unconfined_service_t');
    expect(rules.filter(line => line.startsWith('(allow httpd_t '))).toEqual([
      `(allow httpd_t ${V2_RUN_TYPE} (dir (getattr open search)))`,
      `(allow httpd_t ${V2_RUN_TYPE} (sock_file (getattr write)))`,
      '(allow httpd_t unconfined_service_t (unix_stream_socket (connectto)))',
    ]);
  });

  test('init_t: creates and removes the runtime directories (and the socket left in one)', () => {
    expect(rules).toContain(`(allow init_t ${V2_RUN_TYPE} (dir (getattr open read search create write add_name remove_name rmdir setattr)))`);
    expect(rules).toContain(`(allow init_t ${V2_RUN_TYPE} (sock_file (getattr unlink)))`);
  });

  test('no domain is defined (the 2026-10-09 decision): every declared type is a file type', () => {
    const declared = body.split('\n').filter(line => line.startsWith('(type ')).map(line => line.slice(6, -1));
    for (const type of declared) expect(body).toContain(`(typeattributeset file_type (${type}))`);
    expect(body).not.toMatch(/\(typeattributeset domain|\(typetransition|\(boolean /);
  });

  test('the stamped source carries it (what provision apply writes and semodule installs)', () => {
    expect(renderSelinuxModule()).toContain('(allow httpd_t unconfined_service_t (unix_stream_socket (connectto)))');
  });
});
