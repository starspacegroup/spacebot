-- /stock settings, one row per server that changed something. No row means the defaults:
-- branding on (colors from the server icon or description when they say something), badge on,
-- dark theme, 1 month, area, no volume.
CREATE TABLE IF NOT EXISTS stock_settings (
    guild_id TEXT PRIMARY KEY,
    use_branding INTEGER NOT NULL DEFAULT 1,
    show_badge INTEGER NOT NULL DEFAULT 1,
    accent_color TEXT,
    bg_color TEXT,
    up_color TEXT,
    down_color TEXT,
    style_hint TEXT,
    default_period TEXT,
    default_style TEXT,
    default_theme TEXT,
    default_volume INTEGER NOT NULL DEFAULT 0,
    -- The color read from the server icon, kept with the icon hash it came from so the icon is
    -- decoded once per icon, not once per chart. icon_accent '' means "looked, found no color".
    icon_hash TEXT,
    icon_accent TEXT,
    updated_by TEXT,
    updated_at TEXT NOT NULL DEFAULT (datetime('now'))
);
