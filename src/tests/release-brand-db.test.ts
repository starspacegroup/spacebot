import { afterEach, describe, expect, it, vi } from 'vitest';
import { d1 } from './helpers/d1-sqlite.js';
import { b64, jpeg, png, webp } from './helpers/brand-images.js';
import {
	brandForAgent,
	deleteAsset,
	getAsset,
	getBrand,
	hasBrand,
	insertAsset,
	listAssets,
	resetBrand,
	saveBrand,
} from '../lib/db/brand.js';
import { createAgent } from '../lib/db/recorder.js';
import { createRelease, getRelease, startSession } from '../lib/db/releases.js';
import {
	ASSET_LIMITS,
	assetRefs,
	defaultBrand,
	validateAssetUpload,
	type ValidAsset,
} from '../lib/releases/brand.js';
import { DEFAULT_RELEASE, checkRelease } from '../lib/releases/engine.js';
import * as agentBrand from '../routes/api/recorder/agent/sessions/[sid]/brand/+server.js';
import * as agentAsset from '../routes/api/recorder/agent/assets/[assetId]/+server.js';
import * as adminAsset from '../routes/api/releases/[guildId]/assets/[assetId]/+server.js';
import * as editor from '../routes/admin/[serverId]/releases/brand/+page.server.js';

const G = '900000000000000001';
const G2 = '900000000000000002';
const HOST = '111111111111111111';
const ADMIN = '333333333333333333';

const CUT = { 'migrations/0127_release_rooms.sql': '-- /release, OFF until' };
const fresh = () =>
	d1(
		[
			'migrations/0025_server_plans_and_users.sql',
			'migrations/0127_release_rooms.sql',
			'migrations/0130_release_signature_evidence.sql',
		],
		CUT
	);

const asset = (bytes: Uint8Array, name = 'pic.png'): ValidAsset => {
	const v = validateAssetUpload({ name, data: b64(bytes) });
	if (v.ok === false) throw new Error(v.error);
	return v;
};
const insert = async (db: any, guild: string, bytes = png(64, 64), name = 'pic.png') => {
	const r = await insertAsset(db, guild, asset(bytes, name));
	if (r.ok === false) throw new Error(r.error);
	return r.asset;
};

describe('the brand in the database', () => {
	it('a server that never saved gets the defaults', async () => {
		const db = fresh();
		expect(await getBrand(db, G)).toEqual(defaultBrand());
		expect(await hasBrand(db, G)).toBe(false);
	});

	it('saves a normalised spec and reads it back', async () => {
		const db = fresh();
		const saved = await saveBrand(db, G, {
			brand: { accent: '#112233', evil: 1 },
			scenes: { intro: { seconds: 99 } },
		});
		expect(saved.brand.accent).toBe('#112233');
		expect(saved.scenes.intro.seconds).toBe(10);
		expect(await getBrand(db, G)).toEqual(saved);
		await saveBrand(db, G, { brand: { accent: '#445566' } });
		expect((await getBrand(db, G)).brand.accent).toBe('#445566');
		expect(await hasBrand(db, G)).toBe(true);
	});

	it('survives a damaged row', async () => {
		const db = fresh();
		await db
			.prepare('INSERT INTO release_brand (guild_id, spec, updated_at) VALUES (?, ?, 1)')
			.bind(G, '{not json')
			.run();
		expect(await getBrand(db, G)).toEqual(defaultBrand());
	});

	it('keeps two servers apart', async () => {
		const db = fresh();
		await saveBrand(db, G, { brand: { name: 'One', accent: '#111111' } });
		await saveBrand(db, G2, { brand: { name: 'Two', accent: '#222222' } });
		expect((await getBrand(db, G)).brand.name).toBe('One');
		expect((await getBrand(db, G2)).brand.name).toBe('Two');
		await resetBrand(db, G);
		expect(await hasBrand(db, G)).toBe(false);
		expect((await getBrand(db, G2)).brand.name).toBe('Two');
	});

	it('reset keeps the images', async () => {
		const db = fresh();
		await insert(db, G);
		await saveBrand(db, G, { brand: { name: 'X' } });
		await resetBrand(db, G);
		expect(await listAssets(db, G)).toHaveLength(1);
	});
});

describe('assets in the database', () => {
	it('lists and fetches only the server’s own images', async () => {
		const db = fresh();
		const mine = await insert(db, G, png(10, 20), 'mine.png');
		const theirs = await insert(db, G2, jpeg(30, 40), 'theirs.jpg');
		expect((await listAssets(db, G)).map((a) => a.name)).toEqual(['mine.png']);
		expect((await listAssets(db, G2)).map((a) => a.name)).toEqual(['theirs.jpg']);
		expect(await getAsset(db, G, mine.id)).toMatchObject({
			width: 10,
			height: 20,
			mime: 'image/png',
		});
		expect(await getAsset(db, G, theirs.id)).toBeNull();
		expect(await getAsset(db, G2, mine.id)).toBeNull();
		// the list never carries the bytes
		expect(Object.keys((await listAssets(db, G))[0])).not.toContain('data');
	});

	it('holds at most 20 images a server, and the cap is per server', async () => {
		const db = fresh();
		for (let i = 0; i < ASSET_LIMITS.perServer; i++) await insert(db, G);
		const over = await insertAsset(db, G, asset(png(5, 5)));
		expect(over).toEqual({ ok: false, error: 'limit' });
		expect(await listAssets(db, G)).toHaveLength(20);
		expect((await insertAsset(db, G2, asset(png(5, 5)))).ok).toBe(true);
	});

	it('another server cannot delete an image', async () => {
		const db = fresh();
		const a = await insert(db, G);
		expect(await deleteAsset(db, G2, a.id)).toBe(false);
		expect(await getAsset(db, G, a.id)).not.toBeNull();
	});

	it('deleting an image clears every place the saved brand uses it, and only those', async () => {
		const db = fresh();
		const gone = await insert(db, G, png(8, 8), 'gone.png');
		const kept = await insert(db, G, webp(8, 8), 'kept.webp');
		await saveBrand(db, G, {
			brand: { logo: gone.id, background_image: kept.id },
			scenes: {
				intro: {
					layers: [
						{ type: 'image', asset: gone.id },
						{ type: 'image', asset: kept.id },
					],
				},
				main: { layers: [{ type: 'image', asset: gone.id }] },
				outro: { layers: [{ type: 'image', asset: gone.id }, { type: 'box' }] },
			},
		});
		expect(assetRefs(await getBrand(db, G)).sort()).toEqual([gone.id, kept.id].sort());
		expect(await deleteAsset(db, G, gone.id)).toBe(true);
		const after = await getBrand(db, G);
		expect(assetRefs(after)).toEqual([kept.id]);
		expect(after.brand.logo).toBeNull();
		expect(after.brand.background_image).toBe(kept.id);
		// the layers stay, empty
		expect(after.scenes.intro.layers).toHaveLength(2);
		expect((after.scenes.intro.layers[0] as any).asset).toBeNull();
		expect((after.scenes.intro.layers[1] as any).asset).toBe(kept.id);
		expect(after.scenes.outro.layers).toHaveLength(2);
		expect(await getAsset(db, G, gone.id)).toBeNull();
	});

	it('deleting an image does not touch another server’s brand', async () => {
		const db = fresh();
		const a = await insert(db, G);
		await saveBrand(db, G2, { brand: { logo: a.id } });
		// G2 cannot hold a reference to G's image at all
		expect((await getBrand(db, G2)).brand.logo).toBeNull();
	});

	it('a deleted image with no saved brand is fine', async () => {
		const db = fresh();
		const a = await insert(db, G);
		expect(await deleteAsset(db, G, a.id)).toBe(true);
		expect(await hasBrand(db, G)).toBe(false);
	});

	it('saving drops a reference to an image the server does not have', async () => {
		const db = fresh();
		const mine = await insert(db, G);
		const saved = await saveBrand(db, G, {
			brand: { logo: mine.id, background_image: 'a_other' },
			scenes: { main: { layers: [{ type: 'image', asset: 'a_nope' }] } },
		});
		expect(saved.brand.logo).toBe(mine.id);
		expect(saved.brand.background_image).toBeNull();
		expect((saved.scenes.main.layers[0] as any).asset).toBeNull();
	});
});

// ---------------------------------------------------------------------------------------------
// The agent and admin routes
// ---------------------------------------------------------------------------------------------

async function world() {
	const db = fresh();
	const made: Record<string, any> = {};
	for (const [guild, name] of [
		[G, 'one'],
		[G2, 'two'],
	]) {
		const agent: any = await createAgent(db, guild, `PC ${name}`, HOST);
		const parsed: any = checkRelease({ ...DEFAULT_RELEASE, name: 'Show' });
		const rel: any = await createRelease(db, guild, parsed.value, HOST);
		await db
			.prepare('UPDATE releases SET record_agent_id = ? WHERE id = ?')
			.bind(agent.agent.id, rel.id)
			.run();
		const release = (await getRelease(db, guild, rel.id))!;
		const session = await startSession(db, release, 'Ep', HOST, true, 1000);
		made[guild] = { token: agent.token, sid: session!.id };
	}
	return { db, made };
}
const call = (mod: any, db: any, params: Record<string, string>, token?: string) =>
	mod.GET({
		request: new Request('https://example.test/x', {
			headers: token ? { Authorization: `Bearer ${token}` } : {},
		}),
		params,
		platform: { env: { DB: db } },
	}) as Promise<Response>;

describe('GET /api/recorder/agent/sessions/[sid]/brand', () => {
	it('needs a valid agent token', async () => {
		const { db, made } = await world();
		expect((await call(agentBrand, db, { sid: String(made[G].sid) })).status).toBe(401);
		expect(
			(await call(agentBrand, db, { sid: String(made[G].sid) }, 'sbra_wrong')).status
		).toBe(401);
	});

	it('gives a server with no brand the defaults and an empty list', async () => {
		const { db, made } = await world();
		const res = await call(agentBrand, db, { sid: String(made[G].sid) }, made[G].token);
		expect(res.status).toBe(200);
		const body: any = await res.json();
		expect(body.spec).toEqual(defaultBrand());
		expect(body.assets).toEqual([]);
	});

	it('gives the stored, normalised spec and the images with their agent routes', async () => {
		const { db, made } = await world();
		const a = await insert(db, G, png(40, 30), 'logo.png');
		await insert(db, G2, png(1, 1), 'other.png');
		await saveBrand(db, G, { brand: { accent: '#010203', logo: a.id } });
		const body: any = await (
			await call(agentBrand, db, { sid: String(made[G].sid) }, made[G].token)
		).json();
		expect(body.spec.brand.accent).toBe('#010203');
		expect(body.spec.brand.logo).toBe(a.id);
		expect(body.assets).toEqual([
			{
				id: a.id,
				name: 'logo.png',
				mime: 'image/png',
				bytes: a.bytes,
				url: `/api/recorder/agent/assets/${a.id}`,
			},
		]);
		expect(Object.keys(body)).toEqual(['spec', 'assets']);
	});

	it('is a 404 for another server’s session, and never leaks its brand', async () => {
		const { db, made } = await world();
		await saveBrand(db, G2, { brand: { name: 'Secret' } });
		const res = await call(agentBrand, db, { sid: String(made[G2].sid) }, made[G].token);
		expect(res.status).toBe(404);
		expect(JSON.stringify(await res.json())).not.toContain('Secret');
		expect((await call(agentBrand, db, { sid: 'abc' }, made[G].token)).status).toBe(404);
		expect((await call(agentBrand, db, { sid: '99999' }, made[G].token)).status).toBe(404);
	});

	it('brandForAgent matches the route', async () => {
		const { db } = await world();
		expect((await brandForAgent(db, G)).spec).toEqual(defaultBrand());
	});
});

describe('GET /api/recorder/agent/assets/[assetId]', () => {
	it('serves the bytes with the sniffed type and nosniff', async () => {
		const { db, made } = await world();
		const bytes = jpeg(50, 60);
		// uploaded with a lying claim; the stored type is what the bytes are
		const stored: any = await insertAsset(
			db,
			G,
			validateAssetUpload({
				name: 'x.png',
				data: b64(bytes),
				claimedMime: 'image/png',
			}) as ValidAsset
		);
		const res = await call(agentAsset, db, { assetId: stored.asset.id }, made[G].token);
		expect(res.status).toBe(200);
		expect(res.headers.get('Content-Type')).toBe('image/jpeg');
		expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
		expect(res.headers.get('Cache-Control')).toMatch(/private/);
		expect(new Uint8Array(await res.arrayBuffer())).toEqual(bytes);
	});

	it('needs a token', async () => {
		const { db } = await world();
		const a = await insert(db, G);
		expect((await call(agentAsset, db, { assetId: a.id })).status).toBe(401);
	});

	it('another server’s image is a 404, not a 403', async () => {
		const { db, made } = await world();
		const theirs = await insert(db, G2);
		const res = await call(agentAsset, db, { assetId: theirs.id }, made[G].token);
		expect(res.status).toBe(404);
		expect((await call(agentAsset, db, { assetId: 'a_missing' }, made[G].token)).status).toBe(
			404
		);
		expect((await call(agentAsset, db, { assetId: '../x' }, made[G].token)).status).toBe(404);
	});

	it('never serves stored data that is not an allowed image', async () => {
		const { db, made } = await world();
		await db
			.prepare(
				`INSERT INTO release_assets (id, guild_id, name, mime, bytes, width, height, data, created_at)
				 VALUES ('a_bad', ?, 'x', 'text/html', 5, 1, 1, ?, 1)`
			)
			.bind(G, btoa('<script>alert(1)</script>'))
			.run();
		expect((await call(agentAsset, db, { assetId: 'a_bad' }, made[G].token)).status).toBe(404);
	});
});

describe('GET /api/releases/[guildId]/assets/[assetId] (the editor preview)', () => {
	const admin = (db: any, guild: string, id: string, user?: string) =>
		adminAsset.GET({
			params: { guildId: guild, assetId: id },
			cookies: {
				get: (k: string) =>
					k === 'discord_user_id'
						? user
						: k === 'discord_access_token' && user
							? 't'
							: undefined,
			},
			platform: { env: { DB: db, ADMIN_USER_IDS: ADMIN } },
		} as any) as Promise<Response>;

	it('refuses someone who is not signed in or not an administrator', async () => {
		const db = fresh();
		const a = await insert(db, G);
		expect((await admin(db, G, a.id)).status).toBe(401);
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => Response.json([]))
		);
		const stranger = await adminAsset.GET({
			params: { guildId: G, assetId: a.id },
			cookies: {
				get: (k: string) =>
					k === 'discord_user_id'
						? '444444444444444444'
						: k === 'discord_access_token'
							? 'tok-1'
							: undefined,
				set() {},
				delete() {},
			},
			platform: { env: { DB: db } },
		} as any);
		expect(stranger.status).toBeGreaterThanOrEqual(401);
	});

	it('serves a private, nosniff image to an administrator, and 404s a missing or foreign one', async () => {
		const db = fresh();
		const a = await insert(db, G, webp(20, 20));
		const res = await admin(db, G, a.id, ADMIN);
		expect(res.status).toBe(200);
		expect(res.headers.get('Content-Type')).toBe('image/webp');
		expect(res.headers.get('Cache-Control')).toMatch(/^private/);
		expect(res.headers.get('X-Content-Type-Options')).toBe('nosniff');
		expect((await admin(db, G2, a.id, ADMIN)).status).toBe(404);
		expect((await admin(db, G, 'a_none', ADMIN)).status).toBe(404);
		expect((await admin(db, 'not-a-guild', a.id, ADMIN)).status).toBe(404);
	});
});

// ---------------------------------------------------------------------------------------------
// The editor page: load and form actions
// ---------------------------------------------------------------------------------------------

describe('the editor page', () => {
	afterEach(() => vi.unstubAllGlobals());

	const event = (
		db: any,
		fields: Record<string, string> = {},
		user: string | null = ADMIN,
		env = {}
	) => {
		const body = new FormData();
		for (const [k, v] of Object.entries(fields)) body.set(k, v);
		return {
			params: { serverId: G },
			request: new Request('https://example.test/admin', { method: 'POST', body }),
			cookies: {
				get: (k: string) =>
					k === 'discord_user_id'
						? user
						: k === 'discord_access_token'
							? 'tok-' + Math.random()
							: undefined,
				set() {},
				delete() {},
			},
			platform: { env: { DB: db, ADMIN_USER_IDS: ADMIN, DISCORD_BOT_TOKEN: 'bot', ...env } },
			parent: async () => ({ adminGuilds: [] }),
		} as any;
	};

	it('loads the defaults with the server name filled in', async () => {
		const db = fresh();
		const ev = event(db);
		ev.parent = async () => ({
			adminGuilds: [{ id: G, name: 'Nebula', permissions: '8', owner: true }],
		});
		const data: any = await (editor as any).load(ev);
		expect(data.brand.brand.name).toBe('Nebula');
		expect(data.saved).toBe(false);
		expect(data.assets).toEqual([]);
		expect(data.limits).toEqual({ assets: 20, bytes: 1048576 });
	});

	it('every action refuses a signed-in stranger', async () => {
		const db = fresh();
		vi.stubGlobal(
			'fetch',
			vi.fn(async () => Response.json([]))
		);
		for (const name of ['save', 'reset', 'uploadAsset', 'deleteAsset', 'importIcon'] as const) {
			const res: any = await (editor.actions as any)[name](
				event(db, { spec: '{}', data: b64(png(5, 5)), id: 'a_1' }, '555555555555555555')
			);
			expect(res.status, name).toBeGreaterThanOrEqual(401);
			expect(res.data.success).toBe(false);
		}
		expect(await hasBrand(db, G)).toBe(false);
		expect(await listAssets(db, G)).toEqual([]);
		// and with no sign-in at all
		const anon: any = await editor.actions.save(event(db, { spec: '{}' }, null));
		expect(anon.status).toBe(401);
	});

	it('save normalises and answers with what was stored', async () => {
		const db = fresh();
		const res: any = await editor.actions.save(
			event(db, { spec: JSON.stringify({ brand: { accent: 'red', name: 'Hi' } }) })
		);
		expect(res.success).toBe(true);
		expect(res.spec.brand.accent).toBe('#4ECDC4');
		expect((await getBrand(db, G)).brand.name).toBe('Hi');
	});

	it('save refuses text that is not JSON, and a spec that is far too big', async () => {
		const db = fresh();
		const bad: any = await editor.actions.save(event(db, { spec: '{nope' }));
		expect(bad.status).toBe(400);
		expect(bad.data.code).toBe('badSpec');
		const huge: any = await editor.actions.save(event(db, { spec: ' '.repeat(300_000) }));
		expect(huge.status).toBe(413);
		const none: any = await editor.actions.save(event(db, {}));
		expect(none.status).toBe(400);
	});

	it('uploads an image, and refuses an SVG, a GIF, a lie, and too many', async () => {
		const db = fresh();
		const ok: any = await editor.actions.uploadAsset(
			event(db, { name: 'logo.png', data: b64(png(64, 32)), mime: 'image/png' })
		);
		expect(ok.success).toBe(true);
		expect(ok.asset).toMatchObject({
			name: 'logo.png',
			mime: 'image/png',
			width: 64,
			height: 32,
		});
		expect((await listAssets(db, G))[0].id).toBe(ok.asset.id);

		const svg = btoa('<svg xmlns="http://www.w3.org/2000/svg"/>'.padEnd(80, ' '));
		for (const fields of [
			{ name: 'a.svg', data: svg, mime: 'image/svg+xml' },
			{ name: 'a.png', data: svg, mime: 'image/png' },
			{ name: 'a.gif', data: btoa('GIF89a'.padEnd(80, ' ')), mime: 'image/gif' },
		]) {
			const res: any = await editor.actions.uploadAsset(event(db, fields));
			expect(res.status).toBe(400);
			expect(res.data.code).toBe('unsupported');
		}
		const huge: any = await editor.actions.uploadAsset(
			event(db, { name: 'big', data: 'A'.repeat(2_000_000) })
		);
		expect(huge.status).toBe(413);
		expect(huge.data.code).toBe('tooBig');
		expect(await listAssets(db, G)).toHaveLength(1);

		for (let i = 1; i < 20; i++) await insert(db, G);
		const over: any = await editor.actions.uploadAsset(
			event(db, { name: 'x', data: b64(png(5, 5)) })
		);
		expect(over.data.code).toBe('limit');
	});

	it('deleting through the action cleans the saved brand and refuses a foreign or malformed id', async () => {
		const db = fresh();
		const a = await insert(db, G);
		const other = await insert(db, G2);
		await saveBrand(db, G, { brand: { logo: a.id } });
		const bad: any = await editor.actions.deleteAsset(event(db, { id: other.id }));
		expect(bad.status).toBe(404);
		expect(await getAsset(db, G2, other.id)).not.toBeNull();
		const malformed: any = await editor.actions.deleteAsset(
			event(db, { id: "x'; DROP TABLE" })
		);
		expect(malformed.status).toBe(404);
		const res: any = await editor.actions.deleteAsset(event(db, { id: a.id }));
		expect(res.success).toBe(true);
		expect((await getBrand(db, G)).brand.logo).toBeNull();
	});

	it('reset returns the defaults and keeps the images', async () => {
		const db = fresh();
		await insert(db, G);
		await saveBrand(db, G, { brand: { accent: '#000001' } });
		const res: any = await editor.actions.reset(event(db));
		expect(res.spec).toEqual(defaultBrand());
		expect(await listAssets(db, G)).toHaveLength(1);
	});

	describe('importing the server icon', () => {
		const hash = 'a'.repeat(32);
		const stub = (guild: any, icon: Response | (() => Response)) =>
			vi.stubGlobal(
				'fetch',
				vi.fn(async (url: any) => {
					const u = String(url?.url ?? url);
					if (u.startsWith('https://discord.com/api')) return Response.json(guild);
					if (u.startsWith('https://cdn.discordapp.com/icons/'))
						return typeof icon === 'function' ? icon() : icon;
					throw new Error('unexpected fetch ' + u);
				})
			);

		it('fetches it on the server and stores it as an image', async () => {
			const db = fresh();
			const png64 = png(512, 512);
			stub({ id: G, icon: hash }, () => new Response(png64 as any));
			const res: any = await editor.actions.importIcon(event(db));
			expect(res.success).toBe(true);
			expect(res.asset).toMatchObject({ name: 'Server icon', mime: 'image/png', width: 512 });
			const calls = (fetch as any).mock.calls.map((c: any) => String(c[0]));
			expect(calls.some((u: string) => u.includes(`/icons/${G}/${hash}.png`))).toBe(true);
			// a second time says it is already there
			const again: any = await editor.actions.importIcon(event(db));
			expect(again.data.code).toBe('iconExists');
			expect(await listAssets(db, G)).toHaveLength(1);
		});

		it('says so when the server has no icon, and refuses a hash that is not a Discord hash', async () => {
			const db = fresh();
			stub({ id: G, icon: null }, () => new Response(png(5, 5) as any));
			expect(((await editor.actions.importIcon(event(db))) as any).data.code).toBe('noIcon');
			stub({ id: G, icon: '../../evil' }, () => new Response(png(5, 5) as any));
			expect(((await editor.actions.importIcon(event(db))) as any).data.code).toBe('noIcon');
			expect(
				(fetch as any).mock.calls.every((c: any) => !String(c[0]).includes('evil'))
			).toBe(true);
		});

		it('does not store something that is not an image', async () => {
			const db = fresh();
			stub({ id: G, icon: hash }, () => new Response('<svg/>'.padEnd(80, ' ')));
			const res: any = await editor.actions.importIcon(event(db));
			expect(res.data.code).toBe('unsupported');
			expect(await listAssets(db, G)).toEqual([]);
		});

		it('says the server is unreachable when Discord or the CDN fails', async () => {
			const db = fresh();
			stub({ id: G, icon: hash }, () => new Response('nope', { status: 500 }));
			expect(((await editor.actions.importIcon(event(db))) as any).data.code).toBe(
				'unavailable'
			);
		});
	});
});
