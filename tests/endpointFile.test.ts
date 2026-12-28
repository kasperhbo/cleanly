// In its own file, so the settings service starts with this damaged endpoints.json.
import assert from 'node:assert/strict';
import { writeFileSync } from 'node:fs';
import path from 'node:path';
import { test } from 'node:test';
import { app } from 'electron';
import { askAi, setAiEndpoint } from '../electron/services/ai';
import { getSettings, parseEndpoints, saveEndpoint, setApiKey } from '../electron/services/settings';

test('a damaged file blocks questions until the user chooses again', async () => {
  writeFileSync(path.join(app.getPath('userData'), 'endpoints.json'), '{"claude": {"url": "http://loc');
  await setApiKey('claude', 'sk-official-key-0123456789');
  assert.deepEqual((await getSettings()).brokenEndpoints, ['claude', 'chatgpt']);

  const realFetch = globalThis.fetch;
  let sent = 0;
  globalThis.fetch = async () => {
    sent++;
    return new Response('{}', { status: 401 });
  };
  try {
    await assert.rejects(askAi('q', {}, { provider: 'claude' }), /could not be read/);
    assert.equal(sent, 0);

    // changing one provider does not settle the other
    await saveEndpoint('chatgpt', { url: 'http://localhost:1/v1', model: 'm', key: null });
    assert.deepEqual((await getSettings()).brokenEndpoints, ['claude']);

    await setAiEndpoint('claude', null);
    assert.deepEqual((await getSettings()).brokenEndpoints, []);
    await assert.rejects(askAi('q', {}, { provider: 'claude' }), /key was rejected/);
    assert.equal(sent, 1);
  } finally {
    globalThis.fetch = realFetch;
  }
});

test('tells a missing endpoint from an unusable one', () => {
  const ok = { url: 'http://localhost:1/v1', model: 'm' };
  assert.deepEqual(parseEndpoints('{}'), {});
  assert.deepEqual(parseEndpoints(JSON.stringify({ chatgpt: ok })), { chatgpt: ok });
  assert.deepEqual(parseEndpoints(JSON.stringify({ claude: null, chatgpt: ok })), { claude: null, chatgpt: ok });
  assert.deepEqual(parseEndpoints(JSON.stringify({ chatgpt: { ...ok, url: 'http://example.com' } })), { chatgpt: null });
  for (const bad of [null, '', '[]', 'null']) assert.deepEqual(parseEndpoints(bad), { claude: null, chatgpt: null });
});
