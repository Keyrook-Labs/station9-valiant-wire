/** Saves the server's redacted case audit (station9.audit/v1) as a .json file. */
import { api } from './relayClient';
import { verifyAuditSeal } from './auditSeal';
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

/** Fetches the audit for a case, verifies its SHA-256 seal client-side, and downloads it. */
export async function exportWireLogDetailed(
  caseId: string,
  { fetchAudit, save = downloadJson }: { fetchAudit?: typeof api.audit; save?: typeof downloadJson } = {},
) {
  let audit: AuditLog;
  let rawText: string;
  if (fetchAudit) {
    audit = await fetchAudit(caseId);
    rawText = `${JSON.stringify(audit, null, 2)}\n`;
  } else {
    const res = await fetch(`/api/cases/${encodeURIComponent(caseId)}/audit`);
    if (!res.ok) {
      let detail = `HTTP ${res.status}`;
      try {
        const err = (await res.json()) as { detail?: string };
        if (err.detail) detail = err.detail;
      } catch {
        /* ignore non-json error */
      }
      throw new Error(detail);
    }
    rawText = await res.text();
    audit = JSON.parse(rawText) as AuditLog;
  }
  if (audit?.schema !== AUDIT_SCHEMA) throw new Error('The server did not return a Station 9 audit.');
  const seal = await verifyAuditSeal(rawText);
  const name = auditFileName(audit);
  save(name, rawText);
  const integrityTag =
    seal.status === 'unsealed' || !seal.sha256
      ? ''
      : seal.status === 'verified'
        ? `SHA-256 ${seal.sha256.slice(0, 8)}… ✓`
        : `SHA-256 ${seal.sha256.slice(0, 8)}… SEAL MISMATCH`;
  return { filename: name, integrityTag };
}

/** Fetches the audit for a case and downloads it. Resolves to the file name. */
export async function exportWireLog(caseId: string, opts: { fetchAudit?: typeof api.audit; save?: typeof downloadJson } = {}) {
  return (await exportWireLogDetailed(caseId, opts)).filename;
}
