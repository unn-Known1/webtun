# WebTun — Modern UI & Mobile Experience Report (Gap-Audited)

**Prepared for**: WebTun v2.4.8  
**Design Direction**: *Calm Precision Workspace* (inspired by Linear, Zed, Ghostty, and Raycast — flat layered surfaces, crisp hairline dividers, restrained color, high-signal typography, zero neon/glass noise, first-class mobile ergonomics)

---

## 1. Current UI Baseline (Verified Metrics)

| Metric | Current Value | Location |
|---|---|---|
| Stylesheet size | **6,229 lines** (~274 KB) | `public/css/styles.css` |
| Markup size | **2,238 lines** (~200 KB) | `public/index.html` |
| Inline `style="..."` attributes | **176** | `public/index.html` |
| `!important` overrides | **132** | `public/css/styles.css` |
| Hardcoded `rgba(...)` literals | **726** | `public/css/styles.css` |
| Pill declarations (`border-radius: 999px`) | **63** | `public/css/styles.css` |
| `text-transform: uppercase` rules | **144** | `public/css/styles.css` |
| `backdrop-filter` declarations | **28** | `public/css/styles.css` |
| `transition: all` declarations | **14** | `public/css/styles.css` |
| `prefers-reduced-motion` blocks | **3 conflicting blocks** | `styles.css:1184, 3626, 4450` |
| Duplicate `#header` rule blocks | **6 blocks** (desktop/mobile/landscape/coarse) | `styles.css:349, 2937, 3603, 4747, 6173, 6211` |
| Competing `#settings-panel` layouts | **3 blocks** (drawer vs side-sheet vs bottom-sheet) | `styles.css:733, 3309, 5594` |
| Duplicate `.toast` blocks | **2 blocks** | `styles.css:1740, 2157` |
| Sub-11px hardcoded font sizes | **3 CSS rules + 1 SVG text** | `styles.css:2749, 4669, 4953`, `index.html:121` |

WebTun already has strong bones: **IBM Plex Sans + JetBrains Mono**, 9 curated themes, a 3-zone desktop header, an activity rail, desktop-aligned mobile terminal tabs, `visualViewport` keyboard tracking (`--kb-inset`, `--app-height`), and a `forced-colors` stylesheet block. The biggest gains now are closing real **visual, contrast, CSS-drift, and mobile layout gaps**.

---

## 2. Design Direction — “Calm Precision Workspace”

Modern developer tools prioritize legibility, speed, and restraint:

- **60–30–10 color discipline**: 60% neutral canvas, 30% structural chrome, 10% accent strictly for active tabs, focus rings, and primary actions.
- **Single-level depth**: Flat tonal surfaces separated by `1px` hairlines — never nested bordered cards inside bordered cards.
- **Unboxed metadata**: Render versions, hosts, counts, and timestamps as quiet inline text with `·` / `/` separators instead of capsule pills.
- **Quiet motion**: `120–180ms` compositor-only transitions (`transform`, `opacity`, `background-color`) with zero ambient glow pulsing on resting UI.
- **Contrast-verified tokens**: Dedicated `--accent-fg` per theme so bright accents (OLED cyan, Monokai green, Tokyo Night blue) always keep readable text.
- **Mobile-first terminal budget**: Keep fixed/sticky chrome compact on phones so terminal lines dominate both portrait and landscape viewports.

---

## 3. Desktop & Cross-Platform UI Gaps

### P0 — Highest Visual Impact

#### 1. Replace Pill Clutter & Uppercase Shouting with Quiet Inline Typography
- **Gaps found**:
  - `.lp-host` (`styles.css:480`), `.about-ver` (`2013`), `.sec-status` (`2015`), and `#git-branch-sel` (`2360`) wrap static metadata or inline dropdowns in `999px` capsules.
  - `#hostname-badge` flips between a `12px` pill (`styles.css:2966`) and a `var(--radius-sm)` box (`styles.css:5576`).
  - 144 `text-transform: uppercase` rules (`.lp-card h3` `496`, `.modal-row label` `1770`, `.lp-vitals-item strong` `483`) create noisy micro-labels.
- **Fix**:
  - Render static metadata (hostname, version, counts, status labels) as unboxed inline text with `·` separators and `tabular-nums`.
  - Keep bordered controls strictly for interactive widgets using `--radius-sm` (`4px`) / `--radius-md` (`6px`).
  - Convert labels and section headings to sentence/title case (`11.5–12px`, weight `500`).

#### 2. Modernize `#pin-screen`, `#offline-screen`, and `#launchpad`
- **Gaps found**:
  - Pulsing radial neon aura (`#pin-screen::before` `1826`, `#launchpad::before` `456`) with 7–8s `pinAura` loop and dotted mask (`::after` `457, 1827`).
  - Glowing SVG drop shadow on `#pin-box h1 svg` (`1836`) and large glowing `.lp-logo` shadow (`474`).
  - 11-step staggered entrance animation (`styles.css:462-472`) delaying Launchpad controls up to 500ms.
  - `.lp-title` uses `font-weight: 800` (`478`).
- **Fix**:
  - Drop looping neon auras, glowing icon drop-shadows, and dotted masks. Use a clean flat `var(--bg1)` surface with a delicate hairline card.
  - Switch Launchpad to instant render (or one `160ms` fade+`4px` lift for `.lp-inner`), max weight `600–700`, and `text-wrap: balance` on headings.
  - Separate Launchpad groups with whitespace and subtle hairline dividers instead of stacked shadowed cards.

#### 3. Unify Header Chrome & Fix Accent Foreground Contrast
- **Gaps found**:
  - `#header` is redefined 6 times (`styles.css:349, 2937, 3603, 4747, 6173, 6211`), causing conflicting heights (`32px`, `38px`, `40px`, `44px`, `auto`).
  - Right zone (`index.html:109-137`) clusters up to 8 controls, including an ornate steaming-cup `keep-awake` SVG with a `font-size="7.5"` embedded session count (`index.html:121`).
  - `#reconnect-banner` (`index.html:145`) hardcodes `color:#fff` on `var(--accent)`, failing contrast on bright accents (`oled` `#00e5ff`, `monokai` `#a6e22e`), while `.mnav-btn.mnav-fab` (`styles.css:3129`) uses `color: var(--bg)` — inconsistent across components.
  - `.preview-status.online/.offline` (`styles.css:416-417`) and mobile `#conn-status` (`2951-2958`) still use neon `box-shadow` glow and pulsing animations.
- **Fix**:
  - Consolidate `#header` into a single rule set with explicit breakpoint overrides (`40px` desktop, compact mobile/landscape tokens).
  - Add `--accent-fg` to `:root` and every `[data-theme]` block (`#09090b` for bright accents, `#ffffff` for dark accents) and apply it to `.btn-primary`, `#reconnect-banner`, and `.mnav-btn.mnav-fab`.
  - Remove the tiny `7.5px` SVG counter inside `#keep-awake-toggle`; show session count in its own clean control/tooltip.
  - Remove glowing `box-shadow` and idle pulse on steady-state connection dots (reserve animation strictly for active reconnecting/error states).

#### 4. Replace Hardcoded `rgba(...)` Colors with Semantic Surface Tokens
- **Gaps found**: 726 `rgba(...)` literals bypass theme tokens, producing uneven transparency and contrast across all 9 themes.
- **Fix**:
  - Define `--surface-canvas`, `--surface-chrome`, `--surface-elevated`, `--surface-hover`, `--surface-active`, `--border-subtle`, `--border-strong`, `--accent-fg`, and `--accent-subtle` across `:root` and all 9 `[data-theme]` blocks.
  - Keep surface luminance deltas tight: **≤ 12% dark mode**, **≤ 7% light mode**.

---

### P1 — Craft, Ergonomics & Visual Consistency

#### 5. Typography, Sub-11px Fixes & Optical Balance
- **Keep**: `IBM Plex Sans` (UI) + `JetBrains Mono` (code/paths/terminals).
- **Gaps found**:
  - Sub-11px text hurts desktop and mobile legibility: `.sys-sort .sort-caret` `9px` (`styles.css:2749`), `#rail-git-badge` `9.5px` (`4953`), `.lp-host-url` `10.5px` (`4669`), and `#sess-cup-num` `7.5px` SVG text (`index.html:121`).
  - Missing dark-mode optical tracking compensation and inconsistent `text-wrap: balance` on headings.
- **Fix**:
  - Enforce a hard `11px` floor (`--fs-micro`) for text labels and badges (move `#sess-cup-num` out of the 15px SVG).
  - Limit active UI weights to `400` and `600` (optional `500` on tabs/buttons).
  - Finish `font-variant-numeric: tabular-nums` on every counter, latency, file size, line number, and timestamp.
  - Add subtle `letter-spacing: 0.005em` compensation on dark themes.

#### 6. Tab Strip, Split Handles & Tile View
- **Constraint (preserve)**: Keep desktop-aligned rectangular rounded-top tabs (`#tab-bar`, `.tab`, `#new-tab-btn`) on both desktop and mobile.
- **Fix**:
  - Merge the active tab seamlessly into the terminal canvas (`background: var(--bg)`, covering the bottom border).
  - Replace the always-visible 6px `#editor-resize-handle` bar (`styles.css:686-722`) with a `1px` hairline centered inside a `7px` invisible hit strip that highlights to `2px var(--accent)` on hover/drag.
  - In Tile View (`#terminals.tiles-mode`, `512-522`), use a clean `1px solid var(--accent)` active border without doubled ring + shadow, and drop the glowing dot shadow on `.fte-dot.ext` (`597`).

#### 7. Modals, Drawers, Toasts, Command Palette & High-Contrast Mode
- **Gaps found**:
  - Toasts use thick left border stripes (`.toast.success/.error/.warning/.info`, `styles.css:2181-2184`) and duplicate definitions (`1740, 2157`).
  - Sheet/modal radii are inconsistent: `--radius-lg` is `10px`, `.modal` falls back to `16px` (`3315`), `#more-menu` forces `16px` (`3361`), and bottom sheets force `20px` (`3425, 3550`).
  - Desktop slide-over drawers (`#settings-panel` `733`, Notifications) lack a dimmed backdrop scrim.
  - `@media (forced-colors: active)` (`styles.css:3992`) covers `.tab.active`, `.file-item.selected`, and `.toggle`, but **misses `.rail-btn.active`, `.mnav-btn.active`, and `.settings-nav-btn.active`**.
- **Fix**:
  - Switch toasts to all-around `1px` hairline borders + semantic icon + clear text label, and merge the duplicate `.toast` blocks.
  - Standardize radii (`--radius-sm: 4px`, `--radius-md: 6px`, `--radius-lg: 10px`, sheets `14px` top radius only).
  - Add a subtle `opacity` scrim behind desktop slide-over drawers and remove nested bordered cards inside Settings.
  - Extend `forced-colors: active` outlines to `.rail-btn.active`, `.mnav-btn.active`, and `.settings-nav-btn.active`.

#### 8. Standardized States & Hover/Touch Parity
- **Gaps found**:
  - Hover-only dimmed controls remain hard to spot on coarse-pointer tablets (`min-width: 769px and pointer: coarse`): `.tth-close` (`opacity: 0.4`, `styles.css:520`), `.tab-close`, `.file-ellipsis` (`1521`), `.file-quick` (`1543`), and `.bm-remove` (`2275`).
  - Empty/loading/error states vary across Files, Git, Services, Snippets, and Hosts.
- **Fix**:
  - Lift resting opacity / visibility under `@media (pointer: coarse)` across all viewports (not only `max-width: 768px`).
  - Standardize skeleton row loaders (±2px of real row height), concise empty states with 1 primary action, and inline retryable error states.

---

## 4. Dedicated Mobile & Touch UI Gaps (Critical Findings)

A full audit of WebTun's responsive breakpoints (`360px`, `560px`, `720px`, `768px`, `769–1023px`, landscape phones, and `pointer: coarse`) surfaced **11 concrete mobile defects**:

| # | Severity | Mobile Gap | Exact Location |
|---|---|---|---|
| **M1** | **High** | **Sticky chrome exceeds budget on phones & crushes landscape terminals.** Portrait (`390×844`): `44px` header + `49px` tab bar + `45px` key bar + `45px` bottom nav = **`183px` (21.7%)**, rising to **`~264px` (31.3%)** with iOS safe-area insets. Landscape (`844×390`): `44 + 44 + 44 + 45` = **`177px` (~45%)** before insets! Lines `3603` & `3607` try to shrink landscape bars to `32px`/`36px` (forgetting `env(safe-area-inset-*)` in `height`), then `6211–6212` silently override them back to `44px+`. | `styles.css:2938, 2992, 3074, 3603-3607, 6173-6185, 6209-6213` |
| **M2** | **High** | **360px mobile header overflow & crushed touch targets.** On `pointer: coarse`, header icon buttons jump to `44px` (`6177`), fighting `36px` (`5586`) and `40px` (`2950`). With up to 6–7 buttons (`264–308px`) + logo + hostname badge (`100px`) + `#hosts-btn` (`28px !important`, violating 44px target!) + padding = **`> 430px` on a `360px` phone**. | `styles.css:2950, 5570-5592, 6177-6180` |
| **M3** | **High** | **Command Palette hidden completely on mobile.** `.header-center { display: none !important; }` removes the search/command palette button on `<= 768px`, leaving only terminal find-in-page visible in the header. | `styles.css:5558-5560` |
| **M4** | **High** | **Floating sheets overlap the mobile key bar.** `#more-menu` and `#tab-list-menu` anchor at `bottom: calc(58px + env(safe-area-inset-bottom) + var(--kb-inset))` (comment assumes `50px` nav only), colliding directly with `#mobile-keys` (`44px`) whenever the key bar is shown (`89px` combined). | `styles.css:3340-3344, 3545-3553` |
| **M5** | **Medium** | **Missing `env(safe-area-inset-left/right)` on notched landscape phones.** `#sidebar`, `#settings-panel`, `#mobile-nav-bar`, `#mobile-keys`, `#tab-bar`, and `#cmd-lib-panel` pad top/bottom insets, omitting left/right insets. | `styles.css:2995, 3075, 3306, 3309, 3387, 3607, 5609, 6212` |
| **M6** | **Medium** | **Positioned overlays miss dynamic heights & insets.** `#transfers-panel` (`<= 560px`) hardcodes `top: var(--header-h)` (`38px`, ignoring `44px` + safe-area top inset!). `#toast-container.keys-hidden.banner-visible` omits `env(safe-area-inset-bottom, 0px)` unlike its 3 sibling rules. | `styles.css:1183, 2155` |
| **M7** | **Medium** | **Legacy `vh` units clip menus/sheets behind mobile browser chrome & keyboards.** `#tab-ctx-menu`, `#new-tab-menu`, `#ctx-menu`, `#term-ctx-menu`, `.modal`, context bottom sheets, and `#tab-list-menu` use `100vh`/`88vh`/`75vh`/`65vh` instead of `var(--app-height, 100dvh)`. | `styles.css:1379, 2110, 2113, 3316, 3428, 3551` |
| **M8** | **Medium** | **`@media (hover: none)` breaks active states & shrinks whole rows on tap.** `background: inherit; color: inherit; border-color: inherit;` can strip active/primary button styles on touch, while `transform: scale(0.95)` on `.file-item:active` visibly shrinks full-width explorer rows on tap. | `styles.css:3586-3596` |
| **M9** | **Medium** | **Translucent mobile bars without blur leak text underneath.** `#header` (`88%`), `#mobile-nav-bar` (`84%`), `#mobile-keys` (`92%`), and bottom sheets (`96%`) set `backdrop-filter: none`, letting scrolling terminal/file text bleed faintly through low-opacity backgrounds. | `styles.css:2941-2943, 3076-3078, 3163-3165, 3350-3352` |
| **M10** | **Low** | **Preview bar input clipping & missing scroll hints/containment.** `.preview-bar input` bumps to `16px` inside a `32px` height box on coarse pointers (`449`, tight vertical line height); `#tab-scroll` disables right-edge scroll fade on mobile (`3008`), hiding off-screen tabs; `#sidebar` and `#settings-panel` omit `overscroll-behavior: contain` (risking rubber-band background scroll bleed on iOS). | `styles.css:449, 3008, 3306-3310` |
| **M11** | **Low** | **Android keyboard resize hint & cramped tablet sidebar.** `index.html:5` lacks `interactive-widget=resizes-content` for smoother Android Chrome keyboard transitions, and portrait tablets (`769–1023px`) shrink `#sidebar` to `200px` (`3614`) while keeping full desktop toolbars. Also `#settings-panel` has conflicting side-drawer (`3309`) vs full-screen bottom-sheet (`5594`) definitions. | `index.html:5`, `styles.css:3309, 3613-3615, 5594-5616` |

### Mobile-Specific Recommendations
1. **Unify mobile sticky chrome tokens**:
   - Declare `--mobile-header-h`, `--mobile-nav-h`, and `--mobilekey-h` cleanly once per breakpoint; anchor floating bottom sheets to `calc(var(--mobile-nav-h) + var(--mobilekey-h-active, 0px) + env(safe-area-inset-bottom, 0px) + var(--kb-inset) + 8px)` (never a magic `58px`).
   - On **landscape phones (`max-height: 500px`)**, auto-collapse `#mobile-nav-bar` into a compact header/sheet toggle or drop non-essential bars when the keyboard is open so the terminal always keeps ≥ 6–8 visible rows.
   - Use **solid** `var(--bg2)` (with crisp `1px` border) on mobile `#header`, `#mobile-nav-bar`, `#mobile-keys`, and bottom sheets instead of translucent backgrounds with `backdrop-filter: none`.
2. **De-crowd the narrow mobile header (360–430px)**:
   - Keep at most **4 visible controls** on mobile header: **Host/Server switcher** (left, min `44px` hit area without `!important` `28px` override) + **Compact Search / Command Palette icon** + **Notifications** (only badged or single slot) + **Overflow/Settings** (right). Move `keep-awake` and secondary toggles into the More sheet or Settings.
3. **Fix all viewport, inset & touch-feedback rules**:
   - Replace every remaining `vh` cap with `var(--app-height, 100dvh)` (or percentage of `var(--app-height)`).
   - Add `env(safe-area-inset-left/right)` padding to `#sidebar`, `#settings-panel`, `#tab-bar`, `#mobile-keys`, `#mobile-nav-bar`, and `#cmd-lib-panel`.
   - Fix `#transfers-panel` `top: calc(var(--mobile-header-h) + env(safe-area-inset-top, 0px))` and add `env(safe-area-inset-bottom, 0px)` to `#toast-container.keys-hidden.banner-visible`.
   - Scope `@media (hover: hover)` around hover styles instead of undoing them with `background: inherit` under `@media (hover: none)`, and remove `scale(0.95)` on full-width `.file-item` rows (use crisp background highlight on `:active`).
   - Give `.preview-bar input` `min-height: 36px`–`40px` on coarse pointers so `16px` text never clips.
   - Add subtle scroll-edge affordance on `#tab-scroll` when tabs overflow on mobile (while keeping whole-tab snapping and rectangular desktop-aligned tab chrome).
   - Add `overscroll-behavior: contain` to `#sidebar`, `#settings-panel`, `#cmd-lib-panel`, and `.modal`, and consider `interactive-widget=resizes-content` in the viewport meta tag.

---

## 5. Motion, Performance & CSS Architecture

1. **Consolidate `prefers-reduced-motion: reduce`**: Merge the **3 conflicting blocks** (`styles.css:1184`, `3626`, `4450`) into a single deterministic block at the bottom of the stylesheet (`0.01ms` animations, keep instant opacity/color feedback, disable looping pulse/shimmer).
2. **Replace `transition: all` (14 sites)** with explicit `transform`, `opacity`, `background-color`, `border-color`, or `color` properties (`120–180ms cubic-bezier(0.16, 1, 0.3, 1)`).
3. **Prune `backdrop-filter` (28 sites)**: Reserve blur (if kept) for top-level transient modals/palette; use solid tonal surfaces on chrome bars and scrolling sheets for 60fps mobile scrolling.
4. **Introduce CSS `@layer`**:
   ```css
   @layer tokens, base, layout, components, utilities, overrides;
   ```
   Eliminates the cascade wars driving 6 `#header` blocks, 3 `#settings-panel` blocks, 2 `.toast` blocks, and **132 `!important`** declarations.
5. **Migrate inline `style="..."` (176 in `public/index.html`)** into small semantic utility classes and standardize spacing/radius math (`innerRadius = outerRadius - padding`).

---

## 6. Phased Rollout Plan

| Phase | Scope | Risk | Payoff |
|---|---|---|---|
| **Phase 1 — Tokens & Bug Fixes** | Add semantic surface tokens + `--accent-fg`; merge duplicate `#header`, `#settings-panel`, `.toast`, and 3 `prefers-reduced-motion` blocks; fix `vh` → `var(--app-height, 100dvh)`, `#transfers-panel` `top`, toast bottom inset, landscape `env()` heights, left/right safe-area insets, and `.preview-bar input` height. | Low | Fixes real mobile clipping/overlap bugs + contrast across all 9 themes |
| **Phase 2 — Mobile Ergonomics & First Impressions** | De-crowd mobile header (restore Command Palette icon, remove `28px !important` `#hosts-btn`), fix `#more-menu` / `#tab-list-menu` sheet offset above `#mobile-keys`, replace translucent non-blurred bars with solid `--bg2`, scope `:hover` to `@media (hover: hover)`, modernize `#pin-screen`, `#offline-screen`, and `#launchpad`. | Low–Med | Crisp modern first impression + comfortable 360px/portrait/landscape phone usability |
| **Phase 3 — Workspace Craft** | De-pill static metadata, sentence-case labels, fix sub-11px text & `#sess-cup-num`, active-tab canvas merge, hairline split handles, toast redesign (no thick left borders), drawer backdrop scrim, skeleton/empty states, extend `forced-colors` rules, lift coarse-pointer tablet hover controls. | Medium | Cohesive Linear/Zed-caliber polish across desktop & tablet |
| **Phase 4 — Deep Hygiene** | Replace all 14 `transition: all`, trim 28 `backdrop-filter` rules, audit all 9 themes for WCAG AA, migrate 176 inline `style=""` attrs, introduce `@layer` to unwind `!important` rules. | Medium | Faster mobile paint/scroll + long-term maintainability |

---

## 7. What to Preserve (Do Not Break)

- **Typography pairing**: `IBM Plex Sans` + `JetBrains Mono` (offline-friendly, crisp character).
- **3-zone desktop header**: Brand/host left, Command Palette center, actions right.
- **Desktop-aligned mobile terminal tabs**: Rectangular rounded-top tabs with active top accent line and whole-tab scroll snapping.
- **iOS zoom guard**: Keep `16px` font size on coarse-pointer text inputs (with adequate vertical height).
- **Zero-framework offline architecture**: Keep `/vendor/*` bundles local and keep all controls wired through `actions.js` named actions (no inline event handlers).
