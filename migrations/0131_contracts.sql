-- Contracts: a document sent to named signers, one signature each, in parallel or in order, with
-- an audit trail and a completion certificate. Separate from Release Rooms (a standing release
-- that gates voice rooms). See docs/contracts.md.
--
-- A sent contract's text never changes: body_hash is taken at send. A signer's link is a secret
-- (only its SHA-256 is stored); a lost link is replaced, not recovered.

CREATE TABLE IF NOT EXISTS contracts (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    -- a short note shown above the text and in the signer's message
    message TEXT NOT NULL DEFAULT '',
    counterparty TEXT NOT NULL DEFAULT '',
    governing_law TEXT NOT NULL DEFAULT '',
    -- parallel: everyone may sign at once. sequential: one signer at a time, by position.
    signing_order TEXT NOT NULL DEFAULT 'parallel',
    -- days a sent contract stays open; NULL = until it is voided
    expiry_days INTEGER,
    -- remind a signer every N days (0 = never)
    reminder_days INTEGER NOT NULL DEFAULT 0,
    capture_network INTEGER NOT NULL DEFAULT 1,
    notify_channel_id TEXT,
    -- draft | sent | completed | declined | voided | expired
    status TEXT NOT NULL DEFAULT 'draft',
    body_hash TEXT,
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    sent_at INTEGER,
    expires_at INTEGER,
    completed_at INTEGER,
    closed_at INTEGER,
    closed_reason TEXT
);
CREATE INDEX IF NOT EXISTS idx_contracts_guild ON contracts(guild_id, status, id DESC);

CREATE TABLE IF NOT EXISTS contract_signers (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    contract_id INTEGER NOT NULL,
    position INTEGER NOT NULL,
    name TEXT NOT NULL,
    role_label TEXT NOT NULL DEFAULT '',
    discord_user_id TEXT,
    -- with a Discord id: the signer must be logged in as that account to sign
    require_login INTEGER NOT NULL DEFAULT 0,
    token_hash TEXT,
    -- the link before this one: a reminder issues a new link without killing the one already sent
    prev_token_hash TEXT,
    -- the link first issued: reminders add newer ones, and this one keeps working
    first_token_hash TEXT,
    -- pending | viewed | signed | declined
    status TEXT NOT NULL DEFAULT 'pending',
    notified_at INTEGER,
    viewed_at INTEGER,
    signed_at INTEGER,
    declined_at INTEGER,
    decline_reason TEXT,
    last_reminded_at INTEGER,
    reminders INTEGER NOT NULL DEFAULT 0,
    -- written once at signing
    signed_name TEXT,
    values_json TEXT,
    rendered_text TEXT,
    rendered_hash TEXT,
    econsent TEXT NOT NULL DEFAULT '',
    ip TEXT,
    user_agent TEXT,
    login_user_id TEXT
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_contract_signers_token ON contract_signers(token_hash) WHERE token_hash IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_contract_signers_first_token ON contract_signers(first_token_hash) WHERE first_token_hash IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_contract_signers_prev_token ON contract_signers(prev_token_hash) WHERE prev_token_hash IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_contract_signers_contract ON contract_signers(contract_id, position);
CREATE INDEX IF NOT EXISTS idx_contract_signers_hash ON contract_signers(rendered_hash) WHERE rendered_hash IS NOT NULL;

CREATE TABLE IF NOT EXISTS contract_fields (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    contract_id INTEGER NOT NULL,
    position INTEGER NOT NULL,
    -- the signer's position this field is for, or -1 for every signer
    signer_position INTEGER NOT NULL DEFAULT -1,
    key TEXT NOT NULL,
    label TEXT NOT NULL,
    -- text | checkbox | dropdown | date | initials
    kind TEXT NOT NULL DEFAULT 'text',
    required INTEGER NOT NULL DEFAULT 1,
    options_json TEXT
);
CREATE INDEX IF NOT EXISTS idx_contract_fields_contract ON contract_fields(contract_id, position);

CREATE TABLE IF NOT EXISTS contract_events (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    contract_id INTEGER NOT NULL,
    signer_id INTEGER,
    actor_id TEXT,
    action TEXT NOT NULL,
    detail TEXT,
    ip TEXT,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_contract_events_contract ON contract_events(contract_id, id);

CREATE TABLE IF NOT EXISTS contract_templates (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    guild_id TEXT NOT NULL,
    name TEXT NOT NULL,
    title TEXT NOT NULL,
    body TEXT NOT NULL DEFAULT '',
    message TEXT NOT NULL DEFAULT '',
    counterparty TEXT NOT NULL DEFAULT '',
    governing_law TEXT NOT NULL DEFAULT '',
    signing_order TEXT NOT NULL DEFAULT 'parallel',
    expiry_days INTEGER,
    reminder_days INTEGER NOT NULL DEFAULT 0,
    capture_network INTEGER NOT NULL DEFAULT 1,
    -- [{role_label, require_login}] and [{signer_position, key, label, kind, required, options}]
    slots_json TEXT NOT NULL DEFAULT '[]',
    fields_json TEXT NOT NULL DEFAULT '[]',
    created_by TEXT NOT NULL,
    created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_contract_templates_guild ON contract_templates(guild_id);
