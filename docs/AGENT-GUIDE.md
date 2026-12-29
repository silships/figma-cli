# figma-cli agent guide

Topics that only some tasks need. `CLAUDE.md` says when to read which section.

## 🎯 PINNING TO A SPECIFIC COLLECTION (when the user names one)

When the user has multiple variable collections (e.g. `figma`, `cursor`, `airbnb`, `miro`) and asks for variables from **a named one**, you MUST pass `--collection <name>` to `render` / `render-batch`. Otherwise the resolver picks an arbitrary collection (shadcn-priority by default) and `var:primary` ends up resolving against the wrong system.

**Detect the pattern from user wording:**

| User says | Add to the command |
|---|---|
| "use **figma** variables" / "**figma** style" / "**figma** collection" | `--collection figma` |
| "use **airbnb** variables" / "in **airbnb** style" | `--collection airbnb` |
| "**cursor** themed" / "use **cursor** tokens" | `--collection cursor` |
| Generic "use variables" / "themed" (no system named) | use the most-recently-imported collection if known; otherwise ask which one |

**Example — the right command for "create 4 buttons use figma variables collection":**

```bash
figma-cli render-batch '[
  "<Frame name=\"Button Primary\" bg=\"var:primary\" px={20} py={12} rounded={8} flex=\"row\" justify=\"center\" items=\"center\"><Text color=\"var:on-primary\" size={14} weight=\"medium\">Primary</Text></Frame>",
  "<Frame name=\"Button Secondary\" bg=\"var:surface-card\" stroke=\"var:hairline\" strokeWidth={1} px={20} py={12} rounded={8} flex=\"row\" justify=\"center\" items=\"center\"><Text color=\"var:ink\" size={14} weight=\"medium\">Secondary</Text></Frame>",
  "<Frame name=\"Button Outline\" stroke=\"var:hairline-strong\" strokeWidth={1} px={20} py={12} rounded={8} flex=\"row\" justify=\"center\" items=\"center\"><Text color=\"var:ink\" size={14} weight=\"medium\">Outline</Text></Frame>",
  "<Frame name=\"Button Ghost\" px={20} py={12} rounded={8} flex=\"row\" justify=\"center\" items=\"center\"><Text color=\"var:body\" size={14} weight=\"medium\">Ghost</Text></Frame>"
]' --direction row --collection figma
```

That one line is correct, atomic, and produces 4 independent buttons whose `var:` references all resolve against the `figma` collection — not Cursor, not Airbnb. **One call, no fallback to individual `render` invocations needed.**

**Per-attribute override:** `bg="var:cursor:primary"` even forces a specific collection for one binding (useful when mixing systems intentionally).

## DESIGN.md Export (extract)

`figma-cli extract [output.md]` scans the open file and writes a DESIGN.md
(same 12-section format the importer reads — full roundtrip).

- Default = ALL pages, ALL sections. Use `--pages "Button,ActionMenu"` (substring
  match) or `--selection` to scope; `--sections tokens` for tokens-only.
- **Variables:** if the file defines real variable collections, extract captures
  them (true names, all modes incl. light/dark/high-contrast, alias chains) into
  a `## Variables` section + the JSON token block — not just the fills-sampled
  palette. `figma-cli import` recreates those collections (modes + aliases) in
  the target file. Captured in chunks so large systems (1000s of vars) don't
  time out. `--sections variables` for variables-only.
- **`--resolve-remote` (library primitives):** many systems keep their semantic
  tokens local but alias into an ENABLED LIBRARY for the primitives (Primer →
  `base/color/*`, in-house systems → a "Foundations" file). extract can only read
  LOCAL collections, so without this flag those aliases point at nothing and
  `import` recreates the tokens **with no value — everything renders white**.
  `--resolve-remote` captures the library's variables as ordinary collections, so
  the full chain (`button/primary/bgColor/rest → bgColor/success-emphasis →
  base/color/green/5`) survives the roundtrip, per mode.
  Extract WARNS when alias targets are missing, so you know when to re-run with it.
  Use it whenever the file uses an external/shared token library.
- **Auto-split:** when the structure trees alone exceed ~50k tokens (huge files
  like Primer Web), they move to `DESIGN-structure/` automatically and the main
  file stays AI-context-sized. `--split` forces this, `--no-split` prevents it.
- Users speak naturally ("export the design system as markdown") — map intent
  to flags, never make them memorize commands.
- After extraction, summarize what was captured (pages, token counts, skipped
  pages). Don't dump the file contents into chat.
- Re-import with `figma-cli import <file>`.

## Deterministic validation (snapshot / rules / check)

DESIGN.md is prose: an AI has to interpret it, and only a human can say whether
the result is right. `snapshot` / `rules` / `check` are the deterministic half —
they compare NUMBERS and exit non-zero. No model is involved in the verdict, so
they run in CI and cannot be argued with.

```bash
figma-cli snapshot              # → design.json, the canonical contract (COMMIT IT)
figma-cli rules gen             # → rules/*.yaml, one contract per component set
figma-cli check                 # verify the open file against both, exit 1 on failure
figma-cli check --roundtrip     # + prove tokens survive extract → DESIGN.md → import
figma-cli check --json          # machine-readable, for CI
figma-cli check --only rules    # run a single part (snapshot | rules | roundtrip)
```

- **design.json** is canonical: node ids, publish keys and dates are stripped,
  unordered sets sorted, floats rounded, so the SAME system re-extracted or
  re-imported compares byte-identical. Child ORDER is kept (it is design intent).
  Verified on Primer: two runs equal, one added frame → exactly 2 diffs.
- **Drift vs intent:** red means "changed", not "wrong". If the change was
  intended, re-run `snapshot` / `rules gen --force` and review the git diff.
  This is a snapshot test, with the same workflow.
- **rules/*.yaml** enforce what a component PROMISES: complete variant matrix
  (`exhaustive`), axis values, `tokens.fills: bound` (no hardcoded hex),
  geometry within a tolerance, and prototype transitions (`states`) — the actual
  state machine. Generated from the live file, reviewed once, enforced forever.
- **Axes come from Figma's `variantGroupProperties`**, never from the sampled
  variant — the extraction samples ONE child of a set, so deriving axes from it
  would describe a 1×1 matrix and silently enforce nothing.
- **Token binding and transitions cover EVERY variant**, via a separate audit
  eval that aggregates inside Figma and returns only counts (payload is O(sets),
  not O(nodes)). Primer's Button: 576 fills + 144 strokes across 144 variants,
  vs 1 fill when only the sample was measured. Contracts record which coverage
  they were built with (`scope: all-variants` vs `sample-variant`), and `check`
  REFUSES to pass an all-variant contract on sample-only evidence.
- **`--resolve-remote` matters here:** a token bound into an uncaptured library
  cannot be named, so it does NOT count as bound. Pass the flag for both
  `rules gen` and `check` when the system aliases into a shared library.
- **Scope must match:** `check` warns when its `--pages`/`--selection` scope
  differs from the one the contract was taken with (otherwise every other page
  reads as deleted).
- Bumping the snapshot format invalidates old files on purpose — `check` says
  "regenerate" rather than reporting bogus drift.

## Recreating components from a DESIGN.md (HARD RULE)

When asked to rebuild/recreate a component that exists in an extracted
DESIGN.md, **do NOT read the structure markdown by hand** (it's huge and burns
tokens). Use `spec`, which reads the md in code and returns only the
authoritative numbers:

```bash
figma-cli spec ButtonGroup            # axes + values + sample size (compact)
figma-cli spec ButtonGroup --check <nodeId>   # ENFORCE after building (exit 1 on mismatch)
```

- `spec <name>` prints the variant axes, their values, and a sample size. Build
  EXACTLY to those axes — if the spec lists `Variant × Size = 6 variants`, build
  a 6-variant Component Set, never a single node.
- After building, ALWAYS run `spec <name> --check <nodeId>`. It measures the
  built node and enforces three hard rules: (1) a multi-variant component must
  be a `COMPONENT_SET`, (2) the variant property names must match the spec axes,
  (3) the sample variant's HEIGHT must match (±2px) — this is what catches the
  "zu hoch" inflation bug. Width is content-hug and not enforced.
- The check exits non-zero on violation. Treat a non-zero exit as "not done" —
  fix the build and re-check. This keeps fidelity high at near-zero token cost
  (the CLI does the reading and comparing, you only see a short verdict).

## Code Import Sources

`figma-cli import` accepts more than DESIGN.md. Every source converts to a
DESIGN.md internally and then runs through the same variable-creation pipeline:

| Source | What it yields | Example |
|--------|---------------|---------|
| `tailwind.config.js` / `.cjs` / `.ts` | Colors, radii, spacing, font families | `figma-cli import tailwind.config.js` |
| CSS file (globals.css, styles.css) | Custom properties — shadcn HSL triples, `@theme` blocks, oklch | `figma-cli import src/globals.css` |
| tokens.json (W3C / Style Dictionary) | All token types with alias resolution | `figma-cli import tokens.json` |
| Storybook URL or static build dir | Component names + variants ONLY (no tokens) | `figma-cli import http://localhost:6006` |

**Storybook note:** Storybook index.json carries component structure, not design
tokens. The import saves a `DESIGN-storybook.md` and prints component context but
does NOT create Figma variables. Combine with a CSS or Tailwind import for tokens.

**Options:**
- `--save <file>` — write the converted DESIGN.md to a path instead of a temp file
- `--type <type>` — override detection: `tailwind | css | tokens | storybook | designmd`
- `-c, --collection <name>` — variable collection name (passed to import-design-md)

---

## Several files open → pin the target (`FIGMA_FILE`)

The daemon binds to ONE open file, chosen when it starts (the first design tab).
With several files open, commands silently hit the wrong one. Pin it:

```bash
FIGMA_FILE="Primer Check" figma-cli extract DESIGN.md   # substring of the file name
```

The CLI compares the pin against the daemon's bound file and rebinds
automatically when they differ. Figma Slides files work the same way
(`FIGMA_FILE="Team Deck"`). Without a pin a design file always wins over a deck. Verify anytime with `figma-cli eval 'figma.root.name'`.

---

## Slots (Quick Reference)

```bash
figma-cli slot create "Content" --flex col --gap 8 --padding 16
figma-cli slot list
figma-cli slot preferred "Slot#1:2" "comp-id-1" "comp-id-2"
figma-cli slot reset
figma-cli slot convert --name "Actions"    # Convert frame to slot
figma-cli slot add "slot-id" --component "comp-id"
```

JSX: `<Slot name="Content" flex="col" gap={8} w="fill" />` (creates real slot when parent is component)

---

## Motion (Figma Animation, Config 2026 Beta)

Native Figma Motion: keyframe tracks, presets, first-party styles, timelines.
Isolated in the `motion` command namespace. **Beta + rollout-flagged** — if the
user's Figma lacks it, every subcommand exits with a clear "not enabled" message.

```bash
figma-cli motion add <id> --field opacity --keys "0:0, 0.4:1:ease-out"   # N keyframes, 1 property
figma-cli motion add <id> --field fill --from "#ec4899" --to "#22c55e" --dur 0.6  # animate a solid fill
figma-cli motion preset <id> fade-up            # fade-in/fade-up/fade-down/slide-left/slide-right/pop/spin
figma-cli motion stagger <id,id,id> --preset fade-up --step 0.1   # choreograph a sequence
figma-cli motion apply <spec.json>              # multi-node/track/keyframe spec (the power tool)
figma-cli motion style <id> opacity             # Figma's first-party styles (motion styles to list)
figma-cli motion timeline <id> --duration 2     # read/set the frame timeline
figma-cli motion inspect <id>                   # read back tracks/styles/timeline (verification)
figma-cli motion clear <id> [--field opacity] [--styles]
```

- **Fields (aliases):** `opacity, translateX/Y, scale, rotate, radius, width, height, strokeWeight, gap, fill, stroke`. Transform fields are additive (neutral 0, scale 1); others replace. `scale` is a VECTOR (scalar expands to both axes).
- **Easing (aliases):** `ease-out, ease-in, ease-in-out, gentle, quick, spring, spring(0.6), cubic(x1,y1,x2,y2), linear, hold`.
- **Node targeting:** motion can't animate a top-level frame. A frame id auto-descends into its single child (prints "via …"); with multiple children it errors and lists them, so animate the **child** ids (from `find`/`canvas info`).
- **`apply` spec:** `{ "duration": 1.2, "tracks": [ { "node":"12:5", "field":"opacity", "keys":[{"t":0,"v":0},{"t":0.4,"v":1,"ease":"ease-out"}] }, … ] }`. Omit `duration` to auto-fit the last keyframe; it's never shortened.
- **Verify by numbers, not video:** `motion inspect` reads tracks back (same philosophy as `spec --check`). Real motion preview is a server-side video export, outside the Plugin API — don't attempt it in the CLI.

### ⚠️ Known limitation: Figma Motion pairs the animated frame (Beta)

In the current Figma Desktop Motion Beta (build 126.6.x), `applyManualKeyframeTrack`
often makes Figma **duplicate the timeline-owner top-level frame** — after animating,
you may see TWO frames of the same name where you expect one (proven: page-child
count 1→2 inside a single eval). This is Figma's own behavior, not a figma-cli bug
(Figma's Motion docs don't mention it), and it is **not deterministic** — sometimes
it happens, sometimes not, and re-running any `motion` command on an already-animated
frame can trigger it.

- **The two frames are a LINKED PAIR — do NOT try to delete the "duplicate".**
  Removing it also destroys the original (the animated node becomes invalid), so any
  auto-dedup is impossible. `figma-cli` intentionally does NOT clean this up.
- **It's cosmetically harmless:** the pair is stacked at identical coordinates, so on
  the canvas and in Presentation mode it reads as ONE clean animation. The extra frame
  is only visible in the Layers panel.
- **Practical advice:** apply the animation ONCE and don't re-run `motion` commands on
  the same frame (each extra call risks another pair). Don't fight it — it's a Figma
  Beta artifact that should resolve when Figma stabilizes Motion.
- **Root cause of the *inconsistent multiplying* was separate** — a daemon race that
  spawned multiple daemons (fixed). If you ever see MORE than a clean pair (3-4 copies,
  0 after delete), check `ps aux | grep [d]aemon.js | wc -l` is 1.

## Variant Sets (Frames or Components → Component Set)

When a user has N frames (or N components) that should become one component with variants, use `variants from`. It auto-promotes any FRAMEs to COMPONENTs, renames them `Property=Value` so Figma derives exactly one variant property, then calls `figma.combineAsVariants`. The result is a real Component Set you can swap variants on in the right panel.

```bash
# Frames → variant set in one call
figma-cli variants from 1:2,1:3,1:4 \
  --property Size --values Small,Medium,Large --name Button

# Works for any property axis: state, color, density, intent
figma-cli variants from 5:10,5:11 --property State --values Default,Hover
```

**Multi-axis sets (`--multi`) — the real-design-system case.** One property is
rarely enough: a Button is `variant × size × state × alignContent`. With
`--multi` each node KEEPS its own `prop=value, prop2=value2` name and Figma
derives every axis from it. Render the variants with those names, then combine:

```bash
# 1. render each variant named with its axes (any number of axes)
figma-cli render-batch '["<Frame name=\"variant=primary, size=small, state=rest\" …>…</Frame>", …]' --as-component

# 2. combine — "auto" picks up every page-level node named prop=value,
#    so you never paste 144 ids into a shell command
figma-cli variants from auto --multi --name Button
```

`<ids>` accepts a comma list, `selection` (current Figma selection) or `auto`.
The command validates BEFORE touching the file: all nodes must share the same
axis names and every combination must be unique — it fails with the exact
mismatch instead of letting Figma invent bogus "Property 1" axes.

**When NOT to use it:**
- One frame that should just become a single component → use `node to-component`.
- Components that are already inside a Component Set → already done.
- You want to swap variant axes / rename an existing property → use `prop` subcommands.

**Naming gotcha:** the variant *property* name lives only on the property (`Size`, `State`, …). Don't prefix the values with the component name — `--values Button-Small,Button-Medium` would create variants literally named that.

---
