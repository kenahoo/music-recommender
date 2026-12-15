import Anthropic from '@anthropic-ai/sdk';
import { readFileSync } from 'fs';

const client = new Anthropic();
const MODEL = 'claude-opus-5-5';
const HTML = readFileSync(new URL('./index.html', import.meta.url), 'utf-8');

const GITHUB_API = 'https://api.github.com';
const REPO = process.env.GITHUB_REPO;
const BRANCH = process.env.GITHUB_BRANCH || 'main';

// ── CloudWatch log links ──────────────────────────────────────────────────────
// CloudWatch console tokens are URL-encoded, then each '%' is replaced with '$25'.
const cwEnc = (s) => encodeURIComponent(s).replace(/%/g, '$25');

function cwBase() {
  const region = process.env.AWS_REGION || 'us-east-1';
  return `https://${region}.console.aws.amazon.com/cloudwatch/home?region=${region}#logsV2:log-groups/log-group/`;
}

// Deep link to the exact log stream for this invocation (used in error responses).
function streamLogUrl(context) {
  const group = context?.logGroupName || `/aws/lambda/${process.env.AWS_LAMBDA_FUNCTION_NAME}`;
  let url = cwBase() + cwEnc(group);
  if (context?.logStreamName) url += `/log-events/${cwEnc(context.logStreamName)}`;
  return url;
}

// Link to the whole log group, injected into the page so the frontend can link to
// logs even for gateway/timeout errors that never reach this handler.
function groupLogUrl() {
  return cwBase() + cwEnc(`/aws/lambda/${process.env.AWS_LAMBDA_FUNCTION_NAME}`);
}

function githubHeaders() {
  return {
    Authorization: `token ${process.env.GITHUB_TOKEN}`,
    Accept: 'application/vnd.github.v3+json',
    'User-Agent': 'music-recommend-lambda',
  };
}

async function getFile(path) {
  const res = await fetch(`${GITHUB_API}/repos/${REPO}/contents/${path}?ref=${BRANCH}`, {
    headers: githubHeaders(),
  });
  if (!res.ok) throw new Error(`GitHub read failed: ${res.status}`);
  const data = await res.json();
  return {
    content: Buffer.from(data.content, 'base64').toString('utf-8'),
    sha: data.sha,
  };
}

// GitHub reports a PAT's expiry on every authenticated response, e.g.
// "2027-11-24 06:00:00 UTC" or "2027-11-24 06:00:00 -0800". Convert to ISO 8601.
function parseGithubExpiry(h) {
  const m = h?.match(/^(\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}:\d{2}) (UTC|[+-]\d{4})$/);
  if (!m) return null;
  const tz = m[3] === 'UTC' ? 'Z' : `${m[3].slice(0, 3)}:${m[3].slice(3)}`;
  const d = new Date(`${m[1]}T${m[2]}${tz}`);
  return isNaN(d) ? null : d.toISOString();
}

// Checks the token against the repo. Returns { ok, status, expiresAt } where
// expiresAt is null for tokens without an expiry. Never throws.
async function githubTokenStatus() {
  try {
    const res = await fetch(`${GITHUB_API}/repos/${REPO}`, { headers: githubHeaders() });
    return {
      ok: res.ok,
      status: res.status,
      expiresAt: parseGithubExpiry(res.headers.get('github-authentication-token-expiration')),
    };
  } catch (err) {
    console.error('GitHub token check failed:', err.message);
    return { ok: false, status: 0, expiresAt: null };
  }
}

async function commitFile(path, content, message) {
  // Re-fetch SHA at commit time to handle any delay between proposal and confirm
  const { sha } = await getFile(path);
  const res = await fetch(`${GITHUB_API}/repos/${REPO}/contents/${path}`, {
    method: 'PUT',
    headers: { ...githubHeaders(), 'Content-Type': 'application/json' },
    body: JSON.stringify({
      message,
      content: Buffer.from(content, 'utf-8').toString('base64'),
      sha,
      branch: BRANCH,
    }),
  });
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    throw new Error(err.message || `GitHub write failed: ${res.status}`);
  }
  const data = await res.json().catch(() => ({}));
  return data.commit?.html_url || null;
}

// Commits memory.md, creating it if it doesn't exist yet. Returns the commit URL.
async function commitMemory(content, message) {
  try {
    return await commitFile(MEMORY_PATH, content, message);
  } catch (err) {
    if (!/GitHub read failed: 404/.test(err.message)) throw err;
    const res = await fetch(`${GITHUB_API}/repos/${REPO}/contents/${MEMORY_PATH}`, {
      method: 'PUT',
      headers: { ...githubHeaders(), 'Content-Type': 'application/json' },
      body: JSON.stringify({ message, content: Buffer.from(content, 'utf-8').toString('base64'), branch: BRANCH }),
    });
    if (!res.ok) throw new Error(`GitHub create failed: ${res.status}`);
    const data = await res.json().catch(() => ({}));
    return data.commit?.html_url || null;
  }
}

// Proper LCS-based line diff so the shown +/- lines actually reflect the change
// (the old set-based version mishandled moved/duplicate lines and could report
// "no diff" for a real change).
function lineDiff(oldText, newText) {
  const a = oldText.split('\n');
  const b = newText.split('\n');
  const m = a.length, n = b.length;
  const dp = Array.from({ length: m + 1 }, () => new Array(n + 1).fill(0));
  for (let i = m - 1; i >= 0; i--) {
    for (let j = n - 1; j >= 0; j--) {
      dp[i][j] = a[i] === b[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
    }
  }
  const result = [];
  let i = 0, j = 0;
  while (i < m && j < n) {
    if (a[i] === b[j]) { i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) { result.push(`- ${a[i]}`); i++; }
    else { result.push(`+ ${b[j]}`); j++; }
  }
  while (i < m) result.push(`- ${a[i++]}`);
  while (j < n) result.push(`+ ${b[j++]}`);
  return result.length ? result.join('\n') : '(no textual diff detected)';
}

function parseBody(event) {
  if (!event.body) return {};
  const raw = event.isBase64Encoded
    ? Buffer.from(event.body, 'base64').toString('utf-8')
    : event.body;
  return JSON.parse(raw);
}

function json(statusCode, body) {
  return {
    statusCode,
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(body),
  };
}

const UPDATE_PROTOCOL = `## How updates work

The "Current Listening Log" below is the live, saved contents of listening-log.md. Always trust it as the source of truth over anything earlier in the conversation.

To log a listen, add an entry, change a verdict, or make ANY edit to the log, you MUST call the propose_update tool with the complete updated file. That is the only way the file can change. Never say you have logged, added, updated, saved, or committed anything unless you actually called propose_update in that same reply. After you call it, the user reviews the diff and confirms the commit — you never commit yourself. If a change you proposed earlier is not reflected in the log below, it was not saved; propose it again.

Before proposing an update, check whether the log below already reflects what the user is asking for. Note that many entries are keyed by artist, not album title. If the log already says what they want, just tell them that — do not propose content identical to the current file.`;

const MEMORY_PROTOCOL = `## Memory

"Your Memory" below is memory.md: your own durable notes about Ken, kept in the git repo. Unlike the listening log, you maintain it yourself with the update_memory tool. Changes save immediately without asking Ken (he can review or revert them in git), so don't ask permission and don't announce saves in your reply. The app shows him a small note when you save something.

Be proactive. Whenever Ken reveals something durable that would help future recommendations, save it in the same reply. For example:
- Taste patterns and the reasons behind a verdict ("loves drummer-as-composer records", "finds dense large-ensemble jazz cacophonous")
- Artists or albums he already knows well that aren't in the listening log
- Feedback on your recommendations: what kinds of picks land and which miss
- Personal context relevant to listening (where he lives, who recommends him music, instruments he plays)

Don't save:
- Anything already captured in CLAUDE.md, or a specific album and verdict that belongs in the listening log (use propose_update for that)
- One-off chat or requests that won't matter next time
- Guesses. Save only what Ken said or clearly implied.

Keep the file tidy. Before adding something, check whether a note already covers it, and refine that note with "replace" instead of adding a near-duplicate. Remove notes that turn out to be wrong. Write each note as one short line.`;

const MEMORY_PATH = 'memory.md';

// Applies update_memory operations to the memory text. Returns { content, errors, summaries }.
// Errors are per-op so one bad op doesn't discard the others.
function applyMemoryOps(content, ops) {
  const errors = [];
  const summaries = [];
  for (const [i, op] of (ops || []).entries()) {
    const label = `Operation ${i + 1} (${op?.action})`;
    try {
      if (op.action === 'add') {
        const note = (op.text || '').trim().replace(/^[-*]\s+/, '');
        if (!note) throw new Error('text is required');
        const section = (op.section || '').trim().replace(/^#+\s*/, '');
        if (!section) throw new Error('section is required');
        content = addToSection(content, section, `- ${note}`);
        summaries.push(`Added to ${section}: ${note}`);
      } else if (op.action === 'replace' || op.action === 'remove') {
        const oldText = op.old_text || '';
        if (!oldText) throw new Error('old_text is required');
        const count = content.split(oldText).length - 1;
        if (count === 0) throw new Error('old_text was not found in memory.md; copy it exactly from Your Memory');
        if (count > 1) throw new Error('old_text matches more than one place; include more of the surrounding text');
        if (op.action === 'replace') {
          const newText = op.new_text ?? '';
          content = content.replace(oldText, () => newText);
          summaries.push(`Updated: ${newText.trim().replace(/^[-*]\s+/, '')}`);
        } else {
          // Drop the whole line(s) when the match covers full lines, so no blank bullet is left.
          const start = content.indexOf(oldText);
          const lineStart = content.lastIndexOf('\n', start - 1) + 1;
          let lineEnd = content.indexOf('\n', start + oldText.length);
          if (lineEnd === -1) lineEnd = content.length;
          const before = content.slice(lineStart, start).replace(/^[-*]\s+/, '');
          const after = content.slice(start + oldText.length, lineEnd);
          content = (before.trim() === '' && after.trim() === '')
            ? content.slice(0, lineStart) + content.slice(Math.min(lineEnd + 1, content.length))
            : content.slice(0, start) + content.slice(start + oldText.length);
          summaries.push(`Removed: ${oldText.trim().replace(/^[-*]\s+/, '')}`);
        }
      } else {
        throw new Error('action must be add, replace or remove');
      }
    } catch (err) {
      errors.push(`${label}: ${err.message}`);
    }
  }
  return { content, errors, summaries };
}

// Appends a line to the end of a "## section", creating the section at the end if needed.
function addToSection(content, section, line) {
  const lines = content.split('\n');
  const want = section.toLowerCase();
  const idx = lines.findIndex(l => /^##\s/.test(l) && l.replace(/^##\s+/, '').trim().toLowerCase() === want);
  if (idx === -1) {
    return content.replace(/\s*$/, '') + `\n\n## ${section}\n${line}\n`;
  }
  let end = idx + 1;
  while (end < lines.length && !/^#{1,2}\s/.test(lines[end])) end++;
  // Insert after the section's last non-blank line.
  let insertAt = end;
  while (insertAt > idx + 1 && lines[insertAt - 1].trim() === '') insertAt--;
  lines.splice(insertAt, 0, line);
  return lines.join('\n');
}

const tools = [
  {
    name: 'propose_update',
    description: 'Propose changes to listening-log.md. Call this when the user wants to update verdicts, add entries, or make any other edit. This does NOT commit immediately — the user will be shown the diff and asked to confirm before anything is saved.',
    input_schema: {
      type: 'object',
      properties: {
        new_content: {
          type: 'string',
          description: 'The complete proposed new content of listening-log.md',
        },
        commit_message: {
          type: 'string',
          description: 'A short git commit message describing the changes',
        },
      },
      required: ['new_content', 'commit_message'],
    },
  },
  {
    name: 'update_memory',
    description: 'Save, refine or delete durable notes in memory.md (your memory about Ken). Saves immediately; no confirmation. Batch several operations into one call when you can.',
    input_schema: {
      type: 'object',
      properties: {
        operations: {
          type: 'array',
          items: {
            type: 'object',
            properties: {
              action: { type: 'string', enum: ['add', 'replace', 'remove'] },
              section: { type: 'string', description: 'For add: the "## " section heading to append to, e.g. "Taste", "Already knows well", "Recommendation feedback", "Context". A new section is created if none matches.' },
              text: { type: 'string', description: 'For add: the note, one short line.' },
              old_text: { type: 'string', description: 'For replace/remove: exact text currently in memory.md, unique in the file.' },
              new_text: { type: 'string', description: 'For replace: the text to put in its place.' },
            },
            required: ['action'],
          },
        },
        commit_message: { type: 'string', description: 'A short git commit message, e.g. "Memory: note dislike of dense large-ensemble jazz"' },
      },
      required: ['operations', 'commit_message'],
    },
  },
];

export const handler = async (event, context) => {
  const path = event.rawPath || '/';
  const method = event.requestContext?.http?.method || 'GET';

  if (method === 'GET' && path === '/') {
    return { statusCode: 200, headers: { 'Content-Type': 'text/html' }, body: HTML };
  }

  const READABLE = { '/api/listening-log': 'listening-log.md', '/api/memory': MEMORY_PATH };
  if (method === 'GET' && READABLE[path]) {
    if (event.headers?.['x-app-password'] !== process.env.APP_PASSWORD) {
      return json(401, { error: 'Unauthorized' });
    }
    try {
      const { content } = await getFile(READABLE[path]);
      return json(200, { content });
    } catch (err) {
      return json(502, { error: err.message, logUrl: streamLogUrl(context) });
    }
  }

  if (method === 'POST' && path === '/api/auth') {
    let b;
    try { b = parseBody(event); } catch { return json(400, { error: 'Invalid JSON' }); }
    if (b.password !== process.env.APP_PASSWORD) return json(401, { error: 'Unauthorized' });
    return json(200, { ok: true, logGroupUrl: groupLogUrl(), githubToken: await githubTokenStatus() });
  }

  let body;
  try {
    body = parseBody(event);
  } catch {
    return json(400, { error: 'Invalid JSON' });
  }

  if (body.password !== process.env.APP_PASSWORD) {
    return json(401, { error: 'Unauthorized' });
  }

  if (method === 'POST' && path === '/api/commit') {
    const { newContent, commitMessage } = body;
    if (!newContent) return json(400, { error: 'newContent is required' });
    try {
      await commitFile('listening-log.md', newContent, commitMessage || 'Update listening log');
      return json(200, { success: true });
    } catch (err) {
      return json(502, { error: err.message, logUrl: streamLogUrl(context) });
    }
  }

  if (method === 'POST' && path === '/api/chat') {
    try {
      const [claudeMd, recsMd, memoryMd] = await Promise.all([
        getFile('CLAUDE.md'),
        getFile('listening-log.md'),
        // A missing memory.md just means nothing saved yet; the first save creates it.
        getFile(MEMORY_PATH).catch(() => ({ content: '# Memory\n' })),
      ]);
      let memory = memoryMd.content;

      // The browser sends its local date (the Lambda runs in UTC, which is a day
      // ahead in the evening). Accept only a plain YYYY-MM-DD; else use UTC.
      const today = /^\d{4}-\d{2}-\d{2}$/.test(body.today ?? '')
        ? body.today
        : new Date().toISOString().slice(0, 10);

      const systemPrompt = `${claudeMd.content}\n\n${UPDATE_PROTOCOL}\n\n${MEMORY_PROTOCOL}\n\nToday's date is ${today}. Use it when dating new log entries.\n\n## Your Memory\n\n${memory}\n\n## Current Listening Log\n\n${recsMd.content}`;
      const msgs = [...body.messages];
      const memoryUpdates = [];
      let pending = null;
      let replyParts = [];

      // Tool loop. update_memory saves right away and loops back so the model can
      // finish its reply. propose_update is held for the user's confirmation: a clean
      // proposal ends the turn (the diff is shown in the pending bar). A no-op or
      // invalid call is fed back so the model can self-correct. Bounded.
      for (let attempt = 0; attempt < 5; attempt++) {
        // Opus 5.5 always thinks (adaptive); effort is the only depth control, and
        // its default is medium, so it is set explicitly. max_tokens has room for
        // thinking plus a propose_update that rewrites the whole log.
        // fallbacks: "default" lets the API retry a safety-classifier refusal on
        // another model server-side.
        const response = await client.beta.messages.create({
          model: MODEL,
          max_tokens: 16000,
          output_config: { effort: 'medium' },
          betas: ['server-side-fallback-2026-07-01'],
          fallbacks: 'default',
          system: systemPrompt,
          messages: msgs,
          tools,
        });

        if (response.stop_reason === 'refusal') {
          console.error('Refusal:', JSON.stringify(response.stop_details));
          return json(200, { content: 'Claude declined to answer that one. Try rephrasing it.', pending: null, memoryUpdates });
        }

        // Read blocks by type: the response can start with thinking blocks, and
        // the reply can be split across several text blocks.
        const text = response.content
          .filter(b => b.type === 'text')
          .map(b => b.text)
          .join('\n\n')
          .trim();
        if (text) replyParts.push(text);
        const toolUses = response.content.filter(b => b.type === 'tool_use');

        if (toolUses.length === 0) break;

        const results = [];
        for (const block of toolUses) {
          if (block.name === 'update_memory') {
            const { content: next, errors, summaries } = applyMemoryOps(memory, block.input.operations);
            let resultText;
            if (next !== memory) {
              try {
                const url = await commitMemory(next, block.input.commit_message || 'Update memory');
                memory = next;
                for (const s of summaries) memoryUpdates.push({ summary: s, url });
                resultText = 'Saved.';
              } catch (err) {
                console.error('Memory commit failed:', err.message);
                errors.unshift(`Saving memory.md failed: ${err.message}`);
              }
            }
            if (errors.length) {
              results.push({ type: 'tool_result', tool_use_id: block.id, is_error: true, content: (resultText ? resultText + ' Some operations failed:\n' : '') + errors.join('\n') });
            } else {
              results.push({ type: 'tool_result', tool_use_id: block.id, content: resultText || 'No change: memory.md already says that.' });
            }
            continue;
          }
          if (block.name !== 'propose_update') {
            results.push({ type: 'tool_result', tool_use_id: block.id, is_error: true, content: `Unknown tool: ${block.name}` });
            continue;
          }
          const newContent = block.input.new_content ?? '';
          if (newContent === recsMd.content) {
            results.push({
              type: 'tool_result',
              tool_use_id: block.id,
              is_error: true,
              content: 'Your proposed content is identical to the current file, so there is nothing to commit. If the log already reflects what the user asked for, tell them that instead of proposing an update; otherwise make the actual edit.',
            });
            continue;
          }
          pending = {
            newContent,
            commitMessage: block.input.commit_message,
            diff: lineDiff(recsMd.content, newContent),
          };
          results.push({ type: 'tool_result', tool_use_id: block.id, content: 'Prepared and shown to the user for confirmation.' });
        }

        if (pending) break;

        // Feed tool results back so the model can finish its reply or correct itself.
        msgs.push({ role: 'assistant', content: response.content });
        msgs.push({ role: 'user', content: results });
      }

      let content = replyParts.join('\n\n');
      if (!content) {
        content = pending
          ? 'I’ve prepared the change below — review the diff and hit Commit to save it.'
          : memoryUpdates.length
            ? 'Noted.'
            : 'That already looks logged the way you described, so there’s nothing to change.';
      }
      return json(200, { content, pending, memoryUpdates });
    } catch (err) {
      console.error('Chat error:', err.message);
      return json(502, { error: err.message || 'Claude API error', logUrl: streamLogUrl(context) });
    }
  }

  return json(404, { error: 'Not found' });
};
