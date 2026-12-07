/** AmountInput: text in, `^\d+(\.\d{1,6})?$` validated, bigint out (null while invalid). */
import { useId, useState } from 'react';
import { parseAmountInput } from '../../lib/amount.ts';

export function AmountInput({
  label,
  onChange,
  decimals = 6,
  symbol = 'tUSD8',
  defaultValue = '',
  max,
  hint,
  name,
}: {
  label: string;
  onChange: (atomic: bigint | null) => void;
  decimals?: number;
  symbol?: string;
  defaultValue?: string;
  /** optional upper bound in atomic units */
  max?: bigint;
  hint?: string;
  name?: string;
}) {
  const id = useId();
  const [text, setText] = useState(defaultValue);
  const [touched, setTouched] = useState(false);
  const parsed = parseAmountInput(text, decimals);
  const error = !parsed.ok
    ? parsed.error
    : max !== undefined && parsed.atomic > max
      ? 'More than the available amount.'
      : null;
  const show = touched && error;
  return (
    <div>
      <label htmlFor={id} className="label">
        {label}
      </label>
      <div className="relative">
        <input
          id={id}
          name={name}
          className={`input mono pr-16 text-right ${show ? 'border-danger' : ''}`}
          inputMode="decimal"
          autoComplete="off"
          placeholder="0.0"
          value={text}
          aria-invalid={show ? true : undefined}
          aria-describedby={`${id}-msg`}
          onBlur={() => setTouched(true)}
          onChange={(e) => {
            const t = e.target.value;
            setText(t);
            setTouched(true);
            const p = parseAmountInput(t, decimals);
            onChange(p.ok && (max === undefined || p.atomic <= max) ? p.atomic : null);
          }}
        />
        <span className="mono pointer-events-none absolute right-3 top-1/2 -translate-y-1/2 text-xs text-muted">
          {symbol}
        </span>
      </div>
      <p
        id={`${id}-msg`}
        className={`mt-1 text-xs ${show ? 'text-danger' : 'text-muted'}`}
        role={show ? 'alert' : undefined}
      >
        {show ? error : (hint ?? `Up to ${decimals} decimals.`)}
      </p>
    </div>
  );
}
