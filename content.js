/**
 * Content script injected into whatnot.com pages.
 * Watches incoming chat messages for `/mtg ...` commands, asks the background
 * service worker to resolve card names/prices via Scryfall + TCGCSV, and
 * auto-sends the reply into Whatnot chat with cooldown & duplicate protection.
 */

(() => {
  const LOG_PREFIX = '[Whatnot MTG]';
  const COMMAND_RE = /^\/mtg\s+\S+/i;
  const USERNAME_PREFIX_RE = /^[^:\n]{1,40}:\s*(\/mtg\s+.+)$/i;
  const DEDUPE_WINDOW_MS = 15000;
  const SELF_REPLY_TTL_MS = 30000;

  let settings = {
    enabled: true,
    cooldownMs: 3000,
    customSelectors: {
      chatContainer: '',
      messageItem: '',
      messageText: '',
      chatInput: '',
      sendButton: '',
    },
  };

  let observer = null;
  let observedRoot = null;
  let lastReplyAt = 0;
  let lastUrl = location.href;
  let isReady = false;
  let lastKnownChatInput = null;

  const seenNodeCommands = new WeakMap(); // node -> last matched command (lowercased)
  const recentCommands = new Map(); // normalized command -> timestamp
  const recentReplies = new Map(); // reply text -> timestamp

  // Remember the chat input the user last focused/typed into (great fallback for SPAs)
  document.addEventListener(
    'focusin',
    (e) => {
      const target = e.target;
      if (isEditableInput(target)) {
        lastKnownChatInput = target;
      }
    },
    true
  );

  function isEditableInput(el) {
    if (!el || !(el instanceof HTMLElement)) return false;
    if (el instanceof HTMLTextAreaElement) return true;
    if (el instanceof HTMLInputElement) {
      const type = (el.type || 'text').toLowerCase();
      return type === 'text' || type === 'search' || type === '';
    }
    return el.isContentEditable || el.getAttribute('contenteditable') === 'true';
  }

  function loadSettings() {
    chrome.storage.local.get('settings', (data) => {
      if (data?.settings) {
        settings = {
          ...settings,
          ...data.settings,
          customSelectors: {
            ...settings.customSelectors,
            ...(data.settings.customSelectors || {}),
          },
        };
      }
      console.log(LOG_PREFIX, 'Loaded on', location.href, '| enabled:', settings.enabled);
      reattachObserver();
    });
  }

  chrome.storage.onChanged.addListener((changes, areaName) => {
    if (areaName !== 'local' || !changes.settings?.newValue) return;
    const next = changes.settings.newValue;
    const selectorsChanged =
      JSON.stringify(settings.customSelectors) !== JSON.stringify(next.customSelectors || {});

    settings = {
      ...settings,
      ...next,
      customSelectors: {
        ...settings.customSelectors,
        ...(next.customSelectors || {}),
      },
    };

    console.log(LOG_PREFIX, 'Settings updated | enabled:', settings.enabled);
    if (selectorsChanged) {
      reattachObserver();
    }
  });

  function isVisible(el) {
    if (!el || !(el instanceof HTMLElement)) return false;
    const style = window.getComputedStyle(el);
    if (style.display === 'none' || style.visibility === 'hidden' || style.opacity === '0') {
      return false;
    }
    const rect = el.getBoundingClientRect();
    return rect.width > 0 && rect.height > 0;
  }

  function findChatInput() {
    const custom = settings.customSelectors?.chatInput?.trim();
    if (custom) {
      const el = document.querySelector(custom);
      if (el && isVisible(el)) return el;
    }

    const candidates = [
      'textarea[placeholder*="chat" i]',
      'input[placeholder*="chat" i]',
      'textarea[placeholder*="say something" i]',
      'input[placeholder*="say something" i]',
      'textarea[placeholder*="message" i]',
      'input[placeholder*="message" i]',
      'textarea[aria-label*="chat" i]',
      'input[aria-label*="chat" i]',
      'textarea[aria-label*="message" i]',
      'input[aria-label*="message" i]',
      '[contenteditable="true"][role="textbox"]',
      '[contenteditable="true"]',
    ];

    for (const selector of candidates) {
      const nodes = document.querySelectorAll(selector);
      for (const node of nodes) {
        if (isVisible(node)) return node;
      }
    }

    if (lastKnownChatInput && lastKnownChatInput.isConnected && isVisible(lastKnownChatInput)) {
      return lastKnownChatInput;
    }

    const textareas = document.querySelectorAll('textarea');
    for (const node of textareas) {
      if (isVisible(node)) return node;
    }

    return null;
  }

  function findSendButton(inputEl) {
    const custom = settings.customSelectors?.sendButton?.trim();
    if (custom) {
      const el = document.querySelector(custom);
      if (el && isVisible(el)) return el;
    }

    const scope = inputEl?.closest('form') || inputEl?.parentElement?.parentElement || document;
    const candidates = [
      'button[type="submit"]',
      'button[aria-label*="send" i]',
      'button[data-testid*="send" i]',
    ];

    for (const selector of candidates) {
      const nodes = scope.querySelectorAll(selector);
      for (const btn of nodes) {
        if (isVisible(btn) && !btn.disabled) return btn;
      }
    }

    return null;
  }

  function findObserveRoot() {
    const custom = settings.customSelectors?.chatContainer?.trim();
    if (custom) {
      const el = document.querySelector(custom);
      if (el) return el;
      console.warn(LOG_PREFIX, 'Custom chat container selector not found:', custom, '— falling back to document.body');
    }
    // Always observe document.body by default so we never accidentally latch onto
    // a tiny unrelated element matching [class*="chat" i].
    return document.body;
  }

  function setNativeValue(el, text) {
    const isContentEditable =
      el.isContentEditable || el.getAttribute('contenteditable') === 'true';

    el.focus();

    if (isContentEditable) {
      const sel = window.getSelection();
      const range = document.createRange();
      range.selectNodeContents(el);
      sel.removeAllRanges();
      sel.addRange(range);
      document.execCommand('insertText', false, text);
      el.dispatchEvent(new InputEvent('input', { bubbles: true, data: text, inputType: 'insertText' }));
      return;
    }

    const proto =
      el instanceof HTMLTextAreaElement
        ? HTMLTextAreaElement.prototype
        : HTMLInputElement.prototype;
    const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;

    if (setter) {
      setter.call(el, text);
    } else {
      el.value = text;
    }

    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  }

  function getInputText(el) {
    if (!el) return '';
    if (el.isContentEditable || el.getAttribute('contenteditable') === 'true') {
      return (el.innerText || el.textContent || '').trim();
    }
    return (el.value || '').trim();
  }

  function dispatchEnterKey(el) {
    const eventInit = {
      key: 'Enter',
      code: 'Enter',
      keyCode: 13,
      which: 13,
      bubbles: true,
      cancelable: true,
      view: window,
    };
    el.focus();
    el.dispatchEvent(new KeyboardEvent('keydown', eventInit));
    el.dispatchEvent(new KeyboardEvent('keypress', eventInit));
    el.dispatchEvent(new KeyboardEvent('keyup', eventInit));
  }

  function sendChatMessage(text) {
    const input = findChatInput();
    if (!input) {
      console.warn(LOG_PREFIX, 'Could not find Whatnot chat input box for reply:', text);
      return false;
    }

    console.log(LOG_PREFIX, 'Populating & sending reply:', text);
    recentReplies.set(text.trim().toLowerCase(), Date.now());
    setNativeValue(input, text);

    const expected = text.trim();

    // Give React time to commit the new input value and enable submit controls
    setTimeout(() => {
      const form = input.closest('form');
      const sendBtn = findSendButton(input);

      if (sendBtn && !sendBtn.disabled) {
        console.log(LOG_PREFIX, 'Clicking send button:', sendBtn);
        sendBtn.click();
      } else {
        console.log(LOG_PREFIX, 'Dispatching Enter key on input');
        dispatchEnterKey(input);
      }

      // Verify the message actually sent; if the text is still in the box, try fallbacks
      setTimeout(() => {
        if (getInputText(input) !== expected) {
          console.log(LOG_PREFIX, 'Reply submitted successfully.');
          return;
        }

        if (sendBtn && !sendBtn.disabled) {
          console.log(LOG_PREFIX, 'Text still present after button click; trying Enter key.');
          dispatchEnterKey(input);
        } else if (form && typeof form.requestSubmit === 'function') {
          console.log(LOG_PREFIX, 'Text still present after Enter key; trying form.requestSubmit().');
          try {
            form.requestSubmit();
          } catch (err) {
            console.warn(LOG_PREFIX, 'form.requestSubmit() failed:', err);
          }
        } else {
          // Last-resort: look for a visible button right beside the input (e.g. icon-only send button)
          const container = input.parentElement?.parentElement;
          const nearbyButtons = container
            ? [...container.querySelectorAll('button')].filter((b) => isVisible(b) && !b.disabled)
            : [];
          if (nearbyButtons.length > 0) {
            const lastBtn = nearbyButtons[nearbyButtons.length - 1];
            console.log(LOG_PREFIX, 'Trying nearby button fallback:', lastBtn);
            lastBtn.click();
          } else {
            console.warn(LOG_PREFIX, 'Could not auto-submit reply — text stayed in input. Consider setting a custom Send Button selector in the popup.');
          }
        }
      }, 150);
    }, 80);

    return true;
  }

  function pruneMaps() {
    const now = Date.now();
    for (const [k, ts] of recentCommands.entries()) {
      if (now - ts > DEDUPE_WINDOW_MS) recentCommands.delete(k);
    }
    for (const [k, ts] of recentReplies.entries()) {
      if (now - ts > SELF_REPLY_TTL_MS) recentReplies.delete(k);
    }
  }

  function matchCommandText(raw) {
    if (!raw) return null;
    const trimmed = raw.trim();
    if (COMMAND_RE.test(trimmed)) return trimmed;

    const userMatch = trimmed.match(USERNAME_PREFIX_RE);
    if (userMatch && COMMAND_RE.test(userMatch[1])) {
      return userMatch[1].trim();
    }
    return null;
  }

  function wasAlreadySeen(node, normalizedCmd) {
    return seenNodeCommands.get(node) === normalizedCmd;
  }

  function markSeen(node, normalizedCmd) {
    if (node) seenNodeCommands.set(node, normalizedCmd);
  }

  function extractCommandFromElement(el) {
    if (!el || !(el instanceof HTMLElement)) return null;

    // Ignore inputs, forms, and our own scripts/styles
    if (el.closest('form, input, textarea, [contenteditable="true"], script, style')) {
      return null;
    }

    const customTextSel = settings.customSelectors?.messageText?.trim();
    if (customTextSel) {
      const target = el.matches(customTextSel) ? el : el.querySelector(customTextSel);
      if (target) {
        const cmd = matchCommandText(target.innerText || target.textContent || '');
        if (cmd) {
          const norm = cmd.toLowerCase();
          if (wasAlreadySeen(target, norm)) return null;
          markSeen(el, norm);
          markSeen(target, norm);
          return cmd;
        }
      }
      return null;
    }

    const fullText = el.textContent || '';
    if (!/\/mtg\s+/i.test(fullText) || fullText.length > 500) {
      return null;
    }

    // 1. Check leaf text nodes inside this element
    const walker = document.createTreeWalker(el, NodeFilter.SHOW_TEXT);
    let textNode;
    while ((textNode = walker.nextNode())) {
      const cmd = matchCommandText(textNode.nodeValue || '');
      if (cmd) {
        const norm = cmd.toLowerCase();
        const parent = textNode.parentElement || el;
        if (wasAlreadySeen(parent, norm) || wasAlreadySeen(el, norm)) return null;
        markSeen(el, norm);
        markSeen(parent, norm);
        return cmd;
      }
    }

    // 2. Fallback: check individual lines of innerText (e.g. "username: /mtg otc 23")
    const lines = (el.innerText || fullText).split(/\r?\n/);
    for (const line of lines) {
      const cmd = matchCommandText(line);
      if (cmd) {
        const norm = cmd.toLowerCase();
        if (wasAlreadySeen(el, norm)) return null;
        markSeen(el, norm);
        return cmd;
      }
    }

    return null;
  }

  async function handlePotentialCommand(commandText) {
    if (!isReady) {
      console.log(LOG_PREFIX, 'Ignoring command during warmup:', commandText);
      return;
    }
    if (!settings.enabled) {
      console.log(LOG_PREFIX, 'Ignoring command (extension disabled):', commandText);
      return;
    }

    pruneMaps();
    const normalized = commandText.trim().toLowerCase();

    if (recentReplies.has(normalized)) return;

    const now = Date.now();
    const lastCmdAt = recentCommands.get(normalized) || 0;
    if (now - lastCmdAt < DEDUPE_WINDOW_MS) {
      console.log(LOG_PREFIX, 'Ignoring duplicate command within window:', commandText);
      return;
    }

    const cooldown = Math.max(500, Number(settings.cooldownMs) || 3000);
    if (now - lastReplyAt < cooldown) {
      console.log(LOG_PREFIX, 'Ignoring command due to cooldown:', commandText);
      return;
    }

    console.log(LOG_PREFIX, 'Detected command:', commandText);
    recentCommands.set(normalized, now);

    try {
      const response = await chrome.runtime.sendMessage({
        type: 'LOOKUP_COMMAND',
        messageText: commandText,
      });

      if (!response || response.ignored) {
        return;
      }
      if (!response.reply) {
        console.warn(LOG_PREFIX, 'Lookup returned no reply:', response.error);
        return;
      }

      if (!settings.enabled) return;
      const sendNow = Date.now();
      if (sendNow - lastReplyAt < cooldown) {
        console.log(LOG_PREFIX, 'Skipping send due to cooldown after lookup');
        return;
      }

      const sent = sendChatMessage(response.reply);
      if (sent) {
        lastReplyAt = sendNow;
      }
    } catch (err) {
      console.warn(LOG_PREFIX, 'Lookup error:', err);
    }
  }

  function processAddedNode(node) {
    if (node.nodeType === Node.TEXT_NODE) {
      const parent = node.parentElement;
      if (!parent || parent.closest('form, input, textarea, [contenteditable="true"], script, style')) {
        return;
      }
      const cmd = matchCommandText(node.nodeValue || '');
      if (cmd) {
        const norm = cmd.toLowerCase();
        if (wasAlreadySeen(parent, norm)) return;
        markSeen(parent, norm);
        handlePotentialCommand(cmd);
      }
      return;
    }

    if (!(node instanceof HTMLElement)) return;

    const customItemSel = settings.customSelectors?.messageItem?.trim();
    if (customItemSel) {
      if (node.matches(customItemSel)) {
        const cmd = extractCommandFromElement(node);
        if (cmd) handlePotentialCommand(cmd);
        return;
      }
      const items = node.querySelectorAll(customItemSel);
      for (const item of items) {
        const cmd = extractCommandFromElement(item);
        if (cmd) handlePotentialCommand(cmd);
      }
      return;
    }

    const cmd = extractCommandFromElement(node);
    if (cmd) {
      handlePotentialCommand(cmd);
    }
  }

  function seedExistingMessages(root) {
    if (!root) return;
    const all = root.querySelectorAll('*');
    for (const el of all) {
      if (el.textContent && el.textContent.length <= 500 && /\/mtg\s+/i.test(el.textContent)) {
        const cmd = extractCommandFromElement(el);
        if (cmd) markSeen(el, cmd.toLowerCase());
      }
    }
  }

  function reattachObserver() {
    if (observer) {
      observer.disconnect();
      observer = null;
    }

    const root = findObserveRoot();
    if (!root) return;

    observedRoot = root;
    isReady = false;
    seedExistingMessages(root);

    observer = new MutationObserver((mutations) => {
      for (const mutation of mutations) {
        if (mutation.type === 'characterData') {
          processAddedNode(mutation.target);
        } else {
          for (const node of mutation.addedNodes) {
            processAddedNode(node);
          }
        }
      }
    });

    observer.observe(root, { childList: true, subtree: true, characterData: true });
    console.log(LOG_PREFIX, 'Observing', root === document.body ? 'document.body' : root);

    setTimeout(() => {
      isReady = true;
    }, 300);
  }

  // Re-seed on Whatnot SPA route changes
  setInterval(() => {
    if (location.href !== lastUrl) {
      lastUrl = location.href;
      console.log(LOG_PREFIX, 'URL changed, reattaching:', lastUrl);
      reattachObserver();
    }
  }, 1500);

  loadSettings();
})();
