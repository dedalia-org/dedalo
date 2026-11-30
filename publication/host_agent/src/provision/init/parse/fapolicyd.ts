/**
 * DISCOVERY: fapolicyd's configuration (`/etc/fapolicyd/fapolicyd.conf`, fapolicyd.conf(5)). The
 * guided install JUDGES one key (§4.3 `host.fapolicyd_mounts`):
 *
 *   - `allow_filesystem_mark` — `0` (the default) marks MOUNTS, so fapolicyd never sees what a
 *     process in its own mount namespace opens: every publication-host unit (ProtectSystem=,
 *     ProtectHome=, PrivateTmp=) runs unchecked, whatever its rules say (measured, RHEL 9.8);
 *     `1` marks the filesystems and checks them.
 *
 * `trust` (the trust backends) and `integrity` (how a TRUSTED file is re-checked) are parsed and
 * reported as facts only: Dédalo adds nothing to the trust database (C7 campaign 2026-11-30 — a
 * rule file by directory, fapolicyd_rules.ts), so neither decides anything for it.
 *
 * `key = value` lines, `#` comments; the last assignment wins; an absent key is fapolicyd's own
 * default. PURE, ZERO-DEPENDENCY.
 */

export interface FapolicydConf {
  /** The `trust` backends, in order; fapolicyd's default when the key is absent. */
  readonly trust: readonly string[];
  /** The `integrity` mode; `none` (fapolicyd's default) when absent. */
  readonly integrity: string;
  /** `allow_filesystem_mark = 1`; false (fapolicyd's default 0) when absent or anything else. */
  readonly filesystemMark: boolean;
}

/** fapolicyd's own defaults (fapolicyd.conf(5)). */
export const FAPOLICYD_DEFAULTS: FapolicydConf = Object.freeze({ trust: Object.freeze(['rpmdb', 'file']), integrity: 'none', filesystemMark: false });

export function parseFapolicydConf(text: string): FapolicydConf {
  let trust: readonly string[] = FAPOLICYD_DEFAULTS.trust;
  let integrity = FAPOLICYD_DEFAULTS.integrity;
  let filesystemMark = FAPOLICYD_DEFAULTS.filesystemMark;
  for (const raw of text.split('\n')) {
    const line = raw.replace(/#.*$/, '').trim();
    const cut = line.indexOf('=');
    if (cut <= 0) continue;
    const key = line.slice(0, cut).trim();
    const value = line.slice(cut + 1).trim();
    if (key === 'trust') {
      trust = Object.freeze(
        value
          .split(',')
          .map(part => part.trim())
          .filter(part => part !== ''),
      );
    } else if (key === 'integrity') integrity = value;
    else if (key === 'allow_filesystem_mark') filesystemMark = value === '1';
  }
  return Object.freeze({ trust, integrity, filesystemMark });
}
