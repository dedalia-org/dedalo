/**
 * THE LOAD RECEIPT — what each running program was last told to load (RDA-092).
 *
 * WHY IT EXISTS. A file on disk is not a running program. The plan used to owe a
 * `daemon-reload`, a restart or a web reload only for a file it wrote IN THE SAME RUN; apply
 * halts at the first failure, so a run that wrote the env and stopped before the restart left
 * the next run looking at correct files, planning nothing, and reporting "converged" over a
 * daemon still running the old environment. A failed configuration test did the same to every
 * vhost. Neither systemd nor a web server can be asked which bytes it holds, so the provisioner
 * records it: `<configDir>/loaded.json`, root's, written only AFTER the command that made a
 * program load the files has succeeded.
 *
 * THE LAW, in three parts:
 *   1. a program is OWED its load step while any file it reads differs from the receipt — a
 *      missing receipt owes everything, which is what heals a host an older version left behind;
 *   2. BEFORE a file a program reads is changed, that program is taken OUT of the receipt.
 *      Otherwise A → B → A (or a hand edit reverted) with a stop in the middle would find a
 *      receipt that says A, files that say A, and a program that holds B;
 *   3. the entry goes back only when the load step has run.
 * So a stop at any point leaves a receipt that claims too little, never too much.
 *
 * Pure: the plan decides with it, `apply.ts` only writes the bytes it is handed.
 */

import { basename, dirname } from 'node:path';
import { bodyHash } from './hash';
import type { InstanceLayout } from './layout';
import type { Artifact } from './render/types';

/**
 * The programs that hold files in memory: PID 1's units, its sockets, the daemon, the web server.
 * `reviewers` is the preprod password file, which holds each reviewer's password as a hash: a
 * generated file with no stamp, so what it was made from is recorded here too.
 */
export const CONSUMERS = ['systemd', 'sockets', 'daemon', 'web', 'reviewers'] as const;
export type Consumer = (typeof CONSUMERS)[number];

/** What one program read: a name (a path, a unit, 'groups') → the digest of what it held. */
type Holdings = Readonly<Record<string, string>>;
export type Receipt = Readonly<Partial<Record<Consumer, Holdings>>>;

const RECEIPT_VERSION = 1;

/**
 * WHICH FILE A CREDENTIAL WAS, never what it says (RDA-576). systemd copies a credential when the
 * unit starts and the reviewers' hashes are made once, so a rotated secret is in force only after
 * another load step — and its bytes may not be read into a plan. The inode is what tells a file
 * moved into place with an older date than the one it replaces.
 */
export interface FileIdentity {
  readonly ino?: number;
  readonly size?: number;
  readonly mtimeMs?: number;
}

export function fileFingerprint(file: FileIdentity): string {
  return `file:${file.ino ?? '?'}:${file.size ?? '?'}:${file.mtimeMs ?? '?'}`;
}

/** A credential the same run is about to mint: it has no identity yet, so the plan names the path. */
const UNREAD = 'unread:';

export function unreadFingerprint(path: string): string {
  return `${UNREAD}${path}`;
}

/** The receipt's bytes with every `unread:` path replaced by the identity of the file there now. */
export function settleReceipt(body: string, identityOf: (path: string) => FileIdentity | null | undefined): string {
  return body.replace(/"unread:((?:[^"\\]|\\.)*)"/g, (_whole, path: string) =>
    JSON.stringify(fileFingerprint(identityOf(JSON.parse(`"${path}"`) as string) ?? {})),
  );
}

/** What the daemon and the reviewers' password file were given: a name → the file's fingerprint. */
export interface CredentialPrints {
  readonly daemon: Holdings;
  readonly reviewers: Holdings;
}

/** The names a credential has among the daemon's holdings. */
export const CREDENTIAL_HOLDING = 'credential:';

/** The name an operator's certificate or key file has among the web server's holdings. */
export const CERTIFICATE_HOLDING = 'certificate:';

/** The name the daemon's own code has among its holdings: a file on disk is not a running program, its source included. */
export const CODE_HOLDING = 'code';

/** What every program must hold for the host to serve these artifacts. */
export function desiredReceipt(
  layout: InstanceLayout,
  artifacts: readonly Artifact[],
  /** The sites' private groups: a process reads its groups once, at start. */
  privateGroups: readonly string[],
  credentials: CredentialPrints,
  /** The daemon's code on the disk (`daemon_code.ts`); undefined = not observed, and nothing is owed for it. */
  daemonCode: string | undefined,
  /** The operator's own certificate files (`tls.mode: files`): read by the web server at a reload, like its vhosts. */
  certificates: Holdings = {},
): Record<Consumer, Holdings> {
  const unitDir = layout.unitDir;
  const units = artifacts.filter(artifact => dirname(artifact.path) === unitDir);
  const daemonReads = artifacts.filter(artifact => artifact.path === layout.unitPath || artifact.path === layout.envFile);
  return {
    systemd: holdings(units, artifact => artifact.path),
    sockets: holdings(units.filter(artifact => artifact.path.endsWith('.socket')), artifact => basename(artifact.path)),
    daemon: {
      ...holdings(daemonReads, artifact => artifact.path),
      groups: bodyHash([...privateGroups].sort().join('\n')),
      ...credentials.daemon,
      ...(daemonCode === undefined ? {} : { [CODE_HOLDING]: daemonCode }),
    },
    web: {
      ...holdings(artifacts.filter(artifact => artifact.kind === 'nginx_vhost' || artifact.kind === 'apache_vhost'), artifact => artifact.path),
      ...certificates,
    },
    reviewers: credentials.reviewers,
  };
}

function holdings(artifacts: readonly Artifact[], name: (artifact: Artifact) => string): Record<string, string> {
  return Object.fromEntries(artifacts.map(artifact => [name(artifact), bodyHash(artifact.body)]));
}

/** The names a program does not hold as declared. Only DECLARED names count: a leftover owes nothing. */
export function owedNames(recorded: Receipt, desired: Record<Consumer, Holdings>, consumer: Consumer): string[] {
  return Object.entries(desired[consumer])
    .filter(([name, digest]) => recorded[consumer]?.[name] !== digest)
    .map(([name]) => name);
}

/** The receipt without the programs whose files are about to change (law 2). */
export function withoutConsumers(receipt: Receipt, consumers: readonly Consumer[]): Receipt {
  return Object.fromEntries(Object.entries(receipt).filter(([consumer]) => !consumers.includes(consumer as Consumer)));
}

/** The receipt once `consumers` have loaded what is desired (law 3). */
export function withLoaded(receipt: Receipt, desired: Record<Consumer, Holdings>, consumers: readonly Consumer[]): Receipt {
  return { ...receipt, ...Object.fromEntries(consumers.map(consumer => [consumer, desired[consumer]])) };
}

/** The receipt's bytes: stable (fixed program order, sorted names), so equal receipts are equal files. */
export function receiptBody(instance: string, receipt: Receipt): string {
  const loaded: Record<string, Holdings> = {};
  for (const consumer of CONSUMERS) {
    const held = receipt[consumer];
    if (held) loaded[consumer] = Object.fromEntries(Object.entries(held).sort(([a], [b]) => (a < b ? -1 : 1)));
  }
  return `${JSON.stringify({ v: RECEIPT_VERSION, instance, loaded }, null, 2)}\n`;
}

/** What the host's receipt says. Unreadable, foreign or of another version claims NOTHING. */
export function parseReceipt(content: string | undefined, instance: string): Receipt {
  const raw = parsedObject(content);
  if (raw?.v !== RECEIPT_VERSION || raw.instance !== instance || !isRecord(raw.loaded)) return {};
  const loaded = raw.loaded;
  return Object.fromEntries(
    CONSUMERS.flatMap(consumer => {
      const held = loaded[consumer];
      return isRecord(held) && Object.values(held).every(digest => typeof digest === 'string') ? [[consumer, held as Holdings]] : [];
    }),
  );
}

function parsedObject(content: string | undefined): Record<string, unknown> | null {
  try {
    const value: unknown = JSON.parse(content ?? 'null');
    return isRecord(value) ? value : null;
  } catch {
    return null;
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}
