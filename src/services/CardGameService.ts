import { DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { eq } from 'drizzle-orm';
import { cardGames, rounds, tables, users } from '../db/schema';
import { CardGame, FullTable, User } from '../db/schema.types';
import { Card, Color, EngineBid, EngineAnnounce, EngineDeal, EngineState, EngineTrick, replay, Seat, TeamIndex } from '../engine/engine';
import { GameService } from './GameService';

// The game mode whose tables can be played online: the engine knows the classic belote only.
export const CARD_GAME_MODE = 'Belote';
const SEATS = 4;
// Answers the server may give in a row on its own (bots, and the deal after one nobody took):
// far more than a deal needs, it only stops a table of four bots from playing forever.
const MAX_AUTOMATIC_ANSWERS = 200;

export class CardGameError extends Error {
	status: number;
	constructor(message: string, status: number = 400) {
		super(message);
		this.status = status;
	}
}

export type PlayerView = {
	pseudo: string;
	// name of the team, which is its color
	team: string;
	// has the game page open
	connected: boolean;
	// the bot of the engine plays for this seat
	bot: boolean;
};

// What one player may see of the game: their own hand, and what is on the table.
export type GamePlayView = {
	// number of answers given since the first deal: grows by one with everything that happens
	rev: number;
	dealNumber: number;
	dealer: Seat;
	order: Seat[];
	counterClockwise: boolean;
	// North / South then West / East
	points: [number, number];
	litige: number;
	passedDeals: number;
	hand: Card[];
	handCounts: number[];
	cardReturned: Card | null;
	bids: EngineBid[];
	taker: Seat | null;
	trump: Color | null;
	// choices are only given to the player who is asked
	request: { kind: 'take' | 'trump' | 'play' | 'deal'; position: Seat; choices: string[] };
	trick: EngineTrick | null;
	lastTrick: EngineTrick | null;
	tricksWon: [number, number];
	announces: EngineAnnounce[];
	lastEvent: EngineState['lastEvent'];
	deals: EngineDeal[];
	// set once a team reached the points limit, ahead of the other one
	over: { winner: TeamIndex } | null;
	// the limit is reached but the teams have the same score: deals are added until one is ahead
	tieBreak: boolean;
};

export type GameView = {
	tableId: number;
	tableName: string;
	pointsLimit: number;
	// seat of the viewer, null for someone who only watches
	me: Seat | null;
	// an admin may hand any seat to the bot, and give it back
	admin: boolean;
	// by seat: North, East, South, West; before the game starts, the seats it would be given
	players: PlayerView[];
	// North / South then West / East
	teamNames: [string, string];
	// why the game cannot be played on this table, null when it can: it is not a table of belote
	// (`gameMode`), or not one of two teams of two (`teams`)
	blocker: 'gameMode' | 'teams' | null;
	game: GamePlayView | null;
};

// One thing that happened: the table after each answer, in order.
export type GameStep = { rev: number; state: EngineState };

type Seating = {
	fullTable: FullTable;
	// by seat, null for a seat whose player left the table
	users: (User | null)[];
	teamNames: [string, string];
	blocker: 'gameMode' | 'teams' | null;
};

// Whether the teams are level at or past the points limit: no draw, one more deal is played, as
// often as needed.
export function tieBreak(points: [number, number], pointsLimit: number): boolean {
	return points[0] === points[1] && points[0] >= pointsLimit;
}

export function gameOver(
	state: Pick<EngineState, 'points' | 'request' | 'lastEvent'>,
	pointsLimit: number,
): { winner: TeamIndex } | null {
	const [northSouth, westEast] = state.points;
	// the limit is only looked at between two deals, never after a deal nobody took
	if (state.request.kind !== 'deal' || state.lastEvent !== 'dealEnded' || Math.max(northSouth, westEast) < pointsLimit) {
		return null;
	}
	if (tieBreak(state.points, pointsLimit)) {
		return null;
	}
	return { winner: northSouth > westEast ? 0 : 1 };
}

function randomSeed(): string {
	const [low, high] = crypto.getRandomValues(new Uint32Array(2));
	return ((BigInt(high) << 32n) | BigInt(low)).toString();
}

export class CardGameService {
	db: DrizzleSqliteDODatabase<any>;
	gameService: GameService;
	constructor(db: DrizzleSqliteDODatabase<any>, gameService: GameService) {
		this.db = db;
		this.gameService = gameService;
	}

	private async getGame(tableId: number): Promise<CardGame | undefined> {
		return await this.db.select().from(cardGames).where(eq(cardGames.tableId, tableId)).get();
	}

	public async hasGame(tableId: number): Promise<boolean> {
		return (await this.getGame(tableId)) !== undefined;
	}

	public async deleteGame(tableId: number) {
		await this.db.delete(cardGames).where(eq(cardGames.tableId, tableId));
	}

	private state(game: CardGame, answers: string[] = game.answers): EngineState {
		const reply = replay({ seed: game.seed, first: game.firstSeat, answers });
		if (!reply.ok) {
			// the log only ever holds answers the engine accepted
			throw new Error(`card game of table ${game.tableId} cannot be replayed: ${reply.error}`);
		}
		return reply.state;
	}

	// Who sits where. Partners face each other: the first team gets North and South, the second
	// one East and West. Once the game started the seats no longer move.
	private async seating(tableId: number, game: CardGame | undefined): Promise<Seating> {
		const fullTable = await this.gameService.getTableById(tableId);
		if (!fullTable || fullTable.table.panama) {
			throw new CardGameError('table not found', 404);
		}
		const teams = fullTable.teams;
		const allUsers = teams.flatMap((team) => team.users);
		let blocker: Seating['blocker'] = null;
		let users: (User | null)[];
		let teamNames: [string, string];
		if (game) {
			users = game.seats.map((userId) => allUsers.find((user) => user.id === userId) ?? null);
			const teamOf = (seat: Seat) =>
				teams.find((team) => team.users.some((user) => user.id === game.seats[seat] || user.id === game.seats[seat + 2]))?.name;
			teamNames = [teamOf(0) ?? 'red', teamOf(1) ?? 'black'];
		} else {
			const gameModes = await this.gameService.getGameModes();
			const gameMode = gameModes.find((mode) => mode.id === fullTable.table.gamemodeId);
			if (gameMode?.name !== CARD_GAME_MODE) {
				blocker = 'gameMode';
			} else if (teams.length !== 2 || teams.some((team) => team.users.length !== 2)) {
				blocker = 'teams';
			}
			users = blocker ? allUsers.slice(0, SEATS) : [teams[0].users[0], teams[1].users[0], teams[0].users[1], teams[1].users[1]];
			teamNames = [teams[0]?.name ?? 'red', teams[1]?.name ?? 'black'];
		}
		return { fullTable, users, teamNames, blocker };
	}

	private buildView(
		seating: Seating,
		game: CardGame | undefined,
		step: GameStep | undefined,
		viewerId: number,
		connectedUserIds: Set<number>,
		admin: boolean,
	): GameView {
		const table = seating.fullTable.table;
		const seat = seating.users.findIndex((user) => user?.id === viewerId);
		const me = seat === -1 || seating.blocker ? null : seat;
		const players = seating.users.map((user, index) => ({
			pseudo: user?.pseudo ?? '?',
			team: seating.blocker
				? (seating.fullTable.teams.find((team) => team.users.some((member) => member.id === user?.id))?.name ?? '')
				: seating.teamNames[index % 2],
			connected: user !== null && connectedUserIds.has(user.id),
			bot: game?.bots.includes(index) ?? false,
		}));
		let play: GamePlayView | null = null;
		if (game && step) {
			const state = step.state;
			const asked = state.request.position === me || state.request.kind === 'deal';
			play = {
				rev: step.rev,
				dealNumber: state.dealNumber,
				dealer: state.dealer,
				order: state.order,
				counterClockwise: state.counterClockwise,
				points: state.points,
				litige: state.litige,
				passedDeals: state.passedDeals,
				hand: me === null ? [] : state.hands[me],
				handCounts: state.hands.map((hand) => hand.length),
				cardReturned: state.cardReturned,
				bids: state.bids,
				taker: state.taker,
				trump: state.trump,
				request: { kind: state.request.kind, position: state.request.position, choices: asked ? state.request.choices : [] },
				trick: state.trick,
				lastTrick: state.lastTrick,
				tricksWon: state.tricksWon,
				announces: state.announces,
				lastEvent: state.lastEvent,
				deals: state.deals,
				over: gameOver(state, table.pointsLimit),
				tieBreak: tieBreak(state.points, table.pointsLimit),
			};
		}
		return {
			tableId: table.id,
			tableName: table.name,
			pointsLimit: table.pointsLimit,
			me,
			admin,
			players,
			teamNames: seating.teamNames,
			blocker: seating.blocker,
			game: play,
		};
	}

	// The view of every given viewer, for each of `steps` or, without steps, for the table as it stands.
	public async views(tableId: number, viewerIds: number[], connectedUserIds: Set<number>, steps?: GameStep[]): Promise<Map<number, GameView[]>> {
		const game = await this.getGame(tableId);
		const seating = await this.seating(tableId, game);
		const shown: (GameStep | undefined)[] = !game ? [undefined] : (steps ?? [{ rev: game.answers.length, state: this.state(game) }]);
		const admins = new Set((await this.db.select({ id: users.id }).from(users).where(eq(users.admin, true)).all()).map((user) => user.id));
		const result = new Map<number, GameView[]>();
		for (const viewerId of viewerIds) {
			result.set(
				viewerId,
				shown.map((step) => this.buildView(seating, game, step, viewerId, connectedUserIds, admins.has(viewerId))),
			);
		}
		return result;
	}

	public async view(tableId: number, viewer: User, connectedUserIds: Set<number>): Promise<GameView> {
		return (await this.views(tableId, [viewer.id], connectedUserIds)).get(viewer.id)![0];
	}

	public async start(tableId: number, user: User): Promise<GameStep[]> {
		if (await this.getGame(tableId)) {
			throw new CardGameError('the game has already started');
		}
		const seating = await this.seating(tableId, undefined);
		if (seating.blocker) {
			throw new CardGameError(
				seating.blocker === 'gameMode' ? `only a table of ${CARD_GAME_MODE} can be played online` : 'the game is played by two teams of two players',
			);
		}
		if (!seating.users.some((seated) => seated?.id === user.id)) {
			throw new CardGameError('not on this table', 403);
		}
		if ((await this.gameService.getRounds(tableId)).length > 0) {
			throw new CardGameError('scores were already written for this table: it is played with real cards');
		}
		const game = await this.db
			.insert(cardGames)
			.values({
				tableId,
				seed: randomSeed(),
				firstSeat: Math.floor(Math.random() * SEATS),
				seats: seating.users.map((seated) => seated!.id),
				answers: [],
				bots: [],
				createdAt: Date.now(),
			})
			.returning()
			.get();
		return [{ rev: 0, state: this.state(game) }];
	}

	private async seatedGame(tableId: number, user: User, allowAdmin: boolean = false): Promise<{ game: CardGame; seat: Seat | null }> {
		const game = await this.getGame(tableId);
		if (!game) {
			throw new CardGameError('the game has not started', 404);
		}
		const index = game.seats.indexOf(user.id);
		if (index === -1 && !(allowAdmin && user.admin)) {
			throw new CardGameError('not on this table', 403);
		}
		return { game, seat: index === -1 ? null : index };
	}

	// Gives the answers nobody has to think about: those of the bots, and the new deal after one
	// that nobody took. Stops when a player is asked, or when a scored deal waits to be read.
	// Saves the log and the scored deals, and returns the table after each new answer.
	private async advance(game: CardGame, pending: string[]): Promise<GameStep[]> {
		const answers = [...game.answers];
		const steps: GameStep[] = [];
		let state: EngineState | undefined;
		const give = (answer: string) => {
			const reply = replay({ seed: game.seed, first: game.firstSeat, answers: [...answers, answer] });
			if (!reply.ok) {
				throw new CardGameError(reply.error);
			}
			answers.push(answer);
			state = reply.state;
			steps.push({ rev: answers.length, state });
		};
		for (const answer of pending) {
			give(answer);
		}
		state ??= this.state(game);
		for (let given = 0; given < MAX_AUTOMATIC_ANSWERS; given++) {
			if (state.lastEvent === 'redeal' && state.request.kind === 'deal') {
				give('deal');
			} else if (state.request.kind !== 'deal' && game.bots.includes(state.request.position) && state.bot) {
				give(state.bot);
			} else {
				break;
			}
		}
		if (steps.length > 0) {
			await this.db.update(cardGames).set({ answers }).where(eq(cardGames.tableId, game.tableId));
			const seating = await this.seating(game.tableId, game);
			for (const step of steps) {
				if (step.state.lastEvent === 'dealEnded') {
					await this.recordRound(game.tableId, seating.teamNames, step.state.deals[step.state.deals.length - 1]);
				}
			}
		}
		return steps;
	}

	// Writes a scored deal on the score sheet of the table, the one the players fill by hand when
	// they play with real cards: the list of tables, the history and the statistics read it.
	private async recordRound(tableId: number, teamNames: [string, string], deal: EngineDeal) {
		// the score sheet calls the black team "team 1" (see public/table.js)
		const team1: TeamIndex = teamNames[1] === 'black' ? 1 : 0;
		const attack: TeamIndex = deal.taker % 2;
		const of = <T>(team: TeamIndex, forAttack: T, forDefense: T): T => (team === attack ? forAttack : forDefense);
		const team2: TeamIndex = 1 - team1;
		const capotTeam = deal.result === 'capot' ? attack : deal.result === 'capotDefense' ? 1 - attack : null;
		await this.db.insert(rounds).values({
			tableId,
			contractTeam: teamNames[attack],
			contractValue: null,
			coincheLevel: 1,
			pointsTeam1Raw: of(team1, deal.attack, deal.defense),
			pointsTeam2Raw: of(team2, deal.attack, deal.defense),
			beloteTeam1: deal.belote === team1,
			beloteTeam2: deal.belote === team2,
			capot: capotTeam === null ? null : teamNames[capotTeam],
			scoreTeam1: of(team1, deal.scoreAttack, deal.scoreDefense),
			scoreTeam2: of(team2, deal.scoreAttack, deal.scoreDefense),
			contractSuccess: deal.result === 'made' || deal.result === 'capot',
		});
		await this.db.update(tables).set({ litige: deal.litige }).where(eq(tables.id, tableId));
	}

	private async pointsLimit(tableId: number): Promise<number> {
		const table = await this.db.select().from(tables).where(eq(tables.id, tableId)).get();
		return table?.pointsLimit ?? 1001;
	}

	// A player answers what the engine asks: a bid or a card when it is their turn, and for any
	// player of the table, the next deal once the one on the table is scored.
	public async play(tableId: number, user: User, answer: string): Promise<GameStep[]> {
		const { game, seat } = await this.seatedGame(tableId, user);
		const state = this.state(game);
		if (gameOver(state, await this.pointsLimit(tableId))) {
			throw new CardGameError('the game is over');
		}
		if (state.request.kind === 'deal') {
			if (answer !== 'deal') {
				throw new CardGameError('the deal is over');
			}
		} else if (state.request.position !== seat) {
			throw new CardGameError('not your turn');
		}
		return await this.advance(game, [answer]);
	}

	// Hands a seat to the bot of the engine, or back to its player. Players decide for their own
	// seat; anyone at the table may call the bot for a player who is not there; an admin decides
	// for any seat, seated at the table or not.
	public async setBot(tableId: number, user: User, seat: Seat, on: boolean, connectedUserIds: Set<number>): Promise<GameStep[]> {
		const { game, seat: mySeat } = await this.seatedGame(tableId, user, true);
		if (!Number.isInteger(seat) || seat < 0 || seat >= SEATS) {
			throw new CardGameError('invalid seat');
		}
		const absent = !connectedUserIds.has(game.seats[seat]);
		if (!(user.admin || seat === mySeat || (on && absent))) {
			throw new CardGameError(on ? 'this player is at the table' : 'only this player can take their seat back', 403);
		}
		const bots = on ? [...new Set([...game.bots, seat])].sort() : game.bots.filter((bot) => bot !== seat);
		await this.db.update(cardGames).set({ bots }).where(eq(cardGames.tableId, tableId));
		const state = this.state(game);
		if (gameOver(state, await this.pointsLimit(tableId))) {
			return [];
		}
		return await this.advance({ ...game, bots }, []);
	}

	// Once the game is over, ends the table with the winner the cards gave it. Returns the name of
	// the winning team.
	public async finish(tableId: number, user: User): Promise<string> {
		const { game } = await this.seatedGame(tableId, user, true);
		const over = gameOver(this.state(game), await this.pointsLimit(tableId));
		if (!over) {
			throw new CardGameError('the game is not over');
		}
		const seating = await this.seating(tableId, game);
		const winner = seating.teamNames[over.winner];
		await this.gameService.finish(tableId, winner, undefined);
		return winner;
	}
}
