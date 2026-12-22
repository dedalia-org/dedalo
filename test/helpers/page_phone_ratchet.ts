/**
 * PAGE PHONE RATCHET — the main pages judged on a phone (TODO-019), and the
 * controls allowed to stay under 44px. The tools have their own list
 * (tool_phone_ratchet.ts).
 *
 * Read by scripts/page_viewport_check.ts (`bun run test:pages:phone`) and, for
 * the shape of the list, by test/unit/tool_phone_tripwire.test.ts.
 */

import type { PhoneExemption } from '../../scripts/lib/phone_judge.ts';

export interface PagePhoneCase {
	/** Query of /dedalo/core/page/. */
	url: string;
	/** Present once the page is really there. */
	ready: string;
	/** Selectors a user taps before judging, in order. */
	taps?: string[];
	/** What is judged (default: the whole page). */
	root?: string;
	/** No session: the login form. */
	anonymous?: boolean;
}

const EDIT = 'tipo=test3&section_id=1&mode=edit';
const LIST = 'tipo=test3&mode=list';

export const PAGE_PHONE_CASES: Record<string, PagePhoneCase> = {
	login: { url: '', ready: '#username', anonymous: true },
	list: { url: LIST, ready: '.wrapper_section.list .button_edit' },
	menu: { url: LIST, ready: '.menu_mobile_icon', taps: ['.menu_mobile_icon'] },
	search: {
		url: LIST,
		ready: '.wrapper_section.list .button_edit',
		taps: ['button.search'],
		root: '.search_container',
	},
	edit: { url: EDIT, ready: '.wrapper_component.component_input_text.edit' },
	active_field: {
		url: EDIT,
		ready: '.wrapper_component.component_input_text.edit',
		taps: ['.wrapper_component.component_portal.edit > .label'],
		root: '.wrapper_component.component_portal.active',
	},
	thesaurus: { url: 'tipo=dd100', ready: '.wrap_ts_object' },
	ontology: { url: 'tipo=dd5', ready: '.wrap_ts_object' },
	maintenance: { url: 'tipo=dd88', ready: '.widget_container' },
};

/** Shrink-only: an entry no page needs any more turns the run red. */
export const PAGE_PHONE_EXEMPT: readonly PhoneExemption[] = [
	{
		selector: '.top_item',
		min: 30,
		reason: 'menu bar: full bar height; 5px more each would cut the section name to one letter',
	},
	{
		selector: '.error_report_edge_tab',
		min: 14,
		reason: 'edge tab: wider, it takes the taps of the buttons beside it',
	},
	{
		selector: '.paginator .btn',
		min: 30,
		reason: 'four arrows and "Page n of N" share one 360px row; they grow into what is left',
	},
	{
		selector: '.inspector a.button',
		min: 40,
		reason: 'four links on one row',
	},
	{
		selector: '.map_reload, .map_point',
		min: 40,
		reason: 'both stay on the altitude row of the map panel',
	},
	{
		selector: '.button_show_component',
		min: 17,
		reason: 'one-letter state badges in the row of a tree term',
	},
	{
		selector: '.search_group_operator',
		min: 22,
		reason: 'a bar as tall as its search group',
	},
	{
		selector: '.component_radio_button label.label',
		min: 23,
		reason: 'the checked option is a pill of the label: 44px would draw a block',
	},
	{
		selector: '.environment',
		min: 11,
		reason: 'developer information bar, not shown to users',
	},
	{
		selector: '.jse-main *',
		min: 10,
		fieldText: true,
		reason: 'vendor toolbar and code editor (JSON)',
	},
	{
		selector: '.leaflet-container a',
		min: 13,
		reason: 'vendor map: eleven 44px buttons would not fit its height',
	},
	{
		selector: '.component_3d .title',
		min: 35,
		reason: 'vendor 3D viewer panel',
	},
];
