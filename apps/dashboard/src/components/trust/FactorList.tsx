export function FactorList({ factors }: { factors: Array<{ sentence: string; effect: string }> }) {
  if (factors.length === 0) return <p className="text-sm text-muted">No strong factors either way yet.</p>;
  return (
    <ul className="flex flex-col gap-1.5">
      {factors.map((f, i) => {
        const pos = f.effect === '+';
        return (
          <li key={i} className="flex gap-2 text-sm">
            <span
              className={`mono w-4 shrink-0 font-bold ${pos ? 'text-ok' : 'text-danger'}`}
              aria-label={pos ? 'raises the score' : 'lowers the score'}
            >
              {pos ? '+' : '−'}
            </span>
            <span>{f.sentence}</span>
          </li>
        );
      })}
    </ul>
  );
}
