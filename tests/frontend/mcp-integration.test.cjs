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
    $, state, URL, location: { origin }, guardAsyncFocus: () => () => {},
    api: async path => {
      assert.equal(path, '/api/integrations/mcp?include_controls=true');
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

test('one click enables the local endpoint and shows a Claude command without the workspace key', async () => {
  const f = fixture();
  let enabled = false;
  let finish;
  let updates = 0;
  f.context.api = async (path, options) => {
    if (!options) return { enabled, url: enabled ? canonicalUrl : null, can_manage: true };
    assert.equal(path, '/api/integrations/mcp');
    assert.equal(options.method, 'PUT');
    updates++;
    const requested = JSON.parse(options.body).enabled;
    await new Promise(resolve => { finish = resolve; });
    enabled = requested;
  };

  await f.context.loadMcpIntegration();
  assert.equal(f.$('#toggleMcp').textContent, 'Enable MCP');
  assert.equal(f.$('#toggleMcp').hidden, false);
  assert.equal(f.$('#mcpClaudeCommand').value, '');
  const saving = f.context.toggleMcpIntegration();
  f.state.activeView = 'sources';
  f.state.activeView = 'settings';
  await f.context.loadMcpIntegration();
  assert.equal(f.$('#toggleMcp').disabled, true);
  await f.context.toggleMcpIntegration();
  assert.equal(updates, 1);
  finish();
  await saving;

  assert.equal(f.$('#toggleMcp').textContent, 'Disable MCP');
  assert.equal(f.$('#toggleMcp').disabled, false);
  assert.equal(f.$('#mcpUrl').value, canonicalUrl);
  const command = f.$('#mcpClaudeCommand').value;
  assert.ok(command.startsWith("claude mcp add-json opsgraph '"));
  assert.deepEqual(JSON.parse(command.split("'")[1]), {
    type: 'http', url: canonicalUrl, headers: { 'X-OpsGraph-Key': '${OPSGRAPH_API_KEY}' },
  });
  await f.context.copyMcpField('#mcpClaudeCommand', 'Claude Code command copied.');
  assert.equal(f.copied[0], command);

  const disabling = f.context.toggleMcpIntegration();
  finish();
  await disabling;
  assert.equal(f.$('#toggleMcp').textContent, 'Enable MCP');
  assert.equal(f.$('#mcpClaudeCommand').value, '');
});

test('a failed MCP update reloads the backend state and offers a retry', async () => {
  const f = fixture();
  f.context.api = async (_path, options) => {
    if (options) throw new Error('Connection interrupted');
    return { enabled: false, url: null, can_manage: true };
  };
  await f.context.loadMcpIntegration();
  await f.context.toggleMcpIntegration();
  assert.match(f.$('#mcpStatus').textContent, /Could not change MCP/);
  assert.equal(f.$('#toggleMcp').disabled, false);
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
