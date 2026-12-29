import { useCallback, useEffect, useRef, useState } from 'react';
import {
  CHARS_PER_SECOND, CuePlayer, Speaker, armFoley, playDtmf, playFoley, setFoleyMuted, spokenPrefix, type FoleyKind,
} from './audio';
import {
  ConsoleLiveClient, RelayClient, TokenAssembler, api, connectSoftphone, getSessionId, type Softphone,
} from './relayClient';
import { FRAMES_KEPT } from './telemetry';
import type {
  ConsoleMessage, DtmfKey, Extension, Health, Language, ProtocolEvent, RelayServerFrame, Snapshot,
} from './types';

export type CallPhase = 'idle' | 'ringing' | 'connected';
export type ScopeMode = 'idle' | 'ringing' | 'speaking' | 'listening' | 'interrupted';

export interface LiveTurn {
  text: string;
  extension: Extension;
  language: Language;
}

interface Recognition {
  lang: string;
  interimResults: boolean;
  onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }>> }) => void) | null;
  onend: (() => void) | null;
  onerror: ((event: { error: string }) => void) | null;
  start: () => void;
  stop: () => void;
  abort: () => void;
}

function recognitionClass(): (new () => Recognition) | null {
  const scope = window as unknown as Record<string, unknown>;
  return (scope.SpeechRecognition ?? scope.webkitSpeechRecognition ?? null) as (new () => Recognition) | null;
}

/** How long a ring cue keeps the deck in its ringing pattern. */
export const RING_MS = 1400;
/** Margin after the estimated end of a reply, so the reels stop just after Twilio's voice does. */
export const SPEECH_TAIL_MS = 1200;
/** A stream that stops sending tokens without `last: true` is treated as dropped after this long. */
export const STREAM_STALL_MS = 6000;
/** How long a cut-in holds the deck on its rolled-back caption, matching the simulator's CUT IN. */
export const CUT_HOLD_MS = 1400;

/**
 * Deck state derived from another connection's frames on /ws/console, used for PSTN and WebRTC calls
 * whose audio never passes through this browser. Times are on the caller's clock (`performance.now()`).
 */
export interface RemoteDeck {
  /** The ring cue plays until this time. Twilio queues speech behind it, so it shows first. */
  ringUntil: number;
  /** Speech runs until this time. */
  speakUntil: number;
  /** When Twilio starts voicing the current reply, and how many characters it has been sent. */
  replyStart: number;
  replyChars: number;
  /** A cut-in shows until this time, over everything else. */
  cutUntil: number;
  /** True once any outbound relay frame has been seen on this feed. */
  live: boolean;
}

export const IDLE_DECK: RemoteDeck = { ringUntil: 0, speakUntil: 0, replyStart: 0, replyChars: 0, cutUntil: 0, live: false };

/** Advances the remote deck for one live console message received at `now`. */
export function nextRemoteDeck(deck: RemoteDeck, message: ConsoleMessage, now: number): RemoteDeck {
  if (message.type === 'rollback') return { ...deck, ringUntil: 0, speakUntil: 0, cutUntil: now + CUT_HOLD_MS };
  if (message.type === 'state') return message.snapshot.active ? deck : IDLE_DECK;
  // The server can also send a bare `resync` notice, which carries no frame.
  if (message.type !== 'protocol' || !message.event) return deck;
  const { direction, frame_type: type, payload } = message.event;
  if (direction !== 'outbound') return deck;
  if (type === 'play') {
    const ring = typeof payload.source === 'string' && /\/ring\.wav$/.test(payload.source);
    return ring ? { ...deck, ringUntil: now + RING_MS, speakUntil: 0, live: true } : { ...deck, live: true };
  }
  if (type === 'text') {
    // Tokens arrive faster than Twilio speaks them, so the reply's length sets when the voice ends.
    const fresh = deck.speakUntil <= now;
    const replyStart = fresh ? Math.max(now, deck.ringUntil) : deck.replyStart;
    const replyChars = (fresh ? 0 : deck.replyChars) + (typeof payload.token === 'string' ? payload.token.length : 0);
    const voiceEnd = Math.max(now, replyStart + (replyChars / CHARS_PER_SECOND) * 1000);
    const speakUntil = payload.last !== false ? voiceEnd + SPEECH_TAIL_MS : Math.max(voiceEnd, now + STREAM_STALL_MS);
    return { ...deck, speakUntil, replyStart, replyChars, live: true };
  }
  if (type === 'end') return { ...IDLE_DECK, live: true };
  return { ...deck, live: true };
}

/** The deck mode the remote call shows at `now`. */
export function remoteMode(deck: RemoteDeck, now: number): 'idle' | 'ringing' | 'speaking' | 'interrupted' {
  if (now < deck.cutUntil) return 'interrupted';
  if (now < deck.ringUntil) return 'ringing';
  return now < deck.speakUntil ? 'speaking' : 'idle';
}

/** Milliseconds until `remoteMode` next changes on its own, or null when nothing is pending. */
export function remoteDeadline(deck: RemoteDeck, now: number): number | null {
  const pending = [deck.cutUntil, deck.ringUntil, deck.speakUntil].filter((time) => time > now);
  return pending.length ? Math.min(...pending) - now : null;
}

/** What the console last showed, for deciding which hardware foley a new snapshot deserves. */
export interface FoleyMark {
  extension: Extension;
  turns: number;
}

/** A patch seats the brass jack; each newly printed intercept turn ticks the teleprinter. */
export function foleyFor(previous: FoleyMark | null, next: FoleyMark | null): FoleyKind[] {
  if (!previous || !next) return [];
  const kinds: FoleyKind[] = [];
  if (next.extension !== previous.extension) kinds.push('jack');
  if (next.turns > previous.turns) kinds.push('tick');
  return kinds;
}

/** A demo session is never stored, so a guided replay cannot overwrite the visitor's own case. */
export function demoSessionId(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(4));
  return `demo-${Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('')}`;
}

function mergeEvents(current: ProtocolEvent[], incoming: ProtocolEvent[]): ProtocolEvent[] {
  const byId = new Map(current.map((event) => [event.id, event]));
  for (const event of incoming) byId.set(event.id, event);
  return [...byId.values()].sort((a, b) => a.id - b.id).slice(-FRAMES_KEPT);
}

export function useStation({ demo = false }: { demo?: boolean } = {}) {
  const [sessionId, setSessionId] = useState(() => (demo ? demoSessionId() : getSessionId(localStorage)));
  /** Replies the relay has finished sending on this browser's calls, so a script can wait for each one. */
  const [linesHeard, setLinesHeard] = useState(0);
  const [health, setHealth] = useState<Health | null>(null);
  const [snapshot, setSnapshot] = useState<Snapshot | null>(null);
  const [events, setEvents] = useState<ProtocolEvent[]>([]);
  const [online, setOnline] = useState(false);
  const [phase, setPhase] = useState<CallPhase>('idle');
  const [transport, setTransport] = useState<'simulator' | 'webrtc'>('simulator');
  const [language, setLanguage] = useState<Language>('en-US');
  const [live, setLive] = useState<LiveTurn | null>(null);
  const [speaking, setSpeaking] = useState(false);
  const [canCutLast, setCanCutLast] = useState(false);
  const [listening, setListening] = useState(false);
  const [interrupted, setInterrupted] = useState(false);
  const [notice, setNotice] = useState('');
  const [operator, setOperator] = useState<'off' | 'connecting' | 'on'>('off');
  const [voicePreview, setVoicePreview] = useState(false);
  const [muted, setMuted] = useState(false);

  const relay = useRef<RelayClient | null>(null);
  const phone = useRef<Softphone | null>(null);
  const dialing = useRef(0);
  const consoleClient = useRef<ConsoleLiveClient | null>(null);
  const operatorClient = useRef<ConsoleLiveClient | null>(null);
  const followed = useRef<string | null>(null);
  const assembler = useRef(new TokenAssembler());
  const cues = useRef(new CuePlayer());
  const speaker = useRef<Speaker | null>(null);
  speaker.current ??= new Speaker(setSpeaking, () => cues.current.idle());
  const lastReply = useRef('');
  const pending = useRef<{ prompt: string; armed: boolean } | null>(null);
  const languageRef = useRef<Language>('en-US');
  const snapshotRef = useRef<Snapshot | null>(null);
  snapshotRef.current = snapshot;
  const recognition = useRef<Recognition | null>(null);
  const remoteDeck = useRef<RemoteDeck>(IDLE_DECK);
  const remoteTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const [remote, setRemote] = useState<ReturnType<typeof remoteMode>>('idle');
  const [take, setTake] = useState(0);
  /** Keypad presses still queued by a jack, a field note or a patch key. */
  const queued = useRef<number[]>([]);

  /** Re-reads the remote deck and wakes up again when its current phase lapses. */
  const refreshRemote = useCallback(function refresh() {
    const now = performance.now();
    setRemote(remoteMode(remoteDeck.current, now));
    clearTimeout(remoteTimer.current);
    const wait = remoteDeadline(remoteDeck.current, now);
    remoteTimer.current = wait === null ? undefined : setTimeout(refresh, wait + 1);
  }, []);

  const applyLanguage = useCallback((next: Language) => {
    languageRef.current = next;
    speaker.current!.setLanguage(next);
    setLanguage(next);
  }, []);

  const onConsole = useCallback((message: ConsoleMessage) => {
    const now = performance.now();
    const before = remoteDeck.current;
    remoteDeck.current = nextRemoteDeck(before, message, now);
    // A rollback on a call this browser is not carrying jolts the reels again, even mid-cut.
    if (message.type === 'rollback' && !relay.current) setTake((take) => take + 1);
    if (remoteDeck.current !== before) refreshRemote();
    if (message.type === 'state') {
      setSnapshot(message.snapshot);
      setEvents((current) => mergeEvents(current, message.snapshot.protocolEvents));
    } else if (message.type === 'protocol') {
      setEvents((current) => mergeEvents(current, [message.event]));
    } else if (message.type === 'rollback') {
      setSnapshot((current) => current && {
        ...current, state: { ...current.state, interruptionCount: message.interruptionCount },
      });
    }
  }, [refreshRemote]);

  const subscribe = useCallback((id: string) => {
    consoleClient.current?.close();
    setSnapshot(null);
    setEvents([]);
    remoteDeck.current = IDLE_DECK;
    refreshRemote();
    consoleClient.current = new ConsoleLiveClient(id, onConsole, setOnline);
  }, [onConsole, refreshRemote]);

  const silence = useCallback(() => {
    speaker.current!.stop();
    cues.current.stop();
  }, []);

  const unqueue = useCallback(() => queued.current.forEach((timer) => clearTimeout(timer)), []);

  const endCall = useCallback(() => {
    dialing.current += 1;
    unqueue();
    relay.current?.close();
    relay.current = null;
    phone.current?.hangUp();
    phone.current = null;
    recognition.current?.abort();
    assembler.current.abort();
    pending.current = null;
    lastReply.current = '';
    silence();
    setLive(null);
    setCanCutLast(false);
    setListening(false);
    setPhase('idle');
  }, [silence, unqueue]);

  useEffect(() => {
    subscribe(sessionId);
    api.health().then(setHealth).catch(() => setNotice('The station server is not reachable.'));
    return () => {
      endCall();
      consoleClient.current?.close();
      operatorClient.current?.close();
      clearTimeout(remoteTimer.current);
    };
  }, [sessionId, subscribe, endCall]);

  // Foley stays silent until a real click or key press, so loads and scripted replays never start sound.
  useEffect(() => {
    const arm = (event: Event) => {
      if (event.isTrusted) armFoley();
    };
    window.addEventListener('pointerdown', arm, { once: true, capture: true });
    window.addEventListener('keydown', arm, { once: true, capture: true });
    return () => {
      window.removeEventListener('pointerdown', arm, { capture: true });
      window.removeEventListener('keydown', arm, { capture: true });
    };
  }, []);

  const foleyMark = useRef<FoleyMark | null>(null);
  useEffect(() => {
    const next = snapshot ? { extension: snapshot.state.activeExtension, turns: snapshot.transcripts.length } : null;
    const kinds = foleyFor(foleyMark.current, next);
    foleyMark.current = next;
    if (kinds.includes('jack')) playFoley('jack');
    if (kinds.includes('tick')) playFoley('tick', 3);
  }, [snapshot]);

  useEffect(() => {
    if (!interrupted) return;
    const timer = setTimeout(() => setInterrupted(false), 1400);
    return () => clearTimeout(timer);
  }, [interrupted]);

  const sendPrompt = (prompt: string) => {
    relay.current?.send({ type: 'prompt', voicePrompt: prompt, lang: languageRef.current, last: true });
  };

  const onFrame = (frame: RelayServerFrame) => {
    const voice = speaker.current!;
    if (frame.type === 'text') {
      const { text, done } = assembler.current.push(frame);
      setPhase('connected');
      const extension = snapshotRef.current?.state.activeExtension ?? '0';
      setLive({ text, extension, language: languageRef.current });
      if (done) {
        lastReply.current = text;
        setCanCutLast(true);
        setLinesHeard((count) => count + 1);
        if (pending.current?.armed) {
          const { prompt } = pending.current;
          pending.current = null;
          voice.stop();
          sendPrompt(prompt);
          return;
        }
      } else {
        setCanCutLast(false);
      }
      voice.update(text, done);
    } else if (frame.type === 'play') {
      // A cue always precedes a new reply, so any partial text is stale.
      assembler.current.abort();
      voice.stop();
      if (pending.current && frame.source.endsWith('patch_click.wav')) pending.current.armed = true;
      cues.current.play(frame.source);
    } else if (frame.type === 'language') {
      assembler.current.abort();
      voice.stop();
      applyLanguage(frame.ttsLanguage);
    } else {
      endCall();
    }
  };
  const frameHandler = useRef(onFrame);
  frameHandler.current = onFrame;

  const pickUpSimulator = () => {
    setTransport('simulator');
    setPhase('ringing');
    applyLanguage('en-US');
    setLive(null);
    if (followed.current) {
      followed.current = null;
      subscribe(sessionId);
    }
    const client = new RelayClient(sessionId, {
      frame: (frame) => frameHandler.current(frame),
      close: (code) => {
        if (relay.current !== client) return;
        relay.current = null;
        endCall();
        if (code === 1008) setNotice('The server refused the call. This case may already be on a call in another tab.');
        else if (code !== 1000) setNotice('The line dropped. Pick up again to reconnect.');
      },
    });
    relay.current = client;
  };

  const pickUp = async (preferred: 'simulator' | 'webrtc') => {
    setNotice('');
    silence();
    if (preferred === 'simulator') return pickUpSimulator();
    const attempt = ++dialing.current;
    setTransport('webrtc');
    setPhase('ringing');
    try {
      const softphone = await connectSoftphone({
        accept: () => setPhase('connected'),
        end: (error) => {
          phone.current = null;
          setPhase('idle');
          if (error) setNotice(`Twilio call ended: ${error}`);
        },
      });
      if (attempt !== dialing.current) return softphone?.hangUp();
      if (softphone) {
        phone.current = softphone;
        return;
      }
      setNotice('Twilio Voice is not configured. Connected through the browser simulator.');
    } catch (error) {
      if (attempt !== dialing.current) return;
      setNotice(`Twilio call failed (${(error as Error).message}). Connected through the browser simulator.`);
    }
    pickUpSimulator();
  };

  /** Sends the interrupt frame for what was heard and jolts the deck. */
  const sendCut = (prefix: string, duration: number) => {
    playFoley('solenoid');
    cues.current.stop();
    assembler.current.abort();
    lastReply.current = '';
    setCanCutLast(false);
    setLive(null);
    setInterrupted(true);
    setTake((count) => count + 1);
    relay.current?.send({ type: 'interrupt', utteranceUntilInterrupt: prefix, durationUntilInterruptMs: duration });
  };

  /** Sends a ConversationRelay interrupt for the reply being heard, or cuts the last one at its midpoint. */
  const interrupt = () => {
    const voice = speaker.current!;
    if (voice.active) {
      const duration = voice.elapsedMs;
      sendCut(voice.interrupt(), duration);
    } else if (canCutLast && lastReply.current) {
      const prefix = spokenPrefix(lastReply.current, lastReply.current.length / 2);
      voice.stop();
      sendCut(prefix, Math.round((prefix.length / 15) * 1000));
    }
  };

  /** Cuts a finished reply where the voice would be at `ms`, for a beat jump that does not wait for it. */
  const cutAt = (ms: number) => {
    if (!lastReply.current) return;
    const prefix = spokenPrefix(lastReply.current, (ms / 1000) * CHARS_PER_SECOND);
    speaker.current!.stop();
    sendCut(prefix, ms);
  };

  const bargeIn = () => {
    if (speaker.current!.active) interrupt();
    else silence();
  };

  const say = (prompt: string) => {
    const text = prompt.trim();
    if (!text || !relay.current) return;
    bargeIn();
    pending.current = null;
    assembler.current.abort();
    setLive(null);
    sendPrompt(text);
  };

  /** Sends a demo line, patching to its extension first when needed. */
  const sayOn = (extension: Extension, prompt: string) => {
    if (!relay.current) return;
    if (snapshotRef.current?.state.activeExtension === extension) return say(prompt);
    silence();
    assembler.current.abort();
    setLive(null);
    pending.current = { prompt, armed: false };
    relay.current.send({ type: 'dtmf', digit: extension });
  };

  const dial = (digit: DtmfKey) => {
    playDtmf(digit);
    if (phone.current) return phone.current.sendDigits(digit);
    if (!relay.current) return;
    pending.current = null;
    const inVault = snapshotRef.current?.state.activeExtension === '3';
    // Vault digits are collected while the prompt keeps playing.
    if (!(inVault && /\d/.test(digit))) {
      bargeIn();
      assembler.current.abort();
      setLive(null);
    }
    relay.current.send({ type: 'dtmf', digit });
  };

  /** Sends DTMF digits spaced like a hand on the keypad. A new sequence replaces one still in progress. */
  const dialSequence = (digits: DtmfKey[]) => {
    unqueue();
    queued.current = digits.map((digit, index) => window.setTimeout(() => dial(digit), index * 240));
  };

  const startListening = () => {
    const Recognizer = recognitionClass();
    if (!Recognizer || !relay.current || listening) return;
    bargeIn();
    const session = new Recognizer();
    session.lang = languageRef.current;
    session.interimResults = false;
    session.onresult = (event) => sayRef.current(event.results[0][0].transcript);
    session.onerror = (event) => {
      if (event.error !== 'aborted') setNotice(`Microphone: ${event.error}. Type your line instead.`);
    };
    session.onend = () => setListening(false);
    recognition.current = session;
    setListening(true);
    session.start();
  };
  const sayRef = useRef(say);
  sayRef.current = say;
  const stopListening = () => recognition.current?.stop();

  const reset = async () => {
    setNotice('');
    try {
      const fresh = await api.reset(sessionId);
      if (followed.current) {
        followed.current = null;
        subscribe(sessionId);
      }
      setSnapshot(fresh);
      setEvents([]);
      setLive(null);
      applyLanguage('en-US');
    } catch (error) {
      setNotice((error as Error).message);
    }
  };

  /** Drops this browser's call and feeds and opens a separate case. The stored case is left as it is. */
  const newCase = useCallback((id: string) => {
    endCall();
    consoleClient.current?.close();
    operatorClient.current?.close();
    operatorClient.current = null;
    followed.current = null;
    setOperator('off');
    setNotice('');
    setSnapshot(null);
    setEvents([]);
    applyLanguage('en-US');
    setSessionId(id);
  }, [endCall, applyLanguage]);

  const callOut = async (to: string, key: string) => {
    const result = await api.outbound(to, key);
    followed.current = result.sessionId;
    subscribe(result.sessionId);
    return result;
  };

  /** Operator feed: the only way to watch Twilio calls, whose session ids are server-side hashes. */
  const followLiveCalls = (key: string) => {
    operatorClient.current?.close();
    setOperator('connecting');
    operatorClient.current = new ConsoleLiveClient('live', (message) => {
      if (message.type === 'state' && message.snapshot.active && followed.current !== message.sessionId) {
        followed.current = message.sessionId;
        subscribe(message.sessionId);
      }
    }, (up) => setOperator(up ? 'on' : 'off'), key);
  };

  const localCall = transport === 'simulator' && phase !== 'idle';
  // Calls carried elsewhere (PSTN, or WebRTC followed through the operator feed) drive the deck from frames.
  const following = !localCall && snapshot?.active === true;
  const scope: ScopeMode = interrupted ? 'interrupted' : listening ? 'listening'
    : localCall ? (phase === 'ringing' ? 'ringing' : speaking ? 'speaking' : 'listening')
    : following && remote !== 'idle' ? remote
    : phase === 'ringing' ? 'ringing'
    : following || phase === 'connected' ? 'listening' : 'idle';

  const toggleVoicePreview = () => {
    setVoicePreview((current) => {
      const next = !current;
      speaker.current?.setMuted(!next);
      return next;
    });
  };

  const toggleMute = () => {
    setMuted((current) => {
      setFoleyMuted(!current);
      return !current;
    });
  };

  return {
    sessionId, health, snapshot, events, online, phase, transport, live, speaking, listening, notice, operator,
    voicePreview, toggleVoicePreview, muted, toggleMute,
    language: phase === 'idle' ? snapshot?.state.currentLanguage ?? language : language,
    canInterrupt: transport === 'simulator' && phase !== 'idle' && (speaking || canCutLast),
    micSupported: recognitionClass() !== null,
    scope, take,
    /** Milliseconds of the current reply already voiced (or timed, with OS voice off). */
    heardMs: () => speaker.current!.elapsedMs,
    /** Stops local playback without sending an interrupt, so nothing is rolled back. */
    hush: silence,
    linesHeard,
    pickUp, endCall, say, sayOn, dial, dialSequence, interrupt, cutAt, startListening, stopListening, reset, newCase,
    callOut,
    followLiveCalls, dismissNotice: () => setNotice(''),
  };
}

export type Station = ReturnType<typeof useStation>;
