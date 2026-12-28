import type { DigitProof } from '../provenance';

function describe(proof: DigitProof): string {
  if (proof.status === 'sealed') return `${proof.slot}: sealed, no intercept on file`;
  if (proof.status === 'unproven') return `${proof.slot}: ${proof.digit}, keyed with no intercept on file`;
  return `${proof.slot}: ${proof.digit}, ${proof.exhibit} from extension ${proof.extension}, ${proof.witness}`;
}

/** Four hardware cells, one per safe digit. A lit cell picks the clue that proves it. */
export function LockProofs({ proofs, selected = null, onPick }: {
  proofs: DigitProof[];
  selected?: string | null;
  onPick?: (clue: string) => void;
}) {
  const proven = proofs.filter((proof) => proof.status === 'proven').length;
  return (
    <section className="proofs" aria-label="Safe digit provenance">
      <p className="proofs-head">
        <span className="engraved">LOCK<br />PROOFS</span>
        <span className="mono" role="status" title="Safe digits proven by an intercept">{proven}/4</span>
      </p>
      <ol>
        {proofs.map((proof) => (
          <li key={proof.slot}>
            <button
              type="button"
              className={`proof ${proof.status}${proof.status === 'proven' && selected === proof.clue ? ' picked' : ''}`}
              data-slot={proof.slot}
              disabled={proof.status !== 'proven'}
              aria-current={(proof.status === 'proven' && selected === proof.clue) || undefined}
              aria-label={describe(proof)}
              title={proof.quote ? `“${proof.quote}”` : describe(proof)}
              onClick={() => onPick?.(proof.clue)}
            >
              <span className="proof-digit">{proof.digit ?? '?'}</span>
              <span className="proof-meta">
                <span>
                  <span className="proof-slot">{proof.slot}</span>
                  {proof.status === 'proven' && <span className="proof-exhibit">{proof.exhibit}</span>}
                </span>
                {proof.status === 'proven' ? (
                  <>
                    <span className="proof-source">EXT {proof.extension}</span>
                    <span className="proof-source">{proof.witness}</span>
                  </>
                ) : (
                  <span className="proof-source">{proof.status === 'sealed' ? 'SEALED' : 'NO PROOF'}</span>
                )}
              </span>
            </button>
          </li>
        ))}
      </ol>
    </section>
  );
}
