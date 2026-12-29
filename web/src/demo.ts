import { useCallback, useEffect, useRef, useState } from 'react';
import type { CaseState, DtmfKey, Snapshot } from './types';
import { demoSessionId, type Station } from './useStation';

/** `?demo=1` runs the guided replay. Any other query leaves the console exactly as it ships. */
export function isDemo(search: string): boolean {
  return new URLSearchParams(search).get('demo') === '1';
}

export type BeatId = 'standby' | 'harbour' | 'lighthouse' | 'rebuttal' | 'confession' | 'safe';

export interface Beat {
  id: BeatId;
  label: string;
  detail: string;
  /** Clues this beat adds to the case. */
  unlocks: readonly string[];
  /** Clue cross-highlighted on the ledger, chart and wire when a jump lands here. */
  focus: string | null;
  /** Open the timeline conflict strip on landing. */
  compare: boolean;
}

/** The milestones of the mystery, in the order the guided replay reaches them. */
export const BEATS: readonly Beat[] = [
  { id: 'standby', label: 'Standby', detail: 'A fresh case with the handset down',
    unlocks: [], focus: null, compare: false },
  { id: 'harbour', label: 'Harbour Check', detail: 'Ext 0: Maren on the radar blackout and the Bergen manifest',
    unlocks: ['logbook_gap', 'manifest_weight'], focus: 'manifest_weight', compare: false },
  { id: 'lighthouse', label: 'Lighthouse Signal', detail: 'Ext 1: the French cable, then the Tape 4 wipe',
    unlocks: ['french_cable', 'tape4_erasure'], focus: 'french_cable', compare: false },
  { id: 'rebuttal', label: 'Rebuttal', detail: 'Ext 2: cut Viktor off and accuse him with one exhibit',
    unlocks: ['viktor_alibi'], focus: 'viktor_alibi', compare: false },
  { id: 'confession', label: 'Cross-Exam', detail: 'Ext 2: barge in and cross-examine him with two exhibits',
    unlocks: ['vault_suffix'], focus: 'vault_suffix', compare: true },
  { id: 'safe', label: 'Safe 7-4-1-9 Open', detail: 'Ext 3: dial 7-4-1-9 on the keypad',
    unlocks: ['blackbox_tape4'], focus: 'blackbox_tape4', compare: false },
];

/** Beats the case on screen has passed, however it got there. Standby counts once anything is on file. */
export function beatsReached(state: Pick<CaseState, 'unlockedClues'> | undefined): BeatId[] {
  const unlocked = new Set(state?.unlockedClues);
  if (!unlocked.size) return [];
  return BEATS.filter((beat) => beat.unlocks.every((id) => unlocked.has(id))).map((beat) => beat.id);
}

/** Every line matches a branch of the server's story engine, so the mock provider plays it out exactly. */
export const DEMO_LINES = {
  maren: 'What happened during the radar blackout, and what does the Bergen manifest say about the cargo?',
  cable: 'Bonjour, lisez le câble des garde-côtes, s\'il vous plaît.',
  tape: 'Et la bande quatre ? Qui l\'a effacée, et à quelle heure ?',
  bluff: 'You are lying. Tape 4 was wiped at 21:22 from your terminal.',
  crossExam: 'You said you were on Pier Two until twenty-one thirty, but Tape Four was wiped from your terminal '
    + 'at twenty-one twenty-two, with your own key.',
  pin: ['7', '4', '1', '9'] as DtmfKey[],
};

/** How far into Viktor's alibi the replay cuts in: just after "until twenty-one thirty", so it is on record. */
export const VIKTOR_CUT_MS = 6800;
/** How far into his rebuttal a jump cuts in with the second exhibit. The full replay lets it run as long. */
export const REBUTTAL_CUT_MS = 3400;
/** Breathing room between actions while a jump winds on to its beat. */
export const JUMP_GAP_MS = 120;

/** `seeking` while a jump winds on, `arrived` once it lands. `solved` ends the full replay. */
export type DemoStatus = 'idle' | 'waiting' | 'running' | 'seeking' | 'arrived' | 'solved' | 'stalled';

interface Run {
  target: BeatId;
  jump: boolean;
  take: number;
}

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function replies(snapshot: Snapshot | null): number {
  return snapshot?.transcripts.filter((turn) => turn.role === 'assistant').length ?? 0;
}

function unlocked(snapshot: Snapshot | null, ...ids: string[]): boolean {
  return ids.every((id) => snapshot?.state.unlockedClues.includes(id));
}

/**
 * Drives the case over the real /ws/sim simulator, sending the same frames a click would send.
 * `autoplay` runs the full guided replay; `jump` winds a fresh case on to one beat and holds there.
 */
export function useDemo(station: Station, autoplay: boolean, onArrive?: (beat: Beat) => void) {
  const ref = useRef(station);
  // A script acts on the server's record of the case: `hush` skips whatever the voice has not reached.
  ref.current = { ...station, snapshot: station.record };
  /** What the page shows, which trails the record while a line is being voiced. */
  const shown = useRef(station.snapshot);
  shown.current = station.snapshot;
  const arrive = useRef(onArrive);
  arrive.current = onArrive;
  const [run, setRun] = useState<Run | null>(autoplay ? { target: 'safe', jump: false, take: 0 } : null);
  const [beat, setBeat] = useState<BeatId | null>(null);
  const [status, setStatus] = useState<DemoStatus>(autoplay ? 'waiting' : 'idle');

  useEffect(() => {
    if (!run) return;
    let cancelled = false;
    const now = () => ref.current;
    const alive = () => {
      if (cancelled) throw new Error('cancelled');
    };
    const until = async (ready: () => boolean, ms = 20_000) => {
      const deadline = Date.now() + ms;
      for (alive(); !ready(); alive()) {
        if (Date.now() > deadline) throw new Error('stalled');
        await sleep(80);
      }
    };
    const pause = async (ms: number) => {
      await sleep(ms);
      alive();
    };
    const dwell = (ms: number) => (run.jump ? JUMP_GAP_MS : ms);
    /** How many replies the relay has finished and the case file holds, before an action. */
    const mark = () => ({ heard: now().linesHeard, filed: replies(now().snapshot) });
    const answered = (since: ReturnType<typeof mark>, count: number) =>
      now().linesHeard >= since.heard + count && replies(now().snapshot) >= since.filed + count;
    /** Waits for replies to finish, lets them play for a beat, then quiets the deck without a rollback. */
    const settle = async (since: ReturnType<typeof mark>, count: number, ready: () => boolean, ms: number) => {
      await until(() => answered(since, count) && ready());
      await pause(dwell(ms));
      now().hush();
    };

    const plays: Record<Exclude<BeatId, 'standby'>, () => Promise<void>> = {
      harbour: async () => {
        let since = mark();
        now().pickUp('simulator');
        await settle(since, 1, () => true, 1600);
        since = mark();
        now().say(DEMO_LINES.maren);
        await settle(since, 1, () => unlocked(now().snapshot, 'logbook_gap', 'manifest_weight'), 2400);
      },
      lighthouse: async () => {
        let since = mark();
        now().sayOn('1', DEMO_LINES.cable);
        await settle(since, 2, () => unlocked(now().snapshot, 'french_cable') && now().language === 'fr-FR', 2800);
        since = mark();
        now().say(DEMO_LINES.tape);
        await settle(since, 1, () => unlocked(now().snapshot, 'tape4_erasure'), 2800);
      },
      rebuttal: async () => {
        let since = mark();
        now().dial('2');
        // A jump cuts as soon as the whole alibi has arrived. The full replay lets it be heard to that point.
        await until(() => answered(since, 1));
        if (!run.jump) await until(() => now().heardMs() >= VIKTOR_CUT_MS);
        // The cut is placed by word count, not by the timer, so a throttled tab still hears the hour.
        now().cutAt(VIKTOR_CUT_MS);
        await until(() => unlocked(now().snapshot, 'viktor_alibi')
          && (now().snapshot?.transcripts.some((turn) => turn.cut) ?? false));
        await pause(dwell(1200));
        since = mark();
        now().say(DEMO_LINES.bluff);
        // One exhibit is not enough. His rebuttal is left playing, to be talked over.
        await until(() => answered(since, 1) && now().snapshot?.state.crossExam.status === 'rebuttal');
      },
      confession: async () => {
        // Barge in over the rebuttal with both exhibits: the climax of the case.
        if (run.jump) now().cutAt(REBUTTAL_CUT_MS);
        // The next line interrupts whatever is still being voiced.
        else await until(() => now().heardMs() >= REBUTTAL_CUT_MS);
        const since = mark();
        now().say(DEMO_LINES.crossExam);
        await until(() => answered(since, 1) && now().snapshot?.state.crossExam.status === 'broken'
          && unlocked(now().snapshot, 'vault_suffix'));
        // The confession is the climax: the full replay lets it be heard to the reel digits.
        if (!run.jump) await until(() => !now().speaking, 30_000);
        await pause(dwell(1600));
        now().hush();
      },
      safe: async () => {
        let since = mark();
        now().dial('3');
        await settle(since, 1, () => now().snapshot?.state.activeExtension === '3', 1400);
        since = mark();
        for (const digit of DEMO_LINES.pin) {
          now().dial(digit);
          await pause(dwell(320));
        }
        await until(() => now().snapshot?.state.caseSolved === true && unlocked(now().snapshot, 'blackbox_tape4'));
        if (run.jump) await settle(since, 1, () => true, 0);
        // The full replay leaves the verdict playing, and calls the case solved once the page does.
        else await until(() => shown.current?.state.caseSolved === true, 30_000);
      },
    };

    (async () => {
      const ready = () => now().online && now().snapshot !== null && now().phase === 'idle';
      if (run.jump) {
        setStatus('seeking');
        setBeat('standby');
        const fresh = demoSessionId();
        now().newCase(fresh);
        await until(() => now().sessionId === fresh && ready());
      } else {
        await until(ready);
        setStatus('running');
      }
      const stop = BEATS.findIndex((item) => item.id === run.target);
      for (const item of BEATS.slice(1, stop + 1)) {
        setBeat(item.id);
        await plays[item.id as Exclude<BeatId, 'standby'>]();
      }
      setBeat(run.target);
      setStatus(run.jump ? 'arrived' : 'solved');
      if (run.jump) arrive.current?.(BEATS[stop]);
    })().catch((error: Error) => {
      if (!cancelled && error.message === 'stalled') setStatus('stalled');
    });
    return () => {
      cancelled = true;
    };
  }, [run]);

  const jump = useCallback((target: BeatId) => {
    setRun((current) => ({ target, jump: true, take: (current?.take ?? 0) + 1 }));
  }, []);

  return { beat, status, jump };
}
