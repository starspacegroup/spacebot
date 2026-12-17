-- Release signatures as evidence: who signed, what they were shown, how they agreed to sign
-- electronically, and from where. See docs/release-evidence.md.
--
-- Columns on a signature are written once at signing and never edited, except consent_withdrawn_at.

ALTER TABLE releases ADD COLUMN counterparty TEXT NOT NULL DEFAULT '';
ALTER TABLE releases ADD COLUMN governing_law TEXT NOT NULL DEFAULT '';
-- Keep the signer's IP address and browser with the signature. On by default, the owner can turn it off.
ALTER TABLE releases ADD COLUMN capture_network INTEGER NOT NULL DEFAULT 1;

-- The Discord username and display name at the moment of signing (names change; ids do not).
ALTER TABLE release_signatures ADD COLUMN username TEXT;
ALTER TABLE release_signatures ADD COLUMN display_name TEXT;
-- The exact text the signer was shown, with the variables filled in, and its hash.
ALTER TABLE release_signatures ADD COLUMN rendered_text TEXT;
ALTER TABLE release_signatures ADD COLUMN rendered_hash TEXT;
-- How they agreed to use electronic signatures: checkbox (web), notice (Discord button), or empty (older rows).
ALTER TABLE release_signatures ADD COLUMN econsent TEXT NOT NULL DEFAULT '';
ALTER TABLE release_signatures ADD COLUMN ip TEXT;
ALTER TABLE release_signatures ADD COLUMN user_agent TEXT;
-- The terms in force at signing: other party and governing law, copied so a later edit cannot change them.
ALTER TABLE release_signatures ADD COLUMN counterparty TEXT NOT NULL DEFAULT '';
ALTER TABLE release_signatures ADD COLUMN governing_law TEXT NOT NULL DEFAULT '';
-- Set when the signer withdraws consent to electronic records. The signature itself is not undone.
ALTER TABLE release_signatures ADD COLUMN consent_withdrawn_at INTEGER;
