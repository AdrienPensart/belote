import { sql, SQL } from 'drizzle-orm';
import { sqliteTable, text, integer, primaryKey, AnySQLiteColumn } from 'drizzle-orm/sqlite-core';

// ======================================================================
// USERS TABLE
// ======================================================================
export const users = sqliteTable('users', {
	id: integer('id').primaryKey({ autoIncrement: true }),

	pseudo: text('pseudo').notNull().unique(),
	email: text('email').notNull().unique(),
	password: text('password'),
	ready: integer('ready', { mode: 'boolean' }).notNull().default(false),
	admin: integer('admin', { mode: 'boolean' }).notNull().default(false),
	canPlayTarot: integer('canPlayTarot', { mode: 'boolean' }).notNull().default(false),
	canPlayTwoTables: integer('canPlayTwoTables', { mode: 'boolean' }).notNull().default(false),

	token: text('token').unique(),
	tokenValidity: integer('tokenValidity'),
	// Timestamp (ms) of the last login or authenticated request; null if the user never connected.
	lastConnection: integer('lastConnection'),

	// Queue of the game mode the player is waiting in (one at most), and their answer ('start' or
	// 'wait') to the vote currently open on that queue.
	// queueJoinedAt is since when the player waits: since they joined their queue, or, without queue,
	// since they are "ready" in the Panama. Null for a player in no queue who is not ready.
	queueGameModeId: integer('queueGameModeId').references((): AnySQLiteColumn => gameModes.id, { onDelete: 'set null' }),
	queueJoinedAt: integer('queueJoinedAt'),
	queueVote: text('queueVote'),

	// When the player accepted the welcome disclaimer; null until then, so it is shown at their next visit.
	disclaimerAcceptedAt: integer('disclaimerAcceptedAt'),
});

// ======================================================================
// GAME MODES TABLE
// ======================================================================
export const gameModes = sqliteTable('gamesModes', {
	id: integer('id').primaryKey({ autoIncrement: true }),

	name: text('name').notNull(),
	// Complete tables its queue must be able to fill before a start/wait vote is proposed.
	// Raised each time "wait" wins, back to 2 once tables are distributed.
	queueMinTables: integer('queueMinTables').notNull().default(2),
});

// ======================================================================
// TABLES TABLE
// ======================================================================
export const tables = sqliteTable('tables', {
	id: integer('id').primaryKey({ autoIncrement: true }),

	name: text('name').notNull(),
	panama: integer('panama', { mode: 'boolean' }).notNull().default(false),
	pointsLimit: integer('points_limit').notNull().default(1001),
	scoringMode: text('scoring_mode').notNull().default('belote'),
	litige: integer('litige').notNull().default(0),
	createdAt: integer('created_at'),
	finishedAt: integer('finished_at'),

	gamemodeId: integer('gamemode_id')
		.notNull()
		.references(() => gameModes.id, { onDelete: 'cascade' }),
});

// ======================================================================
// TABLES_USERS (JOIN TABLE)
// ======================================================================
export const tablesUsers = sqliteTable(
	'tables_users',
	{
		tableId: integer('table_id')
			.notNull()
			.references(() => tables.id, { onDelete: 'cascade' }),

		userId: integer('user_id')
			.notNull()
			.references(() => users.id, { onDelete: 'cascade' }),
		winner: integer('winner', { mode: 'boolean' }).notNull().default(false),
		team: text('team'),
	},
	(t: any) => [primaryKey({ columns: [t.tableId, t.userId] })],
);

// ======================================================================
// ROUNDS TABLE
// ======================================================================
export const rounds = sqliteTable('rounds', {
	id: integer('id').primaryKey({ autoIncrement: true }),

	tableId: integer('table_id')
		.notNull()
		.references(() => tables.id, { onDelete: 'cascade' }),

	contractTeam: text('contract_team').notNull(),
	contractValue: integer('contract_value'),
	coincheLevel: integer('coinche_level').notNull().default(1),
	pointsTeam1Raw: integer('points_team1_raw').notNull(),
	pointsTeam2Raw: integer('points_team2_raw').notNull(),
	beloteTeam1: integer('belote_team1', { mode: 'boolean' }).notNull().default(false),
	beloteTeam2: integer('belote_team2', { mode: 'boolean' }).notNull().default(false),
	capot: text('capot'),
	scoreTeam1: integer('score_team1').notNull(),
	scoreTeam2: integer('score_team2').notNull(),
	contractSuccess: integer('contract_success', { mode: 'boolean' }).notNull(),
});

export function lower(email: AnySQLiteColumn): SQL {
	return sql`lower(${email})`;
}

// ======================================================================
// CARD GAMES TABLE
// ======================================================================
// The belote game played online on a table, one at most. The cards are never stored: the engine
// deals the same ones from the same seed, so the game is its seed and every answer given since
// (see src/engine/engine.ts).
export const cardGames = sqliteTable('card_games', {
	tableId: integer('table_id')
		.primaryKey()
		.references(() => tables.id, { onDelete: 'cascade' }),

	seed: text('seed').notNull(),
	// Seat served first in the first deal.
	firstSeat: integer('first_seat').notNull(),
	// User id of each seat: North, East, South, West. Partners face each other.
	seats: text('seats', { mode: 'json' }).$type<number[]>().notNull(),
	// `pass`, `take`, a color, a card or `deal`, oldest first.
	answers: text('answers', { mode: 'json' }).$type<string[]>().notNull(),
	// Seats the bot of the engine plays for.
	bots: text('bots', { mode: 'json' }).$type<number[]>().notNull(),
	createdAt: integer('created_at').notNull(),
});
