import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { AUDIT_SCHEMA, auditFileName, auditIntegrityTag, downloadJson, exportWireLog, exportWireLogDetailed } from './auditExport';
import { canonicalAuditJson, formatSealCheckMessage, sha256Hex, verifyAuditSeal } from './auditSeal';
import { caseSnapshot } from './caseFixture';
import { ProtocolDrawer } from './components/ProtocolDrawer';
import { api } from './relayClient';
import type { AuditLog, Snapshot } from './types';
import type { Station } from './useStation';

const AUDIT = {
  schema: 'station9.audit/v1',
  generatedAt: '2026-12-29T05:10:42.123Z',
  case: { ref: 'case-1a2b3c4d5e6f' },
  frames: [{ seq: 1, type: 'setup', payload: {} }],
} as unknown as AuditLog;
const NAME = 'station9-wire-log-case-1a2b3c4d5e6f-20261229T051042Z.json';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('wire log export', () => {
  it('names the file after the case reference and the server export time', () => {
    expect(auditFileName(AUDIT)).toBe(NAME);
  });

  it('requests the audit for the case on screen', async () => {
    const fetch = vi.fn(async () => ({ ok: true, json: async () => AUDIT }));
    vi.stubGlobal('fetch', fetch);
    await expect(api.audit('demo-1a2b/..')).resolves.toBe(AUDIT);
    expect(fetch).toHaveBeenCalledWith('/api/cases/demo-1a2b%2F../audit', undefined);
  });

  it('saves what the server returned, as readable JSON', async () => {
    const fetchAudit = vi.fn(async () => AUDIT);
    const save = vi.fn();
    await expect(exportWireLog('abc', { fetchAudit, save })).resolves.toBe(NAME);
    expect(fetchAudit).toHaveBeenCalledWith('abc');
    const [name, text] = save.mock.calls[0];
    expect(name).toBe(NAME);
    expect(JSON.parse(text)).toEqual(AUDIT);
    expect(text).toContain(`\n  "schema": "${AUDIT_SCHEMA}",\n`);
  });

  it('verifies a genuine SHA-256 seal client-side and flags 1-byte tampering', async () => {
    const sha = await sha256Hex(canonicalAuditJson(JSON.stringify(AUDIT)));
    const sealed = { ...AUDIT, integrity: { algorithm: 'SHA-256' as const, canonicalSha256: sha } };
    expect(auditIntegrityTag(AUDIT)).toBe('');
    expect(auditIntegrityTag(sealed)).toBe(`SHA-256 ${sha.slice(0, 8)}…`);
    const save = vi.fn();
    await expect(exportWireLogDetailed('abc', { fetchAudit: async () => sealed, save })).resolves.toEqual({
      filename: NAME,
      integrityTag: `SHA-256 ${sha.slice(0, 8)}… ✓`,
    });

    const tampered = { ...sealed, case: { ...sealed.case, ref: 'case-tampered' } } as unknown as AuditLog;
    await expect(exportWireLogDetailed('abc', { fetchAudit: async () => tampered, save })).resolves.toEqual({
      filename: 'station9-wire-log-case-tampered-20261229T051042Z.json',
      integrityTag: `SHA-256 ${sha.slice(0, 8)}… SEAL MISMATCH`,
    });

    const okSeal = await verifyAuditSeal(JSON.stringify(sealed));
    expect(okSeal.status).toBe('verified');
    expect(formatSealCheckMessage(NAME, okSeal)).toContain('✓ (0 bytes tampered)');
    const badSeal = await verifyAuditSeal(JSON.stringify(tampered));
    expect(badSeal.status).toBe('mismatch');
    expect(badSeal.actual).toMatch(/^[0-9a-f]{64}$/);
    expect(formatSealCheckMessage(NAME, badSeal)).toContain('TAMPER DETECTED');
  });

  it('matches server.audit.seal_audit for UTF-8 text and the Python numeric token 0.0', async () => {
    const raw = '{"schema":"station9.audit/v1","wire":{"seconds":0.0},"label":"câble",'
      + '"integrity":{"algorithm":"SHA-256","canonicalSha256":"86c1e6887a90ca7e4d4cf7f88540ef7440aa12f908f5949f05a6c7a5f1ff8402"}}';
    expect((await verifyAuditSeal(raw)).status).toBe('verified');
    expect((await verifyAuditSeal(raw.replace('0.0', '0.1'))).status).toBe('mismatch');
  });

  it.each([
    ['missing crypto', undefined],
    ['missing subtle', {}],
    ['missing digest', { subtle: {} }],
    ['rejected digest', { subtle: { digest: async () => { throw new Error('disabled'); } } }],
  ] as const)('reports unavailable verification on import and export with %s', async (_, crypto) => {
    vi.stubGlobal('crypto', crypto);
    const sealed = { ...AUDIT, integrity: { algorithm: 'SHA-256' as const, canonicalSha256: '0'.repeat(64) } };
    const seal = await verifyAuditSeal(JSON.stringify(sealed));
    expect(seal.status).toBe('unavailable');
    expect(formatSealCheckMessage(NAME, seal)).toContain('Verification unavailable');
    const save = vi.fn();
    const result = await exportWireLogDetailed('abc', { fetchAudit: async () => sealed, save });
    expect(result.integrityTag).toBe('SHA-256 verification unavailable');
    expect(save).toHaveBeenCalledOnce();
  });

  it('saves nothing when the request fails or the answer is not an audit', async () => {
    const save = vi.fn();
    const failing = async () => { throw new Error('Unknown session.'); };
    await expect(exportWireLog('abc', { fetchAudit: failing, save })).rejects.toThrow('Unknown session.');
    const stranger = async () => ({ detail: 'nope' }) as unknown as AuditLog;
    await expect(exportWireLog('abc', { fetchAudit: stranger, save })).rejects.toThrow('not return a Station 9 audit');
    expect(save).not.toHaveBeenCalled();
  });

  it('downloads through a temporary link and releases the blob afterwards', async () => {
    vi.useFakeTimers();
    const blobs: Blob[] = [];
    vi.spyOn(URL, 'createObjectURL').mockImplementation((blob) => {
      blobs.push(blob as Blob);
      return 'blob:wire-log';
    });
    const revoke = vi.spyOn(URL, 'revokeObjectURL').mockImplementation(() => undefined);
    const link = { href: '', download: '', click: vi.fn(), remove: vi.fn() };
    const append = vi.fn();
    downloadJson(NAME, '{"a":1}', { createElement: () => link, body: { append } } as unknown as Document);
    expect(link).toMatchObject({ href: 'blob:wire-log', download: NAME });
    expect(append).toHaveBeenCalledWith(link);
    expect(link.click).toHaveBeenCalledOnce();
    expect(link.remove).toHaveBeenCalledOnce();
    expect(blobs[0].type).toBe('application/json');
    await expect(blobs[0].text()).resolves.toBe('{"a":1}');
    expect(revoke).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1000);
    expect(revoke).toHaveBeenCalledWith('blob:wire-log');
  });

  it('sits in the Protocol Inspector, and waits for a case', () => {
    const drawer = (snapshot: Snapshot | null) => renderToStaticMarkup(createElement(ProtocolDrawer, {
      station: { snapshot, events: [], health: null, operator: 'off' } as unknown as Station,
      onClose: () => undefined,
    }));
    const button = (html: string) => html.match(/<button[^>]*>Export Wire Log \(\.json\)<\/button>/)?.[0];
    expect(button(drawer(caseSnapshot([])))).toBeDefined();
    expect(button(drawer(caseSnapshot([])))).not.toContain('disabled');
    expect(button(drawer(null))).toContain('disabled=""');
  });
});
