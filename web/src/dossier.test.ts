import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ALIBI, ALL_CLUES, caseSnapshot } from './caseFixture';
import { DossierPaper } from './components/CaseDossier';
import { buildDossier, dossierText, wireTime } from './dossier';
import type { Snapshot } from './types';

const NOW = 76_500_000;
const solved = () => buildDossier(caseSnapshot(ALL_CLUES, {
  contradictions: ['viktor_timeline'], interruptions: 1,
  wire: { calls: 1, seconds: 75.4, dtmfKeys: '1237419', extensions: ['0', '1', '2', '3'] },
}), NOW);
const paper = (snapshot: Snapshot) =>
  renderToStaticMarkup(createElement(DossierPaper, { dossier: buildDossier(snapshot, NOW) }));

describe('incident dossier, case in progress', () => {
  it('is stamped IN PROGRESS and gives away nothing on a fresh case', () => {
    const dossier = buildDossier(caseSnapshot([]), NOW);
    expect(dossier).toMatchObject({
      solved: false, stamp: 'IN PROGRESS', finding: 'Inquiry not yet opened. No traffic on file.',
      timeline: { verified: false, times: null, entries: [], heading: 'TIMELINE CONTRADICTION · NOT ESTABLISHED' },
    });
    expect(dossier.proofs.every((proof) => proof.digit === null && proof.source === '' && proof.quote === null)).toBe(true);
    const text = dossierText(dossier);
    for (const spoiler of ['21:22', '21:30', '21:14', 'Lind', '7419', 'soixante', 'one nine']) {
      expect(text, spoiler).not.toContain(spoiler);
    }
    expect(buildDossier(null, NOW).finding).toBe('Inquiry not yet opened. No traffic on file.');
    expect(buildDossier(caseSnapshot(['logbook_gap'], { wire: { calls: 1 } }), NOW).finding)
      .toBe('Inquiry open. 1 of 7 exhibits on file. The tape vault safe is still sealed.');
  });

  it('holds the contradiction unverified until both accounts are on file', () => {
    // Cutting Viktor off records the contradiction before Moreau has given the wipe time.
    const early = buildDossier(caseSnapshot(['viktor_alibi'], {
      contradictions: ['viktor_timeline'], turns: [ALIBI],
    }), NOW);
    expect(early.timeline).toMatchObject({ verified: false, heading: 'TIMELINE CONTRADICTION · UNVERIFIED', times: null });
    expect(early.timeline.entries.map((entry) => entry.at)).toEqual(['21:30 UTC']);
    expect(early.proofs.slice(2).map(({ digit, quote, note }) => [digit, quote, note]))
      .toEqual(Array(2).fill([null, null, 'SEALED. No intercept on file.']));
  });
});

describe('incident dossier, case solved', () => {
  it('is declassified with the verified 8 minute contradiction in time order', () => {
    const dossier = solved();
    expect(dossier.stamp).toBe('DECLASSIFIED // STATION 9');
    expect(dossier.finding).toBe('Harbor Chief Viktor Lind deliberately diverted MV Valiant to smuggling coordinates while wiping Tape 4 at 21:22.');
    expect(dossier.timeline).toMatchObject({
      verified: true, heading: 'VERIFIED 8-MINUTE TIMELINE CONTRADICTION', times: '21:22 UTC vs 21:30 UTC',
    });
    expect(dossier.timeline.entries.map((entry) => `${entry.at} ${entry.source}`)).toEqual([
      '21:14 UTC EX-01 · EXT 0', '21:20 UTC EX-01 · EXT 0', '21:22 UTC EX-04 · EXT 1', '21:30 UTC EX-05 · EXT 2',
    ]);
  });

  it('proves all four digits with source channel and intercept quote', () => {
    expect(solved().proofs.map(({ slot, digit, source, quote }) => [slot, digit, source, quote])).toEqual([
      ['D1', '7', 'EX-03 · EXT 1 Dr. Henri Moreau · 21:14:02Z', 'Code soixante-quatorze.'],
      ['D2', '4', 'EX-03 · EXT 1 Dr. Henri Moreau · 21:14:02Z', 'Code soixante-quatorze.'],
      ['D3', '1', 'EX-06 · EXT 2 Viktor Lind · 21:14:05Z', 'It ends in one nine.'],
      ['D4', '9', 'EX-06 · EXT 2 Viktor Lind · 21:14:05Z', 'It ends in one nine.'],
    ]);
  });

  it('says so when the safe was opened without proof', () => {
    const lucky = buildDossier(caseSnapshot(['blackbox_tape4']), NOW);
    expect(lucky.stamp).toBe('DECLASSIFIED // STATION 9');
    expect(lucky.timeline.verified).toBe(false);
    expect(lucky.proofs[0]).toMatchObject({
      digit: '7', status: 'unproven', note: 'UNPROVEN. Keyed at the vault with no intercept on file.',
    });
  });

  it('reports the ConversationRelay figures', () => {
    expect(solved().telemetry).toEqual([
      ['Channels patched', '4 of 4 · EXT 0, 1, 2, 3'],
      ['Barge-in interrupts handled', '1'],
      ['DTMF digits verified', '4/4 safe · 7 keys sent'],
      ['Total wire time', '01:15 over 1 call'],
      ['Transport', 'Browser simulator · no Twilio signature'],
    ]);
    const transport = (verifiedCalls: number) => buildDossier(caseSnapshot([], { wire: { calls: 2, verifiedCalls } }), NOW)
      .telemetry.at(-1)?.[1];
    expect(transport(2)).toBe('Twilio · HMAC-SHA1 verified');
    expect(transport(1)).toBe('Twilio HMAC verified on 1 of 2 calls');
    expect(buildDossier(caseSnapshot([]), NOW).telemetry.at(-1)?.[1]).toBe('No call on file');
  });

  it('formats wire time as minutes, then hours', () => {
    expect([wireTime(0), wireTime(59.6), wireTime(75.4), wireTime(3700), wireTime(-1)])
      .toEqual(['00:00', '01:00', '01:15', '1:01:40', '00:00']);
  });

  it('copies as a plain-text report', () => {
    const lines = dossierText(solved()).split('\n');
    expect(lines.slice(0, 5)).toEqual([
      'ROYAL NAVY · HM COASTGUARD',
      'INCIDENT REPORT · STATION 9 NORTH SEA WATCH · NOVEMBER 1987',
      'FILE HMCG/STN9/87-11/VALIANT',
      'STATUS: DECLASSIFIED // STATION 9',
      'SUBJECT: Disappearance of MV Valiant',
    ]);
    expect(lines).toContain('1. VERIFIED 8-MINUTE TIMELINE CONTRADICTION (21:22 UTC vs 21:30 UTC)');
    expect(lines).toContain('   D1 = 7  EX-03 · EXT 1 Dr. Henri Moreau · 21:14:02Z');
    expect(lines).toContain('        "It ends in one nine."');
    expect(lines).toContain('4. CONVERSATIONRELAY TELEMETRY');
    expect(lines).toContain('   Total wire time: 01:15 over 1 call');
    expect(lines.at(-1)).toBe('Compiled 21:15:00Z from the Station 9 wire log.');
    expect(dossierText(buildDossier(caseSnapshot([]), NOW))).toContain('   D1 = ?\n        SEALED. No intercept on file.');
  });

  it('records the two exhibits that broke Lind, and only once he is broken', () => {
    const broken = buildDossier(caseSnapshot(ALL_CLUES, {
      crossExam: { status: 'broken', attempts: 2, cited: ['tape4_erasure', 'viktor_alibi'], bargeIn: true,
        accusationTurn: 9, admissionTurn: 5 },
    }), NOW);
    expect(broken.crossExam).toMatchObject({
      broken: true, exhibits: ['EX-04 · tape4_erasure', 'EX-05 · viktor_alibi'],
      summary: 'Broken on two exhibits the caller had heard, put to him as a barge-in.',
    });
    expect(dossierText(broken)).toContain('3. CROSS-EXAMINATION BROKEN · LIND ADMITTED');
    const rebutted = buildDossier(caseSnapshot(['viktor_alibi'], {
      crossExam: { status: 'rebuttal', attempts: 1 },
    }), NOW).crossExam;
    expect(rebutted).toMatchObject({ broken: false, exhibits: [], summary: '1 accusation rebutted. The tape stays sealed.' });
  });

  it('types the matching stamp on the paper', () => {
    expect(paper(caseSnapshot(ALL_CLUES))).toContain('dossier-stamp declassified">DECLASSIFIED // STATION 9<');
    const open = paper(caseSnapshot(['french_cable']));
    expect(open).toContain('dossier-stamp open">IN PROGRESS<');
    expect(open.match(/aria-label="sealed"/g)).toHaveLength(2);
  });
});
