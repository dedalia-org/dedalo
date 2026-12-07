/**
 * THE REVERSE of getSectionRealTipo: the VIRTUAL sections of a real section —
 * every section node whose getSectionRealTipo answers `realTipo` (es1, fr1, …
 * → hierarchy20; tch300 → its real). One law, read backwards: a candidate is
 * any dd_ontology node whose `relations` names `realTipo` (the containment
 * probe also matches `table` / `table_alias` relatives and sections whose
 * FIRST section relation is another node), so each candidate is CONFIRMED
 * through the forward walk itself — model 'section' AND getSectionRealTipo ===
 * realTipo — never a second copy of the walk.
 *
 * Consumer: security/search_element_grant.ts (the search panel's field grant,
 * offered by the element list and admitted by Gate A — both ask this list, so
 * they cannot disagree on who the family is).
 *
 * Cache: createOntologyCache (every dd_ontology write clears it), written
 * only through the shared memoizeOntologyRead door — outside a transaction,
 * and only when the ontology generation did not move during the read (S1-14 /
 * RCD-45; ontology_derived_cache_generation_guard census).
 */

import { sql } from '../db/postgres.ts';
import { createOntologyCache } from './cache_factory.ts';
import { memoizeOntologyRead, registerOntologyCacheClearer } from './cache_invalidation.ts';
import { getModelByTipo, getSectionRealTipo } from './resolver.ts';

const virtualSectionsCache = createOntologyCache<string, readonly string[]>();

/** Named clearer (cache_factory.ts "NAMED CLEARERS STAY"). */
export function clearVirtualSectionsCache(): void {
	virtualSectionsCache.clear();
}
registerOntologyCacheClearer(clearVirtualSectionsCache);

/**
 * The virtual sections of `realTipo`, tipo order, `realTipo` itself excluded.
 * A virtual tipo yields [] (nothing names a virtual section as its real one
 * unless that virtual is itself the first section relation — then the forward
 * walk says so and it is listed, exactly as getSectionRealTipo answers).
 */
export async function getVirtualSectionsOf(realTipo: string): Promise<readonly string[]> {
	return memoizeOntologyRead(virtualSectionsCache, realTipo, async () => {
		const virtuals: string[] = [];
		for (const tipo of await relationCandidates(realTipo)) {
			if (await isVirtualOf(tipo, realTipo)) virtuals.push(tipo);
		}
		return Object.freeze(virtuals);
	});
}

/** Every node whose `relations` names `realTipo` (the probe — unconfirmed). */
async function relationCandidates(realTipo: string): Promise<string[]> {
	const rows = (await sql.unsafe(
		`SELECT tipo FROM dd_ontology
		 WHERE jsonb_typeof(relations) = 'array'
		   AND relations @> $1::text::jsonb
		 ORDER BY tipo`,
		[JSON.stringify([{ tipo: realTipo }])],
	)) as { tipo: string }[];
	return rows.map((row) => row.tipo);
}

/** The confirmation: a section whose forward walk answers `realTipo`. */
async function isVirtualOf(tipo: string, realTipo: string): Promise<boolean> {
	if (tipo === realTipo || (await getModelByTipo(tipo)) !== 'section') return false;
	return (await getSectionRealTipo(tipo)) === realTipo;
}
