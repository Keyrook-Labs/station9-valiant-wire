import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  ALIBI, ALL_CLUES, CABLE_FR, CONFRONTED, REPLAY_WIRE, caseSnapshot, wireTurn,
} from './caseFixture';
import { LockProofs } from './components/LockProofs';
import { CALLOUTS, plotted } from './components/NauticalChart';
import { DEMO_LINES } from './demo';
import { DIGIT_STATEMENTS, SAFE_DIGITS, exhibitCode, recallTurn, safeProofs } from './provenance';

const summary = (proofs: ReturnType<typeof safeProofs>) =>
  proofs.map(({ slot, status, digit, exhibit }) => `${slot} ${status} ${digit ?? '?'} ${exhibit}`);

describe('safe digit provenance', () => {
  it('maps D1 to D4 onto the code 74 cable and the 19 reel digits', () => {
    expect(SAFE_DIGITS.map((entry) => entry.digit)).toEqual(DEMO_LINES.pin);
    expect(SAFE_DIGITS.map(({ slot, clue, extension, witness }) => [slot, clue, extension, witness])).toEqual([
      ['D1', 'french_cable', '1', 'Moreau'], ['D2', 'french_cable', '1', 'Moreau'],
      ['D3', 'vault_suffix', '2', 'Viktor'], ['D4', 'vault_suffix', '2', 'Viktor'],
    ]);
  });

  it('badges each proof with the ledger exhibit number', () => {
    const { clues } = caseSnapshot([]);
    expect(exhibitCode('french_cable', clues)).toBe('EX-03');
    expect(exhibitCode('vault_suffix', clues)).toBe('EX-06');
    expect(exhibitCode('unknown', clues)).toBe('');
  });

  it('keeps all four cells sealed and digit-free on a fresh case', () => {
    const proofs = safeProofs(caseSnapshot([]));
    expect(proofs.map(({ status, digit, turn, quote }) => [status, digit, turn, quote]))
      .toEqual(Array(4).fill(['sealed', null, null, null]));
    expect(safeProofs(null).every((proof) => proof.status === 'sealed' && proof.exhibit === '')).toBe(true);
  });

  it('lights D1 and D2 from the French cable and quotes the sentence that states 74', () => {
    const proofs = safeProofs(caseSnapshot(['french_cable']));
    // The clue alone is not enough: with no line on the wire there is nothing to show.
    expect(safeProofs(caseSnapshot(['french_cable'], { turns: [] }))[0]).toMatchObject({ status: 'sealed' });
    expect(summary(proofs)).toEqual([
      'D1 proven 7 EX-03', 'D2 proven 4 EX-03', 'D3 sealed ? EX-06', 'D4 sealed ? EX-06',
    ]);
    expect(proofs[0]).toMatchObject({ quote: 'Code soixante-quatorze.', heard: true, extension: '1' });
    expect(proofs[0].turn?.text).toBe(CABLE_FR);
  });

  it('keeps D3 and D4 sealed after the cut-in until the backup-reel intercept is on the wire', () => {
    const cut = safeProofs(caseSnapshot(['viktor_alibi'], { turns: [ALIBI], contradictions: ['viktor_timeline'] }));
    // A case saved by v1.4 filed the digits on the cut itself. It stays sealed too.
    const filedEarly = safeProofs(caseSnapshot(['viktor_alibi', 'vault_suffix'], { turns: [ALIBI] }));
    for (const proofs of [cut, filedEarly]) {
      expect(proofs.slice(2).map(({ status, digit, turn, quote }) => [status, digit, turn, quote]))
        .toEqual(Array(2).fill(['sealed', null, null, null]));
      const html = renderToStaticMarkup(createElement(LockProofs, { proofs }));
      expect(html.match(/disabled=""/g)).toHaveLength(4);
    }

    const answered = caseSnapshot(['viktor_alibi', 'vault_suffix'], { turns: [ALIBI, CONFRONTED] });
    const later = safeProofs(answered).slice(2);
    expect(later.map(({ status, digit, quote, turn }) => [status, digit, quote, turn?.id])).toEqual([
      ['proven', '1', 'The backup reel ends in one nine.', CONFRONTED.id],
      ['proven', '9', 'The backup reel ends in one nine.', CONFRONTED.id],
    ]);
    expect(recallTurn({ id: 'vault_suffix', extension: '2' }, answered)).toBe(answered.transcripts[1]);
  });

  it('cross-links every lit cell to an intercept line, a ledger card and a chart pin, in any case', () => {
    let lit = 0;
    for (let heard = 0; heard <= REPLAY_WIRE.length; heard += 1) {
      for (let filed = 0; filed <= ALL_CLUES.length; filed += 1) {
        const snapshot = caseSnapshot(ALL_CLUES.slice(0, filed), { turns: REPLAY_WIRE.slice(0, heard) });
        for (const proof of safeProofs(snapshot).filter((item) => item.status === 'proven')) {
          lit += 1;
          const card = snapshot.clues.find((clue) => clue.id === proof.clue)!;
          expect(card.unlocked).toBe(true);
          expect(plotted(snapshot.state.unlockedClues)).toContain(proof.clue);
          expect(CALLOUTS[proof.clue]).toBeDefined();
          const line = recallTurn(card, snapshot)!;
          expect(snapshot.transcripts).toContain(line);
          expect(line).toBe(proof.turn);
          expect(DIGIT_STATEMENTS[proof.clue].test(line.text + (line.interrupted_tail ?? ''))).toBe(true);
        }
      }
    }
    expect(lit).toBeGreaterThan(0);
  });

  it('inks the line that states the digits, not an earlier one that only names the sector', () => {
    const snapshot = caseSnapshot(['french_cable'], {
      turns: [
        wireTurn(1, '1', 'The order was for Beacon Sector.'),
        wireTurn(2, '1', 'The cable read code 74.'),
      ],
    });
    expect(recallTurn({ id: 'french_cable', extension: '1' }, snapshot)?.id).toBe(2);
    // Clues without digits keep the first line that states them.
    const wire = caseSnapshot(['logbook_gap']);
    expect(recallTurn({ id: 'logbook_gap', extension: '0' }, wire)).toBe(wire.transcripts[0]);
    expect(recallTurn({ id: 'logbook_gap', extension: '0' }, caseSnapshot(['logbook_gap'], { turns: [] }))).toBeNull();
  });

  it('reads digits a live model says one at a time', () => {
    for (const [cable, reel] of [['Code seven four.', 'It ends in one, nine.'], ['Code 7-4.', 'It ends in 1-9.']]) {
      const proofs = safeProofs(caseSnapshot(['french_cable', 'vault_suffix'], {
        turns: [wireTurn(1, '1', cable), wireTurn(2, '2', reel)],
      }));
      expect(proofs.map((proof) => proof.status), cable).toEqual(Array(4).fill('proven'));
    }
    // The year of the story is not the reel number.
    expect(DIGIT_STATEMENTS.vault_suffix.test('November 1987.')).toBe(false);
  });

  it('matches English phrasing and figures from a live model', () => {
    const proofs = safeProofs(caseSnapshot(['french_cable', 'vault_suffix'], {
      turns: [
        wireTurn(1, '1', 'Right. The cable read code 74. Nothing else.'),
        wireTurn(2, '2', 'Fine. The reel number ends in 19.'),
      ],
    }));
    expect([proofs[0].quote, proofs[2].quote]).toEqual(['The cable read code 74.', 'The reel number ends in 19.']);
  });

  it('flags a statement the caller cut off before hearing', () => {
    const cut = wireTurn(1, '1', 'Voici le câble', { interrupted_tail: ' des garde-côtes. Code soixante-quatorze.' });
    expect(safeProofs(caseSnapshot(['french_cable'], { turns: [cut] }))[0])
      .toMatchObject({ heard: false, quote: 'Code soixante-quatorze.' });
  });

  it('marks a safe opened without the intercepts as unproven', () => {
    const silent = safeProofs(caseSnapshot(['blackbox_tape4', 'vault_suffix'], { turns: [ALIBI] }));
    expect(silent[2]).toMatchObject({ status: 'unproven', digit: '1', turn: null });
    const proofs = safeProofs(caseSnapshot(['blackbox_tape4', 'french_cable']));
    expect(summary(proofs)).toEqual([
      'D1 proven 7 EX-03', 'D2 proven 4 EX-03', 'D3 unproven 1 EX-06', 'D4 unproven 9 EX-06',
    ]);
  });

  it('renders sealed cells as dead keys and lit cells as cross-links', () => {
    const sealed = renderToStaticMarkup(createElement(LockProofs, { proofs: safeProofs(caseSnapshot([])) }));
    expect(sealed.match(/disabled=""/g)).toHaveLength(4);
    expect(sealed.match(/SEALED/g)).toHaveLength(4);
    expect(sealed).not.toMatch(/EX-0/);

    const lit = renderToStaticMarkup(createElement(LockProofs, {
      proofs: safeProofs(caseSnapshot(ALL_CLUES, { turns: REPLAY_WIRE })), selected: 'vault_suffix',
    }));
    expect(lit).not.toContain('disabled');
    expect(lit.match(/class="proof proven picked"/g)).toHaveLength(2);
    expect(lit).toContain('aria-label="D3: 1, EX-06 from extension 2, Viktor"');
    expect(lit).toContain('4/4');
  });
});
