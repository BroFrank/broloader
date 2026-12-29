# YouTube Content Controls

> **Status:** current (phase 16, T17.1, 2026-12-29; limits T15.2, alignment T16.1).
> Code: `src/sites/youtube/content/` (`injector.js`, `controls.js`, `portal.js`,
> `style.css`). The condensed Russian version is `AGENTS.md` §6–§7; the code is
> the source of truth.

Two combobox pills (video and audio) are injected into the YouTube watch-page
action row. Picking an option starts the download immediately; the pill then
shows progress, then «Done», then back to idle with the remembered quality.
The UI never decides what to download — the list comes from the background
(`GET_FORMATS`, `src/sites/youtube/background/picker.js`); the content code
only renders it.

## 1. Anatomy and injection

```
ytd-menu-renderer (anchor, overflow: hidden auto)
└── #top-level-buttons-computed   (like/dislike, share — YouTube's own)
#broloader-actions                div, our block, first child (order: -1)
├── [data-broloader="video"]      button.broloader-trigger (role=combobox)
│   ├── svg (20×20) · span.broloader-meta · progress bar · svg chevron (16×16)
└── [data-broloader="audio"]      the same shape
```

- The block is created by the injector (`createContainer`) with inline
  `margin-right: 8px; order: -1; flex: 0 0 auto; width: fit-content;`
  (first child, left of the like buttons, never stretched). `display: flex;
  gap: 8px; align-items: center; align-self: flex-start` live in `style.css`
  so the `hidden` mode can hide it; `flex-start` prevents the block from
  stretching to the 48 px action-row cross size (the like buttons keep an
  8 px `margin-bottom`) and keeps the pills on the same top edge.
- The anchor search only accepts **visible** candidates: `#top-level-buttons-
  computed` inside `ytd-watch-metadata`, with fallbacks `#actions-inner` and
  `#actions`. On the home page and channels `ytd-watch-metadata` exists as a
  hidden template (height 0) — mounting into it left the controls invisible.
- Injection is idempotent: an existing `#broloader-actions` in the same anchor
  is reused (`mountControls` early return); the block is removed only on
  `yt-navigate-start`/`pagehide`. A `MutationObserver` on the body, a `Resize-
  Observer` on the anchor and the like buttons, SPA events and a bounded
  polling (with `ui.anchor_missing` / `ui.retry_exhausted` sentinels) re-check
  the anchor; a block sitting in a fallback anchor is moved to the primary one
  (`action: 'moved'`).
- All listeners and the portal are torn down on navigation and `pagehide`
  (`cleanupInjector`, `tornDown` flag prevents delayed passes from remounting).

## 2. Pill height — measured, not hardcoded

`syncPillHeight(block, anchor)` (`controls.js`) reads the height of the first
visible `button` / `yt-button-shape` / `a` inside `#top-level-buttons-computed`,
rounds to 0.5 px, clamps to 28–48 px (default 36) and writes
`--broloader-pill-height` onto the block. `style.css` uses it for the pill
`height` and `border-radius` (`calc(var(--broloader-pill-height, 36px) / 2)`),
so the pills match the action buttons of the current YouTube UI (40 px at the
time of writing, was 36). It is called from `recalculateModeForBlock()` and
after a remount, so it stays correct across SPA navigations and zoom changes.
Vertical alignment is measured against the same action button: the block uses
`align-self: flex-start` so it is not stretched to the 48 px flex line (the
like buttons keep their 8 px `margin-bottom`) and sits on the same top edge.
Contract: `|likeHeight − pillHeight| ≤ 1`, plus `|likeTop − pillTop| ≤ 1`,
`|likeBottom − pillBottom| ≤ 1` and `|likeCenter − pillCenter| ≤ 1`
(`tools/measure-dom.js`, T16.1).

## 3. Layout modes — measured with slack and hysteresis

`recalculateModeForBlock(block)` measures, with no media queries and no magic
widths:

```js
free = topButtons.left - anchorRect.left
for (mode of ['full', 'compact']) {
  applyMode(mode);
  slack[mode] = free - block.scrollWidth - marginRight;
}
selected = pickMode(previous, slack);   // shared/mode.js, hysteresis 12–24 px
```

- `full` — icon + `· 118 МБ` + chevron (≈260 px for two pills).
- `compact` — icon + chevron only; in `busy`/`queued`/`done`/`error` the size is
  replaced by the status, and in narrow space even the icon/chevron are hidden
  so the status fits (≈112 px). `done` falls back to `✓`, error/unavailable to
  `!`.
- `hidden` — nothing in the bar; control happens in the popup.

The 12 px slack accounts for `margin-right: 8px`: when it runs out, the
`flex-wrap` of the action row wraps the whole line — the «broken layout». The
recalculation is debounced (150 ms): YouTube restyles the row in bursts and
each burst could flip the mode back and forth.

## 4. States (`trigger.dataset.state`)

| State | Meta text | Notes |
|---|---|---|
| `loading` | `…` | `aria-disabled`, list not openable |
| `idle` | `· 118 МБ` (selected format's size) | click opens the list |
| `open` | as idle | chevron rotated, portal visible |
| `busy` | `42 %` + thin progress bar | `aria-busy="true"`; click cancels (tooltip «Нажмите, чтобы отменить») |
| `queued` | «В очереди» / «Queued», no progress bar | job waits its slot (one running job, FIFO queue); click/Enter/Space cancels the queued job; moves to `busy` on the first progress after the pump picks it up |
| `done` | «Готово ✓» for 4 s, then idle | compact shows `✓` |
| `error` | «Ошибка» (red) | tooltip carries the reason; click re-opens the list for a retry |
| `unavailable` | reason (`LOGIN_REQUIRED`, host permissions, …) | `aria-disabled`; click retries (requests permissions when they are missing) |

Progress is smoothed (`shared/progress.js`): monotonic towards the target,
step ≤ 12 %, no jump at the mux/encode stage boundary. An active or queued
job is restored from `GET_JOBS` across a sleeping service worker or a control
remount within the same live page (state lives in `storage.session`); a queued
job restores as «В очереди». A page reload, SPA transition to another video or
closing the tab kills the page-side pipeline: `pagehide`/`yt-navigate-start`
cancel it (`cancelled`), the background tab guards end it as `INTERRUPTED`
(queued jobs of that tab are dropped, `saving` survives) and pump the queue —
so the control never stays `busy` forever (T14.5).

## 5. List — portal, order, items

`ytd-menu-renderer` has `overflow: hidden auto` (verified), so a nested list
would be clipped. The list is rendered as a portal (`portal.js`):

- one `<div id="broloader-portal" role="listbox">` appended to `document.body`;
- `position: fixed`, `z-index: 2147483000`, opaque background, width ≥ 260 px,
  `max-height: calc(100vh - 8px)`;
- positioned from `trigger.getBoundingClientRect()`: below the trigger, above
  it when there is no room, clamped to the viewport on both axes;
- repositioned on `scroll` (capture) and layout changes; closed by an outside
  click and `Esc`; removed with the controls on leaving the page.

Items (both lists, highest quality first):

- video: `1080p · 118 МБ` … `240p · 10 МБ`;
- audio: `MP3 320`, `MP3 192`, `MP3 128` (the order comes from
  `AUDIO_BITRATES = [320, 192, 128]` in `src/sites/youtube/constants.js`;
  the UI never sorts).

The selected item is marked `✓` with `aria-selected="true"`. Over-limit items
are shown, not hidden, and annotated with their own limit — «больше 2,5 ГБ»
(`itemTooBigVideo`) or «больше 1,5 ГБ» (`itemTooBigAudio`) for `tooBig`, «длиннее
2 ч» (`itemTooLong`) for MP3 — and get a clear error from the background on
click (`errorKeyFor(code, kind)` names the limit of that kind:
«файл больше 2,5 ГБ» / «файл больше 1,5 ГБ»). The default
selection is the last remembered choice (internal preference,
`src/sites/youtube/preferences.js` — `lastVideo`/`lastAudio` in
`storage.local`, not a user setting), falling back to the first non-blocked
item; audio prefers `mp3_192` when available. The closed pill never shows the
selected quality — only the size, progress or status.

## 6. Keyboard and ARIA

Keyboard is handled on `window` in the capture phase, so `Space` never reaches
YouTube's global hotkeys (it would pause the video). The `keyup` of `Space` is
swallowed too, to suppress the native button click.

| Key | Closed | Open | Busy |
|---|---|---|---|
| `Enter` / `Space` | open the list | select (start the download) | cancel |
| `ArrowDown` / `ArrowUp` | open the list | move active item | — |
| `Home` / `End` | — | first / last item | — |
| `Esc` | — | close, focus back to trigger | — |
| `Tab` | — | close without stealing focus | — |

- Trigger: `role="combobox"`, `aria-haspopup="listbox"`, `aria-expanded`,
  `aria-controls="broloader-portal"`, `aria-activedescendant` (navigation via
  the list, not focus), `aria-busy`, `aria-disabled`. The `aria-label` carries
  the purpose and the size («Скачать видео 1080p, 118 МБ»).
- Portal: `role="listbox"`; items `role="option"` with `aria-selected`.
- The focus ring is a visible `2px #3ea6ff` outline.

## 7. Styling tokens

`style.css` keeps its own tokens (`--broloader-chip-bg`, `--broloader-text`,
…) because the 2026 YouTube UI no longer exposes `--yt-spec-*` variables; the
YouTube variables take precedence where they exist
(`var(--yt-spec-badge-chip-background, var(--broloader-chip-bg))`). `html[dark]`
overrides the tokens. Class prefix `broloader-`; no `yt-*` or `style-scope`
classes. No `innerHTML` anywhere — the page enables Trusted Types
(`AGENTS.md` §5.2).