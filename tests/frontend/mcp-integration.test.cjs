'use strict';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('node:fs');
const vm = require('node:vm');

const source = fs.readFileSync('src/opsgraph/web/static/app.js', 'utf8');
const origin = 'http://127.0.0.1:18760';
const canonicalUrl = `${origin}/mcp`;

function fixture() {
  const nodes = new Map();
  const $ = id => {
    if (!nodes.has(id)) nodes.set(id, { value: '', textContent: '', hidden: false });
    return nodes.get(id);
  };
  const copied = [];
  const state = { authenticated: true, authEpoch: 0, activeView: 'settings' };
  const context = vm.createContext({
    $, state, URL, location: { origin },
    api: async path => {
      assert.equal(path, '/api/integrations/mcp');
      return { enabled: true, url: canonicalUrl };
    },
    navigator: { clipboard: { writeText: async value => copied.push(value) } },
  });
  const start = source.indexOf('  function renderMcpIntegration(');
  const end = source.indexOf('  async function loadWorkspace(', start);
  vm.runInContext(source.slice(start, end), context);
  return { $, copied, context, state };
}

test('MCP copies the exact local URL and a script that reads its key from the environment', async () => {
  const f = fixture();
  await f.context.loadMcpIntegration();
  assert.equal(f.$('#mcpSetup').hidden, false);
  await f.context.copyMcpField('#mcpUrl', 'Local MCP URL copied.');
  await f.context.copyMcpField('#mcpClientExample', 'Client example copied.');
  assert.equal(f.copied[0], canonicalUrl);
  assert.ok(f.copied[1].includes(JSON.stringify(canonicalUrl)));
  assert.match(f.copied[1], /os\.environ\["OPSGRAPH_API_KEY"\]/);
  assert.equal(f.$('#mcpCopyStatus').textContent, 'Client example copied.');
});

test('MCP does not offer setup for disabled, remote, or noncanonical endpoints', async () => {
  const f = fixture();
  for (const payload of [
    { enabled: false, url: canonicalUrl },
    { enabled: true, url: 'http://192.0.2.1/mcp' },
    { enabled: true, url: `${canonicalUrl}/` },
    { enabled: true, url: `${canonicalUrl}?key=unexpected` },
  ]) {
    f.context.api = async () => payload;
    await f.context.loadMcpIntegration();
    assert.equal(f.$('#mcpSetup').hidden, true);
    assert.equal(f.$('#mcpUrl').value, '');
    assert.equal(f.$('#mcpClientExample').value, '');
  }
});

test('enabled MCP without a canonical address explains how to open the local dashboard', async () => {
  const f = fixture();
  f.context.api = async () => ({ enabled: true, url: null });
  await f.context.loadMcpIntegration();
  assert.match(f.$('#mcpStatus').textContent, /^Enabled.*127\.0\.0\.1/);
  assert.equal(f.$('#mcpSetup').hidden, true);
});

test('a clipboard completion from an earlier Settings visit does not announce again', async () => {
  const f = fixture();
  await f.context.loadMcpIntegration();
  let finishCopy;
  f.context.navigator.clipboard.writeText = () => new Promise(resolve => { finishCopy = resolve; });
  const oldCopy = f.context.copyMcpField('#mcpUrl', 'Local MCP URL copied.');
  f.state.activeView = 'sources';
  f.state.activeView = 'settings';
  await f.context.loadMcpIntegration();
  finishCopy();
  await oldCopy;
  assert.equal(f.$('#mcpUrl').value, canonicalUrl);
  assert.equal(f.$('#mcpCopyStatus').textContent, '');
});

test('a late local MCP status cannot expose setup after disconnect or replace newer status', async () => {
  const f = fixture();
  let respond;
  f.context.api = () => new Promise(resolve => { respond = resolve; });
  const inFlight = f.context.loadMcpIntegration();
  f.state.authenticated = false;
  f.state.authEpoch++;
  respond({ enabled: true, url: canonicalUrl });
  await inFlight;
  assert.equal(f.$('#mcpSetup').hidden, true);

  f.state.authenticated = true;
  const older = f.context.loadMcpIntegration();
  f.context.api = async () => ({ enabled: false, url: null });
  await f.context.loadMcpIntegration();
  respond({ enabled: true, url: canonicalUrl });
  await older;
  assert.match(f.$('#mcpStatus').textContent, /^Disabled/);
  assert.equal(f.$('#mcpSetup').hidden, true);
});
