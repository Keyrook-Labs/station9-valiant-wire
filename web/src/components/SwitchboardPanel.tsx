import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { Mic, Phone, PhoneOff, VolumeX } from 'lucide-react';
import { DTMF_KEYS } from '../audio';
import { safeProofs } from '../provenance';
import type { DtmfKey, Extension, Snapshot } from '../types';
import type { Station } from '../useStation';
import { LockProofs } from './LockProofs';
import { TapeDeck } from './TapeDeck';

export const EXTENSIONS: { id: Extension; name: string; role: string; plate: string; note?: string }[] = [
  { id: '0', name: 'Maren Solberg', role: 'Night Switchboard Operator, Station 9', plate: 'MAREN' },
  { id: '1', name: 'Dr. Henri Moreau', role: 'Bilingual Maritime Radio Archivist', plate: 'MOREAU', note: 'EN/FR' },
  { id: '2', name: 'Viktor Lind', role: 'Harbor Chief Engineer', plate: 'VIKTOR' },
  { id: '3', name: 'Tape Vault', role: 'Station 9 Evidence Storage', plate: 'VAULT' },
];

export interface Lead {
  label: string;
  prompt?: string;
  digits?: DtmfKey[];
}

/** At most two leads per extension, each matching a line the story engine answers. */
export const FIELD_NOTES: Record<Extension, Lead[]> = {
  '0': [
    { label: 'Ask: radar blackout', prompt: 'What happened during the radar blackout?' },
    { label: 'Ask: Bergen manifest', prompt: 'What does the Bergen manifest say about the cargo?' },
  ],
  '1': [
    { label: 'Speak French: coastguard cable', prompt: 'Bonjour, lisez le câble des garde-côtes, s\'il vous plaît.' },
    { label: 'Ask: Tape 4 erasure', prompt: 'Back to English. Who wiped Tape 4?' },
  ],
  // Accusations go through the cross-examination panel, which offers only exhibits already heard.
  '2': [
    { label: 'Ask: Pier 2 alibi', prompt: 'Where were you that night?' },
    { label: 'Ask him to repeat', prompt: 'What was that?' },
  ],
  '3': [{ label: 'Dial 7-4-1-9 on keypad', digits: ['*', '7', '4', '1', '9'] }],
};

/** DTMF digits that patch to `target`. Leaving the vault takes star (clear), pound (transfer), then the extension. */
export function patchDigits(current: Extension, target: Extension): DtmfKey[] {
  return current === '3' && target !== '3' ? ['*', '#', target] : [target];
}

type Point = readonly [number, number];

/** A cord hanging between two sockets as a quadratic Bezier, sagging toward `floor` but never past it. */
export function cordPath(from: Point, to: Point, floor: number): { d: string; control: Point } {
  const sag = 16 + Math.abs(to[0] - from[0]) * 0.16;
  const control: Point = [(from[0] + to[0]) / 2, Math.min(Math.max(from[1], to[1]) + sag, floor)];
  return { d: `M${from[0]} ${from[1]} Q${control[0]} ${control[1]} ${to[0]} ${to[1]}`, control };
}

const BELL_LETTERS: Partial<Record<DtmfKey, string>> = {
  '2': 'ABC', '3': 'DEF', '4': 'GHI', '5': 'JKL', '6': 'MNO', '7': 'PRS', '8': 'TUV', '9': 'WXY', '0': 'OPER',
};

function Meter({ label, value, tone }: { label: string; value: number; tone: 'trust' | 'suspicion' }) {
  return (
    <div className={`meter meter-${tone}`}>
      <span>{label}</span>
      <div role="meter" aria-label={label} aria-valuemin={0} aria-valuemax={100} aria-valuenow={value}>
        <i style={{ width: `${value}%` }} />
      </div>
      <output>{value}</output>
    </div>
  );
}

function Plug({ at, toward }: { at: Point; toward: Point }) {
  const dx = toward[0] - at[0];
  const dy = toward[1] - at[1];
  const length = Math.hypot(dx, dy) || 1;
  const boot: Point = [at[0] + (dx / length) * 11, at[1] + (dy / length) * 11];
  return (
    <g>
      <line x1={at[0]} y1={at[1]} x2={boot[0]} y2={boot[1]} stroke="#2b1d12" strokeWidth="8" strokeLinecap="round" />
      <circle cx={at[0]} cy={at[1]} r="7.5" fill="url(#brass)" stroke="#5a4320" strokeWidth="0.8" />
      <circle cx={at[0]} cy={at[1]} r="3.6" fill="none" stroke="#6e5427" strokeWidth="0.9" />
      <circle cx={at[0] - 2} cy={at[1] - 2.4} r="1.4" fill="#f4e3b4" opacity="0.7" />
    </g>
  );
}

function PatchBay({ active, live, onPatch }: { active: Extension; live: boolean; onPatch: (id: Extension) => void }) {
  const bay = useRef<HTMLDivElement>(null);
  const [geometry, setGeometry] = useState<{ width: number; height: number; trunk: Point; jacks: Point[] } | null>(null);
  const [end, setEnd] = useState<Point | null>(null);
  const endRef = useRef<Point | null>(null);

  useLayoutEffect(() => {
    const element = bay.current;
    if (!element) return;
    const measure = () => {
      const box = element.getBoundingClientRect();
      const centers = [...element.querySelectorAll<HTMLElement>('[data-socket]')].map((socket): Point => {
        const rect = socket.getBoundingClientRect();
        return [rect.left - box.left + rect.width / 2, rect.top - box.top + rect.height / 2];
      });
      if (centers.length === 5) {
        setGeometry({ width: box.width, height: box.height, trunk: centers[0], jacks: centers.slice(1) });
      }
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    if (!geometry) return;
    const target = geometry.jacks[Number(active)];
    const from = endRef.current;
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    if (!from || still || (from[0] === target[0] && from[1] === target[1])) {
      endRef.current = target;
      setEnd(target);
      return;
    }
    const started = performance.now();
    let frame = 0;
    const step = (now: number) => {
      const p = Math.min(1, (now - started) / 380);
      const eased = 1 - (1 - p) ** 3;
      const point: Point = [
        from[0] + (target[0] - from[0]) * eased,
        from[1] + (target[1] - from[1]) * eased - Math.sin(Math.PI * p) * 16,
      ];
      endRef.current = point;
      setEnd(point);
      if (p < 1) frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [geometry, active]);

  const cord = geometry && end ? cordPath(geometry.trunk, end, geometry.height - 6) : null;

  return (
    <section className="patchbay" aria-label="Extension patch bay" ref={bay}>
      <div className="jack-plate trunk" aria-hidden="true">
        <i className={`jewel${live ? ' lit' : ''}`} />
        <span className="engraved">TRUNK IN</span>
        <span className="jack-sub">LINE 9</span>
        <span className="socket" data-socket />
      </div>
      {EXTENSIONS.map((item) => (
        <button
          type="button"
          key={item.id}
          className={`jack-plate${active === item.id ? ' patched' : ''}`}
          aria-pressed={active === item.id}
          aria-label={`Patch to extension ${item.id}, ${item.name}`}
          aria-keyshortcuts={item.id}
          onClick={() => onPatch(item.id)}
        >
          <i className={`jewel${active === item.id && live ? ' lit' : ''}`} />
          <span className="engraved">EXT {item.id}</span>
          <span className="jack-sub">{item.plate}{item.note ? <em>{item.note}</em> : null}</span>
          <span className="socket" data-socket />
        </button>
      ))}
      {geometry && cord && end && (
        <svg className="cord" width={geometry.width} height={geometry.height} aria-hidden="true">
          <defs>
            <radialGradient id="brass" cx="35%" cy="30%" r="80%">
              <stop offset="0" stopColor="#f2d991" />
              <stop offset="0.55" stopColor="#b98f3e" />
              <stop offset="1" stopColor="#6d4f1e" />
            </radialGradient>
            <filter id="cord-blur" x="-10%" y="-10%" width="120%" height="140%">
              <feGaussianBlur stdDeviation="1.6" />
            </filter>
          </defs>
          <path d={cord.d} transform="translate(2 5)" stroke="rgba(0,0,0,0.5)" strokeWidth="6" fill="none"
            filter="url(#cord-blur)" />
          <path d={cord.d} stroke="#3a2414" strokeWidth="6" fill="none" strokeLinecap="round" />
          <path d={cord.d} stroke="#8c5a2b" strokeWidth="4.2" fill="none" strokeDasharray="2.2 1.6" />
          <path d={cord.d} stroke="#5e3b1c" strokeWidth="4.2" fill="none" strokeDasharray="1.6 2.2"
            strokeDashoffset="1.9" opacity="0.7" />
          <path d={cord.d} transform="translate(0 -1.2)" stroke="rgba(255,226,170,0.22)" strokeWidth="0.9" fill="none" />
          <Plug at={geometry.trunk} toward={cord.control} />
          <Plug at={end} toward={cord.control} />
        </svg>
      )}
    </section>
  );
}

/** How many of the vault's four demands the case has met. */
export function clearanceMet(snapshot: Snapshot | null): number {
  return Object.values(snapshot?.clearance ?? {}).filter(Boolean).length;
}

/** Field-note leads for an extension; hides the Vault quick-dial PIN until the vault would accept it. */
export function visibleFieldNotes(extension: Extension, vaultReady: boolean): Lead[] {
  if (extension === '3' && !vaultReady) return [];
  return FIELD_NOTES[extension];
}

function FieldNotes({ extension, canTalk, inCall, vaultReady, onSay, onDial }: {
  extension: Extension; canTalk: boolean; inCall: boolean; vaultReady: boolean;
  onSay: (prompt: string) => void; onDial: (digits: DtmfKey[]) => void;
}) {
  const leads = visibleFieldNotes(extension, vaultReady);
  return (
    <p className="field-notes" aria-label={`Field notes for extension ${extension}`}>
      <span className="field-notes-label">Field notes</span>
      {leads.length === 0 ? (
        <span className="lead-locked">The vault needs the radar log, the cable and a confession</span>
      ) : leads.map((lead, index) => (
        <span key={lead.label}>
          {index > 0 && <span className="sep" aria-hidden="true">·</span>}
          <button
            type="button"
            className="lead"
            disabled={lead.digits ? !inCall : !canTalk}
            onClick={() => (lead.digits ? onDial(lead.digits) : onSay(lead.prompt!))}
          >
            {lead.label}
          </button>
        </span>
      ))}
    </p>
  );
}

function Nixie({ buffer, solved, inVault, met }: {
  buffer: string; solved: boolean; inVault: boolean; met: number;
}) {
  const shown = solved ? '7419' : buffer;
  return (
    <div className={`nixie${solved ? ' open' : ''}`}>
      <span className="engraved">VAULT CODE</span>
      <output aria-label={solved ? 'Vault open' : `Vault buffer, ${buffer.length} of 4 digits`}>
        {[0, 1, 2, 3].map((index) => (
          <span key={index} className={`tube${shown[index] ? ' lit' : ''}`}>{shown[index] ?? '8'}</span>
        ))}
      </output>
      <p className="nixie-status mono" role="status">
        {solved ? '7 4 1 9 · OPEN' : inVault ? `${buffer.length}/4 · AUTO-SUBMIT` : 'LOCKED · PATCH EXT 3'}
      </p>
      <p className="nixie-hint">
        {solved ? 'Tape 4 backup reel.' : `Clearance ${met}/4${inVault ? ' · * clears' : ''}`}
      </p>
    </div>
  );
}

export function SwitchboardPanel({ station, selected = null, onPick }: {
  station: Station;
  /** The picked clue, which rings the lock proofs it backs. */
  selected?: string | null;
  onPick?: (clue: string) => void;
}) {
  const [draft, setDraft] = useState('');
  const { snapshot, phase, transport, language } = station;
  const state = snapshot?.state;
  const extension = state?.activeExtension ?? '0';
  const character = snapshot?.characters[extension] ?? EXTENSIONS[Number(extension)];
  const inCall = phase !== 'idle';
  const canTalk = inCall && transport === 'simulator';
  const webrtcReady = station.health?.voiceSdkConfigured === true;
  const buffer = state?.vaultBuffer ?? '';
  const solved = state?.caseSolved === true;
  const proofs = safeProofs(snapshot);
  const met = clearanceMet(snapshot);
  const vaultReady = solved || met === 4;

  const submit = (event: FormEvent) => {
    event.preventDefault();
    station.say(draft);
    setDraft('');
  };

  return (
    <div className="switchboard">
      <section className="transport" aria-label="Handset">
        {inCall ? (
          <button type="button" className="key-button hangup" onClick={station.endCall}>
            <PhoneOff size={14} /> Hang Up
          </button>
        ) : (
          <>
            <button type="button" className="key-button primary" onClick={() => station.pickUp('simulator')}>
              <Phone size={14} /> Pick Up
            </button>
            {webrtcReady && (
              <button type="button" className="key-button" onClick={() => station.pickUp('webrtc')}>Via Twilio</button>
            )}
          </>
        )}
        {station.muted && (
          <button type="button" className="key-button muted-key" onClick={station.toggleMute}
            aria-label="Sound muted. Restore it" title="Console sounds are muted. Click or press M to restore them.">
            <VolumeX size={15} />
          </button>
        )}
        <button
          type="button"
          className={`key-button talk${station.listening ? ' active' : ''}`}
          disabled={!canTalk || !station.micSupported}
          title={station.micSupported ? 'Hold to speak' : 'Speech recognition is not supported in this browser'}
          onPointerDown={station.startListening}
          onPointerUp={station.stopListening}
          onPointerLeave={station.stopListening}
          onKeyDown={(event) => {
            if ((event.key === ' ' || event.key === 'Enter') && !event.repeat) station.startListening();
          }}
          onKeyUp={station.stopListening}
        >
          <Mic size={14} /> {station.listening ? 'Listening' : 'Hold to Talk'}
        </button>
        <span className="cut-in-well">
          <button
            type="button"
            className={`cut-in${station.canInterrupt ? ' armed' : ''}`}
            disabled={!station.canInterrupt}
            onClick={station.interrupt}
            aria-label="Cut in: interrupt the speaker"
            aria-keyshortcuts="I"
            title={station.canInterrupt ? 'Cuts the reply at the last word you heard (key I)'
              : 'Ready while someone is speaking'}
          >
            <i className="cut-led" aria-hidden="true" />
            CUT IN
          </button>
        </span>
      </section>
      {inCall && transport === 'webrtc' && (
        <p className="hint">Live Twilio call. Speak into your microphone; the keypad sends DTMF.</p>
      )}

      <TapeDeck mode={station.scope} take={station.take} />

      <section className="plate" aria-label="Active speaker">
        <div className="plate-head">
          <span className="engraved">EXT {extension}</span>
          <h2>{character.name}</h2>
          <p>{character.role}</p>
          <span className={`lang${language === 'fr-FR' ? ' french' : ''}`}>{language.toUpperCase()}</span>
        </div>
        {extension === '3' ? (
          <p className={`vault-terminal mono${solved ? ' open' : ''}`}>
            {solved ? 'TERMINAL 9-V · TAPE 4 RELEASED · CASE FILE SEALED'
              : `TERMINAL 9-V · ${vaultReady ? 'CLEARANCE GRANTED' : `CLEARANCE ${met}/4`} · BUFFER ${buffer.length}/4`}
          </p>
        ) : (
          <div className="meters">
            <Meter label="Trust" value={state?.trust ?? 50} tone="trust" />
            <Meter label="Suspicion" value={state?.suspicion ?? 0} tone="suspicion" />
          </div>
        )}
      </section>

      <section className="textline" aria-label="Text line">
        <form className="prompt" onSubmit={submit}>
          <input
            value={draft}
            onChange={(event) => setDraft(event.target.value)}
            maxLength={4000}
            disabled={!canTalk}
            aria-label="Your line"
            placeholder={canTalk ? (language === 'fr-FR' ? 'Écrivez votre question' : 'Type what you say') : 'Pick up the handset to talk'}
          />
          <button type="submit" className="key-button" disabled={!canTalk || !draft.trim()}>Send</button>
        </form>
        <FieldNotes extension={extension} canTalk={canTalk} inCall={inCall} vaultReady={vaultReady} onSay={station.say} onDial={station.dialSequence} />
      </section>

      <PatchBay active={extension} live={inCall} onPatch={(id) => station.dialSequence(patchDigits(extension, id))} />

      <LockProofs proofs={proofs} selected={selected} onPick={onPick} />

      <section className="dialer" aria-label="Keypad">
        <div className="keypad">
          {DTMF_KEYS.map((key) => (
            <button type="button" key={key} onClick={() => station.dial(key)} aria-label={`Key ${key}`}>
              <span>{key}</span>
              <small aria-hidden="true">{BELL_LETTERS[key] ?? '\u00a0'}</small>
            </button>
          ))}
        </div>
        <Nixie buffer={buffer} solved={solved} inVault={extension === '3'} met={met} />
      </section>
    </div>
  );
}
