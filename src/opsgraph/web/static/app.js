(() => {
  'use strict';
  const $ = (selector, root = document) => root.querySelector(selector);
  const $$ = (selector, root = document) => [...root.querySelectorAll(selector)];
  const esc = value => String(value ?? '').replace(/[&<>"']/g, char => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]);
  const json = value => JSON.stringify(value, null, 2);
  const stamp = value => value ? new Date(value).toLocaleString(undefined, { timeZoneName: 'short' }) : 'Not recorded';
  const viewState = window.OpsGraphViewState;
  const terminal = status => ['completed', 'failed', 'blocked', 'interrupted', 'cancelled'].includes(status);
  const providerPresets = {
    ollama: { endpoint: 'http://127.0.0.1:11434/v1', local: true },
    lm_studio: { endpoint: 'http://127.0.0.1:1234/v1', local: true },
    vllm: { endpoint: 'http://127.0.0.1:8001/v1', local: true },
    openai: { endpoint: 'https://api.openai.com/v1', fixed: true },
    openrouter: { endpoint: 'https://openrouter.ai/api/v1', fixed: true },
    groq: { endpoint: 'https://api.groq.com/openai/v1', fixed: true },
    together: { endpoint: 'https://api.together.xyz/v1', fixed: true },
    mistral: { endpoint: 'https://api.mistral.ai/v1', fixed: true },
    anthropic: { endpoint: '', fixed: true },
    custom_openai: { endpoint: '' },
  };
  const state = { authenticated: false, activeView: 'investigations', sources: [], skills: [], runs: [], conversations: [], conversation: null, conversationToken: 0, run: null, runEvents: [], runEventsLoaded: false, policy: null, lastEvent: null, busy: false, modelTested: false, providerBusy: false, providerDirty: false, providerConfiguration: null, workflowBuildToken: 0, providerTestToken: 0, sourceDirty: false, sourceEditingId: null, stream: null, streamToken: 0, lastEventId: 0, pending: null, activeDrawer: null, returnFocus: null, savedSkill: null, skillEditToken: 0, authEpoch: 0, navigationEpoch: 0, sourceSetupToken: 0, roleGuideToken: 0, hostingGuides: [], hostingDefault: 'self_hosted', hostingToken: 0, reportToken: 0, report: null, reportRunId: null };
  const key = () => { const value = sessionStorage.getItem('opsgraph.workspaceKey'); return validWorkspaceKey(value) ? value : ''; };
  state.sourceWizard = window.OpsGraphSourceSetup?.mount({
    document, storage: sessionStorage, request: api, dirty: markSourceDirty,
    guardFocus: control => guardAsyncFocus(control, $('#connectionSaveStatus')),
    discovered: discoverConnectionTables, authenticated: () => state.authenticated,
    source: () => state.sources.find(item => item.id === ($('#sourceSetup').dataset.sourceId || $('#sourceId').value)),
  });
  const workOutcomes = window.OpsGraphWorkOutcomes?.mount({ request: api, authenticated: () => state.authenticated, openRun, download, preserveFocus });
  // A launcher supplies only a short-lived single-use token, never the API key.
  const launchToken = new URLSearchParams(location.hash.slice(1)).get('connect');
  if (launchToken !== null) history.replaceState(null, '', location.pathname + location.search);

  function validWorkspaceKey(value) {
    return typeof value === 'string' && /^[\x20-\x7e]+$/.test(value) && Boolean(value.trim());
  }
  function runId(value) {
    if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(value)) {
      throw new Error('Invalid saved investigation identifier. Select an investigation from history.');
    }
    return value;
  }
  function apiPath(value) {
    if (typeof value !== 'string' || !value.startsWith('/api/') || /[\\\x00-\x20\x7f#]/.test(value)) {
      throw new Error('Invalid backend request path. Reload OpsGraph and retry.');
    }
    const url = new URL(value, location.origin);
    const segments = value.split('?')[0].split('/');
    if (url.origin !== location.origin || url.pathname !== value.split('?')[0] || segments.some(part => {
      const decoded = decodeURIComponent(part);
      return decoded === '.' || decoded === '..' || /[\/\\\x00-\x1f\x7f]/.test(decoded);
    })) throw new Error('Invalid backend request path. Reload OpsGraph and retry.');
    return url.href;
  }

  function notice(id, message = '') { const node = $(id); node.textContent = message; node.hidden = !message; }
  function preserveFocus(update) {
    const bookmark = viewState.focusBookmark(document);
    update();
    if (!state.activeDrawer && bookmark.node && !bookmark.node.isConnected) viewState.focusTarget(bookmark, document)?.focus({ preventScroll: true });
  }
  function guardAsyncFocus(control, fallback = null) {
    if (document.activeElement !== control) return () => {};
    let moved = false;
    const track = event => {
      if (event.type !== 'focusin' || (event.target !== control && event.target !== document.body)) moved = true;
    };
    const events = ['focusin', 'pointerdown', 'keydown'];
    events.forEach(type => document.addEventListener(type, track, true));
    return (restore = true) => {
      events.forEach(type => document.removeEventListener(type, track, true));
      if (!restore || moved || document.activeElement !== document.body) return;
      const available = node => node?.isConnected && !node.disabled && node.getClientRects().length;
      const target = available(control) ? control : available(fallback) ? fallback : null;
      if (!target) return;
      if (target === fallback && !target.hasAttribute('tabindex')) target.setAttribute('tabindex', '-1');
      target.focus({ preventScroll: true });
    };
  }
  function errorMessage(payload, fallback) {
    if (typeof payload.detail === 'string') return payload.detail;
    if (Array.isArray(payload.detail)) return payload.detail.map(item => `${(item.loc || []).filter(part => part !== 'body').join('.')}: ${item.msg}`).join('\n');
    return fallback;
  }
  async function api(path, options = {}) {
    const requestPath = apiPath(path);
    const requestKey = key();
    if (!requestKey) throw new Error('Connect your workspace using its key first.');
    let response;
    try {
      response = await fetch(requestPath, { ...options, redirect: 'error', cache: 'no-store', headers: { Accept: 'application/json', 'X-OpsGraph-Key': requestKey, ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...options.headers } });
    } catch (error) {
      if (error.name === 'AbortError') throw error;
      throw new Error('Cannot reach OpsGraph. Check the backend and network, then retry or reopen the investigation. A lost connection does not tell us whether an operation was accepted.');
    }
    const payload = await response.json().catch(() => ({}));
    if (key() !== requestKey) throw new Error('Workspace connection changed; the previous response was discarded.');
    if (!response.ok) {
      const error = new Error(errorMessage(payload, `Request failed (${response.status}). Retry or check the backend connection.`));
      if (response.status === 401) error.message = 'Workspace key was rejected. Reconnect using the key configured on the backend.';
      error.status = response.status;
      error.diagnostic = payload.diagnostic;
      throw error;
    }
    return payload;
  }
  function showView(name, focus = true, historyMode = 'pushState') {
    state.updateViewHistory?.(name, historyMode);
    workOutcomes?.viewChanged(name);
    state.activeView = name;
    if (name === 'sources' && state.workspaceLoading) {
      $('#addSource').disabled = true;
      $('#addSource').textContent = 'Connecting workspace…';
    }
    state.sourceWizard?.rememberView(name);
    $$('[data-view-panel]').forEach(panel => { panel.hidden = panel.dataset.viewPanel !== name; panel.classList.toggle('active', !panel.hidden); });
    $$('.nav-item').forEach(button => { const active = button.dataset.view === name; button.classList.toggle('active', active); active ? button.setAttribute('aria-current', 'page') : button.removeAttribute('aria-current'); });
    if (focus) {
      const heading = name === 'investigations' && $('#historyPanel').hidden
        ? ($('#runWorkspace').hidden ? $('#composerTitle') : $('#caseTitle'))
        : $(`[data-view-panel="${name}"] h1`);
      heading?.setAttribute('tabindex', '-1'); heading?.focus({ preventScroll: true });
    }
    if (state.authenticated && !state.workspaceLoading) refreshView(name);
  }
  function historyView(entry) {
    return $$('.nav-item').find(item => item.dataset.view === entry?.view)?.dataset.view;
  }
  function updateViewHistory(name, mode) {
    if (historyView(history.state) !== name) history[mode]({ view: name }, '');
  }
  function restoreHistoryView(entry) {
    state.navigationEpoch++;
    closeDrawer(false);
    const name = historyView(entry) || 'investigations';
    showView(name, true, 'replaceState');
    const heading = document.activeElement;
    if (heading && heading !== document.body) heading.scrollIntoView({ block: 'nearest', behavior: 'instant' });
  }
  function refreshView(name) {
    const epoch = state.authEpoch;
    const showError = error => { if (epoch === state.authEpoch) notice('#globalError', error.message); };
    switch (name) {
      case 'audit': void loadAudit().catch(showError); break;
      case 'policies': void loadPolicy().catch(showError); break;
      case 'investigations': void loadHistory().catch(showError); break;
      case 'settings': void loadMcpIntegration(); break;
      case 'work-outcomes': void workOutcomes?.refresh(); break;
    }
  }
  function openDrawer(id, trigger) {
    if (state.activeDrawer) closeDrawer(false);
    state.activeDrawer = document.getElementById(id);
    if (id === 'credentialDrawer') $('#credentialSourceSetup').hidden = true;
    state.returnFocus = trigger?.node ? trigger : { node: trigger || document.activeElement, key: (trigger || document.activeElement)?.dataset?.focusKey || null };
    if (state.activeDrawer.tagName === 'DIALOG') state.activeDrawer.setAttribute('open', '');
    state.activeDrawer.classList.add('open'); state.activeDrawer.setAttribute('aria-hidden', 'false');
    $('#drawerBackdrop').hidden = false;
    $$('.app-shell, .trust-bar, .skip-link').forEach(node => { node.inert = true; });
    $('.drawer-close', state.activeDrawer).focus();
  }
  function closeDrawer(restore = true) {
    if (!state.activeDrawer) return;
    if (state.activeDrawer.id === 'reportDrawer') resetReport();
    if (state.activeDrawer.id === 'credentialDrawer') state.sourceSetupAfterConnect = null;
    if (state.activeDrawer.tagName === 'DIALOG') state.activeDrawer.removeAttribute('open');
    state.activeDrawer.classList.remove('open'); state.activeDrawer.setAttribute('aria-hidden', 'true');
    $('#drawerBackdrop').hidden = true; $$('.app-shell, .trust-bar, .skip-link').forEach(node => { node.inert = false; });
    const target = viewState.focusTarget(state.returnFocus, document);
    state.activeDrawer = null; state.returnFocus = null;
    if (restore) { if (target?.isConnected) target.focus(); else $('#workspace').focus(); }
  }
  function download(filename, value) {
    const url = URL.createObjectURL(new Blob([json(value)], { type: 'application/json' }));
    const anchor = document.createElement('a'); anchor.href = url; anchor.download = filename;
    document.body.append(anchor); anchor.click(); anchor.remove();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }
  function stopStream() { state.streamToken++; state.stream?.abort(); state.stream = null; }
  const sourceReady = source => source?.kind === 'postgresql' && source.status === 'ready';
  const sourceReadinessPassed = source => sourceReady(source) && source.readiness?.status === 'ready';
  function selectedInvestigationSource(ready = state.sources.filter(sourceReady)) {
    return ready.find(source => source.id === $('#investigationSource').value) || (ready.length === 1 ? ready[0] : null);
  }
  function sourceForReadinessSetup() {
    const selected = state.sources.find(source => source.id === $('#investigationSource').value && sourceReady(source));
    return selected || state.sources.find(source => sourceReady(source) && !sourceReadinessPassed(source)) || state.sources.find(sourceReadinessPassed) || null;
  }
  function isConversationQuestion(question) {
    const text = question.trim().toLowerCase();
    let end = text.length;
    while (end > 0 && '?!.'.includes(text[end - 1])) end--;
    const normalized = text.slice(0, end).trim();
    return ['hi', 'hello', 'hey', 'thanks', 'thank you', 'what are you', 'who are you', 'what can you do', 'so what can you do', 'what can you help with', 'how does opsgraph work'].includes(normalized);
  }
  function readiness() {
    const ready = state.sources.filter(sourceReady);
    const verified = ready.filter(sourceReadinessPassed);
    const selectedSource = selectedInvestigationSource(ready);
    const sourceHasUnsavedEdits = state.sourceDirty && state.sourceEditingId === selectedSource?.id;
    const selectedVerified = sourceReadinessPassed(selectedSource) && !sourceHasUnsavedEdits;
    const modelReady = state.modelTested && !state.providerDirty;
    const conversationalQuestion = isConversationQuestion($('#investigationQuestion').value);
    $('#addSource').disabled = Boolean(state.workspaceLoading);
    $('#addSource').textContent = state.workspaceLoading ? 'Connecting workspace…' : 'Add source';
    $('#openCredential').textContent = state.authenticated ? 'Workspace connected' : 'Connect workspace';
    if ($('#credentialConnected')) $('#credentialConnected').hidden = !state.authenticated;
    if ($('#credentialForm')) $('#credentialForm').hidden = state.authenticated;
    $('#workspaceReadiness').textContent = state.authenticated ? 'Authenticated to this backend.' : 'Use the key created by your OpsGraph operator.';
    $('#sourceReadiness').textContent = ready.length ? `${ready.length} inspected PostgreSQL source${ready.length === 1 ? '' : 's'}.` : state.savedConnection ? 'Your database connection is saved. Choose its tables and check access.' : 'Configure and inspect an approved read-only source.';
    $('#modelReadiness').textContent = modelReady ? 'A recent model connection check passed on this backend.' : state.providerDirty ? 'Save and test the edited model configuration.' : state.providerConfiguration ? `${state.providerConfiguration.provider} / ${state.providerConfiguration.model} is saved. Run a real connection check.` : 'Run a current model connection check on this backend.';
    $('#readinessReadiness').textContent = sourceHasUnsavedEdits ? `Save and inspect the edited configuration for ${selectedSource.name || selectedSource.id}.` : selectedVerified ? `${selectedSource.name || selectedSource.id} passed a bounded no-value read.` : selectedSource ? `Run a bounded no-value read for ${selectedSource.name || selectedSource.id}.` : verified.length ? 'Select a readiness-checked source for this investigation.' : 'Approve a one-row, no-value database probe after source inspection.';
    const completed = [state.authenticated && !state.workspaceLoading, ready.length > 0, modelReady, selectedVerified];
    const current = completed.indexOf(false);
    const labels = ['Connect workspace', 'Inspect PostgreSQL', 'Check your model', 'Verify the path'];
    ['workspace', 'source', 'model', 'readiness'].forEach((step, index) => {
      const row = $(`#${step}Step`);
      row.classList.toggle('step-complete', completed[index]);
      row.classList.toggle('step-current', index === current);
      if (index === current) row.setAttribute('aria-current', 'step'); else row.removeAttribute('aria-current');
      const prefix = completed[index] ? '✓' : String(index + 1) + '.';
      $(`#${step}StepTitle`).textContent = `${prefix} ${labels[index]}${completed[index] ? ': complete' : ''}`;
    });
    ['#setupCredential', '#setupSource', '#setupModel', '#setupReadiness'].forEach((id, index) => {
      $(id).hidden = current !== index;
    });
    $('#setupSource').textContent = ready.length ? 'Review source' : 'Configure source';
    $('#setupModel').textContent = modelReady ? 'Review model' : state.providerConfiguration ? 'Check saved model' : 'Configure model';
    $('#setupReadiness').textContent = selectedVerified ? 'Review readiness' : 'Run readiness check';
    $('#saveSkill').disabled = !state.authenticated;
    const active = state.run && !terminal(state.run.status);
    $('#submitRun').disabled = state.busy || !state.authenticated || sourceHasUnsavedEdits || (!conversationalQuestion && (!selectedVerified || !modelReady)) || (conversationalQuestion && !selectedSource) || Boolean(active);
    const linkedFollowup = Boolean(state.run);
    $('#investigationSource').disabled = linkedFollowup || state.busy;
    $('#sourceComposerField').classList.toggle('is-locked', linkedFollowup);
    $('#sourceLockBadge').hidden = !linkedFollowup;
    $('#sourceFieldHelp').textContent = linkedFollowup ? 'Follow-ups use the same source. Start a new investigation to change it.' : sourceHasUnsavedEdits ? 'This source has unsaved edits. Save, inspect, and run readiness again before investigating.' : selectedSource && !selectedVerified ? 'Run this source’s bounded readiness check before investigating.' : 'Choose an inspected and readiness-checked source.';
    $('#investigationSkill').disabled = state.busy || Boolean(active);
    $('#playbookFieldHelp').textContent = active ? 'Available when the current investigation finishes or stops.' : linkedFollowup ? 'Choose the playbook for this follow-up.' : 'Choose the playbook for this investigation.';
    $('#investigationQuestion').disabled = state.busy || Boolean(active);
    $('#submitRun').textContent = state.busy ? 'Submitting…' : state.run ? 'Send message' : 'Start investigation';
    $('#composerTitle').textContent = state.run ? 'Continue the conversation' : 'Start an investigation';
    $('#composerContext').textContent = active ? 'This investigation is still running. Wait for it to finish or cancel it.' : state.run ? 'Ask a follow-up, discuss the findings, or ask what OpsGraph can do. Your conversation stays together and earlier evidence is preserved.' : !state.authenticated ? 'Connect your workspace, inspect a source, and test your model before asking.' : !ready.length ? 'Configure a source in Sources. Model availability does not block source inspection.' : !modelReady ? state.providerDirty ? 'Save and test the edited model configuration before your first question.' : 'Test the actual model connection in Settings before your first question.' : sourceHasUnsavedEdits ? 'Save and inspect the edited source, then run its bounded readiness check again.' : !selectedVerified ? 'Review and run the selected source’s bounded readiness check before your first question.' : 'Choose a bounded operational question, including a time range where relevant.';
    if (state.run?.error?.code === 'clarification_required') {
      $('#composerTitle').textContent = 'Clarify your question';
      $('#composerContext').textContent = 'Answer the clarification above with the needed definitions, join keys or time rules. Your answer continues this conversation. No completed evidence is assumed from the question awaiting clarification.';
    }
    $('#testProvider').disabled = !state.authenticated || state.providerBusy || state.providerDirty;
    $('#providerFields').disabled = !state.authenticated || state.providerBusy || !state.providerConfiguration;
    renderComposerScope();
  }
  function scopeMarkup(fields) {
    return `<dl class="scope-summary-list">${Object.entries(fields).map(([label, value]) => `<div><dt>${esc(label)}</dt><dd>${esc(value)}</dd></div>`).join('')}</dl>`;
  }
  function durationLabel(milliseconds) {
    if (!Number.isFinite(milliseconds)) return '';
    if (milliseconds < 1000) return `${milliseconds} ms`;
    const seconds = Math.round(milliseconds / 1000);
    if (seconds < 60) return `${seconds} s`;
    const minutes = Math.floor(seconds / 60);
    const remainder = seconds % 60;
    return remainder ? `${minutes} min ${remainder} s` : `${minutes} min`;
  }
  function renderExecutionProgress() {
    if (!state.run) return;
    const progress = viewState.stageProgress(state.run.id, state.runEvents);
    const titles = {
      completed: 'Execution recorded',
      failed: 'Execution failed',
      blocked: 'Execution blocked',
      interrupted: 'Execution interrupted',
      cancelled: 'Execution cancelled',
      cancelling: 'Cancellation requested',
    };
    $('#executionTitle').textContent = state.run.error?.code === 'clarification_required' ? 'A little more context is needed' : titles[state.run.status] || 'Investigation in progress';
    $('.execution-card').dataset.state = state.run.error?.code === 'clarification_required' ? 'clarification' : state.run.status;
    if (state.run.configuration?.execution_kind === 'work_outcome') {
      $('#stageSummary').textContent = `Export check · no model invocation · ${(state.run.evidence || []).length} capture(s) retained`;
      $('#stageList').innerHTML = '<li class="stage-unavailable">Model stages do not apply to this audit. Inspect its recorded activity and captures.</li>';
      return;
    }
    if (!state.runEvents.length) {
      $('#stageSummary').textContent = state.runEventsLoaded || state.run.legacy_provenance
        ? 'Detailed stage history is unavailable for this saved attempt.'
        : 'Loading recorded stage history…';
      $('#stageList').innerHTML = '<li class="stage-unavailable">No recorded stage events are available.</li>';
      return;
    }
    const parts = [`${progress.completed} of ${progress.total} stages completed`];
    if (progress.current) parts.push(progress.current.label);
    if (progress.durationMs != null) parts.push(durationLabel(progress.durationMs));
    $('#stageSummary').textContent = parts.join(' · ');
    $('#stageList').innerHTML = progress.stages.map(stage => {
      const status = stage.status === 'complete' ? 'Completed' : stage.status === 'running' ? 'In progress' : 'Not started';
      const marker = stage.status === 'complete' ? '✓' : stage.status === 'running' ? '•' : '—';
      const elapsed = stage.elapsedMs == null ? '' : `<small>+${esc(durationLabel(stage.elapsedMs))}</small>`;
      return `<li class="stage-${esc(stage.status)}"><span aria-hidden="true">${marker}</span><div><b>${esc(stage.label)}</b><small>${esc(status)}</small></div>${elapsed}</li>`;
    }).join('');
  }
  function renderComposerScope() {
    const source = state.sources.find(item => item.id === $('#investigationSource').value);
    const skill = state.skills.find(item => item.id === ($('#investigationSkill').value || 'generic-readonly'));
    const preview = viewState.previewScope(source, skill, state.policy);
    if (!source) { $('#composerScope').textContent = 'Select a source to review its configured scope.'; return; }
    $('#composerScope').innerHTML = scopeMarkup({
      'Source': `${source.name} · ${source.id}`,
      'Source-approved tables': (source.allowed_tables || []).join(', ') || 'None — execution is blocked',
      'Source inspection': `${source.status} · ${source.inspected_at ? stamp(source.inspected_at) : 'Time unavailable'}`,
      'Selected playbook table scope': preview ? preview.tables.join(', ') || 'None — execution is blocked' : 'Not available until playbook and policy are loaded',
      'Query bounds preview': preview?.max_rows != null && preview?.timeout_ms != null ? `${preview.max_rows} rows per query · ${preview.timeout_ms} ms per query` : 'Unavailable',
      ...(skill?.workflow ? { 'Workflow query budget': `${skill.workflow.max_queries} total per attempt`, 'Follow-up query rounds': skill.workflow.follow_up_queries ? 'Allowed within the total budget' : 'Disabled' } : {}),
    }) + `<p class="helper">Configuration preview; the backend revalidates permissions and records effective bounds when execution starts. Column access follows database grants or restricted views. No business meaning or time filter is implied by selecting a table.</p>${preview?.blocked ? `<p class="notice error">${esc(preview.blocked)}</p>` : ''}`;
  }
  async function loadBootstrap() {
    try {
      const response = await fetch('/api/bootstrap', { cache: 'no-store', headers: { Accept: 'application/json' } });
      if (!response.ok) throw new Error('Backend configuration could not be read. Check that OpsGraph is running.');
      const bootstrap = await response.json(); const trust = bootstrap.trust || {};
      $('#runtimeDetails').textContent = json(bootstrap);
      $('#trustAccess').textContent = trust.access ? `Runtime ${trust.access}` : 'Runtime unverified';
      $('#trustAccess').className = `trust-signal ${trust.access === 'read-only' ? 'good' : trust.access ? 'failed' : 'checking'}`;
      $('#trustAccess').title = trust.access ? `Access: ${trust.access} · Deployment: ${trust.deployment || 'backend'}` : '';
      $('#trustEgress').textContent = trust.egress === false ? 'Egress off' : trust.egress === true ? 'Egress enabled' : 'Egress unverified';
      $('#trustEgress').className = `trust-signal ${trust.egress === false ? 'neutral' : trust.egress === true ? '' : 'checking'}`.trim();
      $('#trustModel').textContent = trust.model ? 'Model untested' : 'Model unconfigured';
      $('#trustModel').className = 'trust-signal checking';
      $('#trustModel').title = trust.model ? `Provider: ${trust.model}` : '';
    } catch (error) { notice('#globalError', error.message); $('#runtimeDetails').textContent = error.message; }
  }
  function clearProviderVerification() {
    if (state.providerExpiryTimer !== undefined) clearTimeout(state.providerExpiryTimer);
    state.providerExpiryTimer = undefined;
    state.providerVerification = null;
    state.modelTested = false;
  }
  function applyProviderVerification(verification) {
    clearProviderVerification();
    const status = verification?.status || 'untested';
    const seconds = Number(verification?.valid_for_seconds);
    const matches = typeof verification?.configuration_revision === 'string' && verification.configuration_revision === state.providerConfiguration?.revision;
    const verified = state.authenticated && !state.providerDirty && matches && status === 'verified' && Number.isFinite(seconds) && seconds > 0 && seconds <= 900;
    state.modelTested = verified;
    if (verified) {
      state.providerVerification = verification;
      $('#providerTestStatus').textContent = `Recent model connection check passed · ${stamp(verification.checked_at)}. Source readiness is checked separately.`;
      $('#trustModel').textContent = 'Model reachable';
      $('#trustModel').className = 'trust-signal good';
      state.providerExpiryTimer = setTimeout(() => {
        if (state.providerVerification !== verification) return;
        clearProviderVerification();
        $('#providerTestStatus').textContent = 'The model connection check expired. Test the connection again before investigating.';
        $('#trustModel').textContent = 'Model check expired';
        $('#trustModel').className = 'trust-signal checking';
        readiness();
      }, Math.ceil(seconds * 1000));
    } else {
      const effective = state.providerDirty || !matches ? 'untested' : status;
      const labels = { untested: 'Model untested', checking: 'Checking model', failed: 'Model unreachable', expired: 'Model check expired' };
      $('#trustModel').textContent = labels[effective] || 'Model unverified';
      $('#trustModel').className = effective === 'failed' ? 'trust-signal failed' : 'trust-signal checking';
      let detail = 'Run an actual model connection test before investigating.';
      if (state.providerDirty) detail = 'Configuration changed. Save and run a new actual model connection test.';
      else if (matches && verification?.detail) detail = verification.detail;
      $('#providerTestStatus').textContent = detail;
    }
    readiness();
  }
  async function loadProvider() {
    const epoch = state.authEpoch; const token = state.providerTestToken;
    try {
      const current = await api('/api/providers/current');
      if (epoch !== state.authEpoch || token !== state.providerTestToken) return;
      const health = current.health || {};
      const configuration = state.providerConfiguration || {};
      $('#providerConfig').innerHTML = `<div><dt>Connection preset</dt><dd>${esc(configuration.provider || 'Not reported')}</dd></div><div><dt>Protocol adapter</dt><dd>${esc(configuration.adapter || health.provider || 'Not reported')}</dd></div><div><dt>Configured model</dt><dd>${esc(health.model || configuration.model || 'Not reported')}</dd></div><div><dt>Configuration status</dt><dd>${esc(health.status || 'Unknown')}: ${esc(health.detail || 'No detail reported')}</dd></div><div><dt>External inference</dt><dd>${current.capabilities?.external_egress === true ? 'Configured provider uses external egress' : current.capabilities?.external_egress === false ? 'Provider reports no external egress' : 'Not reported'}</dd></div>`;
      applyProviderVerification(current.verification);
      return current;
    } catch (error) {
      if (epoch === state.authEpoch && token === state.providerTestToken) {
        clearProviderVerification();
        $('#trustModel').textContent = 'Model unverified';
        $('#trustModel').className = 'trust-signal checking';
        $('#providerTestStatus').textContent = 'Model status could not be refreshed. Retry before investigating.';
        readiness();
      }
      throw error;
    }
  }
  function providerFormMode() {
    const preset = providerPresets[$('#modelProvider').value] || providerPresets.custom_openai;
    const anthropic = $('#modelProvider').value === 'anthropic';
    $('#modelEndpointField').hidden = anthropic;
    $('#modelEndpoint').required = !anthropic;
    $('#modelEndpoint').readOnly = preset.fixed === true;
    $('#modelEndpointHelp').textContent = preset.fixed ? 'This preset uses its official endpoint. Choose the custom preset for a different OpenAI-compatible endpoint.' : 'Address reachable from the OpsGraph backend. Inside Docker, localhost means the OpsGraph container.';
    $('#modelProfile').disabled = anthropic;
    $('#modelReasoning').disabled = anthropic;
  }
  function markProviderDirty() {
    state.providerDirty = true;
    clearProviderVerification();
    state.providerTestToken++;
    $('#providerSaveStatus').textContent = 'Unsaved changes. Save before testing this configuration.';
    $('#providerTestStatus').textContent = 'Configuration changed. Save and run a new actual model connection test.';
    $('#trustModel').textContent = 'Model untested';
    $('#trustModel').className = 'trust-signal checking';
    readiness();
  }
  function fillProviderForm(configuration) {
    if (state.providerConfiguration?.revision !== configuration.revision) {
      clearProviderVerification();
      $('#providerTestStatus').textContent = 'Configuration changed. Run an actual model connection test.';
      $('#trustModel').textContent = 'Model untested';
      $('#trustModel').className = 'trust-signal checking';
    }
    state.providerConfiguration = configuration;
    $('#modelProvider').value = configuration.provider;
    $('#modelName').value = configuration.model || '';
    $('#modelEndpoint').value = configuration.endpoint || '';
    $('#modelProfile').value = configuration.schema_profile || 'standard';
    $('#modelReasoning').value = configuration.reasoning_effort || '';
    $('#modelTimeout').value = configuration.timeout_seconds || 300;
    $('#modelMaxOutput').value = configuration.max_output_tokens || 1024;
    $('#modelApiKey').value = ''; $('#clearModelKey').checked = false;
    $('#modelExternalEgress').checked = configuration.allow_external_egress === true;
    $('#modelExternalEgress').disabled = configuration.deployment_egress_enabled !== true;
    $('#modelEgressStatus').textContent = configuration.deployment_egress_enabled === true ? 'External requests require this explicit approval. Keep off for local inference.' : 'External inference is disabled by this deployment. Ask the operator to enable it before choosing a remote endpoint.';
    $('#modelKeyStatus').textContent = configuration.api_key_configured ? 'A key is stored on the backend. Leave blank to retain it for the same provider and endpoint. Changing either requires entering the appropriate key again.' : 'No key stored. Local runtimes may not require one. Keys are sent only to this backend and never displayed again.';
    state.providerDirty = false; providerFormMode(); readiness();
  }
  async function loadProviderConfiguration() {
    const epoch = state.authEpoch;
    const configuration = await api('/api/providers/configuration');
    if (epoch !== state.authEpoch) return;
    fillProviderForm(configuration);
    $('#providerSaveStatus').textContent = 'Configuration loaded. Saving does not run a model request.';
  }
  async function saveProviderConfiguration(event) {
    event.preventDefault();
    if (state.providerBusy) return;
    const epoch = state.authEpoch;
    const restoreFocus = guardAsyncFocus($('#saveProvider'), $('#providerSaveStatus'));
    state.providerBusy = true; state.providerTestToken++; readiness(); notice('#providerSaveError');
    const request = { provider: $('#modelProvider').value, model: $('#modelName').value.trim(), endpoint: $('#modelProvider').value === 'anthropic' ? null : $('#modelEndpoint').value.trim(), api_key: $('#modelApiKey').value, clear_api_key: $('#clearModelKey').checked, schema_profile: $('#modelProfile').value || null, reasoning_effort: $('#modelReasoning').value || null, timeout_seconds: Number($('#modelTimeout').value), max_output_tokens: Number($('#modelMaxOutput').value), allow_external_egress: $('#modelExternalEgress').checked };
    $('#modelApiKey').value = '';
    $('#providerSaveStatus').textContent = 'Saving model configuration on this backend…';
    try {
      const saved = await api('/api/providers/configuration', { method: 'PUT', body: JSON.stringify(request) });
      if (epoch !== state.authEpoch) return;
      clearProviderVerification(); fillProviderForm(saved);
      notice('#providerError'); $('#providerTestStatus').textContent = 'Configuration changed. Run a new actual model connection test.';
      $('#trustModel').textContent = 'Model untested';
      $('#trustModel').className = 'trust-signal checking';
      $('#providerSaveStatus').textContent = 'Saved. Now test the actual model connection. No investigation data was sent.';
      await loadProvider().catch(error => { if (epoch === state.authEpoch) notice('#providerError', `Configuration saved, but its status could not be refreshed. ${error.message}`); });
    } catch (error) {
      if (epoch !== state.authEpoch) return;
      if (![400, 403, 409, 422].includes(error.status)) { clearProviderVerification(); $('#trustModel').textContent = 'Model unverified'; $('#trustModel').className = 'trust-signal checking'; }
      notice('#providerSaveError', error.message);
      $('#providerSaveStatus').textContent = 'Save was not confirmed. Review the error and retry; re-enter a new API key if you supplied one.';
    } finally { request.api_key = ''; if (epoch === state.authEpoch) { state.providerBusy = false; readiness(); restoreFocus(); } }
  }
  async function testProvider() {
    if (state.providerBusy || state.providerDirty) return;
    const token = ++state.providerTestToken; state.providerBusy = true;
    const restoreFocus = guardAsyncFocus($('#testProvider'), $('#providerTestStatus'));
    notice('#providerError'); $('#testProvider').disabled = true; $('#providerTestStatus').textContent = 'Running an actual bounded model request…';
    clearProviderVerification(); readiness(); $('#testProvider').disabled = true;
    try {
      const result = await api('/api/providers/current/test', { method: 'POST' });
      if (token !== state.providerTestToken) return;
      if (result.ok !== true) throw new Error(result.health?.detail || 'Model test failed. Check the model runtime, configured model and network address.');
      const configuration = await api('/api/providers/configuration');
      if (token !== state.providerTestToken) return;
      fillProviderForm(configuration);
      if (!result.configuration_revision || result.configuration_revision !== configuration.revision) throw new Error('Model configuration changed during the connection test. Test the current configuration again.');
      await loadProvider();
      if (token !== state.providerTestToken) return;
      if (!state.modelTested) throw new Error('Model connection verification is no longer current. Test the current configuration again.');
    } catch (error) {
      if (token !== state.providerTestToken) return;
      clearProviderVerification();
      notice('#providerError', error.message); $('#providerTestStatus').textContent = 'Model unavailable. Source setup and saved investigations remain available.'; $('#trustModel').textContent = 'Model unreachable'; $('#trustModel').className = 'trust-signal failed';
    } finally { if (token === state.providerTestToken) state.providerBusy = false; readiness(); restoreFocus(); }
  }
  function renderHostingGuide() {
    const guide = state.hostingGuides.find(item => item.id === $('#sourceHosting').value);
    const node = $('#hostingGuide');
    if (!guide) { node.textContent = state.authenticated ? 'Hosting guidance has not loaded. Retry below.' : 'Connect your workspace to load hosting guidance.'; return; }
    const list = items => '<ol>' + items.map(item => '<li>' + esc(item) + '</li>').join('') + '</ol>';
    node.innerHTML = `${state.sourceWizard?.icon(guide.id) || ''}<details><summary>Connection steps and network requirements</summary><h3>${esc(guide.name)}</h3><p>${esc(guide.summary)}</p><dl class="hosting-facts"><div><dt>Endpoint</dt><dd>${esc(guide.endpoint)}</dd></div><div><dt>Network</dt><dd>${esc(guide.network)}</dd></div><div><dt>TLS</dt><dd>${esc(guide.tls)}</dd></div></dl><h4>Connect safely</h4>${list(guide.steps)}<h4>Before investigating</h4>${list(guide.checks)}<p class="helper">${esc(guide.validation)}</p></details>`;
    const url = new URL(guide.documentation);
    if (url.protocol === 'https:' && !url.username && !url.password) {
      const link = document.createElement('a'); link.href = url.href; link.textContent = 'Official connection documentation ↗'; link.target = '_blank'; link.rel = 'noopener noreferrer'; node.append(link);
    }
  }
  function renderSavedConnection() {
    const pending = state.pendingConnections?.find(item => item.configured && !state.sources.some(source => source.secret_ref === item.secret_ref));
    if (state.authenticated && !(state.sources || []).length && state.savedConnection) $('#sourceCatalog').textContent = 'Connection saved. No tables approved yet.';
    $('#savedConnection').hidden = !state.authenticated || (!pending && (!state.savedConnection || (state.sources || []).some(source => source.secret_ref === state.savedConnection.secret_ref)));
  }
  async function loadHostingGuides() {
    const token = ++state.hostingToken; const epoch = state.authEpoch;
    notice('#hostingError'); $('#retryHostingGuides').hidden = true;
    $('#hostingGuide').setAttribute('aria-busy', 'true');
    try {
      const catalog = await api('/api/postgres/hosting-guides');
      if (token !== state.hostingToken || epoch !== state.authEpoch) return;
      state.hostingGuides = catalog.profiles; state.hostingDefault = catalog.default_profile;
      state.savedConnection = catalog.saved_connection || null; renderSavedConnection(); readiness();
      if (!state.sourceEditingId && !state.sourceDirty) $('#sourceHosting').value = state.hostingDefault;
      renderHostingGuide();
    } catch (error) {
      if (token !== state.hostingToken || epoch !== state.authEpoch) return;
      notice('#hostingError', error.message); $('#retryHostingGuides').hidden = false; renderHostingGuide();
    } finally { if (token === state.hostingToken) $('#hostingGuide').setAttribute('aria-busy', 'false'); }
  }
  function sourceDiagnostic(error = null) {
    const diagnostic = error?.diagnostic;
    $('#sourceDiagnostic').hidden = !diagnostic;
    $('#sourceDiagnosticTitle').textContent = diagnostic?.title || 'Connection needs attention';
    $('#sourceDiagnosticSteps').replaceChildren();
    for (const step of diagnostic?.steps || []) {
      const item = document.createElement('li'); item.textContent = step; $('#sourceDiagnosticSteps').append(item);
    }
  }
  function updateSourceContinue(source) {
    $('#sourceContinue').hidden = state.sourceDirty || !sourceReadinessPassed(source);
    $('#sourceContinue').textContent = state.modelTested && !state.providerDirty ? 'Continue to investigation →' : 'Continue to model setup →';
  }
  function reportOptions() {
    return Object.fromEntries(['Question', 'Findings', 'Scope', 'Sql', 'Rows'].map(name => [`include_${name.toLowerCase()}`, $(`#report${name}`).checked]));
  }
  function reportProse(value) {
    const entities = { amp: '&', lt: '<', gt: '>', quot: '"', '#x27': "'" };
    return value.replace(/\\([\\`*_{}[\]()#+.!|~-])/g, '$1').replace(/&(amp|lt|gt|quot|#x27);/g, (_, entity) => entities[entity]);
  }
  function appendReportProse(documentNode, line, list) {
    const heading = line.match(/^(#{1,3}) (.*)$/);
    if (heading) {
      const node = document.createElement(`h${heading[1].length + 1}`);
      node.textContent = reportProse(heading[2]); documentNode.append(node); return null;
    }
    if (line.startsWith('- ')) {
      if (!list) { list = document.createElement('ul'); documentNode.append(list); }
      const item = document.createElement('li'); item.textContent = reportProse(line.slice(2)); list.append(item); return list;
    }
    const paragraph = document.createElement('p');
    const warning = line.match(/^\*\*([^*]+):\*\* (.*)$/);
    if (warning) {
      paragraph.className = 'report-warning'; const label = document.createElement('strong');
      label.textContent = `${warning[1]}: `; paragraph.append(label, reportProse(warning[2]));
    } else paragraph.textContent = reportProse(line);
    documentNode.append(paragraph); return null;
  }
  function renderReportDocument(markdown) {
    const documentNode = $('#reportDocument'); documentNode.replaceChildren();
    let fence = null, code = null, codeLines = [], list = null, target = documentNode, metadata = false;
    const technicalSections = new Set(['Recorded execution scope', 'Evidence ledger', 'Report selection']);
    for (const line of markdown.split('\n')) {
      if (fence) {
        if (line === fence) {
          code.textContent = codeLines.join('\n') + (codeLines.length ? '\n' : ''); fence = null; code = null;
        } else codeLines.push(line);
        continue;
      }
      const opening = line.match(/^(`{3,})(?:sql|json|text)?$/);
      if (opening) {
        fence = opening[1]; codeLines = []; list = null;
        const pre = document.createElement('pre'); code = document.createElement('code');
        pre.append(code); target.append(pre); continue;
      }
      if (!line) { list = null; if (metadata) { target = documentNode; metadata = false; } continue; }
      if (line.startsWith('- Investigation: ')) {
        target = document.createElement('details'); target.className = 'report-technical';
        const summary = document.createElement('summary'); summary.textContent = 'Saved attempt details';
        target.append(summary); documentNode.append(target); metadata = true;
      }
      const section = line.match(/^## (.+)$/);
      if (section) {
        target = documentNode; list = null;
        if (technicalSections.has(section[1])) {
          target = document.createElement('details'); target.className = 'report-technical';
          const summary = document.createElement('summary'); summary.textContent = section[1];
          target.append(summary); documentNode.append(target); continue;
        }
      }
      list = appendReportProse(target, line, list);
    }
  }
  function resetReport() {
    state.reportToken++; state.report = null;
    $('#reportPreviewPanel').hidden = true; $('#reportPreview').textContent = ''; $('#reportDocument').replaceChildren();
    $('#confirmReportReview').checked = false; $('#confirmReportReview').disabled = true;
    $('#downloadReport').disabled = true; $('#copyReport').disabled = true;
    $('#previewReport').disabled = false; $('#reportForm').setAttribute('aria-busy', 'false');
    notice('#reportError'); $('#reportStatus').textContent = 'Choose sections, then generate a preview. No database or model request is made.';
  }
  async function generateReport(event) {
    event?.preventDefault();
    const id = state.reportRunId;
    if (!id || id !== state.run?.id) return;
    resetReport(); const token = state.reportToken; const epoch = state.authEpoch;
    $('#previewReport').disabled = true; $('#reportForm').setAttribute('aria-busy', 'true');
    $('#reportStatus').textContent = 'Preparing a report from the saved investigation…';
    try {
      const report = await api(`/api/runs/${encodeURIComponent(runId(id))}/report`, { method: 'POST', body: JSON.stringify(reportOptions()) });
      if (token !== state.reportToken || epoch !== state.authEpoch || id !== state.run?.id || state.activeDrawer?.id !== 'reportDrawer') return;
      state.report = report; renderReportDocument(report.markdown); $('#reportPreview').textContent = report.markdown; $('#reportPreviewPanel').hidden = false;
      $('#reportSnapshot').textContent = `Saved ${report.run_status} snapshot · updated ${stamp(report.snapshot_updated_at)}.`;
      $('#reportStatus').textContent = 'Preview ready. Review the selected content before enabling copy or download.';
      $('#confirmReportReview').disabled = false;
    } catch (error) { if (token === state.reportToken) { notice('#reportError', error.message); $('#reportStatus').textContent = 'Report could not be prepared. Review the error and retry.'; } }
    finally { if (token === state.reportToken) { $('#previewReport').disabled = false; $('#reportForm').setAttribute('aria-busy', 'false'); } }
  }
  function shareableReport() {
    return state.report && state.report.run_id === state.run?.id && state.report.snapshot_updated_at === state.run?.updated_at && $('#confirmReportReview').checked;
  }
  async function loadSources() {
    const epoch = state.authEpoch; const token = state.sourceCatalogToken = (state.sourceCatalogToken || 0) + 1;
    const current = () => epoch === state.authEpoch && token === state.sourceCatalogToken;
    let sources;
    try {
      if (state.sourceWizard) {
        const result = await Promise.all([api('/api/sources'), api('/api/postgres/connections')]);
        sources = result[0];
        if (current()) state.pendingConnections = result[1].connections || [];
      } else sources = await api('/api/sources');
    }
    catch (error) { if (current()) throw error; return; }
    if (!current()) return;
    state.sources = sources.filter(source => source.kind === 'postgresql');
    const selected = state.run?.source_id || $('#investigationSource').value;
    const ready = state.sources.filter(source => source.status === 'ready');
    $('#investigationSource').innerHTML = '<option value="">Select an inspected source</option>' + ready.map(source => `<option value="${esc(source.id)}">${esc(source.name)}${ready.some(other => other.id !== source.id && other.name === source.name) ? ` · ${esc(source.id)}` : ''}</option>`).join('');
    if (state.run && !ready.some(source => source.id === selected)) {
      $('#investigationSource').insertAdjacentHTML('beforeend', `<option value="${esc(selected)}">${esc(selected)} · unavailable</option>`);
      $('#investigationSource').value = selected;
    } else {
      const preferred = ready.find(source => source.id === selected) || ready.find(sourceReadinessPassed) || (ready.length === 1 ? ready[0] : null);
      if (preferred) $('#investigationSource').value = preferred.id;
    }
    $('#sourceCatalog').innerHTML = state.sources.map(source => `<article class="source-card${source.readiness?.status === 'failed' ? ' source-query-failed' : ''}">${state.sourceWizard?.icon(source.hosting_profile) || ''}<p class="eyebrow">POSTGRESQL · ${esc(state.sourceWizard?.label(source, sourceReadinessPassed(source)) || 'Review source')}</p><h2>${esc(source.name)}</h2><p>${esc((source.allowed_tables || []).join(', ') || 'Choose the permitted tables')}</p><p>${source.allow_external_egress ? 'May share bounded records with your external model' : 'Records stay on this backend'}</p><p>${sourceReadinessPassed(source) ? `Query check passed ${esc(stamp(source.readiness.checked_at))}` : source.readiness?.status === 'failed' ? `Last query check failed ${esc(stamp(source.readiness.checked_at))}` : 'Query check required'}</p><button class="secondary" data-edit-source="${esc(source.id)}">Configure / inspect</button></article>`).join('') || '<p class="helper">No PostgreSQL sources configured. Add a source to begin.</p>';
    renderSavedConnection();
    readiness();
  }
  async function loadSkills() {
    const epoch = state.authEpoch; const token = state.skillCatalogToken = (state.skillCatalogToken || 0) + 1;
    const current = () => epoch === state.authEpoch && token === state.skillCatalogToken;
    let skills;
    try { skills = await api('/api/skills'); }
    catch (error) { if (current()) throw error; return; }
    if (!current()) return;
    state.skills = skills;
    const selected = state.run?.skill_id || $('#investigationSkill').value;
    $('#investigationSkill').innerHTML = '<option value="">General read-only</option>' + state.skills.filter(skill => skill.id !== 'generic-readonly').map(skill => `<option value="${esc(skill.id)}">${esc(skill.name)} · Playbook revision ${esc(skill.version)}</option>`).join('');
    if (selected) $('#investigationSkill').value = selected === 'generic-readonly' ? '' : selected;
    $('#skillCatalog').innerHTML = state.skills.map(skill => `<article><p class="eyebrow">${esc(skill.id)}</p><h2>${esc(skill.name)}</h2><p>Playbook revision: ${esc(skill.version)}</p><p>${esc(skill.purpose)}</p><details><summary>Tools and required table mappings</summary><p>Required evidence: ${esc((skill.required_evidence || []).join(', ') || 'No specialist evidence types')}</p><p>Tools: ${esc((skill.tools || []).map(binding => binding.tool).join(', '))}</p></details>${skill.workflow ? `<p>Workflow: up to ${esc(skill.workflow.max_queries)} ${skill.workflow.max_queries === 1 ? 'query' : 'queries'} · ${skill.workflow.follow_up_queries ? 'follow-up queries allowed' : 'one planning round'} · up to ${esc(skill.workflow.max_findings)} findings</p>` : ''}<button class="secondary" data-view="sources">${skill.required_evidence?.length ? 'Configure required table mappings' : 'Review source scope'}</button></article>`).join('') || '<p>No published playbooks available.</p>';
    renderComposerScope();
  }
  async function loadHistory() {
    const epoch = state.authEpoch; const token = state.historyCatalogToken = (state.historyCatalogToken || 0) + 1;
    const current = () => epoch === state.authEpoch && token === state.historyCatalogToken;
    $('#historyMessage').textContent = 'Loading investigations…';
    $('#caseList').setAttribute?.('aria-busy', 'true');
    try {
      const [runs, conversations] = await Promise.all([api('/api/runs'), api('/api/conversations')]);
      if (!current()) return;
      state.runs = runs; state.conversations = conversations; renderHistory();
    } catch (error) {
      if (!current()) return;
      $('#historyMessage').textContent = 'History could not load. Refresh the workspace to retry.';
      throw error;
    } finally { if (current()) $('#caseList').removeAttribute?.('aria-busy'); }
  }
  function renderHistory() {
    const query = $('#caseSearch').value.trim().toLowerCase();
    const cases = (state.conversations || []).filter(item => `${item.title} ${item.source_id}`.toLowerCase().includes(query));
    $('#historyMessage').textContent = !state.authenticated ? 'Connect workspace to load saved investigations.' : !(state.conversations || []).length ? 'No investigations yet.' : !cases.length ? 'No matching investigations.' : `${query ? `${cases.length} of ` : ''}${state.conversations.length} investigation${state.conversations.length === 1 ? '' : 's'}`;
    preserveFocus(() => { $('#caseList').innerHTML = cases.map(item => `<button class="case-card${state.run?.conversation_id === item.id ? ' active' : ''}" data-run-id="${esc(item.latest_run_id)}" data-focus-key="history:${esc(item.id)}"><span class="case-state">${esc(item.status === 'blocked' ? 'Needs attention' : item.status)}</span><b>${esc(item.title)}</b><p>${esc(item.source_id)} · ${Number(item.turn_count) || 1} ${(Number(item.turn_count) || 1) === 1 ? 'turn' : 'turns'}</p><time datetime="${esc(item.updated_at)}">${esc(stamp(item.updated_at))}</time></button>`).join(''); });
  }
  async function loadPolicy() {
    const epoch = state.authEpoch; const token = state.policyToken = (state.policyToken || 0) + 1;
    const current = () => epoch === state.authEpoch && token === state.policyToken;
    let policy;
    try { policy = await api('/api/policies/current'); }
    catch (error) { if (current()) throw error; return; }
    if (!current()) return;
    state.policy = policy; $('#policyDetails').textContent = json(policy); $('#policySummary').innerHTML = scopeMarkup(window.OpsGraphWorkflows.policyFields(policy)); renderComposerScope();
  }
  async function loadAudit() {
    const epoch = state.authEpoch; const token = state.auditToken = (state.auditToken || 0) + 1;
    const current = () => epoch === state.authEpoch && token === state.auditToken;
    let audit;
    try { audit = await api('/api/audit'); }
    catch (error) { if (current()) throw error; return; }
    if (!current()) return;
    $('#auditDetails').textContent = json(audit);
  }
  function renderMcpIntegration(status, url = '', canManage = false) {
    const toggle = $('#toggleMcp');
    toggle.hidden = !canManage;
    toggle.disabled = state.mcpSavingEpoch === state.authEpoch;
    toggle.textContent = url ? 'Disable MCP' : 'Enable MCP';
    toggle.className = url ? 'secondary' : 'primary';
    $('#mcpStatus').textContent = status;
    $('#mcpSetup').hidden = !url;
    $('#mcpUrl').value = url;
    $('#mcpCopyStatus').textContent = '';
    $('#mcpClaudeCommand').value = url ? `claude mcp add-json opsgraph '${JSON.stringify({
      type: 'http', url, headers: { 'X-OpsGraph-Key': '${OPSGRAPH_API_KEY}' },
    })}'` : '';
    $('#mcpClientExample').value = url ? `import asyncio
import os
import httpx
from mcp import ClientSession
from mcp.client.streamable_http import streamable_http_client

async def main():
    headers = {"X-OpsGraph-Key": os.environ["OPSGRAPH_API_KEY"]}
    async with httpx.AsyncClient(headers=headers, trust_env=False) as http:
        async with streamable_http_client(${JSON.stringify(url)}, http_client=http) as (read, write, _):
            async with ClientSession(read, write) as client:
                await client.initialize()
                print([tool.name for tool in (await client.list_tools()).tools])

asyncio.run(main())` : '';
  }
  async function loadMcpIntegration(expected) {
    const epoch = state.authEpoch;
    const token = state.mcpToken = (state.mcpToken || 0) + 1;
    const current = () => state.authenticated && epoch === state.authEpoch && token === state.mcpToken;
    renderMcpIntegration('Checking local MCP status…');
    try {
      const config = await api('/api/integrations/mcp?include_controls=true');
      if (!current()) return;
      const canManage = config.can_manage === true;
      const retry = expected !== undefined && config.enabled !== expected ? 'Could not change MCP. Try again. ' : '';
      if (config.enabled !== true) {
        renderMcpIntegration(retry + 'Disabled on this backend.', '', canManage);
      } else if (!config.url) {
        renderMcpIntegration('Enabled. Open the dashboard at its 127.0.0.1 address to copy the local endpoint.');
      } else {
        const url = new URL(config.url);
        if (url.protocol !== 'http:' || url.origin !== location.origin || url.hostname !== '127.0.0.1' || url.href !== `${url.origin}/mcp`) {
          throw new Error('Unexpected local MCP URL.');
        }
        renderMcpIntegration(retry + 'Enabled · Streamable HTTP', url.href, canManage);
      }
    } catch (error) {
      if (current()) renderMcpIntegration(error.status === 404 ? 'Unavailable on this backend.' : 'Could not check local MCP status. Reopen Settings to retry.');
    }
  }
  async function toggleMcpIntegration() {
    const toggle = $('#toggleMcp');
    if (!state.authenticated || toggle.hidden || toggle.disabled) return;
    const epoch = state.authEpoch;
    const enabled = $('#mcpSetup').hidden;
    const restoreFocus = guardAsyncFocus(toggle);
    const current = () => state.authenticated && epoch === state.authEpoch && state.activeView === 'settings';
    state.mcpSavingEpoch = epoch;
    toggle.disabled = true;
    $('#mcpStatus').textContent = enabled ? 'Enabling MCP…' : 'Disabling MCP…';
    const saved = await api('/api/integrations/mcp', { method: 'PUT', body: JSON.stringify({ enabled }) })
      .then(() => true, () => false);
    if (state.mcpSavingEpoch === epoch) state.mcpSavingEpoch = null;
    if (current()) await loadMcpIntegration(saved ? undefined : enabled);
    restoreFocus(current());
  }
  async function copyMcpField(selector, copied) {
    const field = $(selector);
    const value = field.value;
    const epoch = state.authEpoch;
    const token = state.mcpToken;
    if ($('#mcpSetup').hidden || !value) return;
    let message = copied;
    try { await navigator.clipboard.writeText(value); }
    catch { message = 'Clipboard access failed. Select and copy the text above.'; }
    if (epoch === state.authEpoch && token === state.mcpToken && state.activeView === 'settings' && field.value === value) $('#mcpCopyStatus').textContent = message;
  }
  async function loadWorkspace() {
    const epoch = state.authEpoch;
    const resumeSavedSource = !state.sourceSetupAfterConnect;
    state.authenticated = true; state.workspaceLoading = true; notice('#globalError');
    const provider = async () => { await loadProviderConfiguration(); await loadProvider(); };
    const results = await Promise.allSettled([loadSources(), loadSkills(), provider(), loadHistory(), loadPolicy(), loadHostingGuides()]);
    if (epoch !== state.authEpoch) return;
    state.workspaceLoading = false;
    const rejected = results.filter(item => item.status === 'rejected');
    if (rejected.some(item => item.reason.status === 401)) { state.authenticated = false; throw rejected.find(item => item.reason.status === 401).reason; }
    if (rejected.length) notice('#globalError', rejected.map(item => item.reason.message).join('\n'));
    if (state.activeView === 'settings' || state.activeView === 'audit') refreshView(state.activeView);
    // Audit loading handles its own errors and must not delay V1 connection/history.
    void workOutcomes?.connect();
    if (epoch !== state.authEpoch) return;
    readiness();
    if (state.sourceWizard) {
      state.metadataStream?.stop();
      state.metadataStream = window.OpsGraphSourceSetup.watchWorkspace({
        fetch, url: revision => apiPath(`/api/workspace/events?after=${revision}`), key,
        authenticated: () => state.authenticated && state.authEpoch === epoch,
        parser: window.OpsGraphEvents.createSSEParser,
        changed: async () => {
          try {
            await loadSources();
            if (epoch !== state.authEpoch) return;
            if (!state.sourceDirty) state.sourceWizard.refreshSaved();
            await state.sourceWizard.history();
            const results = await api('/api/checks');
            if (epoch !== state.authEpoch) return;
            const list = $('#modelCheckHistory'); list.replaceChildren();
            for (const row of results.history || []) { const item = document.createElement('li'); item.textContent = `${row.check} · ${row.status} · ${stamp(row.checked_at)}`; list.append(item); }
            if (!results.history?.length) list.textContent = 'No model checks recorded yet.';
          } catch { /* Metadata loss does not launch or retry any investigation. */ }
        },
      });
    }
    if (state.savedConnection && !state.sources.length && $('#sourceSetup').hidden &&
        state.activeView === 'investigations' && resumeSavedSource) sourceSetup();
  }
  async function connectWorkspace(event) {
    const restoreFocus = guardAsyncFocus($('#saveCredential'), $('#workspace'));
    event.preventDefault(); const epoch = state.authEpoch; const navigationEpoch = state.navigationEpoch || 0;
    const currentNavigation = () => (state.navigationEpoch || 0) === navigationEpoch;
    notice('#credentialError'); const entered = $('#workspaceKey').value.trim();
    $('#saveCredential').disabled = true;
    try {
      if (!validWorkspaceKey(entered)) throw new Error('Workspace key must be a nonempty printable ASCII value.');
      const response = await fetch(apiPath('/api/sources'), {
        redirect: 'error',
        cache: 'no-store',
        headers: { 'X-OpsGraph-Key': entered, Accept: 'application/json' },
      });
      if (!response.ok) throw new Error(response.status === 401 ? 'Workspace key rejected. Use the key configured on this backend.' : `Could not connect (${response.status}). Check the backend and try again.`);
      if (epoch !== state.authEpoch) return;
      sessionStorage.setItem('opsgraph.workspaceKey', entered); $('#workspaceKey').value = ''; await loadWorkspace();
      if (epoch !== state.authEpoch) return;
      const continueSetup = state.sourceSetupAfterConnect;
      const fromChecklist = state.returnFocus?.node?.id === 'setupCredential';
      closeDrawer();
      if (continueSetup && currentNavigation()) { continueSetup(); return; }
      if (fromChecklist && currentNavigation()) {
        ($('.setup-checklist [aria-current="step"] button') || $('#investigationQuestion')).focus();
      }
      const saved = sessionStorage.getItem('opsgraph.selectedRun');
      if (saved && currentNavigation()) await openRun(saved, { restore: true, navigationGuard: currentNavigation });
    } catch (error) { notice('#credentialError', error.message); }
    finally { $('#saveCredential').disabled = false; readiness(); restoreFocus(); }
  }
  function clearWorkspace() {
    state.metadataStream?.stop();
    state.sourceWizard?.reset();
    workOutcomes?.reset();
    state.authEpoch++; state.skillEditToken++; state.hostingToken++; state.hostingGuides = []; state.savedConnection = null; renderSavedConnection(); $('#tableChoices').replaceChildren(); $('#tableDiscovery').hidden = true; resetReport(); sourceDiagnostic(); renderHostingGuide(); stopStream(); sessionStorage.removeItem('opsgraph.workspaceKey'); sessionStorage.removeItem('opsgraph.selectedRun');
    state.authenticated = false; state.workspaceLoading = false; clearProviderVerification(); state.providerTestToken++; state.providerBusy = false; state.providerConfiguration = null; state.providerDirty = false; state.sourceDirty = false; state.sourceEditingId = null; $('#providerForm').reset(); $('#providerSaveStatus').textContent = 'Connect your workspace to configure a model.'; notice('#providerSaveError'); state.sources = []; state.skills = []; state.runs = []; state.conversations = []; state.conversation = null; state.run = null; state.runEvents = []; state.runEventsLoaded = false; state.policy = null; state.lastEvent = null; state.sourceSetupToken++; state.pending = null; state.savedSkill = null; $('#skillForm').reset(); $('#workflowBuilder').reset(); state.workflowBuildToken++; $('#workflowStatus').textContent = ''; $('#buildWorkflow').disabled = false; $('#skillStatus').textContent = ''; $('#publishSkill').disabled = true;
    renderMcpIntegration('Connect your workspace to check integration status.');
    $('#workspaceKey').value = ''; $('#caseList').replaceChildren(); $('#findingGrid').replaceChildren(); delete $('#findingGrid').dataset.snapshot; $('#evidenceDetail').replaceChildren(); $('#activityLog').replaceChildren(); $('#runWorkspace').hidden = true; $('#onboarding').hidden = false;
    $('#investigationSource').innerHTML = '<option value="">Connect a source first</option>'; $('#investigationSkill').innerHTML = '<option value="">General read-only</option>';
    $('#investigationQuestion').value = ''; $('#sourceCatalog').textContent = 'Connect workspace to load sources.'; $('#skillCatalog').textContent = 'Connect workspace to load playbooks.';
    $('#policySummary').textContent = 'Connect workspace to load policy.'; $('#policyDetails').textContent = 'Connect workspace to load policy.'; $('#auditDetails').textContent = 'Connect workspace to load audit records.'; $('#providerConfig').textContent = 'Connect workspace to read configuration.';
    $('#trustModel').textContent = 'Model unchecked';
    $('#trustModel').className = 'trust-signal checking';
    ['#previousTurn', '#caseTitle', '#runIdentity', '#runRelation', '#runSource', '#runCreated', '#runSkill', '#runState', '#conclusionTitle', '#limitations', '#evidenceLedger', '#streamState', '#runScope', '#runScopeSummary', '#currentOperation', '#captureStatus', '#inspectedTables'].forEach(id => $(id).replaceChildren());
    $('#providerTestStatus').textContent = 'Connect your workspace to view the current model connection check.'; $('#sourceSetup').hidden = true; $('#sourceForm').reset();
    ['#globalError', '#composerError', '#credentialError', '#sourceError', '#providerError', '#skillError'].forEach(id => notice(id));
    renderHistory(); readiness(); closeDrawer();
  }
  async function discoverConnectionTables() {
    const token = state.sourceSetupToken; const epoch = state.authEpoch;
    const reference = $('#sourceSecretRef').value;
    if (state.sourceWizard ? !reference : (!state.savedConnection || reference !== state.savedConnection.secret_ref)) return;
    $('#tableDiscovery').hidden = false; $('#retryTableDiscovery').disabled = true;
    $('#tableDiscoveryStatus').textContent = 'Finding readable tables. Only table names are fetched, no records or model calls.';
    $('#tableChoices').replaceChildren();
    try {
      const path = state.sourceWizard ? `/api/postgres/discover-tables?secret_ref=${encodeURIComponent(reference)}` : '/api/postgres/discover-tables';
      const result = await api(path, { method: 'POST' });
      if (token !== state.sourceSetupToken || epoch !== state.authEpoch) return;
      const selected = new Set($('#sourceTables').value.split(',').map(value => value.trim()).filter(Boolean));
      for (const name of result.tables) {
        const label = document.createElement('label'); const checkbox = document.createElement('input');
        label.className = 'checkbox-label'; checkbox.type = 'checkbox'; checkbox.checked = selected.has(name);
        checkbox.addEventListener('change', () => {
          const choices = new Set($('#sourceTables').value.split(',').map(value => value.trim()).filter(Boolean));
          if (checkbox.checked && choices.size >= 100 && !choices.has(name)) { checkbox.checked = false; $('#tableDiscoveryStatus').textContent = 'Select at most 100 tables per source. Create another source for additional tables.'; return; }
          if (checkbox.checked) choices.add(name); else choices.delete(name);
          $('#sourceTables').value = [...choices].join(', '); markSourceDirty();
        });
        label.append(checkbox, document.createTextNode(name)); $('#tableChoices').append(label);
      }
      $('#tableDiscoveryStatus').textContent = result.tables.length ? 'Select up to 100 tables, then save and check access. Nothing is approved automatically.' : 'No readable tables found in your allowed schemas. Check the login permissions or enter table names below.';
      if (result.truncated) $('#tableDiscoveryStatus').textContent += ' Showing the first 500 tables. You can enter other exact names below.';
      if (result.unsupported_count) $('#tableDiscoveryStatus').textContent += ' Some names need quoted identifiers, which this version does not support.';
    } catch (error) {
      if (token !== state.sourceSetupToken || epoch !== state.authEpoch) return;
      $('#tableDiscoveryStatus').textContent = `${error.message} Retry or enter table names below.`; sourceDiagnostic(error);
    } finally { if (token === state.sourceSetupToken && epoch === state.authEpoch) $('#retryTableDiscovery').disabled = false; }
  }
  function requestSourceSetup(trigger, source = null) {
    if (state.workspaceLoading) return;
    if (state.authenticated) { sourceSetup(source); return; }
    openDrawer('credentialDrawer', trigger);
    state.sourceSetupAfterConnect = () => sourceSetup(source);
    $('#credentialSourceSetup').hidden = false;
  }
  function sourceSetup(source = null) {
    const token = ++state.sourceSetupToken;
    state.sourceDirty = false; state.sourceEditingId = source?.id || null;
    $('#sourceFields').disabled = false; $('#sourceHosting').disabled = false;
    showView('sources'); $('#sourceSetup').hidden = false; $('#sourceSetup').dataset.sourceId = source?.id || ''; $('#sourceForm').reset(); $('#saveSource').disabled = false; $('#inspectedTables').hidden = true; $('#inspectedTables').replaceChildren(); $('#sourceReadinessPanel').hidden = true; $('#sourceReadinessStatus').textContent = 'Not run for this source revision.'; notice('#sourceError'); $('#sourceStatus').textContent = ''; invalidateRoleGuide();
    $('#sourceHosting').value = source?.hosting_profile || state.hostingDefault; renderHostingGuide(); sourceDiagnostic(); updateSourceContinue(source);
    $('#sourceId').readOnly = Boolean(source);
    if (!source) {
      $('#sourceId').value = `source-${Array.from(crypto.getRandomValues(new Uint8Array(4)), byte => byte.toString(16).padStart(2, '0')).join('')}`;
      $('#sourceName').value = 'PostgreSQL read-only';
      $('#sourceSecretRef').value = state.savedConnection?.secret_ref || 'OPSGRAPH_SOURCE_DSN';
      $('#sourceSchemas').value = (state.savedConnection?.allowed_schemas || state.policy?.obligations?.allowed_schemas || ['public']).join(', ');
      if (state.savedConnection) $('#sourceStatus').textContent = 'Your connection is saved. Choose the tables below, then save and check access.';
    }
    if (source) {
      $('#sourceId').value = source.id; $('#sourceName').value = source.name; $('#sourceSecretRef').value = source.secret_ref || '';
      $('#sourceSchemas').value = (source.allowed_schemas || []).join(', '); $('#sourceTables').value = (source.allowed_tables || []).join(', ');
      $('#sourceEvidenceBindings').value = (source.evidence_bindings || []).map(binding => `${binding.evidence_type}=${binding.source_tables.join(',')}`).join('\n');
      $('#sourceExternalEgress').checked = source.allow_external_egress === true;
      $('#sourceStatus').textContent = 'Loading saved inspection; no database query is being run.';
      api(`/api/sources/${encodeURIComponent(source.id)}/schema`).then(snapshot => {
        if (token !== state.sourceSetupToken) return;
        renderInspection(snapshot);
        $('#sourceStatus').textContent = 'Saved inspection loaded. Save and inspect again to refresh database metadata.';
      }).catch(error => {
        if (token !== state.sourceSetupToken) return;
        $('#sourceStatus').textContent = 'Saved inspection unavailable. Save and inspect this source to check current access.';
        if (error.status !== 404) notice('#sourceError', error.message);
      });
    }
    $('#tableDiscovery').hidden = true; $('#tableChoices').replaceChildren();
    if (state.savedConnection && (!source || source.secret_ref === state.savedConnection.secret_ref)) void discoverConnectionTables();
    state.sourceWizard?.start(source);
    $('#sourceSetupTitle').focus();
  }
  function markSourceDirty() {
    state.sourceWizard?.invalidate();
    state.sourceDirty = true; updateSourceContinue(null);
    state.sourceEditingId = $('#sourceSetup').dataset.sourceId || null;
    $('#sourceStatus').textContent = state.sourceEditingId ? 'Unsaved source changes. Investigations using this source are paused until you save and inspect again.' : 'Source settings are not saved yet.';
    readiness();
  }
  function roleGuideInputs() {
    return {
      source_id: $('#sourceSetup').dataset.sourceId || $('#sourceId').value.trim(),
      role_name: $('#roleGuideName').value.trim(),
      database: $('#roleGuideDatabase').value.trim() || null,
      tables: $('#sourceTables').value.split(',').map(item => item.trim()).filter(Boolean),
    };
  }
  function invalidateRoleGuide() {
    state.roleGuideToken++;
    notice('#roleGuideError');
    $('#generateRoleGuide').disabled = false;
    $('#roleGuideStatus').textContent = 'No script generated.';
    $('#roleGuideOutput code').textContent = '';
    $('#roleGuideOutput').hidden = true;
    $('#copyRoleGuide').hidden = true;
    $('#roleGuideNotes').innerHTML = '';
    $('#roleGuideNotes').hidden = true;
  }
  async function generateRoleGuide() {
    notice('#roleGuideError');
    const request = roleGuideInputs();
    if (!request.tables.length) {
      notice('#roleGuideError', 'Enter at least one schema-qualified table in Explicit allowed tables first.');
      return;
    }
    const sourceToken = state.sourceSetupToken;
    const requestToken = ++state.roleGuideToken;
    const signature = JSON.stringify(request);
    const current = () => sourceToken === state.sourceSetupToken && requestToken === state.roleGuideToken && signature === JSON.stringify(roleGuideInputs());
    $('#generateRoleGuide').disabled = true;
    $('#roleGuideStatus').textContent = 'Generating a policy-bounded script; no database connection is being made…';
    try {
      const guide = await api('/api/postgres/role-guide', {
        method: 'POST',
        body: JSON.stringify({
          role_name: request.role_name,
          database: request.database,
          tables: request.tables,
        }),
      });
      if (!current()) return;
      $('#roleGuideOutput code').textContent = guide.sql;
      $('#roleGuideOutput').hidden = false;
      $('#copyRoleGuide').hidden = false;
      const notes = [...(guide.password_setup || []), ...(guide.notes || [])];
      $('#roleGuideNotes').innerHTML = notes.map(note => `<li>${esc(note)}</li>`).join('');
      $('#roleGuideNotes').hidden = false;
      const excluded = guide.excluded_tables || [];
      $('#roleGuideStatus').textContent = `${guide.allowed_tables.length} exact table grant${guide.allowed_tables.length === 1 ? '' : 's'} generated; nothing executed.${excluded.length ? ` ${excluded.length} table${excluded.length === 1 ? ' was' : 's were'} excluded by deployment policy.` : ''}`;
    } catch (error) {
      if (!current()) return;
      $('#roleGuideStatus').textContent = 'No script generated or executed.';
      notice('#roleGuideError', error.message);
      $('#roleGuideOutput').hidden = true; $('#copyRoleGuide').hidden = true; $('#roleGuideNotes').hidden = true;
    } finally { if (current()) $('#generateRoleGuide').disabled = false; }
  }
  async function copyRoleGuide() {
    try {
      await navigator.clipboard.writeText($('#roleGuideOutput code').textContent);
      $('#roleGuideStatus').textContent = 'Script copied. Have a PostgreSQL administrator review it before running anything.';
    } catch (_) { notice('#roleGuideError', 'Copy failed. Select the script text and copy it manually.'); }
  }
  function renderInspection(snapshot) {
    const allowed = new Set($('#sourceTables').value.split(',').map(item => item.trim()).filter(Boolean));
    const tables = (snapshot.tables || []).filter(table => allowed.has(`${table.schema_name}.${table.table_name}`));
    const warnings = snapshot.type_warnings || [];
    const limits = snapshot.metadata_limits || ['Relationships and join cardinality are not discovered.', 'Business meanings, units, status definitions and business time semantics are not configured.'];
    $('#inspectedTables').innerHTML = `<h3>Saved table inspection</h3>${scopeMarkup({ 'Inspection status': snapshot.status || 'Unavailable', 'Last inspected': snapshot.inspected_at ? stamp(snapshot.inspected_at) : 'Unavailable for this saved inspection', 'Schema fingerprint': snapshot.fingerprint || 'Unavailable' })}<p class="helper">Saved metadata from an actual inspection, not a continuous schema monitor. Uncheck a table to narrow scope, then save and inspect again. Newly discovered tables are never added automatically.</p>${snapshot.status === 'stale' ? '<p class="notice error">The database schema changed after inspection. Review these saved columns, then save and inspect again before investigating.</p>' : ''}<p class="helper">Every column visible to the database role in an allowed table can be queried. Restrict columns with database grants or an approved read-only view; these checkboxes restrict tables only.</p>${tables.map(table => {
      const name = `${table.schema_name}.${table.table_name}`;
      return `<section class="schema-table"><label class="checkbox-label"><input type="checkbox" data-inspected-table="${esc(name)}" checked><span>${esc(name)}</span></label><details><summary>Columns (${(table.columns || []).length})</summary><div class="evidence-table-wrap" tabindex="0" role="region" aria-label="${esc(name)} columns, horizontally scrollable"><table class="evidence-table"><thead><tr><th scope="col">Column</th><th scope="col">PostgreSQL type</th><th scope="col">Nullable</th></tr></thead><tbody>${(table.columns || []).map(column => `<tr><td>${esc(column.name)}</td><td>${esc(column.data_type)}</td><td>${column.nullable === true ? 'Yes' : column.nullable === false ? 'No' : 'Unavailable'}</td></tr>`).join('')}</tbody></table></div></details></section>`;
    }).join('') || '<p>No permitted tables were retained in this inspection.</p>'}${warnings.length ? `<div class="notice error"><b>Unsupported or limited result types</b><ul>${warnings.map(warning => `<li>${esc(warning.table)}.${esc(warning.column)} (${esc(warning.data_type)}): ${esc(warning.message)}</li>`).join('')}</ul></div>` : ''}<p class="helper">Physical names and data types do not establish business meaning. Include necessary definitions, units, status meanings, join keys and timezone/time-range rules in your question; ask for clarification when unsure.</p><details><summary>What this inspection can and cannot establish</summary><ul class="helper">${limits.map(limit => `<li>${esc(limit)}</li>`).join('')}</ul></details>`;
    $('#inspectedTables').hidden = false;
    $('#sourceReadinessTable').innerHTML = tables.map(table => {
      const name = `${table.schema_name}.${table.table_name}`;
      return `<option value="${esc(name)}">${esc(name)}</option>`;
    }).join('');
    const source = state.sources.find(item => item.id === ($('#sourceSetup').dataset.sourceId || $('#sourceId').value.trim()));
    $('#sourceReadinessStatus').textContent = sourceReadinessPassed(source) ? `Passed ${stamp(source.readiness.checked_at)} against ${source.readiness.table}. No source values were returned.` : 'Not run for this source revision.';
    $('#confirmSourceReadiness').checked = false;
    $('#runSourceReadiness').disabled = true;
    $('#sourceReadinessPanel').hidden = snapshot.status !== 'ready' || !tables.length;
  }
  async function saveSource(event) {
    const restoreFocus = guardAsyncFocus($('#saveSource'), $('#sourceStatus'));
    const token = ++state.sourceSetupToken;
    invalidateRoleGuide();
    event.preventDefault(); $('#sourceFields').disabled = true; $('#sourceHosting').disabled = true; notice('#sourceError'); sourceDiagnostic(); updateSourceContinue(null); $('#saveSource').disabled = true; $('#sourceStatus').textContent = 'Saving source configuration…';
    const parts = value => value.split(',').map(item => item.trim()).filter(Boolean);
    const id = $('#sourceId').value.trim();
    try {
      const bindings = $('#sourceEvidenceBindings').value.split(/\n|;/).map(line => line.trim()).filter(Boolean).map(line => {
        const [type, tables] = line.split('=', 2);
        if (!type?.trim() || !tables?.trim()) throw new Error('Use evidence_type=public.table for each playbook mapping.');
        return { evidence_type: type.trim(), source_tables: parts(tables) };
      });
      await api('/api/sources', { method: 'POST', body: JSON.stringify({ id, hosting_profile: $('#sourceHosting').value, name: $('#sourceName').value.trim(), secret_ref: $('#sourceSecretRef').value.trim(), allowed_schemas: parts($('#sourceSchemas').value), allowed_tables: parts($('#sourceTables').value), evidence_bindings: bindings, allow_external_egress: $('#sourceExternalEgress').checked }) });
      if (token !== state.sourceSetupToken) return;
      state.sourceDirty = false; state.sourceEditingId = id;
      const source = state.sources.find(item => item.id === id);
      if (source) source.readiness = { status: 'pending' };
      readiness();
      $('#sourceStatus').textContent = 'Configuration saved. Checking actual database access and inspecting permitted schema…';
      const snapshot = await api(`/api/sources/${encodeURIComponent(id)}/inspect`, { method: 'POST' });
      if (token !== state.sourceSetupToken) return;
      $('#sourceSetup').dataset.sourceId = id;
      await loadSources();
      if (token !== state.sourceSetupToken) return;
      renderInspection(snapshot);
      $('#sourceStatus').textContent = `Inspection succeeded: ${(snapshot.tables || []).length} permitted table${(snapshot.tables || []).length === 1 ? '' : 's'}. Model readiness is checked separately.`;
      state.sourceWizard?.inspected();
    } catch (error) { if (token !== state.sourceSetupToken) { return; }
      $('#sourceStatus').textContent = 'Source is not ready for a new investigation.'; sourceDiagnostic(error); notice('#sourceError', `${error.message}\nCheck the backend environment variable, read-only grants, and explicit table/mapping scope. Save and inspect again after correcting configuration.`); await loadSources().catch(() => {}); }
    finally { if (token === state.sourceSetupToken) { $('#sourceFields').disabled = false; $('#sourceHosting').disabled = false; $('#saveSource').disabled = false; restoreFocus(); } }
  }
  async function runSourceReadiness() {
    const id = $('#sourceSetup').dataset.sourceId || $('#sourceId').value.trim();
    const table = $('#sourceReadinessTable').value;
    if (!id || !table || !$('#confirmSourceReadiness').checked) return;
    const token = state.sourceSetupToken;
    const current = () => token === state.sourceSetupToken && !state.sourceDirty && id === ($('#sourceSetup').dataset.sourceId || $('#sourceId').value.trim()) && table === $('#sourceReadinessTable').value;
    const restoreFocus = guardAsyncFocus($('#runSourceReadiness'), $('#sourceReadinessStatus'));
    notice('#sourceError'); sourceDiagnostic(); updateSourceContinue(null); $('#runSourceReadiness').disabled = true; $('#sourceReadinessStatus').textContent = 'Running one bounded no-value read…';
    let result = null;
    try {
      result = await api(`/api/sources/${encodeURIComponent(id)}/readiness`, { method: 'POST', body: JSON.stringify({ table, confirm_bounded_read: true }) });
      if (!current()) return;
      $('#confirmSourceReadiness').checked = false;
      await loadSources();
      if (!current()) return;
      const refreshed = state.sources.find(source => source.id === id);
      if (!sourceReadinessPassed(refreshed) || refreshed.readiness.source_revision !== result.source_revision || refreshed.readiness.checked_at !== result.checked_at) {
        $('#sourceReadinessStatus').textContent = 'Source configuration changed after the check. Review and run readiness again.';
        return;
      }
      updateSourceContinue(refreshed);
      $('#sourceReadinessStatus').textContent = `Passed ${stamp(result.checked_at)}. PostgreSQL executed the bounded query and no source value was returned or retained.`;
      void state.sourceWizard?.history();
    } catch (error) {
      if (!current()) return;
      sourceDiagnostic(error);
      $('#sourceReadinessStatus').textContent = result ? 'Readiness response could not be confirmed.' : 'Readiness did not pass.';
      notice('#sourceError', `${error.message}\n${result ? 'Refresh current source state, then review and run the check again.' : 'Review the inspected scope, database role and secure connection, then explicitly run the check again.'}`);
      if (state.sourceWizard) { await loadSources().catch(() => {}); void state.sourceWizard.history(); }
    } finally { if (current()) { $('#runSourceReadiness').disabled = !$('#confirmSourceReadiness').checked; restoreFocus(); } }
  }

  function renderRun(run) {
    const bookmark = viewState.focusBookmark(document);
    const selectedId = runId(run.id);
    if (state.report && (state.report.run_id !== run.id || state.report.snapshot_updated_at !== run.updated_at)) { resetReport(); $('#reportStatus').textContent = 'The saved investigation changed. Generate a fresh preview before sharing.'; }
    state.run = run;
    if (state.conversation && state.conversation.id === run.conversation_id) { const index = (state.conversation.turns || []).findIndex(turn => turn.id === run.id); if (index >= 0) state.conversation.turns[index] = { ...state.conversation.turns[index], ...run }; }
    sessionStorage.setItem('opsgraph.selectedRun', selectedId);
    $('#onboarding').hidden = true; $('#runWorkspace').hidden = false;
    renderConversationTitle(); $('#caseTitle').textContent = run.question; $('#runSource').textContent = run.source_id;
    $('#runCreated').textContent = stamp(run.created_at); $('#runSkill').textContent = run.skill_id || 'Selection pending'; $('#runState').textContent = run.error?.code === 'clarification_required' ? 'Clarification needed' : run.response_kind === 'conversation' ? 'Conversation' : run.status;
    const configuration = run.configuration;
    const recordedTables = configuration?.limits?.allowed_tables || [];
    $('#runScopeSummary').textContent = configuration ? `Recorded scope · ${recordedTables.slice(0, 2).join(', ') || 'tables unavailable'}${recordedTables.length > 2 ? ` + ${recordedTables.length - 2} more` : ''}${configuration.limits?.max_rows != null ? ` · ${configuration.limits.max_rows} rows/query` : ''}${configuration.limits?.timeout_ms != null ? ` · ${configuration.limits.timeout_ms} ms/query` : ''}` : 'Recorded investigation scope · unavailable';
    $('#runScope').innerHTML = configuration ? scopeMarkup({
      'Conversation ID': run.conversation_id || 'Legacy record',
      'Turn ID': run.turn_id || 'Legacy record',
      'Attempt ID': run.id,
      'Recorded source': [configuration.source_name, configuration.source_id].filter(Boolean).join(' · ') || 'Unavailable',
      'Permitted tables at execution': (configuration.limits?.allowed_tables || []).join(', ') || 'Unavailable in this record',
      'Recorded row bound': configuration.limits?.max_rows != null ? `${configuration.limits.max_rows} rows per query` : 'Unavailable',
      'Recorded query timeout': configuration.limits?.timeout_ms != null ? `${configuration.limits.timeout_ms} ms per query` : 'Unavailable',
      'Maximum queries': configuration.max_queries ?? 'Unavailable in this record',
      ...(configuration.workflow ? { 'Workflow follow-up queries': configuration.workflow.follow_up_queries ? 'Allowed within the total budget' : 'Disabled', 'Workflow model finding limit': configuration.workflow.max_findings, 'Workflow model limitation limit': configuration.workflow.max_limitations } : {}),
      'Source configuration revision': configuration.source_revision || 'Unavailable',
      'Schema fingerprint': configuration.schema_fingerprint || 'Unavailable',
      'Schema inspected': configuration.schema_inspected_at ? stamp(configuration.schema_inspected_at) : 'Time unavailable in this record',
      'Playbook version': configuration.skill_version || 'Unavailable',
    }) + '<p class="helper">These are this attempt’s recorded execution bounds. Current source settings may differ. Column permissions are enforced by PostgreSQL; schema names do not establish business meaning.</p>' : '<p class="helper">Execution scope has not been recorded for this attempt. Historical records may lack these details; current settings do not establish historical scope.</p>';
    $('#currentOperation').textContent = viewState.currentOperation(run, state.lastEvent);
    renderExecutionProgress();
    renderConversation();
    $('#runRelation').textContent = run.retry_of ? 'Retry within this conversation. Earlier evidence is preserved.' : run.parent_run_id ? 'Continuing this conversation. Earlier evidence is preserved.' : '';
    $('#cancelRun').hidden = terminal(run.status); $('#cancelRun').disabled = run.status === 'cancelling'; $('#cancelRun').textContent = run.status === 'cancelling' ? 'Cancellation requested' : 'Cancel run';
    $('#retryRun').hidden = !['failed', 'blocked', 'interrupted', 'cancelled'].includes(run.status);
    $('#runError').className = run.error?.code === 'clarification_required' ? 'notice clarification-notice' : 'notice error';
    notice('#runError', run.error ? `${run.error.message || run.error.code}${run.status === 'interrupted' ? '\nBackend process stopped. Retry explicitly to create a separate attempt; this run will not resume automatically.' : ''}` : run.status === 'cancelling' ? 'Cancellation requested. The backend must finish or interrupt its current bounded operation before cancellation is confirmed.' : '');
    const conversational = run.response_kind === 'conversation';
    $('#conversationReply').hidden = !conversational;
    $('#conversationReplyText').textContent = run.assistant_message || '';
    $('.execution-card').hidden = conversational;
    $('#openReport').disabled = conversational;
    $('.run-scope').hidden = conversational;
    const answer = conversational ? null : run.answer; $('#answerThread').hidden = conversational || (!answer && !(run.evidence || []).length); $('#conclusionCard').hidden = conversational || !answer;
    const outcomeAudit = run.configuration?.execution_kind === 'work_outcome';
    $('#answerContext').textContent = outcomeAudit ? 'Calculated from saved records · uses reviewed export rules' : answer ? 'Model assessment · review against saved evidence' : 'Saved captures · no completed model assessment';
    $('#conclusionCard .eyebrow').textContent = outcomeAudit ? 'Export check · inspect saved records' : 'Model overview · unverified interpretation';
    $('#conclusionTitle').textContent = outcomeAudit ? window.OpsGraphWorkOutcomes.readable(answer?.summary) : answer?.summary || '';
    $('#limitations').innerHTML = (answer?.limitations || []).map(limit => `<li>${esc(outcomeAudit ? window.OpsGraphWorkOutcomes.readable(limit) : limit)}</li>`).join('') || (outcomeAudit ? (answer ? '<li>No additional limitation recorded. This does not establish completeness.</li>' : '<li>No completed export calculation was recorded. Inspect retained captures as partial evidence.</li>') : (answer ? '<li>No additional limitation recorded by the model. This does not establish completeness.</li>' : '<li>No completed model assessment was recorded. Inspect retained captures as partial evidence.</li>'));
    renderFindings(run, answer, outcomeAudit);
    $('#evidenceSection').hidden = !(run.evidence || []).length;
    $('#toggleEvidence').dataset.count = String((run.evidence || []).length);
    $('#toggleEvidence').textContent = `${$('#evidencePanel').hidden ? 'Show' : 'Hide'} captured records (${(run.evidence || []).length})`;
    $('#captureStatus').textContent = viewState.captureStatus(run);
    $('#evidenceReferenceHelp').textContent = outcomeAudit ? 'References identify the saved records used in this calculation. They do not prove that the rules are correct or explain what caused a problem.' : 'References identify what the model cited. They do not independently establish semantic support or causality.';
    $('#evidenceLedger').innerHTML = (run.evidence || []).map((item, index) => `<button class="evidence-reference" data-evidence="${index}" data-focus-key="capture:${esc(run.id)}:${esc(item.provenance?.capture_id || item.evidence_hash || index)}"><b>${esc(item.purpose || `Capture ${index + 1}`)}</b><span>${run.status === 'completed' ? 'Recorded capture' : 'Partial evidence'} · ${esc(item.provenance?.source_id || run.source_id)} · collected ${esc(stamp(item.provenance?.finished_at || item.created_at))} · ${(item.rows || []).length} rows${item.truncated ? ' · truncated' : ''}</span></button>`).join('');
    if (terminal(run.status)) $('#streamState').textContent = `Saved ${run.status} state · updated ${stamp(run.updated_at)}.`;
    const option = [...$('#investigationSource').options].find(item => item.value === run.source_id);
    if (!option) $('#investigationSource').insertAdjacentHTML('beforeend', `<option value="${esc(run.source_id)}">${esc(run.source_id)}</option>`);
    $('#investigationSource').value = run.source_id; $('#investigationSkill').value = run.skill_id === 'generic-readonly' ? '' : run.skill_id || '';
    const existing = state.runs.findIndex(item => item.id === run.id);
    if (existing < 0) state.runs.unshift(run); else state.runs[existing] = run;
    const card = (state.conversations || []).find(item => item.id === run.conversation_id);
    if (card && (!card.updated_at || run.updated_at >= card.updated_at)) { card.status = run.status; card.updated_at = run.updated_at; card.latest_run_id = run.id; }
    renderHistory(); readiness();
    if (!state.activeDrawer && bookmark.node && !bookmark.node.isConnected) viewState.focusTarget(bookmark, document)?.focus({ preventScroll: true });
  }
  function renderFindings(run, answer, outcomeAudit) {
    const grid = $('#findingGrid');
    // Saved captures are immutable. An equivalent stream snapshot must not
    // replace details that the operator is reading or interacting with.
    const snapshot = JSON.stringify([
      run.id, run.source_id, run.status, outcomeAudit, answer?.findings,
      (run.evidence || []).map(item => [item.evidence_hash, item.provenance?.capture_id, item.created_at]),
    ]);
    if (grid.dataset.snapshot === snapshot) return;
    grid.dataset.snapshot = snapshot;
    const expandedFindingDetails = new Set([...(grid.querySelectorAll?.('details[open] > summary[data-focus-key]') || [])].map(node => node.dataset.focusKey));
    const classes = new Set(['supported', 'possible', 'unknown', 'contradictory']);
    grid.innerHTML = (answer?.findings || []).map((finding, index) => {
      const classification = classes.has(finding.classification) ? finding.classification : 'unknown';
      const referenceCount = (finding.evidence_ids || []).length;
      const label = { supported: 'Recorded observation', possible: 'Possible explanation', unknown: 'Not established', contradictory: 'Conflicts with records' }[classification];
      const classificationKey = `classification:${run.id}:${index}`;
      const claim = outcomeAudit ? window.OpsGraphWorkOutcomes.readable(finding.claim) : finding.claim;
      const explanation = outcomeAudit
        ? 'Calculated from saved database records using reviewed export rules. OpsGraph cannot verify the rules or the source’s data-completeness guarantee.'
        : `${esc(viewState.classificationExplanation(classification))} Review the captured rows; classification is not independently verified.`;
      const records = referenceCount
        ? findingEvidenceMarkup(finding, run, index, expandedFindingDetails)
        : '<p>No referenced evidence. Treat this claim as unsupported.</p>';
      return `<article class="finding${referenceCount ? ' finding-with-evidence' : ''}">
        <div class="finding-claim">
          <div class="finding-head"><span class="classification ${classification}">${esc(label)} · ${outcomeAudit ? 'APPLICATION CALCULATION' : 'MODEL ASSESSMENT'}</span></div>
          <h3>${esc(claim)}</h3>
          <details class="classification-detail"${expandedFindingDetails.has(classificationKey) ? ' open' : ''}><summary data-focus-key="${esc(classificationKey)}">About this classification</summary><p class="helper">${explanation}</p></details>
          ${referenceCount ? '' : records}
        </div>
        ${referenceCount ? records : ''}
      </article>`;
    }).join('');
  }
  function renderConversationTitle() {
    const saved = state.conversation?.id === state.run?.conversation_id ? state.conversation : (state.conversations || []).find(item => item.id === state.run?.conversation_id);
    const title = saved?.title || state.run?.question || 'Investigation';
    const count = Number(saved?.turn_count) || saved?.turns?.length || 1;
    $('#runIdentity').textContent = `${title} · ${count} ${count === 1 ? 'turn' : 'turns'}`;
    const latest = state.conversation && state.conversation.id === state.run?.conversation_id ? state.conversation.turns?.at(-1) : null;
    const sameTurn = latest && (latest.turn_id && state.run.turn_id
      ? latest.turn_id === state.run.turn_id
      : latest.id === state.run.id || (latest.attempts || []).some(attempt => attempt.id === state.run.id));
    const earlier = Boolean(latest && !sameTurn);
    $('#earlierTurnNotice').hidden = !earlier;
    $('#earlierTurnNotice').textContent = earlier ? 'Viewing an earlier turn. A follow-up continues from the latest turn in this investigation.' : '';
    const returnButton = $('#returnLatestTurn');
    returnButton.hidden = !earlier;
    if (earlier) {
      returnButton.setAttribute('data-run-id', latest.id);
      returnButton.setAttribute('data-focus-key', `latest:${state.run.conversation_id}`);
    } else {
      returnButton.removeAttribute('data-run-id');
      returnButton.removeAttribute('data-focus-key');
    }
  }
  function historicalAttempts(turn, expanded) {
    const attempts = turn.attempts || [];
    if (attempts.length < 2) return '';
    const key = `attempts:${turn.turn_id || turn.id}`;
    return `<details class="historical-attempt retry-history" data-attempt="${esc(key)}"${expanded.has(key) ? ' open' : ''}><summary data-focus-key="attempt-summary:${esc(key)}">Attempts in this turn (${attempts.length})</summary>${attempts.map(attempt => `<div><p>${esc(attempt.status)} · ${esc(stamp(attempt.created_at))} · ${(attempt.evidence || []).length} captures</p><p>${esc(attempt.assistant_message || attempt.error?.message || attempt.answer?.summary || 'No completed assessment recorded.')}</p><button class="secondary" data-run-id="${esc(attempt.id)}" data-focus-key="attempt:${esc(attempt.id)}">Inspect attempt</button></div>`).join('')}</details>`;
  }
  function renderConversation() {
    const panel = $('#previousTurn');
    const turns = state.conversation && state.conversation.id === state.run?.conversation_id ? state.conversation.turns || [] : [];
    const currentIndex = turns.findIndex(turn => turn.id === state.run?.id || (turn.turn_id && turn.turn_id === state.run?.turn_id));
    const previous = currentIndex < 0 ? [] : turns.slice(0, currentIndex);
    const otherAttempts = currentIndex < 0 ? [] : (turns[currentIndex].attempts || []).filter(attempt => attempt.id !== state.run.id);
    panel.hidden = !previous.length && !otherAttempts.length;
    const expanded = new Set([...(panel.querySelectorAll?.('details[open]') || [])].map(node => node.dataset.attempt));
    preserveFocus(() => { panel.innerHTML = previous.map(turn => `<article class="historical-turn"><header class="message-author"><span aria-hidden="true">OP</span><div><b>You</b><small>${esc(stamp(turn.turn_created_at || turn.created_at))}</small></div></header><h2>${esc(turn.question)}</h2><div class="historical-response"><header class="message-author"><span aria-hidden="true">OG</span><div><b>OpsGraph</b><small>${turn.response_kind === 'conversation' ? 'Conversation · no database query' : 'Saved response · evidence remains unchanged'}</small></div></header><p class="historical-summary">${esc(turn.assistant_message || (turn.configuration?.execution_kind === 'work_outcome' ? window.OpsGraphWorkOutcomes.readable(turn.answer?.summary) : turn.answer?.summary) || turn.error?.message || `Saved state: ${turn.status}`)}</p>${turn.response_kind !== 'conversation' ? `<details class="historical-attempt" data-attempt="${esc(turn.id)}"${expanded.has(turn.id) ? ' open' : ''}><summary data-focus-key="turn-summary:${esc(turn.id)}">${esc(turn.error?.code === 'clarification_required' ? 'Clarification needed' : turn.status)} · ${(turn.evidence || []).length} captures · inspect this turn</summary>${(turn.answer?.findings || []).map(finding => `<p><strong>${esc(finding.classification)}</strong> · ${esc(turn.configuration?.execution_kind === 'work_outcome' ? window.OpsGraphWorkOutcomes.readable(finding.claim) : finding.claim)}</p>`).join('')}<p class="helper">${turn.configuration?.execution_kind === 'work_outcome' ? 'Earlier calculations use reviewed export rules.' : 'Earlier findings remain model assessments.'} Open this turn to inspect its evidence, execution details or report.</p><button class="secondary" data-run-id="${esc(turn.id)}" data-focus-key="attempt:${esc(turn.id)}">Inspect saved turn</button></details>` : ''}${historicalAttempts(turn, expanded)}</div></article>`).join('') + (otherAttempts.length ? `<details class="historical-attempt retry-history" data-attempt="other-attempts:${esc(state.run.turn_id || state.run.id)}"${expanded.has(`other-attempts:${state.run.turn_id || state.run.id}`) ? ' open' : ''}><summary data-focus-key="other-attempt-summary:${esc(state.run.turn_id || state.run.id)}">Other attempts in this turn (${otherAttempts.length})</summary>${otherAttempts.map(attempt => `<div><p>${esc(attempt.status)} · ${esc(stamp(attempt.created_at))} · ${(attempt.evidence || []).length} captures</p><p>${esc(attempt.assistant_message || attempt.error?.message || attempt.answer?.summary || 'No completed assessment recorded.')}</p><button class="secondary" data-run-id="${esc(attempt.id)}" data-focus-key="attempt:${esc(attempt.id)}">Inspect attempt</button></div>`).join('')}</details>` : ''); });
  }
  async function loadConversation(run, token) {
    if (!run.conversation_id) { state.conversation = null; renderConversation(); return; }
    const conversation = await api(`/api/conversations/${encodeURIComponent(runId(run.conversation_id))}`);
    if (token !== state.streamToken || state.run?.conversation_id !== run.conversation_id) return;
    state.conversation = conversation; renderConversationTitle(); renderConversation();
    await loadHistory();
  }
  function evidenceMarkup(item, run) {
    const provenance = item.provenance || {};
    const application = run.configuration?.execution_kind === 'work_outcome';
    const fields = { 'Source identity': provenance.source_id || run.source_id || 'Not recorded', 'Capture ID': provenance.capture_id || 'Not recorded', 'Collection started': stamp(provenance.started_at), 'Collection finished': stamp(provenance.finished_at || item.created_at), 'Requested time range': 'As stated in the question and enforced by the recorded SQL; no additional time filter is implied.', 'Evidence hash': item.evidence_hash || 'Not recorded', 'Query fingerprint': item.query_fingerprint || 'Not recorded', 'Source tables': (item.referenced_tables || []).join(', ') || 'Not recorded', 'Rows retained': (item.rows || []).length, 'Effective query row limit': provenance.limits?.max_rows ?? 'Not recorded', 'Effective query timeout': provenance.limits?.timeout_ms != null ? `${provenance.limits.timeout_ms} ms` : 'Not recorded', 'Permitted tables for this capture': (provenance.limits?.allowed_tables || []).join(', ') || 'Not recorded', 'Playbook version': provenance.skill_version || 'Not recorded', 'Truncated': item.truncated === true ? 'Yes — additional rows may exist' : item.truncated === false ? 'No truncation reported; this does not prove complete source coverage' : 'Not recorded', [application ? 'Calculation method' : 'Configured model']: [provenance.provider, provenance.model].filter(Boolean).join(' / ') || 'Not recorded', 'Planner model (reported)': provenance.reported_model || 'Unavailable', 'Schema fingerprint': provenance.schema_fingerprint || 'Not recorded' };
    if (application) delete fields['Planner model (reported)'];
    const integrity = item.integrity;
    const integrityMarkup = integrity?.format === 'opsgraph-canonical-json-v1' && typeof integrity.canonical_json === 'string'
      ? `<details><summary>Inspect exact content-hash input</summary><p class="helper">SHA-256 of the UTF-8 text below should equal the evidence hash. This covers query-result fields, including typed values, ${application ? 'not the source of the data or the correctness of the export rules.' : "not capture provenance or the model's interpretation."}</p><pre><code>${esc(integrity.canonical_json)}</code></pre></details>`
      : '<p class="helper">Exact canonical hash input was not retained for this historical capture. Typed values may prevent independently reconstructing its hash from displayed rows.</p>';
    const columns = item.columns || [];
    const rows = item.rows || [];
    const compactFields = ['Source identity', 'Collection finished', 'Effective query row limit', 'Effective query timeout', 'Truncated'];
    const fieldMarkup = entries => entries.map(([name, value]) => `<div><dt>${esc(name)}</dt><dd>${esc(value)}</dd></div>`).join('');
    return `<p class="helper">${esc(viewState.captureStatus(run))}</p><p class="helper">Captured database evidence. ${application ? 'Hashes let you check that recorded content is unchanged. They do not verify the export rules, data completeness or what caused a problem.' : "Hashes identify recorded bytes; they do not verify the model's interpretation."}</p><dl class="detail-list capture-summary">${fieldMarkup(Object.entries(fields).filter(([name]) => compactFields.includes(name)))}</dl><h3>Executed query</h3><pre><code>${esc(provenance.sql || 'Exact SQL was not retained for this capture. Do not infer it from a different query.')}</code></pre><h3>Captured rows</h3>${columns.length ? `<div class="evidence-table-wrap" tabindex="0" role="region" aria-label="Captured rows, horizontally scrollable"><table class="evidence-table"><thead><tr>${columns.map(column => `<th scope="col">${esc(column)}</th>`).join('')}</tr></thead><tbody>${rows.map(row => `<tr>${columns.map((column, index) => { const value = Array.isArray(row) ? row[index] : row[column]; return `<td>${esc(typeof value === 'object' && value !== null ? JSON.stringify(value) : value ?? 'null')}</td>`; }).join('')}</tr>`).join('')}</tbody></table></div>` : `<pre>${esc(json(rows))}</pre>`}<details class="evidence-provenance"><summary>Capture details and hash input</summary><dl class="detail-list">${fieldMarkup(Object.entries(fields).filter(([name]) => !compactFields.includes(name)))}</dl>${integrityMarkup}</details>`;
  }
  function showEvidence(index, trigger) {
    const item = state.run?.evidence?.[index]; if (!item) return;
    $('#evidenceDrawerTitle').textContent = item.purpose || 'Evidence capture'; $('#evidenceDetail').innerHTML = evidenceMarkup(item, state.run); openDrawer('evidenceDrawer', trigger);
  }
  function findingEvidenceMarkup(finding, run, index, expanded) {
    const key = `finding-evidence:${run.id}:${index}`;
    const references = finding.evidence_ids;
    const captures = (run.evidence || []).map((item, itemIndex) => ({ item, itemIndex }));
    const records = references.map((hash, referenceIndex) => {
      const matches = captures.filter(({ item }) => item.evidence_hash === hash);
      if (!matches.length) return `<p class="notice error">Referenced evidence unavailable: ${esc(hash)}. Claim cannot be verified from this result.</p>`;
      return matches.map(({ item, itemIndex }) => {
        const captureKey = `${key}:${referenceIndex}:${itemIndex}`;
        const open = expanded.has(captureKey);
        return `<details class="finding-capture"${open ? ' open' : ''}>
          <summary data-focus-key="${esc(captureKey)}">${esc(item.purpose || 'Recorded capture')}</summary>
          <div data-capture-index="${itemIndex}">${open ? evidenceMarkup(item, run) : ''}</div>
        </details>`;
      }).join('');
    }).join('');
    const application = run.configuration?.execution_kind === 'work_outcome';
    const caveat = application
      ? 'Inspect the summary rows, reviewed export rules and source coverage assumptions. The references do not explain what caused a problem.'
      : 'References do not independently establish support, contradiction or causality. A separate explanation linking the classification to particular rows was not recorded.';
    return `<details class="finding-evidence"${expanded.has(key) ? ' open' : ''}>
      <summary data-focus-key="${esc(key)}">Referenced evidence (${references.length})</summary>
      <p class="helper">${caveat}</p>${records}
    </details>`;
  }
  function positionSelectedTurn() {
    if (state.activeDrawer || $('[data-view-panel="investigations"]').hidden) return;
    if (window.matchMedia('(max-width: 900px)').matches) setHistoryHidden(true);
    const heading = $('#caseTitle');
    heading.setAttribute('tabindex', '-1');
    heading.focus({ preventScroll: true });
    ($('.operator-message') || heading).scrollIntoView({ block: 'start', behavior: 'instant' });
  }
  async function openRun(id, { restore = false, navigationGuard = () => true } = {}) {
    if (!navigationGuard()) return;
    if (!restore) state.navigationEpoch = (state.navigationEpoch || 0) + 1;
    const navigationEpoch = state.navigationEpoch;
    const currentNavigation = () => state.navigationEpoch === navigationEpoch && navigationGuard();
    const selectionFocus = viewState.focusBookmark(document);
    if (state.activeDrawer?.id === 'reportDrawer') closeDrawer(false);
    let token = state.streamToken; notice('#composerError'); notice('#globalError');
    try {
      id = runId(id);
      const run = await api(`/api/runs/${encodeURIComponent(id)}`);
      if (token !== state.streamToken || !currentNavigation()) return;
      stopStream(); token = state.streamToken;
      $('#activityLog').replaceChildren(); state.lastEventId = 0; state.lastEvent = null; state.runEvents = []; state.runEventsLoaded = false; $('#evidencePanel').hidden = true; $('#toggleEvidence').setAttribute('aria-expanded', 'false'); $('#investigationQuestion').value = ''; $('#composerScopeDetails').open = false; renderRun(run); if (!restore) showView('investigations', false); void streamRun(id, token);
      try { await loadConversation(run, token); } catch (error) { if (token === state.streamToken && currentNavigation()) notice('#globalError', `Conversation history could not load: ${error.message}. Select this investigation again to retry. The selected turn remains available.`); }
      if (token === state.streamToken && currentNavigation() && state.run?.id === id &&
          (document.activeElement === document.body || document.activeElement === viewState.focusTarget(selectionFocus, document))) positionSelectedTurn();
    } catch (error) { if (token === state.streamToken && currentNavigation()) notice('#globalError', error.message); }
  }
  function addEvent(event) {
    const item = document.createElement('li'); const time = document.createElement('time');
    time.dateTime = event.created_at || ''; time.textContent = stamp(event.created_at);
    const label = document.createElement('span');
    label.textContent = viewState.eventLabel(event); state.lastEvent = viewState.operationEvent(state.lastEvent, event); state.runEvents.push(event);
    if (state.run?.id === event.run_id) $('#currentOperation').textContent = viewState.currentOperation(state.run, state.lastEvent);
    item.append(time, label); $('#activityLog').append(item); renderExecutionProgress();
  }
  async function streamRun(id, token) {
    let delay = 1000;
    while (token === state.streamToken && state.authenticated) {
      const controller = new AbortController(); state.stream = controller;
      try {
        const response = await fetch(apiPath(`/api/runs/${encodeURIComponent(runId(id))}/events?after=${state.lastEventId}`), { redirect: 'error', headers: { Accept: 'text/event-stream', 'X-OpsGraph-Key': key() }, signal: controller.signal });
        if (!response.ok || !response.body) { const error = new Error(`Event connection failed (${response.status}).`); error.status = response.status; throw error; }
        $('#streamState').classList.remove('disconnected'); $('#streamState').textContent = 'Connected to recorded backend activity.'; delay = 1000;
        const reader = response.body.getReader(); const decoder = new TextDecoder(); let pending = Promise.resolve(); let refreshError = null;
        const parser = window.OpsGraphEvents.createSSEParser(frame => {
          const event = JSON.parse(frame.data); const sequence = Number(frame.id || event.id);
          if (!Number.isSafeInteger(sequence) || sequence <= state.lastEventId || event.run_id !== id) return;
          state.lastEventId = sequence; addEvent(event);
          pending = pending.then(async () => { if (token !== state.streamToken) return; const run = await api(`/api/runs/${encodeURIComponent(id)}`); if (token === state.streamToken) renderRun(run); }).catch(error => { refreshError = error; });
        });
        while (true) { const { value, done } = await reader.read(); if (done) break; if (token !== state.streamToken) { await reader.cancel(); return; } parser.push(decoder.decode(value, { stream: true })); }
        parser.push(decoder.decode()); parser.finish(); await pending; if (refreshError) throw refreshError;
        if (token !== state.streamToken) return;
        state.runEventsLoaded = true;
        const run = await api(`/api/runs/${encodeURIComponent(id)}`); if (token !== state.streamToken) return; renderRun(run);
        if (terminal(run.status)) return;
        throw new Error('Event connection ended while this run remains active.');
      } catch (error) {
        if (token !== state.streamToken || error.name === 'AbortError') return;
        $('#streamState').classList.add('disconnected');
        $('#streamState').textContent = error.status === 401 ? 'Event access rejected. Reconnect your workspace key; this does not cancel execution.' : 'Connection lost. Reconnecting to this run; no new investigation is being submitted. Last recorded state remains visible.';
        if (error.status === 401 || error.status === 404) { notice('#globalError', error.message); return; }
        await new Promise(resolve => setTimeout(resolve, delay)); delay = Math.min(delay * 2, 10000);
      }
    }
  }
  async function submitRun(event) {
    event.preventDefault();
    const selectedSourceId = $('#investigationSource').value;
    const conversationalQuestion = isConversationQuestion($('#investigationQuestion').value);
    $('#addSource').disabled = Boolean(state.workspaceLoading);
    $('#addSource').textContent = state.workspaceLoading ? 'Connecting workspace…' : 'Add source';
    if (state.busy || (!conversationalQuestion && (state.providerDirty || !state.modelTested)) || (state.sourceDirty && state.sourceEditingId === selectedSourceId) || $('#submitRun').disabled) return;
    const restoreFocus = guardAsyncFocus($('#submitRun'), $('#currentOperation'));
    notice('#composerError'); state.busy = true; readiness();
    const body = { question: $('#investigationQuestion').value.trim(), source_id: $('#investigationSource').value, skill_id: $('#investigationSkill').value || null, parent_run_id: state.conversation?.turns?.at(-1)?.id || state.run?.id || null, conversation_id: state.run?.conversation_id || null };
    const signature = JSON.stringify(body);
    if (!state.pending || state.pending.signature !== signature) state.pending = { signature, request_id: typeof crypto.randomUUID === 'function' ? crypto.randomUUID() : Array.from(crypto.getRandomValues(new Uint8Array(16)), byte => byte.toString(16).padStart(2, '0')).join('') };
    body.request_id = state.pending.request_id;
    try {
      const epoch = state.authEpoch;
      await loadProvider();
      if (epoch !== state.authEpoch) return;
      if ((!conversationalQuestion && (state.providerDirty || !state.modelTested)) || (state.sourceDirty && state.sourceEditingId === selectedSourceId)) throw new Error('Review the source settings and run a current model connection check before investigating.');
      const run = await api('/api/runs', { method: 'POST', body: JSON.stringify(body) }); state.pending = null; await openRun(run.id);
    }
    catch (error) { notice('#composerError', `${error.message}\nCorrect the source/model configuration or retry this same question. A retry of this submission uses the same request ID.`); }
    finally { state.busy = false; readiness(); restoreFocus(); }
  }
  async function cancelRun() {
    if (!state.run || terminal(state.run.status)) return;
    const epoch = state.authEpoch; const token = state.streamToken; const id = state.run.id;
    const current = () => epoch === state.authEpoch && token === state.streamToken && state.run?.id === id;
    const restoreFocus = guardAsyncFocus($('#cancelRun'), $('#currentOperation'));
    $('#cancelRun').disabled = true; notice('#runError');
    try {
      const run = await api(`/api/runs/${encodeURIComponent(id)}/cancel`, { method: 'POST' });
      if (current()) renderRun(run);
    }
    catch (error) { if (current()) { notice('#runError', error.message); $('#cancelRun').disabled = false; } }
    finally { restoreFocus(current()); }
  }
  async function retryRun() {
    if (!state.run || state.busy) return;
    const epoch = state.authEpoch; const token = state.streamToken; const original = state.run;
    const current = () => epoch === state.authEpoch && token === state.streamToken && state.run?.id === original.id;
    const restoreFocus = guardAsyncFocus($('#retryRun'), $('#currentOperation'));
    state.busy = true; $('#retryRun').disabled = true;
    let openedRunId = null;
    try {
      await loadProvider();
      if (!current()) return;
      if (state.providerDirty || !state.modelTested || (state.sourceDirty && state.sourceEditingId === original.source_id)) throw new Error('Review the source settings and run a current model connection check before retrying.');
      const run = await api(`/api/runs/${encodeURIComponent(original.id)}/retry`, { method: 'POST' });
      if (!current()) return;
      openedRunId = run.id; await openRun(run.id);
    }
    catch (error) { if (current()) notice('#runError', error.message); }
    finally {
      state.busy = false; $('#retryRun').disabled = false; readiness();
      restoreFocus(current() || (epoch === state.authEpoch && openedRunId !== null && state.run?.id === openedRunId));
    }
  }
  function newInvestigation() {
    state.navigationEpoch = (state.navigationEpoch || 0) + 1;
    if (state.activeDrawer?.id === 'reportDrawer') closeDrawer(false);
    stopStream(); state.conversation = null; state.run = null; state.runEvents = []; state.runEventsLoaded = false; state.lastEvent = null; state.pending = null; sessionStorage.removeItem('opsgraph.selectedRun'); $('#runWorkspace').hidden = true; $('#onboarding').hidden = false;
    $('#investigationQuestion').value = ''; $('#composerScopeDetails').open = true; notice('#composerError'); showView('investigations'); readiness(); renderHistory();
    if (!state.authenticated) openDrawer('credentialDrawer', $('#newInvestigation')); else $('#investigationQuestion').focus();
  }

  function queueSkillMutation(current, send) {
    let operation;
    if (state.skillMutationQueue) {
      operation = state.skillMutationQueue.then(() => current() ? send() : null);
    } else {
      try { operation = Promise.resolve(current() ? send() : null); }
      catch (error) { operation = Promise.reject(error); }
    }
    const settled = operation.catch(() => {});
    state.skillMutationQueue = settled;
    void settled.then(() => { if (state.skillMutationQueue === settled) state.skillMutationQueue = null; });
    return operation;
  }
  async function saveSkill(event) {
    event.preventDefault();
    if (!state.authenticated) return;
    const restoreFocus = guardAsyncFocus($('#saveSkill'), $('#skillStatus'));
    const epoch = state.authEpoch; const token = state.skillEditToken = (state.skillEditToken || 0) + 1;
    const input = $('#skillJson').value;
    const current = () => epoch === state.authEpoch && token === state.skillEditToken && input === $('#skillJson').value;
    notice('#skillError'); $('#saveSkill').disabled = true; $('#publishSkill').disabled = true; state.savedSkill = null;
    try {
      const definition = JSON.parse(input);
      const body = JSON.stringify(definition);
      await queueSkillMutation(current, () => api('/api/skills/drafts', { method: 'POST', body }));
      if (!current()) return;
      state.savedSkill = definition.id; $('#publishSkill').disabled = false; $('#skillStatus').textContent = 'Validated draft saved. Review its scope before publishing.';
    } catch (error) { if (current()) { notice('#skillError', error.message); $('#skillStatus').textContent = 'Draft was not saved.'; } }
    finally {
      const active = current();
      if (active) { $('#saveSkill').disabled = false; }
      restoreFocus(active);
    }
  }
  async function publishSkill() {
    if (!state.authenticated || !state.savedSkill) return;
    const restoreFocus = guardAsyncFocus($('#publishSkill'), $('#skillStatus'));
    const epoch = state.authEpoch; const token = state.skillEditToken; const saved = state.savedSkill;
    const current = () => epoch === state.authEpoch && token === state.skillEditToken && saved === state.savedSkill;
    $('#publishSkill').disabled = true; notice('#skillError');
    try {
      await queueSkillMutation(current, () => api(`/api/skills/${encodeURIComponent(saved)}/publish`, { method: 'POST' }));
      if (!current()) return;
      await loadSkills();
      if (!current()) return;
      $('#skillStatus').textContent = 'Playbook published and available for selection.'; state.savedSkill = null;
    } catch (error) { if (current()) { notice('#skillError', error.message); $('#publishSkill').disabled = false; } }
    finally { restoreFocus(epoch === state.authEpoch && token === state.skillEditToken); }
  }
  function invalidateSkillDraft() {
    state.skillEditToken++; state.savedSkill = null; $('#publishSkill').disabled = true;
    $('#saveSkill').disabled = !state.authenticated;
    $('#skillStatus').textContent = 'Workflow edited. Validate this version before publishing.';
  }
  async function buildWorkflow(event) {
    event.preventDefault(); if (!state.authenticated) return;
    const epoch = state.authEpoch; const token = ++state.workflowBuildToken;
    const fields = () => ({ id: $('#workflowId').value, version: $('#workflowVersion').value,
      name: $('#workflowName').value, purpose: $('#workflowPurpose').value,
      max_queries: $('#workflowQueries').value, max_findings: $('#workflowFindings').value,
      max_limitations: $('#workflowLimitations').value,
      follow_up_queries: $('#workflowFollowup').checked, external_model: $('#workflowExternal').checked });
    const original = fields(); const input = $('#skillJson').value; const edit = state.skillEditToken;
    const current = () => epoch === state.authEpoch && token === state.workflowBuildToken && edit === state.skillEditToken && input === $('#skillJson').value && JSON.stringify(original) === JSON.stringify(fields());
    const restoreFocus = guardAsyncFocus($('#buildWorkflow'), $('#workflowStatus'));
    $('#buildWorkflow').disabled = true; $('#workflowStatus').textContent = 'Loading a policy-bounded starting definition…';
    try {
      const response = await api('/api/skills/authoring');
      if (!current()) return;
      $('#skillJson').value = JSON.stringify(window.OpsGraphWorkflows.definition(response.template, original), null, 2);
      invalidateSkillDraft(); $('#workflowStatus').textContent = 'JSON generated. Review its tools and limits, then validate and save the draft below.';
      $('#skillJson').focus();
    } catch (error) { if (current()) $('#workflowStatus').textContent = error.message; }
    finally { if (epoch === state.authEpoch && token === state.workflowBuildToken) $('#buildWorkflow').disabled = false; restoreFocus(false); }
  }
  document.addEventListener('click', event => {
    const view = event.target.closest('[data-view]');
    if (view) { event.preventDefault(); state.navigationEpoch++; showView(view.dataset.view); }
    const run = event.target.closest('[data-run-id]'); if (run) void openRun(run.dataset.runId);
    const source = event.target.closest('[data-edit-source]'); if (source) { state.navigationEpoch++; requestSourceSetup(source, state.sources.find(item => item.id === source.dataset.editSource)); }
    const evidence = event.target.closest('[data-evidence]'); if (evidence) {
      const returnTarget = state.activeDrawer ? state.returnFocus : evidence;
      showEvidence(Number(evidence.dataset.evidence), returnTarget);
    }
    if (event.target.closest('.drawer-close')) closeDrawer();
  });
  document.addEventListener('keydown', event => {
    if (!state.activeDrawer) return;
    if (event.key === 'Escape') { event.preventDefault(); closeDrawer(); return; }
    if (event.key !== 'Tab') return;
    const focusable = $$('button:not([disabled]), input:not([disabled]), select:not([disabled]), textarea:not([disabled]), a[href], summary, [tabindex="0"]', state.activeDrawer).filter(node => node.getClientRects().length);
    const first = focusable[0], last = focusable.at(-1);
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
    if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
  });
  window.addEventListener('popstate', event => restoreHistoryView(event.state));
  $('.skip-link').addEventListener('click', event => { event.preventDefault(); showView('investigations', false); $('#workspace').focus(); });
  $('#drawerBackdrop').addEventListener('click', () => closeDrawer());
  ['#openCredential', '#setupCredential'].forEach(id => $(id).addEventListener('click', event => openDrawer('credentialDrawer', event.currentTarget)));
  $('#credentialForm').addEventListener('submit', connectWorkspace); $('#clearCredential').addEventListener('click', () => { clearWorkspace(); openDrawer('credentialDrawer', $('#openCredential')); });
  $('#retryTableDiscovery').addEventListener('click', discoverConnectionTables);
  $('#finishSavedConnection').addEventListener('click', () => {
    if (state.workspaceLoading) return;
    state.navigationEpoch = (state.navigationEpoch || 0) + 1;
    const pending = state.pendingConnections?.find(item => item.configured && !state.sources.some(source => source.secret_ref === item.secret_ref));
    sourceSetup(); if (pending) void state.sourceWizard?.resumeConnection(pending.secret_ref);
  });
  $('#newInvestigation').addEventListener('click', newInvestigation);
  ['#addSource', '#setupSource', '#setupReadiness'].forEach(id => $(id).addEventListener('click', event => {
    state.navigationEpoch++;
    requestSourceSetup(event.currentTarget, id === '#setupReadiness' ? sourceForReadinessSetup() : null);
  }));
  $('#closeSourceSetup')?.addEventListener('click', () => {
    state.navigationEpoch = (state.navigationEpoch || 0) + 1;
    state.sourceSetupToken++; state.sourceDirty = false; state.sourceEditingId = null;
    state.sourceWizard?.reset(); state.sourceWizard?.rememberView('sources');
    $('#sourceSetup').hidden = true; readiness(); $('#sourcesTitle').focus();
  });
  $('#sourceHosting').addEventListener('change', () => { renderHostingGuide(); markSourceDirty(); });
  $('#retryHostingGuides').addEventListener('click', loadHostingGuides);
  $('#sourceForm').addEventListener('invalid', event => { const details = event.target.closest('details'); if (details) details.open = true; }, true);
  $('#sourceContinue').addEventListener('click', () => {
    const source = state.sources.find(item => item.id === $('#sourceSetup').dataset.sourceId);
    if (state.sourceDirty || !sourceReadinessPassed(source)) return;
    newInvestigation(); $('#investigationSource').value = source.id; readiness();
    if (!state.modelTested || state.providerDirty) showView('settings');
  });
  $('#sourceForm').addEventListener('submit', saveSource); $('#investigationForm').addEventListener('submit', submitRun);
  $('#sourceForm').addEventListener('input', event => {
    if (!event.target.closest('#sourceReadinessPanel')) markSourceDirty();
  });
  $('#generateRoleGuide').addEventListener('click', generateRoleGuide); $('#copyRoleGuide').addEventListener('click', copyRoleGuide);
  $('#investigationSource').addEventListener('change', () => { renderComposerScope(); readiness(); }); $('#investigationSkill').addEventListener('change', renderComposerScope);
  $('#sourceReadinessTable').addEventListener('change', () => { $('#confirmSourceReadiness').checked = false; $('#runSourceReadiness').disabled = true; });
  $('#confirmSourceReadiness').addEventListener('change', () => { $('#runSourceReadiness').disabled = !$('#confirmSourceReadiness').checked; });
  $('#runSourceReadiness').addEventListener('click', runSourceReadiness);
  $('#providerForm').addEventListener('submit', saveProviderConfiguration);
  $('#toggleMcp').addEventListener('click', toggleMcpIntegration);
  $('#copyMcpUrl').addEventListener('click', () => copyMcpField('#mcpUrl', 'Local MCP URL copied.'));
  $('#copyMcpClaude').addEventListener('click', () => copyMcpField('#mcpClaudeCommand', 'Claude Code command copied.'));
  $('#copyMcpSetup').addEventListener('click', () => copyMcpField('#mcpClientExample', 'Client example copied.'));
  $('#providerForm').addEventListener('input', event => { if (event.target !== $('#modelProvider')) markProviderDirty(); });
  $('#modelProvider').addEventListener('change', () => {
    $('#modelApiKey').value = ''; $('#clearModelKey').checked = false; $('#modelExternalEgress').checked = false;
    const preset = providerPresets[$('#modelProvider').value] || providerPresets.custom_openai;
    $('#modelName').value = $('#modelProvider').value === 'ollama' ? 'qwen3:8b' : '';
    $('#modelEndpoint').value = preset.endpoint;
    $('#modelProfile').value = ''; $('#modelReasoning').value = '';
    markProviderDirty(); providerFormMode();
  });
  $('#testProvider').addEventListener('click', testProvider); $('#cancelRun').addEventListener('click', cancelRun); $('#retryRun').addEventListener('click', retryRun);
  $('#caseSearch').addEventListener('input', renderHistory);
  $('#investigationQuestion').addEventListener('input', readiness);
  $('#workflowBuilder').addEventListener('submit', buildWorkflow); $('#skillForm').addEventListener('submit', saveSkill); $('#publishSkill').addEventListener('click', publishSkill);
  $('#skillJson').addEventListener('input', invalidateSkillDraft);
  ['#roleGuideName', '#roleGuideDatabase', '#sourceTables'].forEach(id => $(id).addEventListener('input', invalidateRoleGuide));
  $('#inspectedTables').addEventListener('change', () => { $('#sourceTables').value = $$('[data-inspected-table]:checked').map(input => input.dataset.inspectedTable).join(', '); invalidateRoleGuide(); markSourceDirty(); });
  function setHistoryHidden(hidden) {
    $('#historyPanel').hidden = hidden; $('#showHistory').hidden = !hidden;
    $('.investigation-layout').classList.toggle('history-hidden', hidden);
    $('#toggleHistory').setAttribute('aria-expanded', String(!hidden)); $('#showHistory').setAttribute('aria-expanded', String(!hidden));
  }
  $('#toggleHistory').addEventListener('click', () => { setHistoryHidden(true); $('#showHistory').focus(); });
  $('#showHistory').addEventListener('click', () => { setHistoryHidden(false); $('#caseSearch').focus(); });
  $('#stageDisclosure').addEventListener('toggle', () => { $('#stageDisclosure > summary').textContent = $('#stageDisclosure').open ? 'Hide recorded stages' : 'Show recorded stages'; });
  $('#findingGrid').addEventListener('toggle', event => {
    if (!event.target.open || !event.target.classList.contains('finding-capture')) return;
    const capture = $('[data-capture-index]', event.target);
    const item = state.run?.evidence?.[Number(capture.dataset.captureIndex)];
    if (item && !capture.hasChildNodes()) capture.innerHTML = evidenceMarkup(item, state.run);
  }, true);
  $('#toggleEvidence').addEventListener('click', () => {
    $('#evidencePanel').hidden = !$('#evidencePanel').hidden;
    const expanded = !$('#evidencePanel').hidden;
    $('#toggleEvidence').setAttribute('aria-expanded', String(expanded));
    $('#toggleEvidence').textContent = `${expanded ? 'Hide' : 'Show'} captured records (${$('#toggleEvidence').dataset.count || '0'})`;
  });
  $('#openReport').addEventListener('click', event => { if (!state.run) { return; }
    resetReport(); $('#reportForm').reset(); state.reportRunId = state.run.id; openDrawer('reportDrawer', event.currentTarget); });
  $('#reportForm').addEventListener('submit', generateReport);
  $('#reportForm').addEventListener('change', resetReport);
  $('#confirmReportReview').addEventListener('change', () => { $('#downloadReport').disabled = !shareableReport(); $('#copyReport').disabled = !shareableReport(); });
  $('#downloadReport').addEventListener('click', () => {
    if (!shareableReport()) return;
    const url = URL.createObjectURL(new Blob([state.report.markdown], { type: 'text/markdown;charset=utf-8' }));
    const anchor = document.createElement('a'); anchor.href = url; anchor.download = state.report.filename; document.body.append(anchor); anchor.click(); anchor.remove(); URL.revokeObjectURL(url);
  });
  $('#copyReport').addEventListener('click', async () => {
    if (!shareableReport()) return;
    const token = state.reportToken;
    try { await navigator.clipboard.writeText(state.report.markdown); if (token === state.reportToken) $('#reportStatus').textContent = 'Selected report copied. Review its destination before sharing.'; }
    catch { if (token === state.reportToken) notice('#reportError', 'Clipboard access failed. Download the report or select and copy the preview text.'); }
  });
  $('#exportEvidence').addEventListener('click', async () => { if (!state.run) return; try { download(`${state.run.id}.json`, await api(`/api/runs/${encodeURIComponent(state.run.id)}/export`)); } catch (error) { notice('#runError', error.message); } });
  $('#exportAudit').addEventListener('click', async () => { try { download('opsgraph-audit.json', await api('/api/audit')); } catch (error) { notice('#globalError', error.message); } });
  window.addEventListener('beforeunload', () => { stopStream(); state.metadataStream?.stop(); });
  async function startWorkspace() {
    const epoch = state.authEpoch;
    const navigation = state.sourceWizard?.session();
    const navigationEpoch = state.navigationEpoch || 0;
    const currentNavigation = () => (state.navigationEpoch || 0) === navigationEpoch;
    if (launchToken !== null) {
      try {
        const response = await fetch(apiPath('/api/launcher/session'), {
          method: 'POST',
          redirect: 'error',
          cache: 'no-store',
          headers: { 'Content-Type': 'application/json', Accept: 'application/json' },
          body: JSON.stringify({ token: launchToken }),
        });
        const result = await response.json();
        if (epoch !== state.authEpoch) return;
        if (!response.ok || !validWorkspaceKey(result.key)) throw new Error('Local connection expired. Relaunch OpsGraph or connect using your workspace key.');
        sessionStorage.setItem('opsgraph.workspaceKey', result.key);
      } catch (error) { if (epoch !== state.authEpoch) return; notice('#globalError', error.message); }
    }
    if (epoch !== state.authEpoch) return;
    if (key()) {
      try {
        await loadWorkspace(); if (epoch !== state.authEpoch) return;
        const selected = sessionStorage.getItem('opsgraph.selectedRun'); if (selected && currentNavigation()) await openRun(selected, { restore: true, navigationGuard: currentNavigation });
        if (navigation && epoch === state.authEpoch && currentNavigation()) {
          const view = state.restoredHistoryView || navigation.view;
          if (view !== state.activeView) showView(view, false, 'replaceState');
          const source = state.sources.find(item => item.id === navigation.sourceId);
          if (view === 'sources' && source) sourceSetup(source);
        }
      }
      catch (error) { if (epoch !== state.authEpoch) return; notice('#globalError', error.message); readiness(); }
    }
  }
  readiness(); void loadBootstrap(); void startWorkspace();
  state.updateViewHistory = updateViewHistory;
  state.restoredHistoryView = historyView(history.state);
  if (state.restoredHistoryView) showView(state.restoredHistoryView, false, 'replaceState');
  else updateViewHistory(state.activeView, 'replaceState');
})();
