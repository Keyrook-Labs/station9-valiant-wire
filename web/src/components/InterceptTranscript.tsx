import { useEffect, useRef, useState, type ReactNode } from 'react';
import type { Language, TranscriptTurn } from '../types';
import type { LiveTurn } from '../useStation';
import { EXTENSIONS } from './SwitchboardPanel';

/** How long the brass ink stays on a recalled entry. Matches the `brass-ink` animation. */
export const RECALL_MS = 2600;

/** An entry to bring into view and ink, such as the one that revealed a picked clue. */
export interface Recall {
  turnId: number;
  /** Changes on every pick, so the same entry can be recalled twice. */
  take: number;
  label: string;
}

/** Teleprinter time stamp in UTC, as Station 9 logs it. */
export function utcStamp(seconds: number): string {
  return `${new Date(seconds * 1000).toISOString().slice(11, 19)}Z`;
}

/** True while the streamed reply has not yet been persisted as a transcript row. */
export function isUnsaved(live: LiveTurn, turns: TranscriptTurn[]): boolean {
  const last = turns[turns.length - 1];
  if (!last || last.role !== 'assistant') return true;
  return last.cut ? !live.text.startsWith(last.text) : last.text !== live.text;
}

/** Scroll position that centers `entry` in `box`, or tops it when it is taller than the box. */
function centeredTop(box: HTMLElement, entry: HTMLElement): number {
  const offset = entry.getBoundingClientRect().top - box.getBoundingClientRect().top + box.scrollTop;
  return offset - Math.max(0, box.clientHeight - entry.offsetHeight) / 2;
}

function LanguageTag({ language }: { language: Language }) {
  return language === 'fr-FR'
    ? <span className="freq-tag" title="Frequency shift to French">FR-FR</span>
    : <span className="lang-plain">EN-US</span>;
}

/** A censor's black bar over the words the caller never heard. The words are not on this page. */
function Censored({ chars }: { chars: number }) {
  return (
    <span className="censored" role="img" aria-label="Unheard words withheld"
      style={{ width: `${Math.min(34, Math.max(4, chars / 2))}ch` }} />
  );
}

function Turn({ turn, index, recall }: { turn: TranscriptTurn; index: number; recall: Recall | null }) {
  const speaker = turn.role === 'user' ? 'STATION 9 CALLER' : EXTENSIONS[Number(turn.extension)].name.toUpperCase();
  // A barge-in that landed after the last word cut nothing worth marking.
  const rolled = turn.cut && turn.unheard_chars > 0;
  const marks = `${rolled ? ' cut' : ''}${turn.printing ? ' streaming' : ''}${recall ? ' recalled' : ''}`;
  return (
    <li className={`turn ${turn.role}${marks}`} data-turn={turn.id}>
      {recall && <i key={recall.take} className="brass-ink" aria-hidden="true" />}
      <header>
        <span className="serial">{String(index + 1).padStart(3, '0')}</span>
        <time>{utcStamp(turn.created_at)}</time>
        <strong>{speaker}</strong>
        <span>EXT {turn.extension}</span>
        <LanguageTag language={turn.language} />
        {recall && <span className="exhibit">{recall.label}</span>}
        {turn.latency_ms !== null && <span className="ttft">TTFT {turn.latency_ms} ms</span>}
      </header>
      <p lang={turn.language}>
        {turn.text}
        {rolled ? (
          <>
            <Censored chars={turn.unheard_chars} />{' '}
            <span className="rolled-back" aria-label="Interrupted, tail rolled back">ROLLED BACK</span>
          </>
        ) : null}
      </p>
    </li>
  );
}

export function InterceptTranscript({ turns, live, partialPrompt, rail, focusCut = false, recall = null }: {
  turns: TranscriptTurn[];
  live: LiveTurn | null;
  partialPrompt?: string;
  /** Extra hardware mounted under the panel head, such as the beat stepper. */
  rail?: ReactNode;
  /** Centers the most recent rolled-back turn instead of following the newest line. */
  focusCut?: boolean;
  recall?: Recall | null;
}) {
  const list = useRef<HTMLDivElement>(null);
  const streaming = live && isUnsaved(live, turns) ? live : null;
  // Follow the wire when its text changes, not on every status refresh, so a recalled entry stays put.
  const wire = turns.map((turn) => `${turn.id}:${turn.text.length}`).join();
  const [inked, setInked] = useState<Recall | null>(null);
  const holding = useRef(false);

  useEffect(() => {
    const element = list.current;
    if (!element || holding.current) return;
    const cut = focusCut ? [...element.querySelectorAll<HTMLElement>('.turn.cut')].at(-1) : undefined;
    element.scrollTop = cut ? centeredTop(element, cut) : element.scrollHeight;
  }, [wire, streaming?.text, focusCut]);

  useEffect(() => {
    const element = list.current;
    const entry = recall && element?.querySelector<HTMLElement>(`[data-turn="${recall.turnId}"]`);
    if (!element || !entry) {
      setInked(null);
      return;
    }
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    element.scrollTo({ top: centeredTop(element, entry), behavior: still ? 'auto' : 'smooth' });
    setInked(recall);
    holding.current = true;
    const timer = setTimeout(() => {
      holding.current = false;
      setInked(null);
    }, RECALL_MS);
    return () => {
      clearTimeout(timer);
      holding.current = false;
    };
  }, [recall?.turnId, recall?.take]);

  return (
    <section className="transcript" aria-label="Intercept log">
      <div className="panel-head">
        <h2>Station 9 wire intercept</h2>
        <span className="mono">{turns.length} {turns.length === 1 ? 'entry' : 'entries'} · 1987-11 · UTC</span>
      </div>
      {rail}
      <p className="wire-partial" title={partialPrompt || undefined} aria-hidden={!partialPrompt}>
        {partialPrompt && `Caller on wire… "${partialPrompt}"`}
      </p>
      <div className="telex" ref={list}>
        <div className="paper">
          <p className="telex-header mono">
            ZCZC STN9 VALIANT/INTERCEPT · NORTH SEA WATCH · PRIORITY ROUTINE
          </p>
          {turns.length === 0 && !streaming && (
            <>
              <p className="empty">No traffic on this line yet. Pick up the handset to open the Valiant file.</p>
              <dl className="telex-watch mono" aria-label="Station 9 watch extensions">
                <div><dt>EXT 0 · MAREN</dt><dd>Night switchboard operator · radar blackout log &amp; Bergen manifest</dd></div>
                <div><dt>EXT 1 · MOREAU</dt><dd>Harbour master (EN / FR bilingual) · unlisted cargo crate &amp; cable</dd></div>
                <div><dt>EXT 2 · VIKTOR</dt><dd>Lighthouse watchkeeper · beacon log &amp; Tape 4 backup reel</dd></div>
                <div><dt>EXT 3 · VAULT</dt><dd>4-digit DTMF clearance lock · patch cord after 4/4 proofs</dd></div>
              </dl>
            </>
          )}
          <ol>
            {turns.map((turn, index) => (
              <Turn key={turn.id} turn={turn} index={index} recall={inked?.turnId === turn.id ? inked : null} />
            ))}
            {streaming && (
              <li className="turn assistant streaming">
                <header>
                  <span className="serial">···</span>
                  <time>RX</time>
                  <strong>{EXTENSIONS[Number(streaming.extension)].name.toUpperCase()}</strong>
                  <span>EXT {streaming.extension}</span>
                  <LanguageTag language={streaming.language} />
                  <span>receiving</span>
                </header>
                <p lang={streaming.language}>{streaming.text}</p>
              </li>
            )}
          </ol>
        </div>
      </div>
    </section>
  );
}
