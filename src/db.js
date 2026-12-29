import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS licenses (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    key_hash TEXT NOT NULL UNIQUE,
    key_mask TEXT NOT NULL,
    duration_seconds INTEGER,
    created_at INTEGER NOT NULL,
    created_by TEXT NOT NULL,
    note TEXT,
    discord_user_id TEXT,
    discord_username TEXT,
    assigned_by TEXT,
    assigned_at INTEGER,
    starts_at INTEGER,
    expires_at INTEGER,
    hwid_hash TEXT,
    hwid_bound_at INTEGER,
    revoked_at INTEGER,
    revoked_by TEXT,
    revoke_reason TEXT,
    last_used_at INTEGER,
    client_last_seen_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_licenses_discord_user ON licenses(discord_user_id);
CREATE INDEX IF NOT EXISTS idx_licenses_created_at ON licenses(created_at);
`;

function ensureColumn(db, table, column, definition) {
    const columns = db.prepare(`PRAGMA table_info(${table})`).all();
    if (!columns.some((entry) => entry.name === column)) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
    }
}

export function openDatabase(dbPath) {
    if (dbPath !== ':memory:') {
        const resolved = path.resolve(dbPath);
        fs.mkdirSync(path.dirname(resolved), { recursive: true });
        dbPath = resolved;
    }
    const db = new DatabaseSync(dbPath);
    db.exec('PRAGMA foreign_keys = ON;');
    db.exec('PRAGMA busy_timeout = 5000;');
    if (dbPath !== ':memory:') {
        db.exec('PRAGMA journal_mode = WAL;');
    }
    db.exec(SCHEMA);
    // Databases created before in-game presence tracking need the new column.
    ensureColumn(db, 'licenses', 'client_last_seen_at', 'INTEGER');
    return db;
}
