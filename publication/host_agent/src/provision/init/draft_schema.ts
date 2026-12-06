/**
 * The DRAFT's structure (spec S1, §2.1): the declaration format with every field discovery can
 * fill made optional, plus the draft-only `layout` (S6). Built FROM schema.ts's declaration shapes
 * (never restated), so a field the declaration gains or tightens is the draft's too; strict
 * everywhere, unknown keys refused, every issue listed in one DeclarationError.
 *
 * What a draft must still say — discovery cannot know it: `instance`, and `media` (which media
 * mode, and where the files are, is the operator's choice; a default would silently narrow).
 * `site.domain` when a site is declared. Everything else is filled by completeDraft (draft.ts).
 *
 * THE APIs (draft-only `apis`, like `layout`): `v2_only` — the recommended shape for a new site, no
 * PHP anywhere — or `v1_and_v2` (the Publication API v1 for a v6-era website, its own PHP-FPM
 * pool). Absent, the draft's own `v1` block decides, exactly as in a declaration (a final
 * declaration is a valid draft): with it v1+v2, without it v2-only. `v2_only` beside a v1-only key
 * (v1, php_bin, site.fpm, site.api_paths.v1) is refused here, by name.
 *
 * THE WORK SYSTEM (draft-only `work`, one machine): written by the work system's own panel, so
 * init can pair where no `dedalo-ts` unit runs (pair.ts). Refused beside a TLS listener.
 *
 * THE DATABASES (draft-only `databases`): the NAMES of the MariaDB databases the public APIs
 * read, written by the work system's panel from its own publication targets. Names only — the
 * block is strict, so an account or a password beside them is refused by name. Accepted beside a
 * TLS listener too (a kit carries it): the names belong to the publication, not to a machine.
 *
 * THE ENTITY (draft-only `entity`): the work system's own entity name, which API v1 is configured
 * with (API_ENTITY). The work system knows it, so init never asks. Accepted beside TLS too.
 *
 * zod (not zero-dep); the pure draft.ts never imports it.
 */
import { z } from 'zod';
import type { LayoutKind } from '../layout';
import { ABSOLUTE_PATH_PATTERN, UNIX_NAME_PATTERN } from '../layout';
import { VALUE_GRAMMARS } from './api_config';
import type { DraftApis } from './draft';
import { DeclarationError, declarationSchema } from '../schema';
import type { DraftDeclaration } from './draft';

export { DeclarationError as DraftError };

const shape = declarationSchema.shape;
const site = shape.site.unwrap();

/** Every draft key but `layout` is a declaration key (tests/init_draft.test.ts holds it). */
export const DRAFT_LAYOUTS: readonly LayoutKind[] = Object.freeze(['home', 'system']);
/**
 * The draft-only `work` block (draft.ts DraftWork; one machine only): absolute paths with no `..`,
 * a unix account name. Root never runs it — the pairing child runs AS `user`, and only after
 * pair.ts pairPreconditions (not root, owns the private directory, in engine_group) hold.
 */
const absolute = z
  .string()
  .regex(ABSOLUTE_PATH_PATTERN, 'must be an absolute path')
  .refine(path => !path.split('/').includes('..'), 'must not contain ..');
export const draftWorkSchema = z.strictObject({
  checkout: absolute,
  user: z.string().regex(UNIX_NAME_PATTERN, 'must be a unix account name'),
  bun: absolute,
  private_dir: absolute.optional(),
});

/**
 * The draft-only `databases` block (draft.ts DraftDatabases): database NAMES in the grammar the
 * API configurations are written under (api_config.ts VALUE_GRAMMARS.db; databaseNamesProblem is
 * the same rule, zero-dependency — a gate holds the two equal). Strict: no account, no password.
 */
const databaseName = z.string().regex(VALUE_GRAMMARS.db, 'must be a database name');
export const draftDatabasesSchema = z
  .strictObject({
    v2: z
      .array(databaseName)
      .min(1, 'must name at least one database')
      .refine(names => new Set(names).size === names.length, 'names a database twice')
      .optional(),
    v1: databaseName.optional(),
  })
  .refine(block => block.v2 !== undefined || block.v1 !== undefined, 'names no database (v2 and v1 are both missing)');

/**
 * The draft-only `entity` (draft.ts draftEntityProblem holds the same grammar; a gate holds the
 * two equal): the work system's entity name, written as API v1's API_ENTITY. Never asked.
 */
export const draftEntitySchema = z.string().regex(VALUE_GRAMMARS.entity, 'must be an entity name');

/** The draft-only `apis` values (draft.ts DraftApis). */
export const DRAFT_APIS: readonly DraftApis[] = Object.freeze(['v2_only', 'v1_and_v2']);

export const draftSchema = z.strictObject({
  instance: shape.instance,
  layout: z.enum(['home', 'system']).optional(),
  apis: z.enum(['v2_only', 'v1_and_v2']).optional(),
  listen: shape.listen.optional(),
  agent_user: shape.agent_user.optional(),
  engine_group: shape.engine_group,
  agent_dir: shape.agent_dir.optional(),
  web: shape.web.partial().optional(),
  site: site.extend({ fpm: site.shape.fpm.optional() }).optional(),
  v1: shape.v1.unwrap().partial().optional(),
  state_root: shape.state_root.optional(),
  media: shape.media,
  php_bin: shape.php_bin.optional(),
  bun_bin: shape.bun_bin.optional(),
  v2: shape.v2.partial().optional(),
  releases_retained: shape.releases_retained,
  audit_retention_months: shape.audit_retention_months,
  paths: shape.paths,
  work: draftWorkSchema.optional(),
  databases: draftDatabasesSchema.optional(),
  entity: draftEntitySchema.optional(),
});

/**
 * Structure only; completeDraft fills, then parseDeclaration (schema.ts + derive) judges the
 * result. A final declaration is itself a valid draft (spec §1.2: without --draft it IS the draft).
 * `source` only names the file in the error.
 */
export function parseDraft(raw: unknown, source: string): DraftDeclaration {
  const parsed = draftSchema.superRefine((draft, ctx) => {
    if (draft.work !== undefined && draft.listen?.kind === 'tls') {
      ctx.addIssue({
        code: 'custom',
        path: ['work'],
        message: 'names the work system on THIS machine, and the draft listens on TLS (two machines): remove it',
      });
    }
    if (draft.apis !== 'v2_only') return;
    const v1Only: [string[], unknown][] = [
      [['databases', 'v1'], draft.databases?.v1],
      [['v1'], draft.v1],
      [['php_bin'], draft.php_bin],
      [['site', 'fpm'], draft.site?.fpm],
      [['site', 'api_paths', 'v1'], draft.site?.api_paths?.v1],
    ];
    for (const [path, value] of v1Only) {
      if (value === undefined) continue;
      ctx.addIssue({
        code: 'custom',
        path,
        message: "is a Publication API v1 key, and the draft says apis 'v2_only' (no PHP anywhere): remove it, or say 'v1_and_v2'",
      });
    }
  }).safeParse(raw);
  if (!parsed.success) {
    throw new DeclarationError(
      source,
      parsed.error.issues.map(issue => ({
        path: issue.path.length > 0 ? issue.path.map(String).join('.') : '(root)',
        message: issue.message,
      })),
    );
  }
  return parsed.data;
}
