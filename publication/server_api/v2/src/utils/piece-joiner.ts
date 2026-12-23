/**
 * A text rebuilt from many pieces, joined in batches: a flat array of every piece is one object
 * per piece (a dense markup run is millions), so pieces are joined into a chunk every
 * PIECES_PER_CHUNK and only the chunks are kept until the end (RCZ-193).
 */
const PIECES_PER_CHUNK = 1024;

export class PieceJoiner {
	private pieces: string[] = [];
	private chunks: string[] = [];
	push(piece: string): void {
		this.pieces.push(piece);
		if (this.pieces.length >= PIECES_PER_CHUNK) {
			this.chunks.push(this.pieces.join(''));
			this.pieces = [];
		}
	}
	join(): string {
		this.chunks.push(this.pieces.join(''));
		return this.chunks.join('');
	}
}
