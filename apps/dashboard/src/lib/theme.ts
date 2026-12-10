/** Light (default) / dark theme: one attribute on <html>, remembered in localStorage. Tokens: src/styles/tokens.css. */
import { useState } from 'react';

export type Theme = 'light' | 'dark';
const KEY = 'chainpe.theme';

export function storedTheme(): Theme {
  try {
    return localStorage.getItem(KEY) === 'dark' ? 'dark' : 'light';
  } catch {
    return 'light';
  }
}

export function applyTheme(t: Theme) {
  document.documentElement.dataset.theme = t;
  try {
    localStorage.setItem(KEY, t);
  } catch {
    /* storage unavailable */
  }
}

export function useTheme() {
  const [theme, setTheme] = useState<Theme>(storedTheme);
  const toggle = () => {
    const next: Theme = theme === 'dark' ? 'light' : 'dark';
    applyTheme(next);
    setTheme(next);
  };
  return { theme, toggle };
}
