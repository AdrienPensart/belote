import { and, eq, inArray, isNotNull, notInArray } from 'drizzle-orm';
import { DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { gameModes, users } from '../db/schema';
import { GameMode, Team, User } from '../db/schema.types';
import { shuffleArray } from '../helpers';
import { TEAMS } from '../table';
import { GameService } from './GameService';

// Game modes that have a queue, with the number of players of one table. Tarot has none:
// gathering two tables of five is too rare, it stays handled by the global distribution.
export const QUEUE_TABLE_SIZES: { [gameModeName: string]: number } = { Belote: 4, Coinche: 4 };
// A queue proposes to start once it can fill this many complete tables.
export const QUEUE_MIN_TABLES = 2;

export type QueueVote = 'start' | 'wait';

export type QueueState = {
	gameModeId: number;
	name: string;
	tableSize: number;
	// oldest arrival first; waitingSeconds is computed by the server, so it does not depend on the viewer's clock
	players: { pseudo: string; vote: QueueVote | null; joinedAt: number | null; waitingSeconds: number }[];
	completeTables: number;
	// complete tables needed before the vote is (re)proposed
	minTables: number;
	voteOpen: boolean;
	startVotes: number;
	waitVotes: number;
};

export class QueueError extends Error {}

// Players waiting in the Panama can join the queue of one game mode. When a queue can fill enough
// complete tables, its players vote to start or to wait for more players. Once all of them have
// answered, strictly more "start" than "wait" distributes the tables of that queue.
export class QueueService {
	db: DrizzleSqliteDODatabase<any>;
	gameService: GameService;
	constructor(db: DrizzleSqliteDODatabase<any>, gameService: GameService) {
		this.db = db;
		this.gameService = gameService;
	}

	private async queueModes(): Promise<GameMode[]> {
		return (await this.gameService.getGameModes()).filter((gameMode) => gameMode.name in QUEUE_TABLE_SIZES);
	}

	// Only players sitting in the Panama wait in a queue, oldest arrival first.
	private async members(): Promise<Map<number, User[]>> {
		const panamaUsers = (await this.gameService.getPanamaTable()).teams[0].users;
		const members = new Map<number, User[]>();
		for (const user of panamaUsers) {
			if (user.queueGameModeId != null) {
				members.set(user.queueGameModeId, [...(members.get(user.queueGameModeId) ?? []), user]);
			}
		}
		for (const queue of members.values()) {
			queue.sort((a, b) => (a.queueJoinedAt ?? 0) - (b.queueJoinedAt ?? 0) || a.id - b.id);
		}
		return members;
	}

	private state(gameMode: GameMode, players: User[]): QueueState {
		const tableSize = QUEUE_TABLE_SIZES[gameMode.name];
		const completeTables = Math.floor(players.length / tableSize);
		const voteOpen = completeTables >= Math.max(QUEUE_MIN_TABLES, gameMode.queueMinTables);
		const now = Date.now();
		return {
			gameModeId: gameMode.id,
			name: gameMode.name,
			tableSize,
			players: players.map((user) => ({
				pseudo: user.pseudo,
				// an answer given before the vote opens (by an admin) or kept from an interrupted vote is shown too
				vote: user.queueVote as QueueVote | null,
				joinedAt: user.queueJoinedAt,
				waitingSeconds: user.queueJoinedAt ? Math.max(0, Math.floor((now - user.queueJoinedAt) / 1000)) : 0,
			})),
			completeTables,
			minTables: Math.max(QUEUE_MIN_TABLES, gameMode.queueMinTables),
			voteOpen,
			startVotes: players.filter((user) => user.queueVote === 'start').length,
			waitVotes: players.filter((user) => user.queueVote === 'wait').length,
		};
	}

	async getQueues(): Promise<QueueState[]> {
		const members = await this.members();
		return (await this.queueModes()).map((gameMode) => this.state(gameMode, members.get(gameMode.id) ?? []));
	}

	// Joins the queue of a game mode, leaving the previous one; null leaves the current queue.
	// The waiting time of the queue starts when joining it. Out of a queue, a player waits only
	// while they are ready (see GameService.syncReadyWaiting).
	async join(user: User, gameModeId: number | null) {
		if (gameModeId === null) {
			// only a player who was in a queue: the others keep the date since when they are ready
			await this.db
				.update(users)
				.set({ queueGameModeId: null, queueJoinedAt: this.gameService.waitingSinceNowIfReady(), queueVote: null })
				.where(and(eq(users.id, user.id), isNotNull(users.queueGameModeId)));
			return;
		}
		if (!(await this.queueModes()).some((gameMode) => gameMode.id === gameModeId)) {
			throw new QueueError('this game mode has no queue');
		}
		const panamaUsers = (await this.gameService.getPanamaTable()).teams[0].users;
		const current = panamaUsers.find((panamaUser) => panamaUser.id === user.id);
		if (!current) {
			throw new QueueError('only players waiting in the panama can join a queue');
		}
		if (current.queueGameModeId === gameModeId) {
			return;
		}
		// no longer "ready": the queue seats this player, not the regular distribution
		await this.db
			.update(users)
			.set({ queueGameModeId: gameModeId, queueJoinedAt: Date.now(), queueVote: null, ready: false })
			.where(eq(users.id, user.id));
	}

	// A player answers the vote open on their queue. An admin can also record the answer in advance
	// (evenIfClosed): it counts as soon as the vote opens.
	async vote(user: User, vote: QueueVote, evenIfClosed: boolean = false) {
		const queue = (await this.getQueues()).find((state) => state.players.some((player) => player.pseudo === user.pseudo));
		if (!queue) {
			throw new QueueError('this player is in no queue');
		}
		if (!queue.voteOpen && !evenIfClosed) {
			throw new QueueError('no vote is open for you');
		}
		await this.db.update(users).set({ queueVote: vote }).where(eq(users.id, user.id));
	}

	// Local testing only: every test user (pseudo "test_...") waiting in a queue gives the same answer.
	async voteForTestUsers(vote: QueueVote) {
		const members = [...(await this.members()).values()].flat().filter((user) => user.pseudo.startsWith('test_'));
		if (members.length > 0) {
			await this.db
				.update(users)
				.set({ queueVote: vote })
				.where(
					inArray(
						users.id,
						members.map((user) => user.id),
					),
				);
		}
	}

	private async clearVotes(gameModeId: number) {
		await this.db
			.update(users)
			.set({ queueVote: null })
			.where(and(eq(users.queueGameModeId, gameModeId), isNotNull(users.queueVote)));
	}

	private async setMinTables(gameMode: GameMode, minTables: number) {
		if (gameMode.queueMinTables !== minTables) {
			await this.db.update(gameModes).set({ queueMinTables: minTables }).where(eq(gameModes.id, gameMode.id));
		}
	}

	// Applies the rules after any change (arrival, departure, vote). Returns true when tables were distributed.
	async evaluate(): Promise<boolean> {
		let distributed = false;
		const queueModes = await this.queueModes();
		// nobody stays in the queue of a game mode that has no queue (any more)
		await this.db
			.update(users)
			.set({ queueGameModeId: null, queueJoinedAt: this.gameService.waitingSinceNowIfReady(), queueVote: null })
			.where(
				and(
					isNotNull(users.queueGameModeId),
					notInArray(
						users.queueGameModeId,
						queueModes.map((gameMode) => gameMode.id),
					),
				),
			);
		const members = await this.members();
		for (const gameMode of queueModes) {
			const players = members.get(gameMode.id) ?? [];
			const queue = this.state(gameMode, players);
			// Arrivals and departures never touch the answers already given: a vote interrupted because
			// a player left resumes with the same answers when the queue is large enough again.
			if (queue.completeTables < QUEUE_MIN_TABLES) {
				// not enough players (any more): the next vote is proposed at the minimum again
				await this.setMinTables(gameMode, QUEUE_MIN_TABLES);
				continue;
			}
			if (!queue.voteOpen) {
				// "wait" won earlier: nothing is proposed until one more table can be filled
				continue;
			}
			if (queue.startVotes + queue.waitVotes < players.length) {
				// every player of the queue must answer, even when the outcome is already certain
				continue;
			}
			// the same rule whatever the size of the queue: strictly more "start" than "wait"
			if (queue.startVotes > queue.waitVotes) {
				await this.distribute(gameMode, players.slice(0, queue.completeTables * queue.tableSize));
				await this.setMinTables(gameMode, QUEUE_MIN_TABLES);
				await this.clearVotes(gameMode.id);
				distributed = true;
			} else {
				// "wait" has as many votes or more: a tie means waiting
				await this.setMinTables(gameMode, queue.completeTables + 1);
				await this.clearVotes(gameMode.id);
			}
		}
		return distributed;
	}

	// Admin decision: takes every player out of a queue. Returns the number of players removed.
	async empty(gameModeId: number): Promise<number> {
		const gameMode = (await this.queueModes()).find((queueMode) => queueMode.id === gameModeId);
		if (!gameMode) {
			throw new QueueError('this game mode has no queue');
		}
		const players = (await this.members()).get(gameMode.id) ?? [];
		// they stay in the Panama, where only the ready players wait
		await this.db
			.update(users)
			.set({ queueGameModeId: null, queueJoinedAt: this.gameService.waitingSinceNowIfReady(), queueVote: null })
			.where(eq(users.queueGameModeId, gameMode.id));
		await this.setMinTables(gameMode, QUEUE_MIN_TABLES);
		return players.length;
	}

	// Admin decision: distributes every complete table of a queue right away, without vote and even
	// with a single complete table. Returns the number of tables created.
	async forceDistribute(gameModeId: number): Promise<number> {
		const gameMode = (await this.queueModes()).find((queueMode) => queueMode.id === gameModeId);
		if (!gameMode) {
			throw new QueueError('this game mode has no queue');
		}
		const players = (await this.members()).get(gameMode.id) ?? [];
		const queue = this.state(gameMode, players);
		if (queue.completeTables === 0) {
			throw new QueueError('not enough players in this queue to fill a table');
		}
		await this.distribute(gameMode, players.slice(0, queue.completeTables * queue.tableSize));
		await this.setMinTables(gameMode, QUEUE_MIN_TABLES);
		await this.clearVotes(gameMode.id);
		return queue.completeTables;
	}

	// Seats the given players (a multiple of the table size) on new tables, with random seats and teams.
	// Players who arrived too late for a complete table stay in the queue.
	private async distribute(gameMode: GameMode, players: User[]) {
		const tableSize = QUEUE_TABLE_SIZES[gameMode.name];
		const shuffled = shuffleArray(players);
		for (let first = 0; first < shuffled.length; first += tableSize) {
			const seated = shuffled.slice(first, first + tableSize);
			// teams of two
			const teams: Team[] = [];
			for (let index = 0; index < seated.length; index += 2) {
				teams.push({ name: TEAMS[teams.length], users: seated.slice(index, index + 2) });
			}
			await this.gameService.createTable(await this.gameService.nextTableName(gameMode.name), gameMode.id, teams);
		}
	}
}
