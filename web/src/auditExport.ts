/** Saves the server's redacted case audit (station9.audit/v1) as a .json file. */
import { api } from './relayClient';
import type { AuditLog } from './types';

export const AUDIT_SCHEMA = 'station9.audit/v1';

/** `station9-wire-log-case-1a2b3c4d5e6f-20261229T051042Z.json`, stamped with the server's export time. */
export function auditFileName(audit: Pick<AuditLog, 'case' | 'generatedAt'>): string {
  const stamp = audit.generatedAt.slice(0, 19).replace(/[-:]/g, '');
  return `station9-wire-log-${audit.case.ref}-${stamp}Z.json`;
}

/** Hands `text` to the browser as a download. */
export function downloadFile(name: string, text: string, type: string, doc: Document = document): void {
  const url = URL.createObjectURL(new Blob([text], { type }));
  const link = doc.createElement('a');
  link.href = url;
  link.download = name;
  doc.body.append(link);
  link.click();
  link.remove();
  // Revoking in the same task can cancel the download in some browsers.
  setTimeout(() => URL.revokeObjectURL(url), 1000);
}

export function downloadJson(name: string, text: string, doc: Document = document): void {
  downloadFile(name, text, 'application/json', doc);
}

export function auditIntegrityTag(audit: Pick<AuditLog, 'integrity'> | null | undefined): string {
  const digest = audit?.integrity?.canonicalSha256;
  return typeof digest === 'string' && /^[0-9a-f]{64}$/i.test(digest) ? `SHA-256 ${digest.slice(0, 8)}…` : '';
}

/** Fetches the audit for a case and downloads it. Resolves to filename + optional integrity seal tag. */
export async function exportWireLogDetailed(caseId: string, { fetchAudit = api.audit, save = downloadJson } = {}) {
  const audit = await fetchAudit(caseId);
  if (audit?.schema !== AUDIT_SCHEMA) throw new Error('The server did not return a Station 9 audit.');
  const name = auditFileName(audit);
  save(name, `${JSON.stringify(audit, null, 2)}\n`);
  return { filename: name, integrityTag: auditIntegrityTag(audit) };
}

/** Fetches the audit for a case and downloads it. Resolves to the file name. */
export async function exportWireLog(caseId: string, opts: { fetchAudit?: typeof api.audit; save?: typeof downloadJson } = {}) {
  return (await exportWireLogDetailed(caseId, opts)).filename;
}
