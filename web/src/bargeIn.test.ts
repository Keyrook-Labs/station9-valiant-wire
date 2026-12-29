/** Cutting Viktor off before he says his digits: nothing unheard reaches any view or export. */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { buildCaseBrief } from './caseBrief';
import { ADMISSION, ALIBI, CABLE_FR, CONFRONTED, UNFINISHED, caseSnapshot, wireTurn } from './caseFixture';
import { DossierPaper } from './components/CaseDossier';
import { EvidenceBoard } from './components/EvidenceBoard';
import { InterceptTranscript, isUnsaved } from './components/InterceptTranscript';
import { LockProofs } from './components/LockProofs';
import { buildDossier, dossierText } from './dossier';
import { clueTurnIndex } from './investigation';
import { recallTurn, safeProofs } from './provenance';

const NOW = 76_500_000;
const HEARD_SO_FAR = ['logbook_gap', 'french_cable', 'tape4_erasure', 'viktor_alibi'];
const CABLE = wireTurn(2, '1', CABLE_FR, { language: 'fr-FR' });
/** What the server sends once the caller cuts the admission off: no reel clue, and only the words heard. */
const cutOff = () => caseSnapshot(HEARD_SO_FAR, {
  turns: [CABLE, ALIBI, UNFINISHED], contradictions: ['viktor_timeline'], interruptions: 2, extension: '2',
  crossExam: { status: 'pending', attempts: 1, cited: ['tape4_erasure', 'viktor_alibi'] },
});
/** And once he is asked to say it again and heard out. */
const heardOut = () => caseSnapshot([...HEARD_SO_FAR, 'vault_suffix'], {
  turns: [CABLE, ALIBI, UNFINISHED, { ...CONFRONTED, id: 7 }], contradictions: ['viktor_timeline'], extension: '2',
  crossExam: {
    status: 'broken', attempts: 1, cited: ['tape4_erasure', 'viktor_alibi'], bargeIn: true, admissionTurn: 7,
  },
});
const views = (snapshot: ReturnType<typeof caseSnapshot>) => [
  renderToStaticMarkup(createElement(LockProofs, { proofs: safeProofs(snapshot) })),
  renderToStaticMarkup(createElement(InterceptTranscript, { turns: snapshot.transcripts, live: null })),
  renderToStaticMarkup(createElement(EvidenceBoard, {
    snapshot, onPick: () => undefined, onToggleConflict: () => undefined,
  })),
  renderToStaticMarkup(createElement(DossierPaper, { dossier: buildDossier(snapshot, NOW) })),
  dossierText(buildDossier(snapshot, NOW)),
  buildCaseBrief(snapshot, NOW, 'case-1a2b3c4d5e6f'),
].join('\n');

describe('barge-in before the digits', () => {
  it('leaves D3 and D4 sealed, with no unheard word in any view or export', () => {
    expect(UNFINISHED.text).not.toContain('one nine');
    const snapshot = cutOff();
    expect(safeProofs(snapshot).map((proof) => [proof.slot, proof.status, proof.digit])).toEqual([
      ['D1', 'proven', '7'], ['D2', 'proven', '4'], ['D3', 'sealed', null], ['D4', 'sealed', null],
    ]);
    const shown = views(snapshot);
    expect(shown).not.toMatch(/one nine|ends in|digits: 19|D3 = [0-9]/i);
    expect(shown).toContain('ROLLED BACK');
    expect(shown).toContain('class="censored"');
    expect(shown).not.toContain('<del>');
  });

  it('gives no proof even if a clue were wrongly on file without a heard line', () => {
    const snapshot = caseSnapshot([...HEARD_SO_FAR, 'vault_suffix'], { turns: [ALIBI, UNFINISHED] });
    expect(safeProofs(snapshot).slice(2).every((proof) => proof.status === 'sealed')).toBe(true);
    expect(clueTurnIndex({ id: 'vault_suffix', extension: '2' }, snapshot.transcripts)).toBe(-1);
    expect(recallTurn({ id: 'vault_suffix', extension: '2' }, snapshot)).toBeNull();
    expect(views(snapshot)).not.toContain('one nine');
  });

  it('unlocks them cleanly once he is heard out', () => {
    const snapshot = heardOut();
    expect(safeProofs(snapshot).slice(2).map((proof) => [proof.status, proof.digit, proof.quote])).toEqual([
      ['proven', '1', 'It ends in one nine.'], ['proven', '9', 'It ends in one nine.'],
    ]);
    expect(recallTurn({ id: 'vault_suffix', extension: '2' }, snapshot)?.id).toBe(7);
    const dossier = buildDossier(snapshot, NOW);
    expect(dossier.crossExam).toMatchObject({
      broken: true, heading: 'CROSS-EXAMINATION BROKEN · LIND ADMITTED',
      exhibits: ['EX-04 · tape4_erasure', 'EX-05 · viktor_alibi'],
    });
    expect(dossier.crossExam.admission).toContain('I keyed that terminal');
  });

  it('keeps the live row for a cut line until the saved, shorter line replaces it', () => {
    const live = { text: ADMISSION, extension: '2' as const, language: 'en-US' as const };
    expect(isUnsaved(live, [UNFINISHED])).toBe(false);
    expect(isUnsaved({ ...live, text: 'Something newer' }, [UNFINISHED])).toBe(true);
    expect(isUnsaved(live, [CONFRONTED])).toBe(false);
  });
});
