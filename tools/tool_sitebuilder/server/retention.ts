/**
 * THIS TOOL'S RETENTION RULE — the site-builder session ownership table is an
 * append-only store this tool INSERTs into, so it states how long its rows live
 * (store_retention_tripwire: every INSERT site's file is claimed by a registered
 * writer).
 *
 * WHY HERE AND NOT IN src/core/retention/prune.ts. The core catalog holds the
 * engine's own stores; a tool's store is knowledge of the tool, and core naming
 * a tool is a coupling (core_tool_edge_tripwire). The tool declares it through
 * the same registry; the name stays in the registry's closed set
 * (REGISTERED_NAMES), so adding a store is still a deliberate edit there.
 * Imported for its effect by this tool's server module (index.ts), so the rule
 * is registered whenever the tool is loaded; store_retention_tripwire imports
 * every `tools/<tool>/server/retention.ts` the same way.
 */

import { registerRetention } from '../../../src/core/retention/registry.ts';
import { SESSION_OWNER_TABLE } from './session_owner.ts';

registerRetention({
	name: 'sitebuilder_session_owner',
	store: SESSION_OWNER_TABLE,
	description:
		'Who owns each site-builder agent session: the authorization fact session_message / session_stop / session_stream check (RCY-389).',
	writers: ['tools/tool_sitebuilder/server/session_owner.ts'],
	policy: {
		kind: 'forever',
		reason:
			'One row per agent session the site-builder daemon keeps, and the daemon expires none: a row lives exactly as long as its session and is deleted with its site (forgetSiteSessions). A time window would revoke the owner of a session that still exists — the session turns admin-only and leaves its owner’s history — so the store is bounded by the sessions, not by the clock.',
	},
});
