import { DurableObject } from 'cloudflare:workers';
import { AlarmEvent, FullTable, GameHistory, GameMode, InsertRound, Round, Stat, User } from './db/schema.types';
import { drizzle, type DrizzleSqliteDODatabase } from 'drizzle-orm/durable-sqlite';
import { GameService } from './services/GameService';
import { UserService } from './services/UserService';
import { DbAdminService } from './services/DbAdminService';
import { QUEUE_TABLE_SIZES, QueueError, QueueService, QueueVote } from './services/QueueService';
import { migrate } from 'drizzle-orm/durable-sqlite/migrator';
import migrations from '../drizzle/migrations';
import * as schema from './db/schema';
import { handleRequest } from './router';

const REPEAT_ALARM_TIMER = 3600000;
export class MyDurableObject extends DurableObject<Env> {
	storage: DurableObjectStorage;
	db: DrizzleSqliteDODatabase<any>;
	gameService: GameService;
	userService: UserService;
	dbAdminService: DbAdminService;
	queueService: QueueService;
	constructor(ctx: DurableObjectState, env: Env) {
		super(ctx, env);
		this.storage = ctx.storage;
		this.db = drizzle(this.storage, { schema, logger: false });
		this.gameService = new GameService(this.db);
		this.userService = new UserService(this.db);
		this.dbAdminService = new DbAdminService(this.storage);
		this.queueService = new QueueService(this.db, this.gameService);
		ctx.blockConcurrencyWhile(async () => {
			await this._migrate();
			// hourly cleanup of users whose session expired
			if ((await this.storage.get('event:repeatTimer1Hour')) === undefined) {
				await this.scheduleEvent('repeatTimer1Hour', Date.now() + REPEAT_ALARM_TIMER, REPEAT_ALARM_TIMER);
			}
			let currentAlarm = await this.storage.getAlarm();
			if (currentAlarm != null && currentAlarm < Date.now()) {
				await this.alarm();
			}
		});
	}
	async _migrate() {
		await migrate(this.db, migrations);
	}

	async getStats(user: User): Promise<Stat[]> {
		return await this.gameService.getStats(user);
	}

	async getRankings() {
		return await this.gameService.getRankings();
	}

	async getHistory(user: User, limit: number = 50): Promise<GameHistory[]> {
		return await this.gameService.getHistory(user, limit);
	}

	async adminCreateUser(request: Request) {
		return await this.userService.adminCreateUser(request);
	}

	async adminCreateRandomUser() {
		const user = await this.userService.adminCreateRandomUser();
		await this.gameService.addUserToTable(user, (await this.gameService.getPanamaTable()).table.id);
		// waits in the queue of a random game mode
		const queueModes = (await this.gameService.getGameModes()).filter((gameMode) => gameMode.name in QUEUE_TABLE_SIZES);
		const queue = queueModes[Math.floor(Math.random() * queueModes.length)];
		await this.queueService.join(user, queue.id);
		await this.queueService.evaluate();
		return new Response(JSON.stringify({ pseudo: user.pseudo, queue: queue.name }), { status: 200 });
	}

	async getQueues() {
		return await this.queueService.getQueues();
	}
	// Each of these returns true when the change made a queue distribute its tables.
	async joinQueue(user: User, gameModeId: number | null): Promise<boolean> {
		await this.queueService.join(user, gameModeId);
		return await this.queueService.evaluate();
	}
	async voteQueue(user: User, vote: QueueVote): Promise<boolean> {
		await this.queueService.vote(user, vote);
		return await this.queueService.evaluate();
	}
	// Moves a Panama player to the queue of a game mode, or out of any queue with null.
	async adminSetUserQueue(pseudo: string, gameModeId: number | null): Promise<boolean> {
		const panamaUsers = (await this.gameService.getPanamaTable()).teams[0].users;
		const user = panamaUsers.find((panamaUser) => panamaUser.pseudo === pseudo);
		if (!user) {
			throw new QueueError('only players waiting in the panama can join a queue');
		}
		await this.queueService.join(user, gameModeId);
		return await this.queueService.evaluate();
	}
	// Casts the vote of a queued player in their place, at any time.
	async adminVoteForUser(pseudo: string, vote: QueueVote): Promise<boolean> {
		const panamaUsers = (await this.gameService.getPanamaTable()).teams[0].users;
		const user = panamaUsers.find((panamaUser) => panamaUser.pseudo === pseudo);
		if (!user) {
			throw new QueueError('this player is in no queue');
		}
		// allowed even before the vote opens: the answer is kept and counts when it does
		await this.queueService.vote(user, vote, true);
		return await this.queueService.evaluate();
	}
	async adminEmptyQueue(gameModeId: number): Promise<number> {
		return await this.queueService.empty(gameModeId);
	}
	async adminDistributeQueue(gameModeId: number): Promise<number> {
		return await this.queueService.forceDistribute(gameModeId);
	}
	async adminVoteForTestUsers(vote: QueueVote): Promise<boolean> {
		await this.queueService.voteForTestUsers(vote);
		return await this.queueService.evaluate();
	}

	async adminUpdateUser(request: Request, userId: number) {
		const response = await this.userService.adminUpdateUser(request, userId);
		await this.gameService.syncReadyWaiting();
		return response;
	}

	async adminDeleteUser(userId: number) {
		const response = await this.userService.adminDeleteUser(userId);
		await this.queueService.evaluate();
		return response;
	}

	async adminGenerateToken(userId: number) {
		return await this.userService.adminGenerateToken(userId);
	}

	async adminAddUserToPanama(userId: number) {
		const user = await this.userService.getUserById(userId);
		if (!user) {
			return new Response('user not found', { status: 404 });
		}
		await this.gameService.addUserToTable(user, (await this.gameService.getPanamaTable()).table.id);
		return new Response(JSON.stringify({ message: 'user added to panama' }), { status: 200 });
	}

	async passwordChange(request: Request, pseudo: string, admin: boolean): Promise<Response> {
		return this.userService.passwordChange(request, pseudo, admin);
	}
	async createAccount(request: Request): Promise<Response> {
		const result = await this.userService.createAccount(request);
		if (result instanceof Response) {
			return result;
		}
		await this.gameService.addUserToTable(result, (await this.gameService.getPanamaTable()).table.id);
		const token = Buffer.from(result.token!!).toString('base64');
		const response = new Response(token, {
			status: 200,
		});
		response.headers.set('Authorization', token);
		return response;
	}
	async authenticate(request: Request): Promise<Response> {
		const user = await this.userService.authenticate(request);
		if (!user) {
			return new Response('you need to login (authentication)', {
				status: 401,
			});
		}
		await this.gameService.addUserToTable(user, (await this.gameService.getPanamaTable()).table.id);
		const token = Buffer.from(user.token!!).toString('base64');
		const response = new Response(token, {
			status: 200,
		});
		response.headers.set('Authorization', token);
		return response;
	}
	async validateToken(token: string | undefined, admin: boolean = false): Promise<User | Response> {
		await this.userService.genMissingTokens();
		return this.userService.validateToken(token, admin);
	}
	async acceptDisclaimer(userId: number) {
		await this.userService.acceptDisclaimer(userId);
	}
	async changeUserState(request: Request, pseudo: string) {
		await this.userService.changeUserState(request, pseudo);
		await this.gameService.syncReadyWaiting();
	}
	async getGameModes(): Promise<GameMode[]> {
		return await this.gameService.getGameModes();
	}
	async createManualTable(pseudos: string[], gameMode: GameMode) {
		await this.gameService.createManualTable(pseudos, gameMode);
		await this.queueService.evaluate();
	}
	async quit(pseudo: string) {
		const userId = await this.userService.quit(pseudo);
		await this.gameService.quit(userId);
		await this.queueService.evaluate();
	}
	// Ends the session of every user but the given one: they leave the Panama and their queue, and
	// must log in again. Tables being played are deleted first, without winner, so nobody stays seated.
	// Returns the number of users logged out.
	async adminLogoutEveryoneExcept(pseudo: string): Promise<number> {
		await this.adminDeleteAllTables();
		const others = (await this.userService.getUserList()).filter((user) => user.pseudo.toLowerCase() !== pseudo.toLowerCase());
		for (const other of others) {
			const userId = await this.userService.quit(other.pseudo);
			await this.gameService.quit(userId);
		}
		await this.queueService.evaluate();
		return others.length;
	}
	async finish(tableId: number, winningTeam: string, pseudo: string | undefined) {
		return await this.gameService.finish(tableId, winningTeam, pseudo);
	}
	async deleteTable(tableId: number) {
		return await this.gameService.deleteTable(tableId);
	}
	async getFinishedTables() {
		return await this.gameService.getFinishedTables();
	}
	async getAllTables() {
		return await this.gameService.getAllTables();
	}

	async scheduleEvent(id: string, runAt: number, repeatMs: number | undefined = undefined) {
		await this.ctx.storage.put(`event:${id}`, { id, runAt, repeatMs });
		const currentAlarm = await this.ctx.storage.getAlarm();
		if (!currentAlarm || runAt < currentAlarm) {
			await this.ctx.storage.setAlarm(runAt);
		}
	}

	async alarm() {
		const now = Date.now();
		const events: Map<string, AlarmEvent> = await this.ctx.storage.list({ prefix: 'event:' });
		let nextAlarm = null;

		for (const [key, event] of events) {
			if (event.runAt <= now) {
				await this.processEvent(event);
				if (event.repeatMs) {
					event.runAt = now + event.repeatMs;
					await this.ctx.storage.put(key, event);
				} else {
					await this.ctx.storage.delete(key);
				}
			}
			// Track the next event time
			if (event.runAt > now && (!nextAlarm || event.runAt < nextAlarm)) {
				nextAlarm = event.runAt;
			}
		}

		if (nextAlarm) await this.ctx.storage.setAlarm(nextAlarm);
	}
	async processEvent(event: AlarmEvent) {
		console.log(`Processing event ${event.id}`);
		switch (event.id) {
			case 'repeatTimer1Hour':
				await this.gameService.removeDisconnectedUsers();
				if (await this.queueService.evaluate()) {
					await this.notifyAll('queue tables distributed');
				}
				break;
		}
	}
	async getUserList() {
		return await this.userService.getUserList();
	}

	async getFullUserList() {
		return await this.userService.adminGetFullUserList();
	}

	async adminPreviewTables() {
		return await this.gameService.previewTables();
	}

	async adminGenerateTables() {
		await this.gameService.generateTables();
	}

	async adminDeleteAllTables() {
		const allTables = await this.gameService.getTables();
		const panamaTable = await this.gameService.getPanamaTable();
		for (const fullTable of allTables.filter((fullTable) => fullTable.table.id !== panamaTable.table.id)) {
			await this.gameService.deleteTable(fullTable.table.id);
		}
	}

	async adminShuffleTables() {
		// clear all tables
		await this.adminDeleteAllTables();

		// regenerate
		await this.adminGenerateTables();
	}

	async swapPartner(tableId: number, user: User): Promise<string> {
		return await this.gameService.swapPartner(tableId, user);
	}

	async swapPeople(pseudos: string[]) {
		await this.gameService.swapPeople(pseudos);
	}

	async changeReadyState(request: Request) {
		await this.gameService.changeReadyState(request);
		await this.gameService.syncReadyWaiting();
	}

	async getTables(): Promise<FullTable[]> {
		return this.gameService.getTables();
	}
	async isUserOnTable(tableId: number, pseudo: string): Promise<boolean> {
		return this.gameService.isUserOnTable(tableId, pseudo);
	}
	async getRounds(tableId: number): Promise<Round[]> {
		return this.gameService.getRounds(tableId);
	}
	async addRound(tableId: number, data: InsertRound, newLitige: number = 0): Promise<Round> {
		return this.gameService.addRound(tableId, data, newLitige);
	}
	async deleteRound(tableId: number, roundId: number): Promise<void> {
		return this.gameService.deleteRound(tableId, roundId);
	}
	async updateTableSettings(tableId: number, pointsLimit: number, scoringMode: string): Promise<void> {
		return this.gameService.updateTableSettings(tableId, pointsLimit, scoringMode);
	}
	async getTableById(tableId: number): Promise<FullTable | undefined> {
		return this.gameService.getTableById(tableId);
	}
	async notifyAll(reason: string) {
		// The runtime tracks accepted sockets across hibernation; an in-memory list would not survive it.
		for (const socket of this.ctx.getWebSockets()) {
			try {
				socket.send(`you must refresh tables because: ${reason}`);
			} catch (e) {
				// socket is closing or already closed
			}
		}
	}
	async fetch(request: Request): Promise<Response> {
		return handleRequest(request, this);
	}
	acceptSocket(): Response {
		const webSocketPair = new WebSocketPair();
		const [client, server] = Object.values(webSocketPair);
		this.ctx.acceptWebSocket(server);
		return new Response(null, {
			status: 101,
			webSocket: client,
		});
	}
	async webSocketClose(ws: WebSocket, code: number, reason: string) {
		try {
			ws.close(code, reason);
		} catch (e) {
			// already closed, or a code that cannot be echoed back
		}
	}
}
