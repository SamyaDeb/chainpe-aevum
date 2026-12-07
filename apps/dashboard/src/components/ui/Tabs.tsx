import * as T from '@radix-ui/react-tabs';
import type { ReactNode } from 'react';

export function Tabs({
  tabs,
  value,
  onValueChange,
  label,
}: {
  tabs: Array<{ value: string; label: string; content: ReactNode }>;
  value?: string;
  onValueChange?: (v: string) => void;
  label: string;
}) {
  return (
    <T.Root
      defaultValue={tabs[0]?.value}
      {...(value !== undefined ? { value } : {})}
      {...(onValueChange ? { onValueChange } : {})}
    >
      <T.List aria-label={label} className="flex gap-1 border-b border-border">
        {tabs.map((t) => (
          <T.Trigger
            key={t.value}
            value={t.value}
            className="-mb-px border-b-2 border-transparent px-3 py-2 text-sm text-muted data-[state=active]:border-accent data-[state=active]:text-text"
          >
            {t.label}
          </T.Trigger>
        ))}
      </T.List>
      {tabs.map((t) => (
        <T.Content key={t.value} value={t.value} className="pt-4">
          {t.content}
        </T.Content>
      ))}
    </T.Root>
  );
}
