import * as P from '@radix-ui/react-popover';
import type { ReactNode } from 'react';

export function Popover({ trigger, children, label }: { trigger: ReactNode; children: ReactNode; label: string }) {
  return (
    <P.Root>
      <P.Trigger asChild>{trigger}</P.Trigger>
      <P.Portal>
        <P.Content
          aria-label={label}
          sideOffset={6}
          collisionPadding={16}
          className="z-50 w-[min(340px,calc(100vw-32px))] rounded-card border border-border bg-surface-2 p-3 text-sm shadow-xl"
        >
          {children}
          <P.Arrow className="fill-surface-2" />
        </P.Content>
      </P.Portal>
    </P.Root>
  );
}
