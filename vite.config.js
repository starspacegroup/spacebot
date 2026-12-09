import { readFileSync } from 'node:fs';
import { execSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import adapter from '@sveltejs/adapter-cloudflare';
import { sveltekit } from '@sveltejs/kit/vite';
import { vitePreprocess } from '@sveltejs/vite-plugin-svelte';
import { defineConfig } from 'vite';

/**
 * Vite plugin that fixes stale dep hash 504s when serving through cloudflared.
 *
 * Problem: Vite optimizes deps and tags them with a browser hash (?v=abc123).
 * When the hash changes (e.g. after a restart or re-optimization), browsers
 * with cached modules still request the OLD hash. Vite returns 504 for hash
 * mismatches, which breaks hydration entirely — no client-side JS works.
 *
 * Fix: Intercept requests for optimized dep files and strip the ?v= parameter
 * so Vite always serves the current version regardless of what hash the browser
 * is requesting. The browser will get the right content and on next navigation
 * SvelteKit's version check will force a full reload if needed.
 */
/**
 * Vite plugin that stubs out native Node.js modules during production builds.
 *
 * Problem: mcp-client.js dynamically imports better-sqlite3 for local gateway
 * usage. Even though the import is dynamic and gated behind runtime conditions,
 * Vite still bundles it — pulling in fs, path, util, and native bindings that
 * cause Wrangler's esbuild to fail with "Could not resolve" errors.
 *
 * Fix: During builds only, intercept the better-sqlite3 import and replace it
 * with a stub module. The code paths that use it are never reached on Workers.
 */
function excludeNativeModules() {
	return {
		name: 'exclude-native-modules',
		apply: 'build',
		resolveId(source) {
			if (source === 'better-sqlite3') {
				return '\0virtual:better-sqlite3-stub';
			}
		},
		load(id) {
			if (id === '\0virtual:better-sqlite3-stub') {
				return 'export default class Database { constructor() { throw new Error("better-sqlite3 is not available in Cloudflare Workers"); } }';
			}
		},
	};
}

/**
 * resvg's WebAssembly for Cloudflare Workers. Workers refuse to compile WebAssembly from bytes, so
 * the worker must import a precompiled module. `static/resvg_bg.wasm` is copied to the output root
 * next to `_worker.js`; this leaves `import('virtual:resvg-wasm')` as a plain
 * `import('./resvg_bg.wasm')` for Cloudflare's bundler to turn into a module. Where that import does
 * not exist (Node, tests) src/lib/svg-to-png.ts catches the failure and loads the bytes instead.
 */
function resvgWasmModule() {
	return {
		name: 'resvg-wasm-module',
		enforce: 'pre',
		resolveId(id) {
			if (id === 'virtual:resvg-wasm') return { id: './resvg_bg.wasm', external: true };
			return null;
		},
		// The import is relative to the chunk that makes it, so the file goes beside the chunks.
		// Server build only: the browser never needs it.
		buildStart() {
			if (this.environment?.name !== 'ssr') return;
			this.emitFile({
				type: 'asset',
				fileName: 'chunks/resvg_bg.wasm',
				source: readFileSync(
					fileURLToPath(
						new URL('./node_modules/@resvg/resvg-wasm/index_bg.wasm', import.meta.url)
					)
				),
			});
		},
	};
}

function staleDepsFix() {
	return {
		name: 'stale-deps-fix',
		configureServer(server) {
			server.middlewares.use((req, res, next) => {
				// Only intercept requests for Vite's optimized deps
				if (req.url?.includes('/node_modules/.vite/deps/') && req.url.includes('?v=')) {
					// Strip the ?v= hash so Vite serves whatever version it currently has
					req.url = req.url.replace(/\?v=[a-f0-9]+/, '');
				}
				next();
			});
		},
	};
}

// Kit 3 starts its dev-server runner when Vitest boots Vite, which fails (the SSR
// environment is not runnable there). Unit tests don't need the kit plugin, only
// the $lib alias, so skip the plugin under Vitest.
const underVitest = Boolean(process.env.VITEST);
const kitPlugin = (/** @type {Parameters<typeof sveltekit>[0]} */ config) =>
	underVitest ? [] : [sveltekit(config)];

// Dev-server warmup compiles every .svelte file at startup. Vitest runs without the
// svelte plugin, so warming there only floods the run with parse errors and makes
// `bun run test` exit non-zero even when every test passes.
const warmupFiles = underVitest
	? []
	: ['./src/routes/**/*.svelte', './src/lib/components/**/*.svelte'];

export default defineConfig({
	resolve: underVitest
		? {
				alias: {
					$lib: fileURLToPath(new URL('./src/lib', import.meta.url)),
					'$app/env': fileURLToPath(
						new URL('./src/tests/stubs/app-env.ts', import.meta.url)
					),
					'cloudflare:workers': fileURLToPath(
						new URL('./src/tests/stubs/cloudflare-workers.ts', import.meta.url)
					),
				},
			}
		: {},
	plugins: [
		excludeNativeModules(),
		resvgWasmModule(),
		staleDepsFix(),
		// SvelteKit 3 reads its config from here; svelte.config.js is no longer supported.
		...kitPlugin({
			// Enables <script lang="ts"> in Svelte components (TS migration).
			preprocess: vitePreprocess(),
			adapter: adapter(),
			// Kit 3 no longer provides $lib out of the box.
			alias: { $lib: 'src/lib' },
			version: {
				// SvelteKit uses this to detect stale clients and force reload.
				// Changes on every deploy so cached JS/CSS can't persist across deploys.
				// Must be deterministic within a build: SvelteKit evaluates this config
				// several times per build (seconds apart), and a Date.now() here gave the
				// server and client bundles different version hashes — the SSR HTML then
				// defines __sveltekit_<A> while the client reads __sveltekit_<B>.env,
				// crashing all client JS at startup.
				// CF_PAGES_COMMIT_SHA covers Cloudflare CI builds; git covers local builds.
				name: (process.env.CF_PAGES_COMMIT_SHA || execSync('git rev-parse HEAD').toString())
					.trim()
					.slice(0, 7),
				// Poll every 60 seconds for version changes.
				// Essential when HMR is disabled (e.g. over the cloudflared tunnel)
				// so the client detects stale route manifests and forces a full reload.
				pollInterval: 60000,
			},
		}),
	],
	test: {
		environment: 'node',
		// The first import of a big route is slow on a busy machine; 5 s made loaded runs flaky.
		testTimeout: 20000,
		coverage: {
			provider: 'v8',
			reporter: ['text', 'lcov'],
			include: [
				'scripts/local-runner/capabilities.ts',
				'scripts/local-runner/workspace-context.ts',
				'scripts/local-runner/vscode-bridge-client.ts',
				'src/routes/api/account/runners/artifacts/[id]/+server.ts',
				'src/lib/games/registry.ts',
				'src/lib/server/games-admin.ts',
			],
			thresholds: {
				lines: 80,
				functions: 80,
				statements: 80,
				branches: 75,
			},
		},
	},
	optimizeDeps: {
		// Pre-bundle Svelte runtime deps at startup so they're ready instantly.
		// Without this, Vite discovers and optimizes lazily on first request,
		// which causes 504 Gateway Timeouts through the cloudflared tunnel.
		include: [
			'svelte',
			'svelte/store',
			'svelte/transition',
			'svelte/animate',
			'svelte/easing',
			'svelte/internal/client',
			'svelte/internal/disclose-version',
			'svelte/internal/flags/legacy',
		],
	},
	server: {
		// Pre-transform client files at startup so they're served instantly.
		// Without this, the first page load triggers on-demand transforms that
		// can 504 through the cloudflared tunnel.
		warmup: {
			clientFiles: warmupFiles,
			// clientFiles only pre-transforms the browser bundle — every full page
			// navigation also does an SSR render, which is a separate compile pass.
			// Without this, the first hit on a large page (e.g. the superadmin
			// workflows graph editor, ~3800 lines) pays that cold-compile cost on
			// the actual request instead of at startup.
			ssrFiles: warmupFiles,
		},
		port: 4269,
		host: true, // Listen on all interfaces for tunnel access
		// Leading "." matches any subdomain, so per-dev tunnels created by
		// scripts/dev-tunnel.ts (spacebot-<host>-<hash>-<label>.starspace.group)
		// work without editing this file each time.
		allowedHosts: ['.starspace.group', 'localhost'],
		// Disable HMR completely to prevent WebSocket connection issues over tunnels
		// This prevents the site from hanging when the HMR WebSocket fails to connect
		// For local development, you can set VITE_HMR=true to re-enable HMR
		hmr:
			process.env.VITE_HMR === 'true'
				? {
						timeout: 5000,
					}
				: false,
		// Prevent browsers from caching modules and CSS with 304 responses.
		// Without HMR the only way to pick up changes is a full reload,
		// so stale 304s cause "flash then revert" styling bugs.
		headers: {
			'Cache-Control': 'no-store, no-cache, must-revalidate, max-age=0',
			Pragma: 'no-cache',
			Expires: '0',
		},
	},
});
