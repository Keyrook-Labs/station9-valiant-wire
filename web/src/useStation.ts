import { useCallback, useEffect, useRef, useState } from 'react';
import { CuePlayer, Speaker, playDtmf, spokenPrefix } from './audio';
import {
  ConsoleLiveClient, RelayClient, TokenAssembler, api, connectSoftphone, getSessionId, type Softphone,
} from './relayClient';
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

function mergeEvents(current: ProtocolEvent[], incoming: ProtocolEvent[]): ProtocolEvent[] {
  const byId = new Map(current.map((event) => [event.id, event]));
  for (const event of incoming) byId.set(event.id, event);
  return [...byId.values()].sort((a, b) => a.id - b.id).slice(-300);
}

export function useStation() {
  const [sessionId] = useState(() => getSessionId(localStorage));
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

  const applyLanguage = useCallback((next: Language) => {
    languageRef.current = next;
    speaker.current!.setLanguage(next);
    setLanguage(next);
  }, []);

  const onConsole = useCallback((message: ConsoleMessage) => {
    if (message.type === 'state') {
      setSnapshot(message.snapshot);
      setEvents((current) => mergeEvents(current, message.snapshot.protocolEvents));
    } else if (message.type === 'protocol') {
      setEvents((current) => mergeEvents(current, [message.event]));
    } else {
      setSnapshot((current) => current && {
        ...current, state: { ...current.state, interruptionCount: message.interruptionCount },
      });
    }
  }, []);

  const subscribe = useCallback((id: string) => {
    consoleClient.current?.close();
    setSnapshot(null);
    setEvents([]);
    consoleClient.current = new ConsoleLiveClient(id, onConsole, setOnline);
  }, [onConsole]);

  const silence = useCallback(() => {
    speaker.current!.stop();
    cues.current.stop();
  }, []);

  const endCall = useCallback(() => {
    dialing.current += 1;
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
  }, [silence]);

  useEffect(() => {
    subscribe(sessionId);
    api.health().then(setHealth).catch(() => setNotice('The station server is not reachable.'));
    return () => {
      endCall();
      consoleClient.current?.close();
      operatorClient.current?.close();
    };
  }, [sessionId, subscribe, endCall]);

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

  /** Sends a ConversationRelay interrupt for the reply being heard, or cuts the last one at its midpoint. */
  const interrupt = () => {
    const voice = speaker.current!;
    let prefix: string;
    let duration: number;
    if (voice.active) {
      duration = voice.elapsedMs;
      prefix = voice.interrupt();
    } else if (canCutLast && lastReply.current) {
      prefix = spokenPrefix(lastReply.current, lastReply.current.length / 2);
      duration = Math.round((prefix.length / 15) * 1000);
      voice.stop();
    } else {
      return;
    }
    cues.current.stop();
    assembler.current.abort();
    lastReply.current = '';
    setCanCutLast(false);
    setLive(null);
    setInterrupted(true);
    relay.current?.send({ type: 'interrupt', utteranceUntilInterrupt: prefix, durationUntilInterruptMs: duration });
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

  return {
    sessionId, health, snapshot, events, online, phase, transport, live, speaking, listening, notice, operator,
    language: phase === 'idle' ? snapshot?.state.currentLanguage ?? language : language,
    canInterrupt: transport === 'simulator' && phase !== 'idle' && (speaking || canCutLast),
    micSupported: recognitionClass() !== null,
    scope: (interrupted ? 'interrupted' : listening ? 'listening' : phase === 'ringing' ? 'ringing'
      : speaking || (transport === 'webrtc' && phase === 'connected') ? 'speaking'
      : phase === 'connected' ? 'listening' : 'idle') as ScopeMode,
    pickUp, endCall, say, sayOn, dial, interrupt, startListening, stopListening, reset, callOut,
    followLiveCalls, dismissNotice: () => setNotice(''),
  };
}

export type Station = ReturnType<typeof useStation>;
