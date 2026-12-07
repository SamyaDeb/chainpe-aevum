/** Animates list items to their new position when the order changes (no layout jump on re-ranking, spec §3.4). */
import { useLayoutEffect, useRef } from 'react';

export function useFlip(keys: string[]) {
  const nodes = useRef(new Map<string, HTMLElement>());
  const last = useRef(new Map<string, DOMRect>());
  const order = keys.join('|');
  useLayoutEffect(() => {
    const next = new Map<string, DOMRect>();
    nodes.current.forEach((el, k) => next.set(k, el.getBoundingClientRect()));
    next.forEach((r, k) => {
      const prev = last.current.get(k);
      const el = nodes.current.get(k);
      if (!prev || !el || typeof el.animate !== 'function') return;
      const dy = prev.top - r.top;
      const dx = prev.left - r.left;
      if (dx || dy)
        el.animate([{ transform: `translate(${dx}px, ${dy}px)` }, { transform: 'none' }], {
          duration: 300,
          easing: 'ease-out',
        });
    });
    last.current = next;
  }, [order]);
  return (k: string) => (el: HTMLElement | null) => {
    if (el) nodes.current.set(k, el);
    else nodes.current.delete(k);
  };
}
