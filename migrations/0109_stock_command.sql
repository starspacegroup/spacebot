-- /chart: a price chart for a ticker or company name, with buttons for period, style, volume and
-- theme. A built-in handled by the interactions route (src/lib/server/stock-command.ts), OFF until
-- a server turns it on from Commands (enabled = 0, the same way /topic ships; a
-- built_in_command_overrides row turns it on). No tables: the chart's settings ride in the buttons.
INSERT OR IGNORE INTO commands (
    guild_id, name, description, enabled, is_built_in,
    options, ephemeral, defer,
    action_type, action_config,
    response_type, response_content, response_embed,
    created_by
) VALUES (
    '__built_in__', 'chart', 'Draw a price chart for a stock, coin, currency or index, or compare several', 0, 1,
    '[{"name":"symbol","description":"A ticker (AAPL), company name (Apple), coin (bitcoin) or currency pair (EUR/USD)","type":3,"required":true,"max_length":60},{"name":"compare","description":"Up to 3 more to compare as percent change (MSFT, bitcoin, EUR/USD)","type":3,"required":false,"max_length":80},{"name":"currency","description":"Show prices in this currency (EUR, GBP, JPY, ...)","type":3,"required":false,"min_length":3,"max_length":3},{"name":"period","description":"How far back (1 month if blank)","type":3,"required":false,"choices":[{"name":"1 day","value":"1d"},{"name":"5 days","value":"5d"},{"name":"1 month","value":"1mo"},{"name":"3 months","value":"3mo"},{"name":"6 months","value":"6mo"},{"name":"Year to date","value":"ytd"},{"name":"1 year","value":"1y"},{"name":"5 years","value":"5y"},{"name":"All time","value":"max"}]},{"name":"style","description":"Chart style (area if blank)","type":3,"required":false,"choices":[{"name":"Area","value":"area"},{"name":"Line","value":"line"},{"name":"Candles","value":"candles"}]},{"name":"volume","description":"Show trading volume under the chart","type":5,"required":false},{"name":"theme","description":"Dark or light (dark if blank)","type":3,"required":false,"choices":[{"name":"Dark","value":"dark"},{"name":"Light","value":"light"}]}]',
    0, 0,
    'NONE', '{}',
    'action_only', NULL, NULL,
    'system'
);
