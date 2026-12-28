import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  ALIBI, ALL_CLUES, CABLE_FR, CONFRONTED, REPLAY_WIRE, caseSnapshot, wireTurn,
} from './caseFixture';
import { LockProofs } from './components/LockProofs';
import { DEMO_LINES } from './demo';
import { SAFE_DIGITS, exhibitCode, safeProofs } from './provenance';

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
    expect(summary(proofs)).toEqual([
      'D1 proven 7 EX-03', 'D2 proven 4 EX-03', 'D3 sealed ? EX-06', 'D4 sealed ? EX-06',
    ]);
    expect(proofs[0]).toMatchObject({ quote: 'Code soixante-quatorze.', heard: true, extension: '1' });
    expect(proofs[0].turn?.text).toBe(CABLE_FR);
  });

  it('lights D3 and D4 on the interrupt, then quotes Viktor once he says the digits', () => {
    // The server files the reel digits on the cut itself, before Viktor has spoken them.
    const early = safeProofs(caseSnapshot(['viktor_alibi', 'vault_suffix'], { turns: [ALIBI] }));
    expect(early[2]).toMatchObject({ status: 'proven', digit: '1', turn: null, quote: null });
    const later = safeProofs(caseSnapshot(['viktor_alibi', 'vault_suffix'], { turns: [ALIBI, CONFRONTED] }));
    expect(later.slice(2).map((proof) => proof.quote)).toEqual(Array(2).fill('The backup reel ends in one nine.'));
    expect(later[3].turn?.id).toBe(CONFRONTED.id);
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
