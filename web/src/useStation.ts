import { useCallback, useEffect, useRef, useState } from 'react';
import {
  CHARS_PER_SECOND, CuePlayer, Speaker, armFoley, playDtmf, playFoley, setFoleyMuted, spokenPrefix, type FoleyKind,
} from './audio';
import {
  ConsoleLiveClient, RelayClient, TokenAssembler, api, connectSoftphone, getSessionId, type Softphone,
} from './relayClient';
import { asHeard, newestLine, type Voicing } from './heard';
import { forgetEnded, linkedSession, nextCall, release, shouldAttach, type Pin } from './livePin';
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
  onresult: ((event: { results: ArrayLike<ArrayLike<{ transcript: string }> & { isFinal: boolean }> }) => void) | null;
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
/** How often the page catches up with the voice while a reply is being spoken. */
export const PRINT_MS = 120;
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
  const [partialPrompt, setPartialPrompt] = useState('');
  const [speaking, setSpeaking] = useState(false);
  const [listening, setListening] = useState(false);
  const [interrupted, setInterrupted] = useState(false);
  const [notice, setNotice] = useState('');
  /** The live feed of phone calls: whether this console is watching it. */
  const [watch, setWatch] = useState<'off' | 'connecting' | 'on'>('off');
  /** Phone calls on the line now, as the live feed reports them. */
  const [liveCalls, setLiveCalls] = useState<string[]>([]);
  const [pin, setPin] = useState<Pin | null>(() => {
    const linked = demo ? null : linkedSession(location.search);
    return linked ? { id: linked, source: 'link' } : null;
  });
  const [voicePreview, setVoicePreview] = useState(false);
  const [muted, setMuted] = useState(false);

  const relay = useRef<RelayClient | null>(null);
  const phone = useRef<Softphone | null>(null);
  const dialing = useRef(0);
  const consoleClient = useRef<ConsoleLiveClient | null>(null);
  const watchClient = useRef<ConsoleLiveClient | null>(null);
  const pinRef = useRef(pin);
  pinRef.current = pin;
  const phaseRef = useRef(phase);
  phaseRef.current = phase;
  /** Calls the viewer let go of: the watch does not take the console back to them. */
  const released = useRef(new Set<string>());
  const liveCallsRef = useRef<string[]>([]);
  liveCallsRef.current = liveCalls;
  const assembler = useRef(new TokenAssembler());
  const cues = useRef(new CuePlayer());
  const speaker = useRef<Speaker | null>(null);
  speaker.current ??= new Speaker(setSpeaking, () => cues.current.idle());
  /** Where the transcript stood when the reply now being voiced began. */
  const replyAfter = useRef(0);
  /** What was heard of a cut line, held until the server's trimmed line arrives. */
  const [held, setHeld] = useState<Voicing | null>(null);
  const [, setPrinted] = useState(0);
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
    if (message.type === 'rollback' && message.rollback) {
      const rewritten = message.rollback.frames;
      setEvents((current) => mergeEvents(current, rewritten));
    }
    if (message.type === 'state') {
      if (!message.snapshot.active) setPartialPrompt('');
      setSnapshot(message.snapshot);
      setEvents((current) => mergeEvents(current, message.snapshot.protocolEvents));
    } else if (message.type === 'protocol') {
      setEvents((current) => mergeEvents(current, [message.event]));
    } else if (message.type === 'partial') {
      setPartialPrompt(message.text);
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
    setHeld(null);
    setPartialPrompt('');
    remoteDeck.current = IDLE_DECK;
    refreshRemote();
    consoleClient.current = new ConsoleLiveClient(id, onConsole, (up) => {
      setOnline(up);
      if (!up) setPartialPrompt('');
    }, undefined,
      () => setNotice('That call is no longer available. Unpin to return to your own case.'));
  }, [onConsole, refreshRemote]);

  /** Shows one call and holds the console on it until the viewer lets go. */
  const pinTo = useCallback((next: Pin) => {
    pinRef.current = next;
    setPin(next);
    subscribe(next.id);
  }, [subscribe]);

  const clearPin = useCallback(() => {
    if (!pinRef.current) return false;
    release(released.current, pinRef.current, liveCallsRef.current);
    pinRef.current = null;
    setPin(null);
    // A shared link pins this page load only, so letting go of it also takes it out of the address bar.
    if (linkedSession(location.search)) history.replaceState(null, '', location.pathname);
    return true;
  }, []);

  const silence = useCallback(() => {
    speaker.current!.stop();
    cues.current.stop();
  }, []);

  const unqueue = useCallback(() => queued.current.forEach((timer) => clearTimeout(timer)), []);

  const endCall = useCallback(() => {
    dialing.current += 1;
    unqueue();
    // Hanging up mid-sentence leaves the rest of the line unheard, as a barge-in does.
    const voice = speaker.current!;
    const voicing = voice.voicing;
    if (relay.current && voicing) {
      const duration = voice.elapsedMs;
      const prefix = voice.interrupt();
      setHeld({ text: voicing.text, heard: prefix.length, after: replyAfter.current });
      relay.current.send({ type: 'interrupt', utteranceUntilInterrupt: prefix, durationUntilInterruptMs: duration });
    }
    relay.current?.close();
    relay.current = null;
    phone.current?.hangUp();
    phone.current = null;
    const mic = recognition.current;
    recognition.current = null;
    mic?.abort();
    assembler.current.abort();
    pending.current = null;
    lastReply.current = '';
    silence();
    setLive(null);
    setPartialPrompt('');
    setListening(false);
    setPhase('idle');
  }, [silence, unqueue]);

  useEffect(() => {
    subscribe(pinRef.current?.id ?? sessionId);
    api.health().then(setHealth).catch(() => setNotice('The station server is not reachable.'));
    return () => {
      endCall();
      consoleClient.current?.close();
      watchClient.current?.close();
      clearTimeout(remoteTimer.current);
    };
  }, [sessionId, subscribe, endCall]);

  // Closing or leaving the page mid-sentence is a hang-up too.
  useEffect(() => {
    window.addEventListener('pagehide', endCall);
    return () => window.removeEventListener('pagehide', endCall);
  }, [endCall]);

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
    if (!speaking) return;
    const timer = setInterval(() => setPrinted((count) => count + 1), PRINT_MS);
    return () => clearInterval(timer);
  }, [speaking]);

  useEffect(() => {
    if (!interrupted) return;
    const timer = setTimeout(() => setInterrupted(false), 1400);
    return () => clearTimeout(timer);
  }, [interrupted]);

  const sendPrompt = (prompt: string, last = true) => {
    if (last) setPartialPrompt('');
    relay.current?.send({ type: 'prompt', voicePrompt: prompt, lang: languageRef.current, last });
  };

  const onFrame = (frame: RelayServerFrame) => {
    const voice = speaker.current!;
    if (frame.type === 'text') {
      const { text, done } = assembler.current.push(frame);
      // The first token of a reply.
      if (text === frame.token) {
        replyAfter.current = newestLine(snapshotRef.current);
        setHeld(null);
      }
      setPhase('connected');
      const extension = snapshotRef.current?.state.activeExtension ?? '0';
      setLive({ text, extension, language: languageRef.current });
      if (done) {
        lastReply.current = text;
        setLinesHeard((count) => count + 1);
        if (pending.current?.armed) {
          const { prompt } = pending.current;
          pending.current = null;
          voice.stop();
          sendPrompt(prompt);
          return;
        }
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

  /** Back to this browser's own case, leaving whatever call was pinned. */
  const toOwnCase = () => {
    if (clearPin()) subscribe(sessionId);
  };

  const pickUpSimulator = () => {
    setTransport('simulator');
    setPhase('ringing');
    phaseRef.current = 'ringing';
    applyLanguage('en-US');
    setLive(null);
    toOwnCase();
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
    toOwnCase();
    setTransport('webrtc');
    setPhase('ringing');
    phaseRef.current = 'ringing';
    try {
      const softphone = await connectSoftphone({
        accept: () => setPhase('connected'),
        end: (error) => {
          phone.current = null;
          setPhase('idle');
          setPartialPrompt('');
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
  const sendCut = (line: string, prefix: string, duration: number) => {
    setHeld({ text: line, heard: prefix.length, after: replyAfter.current });
    playFoley('solenoid');
    cues.current.stop();
    assembler.current.abort();
    lastReply.current = '';
    setLive(null);
    setPartialPrompt('');
    setInterrupted(true);
    setTake((count) => count + 1);
    relay.current?.send({ type: 'interrupt', utteranceUntilInterrupt: prefix, durationUntilInterruptMs: duration });
  };

  /** Sends a ConversationRelay interrupt for the reply being voiced. A line heard to the end cannot be cut. */
  const interrupt = () => {
    const voice = speaker.current!;
    const voicing = voice.voicing;
    if (!voicing) return;
    const duration = voice.elapsedMs;
    sendCut(voicing.text, voice.interrupt(), duration);
  };

  /** Cuts the last reply where the voice would be at `ms`, for a script that places its cut by word. */
  const cutAt = (ms: number) => {
    if (!lastReply.current) return;
    const prefix = spokenPrefix(lastReply.current, (ms / 1000) * CHARS_PER_SECOND);
    speaker.current!.stop();
    sendCut(lastReply.current, prefix, ms);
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
    setPartialPrompt('');
    relay.current.send({ type: 'dtmf', digit: extension });
  };

  const dial = (digit: DtmfKey) => {
    playDtmf(digit);
    setPartialPrompt('');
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

  const simulateGlitch = () => {
    if (!relay.current || transport !== 'simulator') return;
    bargeIn();
    assembler.current.abort();
    setLive(null);
    relay.current.send({ type: 'error', code: 64101, description: 'Simulated North Sea trunk static' });
  };

  const simulateSilenceNudge = () => {
    relay.current?.send({ type: 'info', event: 'silence_timeout' });
  };

  const simulatePartialCaption = () => {
    if (!relay.current || transport !== 'simulator') return;
    sendPrompt('Calling from +47 412 55 0198 / ops@valiant.example — check Tape Four erasure at 21:22', false);
  };

  const startListening = () => {
    const Recognizer = recognitionClass();
    if (!Recognizer || !relay.current || listening) return;
    bargeIn();
    const session = new Recognizer();
    session.lang = languageRef.current;
    session.interimResults = true;
    let interim = false;
    session.onresult = ({ results }) => {
      if (recognition.current !== session) return;
      const result = results[0];
      interim = !result.isFinal;
      if (interim) sendPrompt(result[0].transcript, false);
      else sayRef.current(result[0].transcript);
    };
    session.onerror = (event) => {
      if (recognition.current === session && event.error !== 'aborted') {
        setNotice(`Microphone: ${event.error}. Type your line instead.`);
      }
    };
    session.onend = () => {
      if (recognition.current !== session) return;
      if (interim) sendPrompt('', false);
      recognition.current = null;
      setListening(false);
    };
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
      toOwnCase();
      setSnapshot(fresh);
      setEvents([]);
      setLive(null);
      setPartialPrompt('');
      applyLanguage('en-US');
    } catch (error) {
      setNotice((error as Error).message);
    }
  };

  /** Drops this browser's call and feeds and opens a separate case. The stored case is left as it is. */
  const newCase = useCallback((id: string) => {
    endCall();
    consoleClient.current?.close();
    watchClient.current?.close();
    watchClient.current = null;
    clearPin();
    released.current.clear();
    setWatch('off');
    setLiveCalls([]);
    setNotice('');
    setSnapshot(null);
    setEvents([]);
    applyLanguage('en-US');
    setSessionId(id);
  }, [endCall, applyLanguage, clearPin]);

  const callOut = async (to: string, key: string) => {
    const result = await api.outbound(to, key);
    pinTo({ id: result.sessionId, source: 'outbound' });
    return result;
  };

  /**
   * Watches real phone calls, never browser simulator ones. Without a key the view is read-only and masked.
   * The first call to attach while this console is free is pinned; later ones never take it over.
   */
  const watchCalls = (key?: string) => {
    watchClient.current?.close();
    released.current.clear();
    setLiveCalls([]);
    setWatch('connecting');
    watchClient.current = new ConsoleLiveClient('live', (message) => {
      if (message.type !== 'state') return;
      const call = { id: message.sessionId, active: message.snapshot.active };
      forgetEnded(released.current, call);
      setLiveCalls((calls) => (call.active
        ? calls.includes(call.id) ? calls : [...calls, call.id]
        : calls.filter((id) => id !== call.id)));
      if (shouldAttach(call, pinRef.current, phaseRef.current === 'idle', released.current)) {
        pinTo({ id: call.id, source: 'watch' });
      }
    }, (up) => setWatch(up ? 'on' : 'off'), key || undefined,
    () => setNotice(key ? 'The operator key was refused.' : 'Watching live calls is turned off on this station.'));
  };

  const stopWatching = () => {
    watchClient.current?.close();
    watchClient.current = null;
    setWatch('off');
    setLiveCalls([]);
  };

  /** Lets go of the pinned call. A watch stays armed for the next new call. */
  const unpin = () => {
    setNotice('');
    toOwnCase();
  };

  /** Moves the pin to another call on the line. */
  const switchCall = () => {
    const next = nextCall(liveCalls, pinRef.current?.id ?? null);
    if (next) pinTo({ id: next, source: 'watch' });
  };

  const localCall = transport === 'simulator' && phase !== 'idle';
  // On this browser's own calls the page keeps pace with the voice: nothing unheard is shown or credited.
  const speakingNow = localCall ? speaker.current!.voicing : null;
  const voicing: Voicing | null = speakingNow ? { ...speakingNow, after: replyAfter.current } : held;
  const view = asHeard(snapshot, voicing);
  const printedLive = live && speakingNow && speakingNow.text.startsWith(live.text)
    ? { ...live, text: live.text.slice(0, speakingNow.heard) } : live;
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
    sessionId, health,
    /** The case as the caller has heard it. */
    snapshot: view,
    /** The case as the server holds it, for scripts that skip ahead of the voice. */
    record: snapshot,
    events, online, phase, transport, live: printedLive, partialPrompt, speaking, listening, notice,
    watch, pin, liveCalls,
    voicePreview, toggleVoicePreview, muted, toggleMute,
    language: phase === 'idle' ? view?.state.currentLanguage ?? language : language,
    canInterrupt: transport === 'simulator' && phase !== 'idle' && speaking,
    micSupported: recognitionClass() !== null,
    scope, take,
    /** Milliseconds of the current reply already voiced (or timed, with OS voice off). */
    heardMs: () => speaker.current!.elapsedMs,
    /** Stops local playback without sending an interrupt, so nothing is rolled back. */
    hush: silence,
    linesHeard,
    pickUp, endCall, say, sayOn, dial, dialSequence, simulateGlitch, simulateSilenceNudge, simulatePartialCaption,
    interrupt, cutAt, startListening, stopListening, reset, newCase,
    callOut,
    watchCalls, stopWatching, unpin, switchCall, dismissNotice: () => setNotice(''),
  };
}

export type Station = ReturnType<typeof useStation>;
