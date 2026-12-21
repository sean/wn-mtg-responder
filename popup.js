const enabledToggle = document.getElementById('enabledToggle');
const cooldownInput = document.getElementById('cooldownInput');
const maxPrintingsInput = document.getElementById('maxPrintingsInput');
const cacheStatus = document.getElementById('cacheStatus');
const clearCacheBtn = document.getElementById('clearCacheBtn');
const testInput = document.getElementById('testInput');
const testBtn = document.getElementById('testBtn');
const testResult = document.getElementById('testResult');
const activityList = document.getElementById('activityList');

const selChatContainer = document.getElementById('selChatContainer');
const selMessageItem = document.getElementById('selMessageItem');
const selMessageText = document.getElementById('selMessageText');
const selChatInput = document.getElementById('selChatInput');
const selSendButton = document.getElementById('selSendButton');
const saveSelectorsBtn = document.getElementById('saveSelectorsBtn');

function formatCacheStatus(stats) {
  if (!stats) return 'Empty';
  const sets = stats.priceSetsCached || 0;
  const groupsText = stats.groupsCachedAt ? 'Groups cached' : 'Groups not loaded';
  return `${groupsText} · ${sets} set${sets === 1 ? '' : 's'} priced`;
}

function renderActivityLog(entries) {
  activityList.innerHTML = '';
  if (!entries || entries.length === 0) {
    const li = document.createElement('li');
    li.className = 'empty';
    li.textContent = 'No lookups yet.';
    activityList.appendChild(li);
    return;
  }

  for (const item of entries) {
    const li = document.createElement('li');

    const q = document.createElement('div');
    q.className = 'activity-query';
    q.textContent = item.query;

    const r = document.createElement('div');
    r.className = item.ok ? 'activity-reply' : 'activity-reply err';
    r.textContent = item.reply || 'No reply';

    li.appendChild(q);
    li.appendChild(r);
    activityList.appendChild(li);
  }
}

async function refreshState() {
  const state = await chrome.runtime.sendMessage({ type: 'GET_STATE' });
  if (!state?.settings) return;

  enabledToggle.checked = Boolean(state.settings.enabled);
  cooldownInput.value = String((Number(state.settings.cooldownMs) || 3000) / 1000);
  maxPrintingsInput.value = String(Number(state.settings.maxPrintings) || 20);

  const sel = state.settings.customSelectors || {};
  selChatContainer.value = sel.chatContainer || '';
  selMessageItem.value = sel.messageItem || '';
  selMessageText.value = sel.messageText || '';
  selChatInput.value = sel.chatInput || '';
  selSendButton.value = sel.sendButton || '';

  cacheStatus.textContent = formatCacheStatus(state.cacheStats);
  renderActivityLog(state.activityLog);
}

async function updateSettings(partial) {
  await chrome.runtime.sendMessage({ type: 'UPDATE_SETTINGS', settings: partial });
}

enabledToggle.addEventListener('change', () => {
  updateSettings({ enabled: enabledToggle.checked });
});

cooldownInput.addEventListener('change', () => {
  const sec = Math.max(0.5, Math.min(60, Number(cooldownInput.value) || 3));
  cooldownInput.value = String(sec);
  updateSettings({ cooldownMs: Math.round(sec * 1000) });
});

maxPrintingsInput.addEventListener('change', () => {
  const val = Math.max(3, Math.min(50, Math.round(Number(maxPrintingsInput.value) || 20)));
  maxPrintingsInput.value = String(val);
  updateSettings({ maxPrintings: val });
});

saveSelectorsBtn.addEventListener('click', async () => {
  await updateSettings({
    customSelectors: {
      chatContainer: selChatContainer.value.trim(),
      messageItem: selMessageItem.value.trim(),
      messageText: selMessageText.value.trim(),
      chatInput: selChatInput.value.trim(),
      sendButton: selSendButton.value.trim(),
    },
  });
  saveSelectorsBtn.textContent = 'Saved!';
  setTimeout(() => {
    saveSelectorsBtn.textContent = 'Save Selectors';
  }, 1200);
});

clearCacheBtn.addEventListener('click', async () => {
  const res = await chrome.runtime.sendMessage({ type: 'CLEAR_CACHE' });
  cacheStatus.textContent = formatCacheStatus(res?.cacheStats);
});

async function runTestLookup() {
  const raw = testInput.value.trim();
  if (!raw) return;

  const messageText = raw.toLowerCase().startsWith('/mtg ') ? raw : `/mtg ${raw}`;
  testBtn.disabled = true;
  testResult.className = 'test-result';
  testResult.textContent = 'Looking up...';

  try {
    const res = await chrome.runtime.sendMessage({
      type: 'TEST_LOOKUP',
      messageText,
    });
    if (res?.ignored) {
      testResult.className = 'test-result err';
      testResult.textContent = 'Could not parse command.';
    } else if (res?.ok) {
      testResult.className = 'test-result ok';
      testResult.textContent = res.reply;
    } else {
      testResult.className = 'test-result err';
      testResult.textContent = res?.reply || res?.error || 'Lookup failed.';
    }
    await refreshState();
  } catch (err) {
    testResult.className = 'test-result err';
    testResult.textContent = err?.message || 'Extension error.';
  } finally {
    testBtn.disabled = false;
  }
}

testBtn.addEventListener('click', runTestLookup);
testInput.addEventListener('keydown', (e) => {
  if (e.key === 'Enter') runTestLookup();
});

refreshState();
