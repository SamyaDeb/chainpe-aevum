import type { Config } from 'tailwindcss';

// Colours are the CSS variables of src/styles/tokens.css, so a light theme only redefines the variables.
const v = (name: string) => `rgb(var(--${name}) / <alpha-value>)`;

export default {
  content: ['./index.html', './src/**/*.{ts,tsx}'],
  theme: {
    extend: {
      colors: {
        bg: v('bg'),
        surface: v('surface'),
        'surface-2': v('surface-2'),
        border: v('border'),
        'border-strong': v('border-strong'),
        text: v('text'),
        muted: v('muted'),
        accent: v('accent'),
        'on-accent': v('on-accent'),
        ok: v('band-normal'),
        warn: v('band-moderate'),
        low: v('band-low'),
        danger: v('band-restricted'),
        band: {
          normal: v('band-normal'),
          moderate: v('band-moderate'),
          low: v('band-low'),
          restricted: v('band-restricted'),
        },
      },
      fontFamily: {
        sans: ['"Instrument Sans Variable"', '"Instrument Sans"', 'system-ui', 'sans-serif'],
        serif: ['"Instrument Serif"', 'Georgia', 'serif'],
        mono: ['"JetBrains Mono"', 'ui-monospace', 'monospace'],
      },
      fontSize: { base: ['14px', '20px'] },
      borderRadius: { card: '10px', input: '6px' },
      height: { row: '36px' },
    },
  },
  plugins: [],
} satisfies Config;
