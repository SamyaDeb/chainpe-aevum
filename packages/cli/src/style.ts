/**
 * Terminal styling for people: the chainpe wordmark, a one-line header, and colour on the parts of a line that matter (✓, addresses,
 * hashes, links, agent numbers, amounts, error codes). Used only on a TTY without --json or NO_COLOR, so pipes, scripts and tests keep the
 * plain text unchanged.
 */

type Rgb = readonly [number, number, number];

const CORAL: Rgb = [255, 126, 118];
const AMBER: Rgb = [255, 184, 107];
const fg = ([r, g, b]: Rgb) => `\x1b[38;2;${r};${g};${b}m`;
const RESET = '\x1b[0m';
const BOLD = '\x1b[1m';
const DIM = '\x1b[2m';
const UNDERLINE = '\x1b[4m';
const GREEN = fg([94, 200, 130]);
const RED = fg([255, 110, 110]);
const CYAN = fg([120, 200, 230]);
const BLUE = fg([140, 170, 255]);
const YELLOW = fg([255, 214, 120]);

const mix = (a: Rgb, b: Rgb, t: number): Rgb => [0, 1, 2].map((i) => Math.round(a[i]! + (b[i]! - a[i]!) * t)) as never;

/** colour each character along the coral → amber gradient (spaces stay plain) */
function gradient(s: string): string {
  const n = Math.max(1, s.length - 1);
  return [...s].map((ch, i) => (ch === ' ' ? ch : fg(mix(CORAL, AMBER, i / n)) + ch)).join('') + RESET;
}

// two-row block letters: c h a i n p e
const WORDMARK = ['█▀▀ █ █ ▄▀█ █ █▀▄ █▀█ █▀▀', '█▄▄ █▀█ █▀█ █ █ █ █▀▀ ██▄'];

/** the large wordmark with the network under it (init, start) */
export function wordmark(network: string): string {
  return [
    '',
    ...WORDMARK.map((row) => '  ' + BOLD + gradient(row)),
    `  ${DIM}paid, trusted AI agents · ${network}${RESET}`,
    '',
  ].join('\n');
}

/** a one-line header for every other command */
export function header(network: string): string {
  return `${BOLD}${gradient('◆ chainpe')}${RESET} ${DIM}· ${network}${RESET}`;
}

const TOKEN =
  /(https?:\/\/[^\s)]+)|(0x[0-9a-fA-F]{6,}(?:…[0-9a-fA-F]+)?)|(#\d+)|(\d+(?:\.\d+)? t(?:USD8|QDAY))|(\[[A-Z][A-Z0-9_]+\])|( · )/g;

/** colour one block of human output */
export function paint(text: string): string {
  return text
    .split('\n')
    .map((line) => {
      let l = line.replace(TOKEN, (m, url, hex, id, amount, code, sep) => {
        if (url) return BLUE + UNDERLINE + url + RESET;
        if (hex) return CYAN + hex + RESET;
        if (id) return BOLD + id + RESET;
        if (amount) return YELLOW + amount + RESET;
        if (code) return DIM + code + RESET;
        if (sep) return DIM + sep + RESET;
        return m;
      });
      if (l.startsWith('✓')) l = GREEN + BOLD + '✓' + RESET + l.slice(1);
      l = l
        .replace('checks passed', GREEN + 'checks passed' + RESET)
        .replace('CHECKS FAILED', RED + BOLD + 'CHECKS FAILED' + RESET);
      // "Label: value" lines (Network:, Balances:, Faucet:) get a dim label
      const label = /^([A-Z][A-Za-z ]{1,18}):\s/.exec(line);
      if (label) l = DIM + label[1] + ':' + RESET + l.slice(label[1]!.length + 1);
      return l;
    })
    .join('\n');
}

/** an error line */
export function paintError(text: string): string {
  return `${RED}${BOLD}✗${RESET} ${RED}${paint(text)}${RESET}`;
}

/** one proxy event, for `start` */
export function proxyLine(e: ProxyEvent): string {
  const path = `${e.method} ${e.path}`;
  if (e.kind === 'quoted') return `${DIM}  402  ${path}  asked without paying: sent the price${RESET}`;
  if (e.kind === 'refused') return `${RED}  ${e.status}  ${path}  refused${e.code ? ` [${e.code}]` : ''}${RESET}`;
  return paint(
    `✓ ${e.status}  ${path}  paid ${e.amount ?? ''}${e.payer ? ` by ${e.payer}` : ''}${e.tx ? ` · tx ${e.tx}` : ''} · served`,
  );
}

export interface ProxyEvent {
  kind: 'quoted' | 'refused' | 'served';
  method: string;
  path: string;
  status: number;
  code?: string;
  amount?: string;
  payer?: string;
  tx?: string;
}

/** colour on? a TTY, not --json, and no NO_COLOR */
export function colorOn(
  env: Record<string, string | undefined>,
  isTty: boolean | undefined,
  json: boolean | undefined,
): boolean {
  return Boolean(isTty) && !json && !env.NO_COLOR && env.TERM !== 'dumb';
}
