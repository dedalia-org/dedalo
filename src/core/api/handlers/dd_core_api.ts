/**
 * dd_core_api — the action TABLE (WS-C S2-25: handlers live under api/handlers/,
 * dispatch.ts keeps registry assembly + gates + envelope).
 *
 * One module per action (plan Q3.7): `handlers/dd_core_api/<action>.ts` exports
 * that action's handler, `<camelCase action>Action`, and nothing in this file
 * but the table that maps each registered action name to it. The read gates
 * two or more actions share (read/count Gate B, the related-search host gate,
 * the host-section check get_indexation_grid reuses) live in
 * `handlers/core_read_gates.ts`; a helper only one action uses lives in that
 * action's module. Gate: core_api_action_modules_tripwire (registered actions
 * == action modules, both ways, each entry IS its module's handler).
 *
 * The `read` sub-action routing (relation-list / TM / resolve_data / get_data /
 * generic readSection) lives in the section facade —
 * src/core/section/read_facade.ts — so read semantics stay with the section
 * subsystem; the read action module keeps only the ACL gates and the
 * menu/area model dispatch that run BEFORE routing.
 */

import type { ActionHandler } from '../handler_context.ts';
import { countAction } from './dd_core_api/count.ts';
import { createAction } from './dd_core_api/create.ts';
import { deleteAction } from './dd_core_api/delete.ts';
import { duplicateAction } from './dd_core_api/duplicate.ts';
import { getActivityMetricAction } from './dd_core_api/get_activity_metric.ts';
import { getElementContextAction } from './dd_core_api/get_element_context.ts';
import { getEnvironmentAction } from './dd_core_api/get_environment.ts';
import { getIndexationGridAction } from './dd_core_api/get_indexation_grid.ts';
import { getIpCountryAction } from './dd_core_api/get_ip_country.ts';
import { getSectionElementsContextAction } from './dd_core_api/get_section_elements_context.ts';
import { getSectionTermsAction } from './dd_core_api/get_section_terms.ts';
import { readAction } from './dd_core_api/read.ts';
import { readRawAction } from './dd_core_api/read_raw.ts';
import { relationTargetsAction } from './dd_core_api/relation_targets.ts';
import { saveAction } from './dd_core_api/save.ts';
import { startAction } from './dd_core_api/start.ts';

/** dd_core_api action handlers, keyed by action (registered in dispatch.ts). */
export const coreApiActions: Record<string, ActionHandler> = {
	read: readAction,
	save: saveAction,
	read_raw: readRawAction,
	relation_targets: relationTargetsAction,
	create: createAction,
	duplicate: duplicateAction,
	delete: deleteAction,
	count: countAction,
	start: startAction,
	get_element_context: getElementContextAction,
	get_section_elements_context: getSectionElementsContextAction,
	get_section_terms: getSectionTermsAction,
	// get_matrix_ontology_locator: DELETED at the DEC-16 re-sync (2026-07-11)
	// together with the PHP endpoint and matrix_ontology_locator_differential —
	// the client's get_ontology_url 'local_ontology' case now derives the
	// locator locally (the pure tld+'0' / digit-run derivation its
	// 'master_ontology' case always used).
	get_indexation_grid: getIndexationGridAction,
	get_activity_metric: getActivityMetricAction,
	get_ip_country: getIpCountryAction,
	get_environment: getEnvironmentAction,
};
