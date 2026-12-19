// Admin tooling to browse, export and restore the Durable Object's SQLite database.
// The schema itself is owned by the drizzle migrations: backups only carry data.

export const BACKUP_FORMAT = 'belote-backup';
export const BACKUP_VERSION = 1;

// Never shown in the online explorer (they are still part of backups, which need them to restore accounts).
// The seed of a card game deals its cards: whoever reads it knows every hand.
const MASKED_COLUMNS = ['password', 'token', 'seed'];
const MAX_PAGE_SIZE = 500;

type SqlValue = string | number | null | ArrayBuffer;
type JsonValue = string | number | null | { $blob: string };

export interface TableInfo {
	name: string;
	columns: string[];
	rowCount: number;
}

export interface TablePage {
	table: string;
	columns: string[];
	rows: JsonValue[][];
	total: number;
	limit: number;
	offset: number;
}

export interface Backup {
	format: typeof BACKUP_FORMAT;
	version: number;
	exportedAt: string;
	tables: { [name: string]: { columns: string[]; rows: JsonValue[][] } };
}

export interface ImportResult {
	imported: { [table: string]: number };
	warnings: string[];
}

export class BackupError extends Error {}

function quoteIdentifier(name: string): string {
	return `"${name.replace(/"/g, '""')}"`;
}

function toHex(buffer: ArrayBuffer): string {
	return [...new Uint8Array(buffer)].map((byte) => byte.toString(16).padStart(2, '0')).join('');
}

function fromHex(hex: string): ArrayBuffer {
	const bytes = new Uint8Array(hex.length / 2);
	for (let i = 0; i < bytes.length; i++) {
		bytes[i] = parseInt(hex.slice(2 * i, 2 * i + 2), 16);
	}
	return bytes.buffer;
}

function toJsonValue(value: SqlValue): JsonValue {
	return value instanceof ArrayBuffer ? { $blob: toHex(value) } : value;
}

function fromJsonValue(value: JsonValue): SqlValue {
	return value !== null && typeof value === 'object' ? fromHex(value.$blob) : value;
}

function toSqlLiteral(value: SqlValue): string {
	if (value === null) return 'NULL';
	if (typeof value === 'number') return String(value);
	if (value instanceof ArrayBuffer) return `X'${toHex(value)}'`;
	return `'${value.replace(/'/g, "''")}'`;
}

// SQL condition keeping application objects only: no SQLite/Cloudflare internals and no drizzle migration bookkeeping.
function applicationObject(column: string): string {
	return ['sqlite\\_%', '\\_cf\\_%', '\\_\\_drizzle%'].map((pattern) => `${column} NOT LIKE '${pattern}' ESCAPE '\\'`).join(' AND ');
}

export class DbAdminService {
	constructor(private storage: DurableObjectStorage) {}

	private get sql(): SqlStorage {
		return this.storage.sql;
	}

	// Application tables only: no SQLite/Cloudflare internals and no drizzle migration bookkeeping.
	private tableNames(): string[] {
		return this.sql
			.exec<{ name: string }>(`SELECT name FROM sqlite_master WHERE type = 'table' AND ${applicationObject('name')} ORDER BY name`)
			.toArray()
			.map((row) => row.name);
	}

	private columnNames(table: string): string[] {
		return this.sql
			.exec<{ name: string }>(`SELECT name FROM pragma_table_info(${toSqlLiteral(table)}) ORDER BY cid`)
			.toArray()
			.map((row) => row.name);
	}

	private requireTable(table: string | null): string {
		if (!table || !this.tableNames().includes(table)) {
			throw new BackupError(`unknown table ${table}`);
		}
		return table;
	}

	private allRows(table: string): SqlValue[][] {
		return [...this.sql.exec(`SELECT * FROM ${quoteIdentifier(table)}`).raw()] as SqlValue[][];
	}

	// Called at the end of an import transaction. Throwing here rolls the import back cleanly;
	// letting the commit hit a broken reference would instead make the runtime reset the whole object.
	private checkForeignKeys() {
		const violations = this.sql.exec<{ table: string; parent: string }>('SELECT "table", "parent" FROM pragma_foreign_key_check').toArray();
		if (violations.length > 0) {
			const first = violations[0];
			throw new BackupError(`${violations.length} row(s) reference missing data (first: ${first.table} -> ${first.parent})`);
		}
	}

	listTables(): TableInfo[] {
		return this.tableNames().map((name) => ({
			name,
			columns: this.columnNames(name),
			rowCount: this.sql.exec<{ total: number }>(`SELECT COUNT(*) AS total FROM ${quoteIdentifier(name)}`).one().total,
		}));
	}

	getRows(tableParam: string | null, limitParam: number, offsetParam: number): TablePage {
		const table = this.requireTable(tableParam);
		const limit = Math.min(Math.max(Number.isFinite(limitParam) ? limitParam : 100, 1), MAX_PAGE_SIZE);
		const offset = Math.max(Number.isFinite(offsetParam) ? offsetParam : 0, 0);
		const columns = this.columnNames(table);
		const rows = [...this.sql.exec(`SELECT * FROM ${quoteIdentifier(table)} LIMIT ? OFFSET ?`, limit, offset).raw()] as SqlValue[][];
		const masked = columns.map((column) => MASKED_COLUMNS.includes(column));
		return {
			table,
			columns,
			rows: rows.map((row) => row.map((value, index) => (masked[index] && value !== null ? '•••' : toJsonValue(value)))),
			total: this.sql.exec<{ total: number }>(`SELECT COUNT(*) AS total FROM ${quoteIdentifier(table)}`).one().total,
			limit,
			offset,
		};
	}

	exportJson(): Backup {
		const tables: Backup['tables'] = {};
		for (const name of this.tableNames()) {
			tables[name] = { columns: this.columnNames(name), rows: this.allRows(name).map((row) => row.map(toJsonValue)) };
		}
		return { format: BACKUP_FORMAT, version: BACKUP_VERSION, exportedAt: new Date().toISOString(), tables };
	}

	// A plain SQL script that empties every table then re-inserts the data. It can be re-imported
	// here, or replayed with any SQLite client on a database that has the same schema.
	exportSql(): string {
		const names = this.tableNames();
		const lines = [
			`-- ${BACKUP_FORMAT} v${BACKUP_VERSION}, exported at ${new Date().toISOString()}`,
			'-- Data only: the schema comes from the drizzle migrations.',
			'PRAGMA defer_foreign_keys = ON;',
			...names.map((name) => `DELETE FROM ${quoteIdentifier(name)};`),
		];
		for (const name of names) {
			const columns = this.columnNames(name).map(quoteIdentifier).join(', ');
			for (const row of this.allRows(name)) {
				lines.push(`INSERT INTO ${quoteIdentifier(name)} (${columns}) VALUES (${row.map(toSqlLiteral).join(', ')});`);
			}
		}
		return lines.join('\n') + '\n';
	}

	// The CREATE statements of every application table, index, trigger and view, as SQLite stores them.
	// Structure only, for reference or to prepare an empty database: it is not a backup and cannot be restored here.
	exportSchema(): string {
		const objects = this.sql
			.exec<{ sql: string }>(
				`SELECT sql FROM sqlite_master
				 WHERE sql IS NOT NULL AND ${applicationObject('name')} AND ${applicationObject('tbl_name')}
				 ORDER BY CASE type WHEN 'table' THEN 0 WHEN 'index' THEN 1 WHEN 'view' THEN 2 ELSE 3 END, tbl_name, name`,
			)
			.toArray();
		const lines = [`-- belote-schema, exported at ${new Date().toISOString()}`, '-- Structure only, no data.', ...objects.map((object) => `${object.sql};`)];
		return lines.join('\n') + '\n';
	}

	// Replaces all data with the content of a backup. Everything happens in one transaction:
	// if anything fails the database is left untouched.
	importJson(backup: Backup): ImportResult {
		if (!backup || backup.format !== BACKUP_FORMAT || typeof backup.tables !== 'object' || backup.tables === null) {
			throw new BackupError('not a belote backup file');
		}
		if (backup.version > BACKUP_VERSION) {
			throw new BackupError(`backup version ${backup.version} is newer than supported version ${BACKUP_VERSION}`);
		}
		const existingTables = this.tableNames();
		const result: ImportResult = { imported: {}, warnings: [] };
		this.storage.transactionSync(() => {
			// Foreign keys are checked at commit, so tables can be emptied and filled in any order.
			this.sql.exec('PRAGMA defer_foreign_keys = ON');
			for (const table of existingTables) {
				this.sql.exec(`DELETE FROM ${quoteIdentifier(table)}`);
			}
			for (const [table, data] of Object.entries(backup.tables)) {
				if (!existingTables.includes(table)) {
					result.warnings.push(`table ${table} no longer exists, its ${data.rows.length} rows were skipped`);
					continue;
				}
				const existingColumns = this.columnNames(table);
				const keptIndexes = data.columns.map((column, index) => (existingColumns.includes(column) ? index : -1)).filter((index) => index !== -1);
				for (const column of data.columns.filter((column) => !existingColumns.includes(column))) {
					result.warnings.push(`column ${table}.${column} no longer exists and was skipped`);
				}
				const insert = `INSERT INTO ${quoteIdentifier(table)} (${keptIndexes.map((index) => quoteIdentifier(data.columns[index])).join(', ')}) VALUES (${keptIndexes.map(() => '?').join(', ')})`;
				for (const row of data.rows) {
					this.sql.exec(insert, ...keptIndexes.map((index) => fromJsonValue(row[index])));
				}
				result.imported[table] = data.rows.length;
			}
			for (const table of existingTables.filter((table) => !(table in backup.tables))) {
				result.warnings.push(`table ${table} is not in the backup and is now empty`);
			}
			this.checkForeignKeys();
		});
		return result;
	}

	// Replays a SQL script (normally one produced by exportSql) in one transaction.
	importSql(script: string): ImportResult {
		const before = this.tableNames();
		this.storage.transactionSync(() => {
			this.sql.exec(script);
			this.checkForeignKeys();
		});
		const result: ImportResult = { imported: {}, warnings: [] };
		for (const table of this.listTables()) {
			result.imported[table.name] = table.rowCount;
		}
		for (const table of this.tableNames().filter((table) => !before.includes(table))) {
			result.warnings.push(`the script created table ${table}`);
		}
		return result;
	}

	// An import replaces the users table, including session tokens. Re-attach the session of the
	// admin who ran it so they are not logged out by their own restore.
	keepSession(pseudo: string, token: string | null, tokenValidity: number | null) {
		if (!token || !this.tableNames().includes('users')) return;
		try {
			this.sql.exec('UPDATE users SET token = ?, tokenValidity = ? WHERE lower(pseudo) = lower(?)', token, tokenValidity, pseudo);
		} catch (e) {
			// another restored account already owns this token: nothing to re-attach
		}
	}
}
