/**
 * Helpers for matching Scryfall cards/sets to TCGCSV groups/prices
 * and formatting chat-friendly responses.
 */

export function normalizeText(str) {
  if (!str) return '';
  return String(str)
    .toLowerCase()
    .replace(/&/g, 'and')
    .replace(/[^a-z0-9]+/g, ' ')
    .trim();
}

/**
 * Match a Scryfall card's set metadata to a TCGCSV MTG group.
 *
 * @param {Array<{ groupId: number, name: string, abbreviation?: string }>} groups
 * @param {{ set: string, set_name?: string }} scryfallCard
 */
export function findTcgcsvGroup(groups, scryfallCard) {
  if (!Array.isArray(groups) || !scryfallCard) return null;

  const targetCode = (scryfallCard.set || '').toLowerCase();
  const targetName = normalizeText(scryfallCard.set_name || '');

  // 1. Exact abbreviation match (case-insensitive)
  if (targetCode) {
    const abbrevMatches = groups.filter(
      (g) => typeof g.abbreviation === 'string' && g.abbreviation.toLowerCase() === targetCode
    );
    if (abbrevMatches.length === 1) return abbrevMatches[0];
    if (abbrevMatches.length > 1 && targetName) {
      const exactName = abbrevMatches.find((g) => normalizeText(g.name) === targetName);
      if (exactName) return exactName;
      return abbrevMatches[0];
    }
  }

  // 2. Exact normalized set name match
  if (targetName) {
    const exactNameMatch = groups.find((g) => normalizeText(g.name) === targetName);
    if (exactNameMatch) return exactNameMatch;
  }

  // 3. Fallback: substring match on normalized set name
  if (targetName.length >= 4) {
    const candidates = groups
      .map((g) => ({ group: g, norm: normalizeText(g.name) }))
      .filter(({ norm }) => norm && (norm.includes(targetName) || targetName.includes(norm)))
      .sort((a, b) => Math.abs(a.norm.length - targetName.length) - Math.abs(b.norm.length - targetName.length));

    if (candidates.length > 0) return candidates[0].group;
  }

  return null;
}

/**
 * Extract Normal (Non-Foil) and Foil low prices for a TCGPlayer productId.
 *
 * @param {Array<{ productId: number, subTypeName: string, lowPrice: number | null }>} priceRows
 * @param {number} productId
 * @returns {{ nonFoil: number | null, foil: number | null }}
 */
export function extractLowPrices(priceRows, productId) {
  let nonFoil = null;
  let foil = null;

  if (!Array.isArray(priceRows) || !productId) {
    return { nonFoil, foil };
  }

  for (const row of priceRows) {
    if (row.productId !== productId) continue;
    const subType = (row.subTypeName || '').toLowerCase();
    const price = typeof row.lowPrice === 'number' && Number.isFinite(row.lowPrice) ? row.lowPrice : null;

    if (subType === 'normal') {
      nonFoil = price;
    } else if (subType === 'foil') {
      foil = price;
    }
  }

  return { nonFoil, foil };
}

export function formatUsd(value) {
  if (typeof value === 'number' && Number.isFinite(value)) {
    return `$${value.toFixed(2)}`;
  }
  return 'N/A';
}

export function formatPriceReply({ name, set, number, nonFoil, foil }) {
  const code = String(set || '').toUpperCase();
  return `${name} (${code} ${number}) — Non-Foil: ${formatUsd(nonFoil)} | Foil: ${formatUsd(foil)}`;
}

/**
 * Format matching printings for a card name lookup while respecting chat length limits.
 *
 * @param {string} cardName
 * @param {Array<{ set: string, collector_number: string }>} printings
 * @param {{ maxChars?: number, maxPrintings?: number }} options
 */
export function formatPrintingsReply(cardName, printings, options = {}) {
  const maxChars = options.maxChars ?? 240;
  const maxPrintings = options.maxPrintings ?? 20;

  const seen = new Set();
  const uniqueTokens = [];

  for (const p of printings || []) {
    if (!p?.set || !p?.collector_number) continue;
    const token = `${p.set.toUpperCase()} ${p.collector_number}`;
    if (seen.has(token)) continue;
    seen.add(token);
    uniqueTokens.push(token);
  }

  if (uniqueTokens.length === 0) {
    return `No printings found for "${cardName}".`;
  }

  const header = `${cardName}: `;
  const selected = [];
  let truncated = false;

  for (let i = 0; i < uniqueTokens.length; i++) {
    if (i >= maxPrintings) {
      truncated = true;
      break;
    }

    const token = uniqueTokens[i];
    const remainingAfter = uniqueTokens.length - (i + 1);
    const suffixReserve = remainingAfter > 0 ? ` (+${remainingAfter} more)`.length : 0;
    const candidate = header + [...selected, token].join(', ');

    if (selected.length > 0 && candidate.length + suffixReserve > maxChars) {
      truncated = true;
      break;
    }

    selected.push(token);
  }

  let output = header + selected.join(', ');
  const remaining = uniqueTokens.length - selected.length;
  if (truncated && remaining > 0) {
    output += ` (+${remaining} more)`;
  }

  return output;
}
