# Release evidence: signing as a record

How a Release Rooms signature is kept so it can be shown later. This builds on `docs/release-rooms.md`.

It is not legal advice and no code makes a contract binding. This keeps the evidence an electronic signature law looks for (US ESIGN and UETA, EU eIDAS simple signatures, and similar): intent to sign, consent to do it electronically, attribution to a person, a copy the signer can keep, and a record that has not changed. The owner's lawyer should still read the release text and decide the governing law.

## What the owner sets

On the release page under **Contract details**:

- **Other party**: the owner's legal name or organisation. Printed on the signing page and on every signed record.
- **Governing law**: a line such as "the laws of the State of Maine, USA".
- **Keep the signer's IP address and browser**: on by default, off per release if the owner wants less data.

The text itself is edited in the same page. Every change is a new version. **Changes between versions** shows a line diff of any version against the one before it.

A signature copies the other party and governing law at signing time, so editing them later never rewrites an old record.

## What a signature keeps

Written once, in `release_signatures` (migration 0130):

| Kept                               | Why                                                                   |
| ---------------------------------- | --------------------------------------------------------------------- |
| Discord id, username, display name | Who signed. Names change, ids do not.                                 |
| `rendered_text` and its hash       | The exact words shown, variables filled in.                           |
| `text_hash`, version               | The stored version it was made against.                               |
| `econsent`                         | `checkbox` (web), `notice` (Discord button), or empty for older rows. |
| `ip`, `user_agent`                 | Web only, and only when the release keeps them.                       |
| `counterparty`, `governing_law`    | The terms in force.                                                   |
| `consent_withdrawn_at`             | Set if the signer withdraws consent to electronic records.            |

Discord interactions carry no IP address, so a Discord signature has none.

## Consent to sign electronically

- **Web**: an unticked box blocks the sign button, and the server refuses a web signature without it (`signRelease` in `src/lib/server/release-service.ts`). The wording is `ECONSENT_CHECKBOX` in `src/lib/releases/record.ts`.
- **Discord**: the reading message shows the notice (`ECONSENT_NOTICE`) under the text, before any sign button.

## The signer's copy

After signing, the bot sends a DM with a link to `/sign/<server>/<release>/record`. A closed DM does not undo the signing. The page, which only the signed-in signer can open, shows the record, offers a text download (`?format=txt`), and prints cleanly, so the browser can save it as PDF. There is no server-side PDF.

**Withdraw consent to electronic records** on that page records the time, adds an audit line and tells the host channel that the signer wants a paper or other copy. It does not revoke the signature; revoking stays with `/release revoke` where the release allows it.

## The certificate (PDF)

A signed record is also made as a **PDF certificate** on the server (`src/lib/pdf.ts`, a small writer with
no dependencies, so it runs on Workers; `src/lib/releases/certificate.ts` lays it out). It has the
document, the signer, the signing and consent, the status, the hashes, and the text as shown. An
**integrity** line says whether the stored text still hashes to the value taken at signing. The same
record always gives the same bytes. Text uses the standard Helvetica and Courier fonts, so a character
outside Windows-1252 (an emoji, say) prints as `?`; the plain-text copy keeps it.

- Signer: **Download certificate (PDF)** on `/sign/<server>/<release>/record` (`?format=pdf`).
- Owner: **PDF** beside each signature, and **Download all records (ZIP)** above the list
  (`/admin/<server>/releases/<release>/records.zip`): a PDF and a text copy for each signature, a
  manifest of hashes, and a readme. It takes the newest 100 at a time (`?offset=100` for the next),
  and `?status=active|revoked|expired`. Each export is audited as `record_exported`.

### Verifying a hash

`/verify` takes the SHA-256 hash printed on a certificate and says whether SpaceBot holds a signature
with it: which release and server, when, which version, and whether it still stands. It shows no
personal details. The hash is the secret: it covers the text with the signer's own name filled in,
and only a full 64-character hash is accepted.

## The owner's copy

Each row in the signature list has a **Record** link to the same text, exported as a file by a full administrator (audited as `record_exported`). The CSV gained the new columns.

## Privacy

Privacy policy section 3.9 says what is kept. The IP address and browser are personal data: they are deleted with the signature when the server's retention period ends, and the owner can stop keeping them per release.

## Code and tests

`src/lib/releases/record.ts` (pure: record text, consent wording, diff, cleaning), `src/lib/releases/certificate.ts` and `src/lib/pdf.ts` (the PDF), `src/lib/zip.ts`, `src/lib/server/release-record.ts`, `src/routes/sign/[guildId]/[releaseId]/record/`, `src/routes/admin/[serverId]/releases/[releaseId]/signatures/[signatureId]/record/`. Tests: `src/tests/release-evidence.test.ts`, `src/tests/release-certificate.test.ts`, `src/tests/pdf-zip.test.ts` (database and service, plus property tests: the record is stable and always carries the id and hash, a diff rebuilds both texts, cleaned values hold no control characters).

## Not done

- The Discord reading message shows an excerpt of long texts; the stored `rendered_text` is the full text, and the message links to the web page for the whole of it.
- Nothing proves the Discord login itself beyond Discord's own sign-in; there is no second factor or email check.
