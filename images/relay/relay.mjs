// The near end of the tools bridge, inside a run's container. The Claude CLI starts this as a tool
// program and speaks to it as it would to any other (one JSON message a line). This program does
// none of the work. It hands each message out of the container and brings each answer back:
//
//   <dir>/in/   this container may write here. Each message from the CLI becomes one file, 1.json,
//               2.json and so on, put in place whole.
//   <dir>/out/  this container may only read here. Trex, on its own side, puts each answer in as a
//               file, numbered the same way, and they are passed to the CLI in that order.
//
// So the tools themselves, and whatever credentials they need, stay outside the container, which
// has no network to reach them by and is given none for this.
//
// Plain JavaScript with no dependencies. Usage: node relay.mjs <dir>
import fs from 'node:fs';
import path from 'node:path';

const dir = process.argv[2];
const into = path.join(dir, 'in');
const from = path.join(dir, 'out');
// Where the last relay for this run left off, if there was one: the CLI may start its tool program
// more than once, and a second relay that counted from one again would hand over the answers to the
// first one's messages, and write messages where they have already been read.
const last = (folder) => {
  try {
    return Math.max(0, ...fs.readdirSync(folder).map((name) => (/^(\d+)\.json$/.exec(name) ?? [])[1]).filter(Boolean).map(Number));
  } catch {
    return 0;
  }
};
let sent = last(into);
let taken = last(from);

// Cut into messages at line breaks and nowhere else. Text inside a message may hold other marks
// that some readers take for a line break, and a message cut in two there is no message at all.
let pending = '';
process.stdin.setEncoding('utf8').on('data', (chunk) => {
  pending += chunk;
  for (let end = pending.indexOf('\n'); end >= 0; end = pending.indexOf('\n')) {
    const line = pending.slice(0, end).trim();
    pending = pending.slice(end + 1);
    if (!line) continue;
    sent += 1;
    // Written beside its place and moved in, so that what reads it never finds half a message.
    const writing = path.join(into, `.${sent}.writing`);
    fs.writeFileSync(writing, line);
    fs.renameSync(writing, path.join(into, `${sent}.json`));
  }
});

const look = setInterval(() => {
  for (;;) {
    let answer;
    try {
      answer = fs.readFileSync(path.join(from, `${taken + 1}.json`), 'utf8');
    } catch {
      return; // not there yet
    }
    taken += 1;
    process.stdout.write(`${answer.trim()}\n`);
  }
}, 50);

// The CLI has finished with it.
process.stdin.on('end', () => {
  clearInterval(look);
  process.exit(0);
});
