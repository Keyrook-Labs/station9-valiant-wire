import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import {
  BRIEF_TYPE, CABLE_ON_FILE, buildCaseBrief, caseBriefFileName, caseRef, exportCaseBrief, md, scrub,
} from './caseBrief';
import { ALL_CLUES, CABLE_FR, LEDGER, REPLAY_WIRE, caseSnapshot, wireTurn } from './caseFixture';
import { CaseDossier } from './components/CaseDossier';
import type { Snapshot } from './types';

const NOW = 76_500_000;
const REF = 'case-1a2b3c4d5e6f';
const brief = (snapshot: Snapshot) => buildCaseBrief(snapshot, NOW, REF);
/** The brief as a reader sees it: Markdown's backslash escapes removed. */
const read = (markdown: string) => markdown.replace(/\\([\\`*_[\]~|$#+=.)-])/g, '$1');
const digits = (markdown: string) => markdown.split('\n').filter((line) => /^\| D\d /.test(line))
  .map((line) => line.split(' | ').slice(0, 2).join(' ').replace('| ', ''));
const SEALED = ['D1 SEALED', 'D2 SEALED', 'D3 SEALED', 'D4 SEALED'];
/** Nothing here may be read before the caller has found it. */
const SPOILERS = [
  '7419', '7-4-1-9', '21:22', '21:30', 'Lind', 'Beacon', 'balise', 'code 74', 'soixante', 'seventy-four', 'one nine',
  'digits are 19', 'diverted', 'Harbor Engineering', 'Pier',
];
const solvedSnapshot = () => caseSnapshot(ALL_CLUES, {
  contradictions: ['viktor_timeline'], interruptions: 1,
  wire: { calls: 1, seconds: 75.4, dtmfKeys: '1237419', extensions: ['0', '1', '2', '3'] },
});

describe('case brief before the case is solved', () => {
  it('gives away nothing on a fresh case, even with every line already on the wire', () => {
    for (const turns of [[], REPLAY_WIRE]) {
      const text = read(brief(caseSnapshot([], { turns })));
      for (const spoiler of SPOILERS) expect(text, spoiler).not.toContain(spoiler);
      expect(digits(text)).toEqual(SEALED);
      expect(text).toContain('| D1 | SEALED | No intercept on file. |');
      expect(text).toContain('- **Status:** IN PROGRESS');
      expect(text).toContain('## 1. Exhibits on file (0 of 7)');
      expect(text).toContain('## 3. Moreau cable intercept (EN↔FR)\n\nNot yet on file.');
      expect(text).toContain('## 4. TIMELINE CONTRADICTION · NOT ESTABLISHED');
    }
  });

  it('holds back every later finding midway, and never prints the keys pressed', () => {
    const text = read(brief(caseSnapshot(['logbook_gap', 'manifest_weight'], {
      wire: { calls: 1, dtmfKeys: '37419', extensions: ['0', '3'] },
    })));
    for (const spoiler of SPOILERS) expect(text, spoiler).not.toContain(spoiler);
    expect(digits(text)).toEqual(SEALED);
    expect(text).toContain('## 1. Exhibits on file (2 of 7)');
    expect(text).toContain('- **EX-01** · EXT 0 · logbook_gap. Radar blacked out at 21:14');
    expect(text).not.toMatch(/EX-0[3-7]/);
    expect(text).toContain('0/4 safe · 5 keys sent');
  });

  it('earns D1 and D2 from the French cable and leaves D3 and D4 sealed', () => {
    const text = read(brief(caseSnapshot(['french_cable'], { turns: REPLAY_WIRE.slice(0, 2) })));
    expect(digits(text)).toEqual(['D1 7', 'D2 4', 'D3 SEALED', 'D4 SEALED']);
    for (const spoiler of ['21:22', '21:30', 'Lind', 'one nine', 'digits are 19']) expect(text).not.toContain(spoiler);
    expect(text).toContain('| D1 | 7 | EX-03 · EXT 1 Dr. Henri Moreau · 21:14:02Z · “Code soixante-quatorze.” |');
  });

  it('strikes a digit from an exhibit whose proof is still sealed', () => {
    // A case saved by v1.4 filed the reel digits on the cut itself, with no line that states them.
    const text = read(brief(caseSnapshot(['vault_suffix'], { turns: [] })));
    expect(digits(text)).toEqual(SEALED);
    expect(text).toContain('Viktor gave up the backup reel digits: (sealed).');
    const cable = read(brief(caseSnapshot(['french_cable'], { turns: [] })));
    expect(cable).toContain('mentioned code (sealed) and a diversion');
    expect(cable).not.toContain('74');
  });
});

describe('case brief once solved', () => {
  it('lists all seven exhibits and D1 to D4 with their proofs', () => {
    const text = read(brief(solvedSnapshot()));
    expect(text).toContain('- **Status:** DECLASSIFIED // STATION 9');
    expect(text.match(/\*\*EX-0\d\*\*/g)).toEqual(LEDGER.map((_, index) => `**EX-0${index + 1}**`));
    expect(digits(text)).toEqual(['D1 7', 'D2 4', 'D3 1', 'D4 9']);
    expect(text).toContain('| D3 | 1 | EX-06 · EXT 2 Viktor Lind · 21:14:05Z · “It ends in one nine.” |');
    expect(text).toContain('## 4. VERIFIED 8-MINUTE TIMELINE CONTRADICTION (21:22 UTC vs 21:30 UTC)');
    expect(text).toContain('Lind claims Pier 2 until 21:30. Tape 4 was wiped at 21:22');
    for (const line of [
      '- **Channels patched:** 4 of 4 · EXT 0, 1, 2, 3', '- **Barge-in interrupts handled:** 1',
      '- **DTMF digits verified:** 4/4 safe · 7 keys sent', '- **Total wire time:** 01:15 over 1 call',
      '- **Transport:** Browser simulator · no Twilio signature',
    ]) expect(text).toContain(line);
    expect(text).not.toContain('1237419');
  });

  it('quotes the cable in French as heard, with the English beside it', () => {
    const text = read(brief(solvedSnapshot()));
    expect(text).toContain('**FR** · heard on the wire · EXT 1 · 21:14:02Z\n\n'
      + '> Code soixante-quatorze. Déroutez le Valiant vers le secteur de la balise.');
    expect(text).toContain(`**EN** · station translation, not heard on this line\n\n> ${CABLE_ON_FILE['en-US']}`);
    // The sentence after the order is not part of the cable.
    expect(CABLE_FR).toContain('dernière transmission');
    expect(text).not.toContain('dernière transmission');
  });

  it('turns the pair round when the caller heard the cable in English', () => {
    const english = wireTurn(2, '1', 'The French coastguard cable said code seventy-four. It ordered the Valiant to Beacon Sector. That is all.');
    const text = read(brief(caseSnapshot(['french_cable'], { turns: [english] })));
    expect(text).toContain(`**FR** · station translation, not heard on this line\n\n> ${CABLE_ON_FILE['fr-FR']}`);
    expect(text).toContain('**EN** · heard on the wire · EXT 1 · 21:14:02Z\n\n'
      + '> The French coastguard cable said code seventy-four. It ordered the Valiant to Beacon Sector.\n');
  });

  it('quotes nothing from a cable the caller cut off before the code', () => {
    const cut = wireTurn(2, '1', 'Voici le câble', { language: 'fr-FR', cut: true, unheard_chars: 41 });
    const text = read(brief(caseSnapshot(['french_cable'], { turns: [cut] })));
    expect(digits(text)).toEqual(SEALED);
    expect(text).toContain('## 3. Moreau cable intercept (EN↔FR)\n\nNot yet on file.');
    expect(text).not.toContain('soixante-quatorze');
    // Asked again and heard out, the later line is the one quoted.
    const again = wireTurn(3, '1', CABLE_FR, { language: 'fr-FR' });
    const repeated = read(brief(caseSnapshot(['french_cable'], { turns: [cut, again] })));
    expect(repeated).toContain('**FR** · heard on the wire · EXT 1 · 21:14:03Z');
    expect(digits(repeated)).toEqual(['D1 7', 'D2 4', 'D3 SEALED', 'D4 SEALED']);
  });

  it('records the cross-examination and renumbers the wire summary after it', () => {
    const fresh = read(brief(caseSnapshot([])));
    expect(fresh).toContain('## 5. CROSS-EXAMINATION · NOT ATTEMPTED\n\nNo suspect has been cross-examined.');
    expect(fresh).toContain('## 6. ConversationRelay wire summary');
    const broken = read(brief(caseSnapshot(ALL_CLUES, {
      crossExam: { status: 'broken', attempts: 1, cited: ['tape4_erasure', 'viktor_alibi'], admissionTurn: 5 },
    })));
    expect(broken).toContain('## 5. CROSS-EXAMINATION BROKEN · LIND ADMITTED\n\n- EX-04 · tape4_erasure\n- EX-05 · viktor_alibi');
    expect(broken).toContain('**His admission** · “');
  });
});

describe('redaction', () => {
  const secrets = [
    '+12025550112', '+47 12 34 56 78', '(202) 555-0112', 'two zero two five five five zero one one two',
    `AC${'8'.repeat(32)}`, `CA${'4f'.repeat(16)}`, `SK${'2'.repeat(32)}`, '9f'.repeat(16),
    `sk-proj-${'a1B2'.repeat(8)}`, `sk-ant-api03-${'c3D4_'.repeat(6)}`, `AIza${'e5F6g'.repeat(7)}`,
    'eyJhbGciOiJIUzI1NiJ9.eyJpc3MiOiJmaXh0dXJlIn0.c2lnbmF0dXJl', 'Bearer abcdef123456.ghijkl',
    'https://user:hunter2pass@station.example',
  ];
  const fragments = [
    '0112', '56 78', 'five five five', '88888888', '4f4f4f4f', '22222222', '9f9f9f9f', 'a1B2a1B2', 'c3D4_c3D4',
    'e5F6g', 'c2lnbmF0dXJl', 'ghijkl', 'hunter2pass',
  ];

  it('masks phone numbers and Twilio and LLM tokens wherever a value can carry them', () => {
    for (const secret of secrets) expect(scrub(`x ${secret} y`), secret).toMatch(/\[(phone|redacted)\]/);
    const poisoned = `Code soixante-quatorze, ${secrets.join(' ; ')} ; Beacon`;
    const snapshot = caseSnapshot(['french_cable'], {
      turns: [wireTurn(1, '1', poisoned, { language: 'fr-FR' })],
    });
    snapshot.characters['1'].name = `Moreau ${secrets[0]}`;
    snapshot.clues[2] = { ...snapshot.clues[2], title: `Cable ${secrets[4]}`, description: `Call ${secrets[1]}` };
    const text = brief(snapshot);
    for (const fragment of fragments) expect(text, fragment).not.toContain(fragment);
    expect(read(text)).toContain('[phone]');
    expect(read(text)).toContain('[redacted]');
    // The evidence itself survives.
    expect(text).toContain('Code soixante-quatorze');
  });

  it('cannot be slipped past with invisible characters or line breaks', () => {
    for (const hidden of ['\u200b', '\u00ad', '\u2060', '\u202e', '\ufeff', '\u0000', '\n']) {
      const number = md(`+4${hidden}7 12 34${hidden} 56 78`);
      expect(number, JSON.stringify(hidden)).not.toMatch(/56 ?78/);
    }
    for (const hidden of ['\u200b', '\u00ad', '\u2060', '\u0000']) {
      const token = md(`sk-proj-a1B2a1B2${hidden}a1B2a1B2a1B2a1B2`);
      expect(token, JSON.stringify(hidden)).not.toContain('a1B2a1B2');
    }
    // Full-width and other scripts' digits are still a phone number.
    expect(md('\uff0b\uff14\uff17 \uff11\uff12 \uff13\uff14 \uff15\uff16 \uff17\uff18')).toBe('\\[phone\\]');
    expect(md('\u0664\u0667\u0661\u0662\u0663\u0664\u0665\u0666')).toBe('\\[phone\\]');
  });

  it('leaves clock times, exhibit codes and file references alone', () => {
    const plain = 'EX-03 · 21:14:02Z · HMCG/STN9/87-11/VALIANT · November 1987 · 4/4 safe · 1:01:40';
    expect(scrub(plain)).toBe(plain);
  });

  it('never names the session or the caller hash, which would open the case', async () => {
    const hash = 'b7'.repeat(32);
    const snapshot = { ...solvedSnapshot(), sessionId: hash };
    const saved: string[][] = [];
    await exportCaseBrief(snapshot, {
      now: () => NOW, save: (file: string, body: string, kind: string) => void saved.push([file, body, kind]),
    });
    const [name, text, type] = saved[0];
    expect(name).toBe(`station9-brief-${await caseRef(hash)}.md`);
    expect(name).toMatch(/^station9-brief-case-[0-9a-f]{12}\.md$/);
    expect(type).toBe(BRIEF_TYPE);
    expect(`${name}${text}`).not.toContain(hash);
    expect(text).toContain(`- **Case:** ${await caseRef(hash)}`);
  });

  it('does not mistake an all-digit case reference for a phone number', () => {
    expect(buildCaseBrief(caseSnapshot([]), NOW, 'case-123456789012')).toContain('- **Case:** case-123456789012');
    expect(caseBriefFileName('case-../../etc')).toBe('station9-brief-case-etc.md');
  });
});

describe('Markdown injection', () => {
  const attack = '**bold** _em_ `code` [link](javascript:alert(1)) ![img](https://evil.example/x.png) '
    + '<script>alert(1)</script> | cell |\n# Heading\n\n- item\n```\nfence www.evil.example a@evil.example &amp;';

  it('leaves no live syntax, markup or link in a value', () => {
    const safe = md(attack);
    expect(safe).not.toContain('\n');
    expect(safe).not.toMatch(/<|>/);
    // Every character that could start emphasis, code, a link or a table cell is escaped.
    expect(safe.replace(/\\./g, '')).not.toMatch(/[*_`[\]|]/);
    expect(safe).not.toMatch(/https:\/\/|www\.evil|a@evil/);
    expect(safe).toContain('&amp;amp;');
  });

  it('keeps a value that opens like a block marker as text', () => {
    expect(['# h', '- item', '+ item', '= rule', '1. one', '2) two', '---'].map(md)).toEqual(
      ['\\# h', '\\- item', '\\+ item', '\\= rule', '1\\. one', '2\\) two', '\\---']);
    expect(md('> quote')).toBe('&gt; quote');
  });

  it('drops control, zero-width and direction-override characters', () => {
    expect(md('a\u0000b\u202ec\u200bd\u2066e\r\n\tf\u2028g')).toBe('abcde f g');
  });

  it('cannot add a line, row or heading to the brief', () => {
    const snapshot = caseSnapshot(['french_cable', 'logbook_gap'], {
      turns: [wireTurn(1, '1', `Code 74 ${attack}`, { language: 'fr-FR' })],
    });
    const clean = brief(snapshot);
    snapshot.clues[0] = { ...snapshot.clues[0], title: attack, description: attack };
    snapshot.characters['1'].name = attack;
    const poisoned = brief(snapshot);
    expect(poisoned.split('\n')).toHaveLength(clean.split('\n').length);
    const structure = (markdown: string) => markdown.split('\n').filter((line) => /^(#|\|)/.test(line))
      .map((line) => line.split(/(?<!\\)\|/).length);
    expect(structure(poisoned)).toEqual(structure(clean));
    // No raw tag, no code fence, and no `](` that would still close a link.
    expect(poisoned).not.toMatch(/<script|^```|(?<!\\)\]\(/m);
  });
});

describe('dossier action bar', () => {
  const toolbar = (snapshot: Snapshot | null) => {
    const html = renderToStaticMarkup(createElement(CaseDossier, { snapshot, onClose: () => undefined }));
    return html.slice(html.indexOf('dossier-toolbar'), html.indexOf('dossier-scroll'));
  };

  it('offers the Markdown brief beside Print, once there is a case', () => {
    const bar = toolbar(caseSnapshot([]));
    expect(bar.indexOf('Print A4 Dossier')).toBeGreaterThan(-1);
    expect(bar.indexOf('Export Case Brief (.md)')).toBeGreaterThan(bar.indexOf('Print A4 Dossier'));
    expect(bar.match(/<button[^>]*>Export Case Brief \(\.md\)<\/button>/)?.[0]).not.toContain('disabled');
    expect(toolbar(null).match(/<button[^>]*>Export Case Brief \(\.md\)<\/button>/)?.[0]).toContain('disabled=""');
  });
});
