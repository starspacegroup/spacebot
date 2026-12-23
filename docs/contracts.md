# Contracts

A general signing flow for any agreement: sponsorships, NDAs, collaborations, guest terms. It sits beside Release Rooms (which gate a voice room) and shares their evidence approach. Admin: Dashboard → Contracts (full administrators only).

## How it works

1. **Draft.** Title, text, other party, governing law, a note to signers, signers (name, role, optional Discord member), questions for them to answer, order (everyone at once, or one at a time), a deadline, reminders, an optional notify channel, and whether to record IP and browser. A draft can be saved, copied, or deleted. A server can keep 500 contracts and 20 templates.
2. **Send.** The text is frozen: its SHA-256 is stored and a sent contract can no longer be edited. Each signer gets a secret link (256 random bits). Only the link's hash is stored, so the links appear once, on the page, and are not recoverable. "New link" replaces one (older links stop). Discord signers are messaged. People off Discord get the link from you.
3. **Sign.** The signer opens `/contract/<token>`, reads their own copy (the text has `{signer.name}`, `{signer.role}`, `{server.name}`, `{date}`, `{contract.title}`, `{counterparty.name}` filled in), answers the questions, types their name, and ticks the electronic-consent box. A signer can be made to log in with Discord first, and then only that account can open the link. They can also decline, with a reason.
4. **Finish.** When the last signer signs the contract is `completed`; one decline closes it as `declined`. The owner is messaged on each step (and the notify channel, if set). In order mode, the next signer is messaged when the one before signs.

Statuses: `draft`, `sent`, `completed`, `declined`, `voided` (withdrawn by an admin), `expired` (past the deadline).

## What is kept

Per signer: the text exactly as they saw it, the typed name, every answer, the consent, the time, and (if the contract records it) IP address and browser. `rendered_hash` covers the text, name and answers together. The contract keeps `body_hash` of the text as written. A trail of events (sent, opened, signed, reminded, exported…) is kept per contract.

## Downloads

- **Certificate (PDF)**, admin: every signer, answers, network details, the trail, and the hashes. Each export is logged.
- **Signers (CSV)**, admin.
- **Your copy (PDF)**, for a signer after signing: their own answers; other signers' network details and answers are left out.
- `/verify/<hash>` accepts a signer's hash and reports the contract, server and time, with no personal data.

## Sweep

The minute cron (the `sweep_quorum` job) expires contracts past their deadline and sends reminders: every N days since the last message, at most 3, only to a Discord signer whose turn it is. A reminder carries a new link; the one already sent keeps working. A failure here never stops the other sweeps.

## Safeguards

- The notify channel must be a text channel of this server, and a Discord signer must be a member of it; both are checked on save and send.
- "Message again" is limited to once an hour per signer.
- The first link sent keeps working through reminders (plus the one before the newest); "New link" kills all older ones.
- A contract withdrawn, declined or expired cannot be signed, even by a request already in flight.
- The date in the text is the day it was sent, so what a signer saw is what is stored.
- A certificate's Verify link takes the hash of the contract text; a signer's own hash is on their copy.

## Rules in code

`src/lib/contracts/engine.ts` holds every rule as pure functions with property tests (`src/tests/contracts-engine.test.ts`); `src/lib/server/contract-service.ts` applies them (`contracts-service.test.ts`, `contracts-routes.test.ts`). Tables are in `migrations/0131_contracts.sql`.

## Not done

- Drawn signatures, uploaded PDFs, signature fields placed on a page.
- Email delivery (Discord messages and links only).
- Counter-signing by the sender as a separate step: add the sender as a signer.
- A contract signed this way is a record of agreement, not legal advice, and it does not by itself make an agreement binding.
