/**
 * The completion certificate of a contract, as PDF blocks: the document, every signer with what
 * they agreed to and when, the trail of events, and the hashes that fix the text. Pure.
 *
 * The owner's copy lists each signer's IP address and browser; a copy for a signer leaves those
 * out, since they belong to the other people who signed.
 */

import { buildPdf, type PdfBlock } from '../pdf.js';
import { ECONSENT_CHECKBOX } from '../releases/record.js';
import type { Contract, ContractEvent, Field, Signer } from '../db/contracts.js';
import { fieldsFor } from './engine.js';

const iso = (s: number | null) => (s ? new Date(s * 1000).toISOString().replace('.000Z', 'Z') : '');

const ACTIONS: Record<string, string> = {
	sent: 'Sent for signature',
	notified: 'Signer messaged',
	viewed: 'Opened by signer',
	signed: 'Signed',
	declined: 'Declined',
	completed: 'Completed: every signer signed',
	voided: 'Withdrawn by the sender',
	expired: 'Expired',
	reminded: 'Reminder sent',
	resent: 'Link sent again',
	link_replaced: 'Link replaced',
	link_added: 'New link issued',
	turn: 'Next signer’s turn',
};

export interface CertificateInput {
	contract: Contract;
	serverName: string;
	signers: Signer[];
	fields: Field[];
	events: ContractEvent[];
	audience: 'owner' | 'signer';
	origin?: string;
}

export function contractCertificateBlocks(i: CertificateInput): PdfBlock[] {
	const { contract: c } = i;
	const b: PdfBlock[] = [];
	const kv = (k: string, v: string | null | undefined, mono = false) => {
		if (v) b.push({ t: 'kv', k, v, mono });
	};
	const name = (id: number | null) => i.signers.find((s) => s.id === id)?.name;

	b.push({
		t: 'title',
		text: c.status === 'completed' ? 'Certificate of completion' : 'Signing record',
	});
	b.push({ t: 'p', text: `${c.title}, ${i.serverName}` });
	b.push({ t: 'rule' });

	b.push({ t: 'h', text: 'The document' });
	kv('Title', c.title);
	kv('Server', i.serverName);
	kv('Between', c.counterparty ? `${c.counterparty} and the signers below` : null);
	kv('Governing law', c.governingLaw);
	kv(
		'Status',
		c.status + (c.closedReason && c.status !== 'completed' ? `: ${c.closedReason}` : '')
	);
	kv('Signing order', c.order === 'sequential' ? 'One at a time, in order' : 'All at once');
	kv('Sent (UTC)', iso(c.sentAt));
	kv('Completed (UTC)', iso(c.completedAt));
	if (c.status !== 'completed') kv('Closed (UTC)', iso(c.closedAt));
	if (c.bodyHash) kv('SHA-256 of the text', c.bodyHash, true);
	if (c.bodyHash && i.origin)
		kv('Verify', `${i.origin.replace(/\/$/, '')}/verify/${c.bodyHash}`, true);

	b.push({
		t: 'h',
		text: `Signers (${i.signers.filter((s) => s.status === 'signed').length} of ${i.signers.length} signed)`,
	});
	for (const s of i.signers) {
		b.push({ t: 'space', n: 4 });
		kv(`${s.position + 1}. ${s.name}`, s.roleLabel || 'Signer');
		kv('State', s.status);
		if (s.discordUserId) kv('Discord account', s.discordUserId);
		if (s.signedAt) {
			kv('Signed (UTC)', iso(s.signedAt));
			kv('Name typed', s.signedName);
			kv('Consent', `Ticked: ${ECONSENT_CHECKBOX}`);
			for (const f of fieldsFor(i.fields, s.position))
				kv(`Answer: ${f.label}`, s.values[f.key] || '-');
			if (s.loginUserId) kv('Logged in as', s.loginUserId);
			if (i.audience === 'owner') {
				kv('IP address', s.ip);
				kv('Browser', s.userAgent);
			}
			kv('SHA-256 of what was signed', s.renderedHash, true);
		}
		if (s.declinedAt) {
			kv('Declined (UTC)', iso(s.declinedAt));
			kv('Reason', s.declineReason);
		}
	}

	if (i.audience === 'owner') {
		b.push({ t: 'h', text: 'Trail' });
		for (const e of i.events)
			b.push({
				t: 'kv',
				k: iso(e.createdAt),
				v: [ACTIONS[e.action] ?? e.action, e.signerId ? name(e.signerId) : null, e.detail]
					.filter(Boolean)
					.join(' · '),
			});
	}

	b.push({ t: 'h', text: 'Text of the contract' });
	b.push({
		t: 'p',
		text: 'Shown with the signer’s own name and the date filled in; the version below is the text as written by the sender.',
	});
	b.push({ t: 'mono', text: c.body.trim() });

	b.push({ t: 'rule' });
	b.push({
		t: 'p',
		text: 'This certificate records what was stored when each person signed. It is not legal advice, and it does not by itself make an agreement binding.',
	});
	return b;
}

export function contractCertificate(i: CertificateInput, created = new Date()): Uint8Array {
	return buildPdf(contractCertificateBlocks(i), {
		title: `${i.contract.status === 'completed' ? 'Certificate of completion' : 'Signing record'}: ${i.contract.title}`,
		subject: `${i.signers.length} signer(s)`,
		footer: `${i.contract.title} · contract ${i.contract.id}`,
		created,
	});
}

/** A file name from the title: letters, digits and dashes. */
export function contractFileName(c: Pick<Contract, 'title' | 'id'>, ext: string): string {
	const slug =
		c.title
			.normalize('NFD')
			.replace(/[^a-zA-Z0-9]+/g, '-')
			.replace(/^-+|-+$/g, '')
			.slice(0, 40) || 'contract';
	return `${slug}-${c.id}.${ext}`;
}
