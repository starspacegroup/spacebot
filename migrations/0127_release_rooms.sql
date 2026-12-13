-- Release Rooms: voice rooms a member can enter only after signing a release, with optional
-- screening and green rooms in front, live sessions, and a recording agent the owner runs.
-- See docs/release-rooms.md. The entry rule is the proved core in dafny/ReleaseGate.dfy.
-- Everything is off until a server turns the feature on; nothing here changes managed rooms.

CREATE TABLE IF NOT EXISTS release_settings (
    guild_id TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 0,
    -- Roles that skip signing and the waiting rooms and may admit, decline and run sessions.
    host_role_ids TEXT NOT NULL DEFAULT '[]',
    -- Roles (besides admins) that may read the signature list.
    reader_role_ids TEXT NOT NULL DEFAULT '[]',
    -- Where hosts are told who is waiting, and the ping for it.
    host_channel_id TEXT,
    host_ping_role_id TEXT,
    -- Which events post a line in the host channel: signed, revoked, waiting.
    notify_on TEXT NOT NULL DEFAULT '["waiting"]',
    -- Keep signatures this many days after they stop counting; NULL keeps them.
    retention_days INTEGER,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP
);

CREATE TABLE IF NOT EXISTS releases (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    name TEXT NOT NULL,
    enabled INTEGER NOT NULL DEFAULT 1,

    -- How people sign: click (a button), typed_name (they type their name), clauses (tick each
    -- clause, web page only). Where: discord, web, or both.
    sign_method TEXT NOT NULL DEFAULT 'click',
    sign_where TEXT NOT NULL DEFAULT 'discord',
    -- Extra questions, JSON: [{"key":"legal_name","required":true}, ...]
    fields TEXT NOT NULL DEFAULT '[]',
    min_age INTEGER,

    -- Expiry: never, days (after signing), date (a fixed day), on_new_version.
    expiry_mode TEXT NOT NULL DEFAULT 'never',
    expiry_days INTEGER,
    expiry_date TEXT,
    -- Re-sign: version (when the text changes), period (every N days), session (each live session).
    resign_mode TEXT NOT NULL DEFAULT 'version',
    resign_period_days INTEGER,
    allow_revoke INTEGER NOT NULL DEFAULT 1,

    -- Who must sign: everyone, only_roles, or except_roles. Who may sign: everyone, only_roles,
    -- or invited.
    must_mode TEXT NOT NULL DEFAULT 'everyone',
    must_role_ids TEXT NOT NULL DEFAULT '[]',
    may_mode TEXT NOT NULL DEFAULT 'everyone',
    may_role_ids TEXT NOT NULL DEFAULT '[]',

    -- Before they sign, the rooms are visible but cannot be joined (0) or hidden (1).
    hide_until_signed INTEGER NOT NULL DEFAULT 0,
    -- Waiting rooms: admission to the main room is manual (a host admits) or auto.
    admission_mode TEXT NOT NULL DEFAULT 'manual',
    waiting_timeout_minutes INTEGER,
    guest_cap INTEGER,
    session_required INTEGER NOT NULL DEFAULT 0,

    -- The roles the bot keeps for this release (made on first use).
    signed_role_id TEXT,
    approved_role_id TEXT,
    admitted_role_id TEXT,

    -- Recording through the owner's agent. A person is recorded only when the release says so.
    covers_recording INTEGER NOT NULL DEFAULT 0,
    recording_notice TEXT NOT NULL DEFAULT '',
    record_mode TEXT NOT NULL DEFAULT 'off',
    record_agent_id INTEGER,
    record_outputs TEXT NOT NULL DEFAULT '["video16x9","audio"]',
    transcribe_provider TEXT NOT NULL DEFAULT 'local',
    language TEXT NOT NULL DEFAULT 'en',
    template TEXT NOT NULL DEFAULT 'default',
    record_retention_days INTEGER,

    -- The "Sign the release" message the bot keeps in a text channel.
    panel_channel_id TEXT,
    panel_message_id TEXT,

    created_by TEXT,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    updated_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (guild_id, name)
);
CREATE INDEX IF NOT EXISTS idx_releases_guild ON releases(guild_id);

-- Every version of a release's text. Never edited: a change is a new row, and a signature
-- points at the exact row it was made against (and carries its hash).
CREATE TABLE IF NOT EXISTS release_versions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    release_id INTEGER NOT NULL,
    guild_id TEXT NOT NULL,
    version INTEGER NOT NULL,
    text TEXT NOT NULL,
    clauses TEXT NOT NULL DEFAULT '[]',
    text_hash TEXT NOT NULL,
    created_by TEXT,
    created_at DATETIME NOT NULL DEFAULT CURRENT_TIMESTAMP,
    UNIQUE (release_id, version)
);

-- The gated voice channels. kind: main, green, screening. A channel belongs to one release.
CREATE TABLE IF NOT EXISTS release_rooms (
    release_id INTEGER NOT NULL,
    guild_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    kind TEXT NOT NULL DEFAULT 'main',
    PRIMARY KEY (release_id, channel_id)
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_release_rooms_channel ON release_rooms(guild_id, channel_id);

CREATE TABLE IF NOT EXISTS release_signatures (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    release_id INTEGER NOT NULL,
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    version_id INTEGER NOT NULL,
    version INTEGER NOT NULL,
    text_hash TEXT NOT NULL,
    signed_at INTEGER NOT NULL,
    expires_at INTEGER NOT NULL DEFAULT 0,
    -- active, revoked, or superseded (replaced by a newer signature from the same person).
    status TEXT NOT NULL DEFAULT 'active',
    method TEXT NOT NULL,
    source TEXT NOT NULL DEFAULT 'discord',
    signed_name TEXT,
    field_values TEXT NOT NULL DEFAULT '{}',
    revoked_at INTEGER,
    revoked_by TEXT,
    revoke_reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_release_signatures_user ON release_signatures(release_id, user_id, status);
CREATE INDEX IF NOT EXISTS idx_release_signatures_guild ON release_signatures(guild_id, signed_at DESC);

CREATE TABLE IF NOT EXISTS release_invites (
    release_id INTEGER NOT NULL,
    guild_id TEXT NOT NULL,
    user_id TEXT NOT NULL,
    invited_by TEXT,
    created_at INTEGER NOT NULL,
    used_at INTEGER,
    PRIMARY KEY (release_id, user_id)
);

CREATE TABLE IF NOT EXISTS release_sessions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    release_id INTEGER NOT NULL,
    guild_id TEXT NOT NULL,
    title TEXT NOT NULL DEFAULT '',
    started_at INTEGER NOT NULL,
    ended_at INTEGER,
    started_by TEXT,
    ended_by TEXT,
    record INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_release_sessions_release ON release_sessions(release_id, id DESC);

-- Where each guest stands in the waiting rooms, per session (session_id 0 = no session).
-- status: waiting, approved, admitted, declined.
CREATE TABLE IF NOT EXISTS release_admissions (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    release_id INTEGER NOT NULL,
    guild_id TEXT NOT NULL,
    session_id INTEGER NOT NULL DEFAULT 0,
    user_id TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'waiting',
    decided_by TEXT,
    decided_at INTEGER,
    reason TEXT,
    waiting_since INTEGER NOT NULL,
    UNIQUE (release_id, session_id, user_id)
);

-- Every sign, revoke, edit, admit, export and recording event. Never edited.
CREATE TABLE IF NOT EXISTS release_audit (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    release_id INTEGER,
    user_id TEXT,
    actor_id TEXT,
    action TEXT NOT NULL,
    detail TEXT,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_release_audit_guild ON release_audit(guild_id, id DESC);

-- The recording agent a server owner runs on their own machine. Only the hash of its token is kept.
CREATE TABLE IF NOT EXISTS recorder_agents (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    name TEXT NOT NULL,
    token_hash TEXT NOT NULL UNIQUE,
    token_prefix TEXT NOT NULL,
    created_by TEXT,
    created_at INTEGER NOT NULL,
    last_seen_at INTEGER,
    version TEXT,
    revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_recorder_agents_guild ON recorder_agents(guild_id);

CREATE TABLE IF NOT EXISTS recorder_jobs (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    agent_id INTEGER NOT NULL,
    guild_id TEXT NOT NULL,
    release_id INTEGER NOT NULL,
    session_id INTEGER NOT NULL,
    type TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'queued',
    detail TEXT,
    payload TEXT NOT NULL DEFAULT '{}',
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_recorder_jobs_agent ON recorder_jobs(agent_id, status, id);

CREATE TABLE IF NOT EXISTS recorder_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id INTEGER NOT NULL,
    guild_id TEXT NOT NULL,
    type TEXT NOT NULL,
    user_id TEXT,
    detail TEXT,
    at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_recorder_events_session ON recorder_events(session_id, id);

-- Names and sizes of what the agent made. The files stay on the owner's machine.
CREATE TABLE IF NOT EXISTS recorder_artifacts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    session_id INTEGER NOT NULL,
    guild_id TEXT NOT NULL,
    name TEXT NOT NULL,
    bytes INTEGER NOT NULL DEFAULT 0,
    kind TEXT NOT NULL DEFAULT 'file',
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_recorder_artifacts_session ON recorder_artifacts(session_id);

-- Whether a server may use hosted services that cost SpaceBot money, and its monthly spending
-- cap in millionths of a US dollar. There is no plan or base fee: a server pays only for what it
-- uses. `enabled` stays 0 until the server has a way to pay (not built yet); a superadmin can
-- switch it on for a server meanwhile. Using your own recorder agent needs none of this.
CREATE TABLE IF NOT EXISTS usage_accounts (
    guild_id TEXT PRIMARY KEY,
    enabled INTEGER NOT NULL DEFAULT 0,
    monthly_cap_micros INTEGER NOT NULL DEFAULT 5000000,
    updated_at INTEGER NOT NULL
);

-- What a server used that costs SpaceBot money, one row per use. guild_id is a server id, or
-- 'dm' (AI use in a DM, no server) or 'platform' (SpaceBot's own tools, e.g. idea drafts).
-- cost_micros is what it cost us
-- and price_micros is what the server owes: our cost plus 20%, rounded up. Both are in millionths
-- of a US dollar so a fraction of a cent is exact. Nothing is charged from this table yet.
CREATE TABLE IF NOT EXISTS usage_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    quantity REAL NOT NULL,
    unit TEXT NOT NULL,
    cost_micros INTEGER NOT NULL,
    price_micros INTEGER NOT NULL,
    ref TEXT,
    created_at INTEGER NOT NULL,
    -- 1 when the quantity was estimated (e.g. tokens guessed from text length because the AI
    -- reply carried no usage); NULL or 0 when measured.
    estimated INTEGER
);
CREATE INDEX IF NOT EXISTS idx_usage_events_guild ON usage_events(guild_id, created_at);

-- A server's branding for recorded videos: ONE brand (a JSON spec) plus a library of uploaded
-- images. The spec's shape is docs/release-brand-spec.md; src/lib/releases/brand.ts normalises it.
-- Images are PNG, JPEG or WebP, at most 1 MB each and 20 a server, kept here as base64 because the
-- app has no object storage. The recording agent downloads both when it renders.
CREATE TABLE IF NOT EXISTS release_brand (
    guild_id TEXT PRIMARY KEY,
    spec TEXT NOT NULL,
    updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS release_assets (
    id TEXT PRIMARY KEY,
    guild_id TEXT NOT NULL,
    name TEXT NOT NULL,
    mime TEXT NOT NULL,
    bytes INTEGER NOT NULL,
    width INTEGER NOT NULL,
    height INTEGER NOT NULL,
    data TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_release_assets_guild ON release_assets(guild_id);

-- YouTube publishing (docs/release-rooms.md, "YouTube"). A server connects one or more YouTube
-- channels through Google OAuth. The refresh token and the cached access token are AES-GCM
-- ciphertext (key: the YOUTUBE_TOKEN_KEY secret); no browser or agent ever reads the refresh token.
-- status: active, or needs_reconnect when Google answered invalid_grant.
CREATE TABLE IF NOT EXISTS youtube_connections (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    channel_id TEXT NOT NULL,
    channel_title TEXT NOT NULL DEFAULT '',
    channel_thumb TEXT,
    channel_url TEXT,
    refresh_token_enc TEXT NOT NULL,
    access_token_enc TEXT,
    access_expires_at INTEGER NOT NULL DEFAULT 0,
    scopes TEXT NOT NULL DEFAULT '',
    status TEXT NOT NULL DEFAULT 'active',
    is_default INTEGER NOT NULL DEFAULT 0,
    connected_by TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    UNIQUE (guild_id, channel_id)
);

-- A server's defaults for what it publishes (JSON, normalised by src/lib/youtube/settings.ts) and
-- whether finished videos are uploaded without waiting for a host (auto_upload, off by default).
CREATE TABLE IF NOT EXISTS youtube_settings (
    guild_id TEXT PRIMARY KEY,
    settings TEXT NOT NULL DEFAULT '{}',
    auto_upload INTEGER NOT NULL DEFAULT 0,
    updated_at INTEGER NOT NULL
);

-- One row per approved upload. Only a host approving creates a row. The video bytes go from the
-- owner's agent straight to YouTube; this row holds the metadata and what the agent reports.
-- status: approved (queued), uploading, processing, done, failed, cancelled, deleted. It only moves forward
-- (a retry by a host puts failed back to approved).
CREATE TABLE IF NOT EXISTS youtube_uploads (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    release_id INTEGER NOT NULL,
    session_id INTEGER NOT NULL,
    agent_id INTEGER,
    connection_id INTEGER NOT NULL,
    output TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'approved',
    title TEXT NOT NULL DEFAULT '',
    description TEXT NOT NULL DEFAULT '',
    settings TEXT NOT NULL DEFAULT '{}',
    thumb_mime TEXT,
    bytes_total INTEGER NOT NULL DEFAULT 0,
    bytes_sent INTEGER NOT NULL DEFAULT 0,
    video_id TEXT,
    error TEXT,
    cancel_requested INTEGER NOT NULL DEFAULT 0,
    attempts INTEGER NOT NULL DEFAULT 0,
    approved_by TEXT,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_youtube_uploads_guild ON youtube_uploads(guild_id, id DESC);
CREATE INDEX IF NOT EXISTS idx_youtube_uploads_agent ON youtube_uploads(agent_id, status);
-- The same output of a session goes to the same channel once at a time (and once when done).
CREATE UNIQUE INDEX IF NOT EXISTS idx_youtube_uploads_once
    ON youtube_uploads(session_id, output, connection_id)
    WHERE status IN ('approved', 'uploading', 'processing', 'done');

-- A custom thumbnail the owner chose, base64 in pieces (a D1 row holds at most 2 MB).
CREATE TABLE IF NOT EXISTS youtube_thumbs (
    upload_id INTEGER NOT NULL,
    seq INTEGER NOT NULL,
    data TEXT NOT NULL,
    PRIMARY KEY (upload_id, seq)
);

-- /release, OFF until a server turns it on from Commands (like every built-in). The Release Rooms
-- feature has its own switch on its page; the command is how members sign and hosts run sessions.
INSERT OR IGNORE INTO commands (
    guild_id, name, description, enabled, is_built_in,
    options, ephemeral, defer,
    action_type, action_config,
    response_type, response_content, response_embed,
    default_member_permissions, created_by
) VALUES (
    '__built_in__', 'release', 'Sign a release, check it, or run a release room', 0, 1,
    '[{"name":"sign","description":"Read and sign the release for a room","type":1,"options":[{"name":"release","description":"Which release (if the server has several)","type":3,"required":false}]},{"name":"status","description":"Are you (or someone else) cleared?","type":1,"options":[{"name":"user","description":"Check someone else (hosts only)","type":6,"required":false},{"name":"release","description":"Which release","type":3,"required":false}]},{"name":"revoke","description":"Take your signature back, or revoke someone''s (hosts only)","type":1,"options":[{"name":"user","description":"Whose signature (hosts only; yours if left out)","type":6,"required":false},{"name":"reason","description":"Why","type":3,"required":false},{"name":"release","description":"Which release","type":3,"required":false}]},{"name":"invite","description":"Invite a guest who may sign (hosts only)","type":1,"options":[{"name":"user","description":"The guest","type":6,"required":true},{"name":"release","description":"Which release","type":3,"required":false}]},{"name":"approve","description":"Pass a guest from screening to the green room (hosts only)","type":1,"options":[{"name":"user","description":"The guest","type":6,"required":true},{"name":"release","description":"Which release","type":3,"required":false}]},{"name":"admit","description":"Let a waiting guest on (hosts only)","type":1,"options":[{"name":"user","description":"The guest","type":6,"required":true},{"name":"release","description":"Which release","type":3,"required":false}]},{"name":"decline","description":"Turn a waiting guest away (hosts only)","type":1,"options":[{"name":"user","description":"The guest","type":6,"required":true},{"name":"reason","description":"Sent to the guest","type":3,"required":false},{"name":"release","description":"Which release","type":3,"required":false}]},{"name":"admit-all","description":"Let everyone who is waiting on (hosts only)","type":1,"options":[{"name":"release","description":"Which release","type":3,"required":false}]},{"name":"session-start","description":"Start a live session (hosts only)","type":1,"options":[{"name":"title","description":"A name for the session","type":3,"required":false},{"name":"release","description":"Which release","type":3,"required":false}]},{"name":"session-end","description":"End the live session (hosts only)","type":1,"options":[{"name":"release","description":"Which release","type":3,"required":false}]}]',
    1, 0, 'NONE', '{}', 'action_only', NULL, NULL, NULL, 'system'
);
