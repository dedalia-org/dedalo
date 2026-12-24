// @license magnet:?xt=urn:btih:0b31508aeb0634b347b8270c7bee4d411b5d4109&dn=agpl-3.0.txt AGPL-3.0
/*eslint no-undef: "error"*/

/**
 * FORM_KEEP
 * What the operator is typing survives the repaint another action causes.
 *
 * Every refresh of the publication_hosts panel builds its content again, and an action
 * of one card (a push takes minutes) ends in a refresh while the operator types in
 * another card's form (RDA-1182). Each form registers itself here as it is drawn; the
 * next drawing reads what stood in the old one and puts it back.
 *
 * In memory only: nothing here is stored, and what a form gave to the server is let go
 * (release_form).
 */

/**
 * READ_FORMS
 * Takes what the forms on screen hold. Called once at the start of every drawing, before
 * the new forms register.
 * @param {Object} self - the widget instance
 * @returns {void}
 */
export const read_forms = (self) => {
	const readers = self.form_readers || new Map();
	// a drawing without forms (the registry busy, a failed read) keeps what waits here
	self.kept_forms = new Map([
		...(self.kept_forms || new Map()),
		...[...readers].map(([key, read]) => [key, read()]),
	]);
	self.form_readers = new Map();
}; //end read_forms

/**
 * KEEP_FORM
 * Registers a form just drawn, and gives it back what its predecessor held: open or
 * folded, and every field the operator changed. A field nobody touched shows the fresh
 * value of this drawing.
 * @param {Object} self - the widget instance
 * @param {string} key - the form's identity across drawings
 * @param {HTMLDetailsElement} details - the fold that holds it
 * @param {Object<string, HTMLInputElement|HTMLSelectElement>} inputs
 * @returns {void}
 */
export const keep_form = (self, key, details, inputs) => {
	const fields = Object.entries(inputs);
	const drawn = new Map(fields.map(([path, input]) => [path, input.value]));

	const kept = self.kept_forms?.get(key);
	self.kept_forms?.delete(key);
	if (kept) {
		details.open = kept.open;
		for (const [path, input] of fields) {
			restore_field(input, kept.fields.get(path));
		}
	}

	const read = () => ({
		open: details.open,
		fields: new Map(
			fields
				.filter(([path, input]) => input.value !== drawn.get(path))
				.map(([path, input]) => [path, field_state(input)]),
		),
	});
	self.form_readers = (self.form_readers || new Map()).set(key, read);
}; //end keep_form

/**
 * RELEASE_FORM
 * The server took what the form held, or removed what the form was about: the next
 * drawing starts it afresh.
 * @param {Object} self - the widget instance
 * @param {string} key
 * @returns {void}
 */
export const release_form = (self, key) => {
	self.form_readers?.delete(key);
	self.kept_forms?.delete(key);
}; //end release_form

/** `proposed`: what the panel itself put in the field (fill_draft_form). */
const field_state = (input) => ({
	value: input.value,
	files: input.files,
	proposed: input.dataset.proposed,
});

const restore_field = (input, state) => {
	if (!state) {
		return;
	}
	// a chosen file cannot be given back as text
	if (input.type === 'file') {
		input.files = state.files;
		return;
	}
	input.value = state.value;
	if (state.proposed !== undefined) {
		input.dataset.proposed = state.proposed;
	}
}; //end restore_field

// @license-end
