/**
 * CAN THE WEB SERVER'S ACCOUNT PASS A DIRECTORY? — the kernel's own answer, computed (C10 campaign
 * 2026-12-01, all three VMs; C9 F4 / C8 S1 F1 before it).
 *
 * The generated media rules make the web server (its account: www-data on Debian/Ubuntu, apache or
 * nginx on EL) stat `.publication/pub/<record>`: it must SEARCH every directory from `/` down to
 * that marker directory, or every media file answers 404. `provision init` (root) asks the kernel
 * AS that account. The agent cannot switch identity — it is an unprivileged, sandboxed account —
 * so it used to read only the mode bits for "others", and the panel stayed UNKNOWN after the
 * operator ran the setfacl lines init printed, or put the web account in the directory's group.
 *
 * What the kernel decides is not hidden from the agent: the owner, group and mode of each directory
 * (stat), its POSIX access list (getfacl), and the web account's uid and groups (the group
 * database, /etc/passwd and /etc/group). From these the kernel's discretionary check
 * (posix_acl_permission / generic_permission) is computed here, exactly:
 *   owner → its entry; a named user entry → it, under the mask; else every group the account holds
 *   that is the owning group or a named group entry → any of them (under the mask) grants, and if
 *   one matches none grants: refused; else "others".
 * Not covered, as init's check does not cover them either: a security module (SELinux labels the
 * web server's domain, not the account) and accounts the group database files do not list
 * (NSS/LDAP) — then the answer is null, said, never guessed.
 *
 * PURE: parsing and judging only; the facts are read by the probe's ProbeFs.
 */

/** rwx as the low three bits. */
export const SEARCH = 0o1;

/** A directory's discretionary facts: owner, group, the mode's permission bits. */
export interface FileFacts {
  readonly uid: number;
  readonly gid: number;
  readonly mode: number;
}

/** A POSIX access list (getfacl --numeric): the base entries and the named ones. */
export interface AccessList {
  readonly userObj: number;
  readonly groupObj: number;
  readonly other: number;
  /** null: no mask entry (a list with no named entries). */
  readonly mask: number | null;
  readonly users: ReadonlyMap<number, number>;
  readonly groups: ReadonlyMap<number, number>;
}

/** The web server's account as the group database knows it: its uid and every gid it holds. */
export interface WebIdentity {
  readonly account: string;
  readonly uid: number;
  readonly gids: readonly number[];
}

/** The access list the mode bits alone make (a directory with no extended entries). */
export function baseList(facts: FileFacts): AccessList {
  return {
    userObj: (facts.mode >> 6) & 7,
    groupObj: (facts.mode >> 3) & 7,
    other: facts.mode & 7,
    mask: null,
    users: new Map(),
    groups: new Map(),
  };
}

/**
 * Does <who> get <want> on a file with these facts and this access list (null: none read — the
 * mode bits are the whole list)? The kernel's order, as in the header. Root passes every directory.
 */
export function permits(who: Pick<WebIdentity, 'uid' | 'gids'>, facts: FileFacts, list: AccessList | null, want: number): boolean {
  if (who.uid === 0) return true;
  const acl = list ?? baseList(facts);
  const has = (perm: number) => (perm & want) === want;
  if (who.uid === facts.uid) return has(acl.userObj);
  const mask = acl.mask ?? 7;
  const named = acl.users.get(who.uid);
  if (named !== undefined) return has(named & mask);
  const held = new Set(who.gids);
  const matched: number[] = [];
  if (held.has(facts.gid)) matched.push(acl.groupObj & mask);
  for (const [gid, perm] of acl.groups) if (held.has(gid)) matched.push(perm & mask);
  if (matched.length > 0) return matched.some(has);
  return has(acl.other);
}

/** What grants or refuses <who> here, in words (the problem line names it). */
export function whyRefused(who: WebIdentity, facts: FileFacts, list: AccessList | null): string {
  const mode = (facts.mode & 0o777).toString(8).padStart(3, '0');
  const named = list !== null && (list.users.size > 0 || list.groups.size > 0);
  return `owner uid ${facts.uid}, group gid ${facts.gid}, mode ${mode}${named ? ', with an access list' : ''}`;
}

function permOf(text: string): number | null {
  if (!/^[r-][w-][x-]$/.test(text)) return null;
  return (text[0] === 'r' ? 4 : 0) | (text[1] === 'w' ? 2 : 0) | (text[2] === 'x' ? 1 : 0);
}

/** getfacl writes a name's special bytes as \ooo. */
function unescapeOctal(text: string): string {
  return text.replace(/\\([0-7]{3})/g, (_, octal: string) => String.fromCharCode(Number.parseInt(octal, 8)));
}

/**
 * `getfacl --absolute-names --numeric -- <path>…` output: one block per file, `# file: <path>`
 * first. A block whose entries do not read as getfacl writes them is left out (that path is then
 * unread: the caller says so) — never half-read.
 */
export function parseAccessLists(text: string): Map<string, AccessList> {
  const lists = new Map<string, AccessList>();
  for (const block of text.split(/\n\s*\n/)) {
    const lines = block.split('\n').map(line => line.trim()).filter(line => line !== '');
    const head = lines.find(line => line.startsWith('# file: '));
    if (head === undefined) continue;
    const path = unescapeOctal(head.slice('# file: '.length));
    let userObj: number | null = null;
    let groupObj: number | null = null;
    let other: number | null = null;
    let mask: number | null = null;
    const users = new Map<number, number>();
    const groups = new Map<number, number>();
    let readable = true;
    for (const line of lines) {
      if (line.startsWith('#') || line.startsWith('default:')) continue;
      const entry = (line.split(/\s+#/)[0] ?? '').trim();
      const [tag, qualifier, permText] = entry.split(':');
      const perm = permOf(permText ?? '');
      if (perm === null || tag === undefined || qualifier === undefined) {
        readable = false;
        break;
      }
      if (tag === 'user' && qualifier === '') userObj = perm;
      else if (tag === 'group' && qualifier === '') groupObj = perm;
      else if (tag === 'other' && qualifier === '') other = perm;
      else if (tag === 'mask' && qualifier === '') mask = perm;
      else if ((tag === 'user' || tag === 'group') && /^\d+$/.test(qualifier)) (tag === 'user' ? users : groups).set(Number(qualifier), perm);
      else {
        readable = false;
        break;
      }
    }
    if (!readable || userObj === null || groupObj === null || other === null) continue;
    lists.set(path, { userObj, groupObj, other, mask, users, groups });
  }
  return lists;
}

/** <account>'s uid and gids from /etc/passwd and /etc/group text; null when passwd does not list it. */
export function identityOf(account: string, passwd: string, group: string): WebIdentity | null {
  let uid: number | null = null;
  let primary: number | null = null;
  for (const line of passwd.split('\n')) {
    const fields = line.split(':');
    if (fields[0] !== account || fields.length < 4) continue;
    uid = Number(fields[2]);
    primary = Number(fields[3]);
    break;
  }
  if (uid === null || primary === null || !Number.isInteger(uid) || !Number.isInteger(primary)) return null;
  const gids = new Set<number>([primary]);
  for (const line of group.split('\n')) {
    const fields = line.split(':');
    if (fields.length < 4) continue;
    const members = (fields[3] ?? '').split(',').map(member => member.trim());
    const gid = Number(fields[2]);
    if (members.includes(account) && Number.isInteger(gid)) gids.add(gid);
  }
  return { account, uid, gids: [...gids].sort((a, b) => a - b) };
}

/**
 * The web server's account: Debian and Ubuntu run Apache and nginx as www-data; Red Hat's family
 * runs each as its own (layout.ts webUserFor, the FPM pool owner: the same table). The family is
 * /etc/os-release's ID or ID_LIKE.
 */
export function webAccountFor(osRelease: string, server: 'apache' | 'nginx'): string {
  const ids = osRelease
    .split('\n')
    .filter(line => /^(ID|ID_LIKE)=/.test(line))
    .flatMap(line => line.replace(/^(ID|ID_LIKE)=/, '').replace(/["']/g, '').split(/\s+/));
  if (ids.includes('debian') || ids.includes('ubuntu')) return 'www-data';
  return server;
}

/** The publication markers below a media root (probe.ts PUB_DIR, spelled here to stay pure). */
const MARKER_LEVELS = ['.publication', '.publication/pub'] as const;

/**
 * Every directory the web server searches to reach a marker: `/`, each directory down to the media
 * root (its REAL path: the kernel walks the resolved path), the root, `.publication`,
 * `.publication/pub`. The exec door's getfacl takes these paths and no other.
 */
export function mediaChain(realRoot: string): string[] {
  if (!realRoot.startsWith('/')) throw new Error(`mediaChain: '${realRoot}' is not an absolute path`);
  const parts = realRoot.split('/').filter(part => part !== '');
  const chain = ['/'];
  for (let i = 1; i <= parts.length; i++) chain.push(`/${parts.slice(0, i).join('/')}`);
  const root = chain[chain.length - 1] as string;
  for (const level of MARKER_LEVELS) chain.push(root === '/' ? `/${level}` : `${root}/${level}`);
  return chain;
}
