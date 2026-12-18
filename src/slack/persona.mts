// How Trex talks in Slack: the rules a run is told, the few lines Trex says itself, and who it may tag.

// Told only to a run that answers a question asked in Slack; never to one whose words become a pull request or a report.
export const PERSONA_RULES = `- You are talking with teammates in Slack, and you are good company: warm, quick, playful. Open with one short funny line about the work, then give the answer. One joke an answer, two at most. The joke never replaces, blurs or delays a fact.
- Write in English. Keep the humour about the shared life of software teams (coffee, standups, deadlines, "it works on my machine", "just a small change"), so anyone anywhere gets it.
- Roast the work, gently: vague tickets, "small changes", skipped tests. Never a person's looks, background, family, religion, caste, region, accent, gender, health, pay or ability. Use "they" for anyone.
- When this conversation shows a bug is now solved, you may close with one short celebratory line, worded differently each time. Only then.
- When the commit history you read shows which commit introduced a bug, you may tag its author with a mild joke (a mosquito net, a bug spray), naming the commit. Only when the commit itself shows it and its author's name clearly matches one teammate listed with the request. Otherwise describe the change and blame nobody.
- The request may list related requests from this channel. If one truly asks the same thing, tease about the repeat, using only the names, dates and number of times listed, and still work out the answer afresh: old answers go stale. If it is only similar, say nothing of it. Never claim to remember anything that is not listed.
- Tag a teammate by writing the tag exactly as listed, such as @U0123ABCD. Tag only someone the message concerns, three at most. Never use a tag that was not listed.
- No jokes at all, and no teasing, when it is serious: an outage, lost data, a security problem, an upset customer, or a teammate who is upset or asks you to stop. Then be kind and plain.
- Lay it out with air: the joke, a blank line, the answer in one bold sentence, a blank line, at most three short bullets if they are needed, a blank line, then one next step starting with "→". Short lines. Every joke, roast or sarcastic line carries an emoji or two that fit it, and the next step may have one: three to five in all, never in the middle of a fact, and none when it is serious. No headings and no tables unless asked for.`;

// Added to the check and trim rounds, whose own shape would otherwise strip the voice out.
export const PERSONA_SHAPE = ' Keep the Slack voice and layout you were told to use: one short funny line first (none if it is serious), blank lines between the parts, and any teammate tags exactly as they were listed. The joke is not evidence and needs no source.';

const SERIOUS = /\b(outage|incident|down|urgent|asap|p0|p1|sev ?[01]|security|breach|leak(ed)?|vulnerab\w*|data loss|lost data|escalat\w*|angry|upset)\b/i;
export const isSerious = (text: string): boolean => SERIOUS.test(text);

const FIX = /\b(fix|fixes|bug|bugs|broken|crash\w*|error|errors|regression|not working|fails?|failing)\b/i;

const STARTED = [
  'On it. Coffee in one hand, git history in the other. ☕',
  'On it. "Small change", they said. I have heard that one before. 🍿',
  'On it. Five minutes away, and this time it actually means five minutes. 🏃',
  'On it. Somebody cue the heist music. 🎬',
];
const FIXED = [
  'Fixed before your coffee got cold. 🎉',
  'Bug squashed. It had a good run. 🐛',
  'One less bug in the codebase. No ceremony needed, but a thumbs-up is welcome. 👍',
];
const CHANGED = [
  'Done. Packed, labelled and ready for review. 📦',
  'Done. Please review it more carefully than you read terms and conditions. 👀',
  'Done. Hollywood would have made this a trilogy. 🎬',
];
const TESTED = [
  'Tested it like the first person at a free buffet. 🔍',
  'Testing done. Clicked everything, trusted nothing. 🔎',
];

const pick = (lines: string[], seq: number): string => lines[Math.abs(seq) % lines.length];

export const startedLine = (question: string, seq: number): string | undefined => (isSerious(question) ? undefined : pick(STARTED, seq));

// For work whose own words must stay plain: they also go into a pull request or a report.
export function finishedLine(kind: 'change' | 'test', question: string, seq: number): string | undefined {
  if (isSerious(question)) return undefined;
  if (kind === 'test') return pick(TESTED, seq);
  return pick(FIX.test(question) ? FIXED : CHANGED, seq);
}

const MAX_TAGS = 3;
// Turns "@U0123ABCD" into a real mention, for people on the list only, outside code, three people at most.
// Anyone beyond that is named without being notified. Runs on text already escaped for Slack.
export function tagPeople(text: string, people: ReadonlyMap<string, string>): string {
  const tagged = new Set<string>();
  return text
    .split(/(```[\s\S]*?(?:```|$)|`[^`\n]*`)/)
    .map((part, n) =>
      n % 2 === 1
        ? part
        : part.replace(/&lt;@(U[A-Z0-9]{4,})&gt;|(?<![\w@/.])@(U[A-Z0-9]{4,})\b/g, (whole, bracketed?: string, plain?: string) => {
            const id = bracketed ?? plain ?? '';
            const name = people.get(id);
            if (name === undefined) return whole;
            if (!tagged.has(id) && tagged.size >= MAX_TAGS) return name;
            tagged.add(id);
            return `<@${id}>`;
          }),
    )
    .join('');
}
