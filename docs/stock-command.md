# /stock: price charts

`/stock symbol:AAPL` draws a price chart as a PNG. `symbol` takes a ticker (`AAPL`, `BTC-USD`,
`^GSPC`) or a company name (`apple`).

It ships **off** (migration 0109). A server turns it on from Commands, as with `/topic`.

## Options

| Option   | Values                                                                               |
| -------- | ------------------------------------------------------------------------------------ |
| `period` | 1 day, 5 days, 1 month (default), 3 months, 6 months, YTD, 1 year, 5 years, all time |
| `style`  | area (default), line, candles                                                        |
| `volume` | show trading volume under the chart                                                  |
| `theme`  | dark (default), light                                                                |

A server can change the defaults on its Stock charts page (Settings → Stock charts).

## Buttons

The reply has buttons for each period, the style (cycles), volume, theme and Refresh. A click
redraws the same message. Only the person who ran the command can click; anyone else gets a private
note. The chart's settings live in each button's `custom_id`
(`stk|symbol|period|style|theme|volume|user|key`, `stock-state.ts`), so nothing is stored.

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

## Not done

Comparing two symbols, alerts, a watchlist, intraday for exchanges Yahoo does not cover, a cache
for repeated requests (each chart is two Yahoo calls and one render).
