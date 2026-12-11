'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const http = require('node:http');
const os = require('node:os');
const path = require('node:path');
const { execFile } = require('node:child_process');
const { promisify } = require('node:util');
const execFileAsync = promisify(execFile);

const { buildOpenAIRequest, providerRequestBody, requestBodyConfigError } = require('../lib/api/client.cjs');
const { buildDefaultConfig } = require('../lib/config.cjs');

const CLI_BIN = path.resolve(__dirname, '..', 'bin', 'cli.cjs');
const base = { baseUrl: 'http://x/v1', model: 'deepseek-flash', userContent: 'hi', maxTokens: 100, temperature: 0.2 };

test('request body: provider extras are merged but cannot replace model, messages, tokens or temperature', () => {
  const { body, reqTimeout } = buildOpenAIRequest({
    ...base,
    extraBody: { thinking: { type: 'disabled' }, model: 'other', messages: [], max_tokens: 1, temperature: 2 },
  });
  assert.deepEqual(body.thinking, { type: 'disabled' });
  assert.equal(body.model, 'deepseek-flash');
  assert.equal(body.messages.length, 1);
  assert.equal(body.max_tokens, 100);
  assert.equal(body.temperature, 0.2);
  assert.equal(reqTimeout, 120000);
});

test('request body: thinking turned on drops temperature and uses the reasoning timeout', () => {
  const on = buildOpenAIRequest({ ...base, extraBody: { thinking: { type: 'enabled' } } });
  assert.equal('temperature' in on.body, false);
  assert.equal(on.reqTimeout, 300000);
  const effort = buildOpenAIRequest({ ...base, extraBody: { reasoning_effort: 'high' } });
  assert.equal('temperature' in effort.body, false);
  const none = buildOpenAIRequest(base);
  assert.equal(none.body.temperature, 0.2);
  assert.equal('thinking' in none.body, false);
});

test('request body: reason mode picks reasonRequestBody, other modes requestBody', () => {
  const cfg = { requestBody: { a: 1 }, reasonRequestBody: { b: 2 } };
  assert.deepEqual(providerRequestBody('reason', cfg), { b: 2 });
  assert.deepEqual(providerRequestBody('chat', cfg), { a: 1 });
  assert.deepEqual(providerRequestBody('batch', cfg), { a: 1 });
  assert.deepEqual(providerRequestBody('status', cfg), { a: 1 });
  assert.equal(providerRequestBody('chat', {}), null);
  assert.equal(requestBodyConfigError('p', cfg), '');
  assert.match(requestBodyConfigError('p', { requestBody: 'x' }), /"requestBody" of API provider "p" must be a JSON object/);
  assert.match(requestBodyConfigError('p', { reasonRequestBody: [] }), /"reasonRequestBody"/);
});

test('default DeepSeek provider uses deepseek-flash with thinking off for chat and on for reason', () => {
  const ds = buildDefaultConfig().profiles.personal.apiProviders.deepseek;
  assert.equal(ds.defaultModel, 'deepseek-flash');
  assert.deepEqual(providerRequestBody('chat', ds), { thinking: { type: 'disabled' } });
  assert.deepEqual(providerRequestBody('reason', ds), { thinking: { type: 'enabled' } });
});

test('run-api sends the configured extras end to end, and refuses a malformed requestBody', async () => {
  const bodies = [];
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => (raw += c));
    req.on('end', () => {
      bodies.push(JSON.parse(raw));
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ choices: [{ message: { content: 'ok' }, finish_reason: 'stop' }] }));
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const cfgDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aitk-body-'));
  const writeCfg = (provider) =>
    fs.writeFileSync(
      path.join(cfgDir, 'config.json'),
      JSON.stringify({
        activeProfile: 'test',
        logRuns: false,
        profiles: {
          test: {
            defaultCliProvider: 'claude',
            defaultApiProvider: 'ds',
            cliProviders: { claude: { kind: 'claude', command: 'claude' } },
            apiProviders: {
              ds: { baseUrl: `http://127.0.0.1:${server.address().port}/v1`, apiKeyEnv: '', external: false, defaultModel: 'm', ...provider },
            },
          },
        },
      })
    );
  const env = { ...process.env, AI_TEAM_CONFIG_DIR: cfgDir, AI_TEAM_NO_LOG: '1' };
  try {
    writeCfg({ requestBody: { thinking: { type: 'disabled' } }, reasonRequestBody: { thinking: { type: 'enabled' } } });
    await execFileAsync(process.execPath, [CLI_BIN, 'run-api', 'chat', '--cwd', cfgDir, '--prompt', 'x'], { env });
    await execFileAsync(process.execPath, [CLI_BIN, 'run-api', 'reason', '--cwd', cfgDir, '--prompt', 'x'], { env });
    assert.deepEqual(bodies[0].thinking, { type: 'disabled' });
    assert.equal(typeof bodies[0].temperature, 'number');
    assert.deepEqual(bodies[1].thinking, { type: 'enabled' });
    assert.equal('temperature' in bodies[1], false);

    writeCfg({ requestBody: 'thinking off' });
    const bad = await execFileAsync(process.execPath, [CLI_BIN, 'run-api', 'chat', '--cwd', cfgDir, '--prompt', 'x'], { env }).catch(
      (e) => e
    );
    assert.equal(bad.code, 2);
    assert.match(bad.stderr, /must be a JSON object/);
    assert.equal(bodies.length, 2);
  } finally {
    server.close();
    fs.rmSync(cfgDir, { recursive: true, force: true });
  }
});
