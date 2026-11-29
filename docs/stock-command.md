# /chart: price charts

`/chart symbol:AAPL` draws a price chart as a PNG. `symbol` takes a ticker (`AAPL`, `^GSPC`), a
company name (`apple`), a coin (`bitcoin`, `btc`, `ETH-USD`) or a currency pair (`EUR/USD`, `usdjpy`).

It ships **off** (migration 0109). A server turns it on from Commands, as with `/topic`.

## Options

| Option     | Values                                                                               |
| ---------- | ------------------------------------------------------------------------------------ |
| `compare`  | up to 3 more symbols, drawn together as percent change (`MSFT, bitcoin, EUR/USD`)    |
| `currency` | convert prices to this currency (`EUR`, `GBP`, `JPY`, any ISO code)                  |
| `period`   | 1 day, 5 days, 1 month (default), 3 months, 6 months, YTD, 1 year, 5 years, all time |
| `style`    | area (default), line, candles                                                        |
| `volume`   | show trading volume under the chart                                                  |
| `theme`    | dark (default), light                                                                |

A server can change the defaults on its Stock charts page (Settings → Stock charts).

## Crypto, currencies and comparisons

- **Coins.** `btc` picks `BTC-USD` over look-alike funds; a name such as `bitcoin` uses Yahoo's
  first result.
- **Currency pairs.** `EUR/USD`, `eur usd`, `eurusd` and `eur-usd` all read as `EURUSD=X`. Only real
  ISO 4217 codes count, so `BTC-USD` still goes to search.
- **`currency`.** Converts every price into that currency with Yahoo's `<FROM><TO>=X` rate over the
  same period; each point uses the latest rate at or before it. Prices Yahoo quotes in pence (`GBp`,
  `GBX`, `ZAc`, `ILA`) are scaled to the major unit first.
- **`compare`.** One line per symbol as percent change from the start of the window where all of
  them have data (so intraday stocks and 24/7 crypto are measured over the same hours; if they
  barely overlap, the whole span is used). If the symbols are priced in different currencies and
  none was asked for, all convert to the first symbol's currency, since percent changes in
  different currencies would not compare. Colors are the Okabe-Ito set, readable with common color
  blindness. Style and volume buttons are hidden on a comparison.
- A button's id holds up to four symbols in 36 characters; extras that do not fit are dropped.

## Buttons

The reply has buttons for each period, the style (cycles), volume, theme and Refresh. A click
redraws the same message. Only the person who ran the command can click; anyone else gets a private
note. The chart's settings live in each button's `custom_id`
(`stk|symbols|period|style|theme|volume|currency|user|key`, `stock-state.ts`), so nothing is stored.

## Server look

By default every chart picks up the server's look. Sources, strongest first:

1. The owner's accent color (Stock charts page).
2. The owner's style hint, a few words such as "ocean" or "neon".
3. The main color of the server icon. Read once per icon by drawing it small with resvg; the result
   is stored in `stock_settings` with the icon hash, so a new icon is read again and nothing else is.
4. A theme word in the server description, only when it points one way. No match, or a tie between
   themes, changes nothing.

The color tints the background, panel and grid, colors the symbol, adds a thin top bar, and the
icon and server name appear in the footer. Rising and falling stay green and red (they mean
something) unless the owner sets them. Text and colors are lightened or darkened when they would
not read on the background (`ensureContrast`, tested as a property). The owner can turn automatic
looks off, or hide the badge; their own colors still apply.

## How it works

- `stock-chart-core.ts`: Yahoo response to points, scales, and the scene, built with
  [svjeez](https://github.com/saiashirwad/svjeez) (static, no animation).
- `stock-branding.ts`: pure color logic. `stock-branding-io.ts`: gathers settings, guild metadata
  and the icon.
- `stock-command.ts`: resolves the name, fetches, draws, rasterizes with resvg (`svg-to-png.ts`) and
  edits the deferred reply with the PNG and buttons.
- Data comes from Yahoo Finance's public chart and search endpoints through `safeFetch`. They are
  unofficial: no key, no promise they stay as they are. The chart says "may be delayed. Not
  financial advice."

## Credit

Every chart carries "Made with svjeez.texoport.in" in its footer line, and so does the Discord
embed's footer (`CREDIT` in `stock-chart-core.ts`). Keep it when changing the footer.

## Not done

Alerts, a watchlist, correlation or ratio charts, intraday for exchanges Yahoo does not cover, a cache
for repeated requests (each chart is two Yahoo calls and one render).
