/**
 * PHP `strip_tags($text)` (no allowed tags) — the strip of every diffusion
 * PLAIN-TEXT sink (RCY-245): an rdf literal, the rdf section_id literal, the
 * parser_misc mapCustom map, the parser_helper column join. PHP applied
 * strip_tags at each of them; the shared `stripTags` (core/resolve/html_text)
 * removes COMPLETE tags only — `<` up to the first `>` — and leaves an
 * UNTERMINATED opener in place. With the markup-safe completion
 * (decodeMarkupKeptEntities) in front of the sink, stored text
 * `&lt;img src=x onerror=alert(1)//` (no `&gt;`) decoded to a live
 * `<img … onerror=…` opener that a public template closes with its own next
 * `>`. PHP published '' for it: its state machine drops everything from an
 * unclosed `<` to the end of the string. This is that state machine
 * (php_strip_tags_ex, ext/standard/string.c), for the inputs a sink sees:
 *
 * - text: `<` followed by whitespace is a literal `<` (`a < b` survives);
 *   any other `<` opens a tag; a stray `>` is text;
 * - tag: `"` / `'` quote (a `>` inside quotes does not close), a nested `<`
 *   (not followed by whitespace) deepens and its `>` only undoes the nesting;
 *   `<!` opens a declaration (`<!--` a comment, closed by `-->` only), `<?`
 *   a processing instruction (closed by `?>`);
 * - end of text inside any tag state: the rest is DROPPED.
 *
 * Linear: one pass, constant state. Leaf module.
 */

type StripState = 'text' | 'tag' | 'pi' | 'decl' | 'comment';

const isPhpSpace = (char: string | undefined): boolean =>
	char === ' ' || char === '\t' || char === '\n' || char === '\r' || char === '\v' || char === '\f';

/** One run of the machine: the kept text + the current state. */
class PhpStripRun {
	out = '';
	state: StripState = 'text';
	private depth = 0;
	private quote: string | null = null;

	constructor(private readonly text: string) {}

	step(index: number): void {
		const char = this.text.charAt(index);
		switch (this.state) {
			case 'text':
				this.inText(char, index);
				return;
			case 'tag':
				this.inTag(char, index);
				return;
			case 'pi':
				if (char === '>' && this.text.charAt(index - 1) === '?') this.state = 'text';
				return;
			case 'decl':
				this.inDecl(char, index);
				return;
			case 'comment':
				if (char === '>' && this.text.slice(index - 2, index) === '--') this.state = 'text';
				return;
		}
	}

	private inText(char: string, index: number): void {
		if (char === '<' && !isPhpSpace(this.text.charAt(index + 1))) {
			this.state = 'tag';
			this.depth = 0;
			this.quote = null;
			return;
		}
		this.out += char;
	}

	private inTag(char: string, index: number): void {
		const opensHere = this.text.charAt(index - 1) === '<';
		if (char === '"' || char === "'") {
			if (this.quote === null) this.quote = char;
			else if (this.quote === char) this.quote = null;
		} else if (this.quote !== null) {
			return;
		} else if (char === '<' && !isPhpSpace(this.text.charAt(index + 1))) {
			this.depth++;
		} else if (char === '>') {
			if (this.depth > 0) this.depth--;
			else this.state = 'text';
		} else if (char === '!' && opensHere) {
			this.state = 'decl';
		} else if (char === '?' && opensHere) {
			this.state = 'pi';
		}
	}

	private inDecl(char: string, index: number): void {
		if (char === '"' || char === "'") {
			if (this.quote === null) this.quote = char;
			else if (this.quote === char) this.quote = null;
		} else if (this.quote !== null) {
			return;
		} else if (char === '-' && this.text.slice(index - 2, index) === '<!') {
			// `<!-` … PHP enters the comment state on the second `-`; `<!--` is the only spelling
			this.state = this.text.charAt(index + 1) === '-' ? 'comment' : 'decl';
		} else if (char === '>') {
			this.state = 'text';
		}
	}
}

/** `text` as PHP `strip_tags($text)` returns it (no allowed tags). */
export function phpStripTags(text: string): string {
	if (!text.includes('<')) return text;
	const run = new PhpStripRun(text);
	for (let index = 0; index < text.length; index++) run.step(index);
	return run.out;
}
