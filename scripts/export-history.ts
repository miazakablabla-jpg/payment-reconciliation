import { readFile, writeFile } from 'node:fs/promises';
import { userInfo } from 'node:os';

const [input, output = 'agent-history/claude-code-session.jsonl'] = process.argv.slice(2);
if (!input) {
  console.error('Usage: MASK_WORDS=word1,word2 node scripts/export-history.ts <session.jsonl> [output.jsonl]');
  process.exit(1);
}

interface Block {
  type: string;
  [key: string]: unknown;
}

interface Entry {
  type: string;
  timestamp?: string;
  message?: { role: string; model?: string; content: string | Block[] };
}

const words = [userInfo().username, ...(process.env.MASK_WORDS ?? '').split(',')].filter(Boolean);
const escaped = words.map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'));
const masks: [RegExp, string][] = [
  [/[\w.+-]+@(?:gmail|googlemail|outlook|icloud|yandex|mail)\.\w+/gi, '[email]'],
  [/gh[pousr]_\w{20,}/g, '[token]'],
  [new RegExp(escaped.join('|'), 'gi'), '[masked]'],
];
const mask = (_key: string, value: unknown) =>
  typeof value === 'string' ? masks.reduce((text, [pattern, label]) => text.replace(pattern, label), value) : value;

const lines = (await readFile(input, 'utf8')).split('\n').filter(Boolean);
const entries: string[] = [];
for (const line of lines) {
  const entry = JSON.parse(line) as Entry;
  if (!entry.message || !['user', 'assistant'].includes(entry.type)) continue;
  const { role, model, content } = entry.message;
  const visible = Array.isArray(content)
    ? content
        .filter((block) => block.type !== 'redacted_thinking' && !(block.type === 'thinking' && !block.thinking))
        .map(({ signature: _signature, ...block }) => block)
    : content;
  if (visible.length === 0) continue;
  entries.push(JSON.stringify({ timestamp: entry.timestamp, type: entry.type, role, model, content: visible }, mask));
}
await writeFile(output, `${entries.join('\n')}\n`);
console.log(`${entries.length} entries written to ${output}`);
