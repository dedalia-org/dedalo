/**
 * parse/accounts.ts — passwd/group (getent), nsswitch, sssd's domains, the engine group's sole
 * member (spec §3.2 rows NSS and Accounts; §4.3 host.nss, account.engine_group). The getent
 * dumps and nsswitch.conf are captured (Debian files+systemd; EL 9 authselect `sss files systemd`;
 * EL 10 without sssd: `files systemd`, group `files [SUCCESS=merge] systemd`).
 */
import { describe, expect, test } from 'bun:test';
import { groupHolders, nssFilesOnly, parseGroup, parseNsswitch, parsePasswd, parseStatusGroups, sssdHasDomains } from '../src/provision/init/parse/accounts';
import { fixture } from './fixtures/init/load';

describe('passwd and group', () => {
  for (const host of ['debian12', 'rocky9', 'rocky10', 'ubuntu2404', 'ubuntu2604']) {
    test(`captured ${host}: root is uid 0, the web account is there`, () => {
      const users = parsePasswd(fixture(`captured/${host}/getent_passwd.txt`));
      const groups = parseGroup(fixture(`captured/${host}/getent_group.txt`));
      expect(users[0]).toMatchObject({ name: 'root', uid: 0, gid: 0, home: '/root' });
      const web = host.startsWith('rocky') ? 'apache' : 'www-data';
      expect(users.some(user => user.name === web)).toBe(true);
      expect(groups.find(group => group.name === 'root')).toMatchObject({ gid: 0 });
    });
  }

  test('supplementary members are split; an empty member list is empty', () => {
    const groups = parseGroup(fixture('typed/accounts/group_members.txt'));
    expect(groups.find(group => group.name === 'engine_shared')?.members).toEqual(['dedalo', 'www-data']);
    expect(groups.find(group => group.name === 'engine_empty')?.members).toEqual([]);
  });

  test('a short line or a non-numeric id throws (a half-read database is not a database)', () => {
    expect(() => parsePasswd('root:x:0:0:root:/root\n')).toThrow('6 fields, not 7');
    expect(() => parsePasswd('root:x:zero:0:root:/root:/bin/sh\n')).toThrow("id 'zero'");
    expect(() => parseGroup('root:x:0\n')).toThrow('3 fields, not 4');
    expect(parsePasswd('# comment\n\n')).toEqual([]);
  });
});

describe('NSS (host.nss)', () => {
  test('Debian (captured): files systemd → files-only', () => {
    const sources = parseNsswitch(fixture('captured/debian12/nsswitch.conf'));
    expect(sources).toEqual({ passwd: ['files', 'systemd'], group: ['files', 'systemd'] });
    expect(nssFilesOnly(sources.passwd, false)).toBe(true);
  });

  test('EL authselect (captured): sss files systemd → files-only only while sssd has no domain', () => {
    const sources = parseNsswitch(fixture('captured/rocky9/nsswitch.conf'));
    expect(sources.passwd).toEqual(['sss', 'files', 'systemd']);
    expect(nssFilesOnly(sources.passwd, sssdHasDomains(fixture('typed/accounts/sssd_no_domains.conf')))).toBe(true);
    expect(nssFilesOnly(sources.passwd, sssdHasDomains(fixture('typed/accounts/sssd_domains.conf')))).toBe(false);
  });

  test('EL 10 (captured, no sssd): files systemd, the [SUCCESS=merge] action dropped → files-only', () => {
    const sources = parseNsswitch(fixture('captured/rocky10/nsswitch.conf'));
    expect(sources).toEqual({ passwd: ['files', 'systemd'], group: ['files', 'systemd'] });
    expect(nssFilesOnly(sources.group, false)).toBe(true);
  });

  test('ldap is never files-only; [STATUS=action] items are dropped; a missing line is files', () => {
    const sources = parseNsswitch(fixture('typed/accounts/nsswitch_ldap.conf'));
    expect(sources.passwd).toEqual(['files', 'ldap']);
    expect(nssFilesOnly(sources.passwd, false)).toBe(false);
    expect(parseNsswitch('hosts: files dns\n')).toEqual({ passwd: ['files'], group: ['files'] });
    expect(nssFilesOnly(['compat'], true)).toBe(true);
  });

  test('sssd: a domains= line, or any [domain/…] section, counts; commented and empty do not', () => {
    expect(sssdHasDomains(fixture('typed/accounts/sssd_no_domains.conf'))).toBe(false);
    expect(sssdHasDomains(fixture('typed/accounts/sssd_domains.conf'))).toBe(true);
    expect(sssdHasDomains(fixture('typed/accounts/sssd_section_only.conf'))).toBe(true);
    expect(sssdHasDomains('[sssd]\ndomains =\n')).toBe(false);
    expect(sssdHasDomains('[nss]\ndomains = x\n')).toBe(false);
    expect(sssdHasDomains('')).toBe(false);
  });
});

describe('who holds a group: primary by gid or a supplementary member', () => {
  const users = parsePasswd(fixture('typed/accounts/passwd_members.txt'));
  const groups = parseGroup(fixture('typed/accounts/group_members.txt'));

  test('each holder once, sorted; an empty group is empty; an absent one is null', () => {
    expect(groupHolders('engine_alone', users, groups)).toEqual(['dedalo']);
    // `dedalo`: dedalo's primary group, and intruder's (gid 1001) too.
    expect(groupHolders('dedalo', users, groups)).toEqual(['dedalo', 'intruder']);
    expect(groupHolders('engine_shared', users, groups)).toEqual(['dedalo', 'www-data']);
    // www-data: its own primary, plus the supplementary member museum (the measured host's shape).
    expect(groupHolders('www-data', users, groups)).toEqual(['museum', 'www-data']);
    expect(groupHolders('engine_empty', users, groups)).toEqual([]);
    expect(groupHolders('nope', users, groups)).toBeNull();
  });
});

describe('/proc/<pid>/status: the groups a running process holds', () => {
  test('the effective gid and the supplementary groups, once each', () => {
    expect(parseStatusGroups('Name:\tbun\nUid:\t1001\t1001\t1001\t1001\nGid:\t1001\t1002\t1001\t1001\nGroups:\t1001 986 33 \n')).toEqual([33, 986, 1001, 1002]);
    // No supplementary group at all (the line is there, empty).
    expect(parseStatusGroups('Gid:\t1001\t1001\t1001\t1001\nGroups:\t\nNStgid:\t7\n')).toEqual([1001]);
  });
  test('not a status text: null, never an empty list (unknown is not "holds nothing")', () => {
    expect(parseStatusGroups('')).toBeNull();
    expect(parseStatusGroups('VmRSS: 12 kB\n')).toBeNull();
  });
});
