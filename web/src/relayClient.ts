import type { Call, Device } from '@twilio/voice-sdk';
import type {
  AuditLog, ConsoleMessage, DtmfKey, Health, OutboundResult, RelayClientFrame, RelayServerFrame, Snapshot,
  VoiceToken,
} from './types';

export const SESSION_KEY = 'station9.sessionId';
const SESSION_ID = /^[A-Za-z0-9_+-]{1,128}$/;

export function isValidSessionId(value: string): boolean {
  return SESSION_ID.test(value) && value !== 'live' && !/^[a-f0-9]{64}$/.test(value);
}

function randomSuffix(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(4));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, '0')).join('');
}

export function getSessionId(storage: Pick<Storage, 'getItem' | 'setItem'>): string {
  const stored = storage.getItem(SESSION_KEY);
  if (stored && isValidSessionId(stored)) return stored;
  const created = `station9-${randomSuffix()}`;
  storage.setItem(SESSION_KEY, created);
  return created;
}

export function newCallSid(): string {
  return `SIM-${Date.now().toString(36)}-${randomSuffix()}`;
}

/** A case id as the simulator socket accepts it. The server reads `SIM-x` and `x` as the same case. */
export function simulatorId(sessionId: string): string {
  return sessionId.startsWith('SIM-') ? sessionId : `SIM-${sessionId}`;
}

/** Joins ConversationRelay text tokens until the frame marked `last`. */
export class TokenAssembler {
  private buffer = '';

  push(frame: { token: string; last: boolean }): { text: string; done: boolean } {
    this.buffer += frame.token;
    const result = { text: this.buffer, done: frame.last };
    if (frame.last) this.buffer = '';
    return result;
  }

  /** A cancelled generation never sends `last`, so its partial text is dropped. */
  abort(): void {
    this.buffer = '';
  }
}

export function parseRelayFrame(raw: string): RelayServerFrame | null {
  try {
    const frame = JSON.parse(raw);
    if (frame?.type === 'text' && typeof frame.token === 'string') return frame;
    if (frame?.type === 'play' && typeof frame.source === 'string') return frame;
    if (frame?.type === 'language' && ['en-US', 'fr-FR'].includes(frame.ttsLanguage)) return frame;
    if (frame?.type === 'end') return frame;
  } catch {
    return null;
  }
  return null;
}

function socketUrl(path: string): string {
  return `${location.protocol === 'https:' ? 'wss' : 'ws'}://${location.host}${path}`;
}

export class RelayClient {
  private socket: WebSocket;

  constructor(
    sessionId: string,
    handlers: { frame: (frame: RelayServerFrame) => void; close: (code: number) => void },
  ) {
    this.socket = new WebSocket(socketUrl('/ws/sim'));
    this.socket.onopen = () => this.send({
      type: 'setup', callSid: newCallSid(), customParameters: { sessionId: simulatorId(sessionId) },
    });
    this.socket.onmessage = (event) => {
      const frame = parseRelayFrame(String(event.data));
      if (frame) handlers.frame(frame);
    };
    this.socket.onclose = (event) => handlers.close(event.code);
  }

  send(frame: RelayClientFrame): boolean {
    if (this.socket.readyState !== WebSocket.OPEN) return false;
    this.socket.send(JSON.stringify(frame));
    return true;
  }

  close(): void {
    this.socket.onmessage = null;
    this.socket.close(1000);
  }
}

/** Read-only case feed with reconnect. Pass `operatorKey` with sessionId `live`. */
export class ConsoleLiveClient {
  private socket: WebSocket | null = null;
  private retry: ReturnType<typeof setTimeout> | null = null;
  private attempts = 0;
  private closed = false;

  constructor(
    private sessionId: string,
    private onMessage: (message: ConsoleMessage) => void,
    private onStatus: (online: boolean) => void,
    private operatorKey?: string,
    /** The server refused the feed: a wrong key, an expired call view or watching turned off. */
    private onRefused?: () => void,
  ) {
    this.connect();
  }

  private connect(): void {
    const url = socketUrl(`/ws/console/${encodeURIComponent(this.sessionId)}`);
    try {
      this.socket = this.operatorKey
        ? new WebSocket(url, ['switchboard-console', `auth.${this.operatorKey}`])
        : new WebSocket(url);
    } catch {
      this.onStatus(false);
      return;
    }
    this.socket.onopen = () => {
      this.attempts = 0;
      this.onStatus(true);
    };
    this.socket.onmessage = (event) => {
      try {
        this.onMessage(JSON.parse(String(event.data)) as ConsoleMessage);
      } catch {
        this.onStatus(false);
      }
    };
    this.socket.onclose = (event) => {
      // A replaced client must not overwrite its successor's status.
      if (this.closed) return;
      this.onStatus(false);
      // 1008 is a policy rejection (bad key or id); retrying cannot succeed.
      if (event.code === 1008) {
        this.onRefused?.();
        return;
      }
      this.attempts += 1;
      this.retry = setTimeout(() => this.connect(), Math.min(8000, 500 * 2 ** this.attempts));
    };
  }

  close(): void {
    this.closed = true;
    if (this.retry) clearTimeout(this.retry);
    if (this.socket) {
      this.socket.onmessage = null;
      this.socket.close();
    }
  }
}

async function request<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetch(url, init);
  if (!response.ok) {
    const body = await response.json().catch(() => null);
    const detail = typeof body?.detail === 'string' ? body.detail : `Request failed (${response.status}).`;
    throw new Error(detail);
  }
  return (await response.json()) as T;
}

export const api = {
  health: () => request<Health>('/api/health'),
  state: (sessionId: string) => request<Snapshot>(`/api/state/${encodeURIComponent(sessionId)}`),
  audit: (caseId: string) => request<AuditLog>(`/api/cases/${encodeURIComponent(caseId)}/audit`),
  reset: (sessionId: string) =>
    request<Snapshot>(`/api/session/${encodeURIComponent(sessionId)}/reset`, { method: 'POST' }),
  token: () => request<VoiceToken>('/api/twilio/token'),
  outbound: (to: string, key: string) =>
    request<OutboundResult>('/api/call/outbound', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Outbound-Key': key },
      body: JSON.stringify({ to }),
    }),
};

export interface Softphone {
  sendDigits: (key: DtmfKey) => void;
  hangUp: () => void;
}

/** Places a WebRTC call through Twilio. Resolves null when the SDK is not configured. */
export async function connectSoftphone(handlers: {
  accept: () => void;
  end: (error?: string) => void;
}): Promise<Softphone | null> {
  const voice = await api.token();
  if (!voice.configured) return null;
  const sdk = await import('@twilio/voice-sdk');
  const device: Device = new sdk.Device(voice.token);
  let call: Call;
  try {
    call = await device.connect();
  } catch (error) {
    device.destroy();
    throw error;
  }
  let ended = false;
  const end = (error?: string) => {
    if (ended) return;
    ended = true;
    device.destroy();
    handlers.end(error);
  };
  call.on('accept', handlers.accept);
  call.on('disconnect', () => end());
  call.on('cancel', () => end());
  call.on('error', (error: { message: string }) => end(error.message));
  return {
    sendDigits: (key) => call.sendDigits(key),
    hangUp: () => {
      call.disconnect();
      end();
    },
  };
}
