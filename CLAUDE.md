# figma-ds-cli

CLI that controls Figma Desktop directly. No API key needed.

## Quick Reference

| User says | Command |
|-----------|---------|
| "connect to figma" | `figma-cli connect` (Browser Mode, needs Google Chrome) |
| "connect to the Figma Desktop app" | `figma-cli connect --desktop` |
| "add shadcn colors" | `figma-cli tokens preset shadcn` |
| "add tailwind colors" | `figma-cli tokens tailwind` |
| "show colors on canvas" | `figma-cli var visualize` |
| "create dashboard" | `figma-cli blocks create dashboard-01` |
| "list blocks" | `figma-cli blocks list` |
| "create cards/buttons" | `render-batch` + `node to-component` |
| "create a rectangle/frame" | `figma-cli render '<Frame>...'` |
| "convert to component" | `figma-cli node to-component "ID"` |
| "use the existing X component" / "don't rebuild, instance it" | `figma-cli instantiate "X"` |
| "use the button from our team library" | `figma-cli library use "Button" --variant "size=large"` (`library search "button"` lists matches) |
| "put a Button / any existing component into this frame" | `<Instance component="Button" variant="size=large" text="Save" />` inside `render` |
| "build it on page X" | `figma-cli render --page "X" '<Frame>…'` (creates the page when missing) |
| "make a component set with these variants" | `figma-cli render-batch '["<Frame name=\"size=small, state=hover\" …>", …]' --variant-set Button` |
| "use text style / effect style X" | `<Text textStyle="Body/Medium">`, `<Frame effectStyle="shadow/small">` |
| "which text styles does this file have" | `figma-cli styles` (names work in `textStyle=`, the tail after the last "/" too) |
| "bind rendered text to the file's text styles" | `figma-cli render --auto-style '…'` (applies a style only when exactly one matches size + weight) |
| "what component already exists for X" | `figma-cli spec X` (shows the reuse handle) |
| "list variables" | `figma-cli var list` |
| "find nodes named X" | `figma-cli find "X"` |
| "what's on canvas" | `figma-cli canvas info` |
| "rebuild / recreate this website in Figma" (any URL, localhost too) | `figma-cli recreate-url "<url>"` (1:1 from the live DOM, never rebuild it with render) |
| "make a styleguide from this page / frame" | `figma-cli styleguide "<frame>"` (color variables Light + Dark, text + shadow styles, components, laid out next to it; `--dark` adds dark copies) |
| "show it in dark mode" / "dark version of X" | `figma-cli dark-mode "<frame>"` (pages from recreate-url: rebuilt in the site's own dark theme; other frames: Dark variable mode or mapped colors) |
| "rebuild this website in dark" | `figma-cli recreate-url "<url>" --theme dark` (system setting, theme toggle or dark class of the site) |
| "design something based on this site" | `figma-cli read-url "<url>" --screenshot page.jpg` (outline + every screenshot), then `render` |
| "export as PNG/SVG" | `figma-cli export png` |
| "extract gradient from image" / "rebuild this gradient" | `figma-cli gradient extract <image>` |
| "apply image gradient to a frame" | `figma-cli gradient extract <image> --apply-to <nodeId>` |
| "match this mesh / blossom / aurora background" | `figma-cli gradient extract <image> --mode mesh --apply-to <frameId>` |
| "create a wallpaper / mesh gradient from these colors" | `figma-cli gradient mesh "#a,#b,#c" --size 1920x1080` |
| "export the design system as markdown" / "create a DESIGN.md" | `figma-cli extract` |
| "make the design system testable" / "lock this in" / "contract" | `figma-cli snapshot` (writes design.json, commit it) |
| "did anything change / drift?" / "verify the file" / "check in CI" | `figma-cli check` |
| "write rules for our components" / "validate the components" | `figma-cli rules gen` then `figma-cli check` |
| "prove the tokens survive a roundtrip" / "why did tokens import white" | `figma-cli check --roundtrip` |
| "export only the tokens" | `figma-cli extract --sections tokens` |
| "extract/document the X page" | `figma-cli extract --pages "X"` |
| "extract what I selected" | `figma-cli extract --selection` |
| "import my tailwind colors" | `figma-cli import tailwind.config.js` |
| "import our css variables" | `figma-cli import src/globals.css` |
| "import design tokens json" | `figma-cli import tokens.json` |
| "export tokens as DTCG / design tokens json" | `figma-cli export dtcg tokens.json` |
| "export tokens as CSS / Tailwind" | `figma-cli export css` / `figma-cli export tailwind` |
| "load our storybook" | `figma-cli import http://localhost:6006` |

**Wallpaper palette tip:** for rich results pass **5-6 hue-diverse colors** (mix warm + cool + a bright accent), not shades of one color. Analogous palettes blend into a flat 2-tone wash. The command auto-adds a depth anchor + focal glow, and `--style auto` rotates compositions (scatter/diagonal/bands/drift/spotlight/corners). For N wallpapers, run it N times with different palettes + styles. Add `--grain` for subtle film-grain NOISE or `--texture` for paper grain over the wallpaper.

**Liquid glass tip (Apple-style):** Figma's native `GLASS` effect (`glass={true}`) reproduces the STATIC optics of Apple Liquid Glass — edge-lensing/refraction (`glassDepth`), specular highlight (`glassLight`/`glassLightAngle`), chromatic dispersion (`glassDispersion`) — but NOT the live material (no motion/scroll adaptation). To make it read as liquid (not frosted): keep `glassRadius` LOW (clear) + `glassDepth` HIGH (strong rim lensing) + put **sharp, detailed content BEHIND** the glass so the lensing is visible. Over a smooth gradient with nothing behind it, any glass looks frosted. Best demo = real UI over a photo-like background (e.g. an iOS Control Center: glass tiles over a vivid wallpaper).
| "animate this" / "add a fade/keyframe" | `figma-cli motion add <id> --field opacity --keys "0:0, 0.4:1:ease-out"` |
| "fade it in / pop / slide in" | `figma-cli motion preset <id> fade-up` |
| "stagger / sequence these in" | `figma-cli motion stagger <id,id,id> --preset fade-up --step 0.1` |
| "build a complex animation" | `figma-cli motion apply <spec.json>` (multi-node/track/keyframe) |
| "what animation is on this" | `figma-cli motion inspect <id>` |
| "show all variants" | `figma-cli combos` |
| "create size variants" | `figma-cli sizes --base small` |
| "make these frames a variant set" / "combine into variants" | `figma-cli variants from <ids> --property Size --values Small,Medium,Large --name Button` |
| "combine these into ONE component with several properties" (variant × size × state) | `figma-cli variants from auto --multi --name Button` |
| "the file uses our shared token library" / "colors came in white after import" | `figma-cli extract --resolve-remote` |
| "open the file X" (also when it is not open yet) | `figma-cli open "X"` |
| "create a new file" / "new file called X" | `figma-cli new` / `figma-cli new "X"` (lands in your drafts) |
| "start call mode" / "design by voice in my call" (experimental) | `figma-cli call` (opens a Terminal window, first start asks for the 650 MB voice download) |
| "remove the call mode voice" | `figma-cli call remove` |
| "work on the OTHER open file" / commands hit the wrong file | `FIGMA_FILE="File name" figma-cli <command>` |
| "combine existing components into a variant set" | `figma-cli prop combine <ids> --name Button` |
| "create a slot" | `figma-cli slot create "Name"` |
| "list slots" | `figma-cli slot list` |
| "reset slot" | `figma-cli slot reset` |
| "verify creation" | `figma-cli verify` (or render with `--verify` for one roundtrip) |
| "undo that" / "remove what you just made" | `figma-cli undo` |
| "check contrast" | `figma-cli a11y contrast` |
| "color blindness sim" | `figma-cli a11y vision` |
| "check touch targets" | `figma-cli a11y touch` |
| "check text a11y" | `figma-cli a11y text` |
| "full a11y audit" | `figma-cli a11y audit` |
| "show plugins" | `figma-cli plugins` |
| "install voice" | `figma-cli plugins install voice` |
| "setup voice key" | `figma-cli plugins setup voice` (in regular Terminal!) |
| "voice mode" | `figma-cli voice` |
| "chat with figma" | `figma-cli chat "build a button"` |

**Full command reference:** See REFERENCE.md

---

## Read before these tasks

Sections of [docs/AGENT-GUIDE.md](docs/AGENT-GUIDE.md). Read only the one the task needs.

| Task | Section |
|------|---------|
| The user names a variable collection to use | PINNING TO A SPECIFIC COLLECTION |
| Several Figma files are open | Several files open |
| Export a design system to DESIGN.md | DESIGN.md Export |
| Build a component a DESIGN.md describes | Recreating components from a DESIGN.md (**hard rule**) |
| Check a file against its contract, CI | Deterministic validation |
| Import tokens or components from code | Code Import Sources |
| Create or convert slots | Slots |
| Component set with variants | Variant Sets |
| Animate | Motion |

## Agent efficiency

Every tool call is a full agent turn (~21k tokens of context re-read), so the
CLI is built to finish a task in ONE call and to answer without a readback:

- `eval` has helpers that absorb Figma pitfalls: `$page`, `$var`, `$bind`,
  `$style`, `$component`, `$instance`, `$fontSafe`, `$describe`
  (src/lib/figma-helpers.js, shared with render).
- Fonts that are not installed are swapped to Inter and
  reported as `note:` lines. Without that, Figma refuses to relabel an instance
  or even appendChild it.
- `render` prints the structure it built (sizes, layout, padding, bindings,
  which component each instance uses) so the agent does not read it back.
- Piped `eval` output is compact JSON, capped at 20k characters.
- The user-facing agent rules live in src/lib/agent-rules.js (hashed marker
  block). `init-agent` writes them, `connect` refreshes outdated copies.
- Before a release: `FIGMA_FILE="<scratch file>" node tests/live/regression.mjs`.

## Key Rules

1. **Always use `render` for frames** - has smart positioning
2. **Never use `eval` to create new visual nodes** - no positioning, overlaps at (0,0), and bypasses every safety guard (auto-split, name dedup, constraints, fills). `eval` is for Plugin API operations that have no equivalent CLI subcommand. Period.
3. **Never use `npx figma-use render`** - no smart positioning
4. **For multiple frames:** Use `render-batch`
5. **Convert to components:** `node to-component` after creation
6. **Never show terminal commands to users.** Run silently, give friendly feedback.
7. **NEVER delete existing nodes** - users may have components they want to keep!
8. **Always verify after creating:** `figma-cli verify "NODE_ID"`
9. **Build with auto-layout unless the user asks for something else:** every container gets `flex="row|col"` with `gap` and `p`. `position="absolute"` only for real overlays
10. **Spacing on a 4px scale, type sizes whole even numbers** (never 12.5), line heights multiples of 4. The file's variables and text styles come first; the user can ask for something else

### 🎨 THEMED vs SHADCN (read the user's intent)

When the user asks for components, two distinct universes exist:

| User says | Means | Use |
|---|---|---|
| "create 3 buttons" / "add a card" | shadcn-style primitives are fine | `figma-cli shadcn add button --count 3` |
| "create 4 buttons **using variables / in figma style / themed / using the loaded design system / with tokens**" | wants CUSTOM-rendered components bound to the user's currently-loaded design system variables | `figma-cli render-batch '[…var:primary, var:on-primary…]'` |

`shadcn add` ignores any loaded DESIGN.md / variable collection. It produces shadcn's own primitives in shadcn's own colors. If the user has imported Airbnb / Cursor / their in-house system and asks for "4 buttons with the variables", they expect those VARIABLE-BOUND buttons — not shadcn ones. **Read the user's wording before defaulting to `shadcn add`.**

**`--count` semantics for `shadcn add`:**
- `figma-cli shadcn add button` → renders all 9 button variants once (variant gallery)
- `figma-cli shadcn add button --count 4` → 4 **different** buttons named by style (Button Default / Button Secondary / Button Outline / Button Ghost / Button Destructive / Button Link), not 4×9=36 and not 4 identical primaries
- `figma-cli shadcn add card --count 4` → 4 **different** cards named by type (Card Simple / Card Stat / Card Profile / Card Media / Card Notification / Card Pricing)
- Components with a variety pool (`button`, `card`) return N DISTINCT designs on `--count`, each with its OWN descriptive name (space-separated, no " / " slash), cycling the pool if N exceeds its size — never N identical clones. Components without a pool fall back to N copies of the default (named after the base component, e.g. "Badge").

**Don't use `rounded="var:md"` in JSX.** `rounded=` takes a number. Look up the radius token's px value via `figma-cli var list` (e.g. `rounded={8}`).

### 🛑 MULTI-ITEM CREATION (the rule that gets violated the most)

**The intent test:** "user asked for N <noun>" → **N independent top-level nodes on the canvas**. NOT one wrapper Component containing N children. NOT one Frame with `flex="row"`. N separate nodes.

| User says | RIGHT | WRONG |
|---|---|---|
| "create 3 buttons" | `figma-cli shadcn add button --count 3` | a Component called "buttons" containing 3 buttons |
| "create 5 cards" | `figma-cli shadcn add card --count 5` | a Frame called "Cards" with 5 children |
| "5 custom pricing cards" | `figma-cli render-batch '["<Frame>...</Frame>", …]' --direction row` | `figma-cli eval` writing a script that creates a parent + appendChild × 5 |
| "make a card with title + button" | ONE Frame containing title + button (legit composition) | (this case is fine — different children, single component is correct) |

**Why this matters:** users want to move, reuse, or convert each item individually. Bundling them into a Component breaks every downstream operation (`figma-cli use <theme>`, drag-to-move, individual `to-component`).

**Forbidden patterns:**
- `figma-cli eval --file <script>` where the script does `figma.createFrame()` + `figma.createComponent()` + `parent.appendChild()` more than once to wrap "N items"
- `figma-cli render '<Frame><Frame>btn1</Frame><Frame>btn2</Frame>...</Frame>'` (auto-split catches this, but don't rely on it)
- `figma-cli node to-component` on a wrapper Frame that contains N similar children

**If you accidentally did it:** `figma-cli unwrap <wrapperId>` rescues the children to the parent and deletes the wrapper. Use it.

**eval is allowed for:**
- Single-node operations that don't have a CLI command (e.g. setting an obscure Plugin API property)
- Bulk reads (querying current state)
- Operations that mutate existing nodes (not creation)

### ♻️ REUSE BEFORE REBUILD (extracted systems)

When a DESIGN.md was produced by `figma-cli extract`, every component carries a
**reuse handle**. If the user asks to "use" / "add" / "drop in" a component that
already exists in that system, do NOT re-render it — instance it:

- `figma-cli spec "Button"` shows the handle and prints the exact command.
- `figma-cli instantiate "Button"` drops a real instance (same-file via node id,
  cross-file via library key). This keeps the design consistent with the source
  system instead of producing a divergent hand-built copy.

---

## AI Verification

After creating any component, run `verify` to get a small screenshot for validation:

```bash
figma-cli verify              # Screenshot of selection
figma-cli verify "123:456"    # Screenshot of specific node
figma-cli verify "123:456" --measure   # + real w/h of the node and its children
```

By default `verify` SAVES the PNG to `/tmp/figma-verify-{id}.png` (max 2000px) and
returns only `{id,name,width,height,saved}` — lean on tokens. Read that PNG back if
you need to see it (it enters context as a real image, not raw base64 text). Pass
`--base64` only when a script genuinely needs the inline data. This is for internal
AI checks, not shown to users.

**`--measure`** adds a `measure` tree (real unscaled w/h, layout mode, FILL/HUG/FIXED
sizing for the node + up to 3 levels of children). Use it to catch size bugs by
NUMBERS, not by eyeballing the screenshot: a divider/row that reads as 100px tall
when it should be ~32px is obvious in `measure`, invisible at a glance.

---

## Token Hygiene (keep context lean → answers stay reliable)

Big tool output accumulates in the conversation; when context fills, Claude Code
compacts it and DETAILS get lost (exact node IDs, values, what was tried), which
shows up as confidently-wrong recall ("hallucinated" IDs). Keep context lean:

- **`verify` saves the PNG to disk by default** and returns just dimensions, instead
  of dumping a base64 image (thousands of tokens) into context. Use `--save <path>`
  only to pick a custom path; avoid `--base64` unless a script needs the inline data.
- **Pipe bulky command output to `wc -c` / a file** when you only need the size or
  a grep, not the whole thing (`… | grep -E "✓|✗"`, `… > /tmp/out.txt; wc -l`).
- **Prefer the terse commands**: `spec --check` returns a short verdict; `daemon
  status` is ~8 tokens. Don't fetch full dumps when a summary answers the question.
- **`/compact` or `/clear` between unrelated tasks** — fresh context = most reliable.
- **Don't drive the same task through a verbose MCP (e.g. figma-console) in parallel** —
  its responses + 100+ tool schemas fill context several times faster than figma-cli.
  If you must, use its `format:"summary"` / `verbosity:"inventory"` flags.

---

## Blocks (Pre-built UI Layouts)

**ALWAYS use `blocks create` for dashboards and page layouts.** Never build them manually.

```bash
figma-cli blocks list                    # Show available blocks
figma-cli blocks create dashboard-01     # Create dashboard in Figma
```

**dashboard-01**: Full analytics dashboard (sidebar, stats cards, area chart, data table). All colors bound to shadcn variables (Light/Dark mode). Block source files: `src/blocks/`

---

## Design Tokens

```bash
figma-cli tokens preset shadcn   # 244 primitives + 32 semantic (Light/Dark)
figma-cli tokens tailwind        # 242 primitive colors only
figma-cli tokens ds              # IDS Base colors
figma-cli var delete-all         # Delete all variables
figma-cli var delete-all -c "primitives"  # Only specific collection
```

- `tokens preset shadcn` = Full system (primitives + semantic with Light/Dark mode)
- `tokens tailwind` = Just the Tailwind color palette (primitives only)
- `var list` only SHOWS variables. Use `tokens` commands to CREATE them.

---

## Variable Binding (var: syntax)

Use `var:name` to bind variables at creation time. Works with `render`, `create`, and `set` commands:

```bash
# JSX render
figma-cli render '<Frame bg="var:card" stroke="var:border" rounded={12} p={24}>
  <Text color="var:foreground" size={18}>Title</Text>
</Frame>'

# Create commands
figma-cli create rect "Card" --fill "var:card" --stroke "var:border"

# Set commands
figma-cli set fill "var:primary"
```

**Available shadcn variables:** `background`, `foreground`, `card`, `primary`, `secondary`, `muted`, `accent`, `border`, `input`, `ring`, and their `-foreground` variants.

---

## Connection Modes

**Browser Mode (Default, needs Google Chrome, no app modification):** `figma-cli connect` - Drives Figma running in a **normal Chromium browser** via CDP; the local Figma app is **never patched or modified**. It launches a Chrome/Edge/Brave/Chromium window with remote debugging enabled (dedicated persistent profile, so your Figma login and everyday browser profile are untouched), waits for you to open a design file there, then runs the same fast CDP path as Yolo. Use this when patching the desktop app is undesirable (compliance, no "App Management" permission, locked-down machine). Note: expects Figma Desktop not to be occupying the debug port (9222) at the same time.

**Yolo Mode (Figma Desktop app):** `figma-cli connect --desktop` - Patches Figma Desktop once, fully automatic.

**Safe Mode:** `figma-cli connect --safe` - Plugin-based, no Figma modification. Then: Plugins > Development > FigCli.

**Safe Mode:** `render` and `render-batch` work the same as in Yolo Mode, including text. Use `eval` with the native Figma API only when JSX can't express what you need.

## JSX Syntax (render command)

```jsx
// Layout
flex="row"              // or "col" — DEFAULT is "col", at every nesting depth.
                        //   A Frame lays out identically whether it is the root
                        //   or nested ten levels deep. Cross-axis alignment:
                        //   rows center (icon+text), cols read top-left.
                        //   Explicit justify=/items= always win.
flex="none"             // no auto-layout: children OVERLAP at their x/y (z-stack)
                        //   for spinners (ring+arc), badges on avatars, layered art
gap={16}                // spacing
p={24}                  // padding all sides
px={16} py={8}          // padding x/y
pt={8} pr={16} pb={8} pl={16}

// Alignment
justify="center"        // main axis: start, center, end, between
items="center"          // cross axis: start, center, end

// Size
w={320} h={200}         // fixed
w="fill" h="fill"       // fill parent
minW={100} maxW={500} minH={50} maxH={300}   // real constraints, clamp FILL/HUG

// Appearance
bg="#fff"               // fill color
bg="var:card"           // bind to variable
stroke="#000"           // stroke
strokeWidth={2}         strokeAlign="inside"
opacity={0.8}           blendMode="multiply"

// Corners & Effects
rounded={16}            // all corners
roundedTL={8} roundedTR={8} roundedBL={0} roundedBR={0}
cornerSmoothing={0.6}   // iOS squircle
shadow="4px 4px 12px rgba(0,0,0,0.25)"
blur={8}                overflow="hidden"       rotate={45}

// Native Figma effects (NOISE / TEXTURE / progressive blur / liquid GLASS)
noise="mono"            // film grain — also "duo"/"multi"; noiseDensity/noiseSize/noiseColor/noiseColor2/noiseOpacity
texture={true}          // paper grain — textureSize/textureRadius/textureClip
progressiveBlur={40}    // gradient blur — progressiveBlurDir="down|up|left|right"
glass={true}            // Apple-style liquid glass — glassRefraction/glassDepth/glassRadius/glassDispersion/glassLight/glassLightAngle

// Auto-Layout
wrap={true}             // flow to next row (HORIZONTAL only)
rowGap={12}             // gap between rows
grow={1}                // fill remaining space
stretch={true}          // fill cross-axis
position="absolute" x={12} y={12}  // must have name for x/y

// Text — any installed font family, full weight scale, italic.
// Weights: thin, extralight, light, regular, medium, semibold, bold, extrabold, black
// Missing fonts/styles fall back to Inter automatically.
<Text size={18} weight="bold" color="#000" font="Inter">Hello</Text>
<Text size={24} font="Playfair Display" weight="light" italic={true}>Serif headline</Text>

// Icons (real SVG via Iconify API)
<Icon name="lucide:home" size={20} color="#fff" />
<Icon name="lucide:check" size={14} color="var:primary-foreground" />

// Ellipse / Circle — rings, spinners, donut & pie via arc + innerRadius
<Ellipse w={20} h={20} bg="var:primary" />                               // plain dot
<Ellipse w={32} h={32} innerRadius={0.82} bg="var:muted" />             // ring (donut)
<Ellipse w={32} h={32} arc={90} arcStart={-90} innerRadius={0.82} bg="var:primary" /> // spinner arc / pie slice
// arc = sweep°, arcStart = start° (0 = 3 o'clock, clockwise), innerRadius = 0–1

// Slots (inside components)
<Slot name="Content" flex="col" gap={8} w="fill" />
```

**Common mistakes (the CLI now WARNS about unknown props and suggests the right name):**
```
WRONG                    RIGHT
layout="horizontal"   →  flex="row"
padding={24}          →  p={24}
fill="#fff"           →  bg="#fff"
cornerRadius={12}     →  rounded={12}
fontSize={18}         →  size={18}
fontWeight="bold"     →  weight="bold"
```

---

## Critical Pitfalls

### 0. `w="fill"` needs a parent that isn't hugging that axis

A child can only fill an axis its parent has a size on. If the parent HUGs that
axis, Figma has nothing to resolve against and the child collapses (Figma's own
UI disables "fill container" in this situation). `render` warns when it happens:

```
⚠ 1 auto-layout problem(s):
  "kid" fills width, but its parent "Card" hugs that axis and nothing else sets it
```

```jsx
// BAD: parent hugs width, child has nothing to fill → collapses
<Frame flex="col" p={8}>
  <Frame w="fill" h={20} bg="#3b82f6" />
</Frame>

// GOOD: give the parent a width…
<Frame flex="col" p={8} w={200}>
  <Frame w="fill" h={20} bg="#3b82f6" />
</Frame>

// …or let the child size itself and the parent hug around it
<Frame flex="col" p={8}>
  <Frame w={160} h={20} bg="#3b82f6" />
</Frame>
```

A divider is the exception and does NOT warn: `<Frame w={1} stretch />` in a
hug-height row is correct, because the text siblings set the height.

### 1. Text gets cut off (MOST COMMON BUG)

**Rule:** For text to wrap, BOTH parent AND every Text element need `w="fill"`:

```jsx
// BAD: Text clips to single line
<Frame flex="col" gap={8}>
  <Text size={16} weight="semibold" color="#fff">Long title gets cut off</Text>
  <Text size={14} color="#a1a1aa">Description also cut off</Text>
</Frame>

// GOOD: w="fill" on parent AND ALL text elements
<Frame flex="col" gap={8} w="fill">
  <Text size={16} weight="semibold" color="#fff" w="fill">Long title wraps correctly</Text>
  <Text size={14} color="#a1a1aa" w="fill">Description wraps correctly</Text>
</Frame>
```

This applies to ALL text: titles, descriptions, labels, any multi-word text.

### 2. Toggle switches: use flex, not absolute positioning

```jsx
// ON (knob right)
<Frame w={52} h={28} bg="#3b82f6" rounded={14} flex="row" items="center" p={2} justify="end">
  <Frame w={24} h={24} bg="#fff" rounded={12} />
</Frame>
// OFF (knob left)
<Frame w={52} h={28} bg="#27272a" rounded={14} flex="row" items="center" p={2} justify="start">
  <Frame w={24} h={24} bg="#52525b" rounded={12} />
</Frame>
```

### 3. Buttons need flex for centered text

```jsx
<Frame bg="#3b82f6" px={16} py={10} rounded={10} flex="row" justify="center" items="center">
  <Text color="#fff">Button</Text>
</Frame>
```

### 4. No emojis: use Lucide icons or shapes

```jsx
// BAD: Emojis render inconsistently
<Text>🏠</Text>

// GOOD: Real Lucide icons
<Icon name="lucide:home" size={20} color="#fff" />

// OK: Shape placeholders
<Frame w={20} h={20} rounded={4} stroke="#fff" strokeWidth={2} />
```

### 5. Three-dot menu / Star rating with shapes

```jsx
// Three dots
<Frame flex="row" gap={3} justify="center" items="center">
  <Frame w={4} h={4} bg="#52525b" rounded={2} />
  <Frame w={4} h={4} bg="#52525b" rounded={2} />
  <Frame w={4} h={4} bg="#52525b" rounded={2} />
</Frame>

// Star rating
<Frame flex="row" gap={4}>
  <Frame w={14} h={14} bg="#fbbf24" rounded={2} />
  <Frame w={14} h={14} bg="#fbbf24" rounded={2} />
  <Frame w={14} h={14} bg="#fbbf24" rounded={2} />
</Frame>
```

### 6. Push items to edges (navbar)

```jsx
// justify="between" maps to SPACE_BETWEEN (works on root and nested frames)
<Frame flex="row" justify="between" items="center" w={800}>
  <Frame>Logo</Frame>
  <Frame>Buttons</Frame>
</Frame>

// Alternative for odd layouts: grow spacer
<Frame flex="row" items="center">
  <Frame>Logo</Frame>
  <Frame grow={1} />
  <Frame>Buttons</Frame>
</Frame>
```

### 7. Slots: isSlot does NOT work in eval

Setting `frame.isSlot = true` in eval will NOT create a slot. Use:
```bash
figma-cli slot convert "frame-id" --name "SlotName"
```

---

## Onboarding

1. Run `npm install` silently
2. Offer the connection modes in this order: **Browser (recommended, needs
   Google Chrome)**, Yolo (Figma Desktop app), Safe. Without a preference use Browser.
3. Run `figma-cli connect` (Browser), `--desktop` (Yolo) or `--safe`
   - **Browser mode: tell the designer BEFORE running it.** The command waits
     silently until a design file is open and the designer watches the browser,
     not the chat. Say: "A Google Chrome window opens in a moment. Sign in to Figma
     there and open a design file. I connect by myself as soon as it is open."
     A banner inside the Figma window repeats this while connect waits.
4. When connected, say: "Connected! What would you like to create?"

If permission error (macOS 13+): System Settings > Privacy & Security > App Management > enable your terminal (Full Disk Access alone does not allow patching Figma). Or use Safe Mode: `figma-cli connect --safe`

---

## Other Commands

```bash
figma-cli var visualize              # Show colors on canvas
figma-cli var visualize "primitives" # Filter by collection
figma-cli recreate-url "URL"         # Recreate webpage in Figma
figma-cli screenshot-url "URL"       # Screenshot webpage
figma-cli daemon status              # Check daemon
figma-cli daemon restart             # Restart daemon
```

For eval patterns, layout examples, and Safe Mode templates, see REFERENCE.md.
