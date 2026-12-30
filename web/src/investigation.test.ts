import { describe, expect, it } from 'vitest';
import { ADMISSION } from './caseFixture';
import { CHART_PLOTS } from './components/NauticalChart';
import { DEMO_LINES } from './demo';
import {
  CLUE_FACTS, NO_INVESTIGATION, clueTurnIndex, investigate, timelineConflict, type Investigation,
} from './investigation';
import { relayTelemetry } from './telemetry';
import type { Extension, ProtocolEvent, TranscriptTurn } from './types';

let serial = 0;
function turn(role: TranscriptTurn['role'], extension: Extension, text: string,
  extra: Partial<TranscriptTurn> = {}): TranscriptTurn {
  serial += 1;
  return {
    id: serial, call_sid: 'SIM-1', turn_index: serial, role, extension, text,
    cut: false, unheard_chars: 0, language: 'en-US', latency_ms: null, created_at: 0, ...extra,
  };
}

/** The mock provider's lines for the guided replay. tests/test_switchboard.py checks the patterns against story.py. */
const LINES = {
  welcome: 'Station Nine, North Sea maritime watch. November, nineteen eighty-seven. MV Valiant is missing. Press zero for the switchboard, one for the archive, two for engineering, or three for the tape vault.',
  maren: 'I was on watch. The radar went dark at twenty-one fourteen, six minutes before the distress call. That gap was left blank in the log. The weigh sheet shows an unlisted four-ton crate went aboard at Bergen. Whoever signed the manifest left it off. Moreau might still have the radio traffic.',
  moreau: 'Radio archive, Moreau speaking. I have the French coastguard cable and the Tape Four register. Which would you like?',
  cable: "Voici le câble des garde-côtes. Code soixante-quatorze. Déroutez le Valiant vers le secteur de la balise. C'est la dernière transmission que j'ai.",
  tape: 'La bande quatre a été effacée à vingt et une heures vingt-deux, depuis le terminal du service technique du port, avec la clé de Lind.',
  alibiHeard: 'Harbor Engineering, Lind speaking. Make it quick. I was at Pier Two until twenty-one thirty, checking',
  rebuttal: "Don't talk over me. So a machine was used at twenty-one twenty-two. You haven't said where I was when it was. Put my own account against your clock, or don't waste my time.",
  admission: ADMISSION,
  vault: 'Station Nine tape vault. Enter the four digit code. Star clears. To leave the vault, press pound on an empty buffer, then the extension.',
  solved: 'Case Solved! Harbor Chief Viktor Lind deliberately diverted MV Valiant to smuggling coordinates while wiping Tape 4 at 21:22.',
};

const WIRE = [
  turn('assistant', '0', LINES.welcome),
  turn('user', '0', DEMO_LINES.maren),
  turn('assistant', '0', LINES.maren),
  turn('assistant', '1', LINES.moreau),
  turn('user', '1', DEMO_LINES.cable),
  turn('assistant', '1', LINES.cable, { language: 'fr-FR' }),
  turn('user', '1', DEMO_LINES.tape),
  turn('assistant', '1', LINES.tape, { language: 'fr-FR' }),
  turn('assistant', '2', LINES.alibiHeard, { cut: true, unheard_chars: 71 }),
  turn('user', '2', DEMO_LINES.bluff),
  turn('assistant', '2', LINES.rebuttal),
  turn('user', '2', DEMO_LINES.crossExam),
  turn('assistant', '2', LINES.admission),
  turn('assistant', '3', LINES.vault),
  turn('assistant', '3', LINES.solved),
];

const CLUE_EXTENSIONS: Record<string, Extension> = {
  logbook_gap: '0', manifest_weight: '0', french_cable: '1', tape4_erasure: '1',
  viktor_alibi: '2', vault_suffix: '2', blackbox_tape4: '3',
};
const clue = (id: string) => ({ id, extension: CLUE_EXTENSIONS[id] });
const find = (id: string, turns = WIRE) => clueTurnIndex(clue(id), turns);

describe('clue to wire intercept lookup', () => {
  it('finds the entry that revealed each of the seven clues', () => {
    expect(Object.keys(CLUE_FACTS)).toEqual(Object.keys(CHART_PLOTS));
    expect(Object.fromEntries(Object.keys(CLUE_FACTS).map((id) => [id, find(id)]))).toEqual({
      logbook_gap: 2, manifest_weight: 2, french_cable: 5, tape4_erasure: 7,
      viktor_alibi: 8, vault_suffix: 12, blackbox_tape4: 14,
    });
  });

  it('ignores the caller, other extensions and lines that only name a topic', () => {
    const openings = [WIRE[0], WIRE[1], WIRE[3], WIRE[9], WIRE[13]];
    for (const id of Object.keys(CLUE_FACTS)) expect(find(id, openings), id).toBe(-1);
    expect(find('tape4_erasure', [turn('assistant', '2', LINES.tape)])).toBe(-1);
    expect(clueTurnIndex({ id: 'unknown', extension: '0' }, WIRE)).toBe(-1);
    expect(find('logbook_gap', [])).toBe(-1);
  });

  it('never credits a fact to a line cut off before it was said', () => {
    const cut = turn('assistant', '2', 'Harbor Engineering, Lind speaking.', { cut: true, unheard_chars: 80 });
    const repeated = turn('assistant', '2', LINES.alibiHeard);
    expect(find('viktor_alibi', [cut, repeated])).toBe(1);
    expect(find('viktor_alibi', [cut])).toBe(-1);
  });

  it('still matches when a live model writes the facts as figures', () => {
    const reworded: [string, string][] = [
      ['logbook_gap', 'The screen died at 21:14, before the mayday.'],
      ['manifest_weight', 'A 4-ton crate, not on the sheet.'],
      ['french_cable', 'Code 74. Turn her toward the Beacon Sector.'],
      ['tape4_erasure', 'La bande a été effacée à 21 h 22.'],
      ['vault_suffix', 'The reel number ends in 19.'],
    ];
    for (const [id, line] of reworded) expect(find(id, [turn('assistant', CLUE_EXTENSIONS[id], line)]), id).toBe(0);
  });
});

describe('contradiction timeline', () => {
  const state = (unlockedClues: string[], contradictions = ['viktor_timeline']) => ({ unlockedClues, contradictions });

  it('exists only once the server records the contradiction', () => {
    expect(timelineConflict(state(['tape4_erasure', 'viktor_alibi'], []))).toBeNull();
  });

  it('sets the 21:22 wipe against the 21:30 alibi', () => {
    expect(timelineConflict(state(['tape4_erasure', 'viktor_alibi']))).toEqual({
      sides: [
        { witness: 'Moreau', account: '21:22 terminal wipe' },
        { witness: 'Viktor', account: '“Pier 2 until 21:30”' },
      ],
      overlapMinutes: 8,
    });
  });

  it('withholds an account the investigator has not recovered', () => {
    // Cutting Viktor off records the contradiction even before Moreau has given the wipe time.
    const early = timelineConflict(state(['viktor_alibi', 'vault_suffix']));
    expect(early?.sides.map((side) => side.account)).toEqual([null, '“Pier 2 until 21:30”']);
    expect(early?.overlapMinutes).toBeNull();
  });

  it('picks a clue, repicks it, toggles the strip and closes both', () => {
    let view = investigate(NO_INVESTIGATION, { type: 'pick', clue: 'tape4_erasure' });
    expect(view).toEqual({ clue: 'tape4_erasure', take: 1, conflictOpen: false });
    view = investigate(view, { type: 'pick', clue: 'tape4_erasure' });
    expect(view.take).toBe(2);
    view = investigate(view, { type: 'toggleConflict' });
    expect(view.conflictOpen).toBe(true);
    expect(investigate(view, { type: 'toggleConflict' }).conflictOpen).toBe(false);
    expect(investigate(view, { type: 'close' })).toEqual({ clue: null, take: 2, conflictOpen: false });
    expect(investigate(NO_INVESTIGATION, { type: 'close' })).toBe(NO_INVESTIGATION);
  });

  it('drops a selection the case no longer supports, such as after a reset', () => {
    const view: Investigation = { clue: 'viktor_alibi', take: 3, conflictOpen: true };
    expect(investigate(view, { type: 'sync', state: state(['viktor_alibi']) })).toBe(view);
    expect(investigate(view, { type: 'sync', state: state([], []) }))
      .toEqual({ clue: null, take: 3, conflictOpen: false });
  });
});

describe('relay telemetry', () => {
  let id = 0;
  const frame = (frame_type: string, payload: Record<string, unknown> = {},
    direction: ProtocolEvent['direction'] = 'outbound'): ProtocolEvent => {
    id += 1;
    return { id, direction, frame_type, payload: { type: frame_type, ...payload }, created_at: id };
  };
  const setup = (signatureVerified: boolean) => frame('setup', { callSid: 'SIM-1', signatureVerified }, 'inbound');
  const speak = (language: string) => frame('language', { ttsLanguage: language, transcriptionLanguage: language });
  const key = (digit: string) => frame('dtmf', { digit }, 'inbound');

  it('reads keys, language switches and the signature from the frames', () => {
    const events = [
      setup(false), key('1'), speak('en-US'), speak('fr-FR'), frame('text', { token: 'Voici', last: false }),
      key('2'), speak('en-US'), frame('interrupt', {}, 'inbound'), key('#'),
    ];
    expect(relayTelemetry(events, [])).toMatchObject({
      frames: 9, dtmfKeys: '12#', languageSwitches: 2, lastSwitch: { from: 'fr-FR', to: 'en-US' },
      signature: 'simulator',
    });
  });

  it('reports the newest call signature, and each call starts in English', () => {
    const events = [setup(false), speak('fr-FR'), setup(true), speak('en-US'), speak('fr-FR')];
    expect(relayTelemetry(events, [])).toMatchObject({
      signature: 'verified', languageSwitches: 2, lastSwitch: { from: 'en-US', to: 'fr-FR' },
    });
  });

  it('claims no signature result without a stamped setup frame', () => {
    expect(relayTelemetry([key('1')], []).signature).toBeNull();
    expect(relayTelemetry([frame('setup', {}, 'inbound')], []).signature).toBeNull();
  });

  it('averages time to first token and counts the text rolled back', () => {
    const turns = [
      turn('assistant', '0', 'a', { latency_ms: 5 }),
      turn('user', '0', 'b'),
      turn('assistant', '2', 'c', { cut: true, unheard_chars: 13 }),
      turn('assistant', '2', 'd', { cut: true, unheard_chars: 0, latency_ms: 8 }),
    ];
    expect(relayTelemetry([], turns)).toMatchObject({
      lastTtftMs: 8, averageTtftMs: 6.5, ttftSamples: 2, rollbacks: 1, rolledBackChars: 13,
    });
  });

  it('reads empty on a fresh case', () => {
    expect(relayTelemetry([], [])).toEqual({
      frames: 0, lastTtftMs: null, averageTtftMs: null, ttftSamples: 0, rollbacks: 0, rolledBackChars: 0,
      languageSwitches: 0, lastSwitch: null, dtmfKeys: '', errorRecoveries: 0, silenceReprompts: 0, signature: null,
    });
  });

  it('counts only the silence check-ins reported by the relay', () => {
    const events = [frame('info', { event: 'silence_timeout' }, 'inbound')];
    const latency = { samples: 0, lastTtftMs: null, averageTtftMs: null, silenceReprompts: 2 };
    expect(relayTelemetry(events, [], latency).silenceReprompts).toBe(2);
    expect(relayTelemetry(events, []).silenceReprompts).toBe(0);
  });
});
