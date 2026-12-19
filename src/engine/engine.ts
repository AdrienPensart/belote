// The belote rules, from the rbelote repository: its engine compiled to WebAssembly
// (crate rbelote-wasm, rebuilt with `npm run build:engine`).
//
// The module is one pure function. A game is entirely described by its seed and by every answer
// given since the first deal, so `replay` plays that log again from the start and says where the
// table stands. Nothing lives in the module between two calls: the Durable Object can be evicted
// at any time, the log in the database is all there is to keep.
import wasmModule from './rbelote.wasm';

// A seat is its rank around the table: North 0, East 1, South 2, West 3. Partners face each other,
// so a team is the seat modulo 2: 0 for North / South, 1 for West / East.
export type Seat = number;
export type TeamIndex = number;
export type Color = 'heart' | 'spade' | 'diamond' | 'club';
// `<color>_<code>` like `heart_11`, the name of the card image: ace 01, jack 11, queen 13, king 14.
export type Card = string;

export type EngineInput = {
	// a u64 in decimal
	seed: string;
	// the seat served first in the first deal; the seat before it deals
	first: Seat;
	// `pass`, `take`, a color, a card or `deal`, oldest first
	answers: string[];
};

export type EnginePlay = { position: Seat; card: Card };
export type EngineTrick = { number: number; plays: EnginePlay[]; master: Seat | null };
export type EngineBid = { position: Seat; bid: string; secondTurn: boolean };
export type EngineAnnounce = { position: Seat; word: 'belote' | 'rebelote'; trick: number };
export type EngineRequest = { kind: 'take' | 'trump' | 'play' | 'deal'; position: Seat; choices: string[] };
export type EngineDeal = {
	number: number;
	taker: Seat;
	trump: Color;
	belote: TeamIndex | null;
	lastTrick: Seat;
	attack: number;
	defense: number;
	attackTricks: number;
	beloteAttack: number;
	beloteDefense: number;
	litigeBefore: number;
	result: 'made' | 'down' | 'litige' | 'capot' | 'capotDefense';
	scoreAttack: number;
	scoreDefense: number;
	litige: number;
	points: [number, number];
};

// Where the table stands. It holds the four hands: never send it to a player as it is.
export type EngineState = {
	dealNumber: number;
	order: Seat[];
	dealer: Seat;
	cutter: Seat | null;
	counterClockwise: boolean;
	points: [number, number];
	litige: number;
	passedDeals: number;
	hands: Card[][];
	cardReturned: Card | null;
	bids: EngineBid[];
	taker: Seat | null;
	trump: Color | null;
	request: EngineRequest;
	bot: string | null;
	trick: EngineTrick | null;
	lastTrick: EngineTrick | null;
	tricksWon: [number, number];
	announces: EngineAnnounce[];
	lastEvent: 'start' | 'continue' | 'trickWon' | 'redeal' | 'dealEnded' | 'dealt';
	deals: EngineDeal[];
};

export type EngineReply = { ok: true; state: EngineState } | { ok: false; error: string; at?: number };

type Exports = {
	memory: WebAssembly.Memory;
	_initialize?: () => void;
	alloc: (len: number) => number;
	dealloc: (ptr: number, len: number) => void;
	run: (ptr: number, len: number) => bigint;
};

let instance: Exports | undefined;

// The module is built for WASI, which is how the Rust standard library reaches the outside world,
// but the engine reads no file, no clock and no entropy: these imports only have to exist.
function load(): Exports {
	if (instance) {
		return instance;
	}
	let memory: WebAssembly.Memory;
	const decoder = new TextDecoder();
	const wasi = {
		environ_sizes_get: (countPtr: number, sizePtr: number) => {
			const view = new DataView(memory.buffer);
			view.setUint32(countPtr, 0, true);
			view.setUint32(sizePtr, 0, true);
			return 0;
		},
		environ_get: () => 0,
		clock_time_get: (_id: number, _precision: bigint, timePtr: number) => {
			new DataView(memory.buffer).setBigUint64(timePtr, BigInt(Date.now()) * 1_000_000n, true);
			return 0;
		},
		// only a panic of the engine writes anything: its message goes to the logs
		fd_write: (_fd: number, iovsPtr: number, iovsLen: number, writtenPtr: number) => {
			const view = new DataView(memory.buffer);
			let written = 0;
			let text = '';
			for (let i = 0; i < iovsLen; i++) {
				const ptr = view.getUint32(iovsPtr + 8 * i, true);
				const len = view.getUint32(iovsPtr + 8 * i + 4, true);
				text += decoder.decode(new Uint8Array(memory.buffer, ptr, len));
				written += len;
			}
			console.error(`rbelote: ${text.trimEnd()}`);
			view.setUint32(writtenPtr, written, true);
			return 0;
		},
		proc_exit: (code: number) => {
			throw new Error(`rbelote engine exited with code ${code}`);
		},
	};
	const created = new WebAssembly.Instance(wasmModule, { wasi_snapshot_preview1: wasi }).exports as unknown as Exports;
	memory = created.memory;
	created._initialize?.();
	instance = created;
	return created;
}

export function replay(input: EngineInput): EngineReply {
	let engine = load();
	const request = new TextEncoder().encode(JSON.stringify(input));
	try {
		const requestPtr = engine.alloc(request.length);
		new Uint8Array(engine.memory.buffer, requestPtr, request.length).set(request);
		const packed = engine.run(requestPtr, request.length);
		engine.dealloc(requestPtr, request.length);
		// address in the high half, length in the low half
		const replyPtr = Number(packed >> 32n);
		const replyLen = Number(packed & 0xffffffffn);
		const reply = new TextDecoder().decode(new Uint8Array(engine.memory.buffer, replyPtr, replyLen));
		engine.dealloc(replyPtr, replyLen);
		return JSON.parse(reply);
	} catch (e) {
		// a trap leaves the module in an unknown state: the next call starts from a fresh one
		instance = undefined;
		throw e;
	}
}
