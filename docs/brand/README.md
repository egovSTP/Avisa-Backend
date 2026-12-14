# Avisa: logos and icons

Built from the visual identity canvas ("Avisa · identidade" artboard). The bell
in a navy tile is the symbol. The orange dot is a notification: it replaces the
dot of the "i" in the wordmark. The wordmark is Inter Display ExtraBold, turned
into outlines, so the SVGs need no font installed.

| Colour        | Hex       | Use                                 |
| ------------- | --------- | ----------------------------------- |
| Azul Estado   | `#0B2559` | symbol, wordmark, headings, buttons |
| Laranja aviso | `#F96302` | the dot only (unread, new)          |
| Laranja texto | `#C2410C` | orange for text (passes contrast)   |
| Névoa         | `#F4F6FB` | backgrounds                         |
| Tinta         | `#0F172A` | text, one-colour version            |

## Files

`svg/` (master artwork; prefer these):

| File                                      | Use                                                           |
| ----------------------------------------- | ------------------------------------------------------------- |
| `avisa-logo.svg`                          | main logo, light backgrounds                                  |
| `avisa-logo-inverse.svg`                  | dark or navy backgrounds                                      |
| `avisa-logo-mono.svg` / `-mono-white.svg` | one colour (stamp, fax, engraving); plain "i"                 |
| `avisa-wordmark*.svg`                     | wordmark without the symbol                                   |
| `avisa-symbol*.svg`                       | symbol alone, rounded tile                                    |
| `favicon.svg`                             | browser tab (simplified bell, no clapper)                     |
| `avisa-bell-16.svg`                       | below 24 px: only the bell, no tile                           |
| `app-icon-square.svg`                     | full-bleed square for platforms that apply their own mask     |
| `app-icon-maskable.svg`                   | Android/PWA maskable icon (artwork scaled into the safe zone) |

`png/`: `favicon-16/32/48`, `apple-touch-icon` (180), `icon-192`, `icon-512`,
`icon-maskable-512`, `app-store-1024`, `avisa-symbol-256` (+ inverse), and each
logo variant at 48, 96 and 192 px high (`-h96` = 48 px in an email at 2x).
`favicon.ico` holds 16, 32 and 48.

## Rules

- Clear space: the height of the "a" on every side.
- Minimum size: 24 px high on screen, 8 mm on paper. Smaller: use the bell alone.
- Orange is for the dot only. Don't recolour, stretch or add effects.
- Credit line, when needed: "Serviço de notificações do Governo · desenvolvido pelo INIC".

## Web (Avisa-Frontend)

```html
<link rel="icon" href="/favicon.ico" sizes="48x48" />
<link rel="icon" href="/favicon.svg" type="image/svg+xml" />
<link rel="apple-touch-icon" href="/apple-touch-icon.png" />
```

```json
"icons": [
  { "src": "/icon-192.png", "sizes": "192x192", "type": "image/png" },
  { "src": "/icon-512.png", "sizes": "512x512", "type": "image/png" },
  { "src": "/icon-maskable-512.png", "sizes": "512x512", "type": "image/png", "purpose": "maskable" }
]
```

In email, use the PNGs (many email clients don't show SVG), from a URL Avisa
serves itself, with `alt="Avisa"`.

## Regenerating

`tools/gen.py` writes the SVGs and `tools/render.js` renders the PNGs and the
ICO. You need `InterDisplay-ExtraBold.ttf` from the Inter 4.1 release
(rsms/inter), `pip install uharfbuzz fonttools`, and
`npm i @resvg/resvg-js png-to-ico` in some folder:

```sh
py gen.py path/to/InterDisplay-ExtraBold.ttf out
node render.js path/to/folder-with-node_modules out
```
