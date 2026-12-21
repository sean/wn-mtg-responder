/**
 * Command parser for `/mtg` Whatnot chat messages.
 *
 * Supported formats:
 *   /mtg <SET> <NUMBER>   -> { type: 'set_number', set: 'mh3', number: '123', raw: 'MH3 123' }
 *   /mtg <CARD NAME>      -> { type: 'name', name: 'Sol Ring', raw: 'Sol Ring' }
 */

const COMMAND_PREFIX_RE = /^\/mtg\s+(.+)$/i;
const SET_NUMBER_RE = /^([a-z0-9]{3,6})[\s-]+#?(\d+[a-z★†]?)$/i;

/**
 * Parse a chat message string for a `/mtg` command.
 * Returns null if the message is not a valid `/mtg` command.
 *
 * @param {string} messageText
 * @returns {{ type: 'set_number', set: string, number: string, raw: string } | { type: 'name', name: string, raw: string } | null}
 */
export function parseMtgCommand(messageText) {
  if (typeof messageText !== 'string') return null;

  const trimmed = messageText.trim();
  const match = trimmed.match(COMMAND_PREFIX_RE);
  if (!match) return null;

  const raw = match[1].trim();
  if (!raw) return null;

  const setNumMatch = raw.match(SET_NUMBER_RE);
  if (setNumMatch) {
    return {
      type: 'set_number',
      set: setNumMatch[1].toLowerCase(),
      number: setNumMatch[2].toLowerCase(),
      raw,
    };
  }

  return {
    type: 'name',
    name: raw,
    raw,
  };
}
