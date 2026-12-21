import { parseMtgCommand } from './src/parser.js';
import {
  findTcgcsvGroup,
  extractLowPrices,
  formatPriceReply,
  formatPrintingsReply,
} from './src/matcher.js';

const TCGCSV_GROUPS_URL = 'https://tcgcsv.com/tcgplayer/1/groups';
const TCGCSV_PRICES_URL = (groupId) => `https://tcgcsv.com/tcgplayer/1/${groupId}/prices`;
const SCRYFALL_BASE = 'https://api.scryfall.com';

const GROUPS_TTL_MS = 24 * 60 * 60 * 1000; // 24 hours
const PRICES_TTL_MS = 12 * 60 * 60 * 1000; // 12 hours (TCGCSV updates daily)
const ACTIVITY_LOG_LIMIT = 25;

export const DEFAULT_SETTINGS = {
  enabled: true,
  cooldownMs: 3000,
  maxChars: 240,
  maxPrintings: 20,
  customSelectors: {
    chatContainer: '',
    messageItem: '',
    messageText: '',
    chatInput: '',
    sendButton: '',
  },
};

// Simple per-host rate limiter (>=120ms between requests)
const hostQueue = new Map();

function rateLimitedFetch(url, options = {}) {
  const host = new URL(url).host;
  const prev = hostQueue.get(host) || Promise.resolve();

  const next = prev
    .catch(() => {})
    .then(() => new Promise((resolve) => setTimeout(resolve, 120)))
    .then(() =>
      fetch(url, {
        ...options,
        headers: {
          Accept: 'application/json',
          ...(options.headers || {}),
        },
      })
    );

  hostQueue.set(host, next);
  return next;
}

async function getSettings() {
  const data = await chrome.storage.local.get('settings');
  return {
    ...DEFAULT_SETTINGS,
    ...(data.settings || {}),
    customSelectors: {
      ...DEFAULT_SETTINGS.customSelectors,
      ...(data.settings?.customSelectors || {}),
    },
  };
}

async function saveSettings(partial) {
  const current = await getSettings();
  const updated = {
    ...current,
    ...partial,
    customSelectors: {
      ...current.customSelectors,
      ...(partial.customSelectors || {}),
    },
  };
  await chrome.storage.local.set({ settings: updated });
  return updated;
}

async function appendActivityLog(entry) {
  const data = await chrome.storage.local.get('activityLog');
  const log = Array.isArray(data.activityLog) ? data.activityLog : [];
  log.unshift({
    id: `${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
    timestamp: Date.now(),
    ...entry,
  });
  await chrome.storage.local.set({ activityLog: log.slice(0, ACTIVITY_LOG_LIMIT) });
}

async function getTcgcsvGroups() {
  const key = 'tcgcsvGroups';
  const stored = await chrome.storage.local.get(key);
  const entry = stored[key];

  if (entry && Array.isArray(entry.results) && Date.now() - entry.fetchedAt < GROUPS_TTL_MS) {
    return { groups: entry.results, fromCache: true };
  }

  const res = await rateLimitedFetch(TCGCSV_GROUPS_URL);
  if (!res.ok) {
    throw new Error(`TCGCSV groups request failed (${res.status})`);
  }
  const json = await res.json();
  if (!json.success || !Array.isArray(json.results)) {
    throw new Error('TCGCSV groups response was invalid');
  }

  // Keep only fields we need to minimize storage footprint
  const slim = json.results.map((g) => ({
    groupId: g.groupId,
    name: g.name,
    abbreviation: g.abbreviation || '',
  }));

  await chrome.storage.local.set({
    [key]: { fetchedAt: Date.now(), results: slim },
  });

  return { groups: slim, fromCache: false };
}

async function getTcgcsvPrices(groupId) {
  const key = `tcgcsvPrices:${groupId}`;
  const stored = await chrome.storage.local.get(key);
  const entry = stored[key];

  if (entry && Array.isArray(entry.results) && Date.now() - entry.fetchedAt < PRICES_TTL_MS) {
    return { prices: entry.results, fromCache: true };
  }

  const res = await rateLimitedFetch(TCGCSV_PRICES_URL(groupId));
  if (!res.ok) {
    throw new Error(`TCGCSV prices request failed (${res.status})`);
  }
  const json = await res.json();
  if (!json.success || !Array.isArray(json.results)) {
    throw new Error('TCGCSV prices response was invalid');
  }

  // Keep only fields we need
  const slim = json.results.map((row) => ({
    productId: row.productId,
    subTypeName: row.subTypeName,
    lowPrice: row.lowPrice,
  }));

  await chrome.storage.local.set({
    [key]: { fetchedAt: Date.now(), results: slim },
  });

  return { prices: slim, fromCache: false };
}

async function fetchScryfallCardBySetNumber(set, number) {
  const url = `${SCRYFALL_BASE}/cards/${encodeURIComponent(set)}/${encodeURIComponent(number)}`;
  let res = await rateLimitedFetch(url);

  // If 404 and number has leading zeros (e.g. "0123"), retry stripped
  if (res.status === 404 && /^0+\d/.test(number)) {
    const stripped = number.replace(/^0+/, '');
    res = await rateLimitedFetch(
      `${SCRYFALL_BASE}/cards/${encodeURIComponent(set)}/${encodeURIComponent(stripped)}`
    );
  }

  if (res.status === 404) {
    return null;
  }
  if (!res.ok) {
    throw new Error(`Scryfall lookup failed (${res.status})`);
  }
  return res.json();
}

async function fetchScryfallPrintingsByName(name) {
  // 1. Try exact name search first
  const exactQuery = `!"${name.replace(/"/g, '')}"`;
  const exactUrl = `${SCRYFALL_BASE}/cards/search?q=${encodeURIComponent(exactQuery)}&unique=prints&order=released&dir=desc`;
  let res = await rateLimitedFetch(exactUrl);

  if (res.ok) {
    const json = await res.json();
    if (Array.isArray(json.data) && json.data.length > 0) {
      return { exact: true, cards: json.data };
    }
  }

  // 2. Fallback to partial/fuzzy search
  const fuzzyQuery = `"${name.replace(/"/g, '')}"`;
  const fuzzyUrl = `${SCRYFALL_BASE}/cards/search?q=${encodeURIComponent(fuzzyQuery)}&unique=prints&order=released&dir=desc`;
  res = await rateLimitedFetch(fuzzyUrl);

  if (res.status === 404) {
    return { exact: false, cards: [] };
  }
  if (!res.ok) {
    throw new Error(`Scryfall search failed (${res.status})`);
  }

  const json = await res.json();
  return { exact: false, cards: Array.isArray(json.data) ? json.data : [] };
}

async function handleSetNumberLookup(command) {
  const card = await fetchScryfallCardBySetNumber(command.set, command.number);
  if (!card) {
    return {
      ok: false,
      reply: `Card not found: ${command.set.toUpperCase()} ${command.number}`,
    };
  }

  const displayName = card.name;
  const displaySet = card.set;
  const displayNum = card.collector_number;

  if (!card.tcgplayer_id) {
    return {
      ok: false,
      reply: `${displayName} (${displaySet.toUpperCase()} ${displayNum}) — No TCGPlayer ID available`,
    };
  }

  const { groups } = await getTcgcsvGroups();
  const group = findTcgcsvGroup(groups, card);
  if (!group) {
    return {
      ok: false,
      reply: `${displayName} (${displaySet.toUpperCase()} ${displayNum}) — Set not found in TCGCSV`,
    };
  }

  const { prices } = await getTcgcsvPrices(group.groupId);
  const { nonFoil, foil } = extractLowPrices(prices, card.tcgplayer_id);

  return {
    ok: true,
    reply: formatPriceReply({
      name: displayName,
      set: displaySet,
      number: displayNum,
      nonFoil,
      foil,
    }),
  };
}

async function handleNameLookup(command, settings) {
  const { exact, cards } = await fetchScryfallPrintingsByName(command.name);

  if (cards.length === 0) {
    return {
      ok: false,
      reply: `No MTG card found matching "${command.name}".`,
    };
  }

  if (exact) {
    const canonicalName = cards[0].name;
    return {
      ok: true,
      reply: formatPrintingsReply(canonicalName, cards, {
        maxChars: settings.maxChars,
        maxPrintings: settings.maxPrintings,
      }),
    };
  }

  // Fuzzy match: check if all cards share the same name
  const uniqueNames = [...new Set(cards.map((c) => c.name))];
  if (uniqueNames.length === 1) {
    return {
      ok: true,
      reply: formatPrintingsReply(uniqueNames[0], cards, {
        maxChars: settings.maxChars,
        maxPrintings: settings.maxPrintings,
      }),
    };
  }

  // Multiple distinct cards matched: list compact name + set/number pairs or distinct names
  const maxChars = settings.maxChars || 240;
  const maxNames = 8;
  const shownNames = uniqueNames.slice(0, maxNames);
  let reply = `Multiple matches for "${command.name}": ${shownNames.join(', ')}`;
  if (uniqueNames.length > maxNames) {
    reply += ` (+${uniqueNames.length - maxNames} more)`;
  }
  if (reply.length > maxChars) {
    reply = `${reply.slice(0, maxChars - 3)}...`;
  }
  return { ok: true, reply };
}

async function processCommandMessage(messageText, { skipLog = false } = {}) {
  const command = parseMtgCommand(messageText);
  if (!command) {
    return { ok: false, ignored: true };
  }

  const settings = await getSettings();
  try {
    const result =
      command.type === 'set_number'
        ? await handleSetNumberLookup(command)
        : await handleNameLookup(command, settings);

    if (!skipLog) {
      await appendActivityLog({
        query: `/mtg ${command.raw}`,
        reply: result.reply,
        ok: result.ok,
      });
    }

    return {
      ...result,
      command,
    };
  } catch (err) {
    const errorMsg = err?.message || 'Unknown lookup error';
    if (!skipLog) {
      await appendActivityLog({
        query: `/mtg ${command.raw}`,
        reply: `Error: ${errorMsg}`,
        ok: false,
      });
    }
    return {
      ok: false,
      error: errorMsg,
      reply: null,
      command,
    };
  }
}

async function getCacheStats() {
  const all = await chrome.storage.local.get(null);
  let priceSetsCached = 0;
  let groupsCachedAt = null;

  for (const [key, value] of Object.entries(all)) {
    if (key === 'tcgcsvGroups' && value?.fetchedAt) {
      groupsCachedAt = value.fetchedAt;
    } else if (key.startsWith('tcgcsvPrices:')) {
      priceSetsCached += 1;
    }
  }

  return { groupsCachedAt, priceSetsCached };
}

async function clearCache() {
  const all = await chrome.storage.local.get(null);
  const keysToRemove = Object.keys(all).filter(
    (k) => k === 'tcgcsvGroups' || k.startsWith('tcgcsvPrices:')
  );
  if (keysToRemove.length > 0) {
    await chrome.storage.local.remove(keysToRemove);
  }
  return { removedKeys: keysToRemove.length };
}

chrome.runtime.onInstalled.addListener(async () => {
  const existing = await chrome.storage.local.get('settings');
  if (!existing.settings) {
    await chrome.storage.local.set({ settings: DEFAULT_SETTINGS });
  }
});

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  (async () => {
    switch (message?.type) {
      case 'LOOKUP_COMMAND': {
        const result = await processCommandMessage(message.messageText);
        sendResponse(result);
        break;
      }
      case 'TEST_LOOKUP': {
        const result = await processCommandMessage(message.messageText, { skipLog: false });
        sendResponse(result);
        break;
      }
      case 'GET_STATE': {
        const [settings, cacheStats, logData] = await Promise.all([
          getSettings(),
          getCacheStats(),
          chrome.storage.local.get('activityLog'),
        ]);
        sendResponse({
          settings,
          cacheStats,
          activityLog: Array.isArray(logData.activityLog) ? logData.activityLog : [],
        });
        break;
      }
      case 'UPDATE_SETTINGS': {
        const settings = await saveSettings(message.settings || {});
        sendResponse({ ok: true, settings });
        break;
      }
      case 'CLEAR_CACHE': {
        const res = await clearCache();
        const cacheStats = await getCacheStats();
        sendResponse({ ok: true, ...res, cacheStats });
        break;
      }
      default:
        sendResponse({ ok: false, error: 'Unknown message type' });
    }
  })().catch((err) => {
    sendResponse({ ok: false, error: err?.message || 'Internal error' });
  });

  return true; // keep message channel open for async response
});
