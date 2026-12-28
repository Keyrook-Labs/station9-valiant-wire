import type { ReactNode } from 'react';
import type { Clue } from '../types';

/** Chart feature plotted for each clue id the server can unlock. */
export const CHART_PLOTS: Record<string, string> = {
  logbook_gap: 'Radar blackout perimeter, 21:14',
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

const COAST = 'M260 0 L229 0 L224 14 L231 24 L219 37 L226 48 L214 58 L222 70 L209 82 L218 92 L206 104 '
  + 'L213 112 L203 121 L212 131 L204 143 L215 152 L208 166 L219 178 L212 192 L223 204 L217 220 L228 236 '
  + 'L222 252 L233 268 L229 286 L236 300 L260 300 Z';
const ISLANDS = 'M194 110 l6 -3 l3 5 l-5 4 Z M196 136 l5 -2 l2 5 l-6 2 Z M30 22 l9 -6 l6 4 l-2 10 l-8 3 l-6 -4 Z';
const STATION: [number, number] = [126, 170];
const BERGEN: [number, number] = [206, 121];
const PIER: [number, number] = [201, 132];
const BEACON: [number, number] = [62, 84];
const RELAY: [number, number] = [8, 292];

function Layer({ id, lit, children }: { id: string; lit: Set<string>; children: ReactNode }) {
  return <g className={`plot${lit.has(id) ? ' lit' : ''}`} data-plot={id}>{children}</g>;
}

export function NauticalChart({ clues }: { clues: Clue[] }) {
  const lit = new Set(plotted(clues.filter((clue) => clue.unlocked).map((clue) => clue.id)));
  const total = clues.length || Object.keys(CHART_PLOTS).length;
  const [sx, sy] = STATION;

  return (
    <section className="chart" aria-label="North Sea sector chart">
      <div className="panel-head">
        <h2>Sector chart</h2>
        <span className="mono">{lit.size}/{total} plotted</span>
      </div>
      <svg viewBox="0 0 260 300" preserveAspectRatio="xMidYMid meet" role="img"
        aria-label={lit.size ? `Plotted: ${[...lit].map((id) => CHART_PLOTS[id]).join('; ')}` : 'No findings plotted yet'}>
        <rect width="260" height="300" className="sea" />
        <g className="graticule">
          {[40, 120, 200, 280].map((y) => <line key={y} x1="0" x2="260" y1={y} y2={y} />)}
          {[30, 90, 150, 210].map((x) => <line key={x} y1="0" y2="300" x1={x} x2={x} />)}
        </g>
        <g className="graticule-labels">
          {['61°N', '60°N', '59°N', '58°N'].map((label, i) => <text key={label} x="3" y={38 + i * 80}>{label}</text>)}
          {['1°E', '2°E', '3°E', '4°E'].map((label, i) => <text key={label} x={32 + i * 60} y="297">{label}</text>)}
        </g>
        <g className="soundings">
          {[[70, 140, '112'], [160, 60, '96'], [100, 240, '78'], [170, 220, '64'], [40, 190, '120']].map(([x, y, d]) => (
            <text key={`${x}-${y}`} x={x} y={y}>{d}</text>
          ))}
        </g>
        <path d={COAST} className="land" />
        <path d={ISLANDS} className="land" />
        <text x="238" y="64" className="land-label" transform="rotate(90 238 64)">NORGE</text>

        <path d={`M${BERGEN[0]} ${BERGEN[1]} Q150 210 70 286`} className="filed-course" />
        <text x="96" y="262" className="faint-label" transform="rotate(-48 96 262)">filed course</text>

        <Layer id="logbook_gap" lit={lit}>
          <circle cx={sx} cy={sy} r="44" className="perimeter" />
          <text x={sx} y={sy + 56} textAnchor="middle" className="pin-label">RADAR DARK 21:14</text>
        </Layer>
        <Layer id="manifest_weight" lit={lit}>
          <rect x={BERGEN[0] - 26} y={BERGEN[1] - 15} width="8" height="6" className="crate" />
          <text x={BERGEN[0] - 30} y={BERGEN[1] - 11} textAnchor="end" className="pin-label">4 t CRATE</text>
        </Layer>
        <Layer id="french_cable" lit={lit}>
          <line x1={RELAY[0]} y1={RELAY[1]} x2={BEACON[0]} y2={BEACON[1]} className="bearing" />
          <text x="20" y="214" className="pin-label" transform="rotate(-75 20 214)">CG RELAY · CODE 74</text>
          <path d={`M${BEACON[0]} ${BEACON[1] - 7} l7 7 l-7 7 l-7 -7 Z`} className="waypoint" />
          <text x={BEACON[0] + 10} y={BEACON[1] - 6} className="pin-label">BEACON SECTOR 74</text>
        </Layer>
        <Layer id="viktor_alibi" lit={lit}>
          <circle cx={PIER[0]} cy={PIER[1]} r="3" className="pin" />
          <text x={PIER[0] - 6} y={PIER[1] + 16} textAnchor="end" className="pin-label">PIER 2 · 21:30?</text>
        </Layer>
        <Layer id="tape4_erasure" lit={lit}>
          <path d={`M${sx - 12} ${sy - 18} l8 8 m0 -8 l-8 8`} className="strike" />
          <text x={sx - 16} y={sy - 20} textAnchor="end" className="pin-label alarm">T4 WIPED 21:22</text>
        </Layer>
        <Layer id="vault_suffix" lit={lit}>
          <text x={sx + 12} y={sy + 16} className="pin-label">REEL ··19</text>
        </Layer>
        <Layer id="blackbox_tape4" lit={lit}>
          <path d={`M${BERGEN[0]} ${BERGEN[1]} Q176 166 ${sx + 18} ${sy - 30} T${BEACON[0] + 4} ${BEACON[1] + 6}`}
            className="diversion" />
          <text x="150" y="104" className="pin-label alarm" transform="rotate(-28 150 104)">MV VALIANT DIVERTED</text>
        </Layer>

        <circle cx={BERGEN[0]} cy={BERGEN[1]} r="3.2" className="harbor" />
        <text x={BERGEN[0] - 6} y={BERGEN[1] + 3} textAnchor="end" className="place">Bergen</text>
        <path d={`M${sx} ${sy - 7} l4 9 h-8 Z`} className="tower" />
        <circle cx={sx} cy={sy + 4} r="1.6" className="tower-lamp" />
        <text x={sx + 7} y={sy + 2} className="place">Station 9</text>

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
