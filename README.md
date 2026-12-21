# Whatnot MTG Responder

A Chrome Extension (Manifest V3) for [Whatnot](https://whatnot.com) that watches live chat for `/mtg` commands and automatically responds with:

- **Set Code + Card Number** (`/mtg MH3 123`) → Card name with **Non-Foil** and **Foil** **Low** prices from TCGPlayer data via [TCGCSV](https://tcgcsv.com/).
- **Card Name** (`/mtg Sol Ring`) → Matching `SET NUMBER` printings from [Scryfall](https://scryfall.com/docs/api) (truncated cleanly for chat limits).

## How It Works

1. **Parsing**: `content.js` watches new Whatnot chat messages for `/mtg <query>` (ignoring historical messages already present when you open the stream, and enforcing cooldown + duplicate suppression).
2. **Lookup**:
   - For `/mtg <SET> <NUMBER>`, the service worker (`background.js`) resolves the card via Scryfall to get its canonical name and `tcgplayer_id`, maps the set to the TCGCSV MTG `groupId` (`categoryId = 1`), fetches the set's TCGCSV prices (cached locally for 12 hours), and returns the `lowPrice` for `Normal` and `Foil`.
   - For `/mtg <CARD NAME>`, it queries Scryfall (`unique=prints`, newest first) and returns matching `SET NUM` entries.
3. **Auto-Reply**: `content.js` injects the formatted reply into Whatnot's chat input using React-compatible value updates and submits it.

## Installation (Load Unpacked)

1. Open Chrome and navigate to `chrome://extensions`.
2. Enable **Developer mode** (top-right toggle).
3. Click **Load unpacked**.
4. Select `/Users/sean/Projects/whatnot-mtg-responder`.
5. Click the extension icon to toggle auto-responses on/off, adjust the cooldown, clear the TCGCSV cache, or run a quick test lookup.

## Example Commands

- `/mtg MH3 123` → `Card Name (MH3 123) — Non-Foil: $1.23 | Foil: $4.56`
- `/mtg neo 302` → `Card Name (NEO 302) — Non-Foil: $0.50 | Foil: $1.10`
- `/mtg Sol Ring` → `Sol Ring: TDC 106, DRC 140, FDN 577, ... (+N more)`

## Custom DOM Selectors

Whatnot updates its web UI periodically. The extension tries smart attribute/role fallbacks automatically, but if chat detection or message sending ever stops working, open the extension popup → **Custom DOM Selectors (Optional)** and paste CSS selectors for the chat container, message item, message text, chat input, and send button.
