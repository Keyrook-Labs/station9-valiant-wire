import { DEMO_STEPS, type DemoStatus } from '../demo';

/** Compact progress rail for the guided replay, shown in the intercept panel head. */
export function DemoStrip({ step, status }: { step: number; status: DemoStatus }) {
  const label = status === 'solved' ? 'CASE SOLVED' : status === 'stalled' ? 'REPLAY HELD' : 'GUIDED REPLAY';
  return (
    <div className={`demo-strip ${status}`} role="status" aria-label={`Guided replay: ${label}`}>
      <span className="engraved">{label}</span>
      <ol>
        {DEMO_STEPS.map((item, index) => (
          <li key={item.label} title={item.detail}
            className={index < step ? 'done' : index === step ? 'current' : ''}
            aria-current={index === step ? 'step' : undefined}>
            <i aria-hidden="true" />{index + 1} {item.label}
          </li>
        ))}
      </ol>
    </div>
  );
}
