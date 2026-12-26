/**
 * `GET /:db/av-indexation-fragment` — resolve a thesaurus INDEXATION LOCATOR
 * into the audiovisual fragment it points at.
 *
 * A locator is the pointer an indexer left on a passage of an audiovisual record
 * (section_id + component_tipo + tag_id, optionally a timecode window). This route
 * takes one back and returns what it denotes: the tagged passage (or the window's),
 * the media URLs for that window, the speakers, and the thesaurus terms attached to
 * the tag. It is the read side of Dédalo's indexation.
 *
 * Note the route shape: it hangs directly off `/:db`, with NO `tables/:table`
 * segment. That is not an omission — the fragment reads across the audiovisual
 * record, its interview, the speakers and the thesauri, so the tables are fixed by
 * server config (the AV_* keys), not chosen per request. The whole locator
 * therefore arrives as query parameters (plus an optional `lang`), and the
 * response `data` is a single object rather than the usual array.
 */

import { assertKnownDb } from '../db/pool';
import type { ResolveNotice } from '../services/resolve.service';
import { servedNotices } from '../services/resolve.service';
import { getAvIndexationFragment } from '../services/av-indexation.service';
import { json } from '../utils/response';
import { avIndexationParamsSchema } from '../validators';

export async function handleAvIndexationFragment(_req: Request, params: Record<string, string>, url: URL): Promise<Response> {
  const db = assertKnownDb(params.db);
  const { lang, ...locator } = avIndexationParamsSchema.parse(Object.fromEntries(url.searchParams));

  const notices: ResolveNotice[] = [];
  const result = await getAvIndexationFragment(db, locator, lang, notices);
  return json({ data: result, ...servedNotices(notices) });
}
