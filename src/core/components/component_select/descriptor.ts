/**
 * component_select — single-choice select backed by a datalist (PHP
 * core/component_select). Stores its selected locator(s) in the `relation`
 * column; uses the select-family resolver (datalist in list/edit, portal
 * otherwise).
 */
import type { ComponentModel } from '../types.ts';

export const component_select: ComponentModel = {
	model: 'component_select',
	column: 'relation',
	getData: 'option_list', // direct get_data strategy (types.ts GetDataReadId)
	render: 'text',
	importAppend: {
		refuse:
			'single-choice: only one value is ever read, a second one cannot be added — use replace',
	},
	monovalue: true,
	defaultRelationType: 'dd151',
	resolveData: 'select_family',
	flatValue: 'datalist',
	search: { status: 'ported' },
	importConform: 'relation',
};
