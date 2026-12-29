/** While a line is being voiced, the page shows and credits only what has been heard of it. */
import { describe, expect, it } from 'vitest';
import { ADMISSION, ALIBI, CABLE_FR, CONFRONTED, caseSnapshot, wireTurn } from './caseFixture';
import { asHeard, newestLine } from './heard';
import { safeProofs } from './provenance';
import type { Snapshot } from './types';

const HEARD = ['logbook_gap', 'french_cable', 'tape4_erasure', 'viktor_alibi', 'vault_suffix'];
const digitsSaid = ADMISSION.indexOf('one nine.') + 'one nine.'.length;
const admission = { ...CONFRONTED, id: 7, establishes: { vault_suffix: digitsSaid } };
const record = (): Snapshot => ({
  ...caseSnapshot(HEARD, {
    turns: [wireTurn(2, '1', CABLE_FR, { language: 'fr-FR' }), ALIBI, admission],
    crossExam: { status: 'broken', attempts: 1, cited: ['tape4_erasure', 'viktor_alibi'], admissionTurn: 7 },
  }),
  clearance: { operatorLog: true, cableCode: true, reelNumber: true, crossExam: true },
});
const voicing = (heard: number) => ({ text: ADMISSION, heard, after: 5 });

describe('the page keeps pace with the voice', () => {
  it('withholds the digits, the clue and the verdict until the voice has said them', () => {
    const view = asHeard(record(), voicing(60))!;
    expect(view.transcripts.at(-1)).toMatchObject({ text: ADMISSION.slice(0, 60), printing: true });
    expect(view.state.unlockedClues).not.toContain('vault_suffix');
    expect(view.state.crossExam.status).toBe('pending');
    expect(view.clearance).toMatchObject({ reelNumber: false, crossExam: false, cableCode: true });
    expect(safeProofs(view).slice(2).map((proof) => proof.status)).toEqual(['sealed', 'sealed']);
    expect(JSON.stringify(view.transcripts)).not.toContain('one nine');
  });

  it('credits the digits as soon as they are said, while the line goes on', () => {
    const view = asHeard(record(), voicing(digitsSaid))!;
    expect(view.state.unlockedClues).toContain('vault_suffix');
    expect(view.state.crossExam.status).toBe('broken');
    expect(view.transcripts.at(-1)).toMatchObject({ printing: true });
  });

  it('shows everything once the line has been heard', () => {
    const snapshot = record();
    expect(asHeard(snapshot, voicing(ADMISSION.length))).toBe(snapshot);
    expect(asHeard(snapshot, null)).toBe(snapshot);
  });

  it('leaves earlier lines, cut lines and a line not yet saved alone', () => {
    const snapshot = record();
    // The reply began after line 7, so line 7 is not the one being voiced.
    expect(asHeard(snapshot, { text: 'Stop talking', heard: 4, after: 7 })).toBe(snapshot);
    expect(asHeard(snapshot, { text: 'A different reply', heard: 4, after: 5 })).toBe(snapshot);
    const cut = { ...snapshot, transcripts: [{ ...ALIBI, id: 9 }] };
    expect(asHeard(cut, { text: ALIBI.text, heard: 4, after: 5 })).toBe(cut);
    expect(newestLine(snapshot)).toBe(7);
    expect(newestLine(null)).toBe(0);
  });
});
