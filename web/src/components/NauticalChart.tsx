import type { KeyboardEvent, ReactNode } from 'react';
import type { Clue } from '../types';

/** Chart feature plotted for each clue id the server can unlock. */
export const CHART_PLOTS: Record<string, string> = {
  logbook_gap: 'Radar blackout, 21:14 to 21:20',
  manifest_weight: 'Unlisted 4 t crate, Bergen',
  french_cable: 'Coastguard cable bearing to Beacon Sector 74',
  tape4_erasure: 'Tape 4 wiped at Station 9, 21:22',
  viktor_alibi: 'Pier 2, claimed until 21:30',
  vault_suffix: 'Backup reel digits ··19',
  blackbox_tape4: 'MV Valiant diversion course',
};

/** The chart features to illuminate, in unlock order, ignoring ids the chart does not know. */
export function plotted(unlocked: readonly string[]): string[] {
  return unlocked.filter((id, index) => id in CHART_PLOTS && unlocked.indexOf(id) === index);
}

export type Point = readonly [number, number];

export const CHART_WIDTH = 260;
export const CHART_HEIGHT = 300;
const STATION: Point = [118, 190];
const BERGEN: Point = [206, 121];
const PIER: Point = [205, 108];
const CRATE: Point = [190, 113];
const BEACON: Point = [62, 84];
const RELAY: Point = [8, 292];
/** Station 9 radar range ring, also the radius of the sweep. */
export const RADAR_RANGE = 42;

/** MV Valiant's dead-reckoning fixes out of Bergen, ending at the last radar return. */
export const DR_FIXES: { at: Point; time: string }[] = [
  { at: BERGEN, time: '2015' },
  { at: [184, 124], time: '2040' },
  { at: [165, 133], time: '2100' },
  { at: [149, 145], time: '2114' },
];
/** Dead-reckoned position at the 21:20 distress call, after six minutes with no radar return. */
export const DISTRESS: Point = [134, 160];

/** Label metrics for the 5.8 px mono callouts: 0.6 em advance plus 0.05 em tracking. */
export const LABEL_CHAR = 3.8;
export const LABEL_LINE = 7;
const LABEL_CAP = 5;

export interface Callout {
  n: string;
  /** Where the pin sits on the chart. */
  pin: Point;
  /** Baseline of the first label line. */
  label: Point;
  anchor: 'start' | 'end';
  lines: string[];
  alarm?: boolean;
}

/** One numbered pin and callout per clue, placed so no two labels touch. */
export const CALLOUTS: Record<string, Callout> = {
  logbook_gap: { n: '01', pin: DR_FIXES[3].at, label: [155, 156], anchor: 'start', lines: ['RADAR DARK', '21:14 → 21:20'], alarm: true },
  manifest_weight: { n: '02', pin: CRATE, label: [184, 116], anchor: 'end', lines: ['4 t CRATE'] },
  french_cable: { n: '03', pin: BEACON, label: [71, 80], anchor: 'start', lines: ['BEACON 74'] },
  tape4_erasure: { n: '04', pin: [111, 197], label: [104, 200], anchor: 'end', lines: ['T4 WIPED 21:22'], alarm: true },
  viktor_alibi: { n: '05', pin: PIER, label: [199, 99], anchor: 'end', lines: ['PIER 2 · 21:30?'] },
  vault_suffix: { n: '06', pin: [111, 183], label: [104, 186], anchor: 'end', lines: ['REEL ··19'] },
  blackbox_tape4: { n: '07', pin: [104, 124], label: [112, 124], anchor: 'start', lines: ['DIVERTED'], alarm: true },
};

export interface Box { x0: number; y0: number; x1: number; y1: number }

/** Approximate ink box of a callout label, number included. */
export function labelBox(callout: Callout): Box {
  const chars = Math.max(...callout.lines.map((line, index) => line.length + (index === 0 ? callout.n.length + 1 : 0)));
  const width = chars * LABEL_CHAR;
  const [x, y] = callout.label;
  const x0 = callout.anchor === 'end' ? x - width : x;
  return { x0, y0: y - LABEL_CAP, x1: x0 + width, y1: y + (callout.lines.length - 1) * LABEL_LINE + 1.5 };
}

/** Fixed chart lettering the callouts must stay clear of. */
export const FIXED_LABELS: Record<string, Box> = {
  cartouche: { x0: 56, y0: 6, x1: 152, y1: 24 },
  station: { x0: 124, y0: 186, x1: 160, y1: 194 },
  track: { x0: 176, y0: 141, x1: 204, y1: 147 },
  rose: { x0: 205, y0: 248, x1: 239, y1: 285 },
};

export function overlaps(a: Box, b: Box): boolean {
  return a.x0 < b.x1 && b.x0 < a.x1 && a.y0 < b.y1 && b.y0 < a.y1;
}

/** Where a callout's leader meets its label: the label edge nearest the pin. */
function leaderEnd(callout: Callout): Point {
  const box = labelBox(callout);
  const x = callout.anchor === 'end' ? box.x1 + 1.5 : box.x0 - 1.5;
  return [x, Math.min(Math.max(callout.pin[1], box.y0 + 1), box.y1 - 1)];
}

const COAST = 'M260 0 L229 0 L224 14 L231 24 L219 37 L226 48 L214 58 L222 70 L209 82 L218 92 L206 104 '
  + 'L213 112 L203 121 L212 131 L204 143 L215 152 L208 166 L219 178 L212 192 L223 204 L217 220 L228 236 '
  + 'L222 252 L233 268 L229 286 L236 300 L260 300 Z';
const ISLANDS = 'M194 92 l6 -3 l3 5 l-5 4 Z M30 22 l9 -6 l6 4 l-2 10 l-8 3 l-6 -4 Z';
const FILED_COURSE = `M${BERGEN[0]} ${BERGEN[1]} Q196 210 160 296`;
const DIVERSION = `M${DISTRESS[0]} ${DISTRESS[1]} Q104 120 ${BEACON[0] + 6} ${BEACON[1] + 9}`;
const SWEEP_WEDGE = (() => {
  const angle = (32 * Math.PI) / 180;
  const x = -RADAR_RANGE * Math.sin(angle);
  const y = -RADAR_RANGE * Math.cos(angle);
  return `M0 0 L0 ${-RADAR_RANGE} A${RADAR_RANGE} ${RADAR_RANGE} 0 0 0 ${x.toFixed(2)} ${y.toFixed(2)} Z`;
})();

function Layer({ id, lit, children }: { id: string; lit: Set<string>; children: ReactNode }) {
  return <g className={`plot${lit.has(id) ? ' lit' : ''}`} data-plot={id}>{children}</g>;
}

/** A plotted callout is a button: it picks its clue on the case ledger. */
function CalloutMark({ callout, id, picked, onPick }: {
  callout: Callout; id: string; picked: boolean; onPick?: (id: string) => void;
}) {
  const [px, py] = callout.pin;
  const [lx, ly] = callout.label;
  const [ex, ey] = leaderEnd(callout);
  const press = (event: KeyboardEvent) => {
    if (event.key !== 'Enter' && event.key !== ' ') return;
    event.preventDefault();
    onPick?.(id);
  };
  return (
    <g
      className={`callout${callout.alarm ? ' alarm' : ''}`}
      {...(onPick && {
        role: 'button', tabIndex: 0, 'data-pin': id, 'aria-current': picked || undefined,
        'aria-label': `Clue ${callout.n}: ${CHART_PLOTS[id]}`, onClick: () => onPick(id), onKeyDown: press,
      })}
    >
      {onPick && <circle cx={px} cy={py} r="7" className="pin-hit" />}
      <line x1={px} y1={py} x2={ex} y2={ey} className="leader" />
      <g transform={`translate(${px} ${py})`}>
        <g className="pin-mark">
          <circle r="2.3" />
          <path d="M-4 0 h1.6 M2.4 0 h1.6 M0 -4 v1.6 M0 2.4 v1.6" />
          <circle r="0.7" className="pin-dot" />
        </g>
      </g>
      <text x={lx} y={ly} textAnchor={callout.anchor} className="pin-label">
        <tspan className="pin-no">{callout.n}</tspan> {callout.lines[0]}
        {callout.lines.slice(1).map((line) => <tspan key={line} x={lx} dy={LABEL_LINE}>{line}</tspan>)}
      </text>
    </g>
  );
}

/** Brass highlighter over the picked clue's label and a pulse on its pin, drawn above every callout. */
function PinFocus({ callout }: { callout: Callout }) {
  const [px, py] = callout.pin;
  const box = labelBox(callout);
  return (
    <g className="pin-focus" aria-hidden="true">
      <rect x={box.x0 - 1.5} y={box.y0 - 1.5} width={box.x1 - box.x0 + 3} height={box.y1 - box.y0 + 2.5}
        rx="1" className="label-ink" />
      <circle cx={px} cy={py} r="6" className="pin-pulse" />
      <circle cx={px} cy={py} r="6" className="pin-ring" />
    </g>
  );
}

export function NauticalChart({ clues, active = false, selected = null, take = 0, onPick }: {
  clues: Clue[];
  active?: boolean;
  selected?: string | null;
  /** Changes on every pick, so the pulse restarts. */
  take?: number;
  onPick?: (id: string) => void;
}) {
  const lit = new Set(plotted(clues.filter((clue) => clue.unlocked).map((clue) => clue.id)));
  const total = clues.length || Object.keys(CHART_PLOTS).length;
  const [sx, sy] = STATION;
  const track = DR_FIXES.map(({ at }, index) => `${index ? 'L' : 'M'}${at[0]} ${at[1]}`).join(' ');
  const [lastX, lastY] = DR_FIXES[DR_FIXES.length - 1].at;

  return (
    <section className="chart" aria-label="North Sea sector chart">
      <div className="panel-head">
        <h2>Sector chart</h2>
        <span className="mono">{lit.size}/{total} plotted</span>
      </div>
      <svg viewBox={`0 0 ${CHART_WIDTH} ${CHART_HEIGHT}`} preserveAspectRatio="xMidYMid meet"
        role={onPick && lit.size ? 'group' : 'img'}
        aria-label={lit.size ? `Plotted: ${[...lit].map((id) => CHART_PLOTS[id]).join('; ')}` : 'No findings plotted yet'}>
        <rect width={CHART_WIDTH} height={CHART_HEIGHT} className="sea" />
        <g className="graticule">
          {[40, 120, 200, 280].map((y) => <line key={y} x1="0" x2={CHART_WIDTH} y1={y} y2={y} />)}
          {[30, 90, 150, 210].map((x) => <line key={x} y1="0" y2={CHART_HEIGHT} x1={x} x2={x} />)}
        </g>
        <g className="graticule-labels">
          {['61°N', '60°N', '59°N', '58°N'].map((label, i) => <text key={label} x="3" y={38 + i * 80}>{label}</text>)}
          {['1°E', '2°E', '3°E', '4°E'].map((label, i) => <text key={label} x={32 + i * 60} y="297">{label}</text>)}
        </g>
        <g className="soundings">
          {[[70, 146, '112'], [160, 60, '96'], [92, 250, '78'], [176, 262, '64'], [34, 160, '120']].map(([x, y, d]) => (
            <text key={`${x}-${y}`} x={x} y={y}>{d}</text>
          ))}
        </g>
        <path d={COAST} className="land" />
        <path d={ISLANDS} className="land" />
        <text x="238" y="64" className="land-label" transform="rotate(90 238 64)">NORGE</text>

        <path d={FILED_COURSE} className="filed-course" />
        <text x="171" y="246" className="faint-label" transform="rotate(-68 171 246)">filed course</text>

        <circle cx={sx} cy={sy} r={RADAR_RANGE} className="range-ring" />
        {active && (
          <g transform={`translate(${sx} ${sy})`} aria-hidden="true">
            <g className="sweep" data-sweep>
              <path d={SWEEP_WEDGE} className="sweep-wedge" />
              <line x1="0" y1="0" x2="0" y2={-RADAR_RANGE} className="sweep-line" />
            </g>
          </g>
        )}

        <g className="dr-track" aria-hidden="true">
          <path d={track} className="dr-line" />
          {DR_FIXES.slice(1, -1).map(({ at, time }) => (
            <g key={time}>
              <circle cx={at[0]} cy={at[1]} r="1.3" className="dr-fix" />
              <text x={at[0] + 2} y={at[1] + 8} textAnchor="middle" className="dr-time">{time}</text>
            </g>
          ))}
          <text x="203" y="146" className="faint-label dr-name" textAnchor="end">Valiant DR</text>
        </g>

        <Layer id="logbook_gap" lit={lit}>
          <circle cx={sx} cy={sy} r={RADAR_RANGE} className="perimeter" />
          <line x1={lastX} y1={lastY} x2={DISTRESS[0]} y2={DISTRESS[1]} className="gap" />
          <circle cx={DISTRESS[0]} cy={DISTRESS[1]} r="2.6" className="distress" />
        </Layer>
        <Layer id="manifest_weight" lit={lit}>
          <rect x={CRATE[0] - 4} y={CRATE[1] - 3} width="8" height="6" className="crate" />
          <line x1={CRATE[0] + 4} y1={CRATE[1] + 2} x2={BERGEN[0] - 3} y2={BERGEN[1] - 1} className="leader" />
        </Layer>
        <Layer id="french_cable" lit={lit}>
          <line x1={RELAY[0]} y1={RELAY[1]} x2={BEACON[0]} y2={BEACON[1]} className="bearing" />
          <text x="22" y="236" className="pin-label" transform="rotate(-75.4 22 236)">CG RELAY · CODE 74</text>
          <path d={`M${BEACON[0]} ${BEACON[1] - 7} l7 7 l-7 7 l-7 -7 Z`} className="waypoint" />
        </Layer>
        <Layer id="tape4_erasure" lit={lit}>
          <path d={`M${sx - 4} ${sy - 4} l8 8 m0 -8 l-8 8`} className="strike" />
        </Layer>
        <Layer id="blackbox_tape4" lit={lit}>
          <path d={DIVERSION} className="diversion" />
        </Layer>

        <circle cx={BERGEN[0]} cy={BERGEN[1]} r="3.2" className="harbor" />
        <text x={BERGEN[0] + 7} y={BERGEN[1] + 3} className="place on-land">Bergen</text>
        <path d={`M${sx} ${sy - 7} l4 9 h-8 Z`} className="tower" />
        <circle cx={sx} cy={sy + 4} r="1.6" className="tower-lamp" />
        <text x={sx + 7} y={sy + 2} className="place">Station 9</text>

        {Object.entries(CALLOUTS).map(([id, callout]) => (
          <Layer key={id} id={id} lit={lit}>
            <CalloutMark id={id} callout={callout} picked={selected === id} onPick={lit.has(id) ? onPick : undefined} />
          </Layer>
        ))}
        {selected && lit.has(selected) && <PinFocus key={`${selected}-${take}`} callout={CALLOUTS[selected]} />}

        <g className="rose" transform="translate(222 268)">
          <circle r="15" />
          <path d="M0 -14 L3 0 L0 14 L-3 0 Z" />
          <text y="-17" textAnchor="middle">N</text>
        </g>
        <g className="cartouche">
          <text x="58" y="13">NORTH SEA · SECTOR 9</text>
          <text x="58" y="22">Admiralty sheet 1987 · fathoms</text>
        </g>
      </svg>
    </section>
  );
}
