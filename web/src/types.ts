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
  /** Keyless, masked viewing of live phone calls is allowed. */
  liveView: boolean;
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
  crossExam: CrossExam;
}

/** Viktor's cross-examination, as the server has judged it. */
export interface CrossExam {
  /** `rebuttal` after a weak accusation, `pending` while his admission is unheard, then `broken`. */
  status: 'sealed' | 'rebuttal' | 'pending' | 'broken';
  attempts: number;
  /** The heard exhibits the latest accusation cited. */
  cited: string[];
  bargeIn: boolean;
  accusationTurn: number | null;
  admissionTurn: number | null;
}

/** What the tape vault demands before any code opens it. */
export interface Clearance {
  operatorLog: boolean;
  cableCode: boolean;
  reelNumber: boolean;
  crossExam: boolean;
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

/** A transcript line as the server shows it: only what the caller heard. */
export interface TranscriptTurn {
  id: number;
  call_sid: string;
  turn_index: number;
  role: 'user' | 'assistant';
  extension: Extension;
  text: string;
  /** The caller barged in. The rest of the line was never heard and is never sent. */
  cut: boolean;
  unheard_chars: number;
  language: Language;
  latency_ms: number | null;
  created_at: number;
  /** For each clue this line put on file, how many characters in it is stated. */
  establishes?: Record<string, number>;
  /** Set by the console on a line still being voiced, which shows only the words heard so far. */
  printing?: boolean;
}

export interface ProtocolEvent {
  id: number;
  direction: 'inbound' | 'outbound';
  frame_type: string;
  payload: Record<string, unknown>;
  created_at: number;
}

export interface LatencyMetric {
  count: number;
  lastMs: number | null;
  avgMs: number | null;
  p50Ms: number | null;
  p95Ms: number | null;
}

export interface Latency {
  samples: number;
  lastTtftMs: number | null;
  averageTtftMs: number | null;
  ttft?: LatencyMetric;
  turn?: LatencyMetric;
  bargeInCutover?: LatencyMetric;
  silenceReprompts?: number;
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
  /** The reference the wire log and case brief carry. It cannot open the case. */
  caseRef?: string;
  title: string;
  active: boolean;
  /** A real phone call is on the line. */
  pstn?: boolean;
  clearance?: Clearance;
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
  /** The caller cut in here. */
  cut: boolean;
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
  wire: WireStats & { frameCounts: Record<string, number>; truncated: boolean; latency?: Latency };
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
  crossExamination: {
    status: CrossExam['status'];
    attempts: number;
    bargeIn: boolean;
    exhibits: string[];
    accusation: AuditLine | null;
    admission: AuditLine | null;
  } | null;
  channelPatches: (AuditWhen & {
    from: Extension | null;
    to: Extension;
    channel: string;
    via: 'setup' | 'dtmf' | 'voice';
  })[];
  integrity?: {
    algorithm: 'SHA-256';
    canonicalSha256: string;
  };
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
  | { type: 'prompt'; voicePrompt: string; lang: Language; last: boolean }
  | { type: 'dtmf'; digit: DtmfKey }
  | { type: 'interrupt'; utteranceUntilInterrupt: string; durationUntilInterruptMs: number }
  | { type: 'error'; code: number; description: string }
  | { type: 'info'; event: 'silence_timeout' };

export interface Rollback {
  turnId: number;
  spokenPrefix: string;
  unheardChars: number;
  /** Server-measured cutover latency in milliseconds, when reported. */
  cutoverMs?: number;
  /** Logged text frames rewritten to hold only what was heard. */
  frames: ProtocolEvent[];
}

/** Messages on /ws/console/{sessionId} */
export type ConsoleMessage =
  | { type: 'state'; sessionId: string; snapshot: Snapshot }
  | { type: 'protocol'; sessionId: string; event: ProtocolEvent }
  | { type: 'partial'; sessionId: string; text: string }
  | { type: 'rollback'; sessionId: string; rollback: Rollback | null; interruptionCount: number };
