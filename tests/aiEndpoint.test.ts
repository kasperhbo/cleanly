import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { after, beforeEach, describe, test } from 'node:test';
import { app } from 'electron';
import { askAi, setAiEndpoint } from '../electron/services/ai';
import { askClaude } from '../electron/services/aiProviders/claude';
import { extractJson } from '../electron/services/aiProviders/compat';
import { getEndpoint, getSettings, saveEndpoint, setApiKey, setSettings } from '../electron/services/settings';
import { checkModel, normalizeEndpointUrl } from '../shared/aiEndpoint';
import type { AiProvider } from '../shared/types';

const OFFICIAL_KEY = 'sk-official-key-0123456789';
const GOOD = '{"answer":"ok","suggestions":[]}';

interface Seen { url: string; headers: http.IncomingHttpHeaders; body: Record<string, unknown> }
type Reply = { status?: number; headers?: Record<string, string>; json?: unknown };

const servers: http.Server[] = [];
async function serve(reply: (seen: Seen) => Reply) {
  const seen: Seen[] = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      const s: Seen = { url: req.url ?? '', headers: req.headers, body: raw ? JSON.parse(raw) : {} };
      seen.push(s);
      const r = reply(s);
      res.writeHead(r.status ?? 200, { 'content-type': 'application/json', ...r.headers });
      res.end(JSON.stringify(r.json ?? {}));
    });
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  return { seen, server, url: `http://127.0.0.1:${(server.address() as AddressInfo).port}` };
}
const openai = (content: string): Reply => ({ json: { choices: [{ finish_reason: 'stop', message: { content } }] } });
const claude = (text: string): Reply => ({ json: { content: [{ type: 'text', text }], stop_reason: 'end_turn' } });

beforeEach(async () => {
  for (const p of ['claude', 'chatgpt'] as const) {
    await setAiEndpoint(p, null);
    await setApiKey(p, OFFICIAL_KEY);
  }
});
after(() => servers.forEach((s) => s.close()));

describe('address rules', () => {
  const ok: [AiProvider, string, string][] = [
    ['chatgpt', 'http://localhost:11434', 'http://localhost:11434/v1'],
    ['chatgpt', ' https://ai.example.com/v1/ ', 'https://ai.example.com/v1'],
    ['chatgpt', 'https://ai.example.com/v1/chat/completions', 'https://ai.example.com/v1'],
    ['chatgpt', 'https://x.openai.azure.com/openai/v1/', 'https://x.openai.azure.com/openai/v1'],
    ['claude', 'https://openrouter.ai/api/v1/messages', 'https://openrouter.ai/api'],
    ['claude', 'https://ai.example.com/v1', 'https://ai.example.com'],
    ['claude', 'http://[::1]:8080', 'http://[::1]:8080'],
    ['claude', 'https://ai.example.com/messages/v1/messages', 'https://ai.example.com/messages'],
  ];
  for (const [p, raw, want] of ok) {
    test(`${p}: ${raw.trim()}`, () => {
      assert.equal(normalizeEndpointUrl(p, raw), want);
      // saved addresses are checked again on every start, which must not change them
      assert.equal(normalizeEndpointUrl(p, want), want);
    });
  }

  for (const raw of [
    '', 'localhost:11434', 'ftp://localhost', 'file:///etc/passwd', 'http://ai.example.com', 'http://192.168.1.5:11434',
    'http://localhost.example.com', 'http://127.0.0.1.example.com', 'https://user:pass@ai.example.com', 'https://ai.example.com/?key=1',
    `https://ai.example.com/${'é'.repeat(500)}`,
  ]) test(`refused: ${raw.slice(0, 40) || '(empty)'}`, () => assert.throws(() => normalizeEndpointUrl('chatgpt', raw)));

  test('model names', () => {
    assert.equal(checkModel(' anthropic/claude:beta '), 'anthropic/claude:beta');
    assert.throws(() => checkModel('  '));
    assert.throws(() => checkModel('two words'));
  });
});

test('reads JSON wrapped in thinking tags, fences and prose', () => {
  assert.deepEqual(extractJson(`<think>{maybe}</think>Sure:\n\`\`\`json\n${GOOD}\n\`\`\``), JSON.parse(GOOD));
  assert.deepEqual(extractJson(`I need {braces}</think>${GOOD}`), JSON.parse(GOOD));
  const quoted = { answer: 'Keep <think>draft</think>.', suggestions: [] };
  assert.deepEqual(extractJson(JSON.stringify(quoted)), quoted);
  assert.deepEqual(extractJson(`<think>hm</think>\`\`\`json\n${JSON.stringify(quoted)}\n\`\`\``), quoted);
  assert.deepEqual(extractJson(`<think>plan {a}</think>\n<think>check {b}</think>\n${GOOD}`), JSON.parse(GOOD));
  assert.deepEqual(extractJson(`<think>{a}</think> some prose <think>{b}</think> ${GOOD}`), JSON.parse(GOOD));
  const literal = { answer: 'use </think> tag', suggestions: [] };
  assert.deepEqual(extractJson(`<think>{a}</think> some prose <think>{b}</think> ${JSON.stringify(literal)}`), literal);
  assert.throws(() => extractJson('no json here'));
});

for (const provider of ['claude', 'chatgpt'] as const) {
  const wrap = provider === 'claude' ? claude : openai;

  describe(provider, () => {
    test('a question is not sent again to an endpoint removed after the first try', async () => {
      let removal: Promise<unknown> | undefined;
      let asking = false;
      const s = await serve(() => {
        if (!asking) return wrap(GOOD);
        removal = setAiEndpoint(provider, null);
        return { status: 400 };
      });
      const url = (await setAiEndpoint(provider, { url: s.url, model: 'm' })).aiEndpoints[provider]?.url;
      await setSettings({ aiProvider: provider });
      asking = true;
      await assert.rejects(askAi('q', {}, { provider, url, model: 'm' }), /nothing more was sent/);
      await removal;
      assert.equal(s.seen.length, 2);
    });

    test('a connection test is not repeated once the endpoint was removed', async () => {
      let removal: Promise<unknown> | undefined;
      const s = await serve(() => {
        removal = setAiEndpoint(provider, null);
        return { status: 400 };
      });
      await assert.rejects(setAiEndpoint(provider, { url: s.url, model: 'm', key: 'k' }), /nothing more was sent/);
      await removal;
      assert.equal(s.seen.length, 1);
    });

    test('a reply that is too large is refused', async () => {
      const s = await serve(() => wrap('x'.repeat(11 * 1024 * 1024)));
      await assert.rejects(setAiEndpoint(provider, { url: s.url, model: 'm' }), /too large/);
    });

    test('a question asked while a removal is being written is not sent', async () => {
      const s = await serve(() => wrap(GOOD));
      const url = (await setAiEndpoint(provider, { url: s.url, model: 'm' })).aiEndpoints[provider]?.url;
      await setSettings({ aiProvider: provider });
      const removal = setAiEndpoint(provider, null);
      await assert.rejects(askAi('q', {}, { provider, url, model: 'm' }), /was not sent/);
      await removal;
      assert.equal(s.seen.length, 1);
    });

    test('tests, saves and uses the endpoint without the official key', async () => {
      const s = await serve(() => wrap(GOOD));
      const settings = await setAiEndpoint(provider, { url: s.url, model: 'local-1', key: 'gateway-key' });
      assert.equal(settings.aiEndpoints[provider]?.hasKey, true);
      assert.equal(JSON.stringify(settings).includes('gateway-key'), false);
      assert.equal(readFileSync(path.join(app.getPath('userData'), 'endpoints.json'), 'utf8').includes('gateway-key'), false);

      await setSettings({ aiProvider: provider });
      const advice = await askAi('What is safe?', {}, { provider, url: settings.aiEndpoints[provider]?.url, model: 'local-1' });
      assert.equal(advice.via, `local-1 · ${new URL(s.url).host}`);
      assert.equal(s.seen.length, 2);
      for (const r of s.seen) {
        assert.equal(r.url, provider === 'claude' ? '/v1/messages' : '/v1/chat/completions');
        assert.equal(r.headers.authorization, 'Bearer gateway-key');
        if (provider === 'claude') assert.equal(r.headers['x-api-key'], 'gateway-key');
        assert.equal(r.body.model, 'local-1');
        assert.equal(JSON.stringify(r).includes(OFFICIAL_KEY), false);
      }
      assert.equal(JSON.stringify(s.seen[0]).includes('cleanly_data'), false);

      const back = await setAiEndpoint(provider, null);
      assert.deepEqual(back.aiEndpoints, {});
      assert.equal(provider === 'claude' ? back.hasClaudeKey : back.hasOpenAiKey, true);
    });

    test('works without a key and never sends the official one', async () => {
      const s = await serve(() => wrap(GOOD));
      await setAiEndpoint(provider, { url: s.url, model: 'm' });
      assert.equal(JSON.stringify(s.seen).includes(OFFICIAL_KEY), false);
    });

    test('keeps the key for the same server and drops it for another', async () => {
      const a = await serve(() => wrap(GOOD));
      const b = await serve(() => wrap(GOOD));
      await setAiEndpoint(provider, { url: a.url, model: 'm', key: 'key-for-a' });
      await setAiEndpoint(provider, { url: a.url, model: 'm2' });
      assert.equal((await getEndpoint(provider))?.key, 'key-for-a');
      const moved = await setAiEndpoint(provider, { url: b.url, model: 'm' });
      assert.equal(moved.aiEndpoints[provider]?.hasKey, false);
      assert.equal(JSON.stringify(b.seen).includes('key-for-a'), false);
    });

    test('retries without a schema when the server rejects it', async () => {
      const s = await serve((r) => ('response_format' in r.body || 'output_config' in r.body ? { status: 400 } : wrap(GOOD)));
      await setAiEndpoint(provider, { url: s.url, model: 'm' });
      assert.equal(s.seen.length, 2);
    });

    test('does not follow redirects', async () => {
      const other = await serve(() => wrap(GOOD));
      const s = await serve(() => ({ status: 307, headers: { location: `${other.url}/v1` } }));
      await assert.rejects(setAiEndpoint(provider, { url: s.url, model: 'm', key: 'k' }), /redirects/);
      assert.equal(other.seen.length, 0);
    });

    test('a failed test saves nothing and names the server', async () => {
      const cases: [Reply, RegExp][] = [
        [{ status: 401 }, /did not accept the key/],
        [{ status: 404 }, /did not find the address or the model “m”/],
        [{ status: 503 }, /having trouble/],
        [{ json: { hello: 1 } }, /could not read|format Cleanly needs/],
        [wrap('just chatting'), /format Cleanly needs/],
        [{ json: { content: [null], choices: [null] } }, /format Cleanly needs/],
      ];
      for (const [reply, message] of cases) {
        const s = await serve(() => reply);
        await assert.rejects(setAiEndpoint(provider, { url: s.url, model: 'm' }), message);
      }
      const gone = await serve(() => ({}));
      await new Promise((done) => gone.server.close(done));
      await assert.rejects(setAiEndpoint(provider, { url: gone.url, model: 'm' }), /Could not reach 127\.0\.0\.1/);
      assert.deepEqual((await getSettings()).aiEndpoints, {});
    });

    test('an unlisted path is never "safe"', async () => {
      const s = await serve(() => wrap('{"answer":"a","suggestions":[{"path":"C:/Windows","verdict":"safe","reason":"r"}]}'));
      const url = `${s.url}${provider === 'chatgpt' ? '/v1' : ''}`;
      await saveEndpoint(provider, { url, model: 'm', key: null });
      await setSettings({ aiProvider: provider });
      assert.equal((await askAi('q', {}, { provider, url, model: 'm' })).suggestions[0]?.verdict, 'review');
    });
  });
}

test('a question is not sent when its destination changed meanwhile', async () => {
  const s = await serve(() => openai(GOOD));
  const saved = await setAiEndpoint('chatgpt', { url: s.url, model: 'm' });
  await setSettings({ aiProvider: 'chatgpt' });
  await assert.rejects(askAi('q', {}, { provider: 'claude' }), /changed/);
  await assert.rejects(askAi('q', {}, { provider: 'chatgpt' }), /changed/);
  assert.equal(s.seen.length, 1);
  const url = saved.aiEndpoints.chatgpt?.url;
  await assert.rejects(askAi('q', {}, { provider: 'chatgpt', url, model: 'other' }), /changed/);
  await askAi('q', {}, { provider: 'chatgpt', url, model: 'm' });
  assert.equal(s.seen.length, 2);
});

test('a question is not sent when a removal starts while it waits for another change', async () => {
  const s = await serve(() => openai(GOOD));
  const url = (await setAiEndpoint('chatgpt', { url: s.url, model: 'm' })).aiEndpoints.chatgpt?.url;
  await setSettings({ aiProvider: 'chatgpt' });
  const { rename } = fs;
  let release = () => {};
  const held = new Promise<void>((done) => (release = done));
  fs.rename = async (from, to) => held.then(() => rename(from, to));
  try {
    const other = saveEndpoint('claude', { url: 'http://localhost:1', model: 'm', key: null });
    const question = assert.rejects(askAi('q', {}, { provider: 'chatgpt', url, model: 'm' }), /was not sent/);
    await new Promise((done) => setImmediate(done));
    const removal = setAiEndpoint('chatgpt', null);
    release();
    await Promise.all([other, question, removal]);
  } finally {
    fs.rename = rename;
  }
  assert.equal(s.seen.length, 1);
});

test('a slow test cannot bring back an endpoint that was removed meanwhile', async () => {
  let release = () => {};
  const arrived = new Promise<void>((seen) => {
    void serve(() => openai(GOOD)).then((s) => {
      const listeners = s.server.listeners('request') as http.RequestListener[];
      s.server.removeAllListeners('request');
      s.server.on('request', (req, res) => {
        release = () => listeners.forEach((l) => l(req, res));
        seen();
      });
      pending = setAiEndpoint('chatgpt', { url: s.url, model: 'm' });
      pending.catch(() => undefined);
    });
  });
  let pending: Promise<unknown> = Promise.resolve();
  await arrived;
  await setAiEndpoint('chatgpt', null);
  release();
  await assert.rejects(pending, /changed while the test/);
  assert.deepEqual((await getSettings()).aiEndpoints, {});
});

test('a test that borrowed the old key cannot undo a key change', async () => {
  let release = () => {};
  let held: Promise<unknown> = Promise.resolve();
  let hold = false;
  const s = await serve(() => openai(GOOD));
  const [answer] = s.server.listeners('request') as http.RequestListener[];
  s.server.removeAllListeners('request');
  s.server.on('request', (req, res) => {
    if (!hold) return answer!(req, res);
    hold = false;
    release = () => answer!(req, res);
  });
  await setAiEndpoint('chatgpt', { url: s.url, model: 'm', key: 'old-key' });
  hold = true;
  held = setAiEndpoint('chatgpt', { url: s.url, model: 'm2' });
  held.catch(() => undefined);
  while (hold) await new Promise((r) => setTimeout(r, 5));
  await setAiEndpoint('chatgpt', { url: s.url, model: 'm', key: 'new-key' });
  release();
  await assert.rejects(held, /changed while the test/);
  assert.equal((await getEndpoint('chatgpt'))?.key, 'new-key');
});

test('an edit that starts while a change is being written uses the new state', async () => {
  const s = await serve(() => openai(GOOD));
  const at = { url: s.url, model: 'm' };
  await setAiEndpoint('chatgpt', { ...at, key: 'old-key' });
  // both start in the same tick, so the edit always overlaps the write
  await Promise.all([setAiEndpoint('chatgpt', null), setAiEndpoint('chatgpt', at)]);
  assert.equal((await getEndpoint('chatgpt'))?.key, null);
  assert.equal(s.seen.at(-1)?.headers.authorization, undefined);
});

test('the Claude deadline also covers a reply that never finishes', async () => {
  const server = http.createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'application/json' });
    res.write('{');
  });
  servers.push(server);
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done));
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const real = AbortSignal.timeout;
  AbortSignal.timeout = () => real.call(AbortSignal, 200);
  try {
    await assert.rejects(askClaude({ apiKey: '', endpoint: { url, model: 'm', key: null }, system: 's', user: 'u' }), /took too long/);
  } finally {
    AbortSignal.timeout = real;
    server.closeAllConnections();
  }
});

test('overlapping saves keep both endpoints', async () => {
  const e = { url: 'http://localhost:1/v1', model: 'm', key: null };
  await Promise.all([saveEndpoint('claude', e), saveEndpoint('chatgpt', e)]);
  assert.deepEqual(Object.keys((await getSettings()).aiEndpoints).sort(), ['chatgpt', 'claude']);
});

test('ANTHROPIC_CUSTOM_HEADERS never reach a custom endpoint', async () => {
  const s = await serve(() => claude(GOOD));
  process.env.ANTHROPIC_CUSTOM_HEADERS = 'X-Other: other-secret\nAuthorization: Bearer other-secret';
  try {
    await setAiEndpoint('claude', { url: s.url, model: 'm', key: 'gateway-key' });
  } finally {
    delete process.env.ANTHROPIC_CUSTOM_HEADERS;
  }
  assert.equal(JSON.stringify(s.seen).includes('other-secret'), false);
  assert.equal(s.seen[0]?.headers.authorization, 'Bearer gateway-key');
});

test('ANTHROPIC_BASE_URL cannot redirect the official key', async () => {
  const s = await serve(() => claude(GOOD));
  const realFetch = globalThis.fetch;
  const urls: string[] = [];
  process.env.ANTHROPIC_BASE_URL = s.url;
  globalThis.fetch = async (input) => {
    urls.push(String(input instanceof Request ? input.url : input));
    return new Response('{}', { status: 401 });
  };
  try {
    await assert.rejects(askClaude({ apiKey: OFFICIAL_KEY, system: 's', user: 'u' }), /key was rejected/);
  } finally {
    globalThis.fetch = realFetch;
    delete process.env.ANTHROPIC_BASE_URL;
  }
  assert.equal(s.seen.length, 0);
  assert.ok(urls.length > 0 && urls.every((u) => u.startsWith('https://api.anthropic.com/')));
});
