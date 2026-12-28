import { useEffect, useRef, type Ref } from 'react';
import type { ScopeMode } from '../useStation';

export const VU_MIN_DB = -20;
export const VU_MAX_DB = 3;
const SWEEP = 46;
/** Length of the reverse reel jolt and the VU peg on a cut-in. */
export const JOLT_MS = 350;

const CAPTIONS: Record<ScopeMode, string> = {
  idle: 'Transport stopped',
  ringing: 'Ringing',
  speaking: 'Recording incoming speech',
  listening: 'Line open',
  interrupted: 'Cut in, tail rolled back',
};

/** Needle angle in degrees from vertical. The scale is linear in amplitude, like a real VU meter. */
export function needleAngle(db: number): number {
  const level = Math.min(VU_MAX_DB, Math.max(VU_MIN_DB, db));
  const amplitude = (value: number) => 10 ** (value / 20);
  const position = (amplitude(level) - amplitude(VU_MIN_DB)) / (amplitude(VU_MAX_DB) - amplitude(VU_MIN_DB));
  return -SWEEP + position * 2 * SWEEP;
}

/** Supply reel speed in degrees per second. A cut-in jolts the reels backwards, then stops them. */
export function reelSpeed(mode: ScopeMode, sinceMs: number): number {
  if (mode === 'speaking') return 210;
  if (mode === 'interrupted') return sinceMs < JOLT_MS ? -540 : 0;
  return 0;
}

/** Signal level in dB for the call phase, `t` in seconds. */
export function vuLevel(mode: ScopeMode, t: number, sinceMs: number): number {
  switch (mode) {
    case 'speaking':
      return -7 + 5 * Math.sin(t * 7.3) * Math.sin(t * 3.1) + 2.5 * Math.sin(t * 17.9);
    case 'ringing':
      return t % 1.2 < 0.7 ? -5 + 1.5 * Math.sin(t * 40) : VU_MIN_DB;
    case 'listening':
      return -16 + 1.2 * Math.sin(t * 5);
    case 'interrupted':
      return sinceMs < JOLT_MS ? VU_MAX_DB : VU_MIN_DB;
    default:
      return VU_MIN_DB;
  }
}

function sample(mode: ScopeMode, x: number, t: number): number {
  switch (mode) {
    case 'ringing':
      return (t % 1.2 < 0.7 ? 0.55 : 0.02) * Math.sin(x * 70 - t * 30) * Math.sin(x * 9);
    case 'speaking': {
      const envelope = 0.45 + 0.35 * Math.sin(t * 7.3 + x * 5) * Math.sin(t * 3.1);
      return envelope * Math.sin(Math.PI * x)
        * (0.6 * Math.sin(x * 38 - t * 14) + 0.3 * Math.sin(x * 91 + t * 23) + 0.2 * Math.sin(x * 17 - t * 5));
    }
    case 'listening':
      return 0.07 * Math.sin(x * 24 - t * 5) + 0.03 * Math.sin(x * 113 + t * 31);
    case 'interrupted':
      return x < 0.42 ? 0.6 * Math.sin(x * 60) * Math.sin(x * 11) : 0;
    default:
      return 0.012 * Math.sin(x * 140 + t * 9) * Math.sin(x * 13 - t);
  }
}

function trace(mode: ScopeMode, t: number): string {
  let d = '';
  for (let i = 0; i <= 60; i += 1) {
    const x = i / 60;
    d += `${i === 0 ? 'M' : 'L'}${(x * 100).toFixed(1)} ${(20 - sample(mode, x, t) * 18).toFixed(2)}`;
  }
  return d;
}

/** Annular sector, used for the three windows between a reel's spokes. */
function sector(cx: number, cy: number, r1: number, r2: number, from: number, to: number): string {
  const point = (r: number, deg: number) => {
    const a = ((deg - 90) * Math.PI) / 180;
    return `${(cx + r * Math.cos(a)).toFixed(2)} ${(cy + r * Math.sin(a)).toFixed(2)}`;
  };
  return `M${point(r2, from)} A${r2} ${r2} 0 0 1 ${point(r2, to)} L${point(r1, to)} A${r1} ${r1} 0 0 0 ${point(r1, from)} Z`;
}

function Reel({ cx, pack, spin }: { cx: number; pack: number; spin: Ref<SVGGElement> }) {
  const cy = 40;
  const r = 34;
  const disc = `M${cx - r} ${cy} a${r} ${r} 0 1 0 ${2 * r} 0 a${r} ${r} 0 1 0 ${-2 * r} 0 Z`;
  const windows = [0, 120, 240].map((start) => sector(cx, cy, 11, 30, start + 25, start + 95)).join(' ');
  return (
    <g>
      <circle cx={cx} cy={cy} r={r} fill="#0d0b09" />
      <circle cx={cx} cy={cy} r={pack} fill="url(#tape-pack)" />
      <g ref={spin}>
        <path d={`${disc} ${windows}`} fillRule="evenodd" fill="url(#aluminium)" stroke="#6d675e" strokeWidth="0.6" />
        <circle cx={cx} cy={cy} r={8} fill="#b9b3a7" stroke="#5f5a52" strokeWidth="0.8" />
        {[0, 120, 240].map((deg) => (
          <rect key={deg} x={cx - 1} y={cy - 8} width={2} height={3.4} fill="#3a352f"
            transform={`rotate(${deg} ${cx} ${cy})`} />
        ))}
        <circle cx={cx} cy={cy} r={2.6} fill="#2a2621" />
      </g>
    </g>
  );
}

const DB_MARKS = [-20, -10, -7, -5, -3, -2, -1, 0, 1, 2, 3];
const DB_LABELS = new Set([-20, -10, -7, -5, -3, 0, 3]);

function polar(r: number, deg: number): [number, number] {
  const a = (deg * Math.PI) / 180;
  return [60 + r * Math.sin(a), 74 - r * Math.cos(a)];
}

function VuFace({ needle }: { needle: Ref<SVGLineElement> }) {
  const [rx0, ry0] = polar(48, needleAngle(0));
  const [rx1, ry1] = polar(48, needleAngle(VU_MAX_DB));
  return (
    <svg className="vu" viewBox="0 0 120 76" aria-hidden="true">
      <rect x="0" y="0" width="120" height="76" rx="3" fill="url(#vu-face)" />
      <path d={`M${rx0} ${ry0} A48 48 0 0 1 ${rx1} ${ry1}`} fill="none" stroke="#a5281f" strokeWidth="3.4" />
      {DB_MARKS.map((db) => {
        const angle = needleAngle(db);
        const [x1, y1] = polar(DB_LABELS.has(db) ? 44 : 46, angle);
        const [x2, y2] = polar(50, angle);
        const [lx, ly] = polar(57, angle);
        return (
          <g key={db}>
            <line x1={x1} y1={y1} x2={x2} y2={y2} stroke={db > 0 ? '#a5281f' : '#3b2c19'} strokeWidth="0.8" />
            {DB_LABELS.has(db) && (
              <text x={lx} y={ly + 2} textAnchor="middle" className="vu-num" fill={db > 0 ? '#a5281f' : '#3b2c19'}>
                {db > 0 ? `+${db}` : db}
              </text>
            )}
          </g>
        );
      })}
      <text x="60" y="54" textAnchor="middle" className="vu-mark">VU</text>
      <circle cx="104" cy="11" r="2.4" className="vu-peak" />
      <text x="96" y="13" textAnchor="end" className="vu-num" fill="#3b2c19">PEAK</text>
      <line ref={needle} className="vu-needle" x1="60" y1="74" x2="60" y2="22" strokeWidth="1"
        transform={`rotate(${needleAngle(VU_MIN_DB)} 60 74)`} />
      <rect x="44" y="66" width="32" height="10" fill="#2a231b" />
      <circle cx="60" cy="74" r="3.2" fill="#1b1510" />
    </svg>
  );
}

/** `take` changes on every cut-in, so a second cut-in during the first still jolts the reels. */
export function TapeDeck({ mode, take = 0 }: { mode: ScopeMode; take?: number }) {
  const reelA = useRef<SVGGElement>(null);
  const reelB = useRef<SVGGElement>(null);
  const needle = useRef<SVGLineElement>(null);
  const wave = useRef<SVGPathElement>(null);
  const motion = useRef({ a: 0, b: 0, velocity: 0, needle: needleAngle(VU_MIN_DB), last: 0 });

  useEffect(() => {
    const still = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    const started = performance.now();
    const m = motion.current;
    const paint = () => {
      reelA.current?.setAttribute('transform', `rotate(${m.a.toFixed(2)} 42 40)`);
      reelB.current?.setAttribute('transform', `rotate(${m.b.toFixed(2)} 178 40)`);
      needle.current?.setAttribute('transform', `rotate(${m.needle.toFixed(2)} 60 74)`);
    };
    if (still) {
      m.needle = needleAngle(mode === 'speaking' ? -3 : mode === 'listening' ? -16
        : mode === 'interrupted' ? VU_MAX_DB : VU_MIN_DB);
      wave.current?.setAttribute('d', trace(mode, 0.4));
      paint();
      return;
    }
    let frame = 0;
    m.last = started;
    const step = (now: number) => {
      const dt = Math.min(64, now - m.last);
      m.last = now;
      const since = now - started;
      const target = reelSpeed(mode, since);
      if (mode === 'interrupted' && target < 0) m.velocity = target;
      else m.velocity += (target - m.velocity) * Math.min(1, dt / 220);
      if (Math.abs(m.velocity) < 0.5 && target === 0) m.velocity = 0;
      m.a = (m.a + (m.velocity * dt) / 1000) % 360;
      m.b = (m.b + (m.velocity * 1.32 * dt) / 1000) % 360;
      m.needle += (needleAngle(vuLevel(mode, now / 1000, since)) - m.needle) * Math.min(1, dt / 90);
      wave.current?.setAttribute('d', trace(mode, now / 1000));
      paint();
      frame = requestAnimationFrame(step);
    };
    frame = requestAnimationFrame(step);
    return () => cancelAnimationFrame(frame);
  }, [mode, take]);

  return (
    <figure className={`deck deck-${mode}`}>
      <i className="screw" /><i className="screw" /><i className="screw" /><i className="screw" />
      <div className="deck-window">
        <svg className="reels" viewBox="0 0 220 84" aria-hidden="true">
          <defs>
            <radialGradient id="aluminium" cx="40%" cy="35%" r="75%">
              <stop offset="0" stopColor="#e4e0d8" />
              <stop offset="0.55" stopColor="#a9a398" />
              <stop offset="1" stopColor="#77716a" />
            </radialGradient>
            <radialGradient id="tape-pack">
              <stop offset="0.3" stopColor="#3a2412" />
              <stop offset="1" stopColor="#6b4421" />
            </radialGradient>
            <radialGradient id="vu-face" cx="50%" cy="85%" r="90%">
              <stop offset="0" stopColor="#f3dca6" />
              <stop offset="0.7" stopColor="#dcb36a" />
              <stop offset="1" stopColor="#a87b3c" />
            </radialGradient>
          </defs>
          <path d="M42 70 L84 79 L110 81 L136 79 L178 62" fill="none" stroke="#7a4e24" strokeWidth="1.6" />
          <circle cx="84" cy="78" r="3" fill="#8f8a81" />
          <circle cx="136" cy="78" r="3" fill="#8f8a81" />
          <rect x="102" y="77" width="16" height="7" rx="1" fill="#4b463f" />
          <rect x="108" y="77" width="4" height="2" fill="#c9a56a" />
          <Reel cx={42} pack={30} spin={reelA} />
          <Reel cx={178} pack={22} spin={reelB} />
          <text x="110" y="20" textAnchor="middle" className="reel-tag">◂ REEL A</text>
          <text x="110" y="30" textAnchor="middle" className="reel-tag">REEL 04 ▸</text>
          <text x="110" y="46" textAnchor="middle" className="reel-speed">7½ IPS</text>
        </svg>
        <VuFace needle={needle} />
        <svg className="trace" viewBox="0 0 100 40" preserveAspectRatio="none" aria-hidden="true">
          <path d="M0 20 H100 M25 0 V40 M50 0 V40 M75 0 V40" stroke="rgba(229,154,50,0.14)" strokeWidth="1"
            vectorEffect="non-scaling-stroke" />
          <path ref={wave} d={trace(mode, 0.4)} fill="none" vectorEffect="non-scaling-stroke"
            stroke={mode === 'interrupted' ? '#e0574d' : '#f0a640'} strokeWidth="1.4" />
        </svg>
      </div>
      <figcaption>
        <span>Station 9 magnetic intercept recorder</span>
        <span aria-live="polite">{CAPTIONS[mode]}</span>
      </figcaption>
    </figure>
  );
}
