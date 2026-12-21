/** Usage: npm run hash-password   (prompts twice, or reads one line from a pipe) */
import { createInterface } from 'node:readline';
import { hashPassword } from './auth.ts';

function hiddenPrompt(label: string): Promise<string> {
  return new Promise((resolve) => {
    const input = process.stdin;
    process.stderr.write(label);
    input.setRawMode(true);
    input.setEncoding('utf8');
    input.resume();
    let typed = '';
    const onData = (chunk: string) => {
      for (const char of chunk) {
        if (char === '\r' || char === '\n') {
          input.setRawMode(false);
          input.pause();
          input.off('data', onData);
          process.stderr.write('\n');
          return resolve(typed);
        }
        if (char === '\u0003') {
          input.setRawMode(false);
          process.stderr.write('\n');
          process.exit(130);
        }
        typed = char === '\u007f' ? typed.slice(0, -1) : typed + char;
      }
    };
    input.on('data', onData);
  });
}

async function readPassword(): Promise<string> {
  if (!process.stdin.isTTY) {
    for await (const line of createInterface({ input: process.stdin })) return line;
    return '';
  }
  const first = await hiddenPrompt('New password: ');
  if (first !== (await hiddenPrompt('Repeat it:   '))) {
    console.error('The passwords do not match.');
    process.exit(1);
  }
  return first;
}

const password = await readPassword();
if (password.length < 8) {
  console.error('Use at least 8 characters.');
  process.exit(1);
}
console.log(`KICKPAGE_PASSWORD_HASH=${await hashPassword(password)}`);
console.error('\nAdd that line to the .env file next to start.sh (or to your Docker environment), then restart.');
