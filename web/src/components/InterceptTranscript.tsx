import { useEffect, useRef, type ReactNode } from 'react';
import type { Language, TranscriptTurn } from '../types';
import type { LiveTurn } from '../useStation';
import { EXTENSIONS } from './SwitchboardPanel';

/** Teleprinter time stamp in UTC, as Station 9 logs it. */
export function utcStamp(seconds: number): string {
  return `${new Date(seconds * 1000).toISOString().slice(11, 19)}Z`;
}

/** True while the streamed reply has not yet been persisted as a transcript row. */
export function isUnsaved(live: LiveTurn, turns: TranscriptTurn[]): boolean {
  const last = turns[turns.length - 1];
  return !last || last.role !== 'assistant' || last.text + (last.interrupted_tail ?? '') !== live.text;
}

function LanguageTag({ language }: { language: Language }) {
  return language === 'fr-FR'
    ? <span className="freq-tag" title="Frequency shift to French">FR-FR</span>
    : <span className="lang-plain">EN-US</span>;
}

function Turn({ turn, index }: { turn: TranscriptTurn; index: number }) {
  const speaker = turn.role === 'user' ? 'STATION 9 CALLER' : EXTENSIONS[Number(turn.extension)].name.toUpperCase();
  return (
    <li className={`turn ${turn.role}${turn.interrupted_tail ? ' cut' : ''}`}>
      <header>
        <span className="serial">{String(index + 1).padStart(3, '0')}</span>
        <time>{utcStamp(turn.created_at)}</time>
        <strong>{speaker}</strong>
        <span>EXT {turn.extension}</span>
        <LanguageTag language={turn.language} />
        {turn.latency_ms !== null && <span className="ttft">TTFT {turn.latency_ms} ms</span>}
      </header>
      <p lang={turn.language}>
        {turn.text}
        {turn.interrupted_tail ? (
          <>
            <del>{turn.interrupted_tail}</del>{' '}
            <span className="rolled-back" aria-label="Interrupted, tail rolled back">ROLLED BACK</span>
          </>
        ) : null}
      </p>
    </li>
  );
}

export function InterceptTranscript({ turns, live, aside, focusCut = false }: {
  turns: TranscriptTurn[];
  live: LiveTurn | null;
  /** Extra hardware shown in the panel head, such as the guided replay rail. */
  aside?: ReactNode;
  /** Centers the most recent rolled-back turn instead of following the newest line. */
  focusCut?: boolean;
}) {
  const list = useRef<HTMLDivElement>(null);
  const streaming = live && isUnsaved(live, turns) ? live : null;

  useEffect(() => {
    const element = list.current;
    if (!element) return;
    const cut = focusCut ? [...element.querySelectorAll<HTMLElement>('.turn.cut')].at(-1) : undefined;
    if (cut) {
      const offset = cut.getBoundingClientRect().top - element.getBoundingClientRect().top + element.scrollTop;
      element.scrollTop = offset - (element.clientHeight - cut.offsetHeight) / 2;
    } else element.scrollTop = element.scrollHeight;
  }, [turns, streaming?.text, focusCut]);

  return (
    <section className="transcript" aria-label="Intercept log">
      <div className="panel-head">
        <h2>Station 9 wire intercept</h2>
        {aside}
        <span className="mono">{turns.length} {turns.length === 1 ? 'entry' : 'entries'} · 1987-11 · UTC</span>
      </div>
      <div className="telex" ref={list}>
        <div className="paper">
          <p className="telex-header mono">
            ZCZC STN9 VALIANT/INTERCEPT · NORTH SEA WATCH · PRIORITY ROUTINE
          </p>
          {turns.length === 0 && !streaming && (
            <p className="empty">No traffic on this line yet. Pick up the handset to open the Valiant file.</p>
          )}
          <ol>
            {turns.map((turn, index) => <Turn key={turn.id} turn={turn} index={index} />)}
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
