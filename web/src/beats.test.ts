import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ALL_CLUES, LEDGER, REPLAY_WIRE, caseSnapshot } from './caseFixture';
import { BeatStepper } from './components/BeatStepper';
import { BEATS, beatsReached, type BeatId } from './demo';
import { CLUE_FACTS, NO_INVESTIGATION, clueTurnIndex, investigate, timelineConflict } from './investigation';

const passed = (ids: BeatId[]) => BEATS.filter((beat) => ids.includes(beat.id)).flatMap((beat) => [...beat.unlocks]);

describe('investigation beats', () => {
  it('names the six milestones and gives every clue to exactly one of them', () => {
    expect(BEATS.map((beat) => beat.label)).toEqual([
      'Standby', 'Harbour Check', 'Lighthouse Signal', 'Rebuttal', 'Cross-Exam', 'Safe 7-4-1-9 Open',
    ]);
    expect(BEATS.flatMap((beat) => [...beat.unlocks])).toEqual(ALL_CLUES);
    expect(Object.keys(CLUE_FACTS)).toEqual(ALL_CLUES);
  });

  it('reads the beats a case has passed from its clues, however they were reached', () => {
    expect(beatsReached(undefined)).toEqual([]);
    expect(beatsReached(caseSnapshot([]).state)).toEqual([]);
    expect(beatsReached(caseSnapshot(['logbook_gap']).state)).toEqual(['standby']);
    expect(beatsReached(caseSnapshot(passed(['harbour', 'lighthouse'])).state))
      .toEqual(['standby', 'harbour', 'lighthouse']);
    expect(beatsReached(caseSnapshot(ALL_CLUES).state)).toEqual(BEATS.map((beat) => beat.id));
  });

  it('cross-highlights a wire line, chart pin and ledger card for each beat it lands on', () => {
    for (const beat of BEATS.slice(1)) {
      expect(beat.unlocks, beat.id).toContain(beat.focus);
      const [id, extension] = LEDGER.find(([clue]) => clue === beat.focus)!;
      const line = REPLAY_WIRE[clueTurnIndex({ id, extension }, REPLAY_WIRE)];
      expect(line?.extension, beat.id).toBe(extension);
      const view = investigate({ clue: null, take: 4, conflictOpen: true },
        { type: 'focus', clue: id, compare: beat.compare });
      expect(view).toEqual({ clue: id, take: 5, conflictOpen: beat.compare });
    }
  });

  it('opens the timeline strip only on Cross-Exam, where both accounts are on file', () => {
    expect(BEATS.filter((beat) => beat.compare).map((beat) => beat.id)).toEqual(['confession']);
    const state = caseSnapshot(passed(['harbour', 'lighthouse', 'rebuttal', 'confession']),
      { contradictions: ['viktor_timeline'] }).state;
    expect(timelineConflict(state)?.overlapMinutes).toBe(8);
    const view = investigate(NO_INVESTIGATION, { type: 'focus', clue: 'viktor_alibi', compare: true });
    expect(investigate(view, { type: 'sync', state })).toBe(view);
  });
});

describe('beat stepper', () => {
  const lamps = (props: Partial<Parameters<typeof BeatStepper>[0]>) => {
    const html = renderToStaticMarkup(createElement(BeatStepper, {
      reached: [], beat: null, status: 'idle', fresh: true, onJump: () => undefined, ...props,
    }));
    return {
      caption: html.match(/role="status">([^<]+)</)?.[1],
      rail: [...html.matchAll(/<li class="(\w*)">/g)].map((match) => match[1] || '-').join(','),
    };
  };

  it('marks Standby on a fresh case and nothing on a call with no clues yet', () => {
    expect(lamps({})).toEqual({ caption: 'CASE BEATS', rail: 'current,-,-,-,-,-' });
    expect(lamps({ fresh: false }).rail).toBe('-,-,-,-,-,-');
  });

  it('follows the script while it runs and the case once it has landed', () => {
    const reached: BeatId[] = ['standby', 'harbour', 'lighthouse'];
    expect(lamps({ status: 'seeking', beat: 'lighthouse', reached: ['standby', 'harbour'], fresh: false }))
      .toEqual({ caption: 'WINDING ON', rail: 'done,done,current,-,-,-' });
    expect(lamps({ status: 'arrived', beat: 'lighthouse', reached, fresh: false }))
      .toEqual({ caption: 'BEAT SET', rail: 'done,done,current,-,-,-' });
    // Playing on by hand after a jump moves the mark with the case.
    expect(lamps({ status: 'arrived', beat: 'harbour', reached, fresh: false }).rail).toBe('done,done,current,-,-,-');
    expect(lamps({ status: 'solved', beat: 'safe', reached: BEATS.map((beat) => beat.id), fresh: false }))
      .toEqual({ caption: 'CASE SOLVED', rail: 'done,done,done,done,done,current' });
  });

  it('masks the 4-digit vault code until the safe beat is reached', () => {
    const standbyHtml = renderToStaticMarkup(createElement(BeatStepper, {
      reached: [], beat: null, status: 'idle', fresh: true, onJump: () => undefined,
    }));
    expect(standbyHtml).toContain('Vault Opened');
    expect(standbyHtml).not.toContain('7-4-1-9');
    // Nor do the hover tooltips on a fresh case give a timestamp, the beacon or its code away.
    expect(standbyHtml).not.toMatch(/\d\d:\d\d|Beacon|74/);

    const solvedHtml = renderToStaticMarkup(createElement(BeatStepper, {
      reached: BEATS.map((beat) => beat.id), beat: 'safe', status: 'solved', fresh: false, onJump: () => undefined,
    }));
    expect(solvedHtml).toContain('Safe 7-4-1-9 Open');
  });
});
