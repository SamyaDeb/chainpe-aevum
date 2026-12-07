/** Terminal questions: plain text, or hidden input for passphrases. Questions go to stderr, so stdout stays the result only. */
import { createInterface } from 'node:readline';
import { Writable } from 'node:stream';
import { CliError, type AskOptions } from './output.ts';

export function terminalAsk(
  input: NodeJS.ReadableStream = process.stdin,
  output: NodeJS.WritableStream = process.stderr,
): (question: string, o?: AskOptions) => Promise<string> {
  return (question, o = {}) =>
    new Promise((resolve, reject) => {
      const prompt = `${question}${o.default ? ` [${o.default}]` : ''}: `;
      let muted = false;
      const sink = new Writable({
        write(chunk, _enc, cb) {
          if (!muted) output.write(chunk as Buffer);
          cb();
        },
      });
      const rl = createInterface({ input, output: sink, terminal: true });
      let answered = false;
      rl.on('close', () => {
        if (!answered) reject(new CliError('CANCELLED', 'cancelled'));
      });
      rl.question(prompt, (a) => {
        answered = true;
        rl.close();
        if (o.secret) output.write('\n');
        resolve(o.secret ? a : a.trim() || (o.default ?? ''));
      });
      rl.on('SIGINT', () => rl.close());
      muted = !!o.secret; // the question is already written; only the typed characters are hidden
    });
}
