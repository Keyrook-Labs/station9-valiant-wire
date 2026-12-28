import { useEffect, useRef, useState } from 'react';
import type { DtmfKey, Snapshot } from './types';
import type { Station } from './useStation';

/** `?demo=1` runs the guided replay. Any other query leaves the console exactly as it ships. */
export function isDemo(search: string): boolean {
  return new URLSearchParams(search).get('demo') === '1';
}

export const DEMO_STEPS = [
  { label: 'Maren', detail: 'Ext 0: radar blackout and Bergen manifest' },
  { label: 'Moreau FR', detail: 'Ext 1: speak French, en-US to fr-FR' },
  { label: 'Viktor CUT IN', detail: 'Ext 2: cut in mid-sentence, rollback, confront' },
  { label: 'Vault 7419', detail: 'Ext 3: dial 7-4-1-9 on the keypad' },
] as const;

/** Every line matches a branch of the server's story engine, so the mock provider plays it out exactly. */
export const DEMO_LINES = {
  maren: 'What happened during the radar blackout, and what does the Bergen manifest say about the cargo?',
  cable: 'Bonjour, lisez le câble des garde-côtes, s\'il vous plaît.',
  tape: 'Et la bande quatre ? Qui l\'a effacée, et à quelle heure ?',
  confront: 'You are lying. Tape 4 was wiped at 21:22 from your terminal.',
  pin: ['7', '4', '1', '9'] as DtmfKey[],
};

/** How far into Viktor's alibi the replay cuts in: just after "I was at Pier Two". */
export const VIKTOR_CUT_MS = 4400;

export type DemoStatus = 'waiting' | 'running' | 'solved' | 'stalled';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

function replies(snapshot: Snapshot | null): number {
  return snapshot?.transcripts.filter((turn) => turn.role === 'assistant').length ?? 0;
}

function unlocked(snapshot: Snapshot | null, ...ids: string[]): boolean {
  return ids.every((id) => snapshot?.state.unlockedClues.includes(id));
}

/** Drives a full playthrough over the real /ws/relay simulator, the same frames a click would send. */
export function useDemo(station: Station, enabled: boolean): { step: number; status: DemoStatus } {
  const ref = useRef(station);
  ref.current = station;
  const [step, setStep] = useState(-1);
  const [status, setStatus] = useState<DemoStatus>('waiting');

  useEffect(() => {
    if (!enabled) return;
    let cancelled = false;
    const now = () => ref.current;
    const until = async (ready: () => boolean, ms = 20_000) => {
      const deadline = Date.now() + ms;
      while (!ready()) {
        if (cancelled) throw new Error('cancelled');
        if (Date.now() > deadline) throw new Error('stalled');
        await sleep(80);
      }
    };
    const pause = async (ms: number) => {
      await sleep(ms);
      if (cancelled) throw new Error('cancelled');
    };
    /** Waits for the next saved reply, lets it play for a beat, then quiets the deck without a rollback. */
    const reply = async (after: number, ready: () => boolean = () => true, dwell = 2400) => {
      await until(() => replies(now().snapshot) > after && ready());
      await pause(dwell);
      now().hush();
    };

    (async () => {
      await until(() => now().online && now().snapshot !== null && now().phase === 'idle');
      setStatus('running');

      setStep(0);
      now().pickUp('simulator');
      await reply(0, undefined, 1600);
      let seen = replies(now().snapshot);
      now().say(DEMO_LINES.maren);
      await reply(seen, () => unlocked(now().snapshot, 'logbook_gap', 'manifest_weight'));

      setStep(1);
      seen = replies(now().snapshot);
      now().sayOn('1', DEMO_LINES.cable);
      await reply(seen + 1, () => unlocked(now().snapshot, 'french_cable') && now().language === 'fr-FR', 2800);
      seen = replies(now().snapshot);
      now().say(DEMO_LINES.tape);
      await reply(seen, () => unlocked(now().snapshot, 'tape4_erasure'), 2800);

      setStep(2);
      seen = replies(now().snapshot);
      now().dial('2');
      await until(() => replies(now().snapshot) > seen && now().speaking);
      await until(() => now().heardMs() >= VIKTOR_CUT_MS);
      now().interrupt();
      await until(() => unlocked(now().snapshot, 'viktor_alibi', 'vault_suffix')
        && (now().snapshot?.transcripts.some((turn) => turn.interrupted_tail) ?? false));
      await pause(1600);
      seen = replies(now().snapshot);
      now().say(DEMO_LINES.confront);
      await reply(seen, undefined, 2800);

      setStep(3);
      seen = replies(now().snapshot);
      now().dial('3');
      await reply(seen, () => now().snapshot?.state.activeExtension === '3', 1400);
      for (const digit of DEMO_LINES.pin) {
        now().dial(digit);
        await pause(320);
      }
      await until(() => now().snapshot?.state.caseSolved === true && unlocked(now().snapshot, 'blackbox_tape4'));
      setStep(DEMO_STEPS.length);
      setStatus('solved');
    })().catch((error: Error) => {
      if (!cancelled && error.message === 'stalled') setStatus('stalled');
    });
    return () => {
      cancelled = true;
    };
  }, [enabled]);

  return { step, status };
}
