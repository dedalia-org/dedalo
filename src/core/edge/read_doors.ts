/**
 * THE EDGE HTTP READ DOORS — the single definition of every engine HTTP GET door
 * outside `dispatch.ts` and the MCP registry that answers a RECORD'S component data and
 * so consults the component grant (plan Q4.2). Every other door of the table states in
 * `readDoor: { none: … }` why it is not here (`hierarchy_export`, the whole-thesaurus
 * dump, is global-admin only); a door that states neither does not compile (RDA-1757).
 *
 * Pure data leaf with ZERO imports so both `core/edge/routes.ts` (the edge table)
 * and `core/security/read_door.ts` (the component-grant posture map) derive from
 * it without creating a cycle: importing `edge/routes.ts` from `security/read_door.ts`
 * pulls 35 modules into the core lazy SCC knot (`labels_resource.ts`,
 * `export_hierarchy.ts`, `seed_build_download.ts`, `staged_files.ts`).
 *
 * Gate: `test/unit/read_door_acl_tripwire.test.ts` asserts bidirectional equality
 * between the `EDGE_ROUTES` entries that name a read door, `READ_DOOR_EXTRA_DOORS`, and
 * the `http:` keys in `READ_DOOR_POSTURE`.
 */

export interface EdgeReadDoor {
	/** Classification key in `READ_DOOR_POSTURE` (`http:GET <path>`). */
	readonly key: string;
	/** Repo-relative path to the handler module implementing this door. */
	readonly file: string;
}

/**
 * Keyed by `EdgeRouteId`. Keys preserve the exact existing wire/classification
 * spelling (note `text_area_tag`: the route path carries a trailing slash while
 * its historical `READ_DOOR_POSTURE` key omits it).
 */
export const EDGE_HTTP_READ_DOORS = Object.freeze({
	raw_view: Object.freeze({
		key: 'http:GET /dedalo/core/api/v1/raw',
		file: 'src/core/api/raw_view.ts',
	}),
	map_tile: Object.freeze({
		key: 'http:GET /dedalo/core/api/v1/map_tile',
		file: 'src/core/api/map_tile.ts',
	}),
	text_area_tag: Object.freeze({
		key: 'http:GET /dedalo/core/component_text_area/tag',
		file: 'src/core/components/component_text_area/tag_endpoint.ts',
	}),
} as const satisfies Record<string, EdgeReadDoor>);
