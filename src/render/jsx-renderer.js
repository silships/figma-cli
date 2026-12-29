// Item tree -> Plugin API code for a whole render.
import { resolveLeafSizing, resolveRootFill } from '../lib/fill-sizing.js';
import { HELPERS_SOURCE, RESET_NOTES } from '../lib/figma-helpers.js';
import { UNWRAP_ROOT } from './jsx-source.js';
import { PaintCode } from './paint-code.js';

/** catch clause that reports a property Figma refused instead of hiding it. */
const noteFailure = (what) =>
  `catch (e) { globalThis.__figHelpers.note(${JSON.stringify(`could not set ${what}: `)} + e.message); }`;

/**
 * Visible fallback colors for shadcn semantic token names (Zinc light theme).
 * When a `var:` reference can't be resolved (e.g. the user never loaded any
 * variables, which is a totally valid choice), the renderer used to fall back
 * to opaque grey — which made shadcn components render as grey blocks with
 * invisible same-grey text. Falling back to the real default value instead
 * means components look correct WITHOUT forcing anyone to load a token set.
 * Values are 0–1 rgb floats (hex / 255).
 */
const SEMANTIC_VAR_DEFAULTS = {
  background: { r: 1, g: 1, b: 1 },
  foreground: { r: 0.039, g: 0.039, b: 0.043 },
  card: { r: 1, g: 1, b: 1 },
  'card-foreground': { r: 0.039, g: 0.039, b: 0.043 },
  popover: { r: 1, g: 1, b: 1 },
  'popover-foreground': { r: 0.039, g: 0.039, b: 0.043 },
  primary: { r: 0.094, g: 0.094, b: 0.106 },
  'primary-foreground': { r: 0.98, g: 0.98, b: 0.98 },
  secondary: { r: 0.957, g: 0.957, b: 0.961 },
  'secondary-foreground': { r: 0.094, g: 0.094, b: 0.106 },
  muted: { r: 0.957, g: 0.957, b: 0.961 },
  'muted-foreground': { r: 0.443, g: 0.443, b: 0.478 },
  accent: { r: 0.957, g: 0.957, b: 0.961 },
  'accent-foreground': { r: 0.094, g: 0.094, b: 0.106 },
  destructive: { r: 0.937, g: 0.267, b: 0.267 },
  'destructive-foreground': { r: 0.98, g: 0.98, b: 0.98 },
  border: { r: 0.894, g: 0.894, b: 0.906 },
  input: { r: 0.894, g: 0.894, b: 0.906 },
  ring: { r: 0.094, g: 0.094, b: 0.106 },
};

/**
 * Default layout direction for a Frame that doesn't say `flex`.
 *
 * The root path defaulted to 'col' and the nested path to 'row', so the SAME
 * `<Frame>` stacked its children vertically at the top level and laid them out
 * horizontally one level down. Direction silently depending on nesting depth is
 * the worst of the auto-layout footguns; both paths now read this constant.
 * 'col' is the safe default: children stack instead of colliding sideways.
 */
export const DEFAULT_FLEX = 'col';

const ALIGN_MAP = { start: 'MIN', center: 'CENTER', end: 'MAX', stretch: 'STRETCH' };
const JUSTIFY_MAP = { start: 'MIN', center: 'CENTER', end: 'MAX', between: 'SPACE_BETWEEN' };

/**
 * Resolve auto-layout alignment for ONE frame, at ANY nesting depth.
 *
 * Depth must never change layout. The root and nested code paths used to
 * default differently (root: MIN/MIN, nested: CENTER/CENTER via a flat
 * `|| 'CENTER'`), so the same JSX laid out differently depending on how deep
 * it sat — the single biggest source of "auto-layout is behaving weirdly".
 *
 * The one deliberate asymmetry is kept, and now applies everywhere:
 * a ROW centers its cross axis, because vertically centering icon+text in a
 * row is almost always what's wanted. Columns read top-left, like Figma.
 *
 * A frame with NO `flex` renders as VERTICAL (see layoutMode), so it must be
 * treated as a column here too — treating it as a row is what made plain
 * wrapper frames silently center their children.
 */
export function resolveAlign(flex, item = {}) {
  const isRow = flex === 'row' || flex === 'horizontal';
  const align = item.items || item.align || (isRow ? 'center' : 'start');
  const justify = item.justify || 'start';
  return {
    alignVal: ALIGN_MAP[align] || (isRow ? 'CENTER' : 'MIN'),
    justifyVal: JUSTIFY_MAP[justify] || ALIGN_MAP[justify] || 'MIN',
  };
}

/**
 * `minW`/`maxW`/`minH`/`maxH` were accepted as known props but never applied —
 * a silent no-op, the same class of footgun `stretch` used to be. Figma exposes
 * them as real constraints on auto-layout nodes, so emit them.
 *
 * Applied AFTER sizing so the clamp wins over FILL/HUG, guarded per property
 * because Figma throws on unsupported node types instead of ignoring the set.
 */
/**
 * Runtime prelude: report a child that FILLs an axis its parent HUGs.
 *
 * Figma's UI won't let you do this — "fill container" is disabled when the
 * parent hugs — but the Plugin API accepts it and resolves it to nothing, so
 * the element silently collapses and vanishes from the design. It is the most
 * common auto-layout failure and it leaves no error behind, which is exactly
 * why it kept getting rediscovered.
 *
 * Emitted once per render, used only by children that actually FILL.
 */
export const LAYOUT_WARN_PRELUDE = `
        {
          // Redefined on EVERY render, deliberately. Figma's globalThis persists
          // between evals, so an "install once" guard would pin whichever
          // version happened to run first in that Figma session — a stale
          // definition surviving a code change is exactly the kind of ghost that
          // wastes an afternoon.
          globalThis.__layoutWarnings = [];
          globalThis.__figHugPending = [];
          // Only RECORD here. Children are created in order, so later siblings
          // do not exist yet and judging now would flag the first child of every
          // row. __figHugFlush() runs once the tree is complete.
          globalThis.__figHugWarn = (child, axis) => {
            globalThis.__figHugPending.push({ child, axis });
          };
          globalThis.__figHugFlush = () => {
            for (const { child, axis } of globalThis.__figHugPending || []) {
              try {
                const p = child.parent;
                if (!p || !p.layoutMode || p.layoutMode === 'NONE') continue;
                // Which sizing mode governs an axis depends on the parent's
                // direction: for a VERTICAL parent width is the counter axis,
                // for HORIZONTAL it is the primary axis.
                const isPrimary = (axis === 'H') === (p.layoutMode === 'HORIZONTAL');
                const mode = isPrimary ? p.primaryAxisSizingMode : p.counterAxisSizingMode;
                if (mode !== 'AUTO') continue;
                // A hugging parent is only a problem when NOTHING establishes
                // the axis. A divider filling the height of a hug-height row is
                // correct: the text siblings set the height and the rule matches
                // it. Warn only when every child defers, so the size is circular
                // and Figma resolves it to the seed — a collapsed, invisible node.
                const sizingOf = (n) => (axis === 'H' ? n.layoutSizingHorizontal : n.layoutSizingVertical);
                // Stretched cards in a hug-height row are fine too: on the
                // counter axis an auto-layout child with content sizes itself
                // and the row takes the tallest one (equal-height cards).
                const hasContent = (n) => !isPrimary && n.layoutMode && n.layoutMode !== 'NONE' && n.children && n.children.length > 0;
                const anchored = p.children.some((c) => (c !== child && sizingOf(c) !== 'FILL') || hasContent(c));
                if (anchored) continue;
                globalThis.__layoutWarnings.push(
                  '"' + child.name + '" fills ' + (axis === 'H' ? 'width' : 'height') +
                  ', but its parent "' + p.name + '" hugs that axis and nothing else sets it'
                );
              } catch (e) {}
            }
            globalThis.__figHugPending = [];
          };
        }`;

export function generateMinMaxCode(varName, item = {}) {
  const num = (v) => {
    if (v === undefined || v === null || v === '') return null;
    const n = Number(String(v).replace(/px$/, ''));
    return Number.isFinite(n) && n >= 0 ? n : null;
  };
  const pairs = [
    ['minWidth', num(item.minW !== undefined ? item.minW : item.minWidth)],
    ['maxWidth', num(item.maxW !== undefined ? item.maxW : item.maxWidth)],
    ['minHeight', num(item.minH !== undefined ? item.minH : item.minHeight)],
    ['maxHeight', num(item.maxH !== undefined ? item.maxH : item.maxHeight)],
  ].filter(([, v]) => v !== null);
  if (!pairs.length) return '';
  return pairs
    .map(([prop, v]) => `try { ${varName}.${prop} = ${v}; } catch (e) {}`)
    .join('\n        ');
}

// Generated into every render that uses variables: a key that changes as soon
// as a variable or collection is added, removed or a collection is renamed, so
// the cached variables never hide a new one. About 1 ms, reading them all 5 ms.
const VARS_KEY_CODE = "const __varsKey = (await figma.variables.getLocalVariableCollectionsAsync()).map(c => c.id + c.name + c.variableIds.join()).join('|');";

export class JsxRenderer extends PaintCode {
  constructor() {
    super();
    // Optional: pin var:<name> resolution to a single Variable Collection.
    // Set via setCollection() or directly. Per-attribute `var:collection:name`
    // in JSX overrides this. nullish = use the global "shadcn first, then any"
    // fallback in the var-cache loader.
    this.collectionFilter = null;
    // Opt-in (render --auto-style): give a <Text> without textStyle= the file's
    // text style when exactly one matches its size and weight.
    this.autoTextStyle = false;
  }

  /** Turn automatic text-style matching on or off (textStyle= always applies). */
  setAutoTextStyle(on) {
    this.autoTextStyle = on === true;
  }

  /** Pin variable lookups to a specific collection (by case-insensitive name match). */
  setCollection(name) {
    this.collectionFilter = name || null;
  }

  /**
   * Parse multiple JSX strings into a SINGLE eval call (10x faster)
   * Returns code that creates all frames and returns array of { id, name }
   */
  async parseJSXBatch(jsxArray, options = {}) {
    const gap = options.gap || 40;
    const vertical = options.vertical || false;

    // Parse each JSX to get props and children
    const parsed = jsxArray.map(jsx => this.parseRoot(jsx));

    // Pre-fetch any icon SVGs used in any frame (shared child generator
    // renders real Iconify SVGs, falling back to placeholders offline)
    const iconSvgMap = await this.prefetchIconSvgs(parsed.flatMap(p => p.children));
    await this.prefetchImages(parsed.flatMap(p => [p.props, ...p.children]));

    // Collect all fonts needed ({ family, style } pairs, deduped)
    const allFontMap = new Map();
    const allFonts = [];
    let anyUsesVars = false;

    parsed.forEach(({ props, children }) => {
      const bg = props.bg || props.fill || null;
      const stroke = props.stroke || null;
      if (this.isVarRef(bg)) anyUsesVars = true;
      if (stroke && this.isVarRef(stroke)) anyUsesVars = true;

      const collected = this.collectFontsAndVarUsage(children);
      collected.fonts.forEach(f => {
        const key = f.family + '/' + f.style;
        if (!allFontMap.has(key)) { allFontMap.set(key, f); allFonts.push(f); }
      });
      if (collected.usesVars) anyUsesVars = true;
    });

    // Font caching: only load fonts not yet loaded in this session
    const fontLoads = this.generateFontLoadCode(allFonts);

    // Variable caching: reuse loaded vars across calls.
    // Loads ALL local variables in a single batched call (Figma's
    // getLocalVariablesAsync), then sorts shadcn-first so its names win when
    // multiple collections define the same token. Avoids N round-trips
    // when a user imports a Carbon / Material / DESIGN.md system with ~100
    // variables — the per-id loop made renders feel like a hang.
    // Resolve collection filter (case-insensitive substring), evaluated in
    // the host (we know the user-passed string here). Becomes a fixed set of
    // collection IDs that the Plugin-side resolver will restrict itself to.
    const colFilter = this.collectionFilter;
    const varLoadCode = anyUsesVars ? `
      // Compose the "collection scope" once per cache window. When a filter
      // is active, ONLY variables from collections whose name matches the
      // filter make it into the cache — every other token resolves to
      // "missing", which is correct: the caller chose this scope.
      ${VARS_KEY_CODE}
      if (!globalThis.__varsCache || globalThis.__varsCacheKey !== __varsKey || globalThis.__varsCacheFilter !== ${JSON.stringify(colFilter)} ||
          Date.now() - (globalThis.__varsCacheTime || 0) > 30000) {
        const [collections, allVars] = await Promise.all([
          figma.variables.getLocalVariableCollectionsAsync(),
          figma.variables.getLocalVariablesAsync(),
        ]);
        const filter = ${JSON.stringify(colFilter)};
        const shadcnColIds = new Set(
          collections.filter(c => c.name.startsWith('shadcn')).map(c => c.id)
        );
        let scopedColIds = null;
        if (filter) {
          const fl = filter.toLowerCase();
          const scoped = collections.filter(c =>
            c.name.toLowerCase() === fl || c.name.toLowerCase().includes(fl)
          );
          scopedColIds = new Set(scoped.map(c => c.id));
        }
        globalThis.__varsCache = {};
        // Register a variable under its full name AND under its "tail" name
        // (the part after the last "/" in a slash-grouped name). So a token
        // named "colors/primary" can be resolved as either var:primary or
        // var:colors/primary. The full name always wins if both exist.
        const register = (v) => {
          if (!globalThis.__varsCache[v.name]) globalThis.__varsCache[v.name] = v;
          const slash = v.name.lastIndexOf('/');
          if (slash >= 0) {
            const tail = v.name.slice(slash + 1);
            if (tail && !globalThis.__varsCache[tail]) globalThis.__varsCache[tail] = v;
          }
        };
        if (scopedColIds) {
          for (const v of allVars) {
            if (scopedColIds.has(v.variableCollectionId)) register(v);
          }
        } else {
          for (const v of allVars) {
            if (shadcnColIds.has(v.variableCollectionId)) register(v);
          }
          for (const v of allVars) {
            if (!shadcnColIds.has(v.variableCollectionId)) register(v);
          }
        }
        // Also stash collection-name → id map for the var:collection:name
        // per-attribute override syntax. Same tail-aliasing applies.
        globalThis.__varsByCollection = {};
        for (const v of allVars) {
          const col = collections.find(c => c.id === v.variableCollectionId);
          if (!col) continue;
          const colKey = col.name.toLowerCase() + ':';
          globalThis.__varsByCollection[colKey + v.name] = v;
          const slash = v.name.lastIndexOf('/');
          if (slash >= 0) {
            const tail = v.name.slice(slash + 1);
            const alias = colKey + tail;
            if (tail && !globalThis.__varsByCollection[alias]) globalThis.__varsByCollection[alias] = v;
          }
        }
        globalThis.__varsCacheTime = Date.now();
        globalThis.__varsCacheKey = __varsKey;
        globalThis.__varsCacheFilter = filter;
      }
      const vars = globalThis.__varsCache;
      const varsByCollection = globalThis.__varsByCollection || {};
      // Lookup helper for the per-attr "var:collection:name" syntax. Falls
      // back to the scoped cache if the qualified key isn't found.
      const lookupVar = (key) => {
        if (key.includes(':')) {
          const [colName, varName] = key.split(':', 2);
          return varsByCollection[colName.toLowerCase() + ':' + varName] || vars[varName];
        }
        return vars[key];
      };
      // Collect names that callers asked for but didn't resolve so we can
      // surface them at the end instead of silently rendering grey.
      globalThis.__unresolvedVars = globalThis.__unresolvedVars || new Set();
      const __varDefaults = ${JSON.stringify(SEMANTIC_VAR_DEFAULTS)};
      const __defaultColor = (requestedKey) => {
        if (!requestedKey) return null;
        let k = String(requestedKey);
        const c = k.lastIndexOf(':'); if (c >= 0) k = k.slice(c + 1);
        const s = k.lastIndexOf('/'); if (s >= 0) k = k.slice(s + 1);
        return __varDefaults[k] || null;
      };
      const boundFill = (variable, requestedKey) => {
        if (!variable) {
          if (requestedKey) globalThis.__unresolvedVars.add(requestedKey);
          // No variable loaded for this name. Fall back to the semantic token's
          // real default color so the component stays VISIBLE (grey-on-grey made
          // text disappear). Unknown names still get neutral grey.
          return { type: 'SOLID', color: __defaultColor(requestedKey) || { r: 0.5, g: 0.5, b: 0.5 } };
        }
        return figma.variables.setBoundVariableForPaint(
          { type: 'SOLID', color: { r: 0.5, g: 0.5, b: 0.5 } }, 'color', variable
        );
      };
    ` : '';

    // Generate code for each frame
    const framesCodes = parsed.map(({ props, children }, frameIdx) => {
      const name = props.name || 'Frame';
      // "fill" / "hug" are sizing keywords that only make sense for nested
      // elements under an auto-layout parent. At top-level there's no parent
      // to fill against, so we ignore them and fall back to a sensible
      // numeric default. Without this filter, `w="fill"` interpolated raw
      // into `resize(fill, …)` → ReferenceError.
      const isNumeric = v => v !== undefined && v !== 'fill' && v !== 'hug';
      const rawW = isNumeric(props.w) ? props.w : isNumeric(props.width) ? props.width : undefined;
      const rawH = isNumeric(props.h) ? props.h : isNumeric(props.height) ? props.height : undefined;
      const hasExplicitWidth = rawW !== undefined;
      const width = rawW !== undefined ? rawW : 320;
      const hasExplicitHeight = rawH !== undefined;
      const height = rawH !== undefined ? rawH : 200;
      const bg = props.bg || props.fill || null;
      const stroke = props.stroke || null;
      const rounded = props.rounded || props.radius || 0;
      const flex = props.flex || DEFAULT_FLEX;
      const itemGap = props.gap || 0;
      const p = props.p || props.padding || 0;
      const px = props.px || p;
      const py = props.py || p;
      // pt/pr/pb/pl override one side, same as on nested frames. They used to
      // be dropped on the root, so agents had to patch padding with eval.
      const side = (v, d) => v !== undefined ? Number(v) : d;
      const pt = side(props.pt, py), pb = side(props.pb, py), pl = side(props.pl, px), pr = side(props.pr, px);
      const wrap = props.wrap === true || props.wrap === 'true';
      const wrapGap = Number(props.wrapGap || props.rowGap || props.counterAxisSpacing || 0);
      const hug = props.hug || '';
      // Generic node-level visuals that just need straight property
      // assignment. Reading these here means callers can drop opacity / lock
      // / visible on any frame without us having to thread each through the
      // whole code-gen pipeline.
      const opacity = props.opacity !== undefined ? Number(props.opacity) : null;
      const visible = props.visible === false || props.visible === 'false' ? false : null;
      const locked = props.locked === true || props.locked === 'true' ? true : null;
      const hugWidth = hug === 'both' || hug === 'w' || hug === 'width';
      const hugHeight = hug === 'both' || hug === 'h' || hug === 'height';
      const clip = props.clip === 'true' || props.clip === true;

      const { alignVal, justifyVal } = resolveAlign(flex, props);

      const fillCode = this.generateFillCode(bg, `f${frameIdx}`);
      const strokeCode = stroke ? this.generateStrokeCode(stroke, `f${frameIdx}`, props.strokeWidth || 1, props.strokeAlign || null) : { code: '' };
      const effectsCode = this.generateEffectsCode(props, `f${frameIdx}`);
      const imageCode = props.image ? this.generateImageFillCode(props.image, `f${frameIdx}`, props.imageScale) : '';

      const childCode = this.generateChildrenCode(children, `f${frameIdx}`, flex, { counter: { value: 0 }, prefix: `${frameIdx}_`, iconSvgMap, autoTextStyle: this.autoTextStyle }, props.items || props.align || null);

      return `
        const f${frameIdx} = figma.createFrame();
        f${frameIdx}.name = ${JSON.stringify(name)};
        f${frameIdx}.resize(${width}, ${height});
        f${frameIdx}.x = posX;
        f${frameIdx}.y = posY;
        f${frameIdx}.cornerRadius = ${rounded};
        ${fillCode.code}
        ${strokeCode.code}
        ${effectsCode}
        ${imageCode}
        f${frameIdx}.layoutMode = '${flex === 'none' || flex === 'stack' || flex === 'free' ? 'NONE' : (flex === 'row' ? 'HORIZONTAL' : 'VERTICAL')}';
        // Figma switches 'include strokes in layout' on when auto-layout is set by code; the editor keeps it off. Match the editor so fill children span the full width.
        try { f${frameIdx}.strokesIncludedInLayout = false; } catch (e) {}
        ${flex === 'none' || flex === 'stack' || flex === 'free' ? '' : `${wrap && flex === 'row' ? `f${frameIdx}.layoutWrap = 'WRAP';` : ''}
        f${frameIdx}.itemSpacing = ${itemGap};
        f${frameIdx}.paddingTop = ${pt};
        f${frameIdx}.paddingBottom = ${pb};
        f${frameIdx}.paddingLeft = ${pl};
        f${frameIdx}.paddingRight = ${pr};
        f${frameIdx}.primaryAxisAlignItems = '${justifyVal}';
        f${frameIdx}.counterAxisAlignItems = '${alignVal}';
        f${frameIdx}.primaryAxisSizingMode = '${flex === 'col' ? (hugHeight || !hasExplicitHeight ? 'AUTO' : 'FIXED') : (hugWidth || !hasExplicitWidth ? 'AUTO' : 'FIXED')}';
        f${frameIdx}.counterAxisSizingMode = '${flex === 'col' ? (hugWidth || !hasExplicitWidth ? 'AUTO' : 'FIXED') : (hugHeight || !hasExplicitHeight ? 'AUTO' : 'FIXED')}';
        ${wrap && flex === 'row' && wrapGap > 0 ? `f${frameIdx}.counterAxisSpacing = ${wrapGap};` : ''}`}
        ${generateMinMaxCode(`f${frameIdx}`, props)}
        f${frameIdx}.clipsContent = ${clip};
        ${opacity !== null ? `f${frameIdx}.opacity = ${opacity};` : ''}
        ${visible === false ? `f${frameIdx}.visible = false;` : ''}
        ${locked === true ? `f${frameIdx}.locked = true;` : ''}
        ${childCode}
        results.push({ id: f${frameIdx}.id, name: f${frameIdx}.name, width: f${frameIdx}.width, height: f${frameIdx}.height });
        ${vertical ? `posY += f${frameIdx}.height + ${gap};` : `posX += f${frameIdx}.width + ${gap};`}
      `;
    }).join('\n');

    return `
      (async function() {
        ${HELPERS_SOURCE}
        ${RESET_NOTES}
        ${fontLoads}
        ${LAYOUT_WARN_PRELUDE}
        ${varLoadCode}

        // Calculate start position
        let posX = 0, posY = 100;
        const children = figma.currentPage.children;
        if (children.length > 0) {
          let maxRight = 0;
          children.forEach(n => {
            const right = n.x + (n.width || 0);
            if (right > maxRight) maxRight = right;
          });
          posX = Math.round(maxRight + 100);
        }

        const results = [];
        let __currentNode = '';
        ${framesCodes}
        // Surface unresolved var: references back to the caller. Array-prop
        // shorthand is lost by JSON.stringify, so wrap in an object when we
        // have warnings — caller unwraps. Backwards-compatible: plain success
        // still returns the array directly.
        const unresolved = globalThis.__unresolvedVars
          ? [...globalThis.__unresolvedVars].sort() : [];
        globalThis.__unresolvedVars = new Set();
        if (globalThis.__figHugFlush) globalThis.__figHugFlush();
        const layoutWarnings = globalThis.__layoutWarnings || [];
        globalThis.__layoutWarnings = [];
        const notes = globalThis.__figNotes ? [...globalThis.__figNotes] : [];
        for (const r of results) {
          const f = await figma.getNodeByIdAsync(r.id);
          if (!f) continue;
          const k = ${UNWRAP_ROOT('f')};
          if (k !== f) { r.id = k.id; r.name = k.name; r.width = k.width; r.height = k.height; }
        }
        for (const r of results) {
          try { const n = await figma.getNodeByIdAsync(r.id); if (n) r.summary = await globalThis.__figHelpers.describe(n, 2, 12); } catch (e) {}
        }
        return (unresolved.length > 0 || layoutWarnings.length > 0 || notes.length > 0)
          ? { frames: results, unresolved, layoutWarnings, notes }
          : results;
      })()
    `;
  }

  /** Turn JSX into Plugin API code. opts: { x, y, parent } placement. */
  async parseJSX(jsx, opts = {}) {
    const { props, children } = this.parseRoot(jsx);

    // Pre-fetch any icon SVGs and images before code generation
    const iconSvgMap = await this.prefetchIconSvgs(children);
    await this.prefetchImages([props, ...children]);

    return this.generateCode(props, children, iconSvgMap, opts);
  }

  /**
   * Collect all icon names from parsed children tree
   */
  collectIconNames(items) {
    const names = new Set();
    for (const item of items) {
      if (item._type === 'icon' && item.name && item.name.includes(':')) {
        names.add(item.name);
      }
      if (item._children) {
        for (const n of this.collectIconNames(item._children)) {
          names.add(n);
        }
      }
    }
    return names;
  }

  /**
   * Pre-fetch SVGs for all icons in the tree from Iconify API
   * Returns map: { "lucide:chevron-left": "<svg...>" }
   */
  async prefetchIconSvgs(children) {
    const iconNames = this.collectIconNames(children);
    if (iconNames.size === 0) return {};

    // Icons are cached on disk: a flaky network used to turn them into grey
    // placeholder squares, and an agent only noticed on the screenshot.
    const { mkdirSync, readFileSync: readF, writeFileSync: writeF, existsSync: exists } = await import('fs');
    const { join: pjoin } = await import('path');
    const { homedir } = await import('os');
    const cacheDir = pjoin(homedir(), '.figma-ds-cli', 'icons');
    const svgMap = {};
    const fileOf = (prefix, name) => pjoin(cacheDir, `${prefix}__${name}.svg`.replace(/[^a-z0-9_.-]/gi, '_'));
    const save = (iconName, svg) => { svgMap[iconName] = svg; const [pre, nm] = iconName.split(':'); try { mkdirSync(cacheDir, { recursive: true }); writeF(fileOf(pre, nm), svg); } catch (e) {} };
    // 1. disk cache
    for (const iconName of iconNames) {
      const [prefix, name] = iconName.split(':');
      try { const f = fileOf(prefix, name); if (exists(f)) svgMap[iconName] = readF(f, 'utf8'); } catch (e) {}
    }
    // 2. one request per icon set for everything still missing (Iconify's JSON
    //    API), instead of one request per icon that can each fail on a bad network
    const byPrefix = {};
    for (const iconName of iconNames) if (!svgMap[iconName]) { const [prefix, name] = iconName.split(':'); (byPrefix[prefix] = byPrefix[prefix] || []).push(name); }
    await Promise.all(Object.entries(byPrefix).map(async ([prefix, names]) => {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const res = await fetch(`https://api.iconify.design/${prefix}.json?icons=${names.map(encodeURIComponent).join(',')}`, { signal: AbortSignal.timeout(8000) });
          if (!res.ok) continue;
          const set = await res.json();
          for (const name of names) {
            const real = (set.aliases && set.aliases[name] && set.aliases[name].parent) || name;
            const icon = set.icons && set.icons[real];
            if (!icon) continue;
            const w = icon.width || set.width || 24, h = icon.height || set.height || 24;
            save(`${prefix}:${name}`, `<svg xmlns="http://www.w3.org/2000/svg" width="24" height="24" viewBox="0 0 ${w} ${h}">${icon.body}</svg>`);
          }
          return;
        } catch (e) { /* retry once */ }
      }
    }));
    // 3. per-icon endpoint for anything the bulk call did not return
    const fetches = [...iconNames].filter(n => !svgMap[n]).map(async (iconName) => {
      const [prefix, name] = iconName.split(':');
      for (let attempt = 0; attempt < 2 && !svgMap[iconName]; attempt++) {
        try {
          const response = await fetch(`https://api.iconify.design/${prefix}/${name}.svg?width=24&height=24`, { signal: AbortSignal.timeout(8000) });
          if (response.ok) {
            const svg = await response.text();
            if (svg.startsWith('<svg')) save(iconName, svg);
          } else if (response.status === 404) break;
        } catch (e) { /* retry once, then placeholder with a note */ }
      }
    });
    await Promise.all(fetches);
    return svgMap;
  }

  /**
   * Download every image="https://..." / <Image src> in the tree on the CLI side
   * and hand Figma the bytes. figma.createImageAsync(url) runs under the network
   * rules of whatever plugin context the code lands in (an open plugin's
   * allowedDomains), so it fails for most URLs; createImage(bytes) never does.
   */
  async prefetchImages(nodes) {
    const urls = new Set();
    const walk = (n) => {
      if (!n) return;
      for (const u of [n.image, n._type === 'image' ? n.src : null]) if (typeof u === 'string' && /^https?:\/\//.test(u)) urls.add(u);
      (n._children || []).forEach(walk);
    };
    nodes.forEach(walk);
    this._imageData = this._imageData || {};
    await Promise.all([...urls].map(async (u) => {
      if (this._imageData[u]) return;
      try {
        const res = await fetch(u, { signal: AbortSignal.timeout(15000) });
        if (res.ok) this._imageData[u] = Buffer.from(await res.arrayBuffer()).toString('base64');
      } catch (e) { /* falls back to createImageAsync inside Figma */ }
    }));
  }

  /**
   * Walk a parsed child tree and collect required font styles plus whether
   * any var: reference is used. Shared by single render and batch render so
   * both load the same fonts and detect vars in the same places (including
   * icon colors and slot children, which the old batch collector missed).
   */
  /**
   * Map a JSX weight (+ italic flag) to a Figma font style name.
   * Full scale: thin..black, with italic variants ("Bold Italic").
   */
  weightToStyle(weight, italic) {
    const map = {
      thin: 'Thin', hairline: 'Thin',
      extralight: 'Extra Light', ultralight: 'Extra Light',
      light: 'Light',
      regular: 'Regular', normal: 'Regular',
      medium: 'Medium',
      semibold: 'Semi Bold', demibold: 'Semi Bold',
      bold: 'Bold',
      extrabold: 'Extra Bold', ultrabold: 'Extra Bold',
      black: 'Black', heavy: 'Black',
    };
    // CSS numbers (weight={600}) and spellings like "semi-bold" / "Extra Bold"
    // used to fall back to Regular without a word.
    const NUM = { 100: 'Thin', 200: 'Extra Light', 300: 'Light', 400: 'Regular', 500: 'Medium', 600: 'Semi Bold', 700: 'Bold', 800: 'Extra Bold', 900: 'Black' };
    const raw = String(weight ?? 'regular').trim();
    const n = Number(raw);
    const base = Number.isFinite(n) && raw !== ''
      ? NUM[Math.min(900, Math.max(100, Math.round(n / 100) * 100))]
      : map[raw.toLowerCase().replace(/[^a-z]/g, '')] || 'Regular';
    const isItalic = italic === true || italic === 'true';
    if (isItalic) return base === 'Regular' ? 'Italic' : base + ' Italic';
    return base;
  }

  collectFontsAndVarUsage(items) {
    const fontMap = new Map(); // 'family/style' -> { family, style }
    let usesVars = false;
    const check = (v) => { if (this.isVarRef(v)) usesVars = true; };
    const walk = (list) => {
      list.forEach(item => {
        if (item._type === 'text') {
          const family = item.font || 'Inter';
          const style = this.weightToStyle(item.weight, item.italic);
          fontMap.set(family + '/' + style, { family, style });
          check(item.color || '#000000');
          if (Array.isArray(item._runs)) {
            item._runs.forEach(r => {
              const st = r.style || {};
              if (st.weight !== undefined || st.italic !== undefined) {
                const rStyle = this.weightToStyle(
                  st.weight !== undefined ? st.weight : item.weight,
                  st.italic !== undefined ? st.italic : item.italic
                );
                fontMap.set(family + '/' + rStyle, { family, style: rStyle });
              }
            });
          }
        } else if (item._type === 'frame' || item._type === 'slot') {
          check(item.bg || item.fill || null);
          if (item.stroke) check(item.stroke);
        } else if (item._type === 'rect' || item._type === 'image' || item._type === 'icon') {
          check(item.bg || item.fill || item.color || item.c || '#e4e4e7');
        } else if (item._type === 'ellipse') {
          check(item.bg || item.fill || null);
          if (item.stroke) check(item.stroke);
        }
        if (item._children) walk(item._children);
      });
    };
    walk(items);
    return { fonts: [...fontMap.values()], usesVars };
  }

  /**
   * Generate the font-loading preamble for render code. Loads every needed
   * (family, style) pair with a session cache, falling back to Inter when a
   * font is missing. Also defines __font(family, style), which the text
   * code-gen uses so fontName always points at a successfully loaded font.
   */
  generateFontLoadCode(fontList) {
    const fonts = fontList && fontList.length ? fontList : [{ family: 'Inter', style: 'Regular' }];
    return `
        if (!globalThis.__loadedFonts) globalThis.__loadedFonts = new Set();
        for (const f of ${JSON.stringify(fonts)}) {
          const key = f.family + '/' + f.style;
          if (globalThis.__loadedFonts.has(key)) continue;
          try {
            await figma.loadFontAsync({ family: f.family, style: f.style });
            globalThis.__loadedFonts.add(key);
          } catch (e) {
            try {
              await figma.loadFontAsync({ family: 'Inter', style: f.style });
              globalThis.__loadedFonts.add('Inter/' + f.style);
            } catch (e2) {
              await figma.loadFontAsync({ family: 'Inter', style: 'Regular' });
              globalThis.__loadedFonts.add('Inter/Regular');
            }
          }
        }
        const __font = (family, style) => {
          const lf = globalThis.__loadedFonts;
          if (lf.has(family + '/' + style)) return { family, style };
          if (lf.has('Inter/' + style)) return { family: 'Inter', style };
          return { family: 'Inter', style: 'Regular' };
        };
    `;
  }

  /**
   * Generate Plugin API code for a list of parsed child elements.
   * Shared by the single-render path (generateCode) and the batch path
   * (parseJSXBatch) so both support the same child types and props.
   * ctx: { counter: {value}, prefix: string (el-name prefix, e.g. '0_'),
   *        iconSvgMap: {name: svg} }
   */
  generateChildrenCode(items, parentVar, parentFlex, ctx, parentItems = null) {
      return items.map(item => {
        const idx = ctx.prefix + (ctx.counter.value++);
        if (item._type === 'text') {
          const family = item.font || 'Inter';
          const style = this.weightToStyle(item.weight, item.italic);
          const size = item.size || 14;
          const color = item.color || '#000000';
          const fillWidth = item.w === 'fill';
          const numW = (item.w !== undefined && item.w !== 'fill' && item.w !== 'hug' && item.w !== 'auto' && !isNaN(Number(item.w))) ? Number(item.w) : null;
          const textFillCode = this.generateFillCode(color, `el${idx}`);

          // Typography props that used to be in the known-prop list but were
          // never applied (silent footguns): lineHeight, letterSpacing, align.
          // Plus truncation (ellipsis / line-clamp), which Primer leans on.
          // lineHeight/letterSpacing accept a number (px), a "NN%" string, or
          // "auto" (lineHeight only). align maps to textAlignHorizontal.
          const dimUnit = (v) => {
            if (v === 'auto' || v === 'AUTO') return `{ unit: 'AUTO' }`;
            if (typeof v === 'string' && v.trim().endsWith('%')) return `{ value: ${parseFloat(v)}, unit: 'PERCENT' }`;
            return `{ value: ${Number(v)}, unit: 'PIXELS' }`;
          };
          const alignMapT = { left: 'LEFT', center: 'CENTER', right: 'RIGHT', justify: 'JUSTIFIED', start: 'LEFT', end: 'RIGHT' };
          // A text in a column whose items are centered reads centered: without
          // this a wrapping headline sits flush left inside a centered stack.
          const inheritsCenter = !item.align && (parentFlex === 'col' || parentFlex === 'column') && parentItems === 'center';
          const tAlign = item.align ? alignMapT[String(item.align).toLowerCase()] : (inheritsCenter ? 'CENTER' : null);
          const tLineHeight = item.lineHeight !== undefined ? dimUnit(item.lineHeight) : null;
          const tLetterSpacing = item.letterSpacing !== undefined ? dimUnit(item.letterSpacing) : null;
          const tTruncate = item.truncate === true || item.truncate === 'true';
          const tMaxLines = item.maxLines !== undefined ? parseInt(item.maxLines) : null;

          // Text styles: explicit textStyle= always; auto-matching only with
          // render --auto-style, and never on rich text with per-range
          // formatting (mixed typography is deliberate).
          const hasStyledRuns = (item._runs || []).some(r => r.style && Object.keys(r.style).length);
          const autoStyle = ctx.autoTextStyle === true && !item.textStyle && !hasStyledRuns;
          const explicitTypography = {};
          if (item.size !== undefined) explicitTypography.size = Number(size);
          if (item.font !== undefined) explicitTypography.family = family;
          if (item.weight !== undefined || item.italic !== undefined) explicitTypography.weightStyle = style;
          if (item.lineHeight !== undefined) explicitTypography.lineHeight = true;
          if (item.letterSpacing !== undefined) explicitTypography.letterSpacing = true;

          const runStyleCode = (item._runs || [])
            .filter(r => r.style && Object.keys(r.style).length)
            .map(r => {
              const st = r.style;
              const parts = [];
              if (st.weight !== undefined || st.italic !== undefined) {
                const rStyle = this.weightToStyle(
                  st.weight !== undefined ? st.weight : item.weight,
                  st.italic !== undefined ? st.italic : item.italic
                );
                parts.push(`try { el${idx}.setRangeFontName(${r.start}, ${r.end}, __font(${JSON.stringify(family)}, ${JSON.stringify(rStyle)})); } ${noteFailure('font of a text run')}`);
              }
              if (st.size !== undefined && !isNaN(Number(st.size))) {
                parts.push(`try { el${idx}.setRangeFontSize(${r.start}, ${r.end}, ${Number(st.size)}); } ${noteFailure('size of a text run')}`);
              }
              if (st.color && this.hexToRgb(st.color)) {
                parts.push(`try { el${idx}.setRangeFills(${r.start}, ${r.end}, [{ type: 'SOLID', color: ${this.hexToRgbCode(st.color)} }]); } ${noteFailure('color of a text run')}`);
              }
              if (st.underline) {
                parts.push(`try { el${idx}.setRangeTextDecoration(${r.start}, ${r.end}, 'UNDERLINE'); } ${noteFailure('underline of a text run')}`);
              }
              if (st.letterSpacing !== undefined) {
                parts.push(`try { el${idx}.setRangeLetterSpacing(${r.start}, ${r.end}, ${dimUnit(st.letterSpacing)}); } ${noteFailure('letterSpacing of a text run')}`);
              }
              return parts.join('\n        ');
            })
            .filter(Boolean)
            .join('\n        ');

          // Auto-FILL text in column layouts so Safe Mode wraps text correctly.
          const isCol = parentFlex === 'col' || parentFlex === 'column';
          const parentNone = parentFlex === 'none' || parentFlex === 'stack' || parentFlex === 'free';
          const autoFill = isCol && !fillWidth && numW === null;
          return `
        __currentNode = ${JSON.stringify('Text: ' + item.content.substring(0, 30))};
        const el${idx} = figma.createText();
        el${idx}.fontName = __font(${JSON.stringify(family)}, ${JSON.stringify(style)});
        el${idx}.fontSize = ${size};
        ${tLineHeight ? `try { el${idx}.lineHeight = ${tLineHeight}; } ${noteFailure('lineHeight')}` : ''}
        ${tLetterSpacing ? `try { el${idx}.letterSpacing = ${tLetterSpacing}; } ${noteFailure('letterSpacing')}` : ''}
        ${tAlign ? `el${idx}.textAlignHorizontal = '${tAlign}';` : ''}
        el${idx}.characters = ${JSON.stringify(item.content)};
        ${item.textStyle ? `// Named text style ("Heading/H1" or its tail "H1"; library styles in use
        // resolve too). When its font is not installed Figma refuses the style
        // outright, so keep the style's metrics on the fallback font and say so.
        try {
          const __ts = await globalThis.__figHelpers.textStyle(${JSON.stringify(String(item.textStyle))});
          try {
            await figma.loadFontAsync(__ts.fontName); await el${idx}.setTextStyleIdAsync(__ts.id);
            const __cl = globalThis.__figHelpers.textStyleClashes(__ts, ${JSON.stringify(explicitTypography)});
            if (__cl.length) globalThis.__figHelpers.note('textStyle="' + __ts.name + '" wins over ' + __cl.join(', ') + ' (writing those would detach the style, so they were dropped)');
          }
          catch (e) {
            el${idx}.fontSize = __ts.fontSize;
            try { el${idx}.lineHeight = __ts.lineHeight; el${idx}.letterSpacing = __ts.letterSpacing; } catch (e2) {}
            globalThis.__figHelpers.note('text style "' + __ts.name + '" needs font "' + __ts.fontName.family + ' ' + __ts.fontName.style + '" which is not installed; applied its size and spacing with the fallback font instead');
          }
        } catch (e) { globalThis.__figHelpers.note(e.message); }` : ''}
        ${autoStyle ? `await globalThis.__figHelpers.autoTextStyle(el${idx}, ${JSON.stringify({ size: Number(size), weightStyle: style, family, familyExplicit: item.font !== undefined })});` : ''}
        ${textFillCode.code}
        ${runStyleCode ? runStyleCode : ''}
        ${parentVar}.appendChild(el${idx});
        ${numW !== null ? `el${idx}.textAutoResize = 'HEIGHT';
        try { el${idx}.layoutSizingHorizontal = 'FIXED'; } catch(e) {}
        try { el${idx}.resize(${numW}, el${idx}.height); } catch(e) {}` : ''}
        ${fillWidth && !parentNone ? `el${idx}.layoutSizingHorizontal = 'FILL'; el${idx}.textAutoResize = 'HEIGHT';` : ''}
        ${autoFill ? `// Auto-FILL: text in col layout needs FILL for Safe Mode wrapping
        if (${parentVar}.layoutMode === 'VERTICAL' && (${parentVar}.counterAxisSizingMode === 'FIXED' || ${parentVar}.primaryAxisSizingMode === 'FIXED')) {
          try { el${idx}.layoutSizingHorizontal = 'FILL'; el${idx}.textAutoResize = 'HEIGHT'; } catch(e) {}
        }` : ''}
        ${generateMinMaxCode(`el${idx}`, item)}
        ${tTruncate || tMaxLines !== null ? `try { el${idx}.textTruncation = 'ENDING'; } ${noteFailure('truncate')}` : ''}
        ${tMaxLines !== null ? `try { el${idx}.maxLines = ${tMaxLines}; } ${noteFailure('maxLines')}` : ''}
        ${item.name ? `el${idx}.name = ${JSON.stringify(String(item.name))};` : ''}
        ${(() => { const d = { strikethrough: 'STRIKETHROUGH', 'line-through': 'STRIKETHROUGH', strike: 'STRIKETHROUGH', underline: 'UNDERLINE' }[String(item.decoration || item.textDecoration || '').toLowerCase()]; return d ? `try { el${idx}.textDecoration = '${d}'; } ${noteFailure('decoration')}` : ''; })()}
        ${this.genCommonNodeProps({ ...item, opacity: item.opacity, rotate: item.rotate, x: item.x, y: item.y, position: item.position }, `el${idx}`, parentNone)}`;
        } else if (item._type === 'frame') {
          // Nested frame (button, etc.)
          const fName = item.name || 'Nested Frame';
          const fBg = item.bg || item.fill || null;
          const fStroke = item.stroke || null;
          const fStrokeWidth = item.strokeWidth || 1;
          const fStrokeAlign = item.strokeAlign || null;
          const fRounded = item.rounded || item.radius || 0;
          const fFlex = item.flex || DEFAULT_FLEX;
          const fGap = item.gap || 0;
          // Default padding is 0 (only set padding when explicitly specified)
          const fP = item.p !== undefined ? item.p : (item.padding !== undefined ? item.padding : null);
          const fPx = item.px !== undefined ? item.px : (fP !== null ? fP : 0);
          const fPy = item.py !== undefined ? item.py : (fP !== null ? fP : 0);
          // Individual padding overrides (pt, pr, pb, pl)
          const fPt = item.pt !== undefined ? Number(item.pt) : Number(fPy);
          const fPr = item.pr !== undefined ? Number(item.pr) : Number(fPx);
          const fPb = item.pb !== undefined ? Number(item.pb) : Number(fPy);
          const fPl = item.pl !== undefined ? Number(item.pl) : Number(fPx);
          // Sensible alignment defaults (match the root-frame paths, which
          // already default to start): content reads top-left, not centered.
          // EXCEPTION: a row's cross axis stays centered, because vertically
          // centering icon+text in a row/cell is almost always what's wanted.
          // Explicit justify=/items= always win. This fixes the recurring
          // "title/cell content is centered / avatars are staggered" papercut.
          // Resolved by the shared helper so a frame lays out identically
          // whether it is the root or nested ten levels deep.
          // Clip defaults to false for nested frames (overflow="hidden" also sets clip)
          const fClip = item.clip === 'true' || item.clip === true || item.overflow === 'hidden';

          // NEW: wrap, wrapGap, grow, position props
          const fWrap = item.wrap === true || item.wrap === 'true';
          const fWrapGap = Number(item.wrapGap || item.rowGap || item.counterAxisSpacing || 0);
          const fGrow = item.grow !== undefined ? Number(item.grow) : null;
          const fPosition = item.position || 'auto';
          const fAbsoluteX = item.x !== undefined ? Number(item.x) : 0;
          const fAbsoluteY = item.y !== undefined ? Number(item.y) : 0;
          // Generic node-level visuals (same as top-level)
          const fOpacity = item.opacity !== undefined ? Number(item.opacity) : null;
          const fVisible = item.visible === false || item.visible === 'false' ? false : null;
          const fLocked = item.locked === true || item.locked === 'true' ? true : null;
          // Edge-anchored absolute positioning (per directededges Absolute
          // Positioning spec). top/right/bottom/left are edge-relative. If
          // both opposite edges are given → STRETCH (and width/height are
          // ignored, derived from parent). centerOffsetX/Y → CENTER constraint.
          // Strings ending in "%" → SCALE constraint.
          const fTop    = item.top    !== undefined ? item.top    : null;
          const fRight  = item.right  !== undefined ? item.right  : null;
          const fBottom = item.bottom !== undefined ? item.bottom : null;
          const fLeft   = item.left   !== undefined ? item.left   : null;
          const fCenterOffsetX = item.centerOffsetX !== undefined ? Number(item.centerOffsetX) : null;
          const fCenterOffsetY = item.centerOffsetY !== undefined ? Number(item.centerOffsetY) : null;
          const hasEdgeAttrs = fTop !== null || fRight !== null || fBottom !== null || fLeft !== null
                              || fCenterOffsetX !== null || fCenterOffsetY !== null;
          // If any edge attr is set, position defaults to absolute.
          const effectivePosition = hasEdgeAttrs ? 'absolute' : fPosition;

          // Support w="fill" / "hug" keywords on nested frames. fill = stretch
          // to fill the auto-layout cross-axis; hug = size to children.
          // These are NOT numeric — never interpolate into resize() directly.
          const fillWidth = item.w === 'fill';
          const fillHeight = item.h === 'fill';
          const hugWidth = item.w === 'hug';
          const hugHeight = item.h === 'hug';

          // Percentage sizing: w="60%" / h="50%" resolves to a FIXED px size =
          // that fraction of the PARENT's resolved dimension at append time
          // (auto-layout has no native %, so we compute it). Without this the
          // "60%" string used to leak into resize() and produce broken JS.
          const pctOf = v => (typeof v === 'string' && /^\d+(\.\d+)?%$/.test(v)) ? parseFloat(v) / 100 : null;
          const pctW = pctOf(item.w) !== null ? pctOf(item.w) : pctOf(item.width);
          const pctH = pctOf(item.h) !== null ? pctOf(item.h) : pctOf(item.height);

          // HUG by default, FIXED only if explicit numeric size given.
          // Percentages and the fill/hug keywords are NOT numeric — never let
          // them reach resize() as raw strings.
          const isNumeric = v => v !== undefined && v !== 'fill' && v !== 'hug' && pctOf(v) === null;
          const numericW = isNumeric(item.w) ? item.w : isNumeric(item.width) ? item.width : undefined;
          const numericH = isNumeric(item.h) ? item.h : isNumeric(item.height) ? item.height : undefined;
          const hasWidth = numericW !== undefined;
          const hasHeight = numericH !== undefined;
          const fWidth = numericW !== undefined ? numericW : 100;
          const fHeight = numericH !== undefined ? numericH : 40;

          const { alignVal: fAlignVal, justifyVal: fJustifyVal } = resolveAlign(fFlex, item);

          const nestedChildren = item._children ? this.generateChildrenCode(item._children, `el${idx}`, fFlex, ctx, item.items || item.align || null) : '';
          const frameFillCode = fBg ? this.generateFillCode(fBg, `el${idx}`) : { code: `el${idx}.fills = [];`, usesVars: false };
          const frameStrokeCode = fStroke ? this.generateStrokeCode(fStroke, `el${idx}`, fStrokeWidth, fStrokeAlign) : { code: '' };
          const frameEffectsCode = this.generateEffectsCode(item, `el${idx}`);

          // `stretch={true}` fills the CROSS axis of the parent (vertical when
          // the parent is a row, horizontal when it's a col). This was a known
          // prop that previously did nothing — a silent footgun where dividers
          // never filled their parent's height.
          const isStretch = item.stretch === true || item.stretch === 'true';
          const crossIsV = parentFlex === 'row';   // cross axis of a row = vertical
          const crossIsH = parentFlex === 'col';   // cross axis of a col = horizontal

          // Thin-divider auto-fill guard: a 1–2px-thin child (a divider/rule)
          // whose long (cross) axis is left UNSET would otherwise default to a
          // 100px frame and inflate the whole parent ("looks zu hoch"). When the
          // short axis is a small fixed number and the cross axis is unspecified,
          // auto-fill the cross axis so the rule spans the parent instead.
          const thinW = hasWidth && Number(numericW) <= 2 && !hasHeight && !fillHeight && !hugHeight;
          const thinH = hasHeight && Number(numericH) <= 2 && !hasWidth && !fillWidth && !hugWidth;
          const autoFillV = thinW && crossIsV;
          const autoFillH = thinH && crossIsH;

          // Determine sizing: FILL, FIXED, or HUG for each axis. An explicit
          // `hug` keyword forces HUG regardless of whether a number was given.
          // A percentage forces FIXED (px resolved from the parent at runtime).
          const wantFillH = fillWidth || (fGrow !== null && parentFlex === 'row') || (isStretch && crossIsH) || autoFillH;
          const wantFillV = fillHeight || (fGrow !== null && parentFlex === 'col') || (isStretch && crossIsV) || autoFillV;
          const hSizing = pctW !== null ? 'FIXED' : wantFillH ? 'FILL' : hugWidth ? 'HUG' : (hasWidth ? 'FIXED' : 'HUG');
          const vSizing = pctH !== null ? 'FIXED' : wantFillV ? 'FILL' : hugHeight ? 'HUG' : (hasHeight ? 'FIXED' : 'HUG');

          // Initial resize: for an axis that will FILL, seed it at 1px (not the
          // 100px default) so the parent hugs to its REAL content before FILL is
          // applied. Otherwise a divider's 100px default determines the hug and
          // FILL can't shrink it back (the "zu hoch" footgun).
          //
          // That seed is for DIVIDERS specifically — a rule spanning its parent,
          // whose own size must not influence the hug. Applying it to every FILL
          // child was too broad: an ordinary `w="fill"` child in a parent that
          // hugs width has nothing else establishing that axis, so the 1px seed
          // became the answer and the child collapsed to 1px and disappeared.
          // Ordinary fill children keep the normal seed; `__figHugWarn` below
          // reports the hug/fill conflict either way.
          const isDividerFillH = wantFillH && ((isStretch && crossIsH) || autoFillH);
          const isDividerFillV = wantFillV && ((isStretch && crossIsV) || autoFillV);
          const resizeW = hasWidth ? fWidth : (isDividerFillH ? 1 : 100);
          const resizeH = hasHeight ? fHeight : (isDividerFillV ? 1 : 100);

          // flex="none" (aliases: stack/free) → no auto-layout. Children keep
          // their own x/y, so they OVERLAP (z-stack): spinners (ring+arc),
          // badges on avatars, layered graphics. Auto-layout-only props (gap,
          // padding, align, sizing) must be skipped or Figma throws on NONE.
          const isNone = fFlex === 'none' || fFlex === 'stack' || fFlex === 'free';
          const parentIsNone = parentFlex === 'none' || parentFlex === 'stack' || parentFlex === 'free';
          return `
        __currentNode = 'Frame: ${fName.replace(/'/g, "\\'")}';
        const el${idx} = figma.createFrame();
        el${idx}.name = ${JSON.stringify(fName)};
        el${idx}.layoutMode = '${isNone ? 'NONE' : (fFlex === 'row' ? 'HORIZONTAL' : 'VERTICAL')}';
        // Figma switches 'include strokes in layout' on when auto-layout is set by code; the editor keeps it off. Match the editor so fill children span the full width.
        try { el${idx}.strokesIncludedInLayout = false; } catch (e) {}
        ${!isNone && fWrap && fFlex === 'row' ? `el${idx}.layoutWrap = 'WRAP';` : ''}
        ${hasWidth || hasHeight || (!isNone && (wantFillH || wantFillV)) ? `el${idx}.resize(${resizeW}, ${resizeH});` : ''}
        ${isNone ? '' : `el${idx}.itemSpacing = ${fGap};
        el${idx}.paddingTop = ${fPt};
        el${idx}.paddingBottom = ${fPb};
        el${idx}.paddingLeft = ${fPl};
        el${idx}.paddingRight = ${fPr};`}
        el${idx}.cornerRadius = ${fRounded};
        ${frameFillCode.code}
        ${frameStrokeCode.code}
        ${frameEffectsCode}
        ${item.image ? this.generateImageFillCode(item.image, `el${idx}`, item.imageScale) : ''}
        ${isNone ? '' : `el${idx}.primaryAxisAlignItems = '${fJustifyVal}';
        el${idx}.counterAxisAlignItems = '${fAlignVal}';`}
        el${idx}.clipsContent = ${fClip};
        ${fOpacity !== null ? `el${idx}.opacity = ${fOpacity};` : ''}
        ${fVisible === false ? `el${idx}.visible = false;` : ''}
        ${fLocked === true ? `el${idx}.locked = true;` : ''}
        ${parentVar}.appendChild(el${idx});
        ${parentIsNone ? '' : `el${idx}.layoutSizingHorizontal = '${hSizing}';
        el${idx}.layoutSizingVertical = '${vSizing}';`}
        ${!parentIsNone && wantFillH ? `globalThis.__figHugWarn(el${idx}, 'H');` : ''}
        ${!parentIsNone && wantFillV ? `globalThis.__figHugWarn(el${idx}, 'V');` : ''}
        ${generateMinMaxCode(`el${idx}`, item)}
        ${pctW !== null || pctH !== null ? `try {
          const _pp = el${idx}.parent;
          if (_pp && 'width' in _pp) {
            ${pctW !== null ? `el${idx}.resize(Math.max(1, Math.round(_pp.width * ${pctW})), el${idx}.height);` : ''}
            ${pctH !== null ? `el${idx}.resize(el${idx}.width, Math.max(1, Math.round(_pp.height * ${pctH})));` : ''}
          }
        } catch (e) {}` : ''}
        ${nestedChildren}
        ${fWrap && fFlex === 'row' && fWrapGap > 0 ? `el${idx}.counterAxisSpacing = ${fWrapGap};` : ''}
        ${parentIsNone ? `
          ${item.x !== undefined ? `el${idx}.x = ${fAbsoluteX};` : ''}
          ${item.y !== undefined ? `el${idx}.y = ${fAbsoluteY};` : ''}
        ` : effectivePosition === 'absolute' ? `
          el${idx}.layoutPositioning = 'ABSOLUTE';
          (function applyEdges() {
            const pp = el${idx}.parent;
            if (!pp || !('width' in pp)) {
              el${idx}.x = ${fAbsoluteX}; el${idx}.y = ${fAbsoluteY};
              return;
            }
            const pw = pp.width, ph = pp.height;
            // Resolve edge values: numbers are px, strings ending in "%" are proportional
            const resolve = (v, total) => {
              if (v == null) return null;
              if (typeof v === 'string' && v.endsWith('%')) return parseFloat(v) / 100 * total;
              return Number(v);
            };
            const top    = ${JSON.stringify(fTop)};
            const right  = ${JSON.stringify(fRight)};
            const bottom = ${JSON.stringify(fBottom)};
            const left   = ${JSON.stringify(fLeft)};
            const coX    = ${JSON.stringify(fCenterOffsetX)};
            const coY    = ${JSON.stringify(fCenterOffsetY)};
            const c = { horizontal: el${idx}.constraints.horizontal, vertical: el${idx}.constraints.vertical };
            const isScale = (v) => typeof v === 'string' && v.endsWith('%');
            // Horizontal axis
            if (left != null && right != null) {
              const l = resolve(left, pw), r = resolve(right, pw);
              el${idx}.x = l;
              el${idx}.resize(Math.max(1, pw - l - r), el${idx}.height);
              c.horizontal = (isScale(left) || isScale(right)) ? 'SCALE' : 'STRETCH';
            } else if (right != null) {
              const r = resolve(right, pw);
              el${idx}.x = pw - el${idx}.width - r;
              c.horizontal = 'MAX';
            } else if (left != null) {
              el${idx}.x = resolve(left, pw);
              c.horizontal = 'MIN';
            } else if (coX != null) {
              el${idx}.x = (pw - el${idx}.width) / 2 + coX;
              c.horizontal = 'CENTER';
            } else if (${fAbsoluteX} !== 0 || ${fAbsoluteX === 0 && fTop === null && fBottom === null && fLeft === null && fRight === null && fCenterOffsetX === null}) {
              el${idx}.x = ${fAbsoluteX};
            }
            // Vertical axis (same patterns)
            if (top != null && bottom != null) {
              const t = resolve(top, ph), b = resolve(bottom, ph);
              el${idx}.y = t;
              el${idx}.resize(el${idx}.width, Math.max(1, ph - t - b));
              c.vertical = (isScale(top) || isScale(bottom)) ? 'SCALE' : 'STRETCH';
            } else if (bottom != null) {
              const b = resolve(bottom, ph);
              el${idx}.y = ph - el${idx}.height - b;
              c.vertical = 'MAX';
            } else if (top != null) {
              el${idx}.y = resolve(top, ph);
              c.vertical = 'MIN';
            } else if (coY != null) {
              el${idx}.y = (ph - el${idx}.height) / 2 + coY;
              c.vertical = 'CENTER';
            } else if (${fAbsoluteY} !== 0 || ${fAbsoluteY === 0 && fTop === null && fBottom === null && fLeft === null && fRight === null && fCenterOffsetY === null}) {
              el${idx}.y = ${fAbsoluteY};
            }
            el${idx}.constraints = c;
          })();` : ''}`;
        } else if (item._type === 'rect') {
          // Rectangle element
          const rectParentNone = parentFlex === 'none' || parentFlex === 'stack' || parentFlex === 'free';
          const rectSizing = resolveLeafSizing({
            // `|| undefined` keeps the old falsy-means-default behaviour.
            w: (item.w || item.width) || undefined, h: (item.h || item.height) || undefined,
            defaultW: 100, defaultH: 100, parentIsNone: rectParentNone,
          });
          const rWidth = rectSizing.resizeW;
          const rHeight = rectSizing.resizeH;
          const rBg = item.bg || item.fill || '#e4e4e7';
          const rRounded = item.rounded || item.radius || 0;
          const rName = item.name || 'Rectangle';
          const rectFillCode = this.generateFillCode(rBg, `el${idx}`);

          return `
        const el${idx} = figma.createRectangle();
        el${idx}.name = ${JSON.stringify(rName)};
        el${idx}.resize(${rWidth}, ${rHeight});
        el${idx}.cornerRadius = ${rRounded};
        ${rectFillCode.code}
        ${parentVar}.appendChild(el${idx});
        ${this.genLeafFillCode(rectSizing, `el${idx}`)}
        ${this.genCommonNodeProps(item, `el${idx}`, rectParentNone)}`;
        } else if (item._type === 'ellipse') {
          // Ellipse / Circle. arc (sweep degrees) + arcStart (start degrees,
          // 0 = 3 o'clock, clockwise) + innerRadius (0–1) make rings, spinners,
          // donut and pie slices. No arc/innerRadius = a plain filled ellipse.
          const ellParentNone = parentFlex === 'none' || parentFlex === 'stack' || parentFlex === 'free';
          const ellSizing = resolveLeafSizing({
            w: (item.w || item.width) || undefined, h: (item.h || item.height) || undefined,
            defaultW: 100, defaultH: (item.w || item.width) === 'fill' ? 100 : ((item.w || item.width) || 100),
            parentIsNone: ellParentNone,
          });
          const eW = ellSizing.resizeW;
          const eH = ellSizing.resizeH;
          const eName = item.name || 'Ellipse';
          const eBg = item.bg || item.fill || null;
          const eStroke = item.stroke || null;
          const eStrokeWidth = item.strokeWidth || 1;
          const eStrokeAlign = item.strokeAlign || null;
          const inner = item.innerRadius !== undefined ? Math.max(0, Math.min(1, Number(item.innerRadius))) : 0;
          const hasArc = item.arc !== undefined || item.arcStart !== undefined || inner > 0;
          const startDeg = item.arcStart !== undefined ? Number(item.arcStart) : 0;
          const sweepDeg = item.arc !== undefined ? Number(item.arc) : 360;
          const startRad = startDeg * Math.PI / 180;
          const endRad = (startDeg + sweepDeg) * Math.PI / 180;
          const ellFillCode = eBg ? this.generateFillCode(eBg, `el${idx}`) : { code: '' };
          const ellStrokeCode = eStroke ? this.generateStrokeCode(eStroke, `el${idx}`, eStrokeWidth, eStrokeAlign) : { code: '' };
          return `
        const el${idx} = figma.createEllipse();
        el${idx}.name = ${JSON.stringify(eName)};
        el${idx}.resize(${eW}, ${eH});
        ${ellFillCode.code}
        ${ellStrokeCode.code}
        ${hasArc ? `try { el${idx}.arcData = { startingAngle: ${startRad}, endingAngle: ${endRad}, innerRadius: ${inner} }; } catch(e) {}` : ''}
        ${parentVar}.appendChild(el${idx});
        ${this.genLeafFillCode(ellSizing, `el${idx}`)}
        ${this.genCommonNodeProps(item, `el${idx}`, ellParentNone)}`;
        } else if (item._type === 'image') {
          // Image placeholder (gray rectangle with image icon concept)
          const imgParentNone = parentFlex === 'none' || parentFlex === 'stack' || parentFlex === 'free';
          const imgSizing = resolveLeafSizing({
            w: (item.w || item.width) || undefined, h: (item.h || item.height) || undefined,
            defaultW: 200, defaultH: 150, parentIsNone: imgParentNone,
          });
          const iWidth = imgSizing.resizeW;
          const iHeight = imgSizing.resizeH;
          const iBg = item.bg || '#f4f4f5';
          const iRounded = item.rounded || item.radius || 8;
          const iName = item.name || 'Image';
          const imgFillCode = this.generateFillCode(iBg, `el${idx}`);

          return `
        const el${idx} = figma.createRectangle();
        el${idx}.name = ${JSON.stringify(iName)};
        el${idx}.resize(${iWidth}, ${iHeight});
        el${idx}.cornerRadius = ${iRounded};
        ${imgFillCode.code}
        ${item.src || item.image ? this.generateImageFillCode(item.src || item.image, `el${idx}`, item.imageScale || item.fit) : ''}
        ${parentVar}.appendChild(el${idx});
        ${this.genLeafFillCode(imgSizing, `el${idx}`)}
        ${this.genCommonNodeProps(item, `el${idx}`, imgParentNone)}`;
        } else if (item._type === 'icon') {
          const icSize = item.size || item.s || 24;
          const icBg = item.color || item.c || '#71717a';
          const icName = item.name || 'Icon';
          const svgData = ctx.iconSvgMap[icName];

          if (svgData) {
            // Real SVG icon from Iconify
            // IMPORTANT: createNodeFromSvg creates a Frame wrapper. We must:
            // 1. Clear fills on the wrapper frame (otherwise it shows as a filled square)
            // 2. Only colorize the vector children inside, not the wrapper
            const colorCode = icBg.startsWith('var:') ? '' : (() => {
              const rgb = this.hexToRgb(icBg);
              return rgb ? `
            function colorize${idx}(n) {
              if (n.fills && n.fills.length > 0) n.fills = [{type:'SOLID',color:{r:${rgb.r},g:${rgb.g},b:${rgb.b}}}];
              if (n.strokes && n.strokes.length > 0) n.strokes = [{type:'SOLID',color:{r:${rgb.r},g:${rgb.g},b:${rgb.b}}}];
              if (n.children) n.children.forEach(colorize${idx});
            }
            if (el${idx}.children) el${idx}.children.forEach(colorize${idx});` : '';
            })();

            // Variable color binding for icons
            const varColorCode = icBg.startsWith('var:') ? (() => {
              const varName = icBg.slice(4);
              return `
            { const __v = lookupVar(${JSON.stringify(varName)}); if (__v) {
              function colorizeVar${idx}(n) {
                if (n.fills && n.fills.length > 0) n.fills = [boundFill(__v)];
                if (n.strokes && n.strokes.length > 0) n.strokes = [figma.variables.setBoundVariableForPaint({type:'SOLID',color:{r:0.5,g:0.5,b:0.5}},'color',__v)];
                if (n.children) n.children.forEach(colorizeVar${idx});
              }
              if (el${idx}.children) el${idx}.children.forEach(colorizeVar${idx});
            } }`;
            })() : '';

            return `
        const el${idx} = figma.createNodeFromSvg(${JSON.stringify(svgData)});
        el${idx}.name = ${JSON.stringify(icName)};
        el${idx}.fills = [];
        el${idx}.resize(${icSize}, ${icSize});
        ${colorCode}${varColorCode}
        ${parentVar}.appendChild(el${idx});`;
          } else {
            // Fallback: placeholder rectangle
            const iconFillCode = this.generateFillCode(icBg, `el${idx}`);
            return `
        const el${idx} = figma.createRectangle();
        el${idx}.name = ${JSON.stringify(icName)};
        el${idx}.resize(${icSize}, ${icSize});
        el${idx}.cornerRadius = ${Math.round(icSize / 4)};
        ${iconFillCode.code}
        ${parentVar}.appendChild(el${idx});
        globalThis.__figHelpers.note(${JSON.stringify(`icon "${icName}" could not be loaded (unknown name or no network), drew a placeholder square`)});`;
          }
        } else if (item._type === 'instance') {
          // Component instance by set/component name (whole document) or id.
          // variant="size=large, variant=danger" picks the variant, text="..."
          // relabels the first text layer. Missing fonts are swapped to Inter
          // (otherwise Figma refuses both the relabel and the appendChild).
          const ref = item.component || item.id || item.name;
          if (!ref) return '';
          const fillW = item.w === 'fill';
          const numW = item.w !== undefined && !isNaN(Number(item.w)) ? Number(item.w) : null;
          return `
        __currentNode = ${JSON.stringify('Instance: ' + ref)};
        const el${idx} = await globalThis.__figHelpers.instance(${JSON.stringify(String(ref))}, ${JSON.stringify(item.variant || '')}, {
          ${item.text !== undefined ? `text: ${JSON.stringify(String(item.text))},` : ''} parent: ${parentVar} });
        ${item.component && item.name ? `el${idx}.name = ${JSON.stringify(String(item.name))};` : ''}
        ${fillW ? `try { el${idx}.layoutSizingHorizontal = 'FILL'; } catch (e) {}` : ''}
        ${numW !== null ? `try { el${idx}.resize(${numW}, el${idx}.height); } catch (e) {}` : ''}
        ${item.tint ? this.generateTintCode(item.tint, `el${idx}`) : ''}
        ${this.genCommonNodeProps(item, `el${idx}`, parentFlex === 'none' || parentFlex === 'stack' || parentFlex === 'free')}`;
        } else if (item._type === 'slot') {
          // Slot element - creates slot inside component
          // NOTE: createSlot only works when parent is a component
          const slotName = item.name || 'Slot';
          const slotFlex = item.flex || 'col';
          const slotGap = item.gap || 0;
          const slotP = item.p !== undefined ? item.p : (item.padding !== undefined ? item.padding : null);
          const slotPx = item.px !== undefined ? item.px : (slotP !== null ? slotP : 0);
          const slotPy = item.py !== undefined ? item.py : (slotP !== null ? slotP : 0);
          const slotBg = item.bg || item.fill || null;
          const slotWidth = item.w || item.width;
          const slotHeight = item.h || item.height;
          const fillWidth = item.w === 'fill';
          const fillHeight = item.h === 'fill';

          const nestedChildren = item._children ? this.generateChildrenCode(item._children, `slot${idx}`, slotFlex, ctx) : '';
          const slotFillCode = slotBg ? this.generateFillCode(slotBg, `slot${idx}`) : { code: '' };

          return `
        // Create slot (only works if parent is a component)
        let slot${idx} = null;
        if (${parentVar}.type === 'COMPONENT' || ${parentVar}.type === 'COMPONENT_SET') {
          slot${idx} = ${parentVar}.createSlot(${JSON.stringify(slotName)});
        } else {
          // Fall back to regular frame if parent is not a component
          slot${idx} = figma.createFrame();
          slot${idx}.name = ${JSON.stringify(slotName)};
          ${parentVar}.appendChild(slot${idx});
        }
        slot${idx}.layoutMode = '${slotFlex === 'row' ? 'HORIZONTAL' : 'VERTICAL'}';
        // Figma switches 'include strokes in layout' on when auto-layout is set by code; the editor keeps it off. Match the editor so fill children span the full width.
        try { slot${idx}.strokesIncludedInLayout = false; } catch (e) {}
        slot${idx}.itemSpacing = ${slotGap};
        slot${idx}.paddingTop = ${slotPy};
        slot${idx}.paddingBottom = ${slotPy};
        slot${idx}.paddingLeft = ${slotPx};
        slot${idx}.paddingRight = ${slotPx};
        ${slotWidth && !fillWidth ? `slot${idx}.resize(${slotWidth}, ${slotHeight || 100});` : ''}
        ${fillWidth ? `slot${idx}.layoutSizingHorizontal = 'FILL';` : ''}
        ${fillHeight ? `slot${idx}.layoutSizingVertical = 'FILL';` : ''}
        ${slotFillCode.code}
        ${nestedChildren}`;
        }
        return '';
      }).join('\n');
  }

  generateCode(props, children, iconSvgMap = {}, opts = {}) {
    const name = props.name || 'Frame';
    const rawWidth = props.w || props.width;
    const rawHeight = props.h || props.height;
    // Support w="fill" / w="hug" (and same for h) on the root frame. Both
    // are sizing keywords — never interpolate raw into resize() or you get
    // ReferenceError: 'fill' / 'hug' is not defined. (NB: don't shadow the
    // existing `hugWidth/Height` from the `hug` prop below — that one is set
    // via `hug="w"` / `hug="h"` / `hug="both"` and resolves the same flag.)
    const fillWidth = rawWidth === 'fill';
    const fillHeight = rawHeight === 'fill';
    const wHug = rawWidth === 'hug';
    const hHug = rawHeight === 'hug';
    const isNumeric = v => v !== undefined && v !== 'fill' && v !== 'hug';
    const numericWidth = isNumeric(rawWidth) ? rawWidth : undefined;
    const numericHeight = isNumeric(rawHeight) ? rawHeight : undefined;
    const hasExplicitWidth = numericWidth !== undefined;
    const hasExplicitHeight = numericHeight !== undefined;
    const width = numericWidth !== undefined ? numericWidth : 320;
    const height = numericHeight !== undefined ? numericHeight : 200;
    const bg = props.bg || props.fill || null;
    const stroke = props.stroke || null;
    const strokeWidth = props.strokeWidth || 1;
    const strokeAlignProp = props.strokeAlign || null;
    const rounded = props.rounded || props.radius || 0;
    const flex = props.flex || DEFAULT_FLEX;
    const gap = props.gap || 0;
    const p = props.p || props.padding || 0;
    const px = props.px || p;
    const py = props.py || p;
    const side = (v, d) => v !== undefined ? Number(v) : d;
    const pt = side(props.pt, py), pb = side(props.pb, py), pl = side(props.pl, px), pr = side(props.pr, px);
    // CLI-supplied -x/-y win over JSX props; `--no-smart-position` reaches us
    // as an explicit x so the frame lands exactly where the caller asked.
    const cliX = opts.x !== undefined && opts.x !== null ? Number(opts.x) : undefined;
    const cliY = opts.y !== undefined && opts.y !== null ? Number(opts.y) : undefined;
    const useSmartPos = cliX === undefined && props.x === undefined;
    const explicitX = cliX !== undefined ? cliX : (props.x || 0);
    const y = cliY !== undefined ? cliY : (props.y || 0);
    // New: clip defaults to false (don't clip auto-layout overflow). overflow="hidden" also sets clip.
    const clip = props.clip === 'true' || props.clip === true || props.overflow === 'hidden';
    // Generic node-level visuals — apply on the root frame too (single-render path)
    const opacity = props.opacity !== undefined ? Number(props.opacity) : null;
    const visible = props.visible === false || props.visible === 'false' ? false : null;
    const locked = props.locked === true || props.locked === 'true' ? true : null;
    // New: hug for auto-sizing (hug="both" | "w" | "h" | "width" | "height")
    // OR the keyword form w="hug" / h="hug" set wHug/hHug above.
    const hug = props.hug || '';
    const hugWidth = wHug || hug === 'both' || hug === 'w' || hug === 'width';
    const hugHeight = hHug || hug === 'both' || hug === 'h' || hug === 'height';
    // New: wrap and wrapGap for horizontal layouts
    const wrap = props.wrap === true || props.wrap === 'true';
    const wrapGap = Number(props.wrapGap || props.rowGap || props.counterAxisSpacing || 0);

    // Track variable usage for fast binding
    let usesVars = false;
    const checkVarUsage = (value) => {
      if (this.isVarRef(value)) usesVars = true;
    };

    // Check root frame for var usage
    checkVarUsage(bg);
    if (stroke) checkVarUsage(stroke);

    // Collect all fonts and check variable usage recursively
    const collected = this.collectFontsAndVarUsage(children);
    if (collected.usesVars) usesVars = true;

    const childCode = this.generateChildrenCode(children, 'frame', flex, { counter: { value: 0 }, prefix: '', iconSvgMap, autoTextStyle: this.autoTextStyle }, props.items || props.align || null);

    const { alignVal, justifyVal } = resolveAlign(flex, props);

    // Smart positioning code
    const smartPosCode = useSmartPos ? `
        let smartX = 0;
        const children = figma.currentPage.children;
        if (children.length > 0) {
          let maxRight = 0;
          children.forEach(n => {
            const right = n.x + (n.width || 0);
            if (right > maxRight) maxRight = right;
          });
          smartX = Math.round(maxRight + 100);
        }
    ` : `const smartX = ${explicitX};`;

    // Generate fill/stroke code for root frame
    const rootFillCode = this.generateFillCode(bg, 'frame');
    const rootStrokeCode = stroke ? this.generateStrokeCode(stroke, 'frame', strokeWidth, strokeAlignProp) : { code: '', usesVars: false };
    const rootEffectsCode = this.generateEffectsCode(props, 'frame');
    const rootImageCode = props.image ? this.generateImageFillCode(props.image, 'frame', props.imageScale) : '';

    // Variable loading code with caching (only if any vars used)
    const colFilter2 = this.collectionFilter;
    const varLoadCode = usesVars ? `
        ${VARS_KEY_CODE}
        if (!globalThis.__varsCache || globalThis.__varsCacheKey !== __varsKey || globalThis.__varsCacheFilter !== ${JSON.stringify(colFilter2)} ||
            Date.now() - (globalThis.__varsCacheTime || 0) > 30000) {
          const [collections, allVars] = await Promise.all([
            figma.variables.getLocalVariableCollectionsAsync(),
            figma.variables.getLocalVariablesAsync(),
          ]);
          const filter = ${JSON.stringify(colFilter2)};
          const shadcnColIds = new Set(
            collections.filter(c => c.name.startsWith('shadcn')).map(c => c.id)
          );
          let scopedColIds = null;
          if (filter) {
            const fl = filter.toLowerCase();
            scopedColIds = new Set(
              collections.filter(c => c.name.toLowerCase() === fl || c.name.toLowerCase().includes(fl))
                .map(c => c.id)
            );
          }
          globalThis.__varsCache = {};
          // Register full name + tail-after-slash alias, so a variable named
          // "colors/primary" resolves as either var:primary or var:colors/primary.
          const register = (v) => {
            if (!globalThis.__varsCache[v.name]) globalThis.__varsCache[v.name] = v;
            const slash = v.name.lastIndexOf('/');
            if (slash >= 0) {
              const tail = v.name.slice(slash + 1);
              if (tail && !globalThis.__varsCache[tail]) globalThis.__varsCache[tail] = v;
            }
          };
          if (scopedColIds) {
            for (const v of allVars) if (scopedColIds.has(v.variableCollectionId)) register(v);
          } else {
            for (const v of allVars) if (shadcnColIds.has(v.variableCollectionId)) register(v);
            for (const v of allVars) if (!shadcnColIds.has(v.variableCollectionId)) register(v);
          }
          globalThis.__varsByCollection = {};
          for (const v of allVars) {
            const col = collections.find(c => c.id === v.variableCollectionId);
            if (!col) continue;
            const colKey = col.name.toLowerCase() + ':';
            globalThis.__varsByCollection[colKey + v.name] = v;
            const slash = v.name.lastIndexOf('/');
            if (slash >= 0) {
              const tail = v.name.slice(slash + 1);
              if (tail && !globalThis.__varsByCollection[colKey + tail]) globalThis.__varsByCollection[colKey + tail] = v;
            }
          }
          globalThis.__varsCacheTime = Date.now();
          globalThis.__varsCacheKey = __varsKey;
          globalThis.__varsCacheFilter = filter;
        }
        const vars = globalThis.__varsCache;
        const varsByCollection = globalThis.__varsByCollection || {};
        const lookupVar = (key) => {
          if (key.includes(':')) {
            const [colName, varName] = key.split(':', 2);
            return varsByCollection[colName.toLowerCase() + ':' + varName] || vars[varName];
          }
          return vars[key];
        };
        globalThis.__unresolvedVars = globalThis.__unresolvedVars || new Set();
        const __varDefaults = ${JSON.stringify(SEMANTIC_VAR_DEFAULTS)};
        const __defaultColor = (requestedKey) => {
          if (!requestedKey) return null;
          let k = String(requestedKey);
          const c = k.lastIndexOf(':'); if (c >= 0) k = k.slice(c + 1);
          const s = k.lastIndexOf('/'); if (s >= 0) k = k.slice(s + 1);
          return __varDefaults[k] || null;
        };
        const boundFill = (variable, requestedKey) => {
          if (!variable) {
            if (requestedKey) globalThis.__unresolvedVars.add(requestedKey);
            // No variable loaded — use the semantic token's real default color
            // so the component stays VISIBLE instead of grey-on-grey.
            return { type: 'SOLID', color: __defaultColor(requestedKey) || { r: 0.5, g: 0.5, b: 0.5 } };
          }
          return figma.variables.setBoundVariableForPaint(
            { type: 'SOLID', color: { r: 0.5, g: 0.5, b: 0.5 } }, 'color', variable
          );
        };
    ` : '';

    // Font loading with caching (shared emitter, includes __font helper)
    const fontLoadCode = this.generateFontLoadCode(collected.fonts);

    // w/h="fill" on the ROOT frame: only meaningful inside an auto-layout
    // parent, and only settable after appendChild (which runs last, below).
    const rootFill = resolveRootFill({ fillWidth, fillHeight, hasParent: !!opts.parent, name });

    return `
      (async function() {
        ${HELPERS_SOURCE}
        ${RESET_NOTES}
        ${fontLoadCode}
        ${LAYOUT_WARN_PRELUDE}
        ${varLoadCode}
        ${smartPosCode}

        let __currentNode = 'root';
        // Declared outside the try so the catch can clean up the partial frame
        // and rethrow the real error (a const inside the try made the catch
        // itself fail with "frame is not defined", hiding the cause).
        let frame = null;
        try {
        frame = figma.createFrame();
        __currentNode = ${JSON.stringify(name)};
        frame.name = ${JSON.stringify(name)};
        frame.resize(${width}, ${height});
        frame.x = smartX;
        frame.y = ${y};
        frame.cornerRadius = ${rounded};
        ${rootFillCode.code}
        ${rootStrokeCode.code}
        ${rootEffectsCode}
        ${rootImageCode}
        frame.layoutMode = '${flex === 'none' || flex === 'stack' || flex === 'free' ? 'NONE' : (flex === 'row' ? 'HORIZONTAL' : 'VERTICAL')}';
        // Figma switches 'include strokes in layout' on when auto-layout is set by code; the editor keeps it off. Match the editor so fill children span the full width.
        try { frame.strokesIncludedInLayout = false; } catch (e) {}
        ${flex === 'none' || flex === 'stack' || flex === 'free' ? '' : `${wrap && flex === 'row' ? `frame.layoutWrap = 'WRAP';` : ''}
        frame.itemSpacing = ${gap};
        frame.paddingTop = ${pt};
        frame.paddingBottom = ${pb};
        frame.paddingLeft = ${pl};
        frame.paddingRight = ${pr};
        frame.primaryAxisAlignItems = '${justifyVal}';
        frame.counterAxisAlignItems = '${alignVal}';
        frame.primaryAxisSizingMode = '${flex === 'col' ? (hugHeight || fillHeight || !hasExplicitHeight ? 'AUTO' : 'FIXED') : (hugWidth || fillWidth || !hasExplicitWidth ? 'AUTO' : 'FIXED')}';
        frame.counterAxisSizingMode = '${flex === 'col' ? (hugWidth || fillWidth || !hasExplicitWidth ? 'AUTO' : 'FIXED') : (hugHeight || fillHeight || !hasExplicitHeight ? 'AUTO' : 'FIXED')}';
        ${wrap && flex === 'row' && wrapGap > 0 ? `frame.counterAxisSpacing = ${wrapGap};` : ''}`}
        ${generateMinMaxCode('frame', props)}
        frame.clipsContent = ${clip};
        ${opacity !== null ? `frame.opacity = ${opacity};` : ''}
        ${visible === false ? `frame.visible = false;` : ''}
        ${locked === true ? `frame.locked = true;` : ''}

        ${childCode}

        ${opts.parent ? `
        // --parent: re-home the finished frame. Done AFTER the children exist
        // so an auto-layout parent measures real content, not the seed size.
        const __p = await figma.getNodeByIdAsync(${JSON.stringify(String(opts.parent))});
        if (!__p) throw new Error('Parent not found: ' + ${JSON.stringify(String(opts.parent))});
        if (!('appendChild' in __p)) throw new Error('Parent cannot contain children: ' + __p.type);
        __p.appendChild(frame);
        ${rootFill.applyAfterAppend ? `
        // w/h="fill" can only be set once the frame HAS a parent, and only if
        // that parent uses auto-layout — hence here and not up with the other
        // sizing props.
        if (__p.layoutMode && __p.layoutMode !== 'NONE') {
          ${fillWidth ? `frame.layoutSizingHorizontal = 'FILL';` : ''}
          ${fillHeight ? `frame.layoutSizingVertical = 'FILL';` : ''}
        } else {
          globalThis.__layoutWarnings.push(${JSON.stringify(`"${name}" fills ${[fillWidth && 'width', fillHeight && 'height'].filter(Boolean).join(' and ')}, but the --parent frame has no auto-layout`)});
        }` : ''}` : ''}
        ${rootFill.warnings.map(w => `globalThis.__layoutWarnings.push(${JSON.stringify(w)});`).join('\n        ')}

        // Surface unresolved var: references like the batch path does, so a
        // themed render that fell back to grey is visible to the caller.
        const __unresolved = globalThis.__unresolvedVars
          ? [...globalThis.__unresolvedVars].sort() : [];
        if (globalThis.__unresolvedVars) globalThis.__unresolvedVars = new Set();
        if (globalThis.__figHugFlush) globalThis.__figHugFlush();
        const __layoutWarnings = globalThis.__layoutWarnings || [];
        globalThis.__layoutWarnings = [];
        const __notes = globalThis.__figNotes ? [...globalThis.__figNotes] : [];
        const __root = ${UNWRAP_ROOT('frame')};
        // What was built, so the caller does not need a second call to check it.
        let __summary = null;
        try { __summary = await globalThis.__figHelpers.describe(__root); } catch (e) {}
        return (__unresolved.length > 0 || __layoutWarnings.length > 0 || __notes.length > 0)
          ? { id: __root.id, name: __root.name, unresolved: __unresolved, layoutWarnings: __layoutWarnings, notes: __notes, summary: __summary }
          : { id: __root.id, name: __root.name, summary: __summary };
        } catch(e) {
          if (frame) { try { frame.remove(); } catch (_) {} }
          throw new Error('[Node: ' + __currentNode + '] ' + (e && e.message ? e.message : String(e)));
        }
      })()
    `;
  }
}
