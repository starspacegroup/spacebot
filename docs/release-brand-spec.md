# Release Rooms: server branding and scenes (spec v1)

This is the contract between three things: the editor (admin page), the server API, and the
recorder agent's video renderer. Change it here first.

A server has ONE brand. It is a JSON document (`BrandSpec`) plus a library of uploaded images
(assets). The agent downloads both when it renders, stores them in the session folder, and
renders offline from those files.

## BrandSpec

```yaml
version: 1
brand:
    name: 'Server name' # max 60 chars. Stored empty by default; the editor fills in the Discord server name.
    accent: '#4ECDC4' # #RRGGBB. Rings, name tags, title underline.
    background: '#0D0F14'
    panel: '#161A23' # speaker tile fill and caption box
    text: '#F2F4F8'
    font: sans # sans | serif | mono | rounded | condensed
    palette: [] # 0 to 9 speaker colours (#RRGGBB). Empty means the default palette.
    logo: null # asset id, or null
    background_image: null # asset id, or null. Fills the picture behind the tiles.
    background_dim: 0.5 # 0 to 0.9. How much the background image is darkened.
scenes:
    intro:
        seconds: 3 # 1 to 10
        layers: [Layer, ...]
    main:
        layers: [Layer, ...] # drawn above the speaker tiles, below the captions
    outro:
        seconds: 3 # 1 to 10
        layers: [Layer, ...]
```

Numbers are clamped and rounded to 2 decimals, colours must be `#RRGGBB` (stored upper case; anything
else takes the default), an id is 1 to 40 of `A-Z a-z 0-9 _ -`, and a layer whose id is missing,
invalid or repeated gets a fresh `l_<n>` one. A layer with an unknown `type` is dropped, and a layer
carries only the fields of its own type. `normalizeBrand` in `src/lib/releases/brand.ts` does all of
this, never throws, and gives the same result when run again.

Limits: at most 12 layers per scene, at most 40 characters in an id, text at most 200 characters.
Unknown keys are dropped on save. A missing scene or brand key takes its default (below), so an
empty `{}` is a valid, default-looking brand.

## Layer

All positions are PERCENT of the picture (0 to 100), measured from the top left. `x`,`y` is the
top left corner of the layer, `w`,`h` its size. Every layer also carries an optional `portrait`
rectangle `{x,y,w,h}` used instead of `x,y,w,h` when the video is 9:16. When it is null the
landscape rectangle is used for both.

```yaml
id: 'l_ab12' # unique within a scene
type: image | text | box
x: 4
y: 4
w: 12
h: 12
portrait: null # or { x, y, w, h }
opacity: 1 # 0 to 1
# type image
asset: 'a_1234' # asset id, or null; a layer with a missing or null asset draws nothing
fit: contain # contain | cover
radius: 0 # 0 to 50, percent of the shorter side; rounds corners (50 on a square makes a circle)
# type text
text: '{title}' # tokens: {title} {date} {brand}
size: 7 # percent of the picture HEIGHT, 1 to 30. This is the font size.
color: '#F2F4F8'
weight: bold # normal | bold
align: center # left | center | right
# type box
fill: '#161A23'
radius: 8
```

Text is drawn inside its rectangle, wrapped to the rectangle width, vertically centred, clipped
to the rectangle. Boxes and images have `radius`; text ignores it.

## Defaults (must reproduce today's look when the brand is empty)

- `brand`: accent `#4ECDC4`, background `#0D0F14`, panel `#161A23`, text `#F2F4F8`, font `sans`,
  empty palette, no logo, no background image, dim 0.5.
- `intro`: 3 s, layers: a text layer `{title}` (x 10, y 38, w 80, h 14, size 8, bold, centred) and a
  text layer `{date}` (x 10, y 54, w 80, h 8, size 4, centred, colour `#8A93A6`).
- `main`: no layers.
- `outro`: 3 s, one text layer `Recorded with SpaceBot` (x 10, y 44, w 80, h 12, size 6, centred).

## Assets

- Types: PNG, JPEG, WebP. No SVG, no GIF.
- Size: at most 1 MB per file, at most 4096 px on either side, at most 20 per server.
- The type is decided from the first bytes (PNG, JPEG, WebP; an animated WebP is refused), and the width
  and height are read from the file header. Whatever type the upload claimed is ignored for storage,
  but a claim of any other type (an SVG, say) is refused. The base64 text is length-checked before it is decoded.
- Stored in D1 (`release_assets`, base64) because the app has no object storage binding.
- The editor shrinks big images in the browser before upload, so a normal photo works.

## Server API

Admin (session cookie, same guild-admin check as the other release pages):

- `GET  /admin/[serverId]/releases/brand` the editor page.
- Page form actions: `save` (JSON `spec`), `uploadAsset` (`name`, base64 `data`, optional `mime`),
  `deleteAsset` (`id`), `importIcon` (copies the Discord server icon into the library), `reset`.
  Each checks that the caller administers the server. `save` stores the normalised spec and sets any
  asset reference that is not one of this server's images to null. `deleteAsset` also nulls every
  reference to that image in the saved spec (logo, background image, image layers) in the same batch.
  `reset` removes the saved spec (the defaults apply again) and keeps the images.
- `GET /api/releases/[guildId]/assets/[assetId]` image bytes for the editor preview. Admin only.

Agent (Bearer agent token, scoped to the agent's own server):

- `GET /api/recorder/agent/sessions/[sid]/brand` returns
  `{ spec: BrandSpec, assets: [{ id, name, mime, bytes, url }] }` where `url` is the agent asset route,
  as a path on the same server (`/api/recorder/agent/assets/<id>`), not a full URL: the agent joins it
  to its own base URL, so its token is only ever sent to the server it was set up for.
  `assets` lists every image the server has, not only the ones the spec uses.
  The spec is the stored one, normalised (defaults filled in). A server that never saved a brand gets the defaults.
- `GET /api/recorder/agent/assets/[assetId]` image bytes. 404 for another server's asset, or for an id
  that does not exist. `Content-Type` is the type the bytes were sniffed as (never the upload's claim),
  with `X-Content-Type-Options: nosniff`.

## Agent

- `spacebot-recorder render <dir>` fetches the brand once (when it has a server connection and the
  session has an id), writes `<dir>/brand/brand.json` and `<dir>/brand/assets/<id>.<ext>`, then
  renders from those files. With no connection it uses `<dir>/brand/` if present, else the defaults.
- `render --brand <file-or-dir>` renders from a local brand (a `brand.json` plus an `assets/` folder
  next to it) and skips the server. This is how owners test a look.
- The brand maps onto the existing template: colours, font, palette, intro/outro seconds. Scene
  layers are drawn by the renderer on top of that. A template file the owner wrote still wins over
  the server brand for the keys it sets (explicit local choice beats the server default).
- Layer order, back to front: background colour, background image (dimmed), tiles, avatars, names,
  `main` layers, speaking rings and waveforms, caption bubbles.
- Intro and outro cards: background, then `intro`/`outro` layers.

## Editor behaviour (what "intuitive" means here)

- One canvas showing the chosen scene (Intro, Main, Outro) at 16:9 or 9:16.
- Click a layer to select it; drag to move; drag a corner handle to resize; arrow keys nudge by 1%
  (10% with Shift); Delete removes; Ctrl+Z / Ctrl+Shift+Z undo and redo.
- Snaps to the centre lines, the thirds and a 4% margin, with visible guides.
- "Add": Text, Image (from the library or by uploading or dropping a file), Box. The library lists
  uploaded assets plus a "Server icon" shortcut that imports the Discord server icon.
- Inspector for the selected layer: text, size, colour, weight, align, opacity, fit, radius, and
  "Different position for 9:16" which sets `portrait`.
- Layer list with up/down order buttons, hide-free (no hidden state), duplicate, delete.
- Brand panel: name, colours, font, logo, background image and dim, speaker palette.
- The Main scene preview shows three sample speaker tiles so the owner can see what they cover.
- Save, Reset to default, and an unsaved-changes warning.
