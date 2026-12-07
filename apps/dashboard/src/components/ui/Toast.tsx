/** Toasts (Radix). Used by useTx: pending (hash) → confirming (k/n) → confirmed (n/n) / failed. Money toasts never auto-dismiss. */
import * as T from '@radix-ui/react-toast';
import { createContext, useCallback, useContext, useMemo, useRef, useState, type ReactNode } from 'react';
import { Hash } from './Hash.tsx';

export type ToastTone = 'info' | 'ok' | 'danger';
export interface ToastData {
  title: string;
  body?: string;
  tone: ToastTone;
  hash?: string;
  sticky?: boolean;
}
interface ToastApi {
  show: (t: ToastData) => number;
  update: (id: number, t: Partial<ToastData>) => void;
}

const Ctx = createContext<ToastApi | null>(null);

export function ToastProvider({ children }: { children: ReactNode }) {
  const [items, setItems] = useState<Array<ToastData & { id: number; open: boolean }>>([]);
  const next = useRef(1);
  const show = useCallback((t: ToastData) => {
    const id = next.current++;
    setItems((xs) => [...xs.slice(-4), { ...t, id, open: true }]);
    return id;
  }, []);
  const update = useCallback((id: number, t: Partial<ToastData>) => {
    setItems((xs) => xs.map((x) => (x.id === id ? { ...x, ...t } : x)));
  }, []);
  const api = useMemo(() => ({ show, update }), [show, update]);
  const tone = { info: 'border-accent', ok: 'border-ok', danger: 'border-danger' } as const;
  return (
    <Ctx.Provider value={api}>
      <T.Provider swipeDirection="right">
        {children}
        {items.map((t) => (
          <T.Root
            key={t.id}
            open={t.open}
            duration={t.sticky || t.tone === 'info' ? Infinity : 8000}
            onOpenChange={(open) => setItems((xs) => xs.map((x) => (x.id === t.id ? { ...x, open } : x)))}
            className={`rounded-card border-l-4 ${tone[t.tone]} border border-border bg-surface-2 p-3 shadow-lg`}
            data-testid="toast"
            data-tone={t.tone}
          >
            <T.Title className="text-sm font-medium">{t.title}</T.Title>
            {t.body && <T.Description className="mt-1 text-sm text-muted">{t.body}</T.Description>}
            {t.hash && (
              <div className="mt-1 text-xs">
                <Hash value={t.hash} kind="tx" />
              </div>
            )}
            <T.Close className="absolute right-2 top-2 text-muted" aria-label="Dismiss">
              ×
            </T.Close>
          </T.Root>
        ))}
        <T.Viewport className="fixed bottom-20 right-4 z-50 flex w-[min(380px,calc(100vw-32px))] flex-col gap-2 md:bottom-4" />
      </T.Provider>
    </Ctx.Provider>
  );
}

export function useToast(): ToastApi {
  const t = useContext(Ctx);
  if (!t) throw new Error('useToast() outside <ToastProvider>');
  return t;
}
