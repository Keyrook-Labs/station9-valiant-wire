import { useEffect, useState } from 'react';
import { X } from 'lucide-react';
import { exportCaseBrief } from '../caseBrief';
import { DOSSIER_REFERENCE, buildDossier, dossierText, type Dossier } from '../dossier';
import type { Snapshot } from '../types';

/** Copies with the async clipboard, falling back to a selection copy where that is refused. */
async function copyText(text: string): Promise<boolean> {
  try {
    await navigator.clipboard.writeText(text);
    return true;
  } catch {
    const area = document.createElement('textarea');
    area.value = text;
    document.body.append(area);
    area.select();
    const copied = document.execCommand('copy');
    area.remove();
    return copied;
  }
}

/** The typed report itself: what is read on screen and what goes to the printer. */
export function DossierPaper({ dossier }: { dossier: Dossier }) {
  const { timeline, crossExam } = dossier;
  return (
    <article className="dossier-paper">
      <header className="dossier-head">
        <div>
          <p className="dossier-agency">ROYAL NAVY · HM COASTGUARD</p>
          <h2 id="dossier-title">INCIDENT REPORT</h2>
          <p>FILE {DOSSIER_REFERENCE} · NOVEMBER 1987</p>
          <p>SUBJECT: Disappearance of MV Valiant</p>
        </div>
        <p className={`dossier-stamp ${dossier.solved ? 'declassified' : 'open'}`}>{dossier.stamp}</p>
      </header>
      <p className="dossier-finding">{dossier.finding}</p>
      <div className="dossier-body">
        <section className="dossier-timeline">
          <h3>1. {timeline.heading}</h3>
          {timeline.times && <p className="dossier-times">{timeline.times}</p>}
          {timeline.entries.length > 0 && (
            <ol>
              {timeline.entries.map((entry) => (
                <li key={entry.at}>
                  <time>{entry.at}</time>
                  <span>{entry.event} <small>[{entry.source}]</small></span>
                </li>
              ))}
            </ol>
          )}
          <p className={timeline.verified ? 'dossier-verdict' : undefined}>{timeline.verdict}</p>
        </section>
        <section className="dossier-proofs">
          <h3>2. TAPE VAULT SAFE · DIGIT PROOFS</h3>
          <ol>
            {dossier.proofs.map((proof) => (
              <li key={proof.slot} className={proof.status}>
                <span className="dossier-digit">
                  <small>{proof.slot}</small>
                  {proof.digit ?? <i aria-label="sealed" />}
                </span>
                <div>
                  {proof.source && <p className="dossier-source">{proof.source}</p>}
                  {proof.quote && <blockquote>“{proof.quote}”</blockquote>}
                  {proof.note && <p>{proof.note}</p>}
                </div>
              </li>
            ))}
          </ol>
        </section>
        <section className={`dossier-exam${crossExam.broken ? ' broken' : ''}`}>
          <h3>3. {crossExam.heading}</h3>
          {crossExam.exhibits.length > 0 && (
            <ul>{crossExam.exhibits.map((exhibit) => <li key={exhibit}>{exhibit}</li>)}</ul>
          )}
          <p>{crossExam.summary}</p>
          {crossExam.accusation && <blockquote>“{crossExam.accusation}”</blockquote>}
          {crossExam.admission && <p className="dossier-admission">Lind: “{crossExam.admission}”</p>}
        </section>
        <section className="dossier-telemetry">
          <h3>4. CONVERSATIONRELAY TELEMETRY</h3>
          <dl>
            {dossier.telemetry.map(([label, value]) => (
              <div key={label}><dt>{label}</dt><dd>{value}</dd></div>
            ))}
          </dl>
        </section>
      </div>
      <footer>{dossier.compiled}</footer>
    </article>
  );
}

export function CaseDossier({ snapshot, onClose }: { snapshot: Snapshot | null; onClose: () => void }) {
  const [status, setStatus] = useState('');
  const dossier = buildDossier(snapshot, Date.now());

  useEffect(() => {
    if (!status) return;
    const timer = setTimeout(() => setStatus(''), 4000);
    return () => clearTimeout(timer);
  }, [status]);

  const exportBrief = (current: Snapshot) => exportCaseBrief(current).then(
    (name) => setStatus(`Saved ${name}`),
    (error: Error) => setStatus(`Export failed. ${error.message}`),
  );

  return (
    <div className="overlay dossier-overlay" onClick={(event) => event.target === event.currentTarget && onClose()}>
      <div className="dossier" role="dialog" aria-modal="true" aria-labelledby="dossier-title">
        <div className="dossier-toolbar">
          <span className="engraved">CASE DOSSIER</span>
          <button type="button" className="key-button primary" onClick={() => window.print()}>Print A4 Dossier</button>
          <button type="button" className="key-button" disabled={!snapshot}
            title="The report as Markdown: only what the case has earned, with phone numbers and credentials masked"
            onClick={() => snapshot && void exportBrief(snapshot)}>
            Export Case Brief (.md)
          </button>
          <button type="button" className="key-button"
            onClick={() => void copyText(dossierText(buildDossier(snapshot, Date.now())))
              .then((copied) => setStatus(copied ? 'Report copied to clipboard' : 'Copy was refused by the browser'))}>
            Copy Case Report
          </button>
          <span className="dossier-status mono" role="status">{status}</span>
          <button type="button" className="icon" onClick={onClose} aria-label="Close" autoFocus><X size={18} /></button>
        </div>
        <div className="dossier-scroll">
          <DossierPaper dossier={dossier} />
        </div>
      </div>
    </div>
  );
}
