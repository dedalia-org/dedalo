/**
 * component_radio_button — single-choice radio backed by a datalist (PHP
 * core/component_radio_button). Relation-column storage; select-family
 * resolution (datalist in list/edit, portal otherwise).
 */
import type { ComponentModel } from '../types.ts';

export const component_radio_button: ComponentModel = {
	model: 'component_radio_button',
	column: 'relation',
	getData: 'option_list', // direct get_data strategy (types.ts GetDataReadId)
	render: 'text',
	importAppend: {
		refuse:
			'single-choice: the model selects one option, a second one cannot be added — use replace',
	},
	monovalue: true, // not in PHP's list (RDA-938): its readers take the first locator only
	defaultRelationType: 'dd151',
	resolveData: 'select_family',
	flatValue: 'datalist',
	search: { status: 'ported' },
	importConform: 'relation',
};
