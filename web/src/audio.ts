import type { DtmfKey, Language } from './types';

/** ITU-T Q.23 row/column pairs in Hz. */
export const DTMF_FREQUENCIES: Record<DtmfKey, readonly [number, number]> = {
  '1': [697, 1209], '2': [697, 1336], '3': [697, 1477],
  '4': [770, 1209], '5': [770, 1336], '6': [770, 1477],
  '7': [852, 1209], '8': [852, 1336], '9': [852, 1477],
  '*': [941, 1209], '0': [941, 1336], '#': [941, 1477],
};
export const DTMF_KEYS: DtmfKey[] = ['1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#'];
export const DTMF_MS = 110;

let context: AudioContext | null = null;

function audioContext(): AudioContext | null {
  if (typeof AudioContext === 'undefined') return null;
  context ??= new AudioContext();
  if (context.state === 'suspended') void context.resume();
  return context;
}

export function playDtmf(key: DtmfKey): void {
  const ctx = audioContext();
  if (!ctx) return;
  const start = ctx.currentTime;
  const end = start + DTMF_MS / 1000;
  const gain = ctx.createGain();
  gain.gain.setValueAtTime(0, start);
  gain.gain.linearRampToValueAtTime(0.12, start + 0.005);
  gain.gain.setValueAtTime(0.12, end - 0.008);
  gain.gain.linearRampToValueAtTime(0, end);
  gain.connect(ctx.destination);
  for (const frequency of DTMF_FREQUENCIES[key]) {
    const oscillator = ctx.createOscillator();
    oscillator.frequency.value = frequency;
    oscillator.connect(gain);
    oscillator.start(start);
    oscillator.stop(end);
  }
}

/** Reduces a `play` frame source to a same-origin cue path, or null if it is not one. */
export function cuePath(source: string): string | null {
  return source.match(/\/audio\/[A-Za-z0-9_-]+\.wav$/)?.[0] ?? null;
}

export class CuePlayer {
  private chain: Promise<void> = Promise.resolve();
  private generation = 0;
  private current: AudioBufferSourceNode | null = null;
  private cache = new Map<string, Promise<AudioBuffer>>();

  play(source: string): void {
    const path = cuePath(source);
    if (!path) return;
    const generation = this.generation;
    this.chain = this.chain.then(() => this.playNow(path, generation)).catch(() => undefined);
  }

  /** Resolves once every queued cue has finished. */
  idle(): Promise<void> {
    return this.chain;
  }

  stop(): void {
    this.generation += 1;
    this.current?.stop();
    this.current = null;
    this.chain = Promise.resolve();
  }

  private async playNow(path: string, generation: number): Promise<void> {
    const ctx = audioContext();
    if (!ctx || generation !== this.generation) return;
    let buffer = this.cache.get(path);
    if (!buffer) {
      buffer = fetch(path).then(async (response) => {
        if (!response.ok) throw new Error(`Cue ${path} returned ${response.status}`);
        return ctx.decodeAudioData(await response.arrayBuffer());
      });
      this.cache.set(path, buffer);
      buffer.catch(() => this.cache.delete(path));
    }
    const decoded = await buffer;
    if (generation !== this.generation) return;
    await new Promise<void>((resolve) => {
      const node = ctx.createBufferSource();
      node.buffer = decoded;
      node.connect(ctx.destination);
      const timeout = setTimeout(resolve, decoded.duration * 1000 + 300);
      node.onended = () => {
        clearTimeout(timeout);
        resolve();
      };
      this.current = node;
      node.start();
    });
  }
}

/** Extends an offset to the end of the word it falls inside. */
export function wordEnd(text: string, offset: number): number {
  let end = Math.max(0, Math.min(text.length, Math.floor(offset)));
  if (end === 0) return 0;
  while (end < text.length && !/\s/.test(text[end]) && !/\s/.test(text[end - 1])) end += 1;
  return end;
}

/** The exact slice of `text` heard up to `offset`, always a literal prefix. */
export function spokenPrefix(text: string, offset: number): string {
  return text.slice(0, wordEnd(text, offset)).trimEnd();
}

/** Returns the end index of the last complete sentence after `from`, or `from`. */
export function sentenceBoundary(text: string, from: number): number {
  const pattern = /[.!?…]+["'»)]*\s+/g;
  pattern.lastIndex = from;
  let end = from;
  while (pattern.exec(text)) end = pattern.lastIndex;
  return end;
}

/** Speaking rate used to time replies, close to Twilio's default TTS voices. */
export const CHARS_PER_SECOND = 15;

interface Segment {
  start: number;
  end: number;
}

/**
 * Speaks one assistant turn sentence by sentence and tracks how far into the
 * turn text playback has reached. A timer estimates progress when the browser
 * emits no boundary events or has no speech voices.
 */
export class Speaker {
  private text = '';
  private queued = 0;
  private offset = 0;
  private done = false;
  private live = false;
  private generation = 0;
  private segments: Segment[] = [];
  private speakingSegment: Segment | null = null;
  private timer: ReturnType<typeof setInterval> | null = null;
  private utterance: SpeechSynthesisUtterance | null = null;
  private startedAt = 0;
  language: Language = 'en-US';
  /** Browser OS TTS defaults off so the simulator never speaks robotic voices unexpectedly. */
  muted = true;

  constructor(
    private onChange: (active: boolean) => void = () => undefined,
    private ready: () => Promise<void> = () => Promise.resolve(),
    private synth: SpeechSynthesis | null = typeof speechSynthesis === 'undefined' ? null : speechSynthesis,
  ) {}

  setMuted(muted: boolean): void {
    this.muted = muted;
    if (muted) this.synth?.cancel();
  }

  get active(): boolean {
    return this.live && this.text.trim().length > 0;
  }

  get elapsedMs(): number {
    return this.startedAt ? Math.round(Date.now() - this.startedAt) : 0;
  }

  /** `text` is the whole turn so far; `done` marks the final token. */
  update(text: string, done: boolean): void {
    if (!this.live) {
      this.reset();
      this.live = true;
    }
    this.text = text;
    this.done = done;
    const end = done ? text.length : sentenceBoundary(text, this.queued);
    if (end > this.queued) {
      this.segments.push({ start: this.queued, end });
      this.queued = end;
    }
    this.onChange(this.active);
    this.pump();
  }

  setLanguage(language: Language): void {
    if (language === this.language) return;
    this.language = language;
    if (!this.speakingSegment) return;
    const remaining = { start: this.offset, end: this.speakingSegment.end };
    this.halt();
    this.segments.unshift(remaining);
    this.pump();
  }

  /** Stops playback at once and returns the heard prefix. */
  interrupt(): string {
    const prefix = spokenPrefix(this.text, this.offset);
    this.stop();
    return prefix;
  }

  stop(): void {
    const wasLive = this.live;
    this.reset();
    if (wasLive) this.onChange(false);
  }

  private reset(): void {
    this.halt();
    this.text = '';
    this.queued = 0;
    this.offset = 0;
    this.done = false;
    this.live = false;
    this.segments = [];
    this.startedAt = 0;
  }

  private halt(): void {
    this.generation += 1;
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
    this.speakingSegment = null;
    this.utterance = null;
    this.synth?.cancel();
  }

  private pump(): void {
    if (this.speakingSegment) return;
    const segment = this.segments.shift();
    if (!segment) {
      if (this.done && this.live) {
        this.live = false;
        this.onChange(false);
      }
      return;
    }
    this.speakingSegment = segment;
    const generation = this.generation;
    void this.ready().then(() => {
      if (generation === this.generation) this.speak(segment, generation);
    });
  }

  private speak(segment: Segment, generation: number): void {
    const content = this.text.slice(segment.start, segment.end);
    const duration = (content.length / CHARS_PER_SECOND) * 1000;
    let began = Date.now();
    let bounded = false;
    this.startedAt ||= began;
    this.offset = segment.start;
    const finish = () => {
      if (generation !== this.generation) return;
      this.offset = segment.end;
      this.halt();
      this.pump();
    };
    const silent = this.muted || !this.synth || typeof SpeechSynthesisUtterance === 'undefined';
    let failed = silent;
    this.timer = setInterval(() => {
      const elapsed = Date.now() - began;
      if (!bounded) {
        const estimate = segment.start + wordEnd(content, (elapsed / 1000) * CHARS_PER_SECOND);
        this.offset = Math.max(this.offset, estimate);
      }
      // Some engines never fire `end`; the watchdog keeps the queue moving.
      if (elapsed > (failed ? duration : duration * 2 + 4000)) finish();
    }, 60);
    if (silent || !this.synth) return;
    const utterance = new SpeechSynthesisUtterance(content);
    utterance.lang = this.language;
    const voice = this.synth.getVoices().find((item) => item.lang.replace('_', '-').startsWith(this.language));
    if (voice) utterance.voice = voice;
    utterance.onstart = () => {
      began = Date.now();
    };
    utterance.onboundary = (event) => {
      if (generation !== this.generation) return;
      bounded = true;
      const at = event.charIndex + (event.charLength || 1);
      this.offset = segment.start + wordEnd(content, at);
    };
    utterance.onend = finish;
    utterance.onerror = () => {
      failed = true;
    };
    this.utterance = utterance;
    this.synth.speak(this.utterance);
  }
}
