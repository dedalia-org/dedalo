/**
 * PARAGRAPH PRESENCE — which paragraph fragments a growing text already holds
 * (the `text_paragraphs` append merge, append_merge.ts). Pure DAG leaf.
 *
 * The question is `text.includes(fragment)`, asked for every fragment of an
 * import while the text grows by the accepted ones. Asked literally it costs
 * fragments × text (RDA-863: a 1 MB cell blocked the process for 42 s). Here
 * the whole import costs its own length plus the stored text's, once: the
 * fragments form ONE automaton (Aho-Corasick) and the text is streamed through it.
 *
 * THE UNIT is a paragraph piece, not a character. A fragment always opens with a
 * `<p` tag and closes with `</p>` (append_merge.ts paragraphFragment), so cutting
 * before every opening tag and after every closing one cuts both ends of every
 * occurrence: a fragment is a substring of the text EXACTLY when its pieces are
 * consecutive pieces of the text. Pinned against `includes` by
 * append_merge_linear_native.
 */

/** Before `<p>` / `<p …>`, and after `</p>`. */
const PIECE_CUT = /(?=<p[\s>])|(?<=<\/p>)/gi;

function piecesOf(text: string): string[] {
	return text === '' ? [] : text.split(PIECE_CUT);
}

/** A (node, piece) edge as one number: both stay far under 2^26. */
const PIECE_SPAN = 2 ** 26;

const ROOT = 0;
const NO_PIECE = -1;

export class ParagraphPresence {
	readonly #pieceIds = new Map<string, number>();
	readonly #edges = new Map<number, number>();
	/** Per node: its parent, the piece leading to it, its depth, its longest proper suffix node. */
	readonly #parent: number[] = [ROOT];
	readonly #piece: number[] = [NO_PIECE];
	readonly #depth: number[] = [0];
	readonly #suffix: number[] = [ROOT];
	/** Per node: the text holds its piece sequence. A held node's suffixes are held too. */
	readonly #held: boolean[] = [true];
	/** fragment → the node that ends it. */
	readonly #endOf = new Map<string, number>();
	/** Where the text streamed so far leaves the automaton. */
	#state = ROOT;

	constructor(fragments: Iterable<string>) {
		for (const fragment of fragments) this.#addFragment(fragment);
		this.#linkSuffixes();
	}

	/** The text grows by `text` (the stored one, then each accepted fragment). */
	extend(text: string): void {
		for (const piece of piecesOf(text)) {
			const id = this.#pieceIds.get(piece);
			this.#state = id === undefined ? ROOT : this.#step(this.#state, id);
			this.#holdWithSuffixes(this.#state);
		}
	}

	/** Whether the text holds `fragment` (one of those given to the constructor). */
	holds(fragment: string): boolean {
		return this.#held[this.#endOf.get(fragment) ?? ROOT] === true;
	}

	#addFragment(fragment: string): void {
		if (this.#endOf.has(fragment)) return;
		let node = ROOT;
		for (const piece of piecesOf(fragment)) node = this.#childOf(node, this.#idOf(piece));
		this.#endOf.set(fragment, node);
	}

	#idOf(piece: string): number {
		const known = this.#pieceIds.get(piece);
		if (known !== undefined) return known;
		const id = this.#pieceIds.size;
		this.#pieceIds.set(piece, id);
		return id;
	}

	#childOf(node: number, piece: number): number {
		const key = node * PIECE_SPAN + piece;
		const known = this.#edges.get(key);
		if (known !== undefined) return known;
		const child = this.#parent.length;
		this.#edges.set(key, child);
		this.#parent.push(node);
		this.#piece.push(piece);
		this.#depth.push((this.#depth[node] as number) + 1);
		this.#suffix.push(ROOT);
		this.#held.push(false);
		return child;
	}

	/** Shallow nodes first: a node's suffix link is read off its parent's. */
	#linkSuffixes(): void {
		const depth = this.#depth;
		const deep = [...depth.keys()].filter((node) => (depth[node] as number) > 1);
		deep.sort((left, right) => (depth[left] as number) - (depth[right] as number));
		for (const node of deep) {
			const above = this.#suffix[this.#parent[node] as number] as number;
			this.#suffix[node] = this.#step(above, this.#piece[node] as number);
		}
	}

	/** The longest known sequence that `node` followed by `piece` ends with. */
	#step(node: number, piece: number): number {
		for (let at = node; ; at = this.#suffix[at] as number) {
			const child = this.#edges.get(at * PIECE_SPAN + piece);
			if (child !== undefined) return child;
			if (at === ROOT) return ROOT;
		}
	}

	#holdWithSuffixes(from: number): void {
		for (let node = from; this.#held[node] !== true; node = this.#suffix[node] as number) {
			this.#held[node] = true;
		}
	}
}
