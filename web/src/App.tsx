import { useCallback, useEffect, useReducer, useState } from 'react';
import { BeatStepper } from './components/BeatStepper';
import { CaseDossier } from './components/CaseDossier';
import { CrossExamPanel } from './components/CrossExamPanel';
import { EvidenceBoard } from './components/EvidenceBoard';
import { InterceptTranscript, type Recall } from './components/InterceptTranscript';
import { NauticalChart } from './components/NauticalChart';
import { KEYCARD_ID, OperatorKeycard } from './components/OperatorKeycard';
import { PinBadge } from './components/PinBadge';
import { OutboundModal, ProtocolDrawer } from './components/ProtocolDrawer';
import { SwitchboardPanel } from './components/SwitchboardPanel';
import { beatsReached, isDemo, useDemo, type Beat, type BeatId } from './demo';
import { NO_INVESTIGATION, investigate } from './investigation';
import { recallTurn } from './provenance';
import { releaseAfterClick, routeShortcut } from './shortcuts';
import { useStation, type Station } from './useStation';

const DEMO = isDemo(location.search);

function Header({ station, rehearsal, onInspect, onOutbound, inspecting, keycard, onKeycard }: {
  station: Station; rehearsal: boolean; onInspect: () => void; onOutbound: () => void; inspecting: boolean;
  keycard: boolean; onKeycard: () => void;
}) {
  const { health, phase, online, snapshot } = station;
  const [confirming, setConfirming] = useState(false);
  const status = phase === 'ringing' ? 'Ringing' : phase === 'connected' || snapshot?.active ? 'On call'
    : online ? 'Standby' : 'Offline';

  useEffect(() => {
    if (!confirming) return;
    const timer = setTimeout(() => setConfirming(false), 4000);
    return () => clearTimeout(timer);
  }, [confirming]);

  return (
    <header className={`station-header${station.pin || station.watch !== 'off' ? ' pinned' : ''}`}>
      <h1>Station 9: Valiant Wire <span>North Sea naval radio switchboard · Nov 1987</span></h1>
      <span className="status" role="status">
        <i className={`led ${status === 'On call' ? 'on' : status === 'Ringing' ? 'ringing' : status === 'Offline' ? 'off' : 'ready'}`} />
        {status}
      </span>
      <span className="badge">Call #{snapshot?.state.callCount ?? 0}</span>
      {station.pin || station.watch !== 'off' ? <PinBadge station={station} /> : (
        <span className="line-id">
          {health?.phoneNumber ? <span className="mono">{health.phoneNumber}</span> : 'Browser simulator'}
          {health?.voiceSdkConfigured ? ' · Twilio Voice SDK ready' : ''}
          {health?.phoneNumber && health.liveView && (
            <button type="button" className="watch-call" onClick={() => station.watchCalls()}
              title="Follow your phone call here as you make it. Real phone calls only, masked and read-only.">
              Watch call
            </button>
          )}
        </span>
      )}
      <nav>
        <button
          type="button"
          aria-pressed={station.voicePreview}
          title="Browser OS speech preview (off by default — real Twilio calls stream Neural2 voices)"
          onClick={station.toggleVoicePreview}
        >
          {station.voicePreview ? 'OS Voice: On' : 'OS Voice: Off'}
        </button>
        <a className="nav-link" href={rehearsal ? './' : '?demo=1'}
          title={rehearsal ? 'Leave the rehearsal and return to your own case' : 'Watch a full guided playthrough on a fresh case'}>
          {rehearsal ? 'Exit Replay' : 'Guided Replay'}
        </a>
        <button type="button" onClick={onInspect} aria-expanded={inspecting}>Protocol Inspector</button>
        {health?.outboundEnabled && <button type="button" onClick={onOutbound}>Outbound Call</button>}
        <button
          type="button"
          className={confirming ? 'danger' : ''}
          disabled={phase !== 'idle' || station.pin !== null}
          onClick={() => {
            if (!confirming) return setConfirming(true);
            setConfirming(false);
            void station.reset();
          }}
        >
          {confirming ? 'Erase case?' : 'Reset Case'}
        </button>
      </nav>
      {/* Outside the nav so a phone can seat it on the title row. */}
      <button type="button" className="keycap" onClick={onKeycard} aria-label="Operator keycard"
        aria-expanded={keycard} aria-controls={keycard ? KEYCARD_ID : undefined} aria-keyshortcuts="?"
        title="Operator keycard: keyboard shortcuts (press ?)">
        ?
      </button>
    </header>
  );
}

export default function App() {
  const station = useStation({ demo: DEMO });
  const [panel, setPanel] = useState<'none' | 'protocol' | 'outbound' | 'dossier'>('none');
  const [keycard, setKeycard] = useState(false);
  const [investigation, dispatch] = useReducer(investigate, NO_INVESTIGATION);
  // True once the console is showing a throwaway case, whether from ?demo=1 or a beat jump.
  const [rehearsal, setRehearsal] = useState(DEMO);
  const land = useCallback((beat: Beat) => {
    if (beat.focus) dispatch({ type: 'focus', clue: beat.focus, compare: beat.compare });
  }, []);
  const demo = useDemo(station, DEMO, land);
  const { snapshot } = station;
  const jump = (beat: BeatId) => {
    setRehearsal(true);
    dispatch({ type: 'close' });
    demo.jump(beat);
  };

  const turns = snapshot?.transcripts ?? [];
  const clues = snapshot?.clues ?? [];
  const fresh = station.phase === 'idle' && !snapshot?.active && !snapshot?.state.unlockedClues.length;
  const picked = clues.find((clue) => clue.unlocked && clue.id === investigation.clue);
  const revealed = picked && snapshot && recallTurn(picked, snapshot);
  // Exhibits carry the clue's ledger number.
  const recall: Recall | null = revealed ? {
    turnId: revealed.id, take: investigation.take, label: `EXHIBIT ${String(clues.indexOf(picked) + 1).padStart(2, '0')}`,
  } : null;
  const pick = useCallback((clue: string) => dispatch({ type: 'pick', clue }), []);

  useEffect(() => {
    dispatch(snapshot ? { type: 'sync', state: snapshot.state } : { type: 'close' });
  }, [snapshot]);

  const openSheet = (sheet: 'protocol' | 'outbound' | 'dossier') => {
    setKeycard(false);
    setPanel(sheet);
  };

  // Re-bound each render, so a key press always acts on the console as it is now.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      const shortcut = routeShortcut(event, {
        inCall: station.phase !== 'idle',
        extension: snapshot?.state.activeExtension ?? '0',
        canCutIn: station.canInterrupt,
        modal: panel !== 'none',
      });
      if (!shortcut) return;
      if (shortcut.type === 'dismiss') {
        if (panel !== 'none') setPanel('none');
        else if (keycard) setKeycard(false);
        else dispatch({ type: 'close' });
        return;
      }
      event.preventDefault();
      if (shortcut.type === 'patch') station.dialSequence(shortcut.digits);
      else if (shortcut.type === 'cutIn') station.interrupt();
      else if (shortcut.type === 'toggleMute') station.toggleMute();
      else setKeycard((shown) => !shown);
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  });

  return (
    <div className={`app${panel === 'dossier' ? ' printing-dossier' : ''}`} onClick={releaseAfterClick}>
      <Header
        station={station}
        rehearsal={rehearsal}
        inspecting={panel === 'protocol'}
        onInspect={() => openSheet('protocol')}
        onOutbound={() => openSheet('outbound')}
        keycard={keycard}
        onKeycard={() => setKeycard((shown) => !shown)}
      />
      {station.notice && (
        <div className="notice" role="alert">
          <span>{station.notice}</span>
          <button type="button" onClick={station.dismissNotice}>Dismiss</button>
        </div>
      )}
      <main>
        <SwitchboardPanel station={station} selected={picked?.id ?? null} onPick={pick} />
        <div className="records">
          <InterceptTranscript
            turns={turns}
            live={station.live}
            partialPrompt={station.partialPrompt}
            rail={(
              <>
                <BeatStepper
                  reached={beatsReached(snapshot?.state)}
                  beat={demo.beat}
                  status={demo.status}
                  fresh={fresh}
                  onJump={jump}
                />
                <CrossExamPanel
                  snapshot={snapshot}
                  canAccuse={station.phase !== 'idle' && station.transport === 'simulator' && !station.pin
                    && snapshot?.state.activeExtension === '2'}
                  speaking={station.speaking}
                  onAccuse={station.say}
                />
              </>
            )}
            focusCut={demo.status === 'solved'}
            recall={recall}
          />
          <div className="desk">
            <NauticalChart
              clues={clues}
              active={station.phase !== 'idle' || snapshot?.active === true}
              selected={picked?.id ?? null}
              take={investigation.take}
              onPick={pick}
            />
            <EvidenceBoard
              snapshot={snapshot}
              selected={picked?.id ?? null}
              onPick={pick}
              conflictOpen={investigation.conflictOpen}
              onToggleConflict={() => dispatch({ type: 'toggleConflict' })}
              onDossier={() => openSheet('dossier')}
            />
          </div>
        </div>
      </main>
      {panel === 'protocol' && <ProtocolDrawer station={station} onClose={() => setPanel('none')} />}
      {panel === 'outbound' && <OutboundModal station={station} onClose={() => setPanel('none')} />}
      {panel === 'dossier' && <CaseDossier snapshot={snapshot} onClose={() => setPanel('none')} />}
      {keycard && <OperatorKeycard muted={station.muted} onClose={() => setKeycard(false)} />}
    </div>
  );
}
