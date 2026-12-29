/** The cross-examination panel: only heard exhibits can be cited, and the verdict is the server's. */
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { caseSnapshot } from './caseFixture';
import {
  CrossExamPanel, EXAM_HEADLINES, citable, composeAccusation, examInPlay,
} from './components/CrossExamPanel';
import type { Snapshot } from './types';

const panel = (snapshot: Snapshot, canAccuse = true, speaking = false) => renderToStaticMarkup(createElement(
  CrossExamPanel, { snapshot, canAccuse, speaking, onAccuse: () => undefined },
));
const HEARD = ['logbook_gap', 'tape4_erasure', 'viktor_alibi'];

describe('cross-examination panel', () => {
  it('appears once Viktor is on the line or has been accused', () => {
    expect(examInPlay(null)).toBe(false);
    expect(examInPlay(caseSnapshot([]))).toBe(false);
    expect(examInPlay(caseSnapshot([], { extension: '2' }))).toBe(true);
    expect(examInPlay(caseSnapshot([], { crossExam: { status: 'rebuttal', attempts: 1 } }))).toBe(true);
  });

  it('offers only exhibits the caller has heard, never the reel digits', () => {
    expect(citable(caseSnapshot([...HEARD, 'vault_suffix'])).map((clue) => clue.id)).toEqual(HEARD);
    const empty = panel(caseSnapshot([], { extension: '2' }));
    expect(empty).toContain('No heard exhibits yet');
    expect(empty).not.toMatch(/21:22|21:30|Pier|EX-0/);
    const ready = panel(caseSnapshot(HEARD, { extension: '2' }));
    expect(ready.match(/data-exhibit="(\w+)"/g)).toHaveLength(3);
    expect(ready).toContain('>Accuse<');
    expect(panel(caseSnapshot(HEARD, { extension: '2' }), true, true)).toContain('Cut In &amp; Accuse');
    // A watched phone call is read-only.
    expect(panel(caseSnapshot(HEARD, { extension: '2' }), false)).not.toContain('>Accuse<');
  });

  it('writes a weak or a winning accusation from the picked exhibits', () => {
    expect(composeAccusation([])).toBe("You're lying, Lind. It was you.");
    expect(composeAccusation(['tape4_erasure', 'viktor_alibi'])).toBe(
      "You're lying, Lind: you said you were on Pier Two until twenty-one thirty, but Tape Four was wiped from "
      + 'your terminal at twenty-one twenty-two.',
    );
  });

  it('follows the server verdict from rebuttal to a broken alibi', () => {
    const rebuttal = panel(caseSnapshot(HEARD, { extension: '2', crossExam: { status: 'rebuttal', attempts: 1 } }));
    expect(rebuttal).toContain(EXAM_HEADLINES.rebuttal);
    expect(rebuttal).toContain('1 attempt<');
    const broken = panel(caseSnapshot([...HEARD, 'vault_suffix'], {
      crossExam: { status: 'broken', attempts: 2, cited: ['tape4_erasure', 'viktor_alibi'] },
    }));
    expect(broken).toContain('CROSS-EXAMINATION BROKEN · Viktor Admitted — Tape Released');
    expect(broken).toContain('Broken on EX-04 + EX-05');
    expect(broken).not.toContain('data-exhibit');
  });
});
