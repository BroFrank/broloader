# Logo source

`b2.png` is the single source for the extension icons
(`icons/16.png`, `icons/32.png`, `icons/48.png`, `icons/128.png`).

- **Format:** PNG, 512×512, RGBA (transparent background), non-interlaced.
- **Author:** mikhail chubakov.
- **License:** personal project, not for redistribution (see the repository
  `README.md`).

## Regenerating icons

Replace `b2.png` with a new 512×512 PNG (keep the transparent background,
lowercase name, no spaces), then run:

```bash
npm run icons
```

`tools/make-icons.mjs` resizes this source into `icons/{16,32,48,128}.png`.
The icons are build-time artifacts only — nothing here is bundled into the
extension at runtime beyond the resized PNGs copied by `build.mjs`.