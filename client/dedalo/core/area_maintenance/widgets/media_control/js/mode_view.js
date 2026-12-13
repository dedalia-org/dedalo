// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*eslint no-undef: "error"*/

/**
 * CONFIG_MODE_LABEL
 * Pure: what the "Use config file value (…)" option names — the mode the
 * CONFIGURATION decides and which layer decides it, as the server reports it in
 * `value.config_layer` ({mode, source}; media_control.ts, protection.ts
 * resolveConfigLayerMode). Never re-derived from the raw keys: the server owns
 * that decision (a typo, the ignored legacy `false`).
 *   - source 'default' → UNCONFIGURED: nobody chose, the fail-closed default
 *     applies (never 'off' — that is the opposite of what is enforced);
 *   - source 'legacy'  → the mode, naming the deprecated key that decided it;
 *   - source 'env'     → the mode ('off' for false).
 * A value without `config_layer` (an older server) is 'unknown'.
 * No imports: unit-tested from test/unit (media_control_mode_label_client.test.ts).
 * @param {Object|null} value - the widget value from get_value
 * @returns {string}
 */
export const config_mode_label = (value) => {
	const layer = value && typeof value.config_layer === 'object' ? value.config_layer : null;
	if (layer === null) {
		return 'unknown';
	}
	const mode = layer.mode === false ? 'off' : String(layer.mode);
	switch (layer.source) {
		case 'default':
			return `unconfigured — fail-closed default: ${mode}`;
		case 'legacy':
			return `${mode} (legacy DEDALO_PROTECT_MEDIA_FILES)`;
		case 'env':
			return mode;
		default:
			return 'unknown';
	}
}; //end config_mode_label

// @license-end
