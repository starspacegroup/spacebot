/**
 * Migration 0123: /room is off unless the server elected it. Servers already using rooms keep
 * it, and an explicit choice is never overridden.
 */
import { describe, expect, it } from 'vitest';
import { readFileSync } from 'node:fs';
import { createSqliteD1 } from './helpers/sqlite-d1.js';

const MIGRATION = readFileSync(
	new URL('../../migrations/0123_room_off_by_default.sql', import.meta.url),
	'utf8'
);

function seed() {
	const db = createSqliteD1(`
		CREATE TABLE commands (id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT, name TEXT, enabled INTEGER, is_built_in INTEGER, updated_at TEXT);
		CREATE TABLE built_in_command_overrides (id INTEGER PRIMARY KEY AUTOINCREMENT, guild_id TEXT NOT NULL, command_id INTEGER NOT NULL, enabled INTEGER, default_member_permissions TEXT, created_at DATETIME DEFAULT CURRENT_TIMESTAMP, updated_at DATETIME DEFAULT CURRENT_TIMESTAMP, UNIQUE(guild_id, command_id));
		CREATE TABLE channel_presets (id INTEGER PRIMARY KEY, guild_id TEXT);
		CREATE TABLE managed_channels (id INTEGER PRIMARY KEY, guild_id TEXT);
		INSERT INTO commands (guild_id,name,enabled,is_built_in) VALUES ('__built_in__','room',1,1),('__built_in__','help',1,1);
		INSERT INTO channel_presets (guild_id) VALUES ('has-preset'),('chose-off');
		INSERT INTO managed_channels (guild_id) VALUES ('has-room'),('chose-off');
		INSERT INTO built_in_command_overrides (guild_id,command_id,enabled) VALUES ('chose-off',1,0),('open-unused',1,NULL),('open-used',1,NULL),('chose-on',1,1);
		INSERT INTO channel_presets (guild_id) VALUES ('open-used');
	`);
	db.exec(MIGRATION);
	return db;
}

async function effective(db: any, guild: string) {
	const row = await db
		.prepare(
			`SELECT COALESCE(o.enabled, c.enabled) AS on_
			 FROM commands c LEFT JOIN built_in_command_overrides o ON o.command_id = c.id AND o.guild_id = ?
			 WHERE c.guild_id = '__built_in__' AND c.name = 'room'`
		)
		.bind(guild)
		.first();
	return Boolean(row.on_);
}

describe('/room is opt-in', () => {
	it('is off for a server that never asked for it', async () => {
		const db = seed();
		expect(await effective(db, 'brand-new')).toBe(false);
		expect(await effective(db, 'open-unused')).toBe(false);
	});

	it('stays on for servers already using rooms', async () => {
		const db = seed();
		expect(await effective(db, 'has-preset')).toBe(true);
		expect(await effective(db, 'has-room')).toBe(true);
		expect(await effective(db, 'open-used')).toBe(true);
	});

	it('keeps an explicit choice, on or off', async () => {
		const db = seed();
		expect(await effective(db, 'chose-on')).toBe(true);
		expect(await effective(db, 'chose-off')).toBe(false);
	});

	it('leaves other commands alone and is safe to run again', async () => {
		const db = seed();
		db.exec(MIGRATION);
		const help = await db.prepare("SELECT enabled FROM commands WHERE name='help'").first();
		expect(help.enabled).toBe(1);
		expect(await effective(db, 'has-preset')).toBe(true);
	});
});
