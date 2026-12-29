export type Extension = '0' | '1' | '2' | '3';
export type Language = 'en-US' | 'fr-FR';
export type DtmfKey = '0' | '1' | '2' | '3' | '4' | '5' | '6' | '7' | '8' | '9' | '*' | '#';

/** GET /api/health */
export interface Health {
  status: 'ok';
  twilioConfigured: boolean;
  voiceSdkConfigured: boolean;
  outboundEnabled: boolean;
  phoneNumber: string | null;
  llmProvider: string;
  activeCalls: number;
  version: string;
}

export interface CaseState {
  trust: number;
  suspicion: number;
  activeExtension: Extension;
  currentLanguage: Language;
  vaultBuffer: string;
  unlockedClues: string[];
  contradictions: string[];
  caseSolved: boolean;
  callCount: number;
  previousCallSummary: string;
  interruptionCount: number;
}

export interface Character {
  name: string;
  role: string;
  voice: string;
  ttsLanguage: Language;
  transcriptionLanguage: Language;
  alternateLanguage?: Language;
  alternateVoice?: string;
}

export interface Clue {
  id: string;
  extension: Extension;
  title: string;
  status: 'locked' | 'unlocked';
  unlocked: boolean;
  description: string | null;
}

export interface TranscriptTurn {
  id: number;
  caller_hash: string;
  call_sid: string;
  turn_index: number;
  role: 'user' | 'assistant';
  extension: Extension;
  text: string;
  interrupted_tail: string | null;
  language: Language;
  latency_ms: number | null;
  created_at: number;
}

export interface ProtocolEvent {
  id: number;
  direction: 'inbound' | 'outbound';
  frame_type: string;
  payload: Record<string, unknown>;
  created_at: number;
}

export interface Latency {
  samples: number;
  lastTtftMs: number | null;
  averageTtftMs: number | null;
}

/** Call figures over the whole case, counted by the server across every relay frame. */
export interface WireStats {
  calls: number;
  /** Calls whose WebSocket carried a valid Twilio signature. */
  verifiedCalls: number;
  /** Time on the line, summed over calls. */
  seconds: number;
  /** Every key the caller pressed, in order. */
  dtmfKeys: string;
  /** Extensions that have spoken to the caller. */
  extensions: Extension[];
}

/** GET /api/state/{sessionId} and POST /api/session/{sessionId}/reset */
export interface Snapshot {
  sessionId: string;
  title: string;
  active: boolean;
  wire: WireStats;
  state: CaseState;
  characters: Record<Extension, Character>;
  clues: Clue[];
  transcripts: TranscriptTurn[];
  protocolEvents: ProtocolEvent[];
  latency: Latency;
}

/** GET /api/twilio/token */
export type VoiceToken =
  | { configured: false; reason: string }
  | { configured: true; token: string; identity: string; expiresIn: number };

/** POST /api/call/outbound (201) */
export interface OutboundResult {
  callSid: string;
  sessionId: string;
}

/** A transcript line quoted as evidence in the audit export. */
export interface AuditLine {
  turnId: number;
  at: string;
  extension: Extension;
  language: Language;
  text: string;
  rolledBack: string | null;
}

/** When something was filed, and on which call. */
interface AuditWhen {
  at: string | null;
  call: number | null;
}

/** GET /api/cases/{caseId}/audit, schema station9.audit/v1. Phone numbers and credentials are masked. */
export interface AuditLog {
  schema: 'station9.audit/v1';
  generatedAt: string;
  service: { title: string; version: string };
  case: {
    ref: string;
    solved: boolean;
    active: boolean;
    calls: number;
    activeExtension: Extension;
    language: Language;
    trust: number;
    suspicion: number;
    interruptions: number;
  };
  redaction: Record<'phoneNumbers' | 'credentials' | 'identifiers' | 'frames', string>;
  wire: WireStats & { frameCounts: Record<string, number>; truncated: boolean };
  frames: {
    seq: number;
    at: string;
    call: number;
    direction: 'inbound' | 'outbound';
    type: 'setup' | 'prompt' | 'interrupt' | 'language' | 'dtmf' | 'end';
    wireType?: 'disconnect';
    payload: Record<string, unknown>;
  }[];
  clueProgression: (AuditWhen & {
    step: number;
    clueId: string;
    exhibit: string;
    title: string;
    extension: Extension;
    description: string;
    via: 'reply' | 'dtmf' | null;
    line: AuditLine | null;
  })[];
  contradiction: (AuditWhen & {
    id: string;
    trigger: 'barge_in' | 'confrontation' | null;
    line: AuditLine | null;
    accounts: {
      witness: string;
      clueId: string;
      onFile: boolean;
      time: string | null;
      account: string | null;
      line: AuditLine | null;
    }[];
    verified: boolean;
    overlapMinutes: number | null;
  }) | null;
  channelPatches: (AuditWhen & {
    from: Extension | null;
    to: Extension;
    channel: string;
    via: 'setup' | 'dtmf' | 'voice';
  })[];
}

/** Frames the server sends on /ws/sim, in the /ws/relay protocol */
export type RelayServerFrame =
  | { type: 'text'; token: string; last: boolean }
  | { type: 'play'; source: string; loop: number | boolean; interruptible: boolean }
  | {
      type: 'language';
      ttsLanguage: Language;
      transcriptionLanguage: Language;
      ttsProvider?: string;
      voice?: string;
    }
  | { type: 'end'; handoffData?: string };

/** Frames the browser sends on /ws/sim */
export type RelayClientFrame =
  | { type: 'setup'; callSid: string; customParameters: { sessionId: string } }
  | { type: 'prompt'; voicePrompt: string; lang: Language; last: true }
  | { type: 'dtmf'; digit: DtmfKey }
  | { type: 'interrupt'; utteranceUntilInterrupt: string; durationUntilInterruptMs: number };

export interface Rollback {
  turnId: number;
  spokenPrefix: string;
  interruptedTail: string;
}

/** Messages on /ws/console/{sessionId} */
export type ConsoleMessage =
  | { type: 'state'; sessionId: string; snapshot: Snapshot }
  | { type: 'protocol'; sessionId: string; event: ProtocolEvent }
  | { type: 'rollback'; sessionId: string; rollback: Rollback | null; interruptionCount: number };
