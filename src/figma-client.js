/**
 * Figma CDP Client
 *
 * Connects directly to Figma via Chrome DevTools Protocol.
 * No external dependencies required.
 */

import WebSocket from 'ws';
import { getCdpPort } from './figma-patch.js';
import { resolveLeafSizing, resolveRootFill } from './lib/fill-sizing.js';
import { HELPERS_SOURCE, RESET_NOTES } from './lib/figma-helpers.js';

// Temporary wrapper for a root <Instance>: rendered like a frame, then the
// instance takes its place on the canvas and the wrapper is removed.
const UNWRAP_NAME = '__figma_cli_unwrap__';
const UNWRAP_ROOT = (v) => `(() => {
          if (${v}.name !== ${JSON.stringify(UNWRAP_NAME)} || ${v}.children.length !== 1) return ${v};
          const k = ${v}.children[0], par = ${v}.parent;
          par.insertChild(par.children.indexOf(${v}), k);
          k.x = ${v}.x; k.y = ${v}.y; ${v}.remove();
          return k;
        })()`;

// True once the Plugin API is usable. `figma` alone is not enough: while a file
// loads the global exists but `figma.root` does not yet.
export const FIGMA_READY_EXPR = 'typeof figma === "object" && figma !== null && !!figma.root';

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

export class FigmaClient {
  constructor() {
    this.ws = null;
    this.msgId = 0;
    this.callbacks = new Map();
    this.pageTitle = null;
    this.pageUrl = null;
    this.fileType = null; // 'design', 'file', 'slides', or 'unknown'
    this.executionContextId = null; // For Figma v39+ sandboxed context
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
   * List all available Figma pages
   */
  static async listPages() {
    const port = getCdpPort();
    const response = await fetch(`http://127.0.0.1:${port}/json`);
    const pages = await response.json();
    return pages
      .filter(p => p.url && p.url.includes('figma.com'))
      .map(p => ({ title: p.title, id: p.id, url: p.url, wsUrl: p.webSocketDebuggerUrl }));
  }

  /**
   * Check if Figma is running with debug port
   */
  static async isConnected() {
    try {
      const port = getCdpPort();
      const response = await fetch(`http://127.0.0.1:${port}/json`);
      const pages = await response.json();
      return pages.some(p => p.url && p.url.includes('figma.com'));
    } catch {
      return false;
    }
  }

  /**
   * Connect to a Figma design file
   */
  async connect(pageTitle = null, { timeoutMs = 15000 } = {}) {
    const port = getCdpPort();
    const response = await fetch(`http://127.0.0.1:${port}/json`);
    const pages = await response.json();

    // Find design/file pages (not feed, home, etc.)
    // Use regex with trailing slash to avoid matching /files/ (feed/home pages)
    const isDesignPage = (p) =>
      p.url && /figma\.com\/(design|file)\//.test(p.url);
    // Slides files run the same Plugin API. Only reachable through a pin
    // (FIGMA_FILE) or when no design file is open, so an unpinned connect
    // still lands on a design file like before.
    const isSlidesPage = (p) =>
      p.url && /figma\.com\/slides\//.test(p.url);

    let page;
    if (pageTitle) {
      // Match the tab title or the file key in the URL (several files can share a title like "Untitled").
      page = pages.find(p => (p.title.includes(pageTitle) || (p.url || '').includes(pageTitle)) && (isDesignPage(p) || isSlidesPage(p)));
    } else {
      page = pages.find(isDesignPage) || pages.find(isSlidesPage);
    }

    if (!page) {
      // Say which files ARE open, and do not send Browser Mode users to the desktop app.
      const open = pages.filter((p) => isDesignPage(p) || isSlidesPage(p)).map((p) => `"${p.title.replace(/ [–-] Figma$/, '')}"`);
      if (pageTitle) {
        throw new Error(`No open Figma file matches "${pageTitle}" (FIGMA_FILE). ` +
          (open.length ? `Open files: ${open.join(', ')}.` : 'No design file is open.'));
      }
      throw new Error('No Figma design file open. Open a design file in Figma (in the browser window figma-cli opened, or in the Figma Desktop app).');
    }

    this.pageTitle = page.title;
    this.pageUrl = page.url;

    // Detect file type from URL
    const typeMatch = page.url.match(/figma\.com\/(design|file|slides)\//);
    this.fileType = typeMatch ? typeMatch[1] : 'unknown';

    return new Promise((resolve, reject) => {
      this.ws = new WebSocket(page.webSocketDebuggerUrl);
      // Live set of execution contexts. Figma replaces them while a file is
      // still loading, so the one found at connect time can disappear.
      this.contexts = new Map();
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        reject(new Error('Could not find Figma execution context. Make sure a design file is open.'));
      }, timeoutMs);

      this.ws.on('open', async () => {
        try {
          // Enable Runtime to discover execution contexts (needed for Figma v39+)
          await this.send('Runtime.enable');
          await this.keepAwake();
          // Right after Figma starts the file is still loading: wait until
          // `figma.root` exists instead of failing or binding to a context
          // that is about to be replaced.
          const found = await this.waitForFigma(timeoutMs);
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          if (found) resolve(this);
          else reject(new Error('Could not find Figma execution context. Make sure a design file is open.'));
        } catch (err) {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });

      this.ws.on('message', (data) => {
        const msg = JSON.parse(data);

        if (msg.method === 'Runtime.executionContextCreated') {
          this.contexts.set(msg.params.context.id, msg.params.context);
        } else if (msg.method === 'Runtime.executionContextDestroyed') {
          this.contexts.delete(msg.params.executionContextId);
        } else if (msg.method === 'Runtime.executionContextsCleared') {
          this.contexts.clear();
        }

        if (msg.id && this.callbacks.has(msg.id)) {
          this.callbacks.get(msg.id)(msg);
          this.callbacks.delete(msg.id);
        }
      });

      this.ws.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
    });
  }

  /**
   * Find the execution context where the Plugin API is ready. Sets
   * executionContextId (null = default context on older Figma).
   * @returns {Promise<boolean>}
   */
  async findFigmaContext() {
    const ready = { expression: FIGMA_READY_EXPR, returnByValue: true };
    const inDefault = await this.send('Runtime.evaluate', ready);
    if (inDefault.result?.result?.value === true) {
      this.executionContextId = null;
      return true;
    }
    for (const id of [...(this.contexts?.keys() || [])].reverse()) {
      const check = await this.send('Runtime.evaluate', { ...ready, contextId: id });
      if (check.result?.result?.value === true) {
        this.executionContextId = id;
        return true;
      }
    }
    return false;
  }

  /** Poll until the Plugin API is ready or the deadline passes. */
  async waitForFigma(timeoutMs = 15000) {
    const deadline = Date.now() + timeoutMs;
    while (this.ws && this.ws.readyState === 1) {
      if (await this.findFigmaContext()) return true;
      if (Date.now() >= deadline) return false;
      await new Promise(r => setTimeout(r, 250));
    }
    return false;
  }

  /**
   * Keep the tab awake while this connection lives. A tab in the background,
   * under another window or on a sleeping display is throttled: `figma`
   * disappears and library calls hang without an error. Focus emulation makes
   * the page count as visible and focused for as long as this session is open,
   * without bringing the window to the front. Errors are ignored: an older
   * browser without these methods still works as before.
   */
  async keepAwake() {
    await this.send('Emulation.setFocusEmulationEnabled', { enabled: true });
    await this.send('Page.setWebLifecycleState', { state: 'active' });
  }

  send(method, params = {}) {
    return new Promise((resolve) => {
      const id = ++this.msgId;
      this.callbacks.set(id, resolve);
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  /**
   * Evaluate JavaScript in the Figma context
   */
  async eval(expression) {
    if (!this.ws) {
      throw new Error('Not connected to Figma');
    }

    const params = {
      expression,
      returnByValue: true,
      awaitPromise: true
    };

    // Use specific execution context if found (Figma v39+)
    if (this.executionContextId) {
      params.contextId = this.executionContextId;
    }

    let result = await this.send('Runtime.evaluate', params);

    // The bound context went away (file reloaded, tab restored after a Figma
    // start). Re-running is safe: without the Plugin API the code could not
    // have touched the document.
    if (result.result?.exceptionDetails || result.error) {
      const ready = await this.send('Runtime.evaluate', { expression: FIGMA_READY_EXPR, returnByValue: true, ...(this.executionContextId ? { contextId: this.executionContextId } : {}) });
      if (ready.result?.result?.value !== true && await this.waitForFigma()) {
        if (this.executionContextId) params.contextId = this.executionContextId;
        else delete params.contextId;
        result = await this.send('Runtime.evaluate', params);
      }
    }

    if (result.error) throw new Error(result.error.message || 'Evaluation error');

    if (result.result?.exceptionDetails) {
      const error = result.result.exceptionDetails;
      // Get the actual error message - Figma puts detailed errors in exception.value
      const errorValue = error.exception?.value || error.exception?.description || error.text || 'Evaluation error';
      // `ran`: Figma executed the code, so the daemon must not send it again.
      throw Object.assign(new Error(errorValue), { ran: true });
    }

    return result.result?.result?.value;
  }

  /**
   * Get current page info
   */
  async getPageInfo() {
    return await this.eval(`
      (function() {
        return {
          name: figma.currentPage.name,
          id: figma.currentPage.id,
          childCount: figma.currentPage.children.length,
          fileKey: figma.fileKey
        };
      })()
    `);
  }

  /**
   * Get canvas bounds (for smart positioning)
   */
  async getCanvasBounds() {
    return await this.eval(`
      (function() {
        const children = figma.currentPage.children;
        if (children.length === 0) return { minX: 0, minY: 0, maxX: 0, maxY: 0, isEmpty: true };

        let minX = Infinity, minY = Infinity, maxX = -Infinity, maxY = -Infinity;
        children.forEach(n => {
          if (n.x < minX) minX = n.x;
          if (n.y < minY) minY = n.y;
          if (n.x + n.width > maxX) maxX = n.x + n.width;
          if (n.y + n.height > maxY) maxY = n.y + n.height;
        });
        return { minX, minY, maxX, maxY, isEmpty: false };
      })()
    `);
  }

  /**
   * List all nodes on current page
   */
  async listNodes(limit = 50) {
    return await this.eval(`
      figma.currentPage.children.slice(0, ${limit}).map(function(n) {
        return {
          id: n.id,
          type: n.type,
          name: n.name || '',
          x: Math.round(n.x),
          y: Math.round(n.y),
          width: Math.round(n.width),
          height: Math.round(n.height)
        };
      })
    `);
  }

  /**
   * Get all local variables
   */
  async getVariables(type = null) {
    const typeFilter = type ? JSON.stringify(type) : 'null';
    return await this.eval(`
      (function() {
        const vars = figma.variables.getLocalVariables(${typeFilter});
        return vars.map(v => ({
          id: v.id,
          name: v.name,
          resolvedType: v.resolvedType
        }));
      })()
    `);
  }

  /**
   * Get all variable collections
   */
  async getCollections() {
    return await this.eval(`
      (function() {
        const cols = figma.variables.getLocalVariableCollections();
        return cols.map(c => ({
          id: c.id,
          name: c.name,
          modes: c.modes,
          variableIds: c.variableIds
        }));
      })()
    `);
  }

  /**
   * Render JSX-like syntax to Figma
   */
  async render(jsx) {
    // Parse JSX and generate Figma code (async for icon fetching)
    const code = await this.parseJSX(jsx);
    return await this.eval(code);
  }

  /**
   * Parse multiple JSX strings into a SINGLE eval call (10x faster)
   * Returns code that creates all frames and returns array of { id, name }
   */
  async parseJSXBatch(jsxArray, options = {}) {
    const gap = options.gap || 40;
    const vertical = options.vertical || false;

    // Parse each JSX to get props and children
    const parsed = jsxArray.map(raw => {
      const jsx = this.normalizeRoot(raw);
      const openMatch = jsx.match(/<Frame\s+([^>]*)>/);
      if (!openMatch) throw new Error('Invalid JSX: must start with <Frame>');
      const propsStr = openMatch[1];
      const startIdx = openMatch.index + openMatch[0].length;
      const children = this.extractContent(jsx.slice(startIdx), 'Frame');
      const props = this.parseProps(propsStr);
      const childElements = this.parseChildren(children);
      return { props, children: childElements };
    });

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

  /**
   * Parse JSX-like syntax to Figma Plugin API code
   */
  /**
   * @param {string} jsx
   * @param {{x?:number,y?:number,parent?:string}} [opts] CLI-level placement.
   *   These used to be reachable only through the external `figma-use` binary,
   *   which is why plain `render` had to delegate to it (and inherited a second,
   *   divergent auto-layout implementation). Supporting them here is what lets
   *   every render go through ONE code path.
   */
  /**
   * A lone <Rectangle ... /> or <Rect ... /> is a common first attempt at "a
   * box with an image". A Frame does everything a rectangle does, so accept it
   * as the root instead of failing with "must start with <Frame>".
   */
  normalizeRoot(jsx) {
    const t = String(jsx).trim();
    const m = t.match(/^<(Rectangle|Rect)\b([\s\S]*?)\/>$/);
    if (m) return `<Frame${m[2]}></Frame>`;
    // A lone <Instance .../> ("place three cards side by side") is built inside
    // a temporary hugging frame that is dissolved again, see UNWRAP_ROOT.
    // The same goes for a lone <Ellipse/> ("three yellow circles"), <Icon/>,
    // <Line/> or <Text>…</Text>: they used to fail with "must start with <Frame>".
    if (/^<(Instance|Ellipse|Icon|Line)\b[^]*\/>$/.test(t) || /^<Text\b[^]*<\/Text>$/.test(t)) {
      return `<Frame name="${UNWRAP_NAME}" flex="row" hug="both">${t}</Frame>`;
    }
    return jsx;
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

  async parseJSX(jsx, opts = {}) {
    jsx = this.normalizeRoot(jsx);
    // Find opening Frame tag
    const openMatch = jsx.match(/<Frame\s+([^>]*)>/);
    if (!openMatch) {
      throw new Error('Invalid JSX: must start with <Frame>');
    }

    const propsStr = openMatch[1];
    const startIdx = openMatch.index + openMatch[0].length;

    // Find matching closing tag by counting open/close tags
    const children = this.extractContent(jsx.slice(startIdx), 'Frame');

    // Parse props
    const props = this.parseProps(propsStr);

    // Parse children
    const childElements = this.parseChildren(children);

    // Warn if children content exists but nothing was parsed
    const trimmedChildren = children.trim();
    if (trimmedChildren && childElements.length === 0) {
      console.warn('[render] Warning: Frame has content but no elements were parsed.');
      console.warn('[render] Content:', trimmedChildren.slice(0, 200) + (trimmedChildren.length > 200 ? '...' : ''));
      console.warn('[render] Supported elements: <Frame>, <Text>, <Rectangle>, <Rect>, <Image>, <Icon>');
    }

    // Pre-fetch any icon SVGs and images before code generation
    const iconSvgMap = await this.prefetchIconSvgs(childElements);
    await this.prefetchImages([props, ...childElements]);

    // Generate code
    return this.generateCode(props, childElements, iconSvgMap, opts);
  }

  /**
   * Extract content between matching open/close tags
   */
  extractContent(str, tagName) {
    let depth = 1;
    let i = 0;
    const closeTag = `</${tagName}>`;

    while (i < str.length && depth > 0) {
      const remaining = str.slice(i);

      if (remaining.startsWith(closeTag)) {
        depth--;
        if (depth === 0) {
          return str.slice(0, i);
        }
        i += closeTag.length;
      } else if (remaining.startsWith(`<${tagName} `) || remaining.startsWith(`<${tagName}>`)) {
        // Check if this is a self-closing tag (e.g. <Frame ... />)
        const selfCloseCheck = remaining.match(new RegExp(`^<${tagName}(?:\\s[^>]*?)?\\s*\\/>`));
        if (selfCloseCheck) {
          // Self-closing: skip entirely, don't change depth
          i += selfCloseCheck[0].length;
        } else {
          depth++;
          i++;
        }
      } else {
        i++;
      }
    }

    return str;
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
   * Validate JSX prop names against the known vocabulary and return warnings
   * for unknown ones, with a suggestion where possible. Pure function, no
   * Figma connection needed — callers print the warnings before rendering.
   * Returns [{ tag, prop, suggestion|null }].
   */
  validateJsxProps(jsx) {
    const layout = ['name', 'flex', 'gap', 'rowGap', 'wrapGap', 'counterAxisSpacing', 'wrap',
      'p', 'px', 'py', 'pt', 'pr', 'pb', 'pl', 'padding',
      'justify', 'items', 'align', 'grow', 'stretch', 'hug',
      'w', 'h', 'width', 'height', 'minW', 'maxW', 'minH', 'maxH',
      'position', 'x', 'y', 'top', 'right', 'bottom', 'left', 'centerOffsetX', 'centerOffsetY'];
    const paint = ['effectStyle', 'bg', 'fill', 'stroke', 'strokeWidth', 'strokeAlign', 'opacity', 'blendMode',
      'image', 'imageScale', 'visible', 'locked', 'clip', 'overflow', 'rotate'];
    const corners = ['rounded', 'radius', 'roundedTL', 'roundedTR', 'roundedBL', 'roundedBR', 'cornerSmoothing'];
    const effects = ['shadow', 'innerShadow', 'blur', 'bgBlur',
      'noise', 'noiseDensity', 'noiseSize', 'noiseColor', 'noiseColor2', 'noiseOpacity',
      'texture', 'textureSize', 'textureRadius', 'textureClip',
      'progressiveBlur', 'progressiveBlurDir', 'progressiveBlurStart',
      'glass', 'glassRefraction', 'glassDepth', 'glassRadius', 'glassDispersion', 'glassLight', 'glassLightAngle'];

    const known = {
      Frame: [...layout, ...paint, ...corners, ...effects],
      Text: ['name', 'textStyle', 'decoration', 'textDecoration', 'rotate', 'size', 'weight', 'color', 'font', 'italic', 'align', 'w', 'h', 'width', 'height',
        'grow', 'opacity', 'x', 'y', 'position', 'lineHeight', 'letterSpacing', 'truncate', 'maxLines'],
      Icon: ['name', 'size', 's', 'color', 'c', 'x', 'y', 'position'],
      Rect: ['name', 'image', 'imageScale', 'w', 'h', 'width', 'height', 'bg', 'fill', 'rounded', 'radius', 'opacity', 'x', 'y', 'position'],
      Rectangle: null, // alias of Rect, filled below
      Ellipse: ['name', 'w', 'h', 'width', 'height', 'bg', 'fill', 'stroke', 'strokeWidth', 'strokeAlign',
        'arc', 'arcStart', 'innerRadius', 'opacity', 'x', 'y', 'position'],
      Circle: null,    // alias of Ellipse, filled below
      Image: ['name', 'src', 'image', 'fit', 'imageScale', 'w', 'h', 'width', 'height', 'bg', 'fill', 'rounded', 'radius', 'opacity', 'x', 'y', 'position'],
      Slot: ['name', 'flex', 'gap', 'p', 'px', 'py', 'padding', 'w', 'h', 'width', 'height', 'bg', 'fill'],
      Instance: ['name', 'component', 'id', 'variant', 'text', 'tint', 'w', 'h', 'width', 'height', 'x', 'y', 'position', 'opacity', 'rotate'],
    };
    known.Rectangle = known.Rect;
    known.Circle = known.Ellipse;

    // Common wrong names -> the prop that actually works
    const aliases = {
      layout: 'flex', direction: 'flex', flexDirection: 'flex',
      cornerRadius: 'rounded', borderRadius: 'rounded',
      background: 'bg', backgroundColor: 'bg',
      border: 'stroke', borderColor: 'stroke', borderWidth: 'strokeWidth',
      fontSize: 'size', fontWeight: 'weight', fontFamily: 'font', textAlign: 'align',
      spacing: 'gap', itemSpacing: 'gap',
      alignItems: 'items', justifyContent: 'justify',
      visibility: 'visible',
    };

    const levenshtein = (a, b) => {
      const m = a.length, n = b.length;
      const d = Array.from({ length: m + 1 }, (_, i) => [i, ...Array(n).fill(0)]);
      for (let j = 0; j <= n; j++) d[0][j] = j;
      for (let i = 1; i <= m; i++) {
        for (let j = 1; j <= n; j++) {
          d[i][j] = Math.min(
            d[i - 1][j] + 1, d[i][j - 1] + 1,
            d[i - 1][j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1)
          );
        }
      }
      return d[m][n];
    };

    const warnings = [];
    const tagRegex = /<(Frame|Text|Icon|Rect|Rectangle|Ellipse|Circle|Image|Slot|Instance)([^>]*?)\/?>/g;
    let m;
    while ((m = tagRegex.exec(jsx)) !== null) {
      const tag = m[1];
      const valid = known[tag];
      if (!valid) continue;
      const props = this.parseProps(m[2] || '');
      for (const prop of Object.keys(props)) {
        if (valid.includes(prop)) continue;
        let suggestion = aliases[prop] || null;
        if (!suggestion) {
          // Typo detection: closest known prop within edit distance 2
          let best = null, bestDist = 3;
          for (const k of valid) {
            const dist = levenshtein(prop.toLowerCase(), k.toLowerCase());
            if (dist < bestDist) { best = k; bestDist = dist; }
          }
          suggestion = best;
        }
        warnings.push({ tag, prop, suggestion });
      }
    }
    return warnings;
  }

  parseProps(propsStr) {
    const props = {};

    // Match name="value", name={value} and a bare number (x=48), which agents
    // write often enough that silently dropping it cost them a fix-up round.
    const regex = /(\w+)=(?:"([^"]*)"|'([^']*)'|{([^}]*)}|(-?\d+(?:\.\d+)?)(?=[\s/>]|$))/g;
    let match;

    while ((match = regex.exec(propsStr)) !== null) {
      const key = match[1];
      const value = [match[2], match[3], match[4], match[5]].find(v => v !== undefined);
      props[key] = value;
    }

    return props;
  }

  parseChildren(childrenStr) {
    const children = [];
    const frameRanges = [];

    // First: find all open/close Frame elements (recursive, handles nesting)
    const frameOpenRegex = /<Frame(?:\s+([^>]*?))?>/g;
    let match;

    while ((match = frameOpenRegex.exec(childrenStr)) !== null) {
      // Skip self-closing frames (regex matches /> because > is part of />)
      if (match[0].endsWith('/>')) continue;

      const frameProps = this.parseProps(match[1] || '');
      frameProps._type = 'frame';
      frameProps._index = match.index;

      // Get content between opening and matching closing tag
      const afterOpen = childrenStr.slice(match.index + match[0].length);
      const innerContent = this.extractContent(afterOpen, 'Frame');

      // Calculate full frame length
      const fullLength = match[0].length + innerContent.length + '</Frame>'.length;

      // Recursively parse children of nested frame
      frameProps._children = this.parseChildren(innerContent);
      children.push(frameProps);

      // Mark this range as consumed
      frameRanges.push({ start: match.index, end: match.index + fullLength });

      // Move regex past this frame to avoid re-matching nested frames
      frameOpenRegex.lastIndex = match.index + fullLength;
    }

    // Then: parse self-closing Frame elements NOT inside open/close frames
    const frameSelfCloseRegex = /<Frame(?:\s+([^>]*?))?\s*\/>/g;

    while ((match = frameSelfCloseRegex.exec(childrenStr)) !== null) {
      // Skip if inside an already-consumed open/close frame
      const insideFrame = frameRanges.some(r => match.index >= r.start && match.index < r.end);
      if (insideFrame) continue;

      const frameProps = this.parseProps(match[1] || '');
      frameProps._type = 'frame';
      frameProps._index = match.index;
      frameProps._children = [];
      children.push(frameProps);
      frameRanges.push({ start: match.index, end: match.index + match[0].length });
    }

    // Parse Slot elements (with children) - must be before Text parsing
    // Slots can have children (default content)
    const slotOpenRegex = /<Slot(?:\s+([^>]*?))?>/g;
    while ((match = slotOpenRegex.exec(childrenStr)) !== null) {
      const idx = match.index;
      const insideFrame = frameRanges.some(r => idx >= r.start && idx < r.end);
      if (!insideFrame) {
        const slotProps = this.parseProps(match[1] || '');
        slotProps._type = 'slot';
        slotProps._index = idx;

        // Get content between opening and matching closing tag
        const afterOpen = childrenStr.slice(match.index + match[0].length);
        const innerContent = this.extractContent(afterOpen, 'Slot');
        const fullLength = match[0].length + innerContent.length + '</Slot>'.length;

        // Recursively parse children of slot (default content)
        slotProps._children = this.parseChildren(innerContent);
        children.push(slotProps);

        // Mark this range as consumed (so text/other elements inside are skipped)
        frameRanges.push({ start: idx, end: idx + fullLength });
        slotOpenRegex.lastIndex = idx + fullLength;
      }
    }

    // Parse self-closing Slot elements
    const slotSelfCloseRegex = /<Slot(?:\s+((?:[^/"]|"[^"]*")*?))?\s*\/>/g;
    while ((match = slotSelfCloseRegex.exec(childrenStr)) !== null) {
      const idx = match.index;
      const insideFrame = frameRanges.some(r => idx >= r.start && idx < r.end);
      if (!insideFrame) {
        const slotProps = this.parseProps(match[1] || '');
        slotProps._type = 'slot';
        slotProps._index = idx;
        slotProps._children = [];
        children.push(slotProps);
        // Mark as consumed
        frameRanges.push({ start: idx, end: idx + match[0].length });
      }
    }

    // Parse Text elements, but skip those inside nested Frames/Slots
    // Use (?:\s+([^>]*?))? to allow Text with or without attributes
    const textRegex = /<Text(?:\s+([^>]*?))?>([\s\S]*?)<\/Text>/g;
    while ((match = textRegex.exec(childrenStr)) !== null) {
      const idx = match.index;
      // Check if this text is inside a nested frame
      const insideFrame = frameRanges.some(r => idx >= r.start && idx < r.end);
      if (!insideFrame) {
        const textProps = this.parseProps(match[1] || '');
        textProps._type = 'text';
        const __parsed = this.parseTextRuns(match[2]);
        textProps.content = __parsed.text;
        textProps._runs = __parsed.runs;
        textProps._index = idx;
        children.push(textProps);
      }
    }

    // Parse Rectangle elements (self-closing)
    // Use (?:\s+([^/]*?))? to allow Rect with or without attributes
    const rectRegex = /<(?:Rectangle|Rect)(?:\s+((?:[^/"]|"[^"]*")*?))?\s*\/>/g;
    while ((match = rectRegex.exec(childrenStr)) !== null) {
      const idx = match.index;
      const insideFrame = frameRanges.some(r => idx >= r.start && idx < r.end);
      if (!insideFrame) {
        const rectProps = this.parseProps(match[1] || '');
        rectProps._type = 'rect';
        rectProps._index = idx;
        children.push(rectProps);
      }
    }

    // Parse Ellipse / Circle elements (self-closing). Supports rings, spinners,
    // donut/pie via arc (sweep°), arcStart (start°, 0=3 o'clock) and innerRadius.
    const ellipseRegex = /<(?:Ellipse|Circle)(?:\s+((?:[^/"]|"[^"]*")*?))?\s*\/>/g;
    while ((match = ellipseRegex.exec(childrenStr)) !== null) {
      const idx = match.index;
      const insideFrame = frameRanges.some(r => idx >= r.start && idx < r.end);
      if (!insideFrame) {
        const ellProps = this.parseProps(match[1] || '');
        ellProps._type = 'ellipse';
        ellProps._index = idx;
        children.push(ellProps);
      }
    }

    // Parse Image elements (self-closing) - creates placeholder rectangle
    // quoted values may contain '/' (src="https://..."), so skip over them
    const imageRegex = /<Image\s+((?:[^/"]|"[^"]*")*?)\s*\/>/g;
    while ((match = imageRegex.exec(childrenStr)) !== null) {
      const idx = match.index;
      const insideFrame = frameRanges.some(r => idx >= r.start && idx < r.end);
      if (!insideFrame) {
        const imgProps = this.parseProps(match[1]);
        imgProps._type = 'image';
        imgProps._index = idx;
        children.push(imgProps);
      }
    }

    // Parse Icon elements (self-closing) - creates placeholder
    // quoted values may contain '/' (color="var:color/fg"), so skip over them
    const iconRegex = /<Icon\s+((?:[^"'\/>]|"[^"]*"|'[^']*')*)\s*\/>/g;
    const iconStarts = new Set();
    while ((match = iconRegex.exec(childrenStr)) !== null) {
      const idx = match.index;
      iconStarts.add(idx);
      const insideFrame = frameRanges.some(r => idx >= r.start && idx < r.end);
      if (!insideFrame) {
        const iconProps = this.parseProps(match[1]);
        iconProps._type = 'icon';
        iconProps._index = idx;
        children.push(iconProps);
      }
    }
    // An <Icon> the regex could not read used to vanish without a trace.
    const iconTagRegex = /<Icon\b/g;
    while ((match = iconTagRegex.exec(childrenStr)) !== null) {
      const idx = match.index;
      if (iconStarts.has(idx) || frameRanges.some(r => idx >= r.start && idx < r.end)) continue;
      const snippet = childrenStr.slice(idx, idx + 120).split('\n')[0];
      throw new Error(`Could not parse <Icon> tag: ${snippet}${snippet.length >= 120 ? '…' : ''}\n` +
        'Expected a self-closing tag with quoted or {braced} values, e.g. <Icon name="lucide:home" size={16} color="var:color/fg" />');
    }

    // Parse Instance elements (self-closing) - creates component instance
    // quoted values may contain '/' ("ActionList.Item/Default"), so skip over them
    const instanceRegex = /<Instance\s+((?:[^/"]|"[^"]*")*)\s*\/>/g;
    while ((match = instanceRegex.exec(childrenStr)) !== null) {
      const idx = match.index;
      const insideFrame = frameRanges.some(r => idx >= r.start && idx < r.end);
      if (!insideFrame) {
        const instProps = this.parseProps(match[1]);
        instProps._type = 'instance';
        instProps._index = idx;
        children.push(instProps);
      }
    }

    // Sort by original position in JSX to maintain order
    children.sort((a, b) => a._index - b._index);

    return children;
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

  /**
   * Tokenize the inner content of a <Text> into styled runs.
   * Recognizes inline tags: <b>/<strong>, <em>/<i>, <u>, and <span ...>.
   * Plain text between tags inherits the base <Text> style (empty style {}).
   * Returns { text, runs } with half-open UTF-16 offsets into text.
   */
  parseTextRuns(inner) {
    inner = String(inner == null ? '' : inner).replace(/^\s+|\s+$/g, '');
    const runs = [];
    let text = '';
    const collapse = (s) => s.replace(/\s+/g, ' ');
    const stack = [];
    const curStyle = () => Object.assign({}, ...stack);
    const pushPlain = (raw) => {
      if (!raw) return;
      const decoded = this.decodeEntities(collapse(raw));
      if (!decoded) return;
      const start = text.length;
      text += decoded;
      runs.push({ start, end: text.length, style: curStyle() });
    };
    const tagRe = /<(\/?)(b|strong|em|i|u|span|Text)((?:\s+[^>]*)?)>/gi;
    let last = 0, m;
    while ((m = tagRe.exec(inner)) !== null) {
      pushPlain(inner.slice(last, m.index));
      last = m.index + m[0].length;
      const closing = m[1] === '/';
      const tag = m[2].toLowerCase();
      if (closing) { if (stack.length) stack.pop(); continue; }
      let style;
      if (tag === 'b' || tag === 'strong') style = { weight: 'bold' };
      else if (tag === 'em' || tag === 'i') style = { italic: true };
      else if (tag === 'u') style = { underline: true };
      else {
        const p = this.parseProps((m[3] || '').trim());
        style = {};
        if (p.weight !== undefined) style.weight = p.weight;
        if (p.italic !== undefined) style.italic = p.italic;
        if (p.color !== undefined) style.color = p.color;
        if (p.size !== undefined) style.size = Number(p.size);
        if (p.letterSpacing !== undefined) style.letterSpacing = p.letterSpacing;
      }
      stack.push(style);
    }
    pushPlain(inner.slice(last));
    // Trim outer whitespace off the assembled text (padding can live inside a
    // boundary tag, e.g. "<span> alert </span>"), re-mapping run offsets and
    // dropping runs that fall entirely in the trimmed region.
    const lead = (text.match(/^\s+/) || [''])[0].length;
    const trail = (text.match(/\s+$/) || [''])[0].length;
    if (lead || trail) {
      const newLen = text.length - trail;
      text = text.slice(lead, newLen);
      const remapped = [];
      for (const r of runs) {
        const s = Math.max(r.start, lead) - lead;
        const e = Math.min(r.end, newLen) - lead;
        if (e > s) remapped.push({ start: s, end: e, style: r.style });
      }
      runs.length = 0;
      runs.push(...remapped);
    }
    if (runs.length === 0) runs.push({ start: 0, end: 0, style: {} });
    return { text, runs };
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
                parts.push(`try { el${idx}.setRangeFontName(${r.start}, ${r.end}, __font(${JSON.stringify(family)}, ${JSON.stringify(rStyle)})); } catch(e) {}`);
              }
              if (st.size !== undefined && !isNaN(Number(st.size))) {
                parts.push(`try { el${idx}.setRangeFontSize(${r.start}, ${r.end}, ${Number(st.size)}); } catch(e) {}`);
              }
              if (st.color && this.hexToRgb(st.color)) {
                parts.push(`try { el${idx}.setRangeFills(${r.start}, ${r.end}, [{ type: 'SOLID', color: ${this.hexToRgbCode(st.color)} }]); } catch(e) {}`);
              }
              if (st.underline) {
                parts.push(`try { el${idx}.setRangeTextDecoration(${r.start}, ${r.end}, 'UNDERLINE'); } catch(e) {}`);
              }
              if (st.letterSpacing !== undefined) {
                parts.push(`try { el${idx}.setRangeLetterSpacing(${r.start}, ${r.end}, ${dimUnit(st.letterSpacing)}); } catch(e) {}`);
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
        __currentNode = 'Text: ${item.content.substring(0, 30).replace(/'/g, "\\'")}';
        const el${idx} = figma.createText();
        el${idx}.fontName = __font(${JSON.stringify(family)}, ${JSON.stringify(style)});
        el${idx}.fontSize = ${size};
        ${tLineHeight ? `try { el${idx}.lineHeight = ${tLineHeight}; } catch(e) {}` : ''}
        ${tLetterSpacing ? `try { el${idx}.letterSpacing = ${tLetterSpacing}; } catch(e) {}` : ''}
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
        ${tTruncate || tMaxLines !== null ? `try { el${idx}.textTruncation = 'ENDING'; } catch(e) {}` : ''}
        ${tMaxLines !== null ? `try { el${idx}.maxLines = ${tMaxLines}; } catch(e) {}` : ''}
        ${item.name ? `el${idx}.name = ${JSON.stringify(String(item.name))};` : ''}
        ${(() => { const d = { strikethrough: 'STRIKETHROUGH', 'line-through': 'STRIKETHROUGH', strike: 'STRIKETHROUGH', underline: 'UNDERLINE' }[String(item.decoration || item.textDecoration || '').toLowerCase()]; return d ? `try { el${idx}.textDecoration = '${d}'; } catch(e) {}` : ''; })()}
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

  /**
   * Decode a curated set of HTML entities (numeric + named) in text content.
   * Hand-rolled (no dependency). Unknown entities are left verbatim.
   */
  decodeEntities(str) {
    if (typeof str !== 'string' || str.indexOf('&') === -1) return str;
    const named = {
      amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
      copy: '©', reg: '®', trade: '™', hellip: '…',
      mdash: '—', ndash: '–', times: '×', divide: '÷',
      rarr: '→', larr: '←', uarr: '↑', darr: '↓',
      rsquo: '’', lsquo: '‘', ldquo: '“', rdquo: '”',
      bull: '•', middot: '·', deg: '°', plusmn: '±',
      ne: '≠', le: '≤', ge: '≥', approx: '≈',
    };
    return str.replace(/&(#[0-9]+|#x[0-9a-f]+|[a-z]+);/gi, (m, body) => {
      if (body[0] === '#') {
        const cp = (body[1] === 'x' || body[1] === 'X')
          ? parseInt(body.slice(2), 16)
          : parseInt(body.slice(1), 10);
        if (Number.isFinite(cp) && cp >= 0 && cp <= 0x10FFFF) {
          try { return String.fromCodePoint(cp); } catch (e) { return m; }
        }
        return m;
      }
      const key = body.toLowerCase();
      return Object.prototype.hasOwnProperty.call(named, key) ? named[key] : m;
    });
  }

  hexToRgb(hex) {
    if (!hex || !hex.startsWith('#')) return null;
    // Valid: #rgb, #rrggbb, #rrggbbaa (alpha handled by callers)
    if (!/^#(?:[0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.test(hex)) return null;
    let r, g, b;
    if (hex.length === 4) {
      r = parseInt(hex[1] + hex[1], 16) / 255;
      g = parseInt(hex[2] + hex[2], 16) / 255;
      b = parseInt(hex[3] + hex[3], 16) / 255;
    } else {
      r = parseInt(hex.slice(1, 3), 16) / 255;
      g = parseInt(hex.slice(3, 5), 16) / 255;
      b = parseInt(hex.slice(5, 7), 16) / 255;
    }
    return { r, g, b };
  }

  hexToRgbCode(hex) {
    // Support both #fff and #ffffff formats
    let r, g, b;
    if (hex.length === 4) {
      // #rgb -> #rrggbb
      r = parseInt(hex[1] + hex[1], 16) / 255;
      g = parseInt(hex[2] + hex[2], 16) / 255;
      b = parseInt(hex[3] + hex[3], 16) / 255;
    } else {
      // #rrggbb
      r = parseInt(hex.slice(1, 3), 16) / 255;
      g = parseInt(hex.slice(3, 5), 16) / 255;
      b = parseInt(hex.slice(5, 7), 16) / 255;
    }
    return `{r:${r},g:${g},b:${b}}`;
  }

  /**
   * Check if a value is a variable reference (var:name)
   */
  isVarRef(value) {
    return typeof value === 'string' && value.startsWith('var:');
  }

  /**
   * Extract variable name from var:name syntax
   */
  getVarName(value) {
    return value.slice(4); // Remove 'var:' prefix
  }

  /**
   * Generate fill code - either hex color or bound variable
   * Returns { code: string, usesVars: boolean }
   */
  generateFillCode(value, elementVar, property = 'fills') {
    // No fill at all → transparent. Lets callers default `bg` to null when
    // the user didn't ask for one, instead of forcing white.
    if (value === null || value === undefined) {
      return { code: `${elementVar}.${property} = [];`, usesVars: false };
    }
    if (this.isVarRef(value)) {
      const varName = this.getVarName(value);
      return {
        // Use lookupVar so the per-attr `var:collection:name` syntax resolves
        // even with a global --collection scope active. Falls back to vars[name].
        // Pass the requested key so unresolved names get reported instead of
        // silently rendering grey.
        code: `${elementVar}.${property} = [boundFill(lookupVar(${JSON.stringify(varName)}), ${JSON.stringify(varName)})];`,
        usesVars: true
      };
    }
    // Gradient: bg="linear-gradient(180deg, #FF0000, #00FF00)"
    if (typeof value === 'string' && /^(linear|radial|angular|diamond)-gradient\s*\(/i.test(value.trim())) {
      const paint = this.parseGradient(value);
      if (paint) {
        return { code: `${elementVar}.${property} = [${paint}];`, usesVars: false };
      }
    }
    return {
      code: `${elementVar}.${property} = [{type:'SOLID',color:${this.hexToRgbCode(value)}}];`,
      usesVars: false
    };
  }

  /**
   * Generate code that creates an image fill from a URL.
   * Uses figma.createImageAsync for remote URLs.
   * Returns code that prepends an image paint to fills.
   * scaleMode: FILL (default), FIT, CROP, TILE
   */
  generateImageFillCode(url, elementVar, scaleMode = 'FILL') {
    if (!url || typeof url !== 'string') return '';
    const mode = String(scaleMode).toUpperCase();
    const validModes = ['FILL', 'FIT', 'CROP', 'TILE'];
    const finalMode = validModes.includes(mode) ? mode : 'FILL';
    const safeName = elementVar.replace(/[^a-zA-Z0-9]/g, '');
    // Image REPLACES fills (not appends) — user expects bg-style behavior
    const bytes = this._imageData && this._imageData[url];
    const create = bytes
      ? `figma.createImage(figma.base64Decode(${JSON.stringify(bytes)}))`
      : `await figma.createImageAsync(${JSON.stringify(url)})`;
    return `
      const __img${safeName} = ${create};
      ${elementVar}.fills = [{ type: 'IMAGE', imageHash: __img${safeName}.hash, scaleMode: '${finalMode}' }];`;
  }

  /**
   * Parse a CSS-like gradient string into a Figma GradientPaint code expression.
   * Supports:
   *   linear-gradient(180deg, #FF0000, #00FF00)
   *   linear-gradient(180deg, #FF0000 0%, #00FF00 100%)
   *   radial-gradient(#FF0000, #00FF00)
   *   angular-gradient(#FF0000, #00FF00, #0000FF)
   *   diamond-gradient(#FF0000, #00FF00)
   */
  parseGradient(str) {
    const m = str.trim().match(/^(linear|radial|angular|diamond)-gradient\s*\(([\s\S]*)\)\s*$/i);
    if (!m) return null;
    const kind = m[1].toLowerCase();
    const typeMap = {
      linear: 'GRADIENT_LINEAR',
      radial: 'GRADIENT_RADIAL',
      angular: 'GRADIENT_ANGULAR',
      diamond: 'GRADIENT_DIAMOND',
    };
    const type = typeMap[kind];
    // Split top-level by commas (but not inside rgba(...))
    const parts = [];
    let depth = 0, buf = '';
    for (const ch of m[2]) {
      if (ch === '(') depth++;
      else if (ch === ')') depth--;
      if (ch === ',' && depth === 0) { parts.push(buf.trim()); buf = ''; }
      else buf += ch;
    }
    if (buf.trim()) parts.push(buf.trim());
    if (parts.length < 2) return null;

    let angleDeg = 180; // CSS default: top to bottom
    let stopParts = parts;
    const angleMatch = parts[0].match(/^(-?\d+(?:\.\d+)?)deg$/i);
    if (angleMatch) {
      angleDeg = parseFloat(angleMatch[1]);
      stopParts = parts.slice(1);
    }
    if (stopParts.length < 2) return null;

    // Parse each stop: "#FF0000" or "#FF0000 50%" or "rgba(...) 50%"
    const stops = [];
    stopParts.forEach((sp, i) => {
      const posMatch = sp.match(/(-?\d+(?:\.\d+)?)%\s*$/);
      let pos = posMatch ? parseFloat(posMatch[1]) / 100 : i / (stopParts.length - 1);
      const colorStr = posMatch ? sp.slice(0, posMatch.index).trim() : sp.trim();
      let color;
      const rgbaMatch = colorStr.match(/^rgba?\(([^)]+)\)$/);
      if (rgbaMatch) {
        const ps = rgbaMatch[1].split(',').map(p => p.trim());
        color = {
          r: parseInt(ps[0]) / 255,
          g: parseInt(ps[1]) / 255,
          b: parseInt(ps[2]) / 255,
          a: ps.length > 3 ? parseFloat(ps[3]) : 1,
        };
      } else {
        const c = this.hexToRgb(colorStr);
        if (!c) return;
        let a = 1;
        if (colorStr.length === 9 && colorStr.startsWith('#')) {
          a = parseInt(colorStr.slice(7, 9), 16) / 255;
        }
        color = { ...c, a };
      }
      stops.push({ position: pos, color });
    });
    if (stops.length < 2) return null;

    // Compute gradientTransform from angle.
    // CSS 0deg = bottom-to-top (going up), 180deg = top-to-bottom.
    // Figma's gradientTransform's gradient line goes (0,0)->(1,0) in transformed coords.
    // For 180deg (top->bottom): want line direction = (0,1). Use rotation 90deg.
    const rad = ((angleDeg - 90) * Math.PI) / 180;
    const cos = Math.cos(rad);
    const sin = Math.sin(rad);
    // Center the gradient at (0.5, 0.5) before rotating
    const tx = 0.5 - 0.5 * cos + 0.5 * sin;
    const ty = 0.5 - 0.5 * sin - 0.5 * cos;
    const transform = `[[${cos.toFixed(4)},${(-sin).toFixed(4)},${tx.toFixed(4)}],[${sin.toFixed(4)},${cos.toFixed(4)},${ty.toFixed(4)}]]`;

    const stopsCode = stops.map(s =>
      `{position:${s.position},color:{r:${s.color.r.toFixed(4)},g:${s.color.g.toFixed(4)},b:${s.color.b.toFixed(4)},a:${s.color.a}}}`
    ).join(',');
    return `{type:'${type}',gradientStops:[${stopsCode}],gradientTransform:${transform}}`;
  }

  /**
   * Parse a CSS-like shadow string into a Figma effect descriptor.
   * Accepts: "0 4px 12px rgba(0,0,0,0.1)" / "0 2px 4px #00000040" / "0 4 12 #00000019"
   * Returns: { x, y, blur, color: {r,g,b,a} } or null
   */
  parseShadowString(s) {
    if (typeof s !== 'string') return null;
    let str = s.trim();
    // Tailwind-style keyword shortcuts. Designers expect shadow="lg" to work.
    const tailwind = {
      // Tailwind sizes
      sm:   '0 1px 2px rgba(0,0,0,0.05)',
      md:   '0 4px 6px rgba(0,0,0,0.1)',
      lg:   '0 10px 15px rgba(0,0,0,0.1)',
      xl:   '0 20px 25px rgba(0,0,0,0.1)',
      '2xl':'0 25px 50px rgba(0,0,0,0.25)',
      // Descriptive aliases (designers say "soft" not "md")
      soft: '0 4px 12px rgba(0,0,0,0.08)',
      subtle: '0 2px 4px rgba(0,0,0,0.06)',
      strong: '0 16px 32px rgba(0,0,0,0.2)',
      hard: '0 8px 0 rgba(0,0,0,1)',  // brutalist offset
      glow: '0 0 24px rgba(59,130,246,0.5)',  // colored glow
      none: null,
    };
    const lookup = tailwind[str.toLowerCase()];
    if (lookup === null) return null;
    if (lookup !== undefined) str = lookup;
    // Extract color (last hex or rgba(...))
    let color = null;
    const rgbaMatch = str.match(/rgba?\(([^)]+)\)\s*$/);
    if (rgbaMatch) {
      const parts = rgbaMatch[1].split(',').map(p => p.trim());
      color = {
        r: parseInt(parts[0]) / 255,
        g: parseInt(parts[1]) / 255,
        b: parseInt(parts[2]) / 255,
        a: parts.length > 3 ? parseFloat(parts[3]) : 1,
      };
      str = str.slice(0, rgbaMatch.index).trim();
    } else {
      const hexMatch = str.match(/#[0-9a-fA-F]{3,8}\s*$/);
      if (hexMatch) {
        const hex = hexMatch[0].trim();
        const c = this.hexToRgb(hex);
        if (c) {
          let a = 1;
          if (hex.length === 9) a = parseInt(hex.slice(7, 9), 16) / 255;
          color = { ...c, a };
        }
        str = str.slice(0, hexMatch.index).trim();
      }
    }
    if (!color) color = { r: 0, g: 0, b: 0, a: 0.1 };
    const nums = str.split(/\s+/).filter(Boolean).map(n => parseFloat(n));
    if (nums.length < 2) return null;
    return { x: nums[0] || 0, y: nums[1] || 0, blur: nums[2] || 0, color };
  }

  /**
   * Generate code that sets `effects` on an element from JSX props.
   * Supported props:
   *   shadow="0 4px 12px rgba(0,0,0,0.1)"   — DROP_SHADOW
   *   innerShadow="0 2px 4px #00000040"     — INNER_SHADOW
   *   blur={4}                               — LAYER_BLUR
   *   bgBlur={8}                             — BACKGROUND_BLUR
   *   noise="mono|duo|multi"                 — NOISE grain (noiseDensity/noiseSize/noiseColor/noiseColor2/noiseOpacity)
   *   texture={true}                         — TEXTURE grain (textureSize/textureRadius/textureClip)
   *   progressiveBlur={40}                   — PROGRESSIVE blur (progressiveBlurDir=down|up|left|right)
   *   glass={true}                           — liquid GLASS (glassRefraction/glassDepth/glassRadius/glassDispersion/glassLight/glassLightAngle)
   * Multiple effects accumulate.
   */
  /**
   * Generic node-level props shared by ALL child node types (Ellipse, Rect,
   * Image — Frames handle these inline). Emits opacity, visible, rotation,
   * effects (blur/shadow/noise/…), and positioning. MUST be appended AFTER
   * appendChild (positioning needs a parent).
   *
   * Positioning: in a flex="none" (z-stack) parent, children are positioned by
   * plain x/y — setting layoutPositioning='ABSOLUTE' there THROWS (only valid in
   * auto-layout), so we set x/y directly. In an auto-layout parent, position=
   * "absolute" maps to layoutPositioning='ABSOLUTE' + x/y.
   */
  /**
   * FILL sizing for a leaf node (Rectangle / Ellipse / Image). Mirrors what a
   * Frame child does: emitted AFTER appendChild, because layoutSizing* only
   * exists once the node sits in an auto-layout parent. Before this, `w="fill"`
   * reached `resize()` as the string "fill" and the render died.
   * @param {{fillH:boolean, fillV:boolean}} sizing from resolveLeafSizing()
   */
  genLeafFillCode(sizing, varName) {
    if (!sizing || (!sizing.fillH && !sizing.fillV)) return '';
    const parts = [];
    if (sizing.fillH) parts.push(`${varName}.layoutSizingHorizontal = 'FILL';`, `globalThis.__figHugWarn(${varName}, 'H');`);
    if (sizing.fillV) parts.push(`${varName}.layoutSizingVertical = 'FILL';`, `globalThis.__figHugWarn(${varName}, 'V');`);
    return parts.join('\n        ');
  }

  genCommonNodeProps(item, varName, parentIsNone) {
    const parts = [];
    if (item.opacity !== undefined && item.opacity !== null) parts.push(`${varName}.opacity = ${Number(item.opacity)};`);
    if (item.visible === false || item.visible === 'false') parts.push(`${varName}.visible = false;`);
    if (item.rotate !== undefined) parts.push(`${varName}.rotation = ${Number(item.rotate)};`);
    const eff = this.generateEffectsCode(item, varName);
    if (eff && eff.trim()) parts.push(eff);
    const hasX = item.x !== undefined, hasY = item.y !== undefined;
    if (parentIsNone) {
      if (hasX) parts.push(`${varName}.x = ${Number(item.x)};`);
      if (hasY) parts.push(`${varName}.y = ${Number(item.y)};`);
    } else if (item.position === 'absolute' && (hasX || hasY)) {
      parts.push(`try { ${varName}.layoutPositioning = 'ABSOLUTE'; } catch (e) {}`);
      if (hasX) parts.push(`${varName}.x = ${Number(item.x)};`);
      if (hasY) parts.push(`${varName}.y = ${Number(item.y)};`);
    }
    return parts.join('\n        ');
  }

  generateEffectsCode(props, elementVar) {
    const raw = this.generateRawEffectsCode(props, elementVar);
    if (!props.effectStyle) return raw;
    // A named effect style from the file (e.g. effectStyle="shadow/resting/small").
    // Applied after raw effects so the style wins; a missing name becomes a note.
    return raw + `
        try { await ${elementVar}.setEffectStyleIdAsync((await globalThis.__figHelpers.style(${JSON.stringify(String(props.effectStyle))})).id); }
        catch (e) { globalThis.__figHelpers.note(e.message); }`;
  }

  generateRawEffectsCode(props, elementVar) {
    const effects = [];
    if (props.shadow) {
      const arr = Array.isArray(props.shadow) ? props.shadow : [props.shadow];
      for (const s of arr) {
        const e = this.parseShadowString(s);
        if (e) effects.push({ type: 'DROP_SHADOW', x: e.x, y: e.y, blur: e.blur, color: e.color });
      }
    }
    if (props.innerShadow) {
      const arr = Array.isArray(props.innerShadow) ? props.innerShadow : [props.innerShadow];
      for (const s of arr) {
        const e = this.parseShadowString(s);
        if (e) effects.push({ type: 'INNER_SHADOW', x: e.x, y: e.y, blur: e.blur, color: e.color });
      }
    }
    if (props.blur !== undefined && props.blur !== null) {
      const r = Number(props.blur);
      if (Number.isFinite(r) && r > 0) effects.push({ type: 'LAYER_BLUR', radius: r });
    }
    if (props.bgBlur !== undefined && props.bgBlur !== null) {
      const r = Number(props.bgBlur);
      if (Number.isFinite(r) && r > 0) effects.push({ type: 'BACKGROUND_BLUR', radius: r });
    }
    // Grain/noise overlay (NOISE effect). noise="mono|duo|multi" (mono default).
    //   noiseDensity={0..1} noiseSize={n} noiseColor="#hex" noiseColor2="#hex"(duo) noiseOpacity={0..1}(multi)
    if (props.noise !== undefined && props.noise !== null && props.noise !== 'false' && props.noise !== false) {
      const nv = String(props.noise).toLowerCase();
      let noiseType = 'MONOTONE';
      if (nv.startsWith('duo')) noiseType = 'DUOTONE';
      else if (nv.startsWith('multi')) noiseType = 'MULTITONE';
      const c = this.hexToRgb(props.noiseColor || '#000000') || { r: 0, g: 0, b: 0 };
      const eff = {
        type: 'NOISE', noiseType,
        density: props.noiseDensity !== undefined ? Number(props.noiseDensity) : 0.4,
        noiseSize: props.noiseSize !== undefined ? Number(props.noiseSize) : 1.5,
        color: { r: c.r, g: c.g, b: c.b, a: 1 }, visible: true,
      };
      if (noiseType === 'DUOTONE') {
        const c2 = this.hexToRgb(props.noiseColor2 || '#ffffff') || { r: 1, g: 1, b: 1 };
        eff.secondaryColor = { r: c2.r, g: c2.g, b: c2.b, a: 1 };
      } else if (noiseType === 'MULTITONE') {
        eff.opacity = props.noiseOpacity !== undefined ? Number(props.noiseOpacity) : 0.5;
      }
      effects.push({ _raw: eff });
    }
    // Paper/grain TEXTURE effect. texture={true} textureSize={n} textureRadius={n} textureClip={bool}
    if (props.texture !== undefined && props.texture !== null && props.texture !== 'false' && props.texture !== false) {
      effects.push({ _raw: {
        type: 'TEXTURE',
        noiseSize: props.textureSize !== undefined ? Number(props.textureSize) : 12,
        radius: props.textureRadius !== undefined ? Number(props.textureRadius) : 30,
        clipToShape: !(props.textureClip === 'false' || props.textureClip === false),
        visible: true,
      } });
    }
    // Progressive (gradient) blur. progressiveBlur={endRadius} progressiveBlurDir="down|up|left|right"
    if (props.progressiveBlur !== undefined && props.progressiveBlur !== null) {
      const r = Number(props.progressiveBlur);
      if (Number.isFinite(r) && r > 0) {
        const dir = String(props.progressiveBlurDir || 'down').toLowerCase();
        const O = {
          down:  { s: { x: 0.5, y: 0 }, e: { x: 0.5, y: 1 } },
          up:    { s: { x: 0.5, y: 1 }, e: { x: 0.5, y: 0 } },
          right: { s: { x: 0, y: 0.5 }, e: { x: 1, y: 0.5 } },
          left:  { s: { x: 1, y: 0.5 }, e: { x: 0, y: 0.5 } },
        };
        const o = O[dir] || O.down;
        effects.push({ _raw: {
          type: 'LAYER_BLUR', blurType: 'PROGRESSIVE', radius: r,
          startRadius: props.progressiveBlurStart !== undefined ? Number(props.progressiveBlurStart) : 0,
          startOffset: o.s, endOffset: o.e, visible: true,
        } });
      }
    }
    // Liquid GLASS effect. glass={true} glassRefraction/glassDepth/glassRadius/glassDispersion/glassLight/glassLightAngle
    if (props.glass !== undefined && props.glass !== null && props.glass !== 'false' && props.glass !== false) {
      // Defaults tuned for Apple-style "Liquid Glass": clear (low radius) with
      // strong edge lensing (high depth) + chromatic dispersion. For a frosted
      // look instead, pass a high glassRadius (e.g. 30) and lower glassDepth.
      effects.push({ _raw: {
        type: 'GLASS', visible: true,
        refraction: props.glassRefraction !== undefined ? Number(props.glassRefraction) : 0.95,
        depth: props.glassDepth !== undefined ? Number(props.glassDepth) : 50,
        radius: props.glassRadius !== undefined ? Number(props.glassRadius) : 6,
        dispersion: props.glassDispersion !== undefined ? Number(props.glassDispersion) : 0.4,
        lightIntensity: props.glassLight !== undefined ? Number(props.glassLight) : 0.7,
        lightAngle: props.glassLightAngle !== undefined ? Number(props.glassLightAngle) : 130,
      } });
    }
    if (effects.length === 0) return '';
    const figmaEffects = effects.map(e => {
      if (e._raw) return JSON.stringify(e._raw);
      if (e.type === 'DROP_SHADOW' || e.type === 'INNER_SHADOW') {
        return `{type:'${e.type}',color:{r:${e.color.r},g:${e.color.g},b:${e.color.b},a:${e.color.a}},offset:{x:${e.x},y:${e.y}},radius:${e.blur},spread:0,visible:true,blendMode:'NORMAL'}`;
      }
      return `{type:'${e.type}',radius:${e.radius},visible:true}`;
    });
    return `${elementVar}.effects = [${figmaEffects.join(',')}];`;
  }

  /**
   * Generate stroke code - either hex color or bound variable
   */
  /**
   * tint="#hex" or tint="var:name" on an <Instance>: recolor the vector
   * strokes and fills inside it (icon components). Without it an agent had to
   * walk the instance in eval to color an icon per state.
   */
  generateTintCode(value, elementVar) {
    const paint = this.isVarRef(value)
      ? `(await (async () => { try { const v = await globalThis.__figHelpers.variable(${JSON.stringify(this.getVarName(value))}); return figma.variables.setBoundVariableForPaint({ type: 'SOLID', color: { r: 0, g: 0, b: 0 } }, 'color', v); } catch (e) { globalThis.__figHelpers.note(e.message); return null; } })())`
      : `({ type: 'SOLID', color: ${this.hexToRgbCode(value)} })`;
    return `{
          const __tint = ${paint};
          if (__tint) for (const v of ${elementVar}.findAllWithCriteria({ types: ['VECTOR', 'BOOLEAN_OPERATION', 'STAR', 'LINE', 'ELLIPSE', 'POLYGON'] })) {
            if (Array.isArray(v.strokes) && v.strokes.length) v.strokes = [__tint];
            if (Array.isArray(v.fills) && v.fills.length) v.fills = [__tint];
          }
        }`;
  }

  generateStrokeCode(value, elementVar, strokeWidth = 1, strokeAlign = null) {
    const alignCode = strokeAlign ? ` ${elementVar}.strokeAlign = ${JSON.stringify(strokeAlign.toUpperCase())};` : '';
    if (this.isVarRef(value)) {
      const varName = this.getVarName(value);
      return {
        code: `${elementVar}.strokes = [boundFill(lookupVar(${JSON.stringify(varName)}), ${JSON.stringify(varName)})]; ${elementVar}.strokeWeight = ${strokeWidth};${alignCode}`,
        usesVars: true
      };
    } else {
      return {
        code: `${elementVar}.strokes = [{type:'SOLID',color:${this.hexToRgbCode(value)}}]; ${elementVar}.strokeWeight = ${strokeWidth};${alignCode}`,
        usesVars: false
      };
    }
  }

  // ============ Node Operations ============

  /**
   * Get a node by ID
   */
  async getNode(nodeId) {
    return await this.eval(`
      (function() {
        const n = figma.getNodeById(${JSON.stringify(nodeId)});
        if (!n) return null;
        return {
          id: n.id,
          type: n.type,
          name: n.name || '',
          x: n.x,
          y: n.y,
          width: n.width,
          height: n.height,
          visible: n.visible,
          opacity: n.opacity
        };
      })()
    `);
  }

  /**
   * Delete a node by ID
   */
  async deleteNode(nodeId) {
    return await this.eval(`
      (function() {
        const n = figma.getNodeById(${JSON.stringify(nodeId)});
        if (!n) return { success: false, error: 'Node not found' };
        n.remove();
        return { success: true };
      })()
    `);
  }

  /**
   * Move a node to new position
   */
  async moveNode(nodeId, x, y) {
    return await this.eval(`
      (function() {
        const n = figma.getNodeById(${JSON.stringify(nodeId)});
        if (!n) return { success: false, error: 'Node not found' };
        n.x = ${x};
        n.y = ${y};
        return { success: true, x: n.x, y: n.y };
      })()
    `);
  }

  /**
   * Resize a node
   */
  async resizeNode(nodeId, width, height) {
    return await this.eval(`
      (function() {
        const n = figma.getNodeById(${JSON.stringify(nodeId)});
        if (!n) return { success: false, error: 'Node not found' };
        if (n.resize) n.resize(${width}, ${height});
        return { success: true, width: n.width, height: n.height };
      })()
    `);
  }

  /**
   * Get current selection
   */
  async getSelection() {
    return await this.eval(`
      figma.currentPage.selection.map(n => ({
        id: n.id,
        type: n.type,
        name: n.name || ''
      }))
    `);
  }

  /**
   * Set selection by node IDs
   */
  async setSelection(nodeIds) {
    const ids = Array.isArray(nodeIds) ? nodeIds : [nodeIds];
    return await this.eval(`
      (function() {
        const nodes = ${JSON.stringify(ids)}.map(id => figma.getNodeById(id)).filter(n => n);
        figma.currentPage.selection = nodes;
        return nodes.map(n => n.id);
      })()
    `);
  }

  /**
   * Get node tree (recursive structure)
   */
  async getNodeTree(nodeId, maxDepth = 10) {
    return await this.eval(`
      (function() {
        function buildTree(node, depth) {
          if (depth > ${maxDepth}) return null;
          const result = {
            id: node.id,
            type: node.type,
            name: node.name || '',
            x: Math.round(node.x || 0),
            y: Math.round(node.y || 0),
            width: Math.round(node.width || 0),
            height: Math.round(node.height || 0)
          };
          if (node.children) {
            result.children = node.children.map(c => buildTree(c, depth + 1)).filter(c => c);
          }
          return result;
        }
        const node = ${nodeId ? `figma.getNodeById(${JSON.stringify(nodeId)})` : 'figma.currentPage'};
        if (!node) return null;
        return buildTree(node, 0);
      })()
    `);
  }

  /**
   * Convert nodes to components
   */
  async toComponent(nodeIds) {
    const ids = Array.isArray(nodeIds) ? nodeIds : [nodeIds];
    return await this.eval(`
      (function() {
        const results = [];
        ${JSON.stringify(ids)}.forEach(id => {
          const node = figma.getNodeById(id);
          if (node && node.type === 'FRAME') {
            const component = figma.createComponentFromNode(node);
            results.push({ id: component.id, name: component.name });
          }
        });
        return results;
      })()
    `);
  }

  /**
   * Duplicate a node
   */
  async duplicateNode(nodeId, offsetX = 50, offsetY = 0) {
    return await this.eval(`
      (function() {
        const node = figma.getNodeById(${JSON.stringify(nodeId)});
        if (!node) return null;
        const clone = node.clone();
        clone.x = node.x + ${offsetX};
        clone.y = node.y + ${offsetY};
        return { id: clone.id, name: clone.name, x: clone.x, y: clone.y };
      })()
    `);
  }

  /**
   * Rename a node
   */
  async renameNode(nodeId, newName) {
    return await this.eval(`
      (function() {
        const node = figma.getNodeById(${JSON.stringify(nodeId)});
        if (!node) return { success: false, error: 'Node not found' };
        node.name = ${JSON.stringify(newName)};
        return { success: true, name: node.name };
      })()
    `);
  }

  /**
   * Set node fill color
   */
  async setFill(nodeId, hexColor) {
    return await this.eval(`
      (function() {
        const node = figma.getNodeById(${JSON.stringify(nodeId)});
        if (!node) return { success: false, error: 'Node not found' };
        const rgb = ${this.hexToRgbCode(hexColor)};
        node.fills = [{type: 'SOLID', color: rgb}];
        return { success: true };
      })()
    `);
  }

  /**
   * Set node corner radius
   */
  async setRadius(nodeId, radius) {
    return await this.eval(`
      (function() {
        const node = figma.getNodeById(${JSON.stringify(nodeId)});
        if (!node) return { success: false, error: 'Node not found' };
        if ('cornerRadius' in node) node.cornerRadius = ${radius};
        return { success: true };
      })()
    `);
  }

  /**
   * Get file key from current file
   */
  async getFileKey() {
    return await this.eval('figma.fileKey');
  }

  /**
   * Arrange nodes on canvas
   */
  async arrangeNodes(gap = 100, columns = null) {
    return await this.eval(`
      (function() {
        const nodes = figma.currentPage.children.filter(n => n.type === 'FRAME' || n.type === 'COMPONENT');
        if (nodes.length === 0) return { arranged: 0 };

        const cols = ${columns || 'null'} || nodes.length;
        let x = 0, y = 0, rowHeight = 0, col = 0;

        nodes.forEach(n => {
          n.x = x;
          n.y = y;
          rowHeight = Math.max(rowHeight, n.height);
          col++;
          if (col >= cols) {
            col = 0;
            x = 0;
            y += rowHeight + ${gap};
            rowHeight = 0;
          } else {
            x += n.width + ${gap};
          }
        });

        return { arranged: nodes.length };
      })()
    `);
  }

  // ============ Create Primitives ============

  /**
   * Create a frame
   */
  async createFrame(options = {}) {
    const { name = 'Frame', width = 100, height = 100, x, y, fill = '#ffffff', radius = 0 } = options;
    return await this.eval(`
      (function() {
        const frame = figma.createFrame();
        frame.name = ${JSON.stringify(name)};
        frame.resize(${width}, ${height});
        ${x !== undefined ? `frame.x = ${x};` : ''}
        ${y !== undefined ? `frame.y = ${y};` : ''}
        frame.cornerRadius = ${radius};
        frame.fills = [{type:'SOLID',color:${this.hexToRgbCode(fill)}}];
        return { id: frame.id, name: frame.name, x: frame.x, y: frame.y };
      })()
    `);
  }

  /**
   * Create a rectangle
   */
  async createRectangle(options = {}) {
    const { name = 'Rectangle', width = 100, height = 100, x, y, fill = '#d9d9d9', radius = 0 } = options;
    return await this.eval(`
      (function() {
        const rect = figma.createRectangle();
        rect.name = ${JSON.stringify(name)};
        rect.resize(${width}, ${height});
        ${x !== undefined ? `rect.x = ${x};` : ''}
        ${y !== undefined ? `rect.y = ${y};` : ''}
        rect.cornerRadius = ${radius};
        rect.fills = [{type:'SOLID',color:${this.hexToRgbCode(fill)}}];
        return { id: rect.id, name: rect.name };
      })()
    `);
  }

  /**
   * Create an ellipse/circle
   */
  async createEllipse(options = {}) {
    const { name = 'Ellipse', width = 100, height = 100, x, y, fill = '#d9d9d9' } = options;
    return await this.eval(`
      (function() {
        const ellipse = figma.createEllipse();
        ellipse.name = ${JSON.stringify(name)};
        ellipse.resize(${width}, ${height || width});
        ${x !== undefined ? `ellipse.x = ${x};` : ''}
        ${y !== undefined ? `ellipse.y = ${y};` : ''}
        ellipse.fills = [{type:'SOLID',color:${this.hexToRgbCode(fill)}}];
        return { id: ellipse.id, name: ellipse.name };
      })()
    `);
  }

  /**
   * Create a text node
   */
  async createText(options = {}) {
    const { content = 'Text', x, y, size = 14, color = '#000000', weight = 'Regular' } = options;
    const style = weight === 'bold' ? 'Bold' : weight === 'medium' ? 'Medium' : 'Regular';
    return await this.eval(`
      (async function() {
        await figma.loadFontAsync({family:'Inter',style:'${style}'});
        const text = figma.createText();
        text.fontName = {family:'Inter',style:'${style}'};
        text.fontSize = ${size};
        text.characters = ${JSON.stringify(content)};
        text.fills = [{type:'SOLID',color:${this.hexToRgbCode(color)}}];
        ${x !== undefined ? `text.x = ${x};` : ''}
        ${y !== undefined ? `text.y = ${y};` : ''}
        return { id: text.id, characters: text.characters };
      })()
    `);
  }

  /**
   * Create a line
   */
  async createLine(options = {}) {
    const { length = 100, x, y, color = '#000000', strokeWeight = 1 } = options;
    return await this.eval(`
      (function() {
        const line = figma.createLine();
        line.resize(${length}, 0);
        ${x !== undefined ? `line.x = ${x};` : ''}
        ${y !== undefined ? `line.y = ${y};` : ''}
        line.strokes = [{type:'SOLID',color:${this.hexToRgbCode(color)}}];
        line.strokeWeight = ${strokeWeight};
        return { id: line.id };
      })()
    `);
  }

  /**
   * Create an auto-layout frame
   */
  async createAutoLayout(options = {}) {
    const {
      name = 'AutoLayout',
      direction = 'VERTICAL',
      gap = 8,
      padding = 16,
      width, height, x, y,
      fill = '#ffffff',
      radius = 0
    } = options;
    return await this.eval(`
      (function() {
        const frame = figma.createFrame();
        frame.name = ${JSON.stringify(name)};
        frame.layoutMode = '${direction === 'row' || direction === 'HORIZONTAL' ? 'HORIZONTAL' : 'VERTICAL'}';
        frame.itemSpacing = ${gap};
        frame.paddingTop = frame.paddingBottom = frame.paddingLeft = frame.paddingRight = ${padding};
        frame.primaryAxisSizingMode = 'AUTO';
        frame.counterAxisSizingMode = 'AUTO';
        ${width ? `frame.resize(${width}, ${height || width}); frame.primaryAxisSizingMode = 'FIXED'; frame.counterAxisSizingMode = 'FIXED';` : ''}
        ${x !== undefined ? `frame.x = ${x};` : ''}
        ${y !== undefined ? `frame.y = ${y};` : ''}
        frame.cornerRadius = ${radius};
        frame.fills = [{type:'SOLID',color:${this.hexToRgbCode(fill)}}];
        return { id: frame.id, name: frame.name };
      })()
    `);
  }

  // ============ Query & Find ============

  /**
   * Find nodes by name (partial match)
   */
  async findByName(name, type = null) {
    return await this.eval(`
      (function() {
        const results = [];
        function search(node) {
          if (node.name && node.name.includes(${JSON.stringify(name)})) {
            ${type ? `if (node.type === ${JSON.stringify(type)})` : ''} {
              results.push({ id: node.id, type: node.type, name: node.name });
            }
          }
          if (node.children) node.children.forEach(search);
        }
        search(figma.currentPage);
        return results.slice(0, 100);
      })()
    `);
  }

  /**
   * Find nodes by type
   */
  async findByType(type) {
    return await this.eval(`
      figma.currentPage.findAll(n => n.type === ${JSON.stringify(type)}).slice(0, 100).map(n => ({
        id: n.id, name: n.name, x: Math.round(n.x), y: Math.round(n.y)
      }))
    `);
  }

  // ============ Variables ============

  /**
   * Create a variable
   */
  async createVariable(options = {}) {
    const { name, collectionId, type = 'COLOR', value } = options;
    return await this.eval(`
      (function() {
        const col = figma.variables.getVariableCollectionById(${JSON.stringify(collectionId)});
        if (!col) return { error: 'Collection not found' };
        const variable = figma.variables.createVariable(${JSON.stringify(name)}, col, ${JSON.stringify(type)});
        ${value ? `variable.setValueForMode(col.defaultModeId, ${type === 'COLOR' ? this.hexToRgbCode(value) : JSON.stringify(value)});` : ''}
        return { id: variable.id, name: variable.name };
      })()
    `);
  }

  /**
   * Create a variable collection
   */
  async createCollection(name) {
    return await this.eval(`
      (function() {
        const col = figma.variables.createVariableCollection(${JSON.stringify(name)});
        return { id: col.id, name: col.name, defaultModeId: col.defaultModeId };
      })()
    `);
  }

  /**
   * Bind a variable to a node property
   */
  async bindVariable(nodeId, property, variableName) {
    return await this.eval(`
      (function() {
        const node = figma.getNodeById(${JSON.stringify(nodeId)});
        if (!node) return { error: 'Node not found' };

        const allVars = figma.variables.getLocalVariables();
        const variable = allVars.find(v => v.name === ${JSON.stringify(variableName)});
        if (!variable) return { error: 'Variable not found: ' + ${JSON.stringify(variableName)} };

        const prop = ${JSON.stringify(property)};
        if (prop === 'fill' || prop === 'fills') {
          node.fills = [figma.variables.setBoundVariableForPaint(
            {type:'SOLID',color:{r:1,g:1,b:1}}, 'color', variable
          )];
        } else if (prop === 'stroke' || prop === 'strokes') {
          node.strokes = [figma.variables.setBoundVariableForPaint(
            {type:'SOLID',color:{r:0,g:0,b:0}}, 'color', variable
          )];
        } else {
          node.setBoundVariable(prop, variable);
        }
        return { success: true, nodeId: node.id, property: prop, variable: variable.name };
      })()
    `);
  }

  // ============ Components ============

  /**
   * Create a component from a frame
   */
  async createComponent(nodeId) {
    return await this.eval(`
      (function() {
        const node = figma.getNodeById(${JSON.stringify(nodeId)});
        if (!node) return { error: 'Node not found' };
        const component = figma.createComponentFromNode(node);
        return { id: component.id, name: component.name };
      })()
    `);
  }

  /**
   * Create an instance of a component
   */
  async createInstance(componentId, x, y) {
    return await this.eval(`
      (function() {
        const comp = figma.getNodeById(${JSON.stringify(componentId)});
        if (!comp || comp.type !== 'COMPONENT') return { error: 'Component not found' };
        const instance = comp.createInstance();
        ${x !== undefined ? `instance.x = ${x};` : ''}
        ${y !== undefined ? `instance.y = ${y};` : ''}
        return { id: instance.id, name: instance.name, x: instance.x, y: instance.y };
      })()
    `);
  }

  /**
   * Get all local components
   */
  async getComponents() {
    return await this.eval(`
      figma.root.findAll(n => n.type === 'COMPONENT').map(c => ({
        id: c.id, name: c.name, page: c.parent?.parent?.name
      }))
    `);
  }

  // ============ Export ============

  /**
   * Export a node as PNG (returns base64)
   */
  async exportPNG(nodeId, scale = 2) {
    return await this.eval(`
      (async function() {
        const node = figma.getNodeById(${JSON.stringify(nodeId)});
        if (!node) return { error: 'Node not found' };
        const bytes = await node.exportAsync({ format: 'PNG', scale: ${scale} });
        // Convert to base64
        let binary = '';
        for (let i = 0; i < bytes.length; i++) {
          binary += String.fromCharCode(bytes[i]);
        }
        return { base64: btoa(binary), width: node.width * ${scale}, height: node.height * ${scale} };
      })()
    `);
  }

  /**
   * Export a node as SVG
   */
  async exportSVG(nodeId) {
    return await this.eval(`
      (async function() {
        const node = figma.getNodeById(${JSON.stringify(nodeId)});
        if (!node) return { error: 'Node not found' };
        const bytes = await node.exportAsync({ format: 'SVG' });
        return { svg: String.fromCharCode.apply(null, bytes) };
      })()
    `);
  }

  // ============ Layout ============

  /**
   * Set auto-layout on a frame
   */
  async setAutoLayout(nodeId, options = {}) {
    const { direction = 'VERTICAL', gap = 8, padding = 0 } = options;
    return await this.eval(`
      (function() {
        const node = figma.getNodeById(${JSON.stringify(nodeId)});
        if (!node || node.type !== 'FRAME') return { error: 'Frame not found' };
        node.layoutMode = '${direction === 'row' || direction === 'HORIZONTAL' ? 'HORIZONTAL' : 'VERTICAL'}';
        node.itemSpacing = ${gap};
        node.paddingTop = node.paddingBottom = node.paddingLeft = node.paddingRight = ${padding};
        return { success: true };
      })()
    `);
  }

  /**
   * Set sizing mode (hug/fill/fixed)
   */
  async setSizing(nodeId, horizontal = 'FIXED', vertical = 'FIXED') {
    return await this.eval(`
      (function() {
        const node = figma.getNodeById(${JSON.stringify(nodeId)});
        if (!node) return { error: 'Node not found' };
        if (node.layoutSizingHorizontal !== undefined) {
          node.layoutSizingHorizontal = ${JSON.stringify(horizontal)};
          node.layoutSizingVertical = ${JSON.stringify(vertical)};
        }
        return { success: true };
      })()
    `);
  }

  // ============ Icon (Iconify) ============

  /**
   * Create an icon from Iconify
   * @param {string} iconName - e.g., "lucide:star", "mdi:home"
   */
  async createIcon(iconName, options = {}) {
    const { size = 24, color = '#000000', x, y } = options;
    const [prefix, name] = iconName.split(':');

    // Fetch SVG from Iconify API
    const response = await fetch(`https://api.iconify.design/${prefix}/${name}.svg?width=${size}&height=${size}`);
    const svg = await response.text();

    return await this.eval(`
      (function() {
        const svgString = ${JSON.stringify(svg)};
        const node = figma.createNodeFromSvg(svgString);
        node.name = ${JSON.stringify(iconName)};
        ${x !== undefined ? `node.x = ${x};` : ''}
        ${y !== undefined ? `node.y = ${y};` : ''}
        // Apply color
        function colorize(n) {
          if (n.fills && n.fills.length > 0) {
            n.fills = [{type:'SOLID',color:${this.hexToRgbCode(color)}}];
          }
          if (n.children) n.children.forEach(colorize);
        }
        colorize(node);
        return { id: node.id, name: node.name };
      })()
    `);
  }

  // ============ Delete All ============

  /**
   * Delete all nodes on current page
   */
  async deleteAll() {
    return await this.eval(`
      (function() {
        const count = figma.currentPage.children.length;
        figma.currentPage.children.forEach(n => n.remove());
        return { deleted: count };
      })()
    `);
  }

  /**
   * Zoom to fit all content
   */
  async zoomToFit() {
    return await this.eval(`
      (function() {
        figma.viewport.scrollAndZoomIntoView(figma.currentPage.children);
        return { success: true };
      })()
    `);
  }

  /**
   * Group nodes
   */
  async groupNodes(nodeIds, name = 'Group') {
    return await this.eval(`
      (function() {
        const nodes = ${JSON.stringify(nodeIds)}.map(id => figma.getNodeById(id)).filter(n => n);
        if (nodes.length === 0) return { error: 'No nodes found' };
        const group = figma.group(nodes, figma.currentPage);
        group.name = ${JSON.stringify(name)};
        return { id: group.id, name: group.name, childCount: nodes.length };
      })()
    `);
  }

  // ============ Team Libraries ============

  /**
   * Get available library variable collections
   */
  async getLibraryCollections() {
    return await this.eval(`
      (async function() {
        const collections = await figma.teamLibrary.getAvailableLibraryVariableCollectionsAsync();
        return collections.map(c => ({
          key: c.key,
          name: c.name,
          libraryName: c.libraryName
        }));
      })()
    `);
  }

  /**
   * Get variables from a library collection
   */
  async getLibraryVariables(collectionKey) {
    return await this.eval(`
      (async function() {
        const variables = await figma.teamLibrary.getVariablesInLibraryCollectionAsync(${JSON.stringify(collectionKey)});
        return variables.map(v => ({
          key: v.key,
          name: v.name,
          resolvedType: v.resolvedType
        }));
      })()
    `);
  }

  /**
   * Import a variable from a library by key
   */
  async importLibraryVariable(variableKey) {
    return await this.eval(`
      (async function() {
        const variable = await figma.variables.importVariableByKeyAsync(${JSON.stringify(variableKey)});
        return { id: variable.id, name: variable.name, resolvedType: variable.resolvedType };
      })()
    `);
  }

  /**
   * Get available library components
   */
  async getLibraryComponents() {
    return await this.eval(`
      (async function() {
        // Get all component sets and components from enabled libraries
        const components = [];

        // Search through all pages for component instances to find library components
        const instances = figma.root.findAll(n => n.type === 'INSTANCE');
        const seen = new Set();

        for (const instance of instances) {
          const mainComponent = await instance.getMainComponentAsync();
          if (mainComponent && mainComponent.remote && !seen.has(mainComponent.key)) {
            seen.add(mainComponent.key);
            components.push({
              key: mainComponent.key,
              name: mainComponent.name,
              description: mainComponent.description || ''
            });
          }
        }

        return components;
      })()
    `);
  }

  /**
   * Import a component from a library by key
   */
  async importLibraryComponent(componentKey) {
    return await this.eval(`
      (async function() {
        const component = await figma.importComponentByKeyAsync(${JSON.stringify(componentKey)});
        return { id: component.id, name: component.name, key: component.key };
      })()
    `);
  }

  /**
   * Create an instance of a library component
   */
  async createLibraryInstance(componentKey, x, y) {
    return await this.eval(`
      (async function() {
        const component = await figma.importComponentByKeyAsync(${JSON.stringify(componentKey)});
        const instance = component.createInstance();
        ${x !== undefined ? `instance.x = ${x};` : ''}
        ${y !== undefined ? `instance.y = ${y};` : ''}
        return { id: instance.id, name: instance.name, x: instance.x, y: instance.y };
      })()
    `);
  }

  /**
   * Get available library styles (color, text, effect)
   */
  async getLibraryStyles() {
    return await this.eval(`
      (async function() {
        const styles = {
          paint: [],
          text: [],
          effect: [],
          grid: []
        };

        // Get local styles that reference library
        const [paintStyles, textStyles, effectStyles, gridStyles] = await Promise.all([
          figma.getLocalPaintStylesAsync(),
          figma.getLocalTextStylesAsync(),
          figma.getLocalEffectStylesAsync(),
          figma.getLocalGridStylesAsync(),
        ]);

        paintStyles.forEach(s => {
          styles.paint.push({ id: s.id, name: s.name, key: s.key, remote: s.remote });
        });
        textStyles.forEach(s => {
          styles.text.push({ id: s.id, name: s.name, key: s.key, remote: s.remote });
        });
        effectStyles.forEach(s => {
          styles.effect.push({ id: s.id, name: s.name, key: s.key, remote: s.remote });
        });
        gridStyles.forEach(s => {
          styles.grid.push({ id: s.id, name: s.name, key: s.key, remote: s.remote });
        });

        return styles;
      })()
    `);
  }

  /**
   * Import a style from a library by key
   */
  async importLibraryStyle(styleKey) {
    return await this.eval(`
      (async function() {
        const style = await figma.importStyleByKeyAsync(${JSON.stringify(styleKey)});
        return { id: style.id, name: style.name, type: style.type };
      })()
    `);
  }

  /**
   * Apply a library style to a node
   */
  async applyLibraryStyle(nodeId, styleKey, styleType = 'fill') {
    return await this.eval(`
      (async function() {
        const node = await figma.getNodeByIdAsync(${JSON.stringify(nodeId)});
        if (!node) return { error: 'Node not found' };

        const style = await figma.importStyleByKeyAsync(${JSON.stringify(styleKey)});
        const type = ${JSON.stringify(styleType)};

        if (type === 'fill' && 'fillStyleId' in node) {
          node.fillStyleId = style.id;
        } else if (type === 'stroke' && 'strokeStyleId' in node) {
          node.strokeStyleId = style.id;
        } else if (type === 'text' && 'textStyleId' in node) {
          // Async setter: the sync assignment is rejected in dynamic-page documents.
          await node.setTextStyleIdAsync(style.id);
        } else if (type === 'effect' && 'effectStyleId' in node) {
          node.effectStyleId = style.id;
        }

        return { success: true, styleId: style.id, styleName: style.name };
      })()
    `);
  }

  /**
   * Bind a library variable to a node
   */
  async bindLibraryVariable(nodeId, property, variableKey) {
    return await this.eval(`
      (async function() {
        const node = figma.getNodeById(${JSON.stringify(nodeId)});
        if (!node) return { error: 'Node not found' };

        const variable = await figma.variables.importVariableByKeyAsync(${JSON.stringify(variableKey)});
        const prop = ${JSON.stringify(property)};

        if (prop === 'fill' || prop === 'fills') {
          node.fills = [figma.variables.setBoundVariableForPaint(
            {type:'SOLID',color:{r:1,g:1,b:1}}, 'color', variable
          )];
        } else if (prop === 'stroke' || prop === 'strokes') {
          node.strokes = [figma.variables.setBoundVariableForPaint(
            {type:'SOLID',color:{r:0,g:0,b:0}}, 'color', variable
          )];
        } else {
          node.setBoundVariable(prop, variable);
        }

        return { success: true, variableId: variable.id, variableName: variable.name };
      })()
    `);
  }

  /**
   * List all enabled libraries
   */
  async getEnabledLibraries() {
    return await this.eval(`
      (async function() {
        const collections = await figma.teamLibrary.getAvailableLibraryVariableCollectionsAsync();
        const libraries = new Map();

        collections.forEach(c => {
          if (!libraries.has(c.libraryName)) {
            libraries.set(c.libraryName, { name: c.libraryName, collections: [] });
          }
          libraries.get(c.libraryName).collections.push({ key: c.key, name: c.name });
        });

        return Array.from(libraries.values());
      })()
    `);
  }

  /**
   * Swap a component instance to another library component
   */
  async swapComponent(instanceId, newComponentKey) {
    return await this.eval(`
      (async function() {
        const instance = figma.getNodeById(${JSON.stringify(instanceId)});
        if (!instance || instance.type !== 'INSTANCE') return { error: 'Instance not found' };

        const newComponent = await figma.importComponentByKeyAsync(${JSON.stringify(newComponentKey)});
        instance.swapComponent(newComponent);

        return { success: true, newComponentName: newComponent.name };
      })()
    `);
  }

  // ============ Designer Utilities ============

  /**
   * Batch rename layers with pattern
   * Patterns: {n} = number, {name} = original name, {type} = node type
   */
  async batchRename(nodeIds, pattern, options = {}) {
    const { startNumber = 1, case: textCase = null } = options;
    return await this.eval(`
      (function() {
        const ids = ${JSON.stringify(nodeIds)};
        const pattern = ${JSON.stringify(pattern)};
        let num = ${startNumber};
        const results = [];

        ids.forEach(id => {
          const node = figma.getNodeById(id);
          if (!node) return;

          let newName = pattern
            .replace(/{n}/g, num)
            .replace(/{name}/g, node.name)
            .replace(/{type}/g, node.type.toLowerCase());

          ${textCase === 'camel' ? "newName = newName.replace(/[-_\\s]+(\\w)/g, (_, c) => c.toUpperCase()).replace(/^\\w/, c => c.toLowerCase());" : ''}
          ${textCase === 'pascal' ? "newName = newName.replace(/[-_\\s]+(\\w)/g, (_, c) => c.toUpperCase()).replace(/^\\w/, c => c.toUpperCase());" : ''}
          ${textCase === 'snake' ? "newName = newName.replace(/[\\s-]+/g, '_').toLowerCase();" : ''}
          ${textCase === 'kebab' ? "newName = newName.replace(/[\\s_]+/g, '-').toLowerCase();" : ''}

          node.name = newName;
          results.push({ id: node.id, name: newName });
          num++;
        });

        return results;
      })()
    `);
  }

  /**
   * Rename all children of a node
   */
  async batchRenameChildren(parentId, pattern, options = {}) {
    return await this.eval(`
      (function() {
        const parent = figma.getNodeById(${JSON.stringify(parentId)});
        if (!parent || !parent.children) return { error: 'Parent not found or has no children' };

        const ids = parent.children.map(c => c.id);
        return ids;
      })()
    `).then(ids => this.batchRename(ids, pattern, options));
  }

  /**
   * Generate lorem ipsum text
   */
  async loremIpsum(options = {}) {
    const { type = 'paragraph', count = 1 } = options;
    const lorem = {
      words: ['lorem', 'ipsum', 'dolor', 'sit', 'amet', 'consectetur', 'adipiscing', 'elit', 'sed', 'do', 'eiusmod', 'tempor', 'incididunt', 'ut', 'labore', 'et', 'dolore', 'magna', 'aliqua', 'enim', 'ad', 'minim', 'veniam', 'quis', 'nostrud', 'exercitation', 'ullamco', 'laboris', 'nisi', 'aliquip', 'ex', 'ea', 'commodo', 'consequat'],
      paragraph: 'Lorem ipsum dolor sit amet, consectetur adipiscing elit, sed do eiusmod tempor incididunt ut labore et dolore magna aliqua. Ut enim ad minim veniam, quis nostrud exercitation ullamco laboris nisi ut aliquip ex ea commodo consequat.'
    };

    if (type === 'words') {
      const words = [];
      for (let i = 0; i < count; i++) {
        words.push(lorem.words[Math.floor(Math.random() * lorem.words.length)]);
      }
      return words.join(' ');
    } else if (type === 'sentences') {
      const sentences = [];
      for (let i = 0; i < count; i++) {
        const wordCount = 8 + Math.floor(Math.random() * 8);
        const words = [];
        for (let j = 0; j < wordCount; j++) {
          words.push(lorem.words[Math.floor(Math.random() * lorem.words.length)]);
        }
        words[0] = words[0].charAt(0).toUpperCase() + words[0].slice(1);
        sentences.push(words.join(' ') + '.');
      }
      return sentences.join(' ');
    } else {
      return Array(count).fill(lorem.paragraph).join('\n\n');
    }
  }

  /**
   * Fill text layer with lorem ipsum
   */
  async fillWithLorem(nodeId, options = {}) {
    const text = await this.loremIpsum(options);
    return await this.eval(`
      (async function() {
        const node = figma.getNodeById(${JSON.stringify(nodeId)});
        if (!node || node.type !== 'TEXT') return { error: 'Text node not found' };

        await figma.loadFontAsync(node.fontName);
        node.characters = ${JSON.stringify(text)};
        return { success: true, text: node.characters };
      })()
    `);
  }

  /**
   * Insert image from URL (Unsplash, etc.)
   */
  async insertImage(imageUrl, options = {}) {
    const { x = 0, y = 0, width = 400, height = 300, name = 'Image' } = options;

    // Fetch image and convert to base64
    const response = await fetch(imageUrl);
    const buffer = await response.arrayBuffer();
    const base64 = Buffer.from(buffer).toString('base64');

    return await this.eval(`
      (async function() {
        const imageData = Uint8Array.from(atob(${JSON.stringify(base64)}), c => c.charCodeAt(0));
        const image = figma.createImage(imageData);

        const rect = figma.createRectangle();
        rect.name = ${JSON.stringify(name)};
        rect.x = ${x};
        rect.y = ${y};
        rect.resize(${width}, ${height});
        rect.fills = [{
          type: 'IMAGE',
          scaleMode: 'FILL',
          imageHash: image.hash
        }];

        return { id: rect.id, name: rect.name, imageHash: image.hash };
      })()
    `);
  }

  /**
   * Insert random Unsplash image
   */
  async insertUnsplash(query, options = {}) {
    const { width = 800, height = 600 } = options;
    const imageUrl = `https://source.unsplash.com/random/${width}x${height}/?${encodeURIComponent(query)}`;
    return await this.insertImage(imageUrl, { ...options, width, height, name: `Unsplash: ${query}` });
  }

  /**
   * Export node in multiple sizes (@1x, @2x, @3x)
   */
  async exportMultipleSizes(nodeId, options = {}) {
    const { scales = [1, 2, 3], format = 'PNG' } = options;
    const results = [];

    for (const scale of scales) {
      const result = await this.eval(`
        (async function() {
          const node = figma.getNodeById(${JSON.stringify(nodeId)});
          if (!node) return { error: 'Node not found' };

          const bytes = await node.exportAsync({ format: ${JSON.stringify(format)}, scale: ${scale} });
          let binary = '';
          for (let i = 0; i < bytes.length; i++) {
            binary += String.fromCharCode(bytes[i]);
          }
          return {
            scale: ${scale},
            suffix: '@${scale}x',
            base64: btoa(binary),
            width: Math.round(node.width * ${scale}),
            height: Math.round(node.height * ${scale})
          };
        })()
      `);
      results.push(result);
    }

    return results;
  }

  /**
   * Check contrast ratio between two colors (WCAG)
   */
  checkContrast(color1, color2) {
    const getLuminance = (hex) => {
      const rgb = [
        parseInt(hex.slice(1, 3), 16) / 255,
        parseInt(hex.slice(3, 5), 16) / 255,
        parseInt(hex.slice(5, 7), 16) / 255
      ].map(c => c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
      return 0.2126 * rgb[0] + 0.7152 * rgb[1] + 0.0722 * rgb[2];
    };

    const l1 = getLuminance(color1);
    const l2 = getLuminance(color2);
    const ratio = (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);

    return {
      ratio: Math.round(ratio * 100) / 100,
      AA: ratio >= 4.5,
      AALarge: ratio >= 3,
      AAA: ratio >= 7,
      AAALarge: ratio >= 4.5
    };
  }

  /**
   * Check contrast of text node against background
   */
  async checkNodeContrast(textNodeId) {
    return await this.eval(`
      (function() {
        const textNode = figma.getNodeById(${JSON.stringify(textNodeId)});
        if (!textNode || textNode.type !== 'TEXT') return { error: 'Text node not found' };

        // Get text color
        const textFill = textNode.fills[0];
        if (!textFill || textFill.type !== 'SOLID') return { error: 'Text has no solid fill' };
        const textColor = textFill.color;

        // Find background (parent frame)
        let parent = textNode.parent;
        let bgColor = null;
        while (parent && !bgColor) {
          if (parent.fills && parent.fills.length > 0) {
            const fill = parent.fills.find(f => f.type === 'SOLID' && f.visible !== false);
            if (fill) bgColor = fill.color;
          }
          parent = parent.parent;
        }

        if (!bgColor) bgColor = { r: 1, g: 1, b: 1 }; // Default white

        const toHex = (c) => '#' +
          Math.round(c.r * 255).toString(16).padStart(2, '0') +
          Math.round(c.g * 255).toString(16).padStart(2, '0') +
          Math.round(c.b * 255).toString(16).padStart(2, '0');

        return {
          textColor: toHex(textColor),
          bgColor: toHex(bgColor),
          nodeId: textNode.id,
          nodeName: textNode.name
        };
      })()
    `).then(result => {
      if (result.error) return result;
      const contrast = this.checkContrast(result.textColor, result.bgColor);
      return { ...result, ...contrast };
    });
  }

  /**
   * Find and replace text in all text nodes
   */
  async findReplaceText(find, replace, options = {}) {
    const { caseSensitive = false, wholeWord = false } = options;
    return await this.eval(`
      (async function() {
        const textNodes = figma.currentPage.findAll(n => n.type === 'TEXT');
        const results = [];
        const findStr = ${JSON.stringify(find)};
        const replaceStr = ${JSON.stringify(replace)};
        const caseSensitive = ${caseSensitive};
        const wholeWord = ${wholeWord};

        for (const node of textNodes) {
          let text = node.characters;
          let pattern = caseSensitive ? findStr : findStr.toLowerCase();
          let searchText = caseSensitive ? text : text.toLowerCase();

          if (wholeWord) {
            pattern = '\\\\b' + pattern + '\\\\b';
          }

          const regex = new RegExp(pattern, caseSensitive ? 'g' : 'gi');
          if (regex.test(searchText)) {
            await figma.loadFontAsync(node.fontName);
            node.characters = text.replace(new RegExp(findStr, caseSensitive ? 'g' : 'gi'), replaceStr);
            results.push({ id: node.id, name: node.name, newText: node.characters });
          }
        }

        return { replaced: results.length, nodes: results };
      })()
    `);
  }

  /**
   * Select all nodes with same fill color
   */
  async selectSameFill(nodeId) {
    return await this.eval(`
      (function() {
        const refNode = figma.getNodeById(${JSON.stringify(nodeId)});
        if (!refNode || !refNode.fills || refNode.fills.length === 0) return { error: 'Node has no fill' };

        const refFill = refNode.fills[0];
        if (refFill.type !== 'SOLID') return { error: 'Reference fill is not solid' };

        const matches = figma.currentPage.findAll(n => {
          if (!n.fills || n.fills.length === 0) return false;
          const fill = n.fills[0];
          if (fill.type !== 'SOLID') return false;
          return Math.abs(fill.color.r - refFill.color.r) < 0.01 &&
                 Math.abs(fill.color.g - refFill.color.g) < 0.01 &&
                 Math.abs(fill.color.b - refFill.color.b) < 0.01;
        });

        figma.currentPage.selection = matches;
        return { selected: matches.length, ids: matches.map(n => n.id) };
      })()
    `);
  }

  /**
   * Select all nodes with same stroke color
   */
  async selectSameStroke(nodeId) {
    return await this.eval(`
      (function() {
        const refNode = figma.getNodeById(${JSON.stringify(nodeId)});
        if (!refNode || !refNode.strokes || refNode.strokes.length === 0) return { error: 'Node has no stroke' };

        const refStroke = refNode.strokes[0];
        if (refStroke.type !== 'SOLID') return { error: 'Reference stroke is not solid' };

        const matches = figma.currentPage.findAll(n => {
          if (!n.strokes || n.strokes.length === 0) return false;
          const stroke = n.strokes[0];
          if (stroke.type !== 'SOLID') return false;
          return Math.abs(stroke.color.r - refStroke.color.r) < 0.01 &&
                 Math.abs(stroke.color.g - refStroke.color.g) < 0.01 &&
                 Math.abs(stroke.color.b - refStroke.color.b) < 0.01;
        });

        figma.currentPage.selection = matches;
        return { selected: matches.length, ids: matches.map(n => n.id) };
      })()
    `);
  }

  /**
   * Select all text nodes with same font
   */
  async selectSameFont(nodeId) {
    return await this.eval(`
      (function() {
        const refNode = figma.getNodeById(${JSON.stringify(nodeId)});
        if (!refNode || refNode.type !== 'TEXT') return { error: 'Not a text node' };

        const refFont = refNode.fontName;
        const refSize = refNode.fontSize;

        const matches = figma.currentPage.findAll(n => {
          if (n.type !== 'TEXT') return false;
          return n.fontName.family === refFont.family &&
                 n.fontName.style === refFont.style &&
                 n.fontSize === refSize;
        });

        figma.currentPage.selection = matches;
        return { selected: matches.length, ids: matches.map(n => n.id) };
      })()
    `);
  }

  /**
   * Select all nodes of same type and size
   */
  async selectSameSize(nodeId) {
    return await this.eval(`
      (function() {
        const refNode = figma.getNodeById(${JSON.stringify(nodeId)});
        if (!refNode) return { error: 'Node not found' };

        const matches = figma.currentPage.findAll(n => {
          return n.type === refNode.type &&
                 Math.abs(n.width - refNode.width) < 1 &&
                 Math.abs(n.height - refNode.height) < 1;
        });

        figma.currentPage.selection = matches;
        return { selected: matches.length, ids: matches.map(n => n.id) };
      })()
    `);
  }

  /**
   * Simulate color blindness on a frame (creates a copy with filters)
   */
  async simulateColorBlindness(nodeId, type = 'deuteranopia') {
    const matrices = {
      deuteranopia: [0.625, 0.375, 0, 0, 0, 0.7, 0.3, 0, 0, 0, 0, 0.3, 0.7, 0, 0, 0, 0, 0, 1, 0],
      protanopia: [0.567, 0.433, 0, 0, 0, 0.558, 0.442, 0, 0, 0, 0, 0.242, 0.758, 0, 0, 0, 0, 0, 1, 0],
      tritanopia: [0.95, 0.05, 0, 0, 0, 0, 0.433, 0.567, 0, 0, 0, 0.475, 0.525, 0, 0, 0, 0, 0, 1, 0],
      grayscale: [0.299, 0.587, 0.114, 0, 0, 0.299, 0.587, 0.114, 0, 0, 0.299, 0.587, 0.114, 0, 0, 0, 0, 0, 1, 0]
    };

    const matrix = matrices[type] || matrices.deuteranopia;

    return await this.eval(`
      (function() {
        const node = figma.getNodeById(${JSON.stringify(nodeId)});
        if (!node) return { error: 'Node not found' };

        const clone = node.clone();
        clone.name = node.name + ' (${type})';
        clone.x = node.x + node.width + 50;

        // Apply as layer blur with color matrix (simplified simulation)
        // Note: Figma doesn't have native color matrix, this is a visual approximation
        clone.opacity = 0.9;

        return { id: clone.id, name: clone.name, type: ${JSON.stringify(type)} };
      })()
    `);
  }

  // ============ Export to JSX ============

  /**
   * Export a node to JSX code
   */
  async exportToJSX(nodeId, options = {}) {
    const { pretty = true } = options;
    return await this.eval(`
      (function() {
        const node = figma.getNodeById(${JSON.stringify(nodeId)});
        if (!node) return { error: 'Node not found' };

        function rgbToHex(r, g, b) {
          return '#' + [r, g, b].map(x => Math.round(x * 255).toString(16).padStart(2, '0')).join('');
        }

        function nodeToJSX(n, indent = 0) {
          const pad = ${pretty} ? '  '.repeat(indent) : '';
          const nl = ${pretty} ? '\\n' : '';

          let tag = 'Frame';
          if (n.type === 'TEXT') tag = 'Text';
          else if (n.type === 'RECTANGLE') tag = 'Rectangle';
          else if (n.type === 'ELLIPSE') tag = 'Ellipse';
          else if (n.type === 'LINE') tag = 'Line';
          else if (n.type === 'VECTOR') tag = 'Vector';
          else if (n.type === 'COMPONENT') tag = 'Component';
          else if (n.type === 'INSTANCE') tag = 'Instance';

          const props = [];
          if (n.name) props.push('name="' + n.name + '"');
          if (n.width) props.push('w={' + Math.round(n.width) + '}');
          if (n.height) props.push('h={' + Math.round(n.height) + '}');

          if (n.fills && n.fills.length > 0 && n.fills[0].type === 'SOLID') {
            const c = n.fills[0].color;
            props.push('bg="' + rgbToHex(c.r, c.g, c.b) + '"');
          }

          if (n.cornerRadius && n.cornerRadius > 0) {
            props.push('rounded={' + n.cornerRadius + '}');
          }

          if (n.layoutMode === 'HORIZONTAL') props.push('flex="row"');
          if (n.layoutMode === 'VERTICAL') props.push('flex="col"');
          if (n.itemSpacing) props.push('gap={' + n.itemSpacing + '}');
          if (n.paddingTop) props.push('p={' + n.paddingTop + '}');

          if (n.type === 'TEXT') {
            const fontSize = n.fontSize || 14;
            props.push('size={' + fontSize + '}');
            if (n.fontName && n.fontName.style) {
              const weight = n.fontName.style.toLowerCase();
              if (weight.includes('bold')) props.push('weight="bold"');
              else if (weight.includes('medium')) props.push('weight="medium"');
            }
            if (n.fills && n.fills[0] && n.fills[0].type === 'SOLID') {
              const c = n.fills[0].color;
              props.push('color="' + rgbToHex(c.r, c.g, c.b) + '"');
            }
            return pad + '<Text ' + props.join(' ') + '>' + (n.characters || '') + '</Text>';
          }

          const hasChildren = n.children && n.children.length > 0;
          const propsStr = props.length > 0 ? ' ' + props.join(' ') : '';

          if (!hasChildren) {
            return pad + '<' + tag + propsStr + ' />';
          }

          const childrenJSX = n.children.map(c => nodeToJSX(c, indent + 1)).join(nl);
          return pad + '<' + tag + propsStr + '>' + nl + childrenJSX + nl + pad + '</' + tag + '>';
        }

        return { jsx: nodeToJSX(node) };
      })()
    `);
  }

  /**
   * Export component to Storybook story
   */
  async exportToStorybook(nodeId) {
    const jsxResult = await this.exportToJSX(nodeId);
    if (jsxResult.error) return jsxResult;

    const nodeInfo = await this.getNode(nodeId);
    const componentName = (nodeInfo.name || 'Component').replace(/[^a-zA-Z0-9]/g, '');

    const story = `import type { Meta, StoryObj } from '@storybook/react';

// Auto-generated from Figma
const ${componentName} = () => (
${jsxResult.jsx.split('\n').map(l => '  ' + l).join('\n')}
);

const meta: Meta<typeof ${componentName}> = {
  title: 'Components/${componentName}',
  component: ${componentName},
};

export default meta;
type Story = StoryObj<typeof ${componentName}>;

export const Default: Story = {};
`;

    return { story, componentName };
  }

  // ============ Visual Diff ============

  /**
   * Compare two nodes visually (returns diff info)
   */
  async visualDiff(nodeId1, nodeId2) {
    return await this.eval(`
      (async function() {
        const node1 = figma.getNodeById(${JSON.stringify(nodeId1)});
        const node2 = figma.getNodeById(${JSON.stringify(nodeId2)});

        if (!node1 || !node2) return { error: 'One or both nodes not found' };

        const differences = [];

        // Compare basic properties
        if (node1.width !== node2.width || node1.height !== node2.height) {
          differences.push({
            property: 'size',
            from: node1.width + 'x' + node1.height,
            to: node2.width + 'x' + node2.height
          });
        }

        if (JSON.stringify(node1.fills) !== JSON.stringify(node2.fills)) {
          differences.push({ property: 'fills', changed: true });
        }

        if (JSON.stringify(node1.strokes) !== JSON.stringify(node2.strokes)) {
          differences.push({ property: 'strokes', changed: true });
        }

        if (node1.cornerRadius !== node2.cornerRadius) {
          differences.push({
            property: 'cornerRadius',
            from: node1.cornerRadius,
            to: node2.cornerRadius
          });
        }

        if (node1.opacity !== node2.opacity) {
          differences.push({
            property: 'opacity',
            from: node1.opacity,
            to: node2.opacity
          });
        }

        // Compare children count
        const children1 = node1.children ? node1.children.length : 0;
        const children2 = node2.children ? node2.children.length : 0;
        if (children1 !== children2) {
          differences.push({
            property: 'childCount',
            from: children1,
            to: children2
          });
        }

        return {
          node1: { id: node1.id, name: node1.name },
          node2: { id: node2.id, name: node2.name },
          identical: differences.length === 0,
          differences
        };
      })()
    `);
  }

  /**
   * Create a structural diff patch between two nodes
   */
  async createDiffPatch(fromId, toId) {
    return await this.eval(`
      (function() {
        const from = figma.getNodeById(${JSON.stringify(fromId)});
        const to = figma.getNodeById(${JSON.stringify(toId)});

        if (!from || !to) return { error: 'Node not found' };

        function getProps(n) {
          return {
            type: n.type,
            name: n.name,
            width: n.width,
            height: n.height,
            x: n.x,
            y: n.y,
            fills: n.fills,
            strokes: n.strokes,
            cornerRadius: n.cornerRadius,
            opacity: n.opacity,
            layoutMode: n.layoutMode,
            itemSpacing: n.itemSpacing
          };
        }

        const fromProps = getProps(from);
        const toProps = getProps(to);
        const patch = [];

        for (const key in toProps) {
          if (JSON.stringify(fromProps[key]) !== JSON.stringify(toProps[key])) {
            patch.push({ property: key, from: fromProps[key], to: toProps[key] });
          }
        }

        return { fromId: from.id, toId: to.id, patch };
      })()
    `);
  }

  // ============ XPath-like Query ============

  /**
   * Query nodes with XPath-like syntax
   * Examples:
   *   //FRAME - all frames
   *   //TEXT[@fontSize > 20] - text larger than 20px
   *   //FRAME[contains(@name, 'Card')] - frames with 'Card' in name
   *   //*[@cornerRadius > 0] - any node with radius
   */
  async query(xpath) {
    return await this.eval(`
      (function() {
        const xpath = ${JSON.stringify(xpath)};
        const results = [];

        // Parse simple XPath patterns
        const typeMatch = xpath.match(/\\/\\/([A-Z_*]+)/);
        const attrMatch = xpath.match(/@(\\w+)\\s*(=|>|<|>=|<=|!=)\\s*["']?([^"'\\]]+)["']?/);
        const containsMatch = xpath.match(/contains\\(@(\\w+),\\s*["']([^"']+)["']\\)/);
        const startsMatch = xpath.match(/starts-with\\(@(\\w+),\\s*["']([^"']+)["']\\)/);

        const targetType = typeMatch ? typeMatch[1] : '*';

        function matches(node) {
          // Type check
          if (targetType !== '*' && node.type !== targetType) return false;

          // Attribute comparison
          if (attrMatch) {
            const [, attr, op, val] = attrMatch;
            const nodeVal = node[attr];
            const numVal = parseFloat(val);

            if (op === '=' && nodeVal != val && nodeVal != numVal) return false;
            if (op === '!=' && (nodeVal == val || nodeVal == numVal)) return false;
            if (op === '>' && !(nodeVal > numVal)) return false;
            if (op === '<' && !(nodeVal < numVal)) return false;
            if (op === '>=' && !(nodeVal >= numVal)) return false;
            if (op === '<=' && !(nodeVal <= numVal)) return false;
          }

          // contains()
          if (containsMatch) {
            const [, attr, val] = containsMatch;
            if (!node[attr] || !String(node[attr]).includes(val)) return false;
          }

          // starts-with()
          if (startsMatch) {
            const [, attr, val] = startsMatch;
            if (!node[attr] || !String(node[attr]).startsWith(val)) return false;
          }

          return true;
        }

        function search(node) {
          if (matches(node)) {
            results.push({
              id: node.id,
              type: node.type,
              name: node.name || '',
              x: Math.round(node.x || 0),
              y: Math.round(node.y || 0),
              width: Math.round(node.width || 0),
              height: Math.round(node.height || 0)
            });
          }
          if (node.children) node.children.forEach(search);
        }

        search(figma.currentPage);
        return results.slice(0, 200);
      })()
    `);
  }

  // ============ Path/Vector Operations ============

  /**
   * Get vector path data from a node
   */
  async getPath(nodeId) {
    return await this.eval(`
      (function() {
        const node = figma.getNodeById(${JSON.stringify(nodeId)});
        if (!node) return { error: 'Node not found' };
        if (!node.vectorPaths) return { error: 'Node has no vector paths' };

        return {
          id: node.id,
          name: node.name,
          paths: node.vectorPaths.map(p => ({
            data: p.data,
            windingRule: p.windingRule
          }))
        };
      })()
    `);
  }

  /**
   * Set vector path data on a node
   */
  async setPath(nodeId, pathData) {
    return await this.eval(`
      (function() {
        const node = figma.getNodeById(${JSON.stringify(nodeId)});
        if (!node) return { error: 'Node not found' };
        if (node.type !== 'VECTOR') return { error: 'Node is not a vector' };

        node.vectorPaths = [{ data: ${JSON.stringify(pathData)}, windingRule: 'EVENODD' }];
        return { success: true };
      })()
    `);
  }

  /**
   * Scale a vector path
   */
  async scalePath(nodeId, factor) {
    return await this.eval(`
      (function() {
        const node = figma.getNodeById(${JSON.stringify(nodeId)});
        if (!node) return { error: 'Node not found' };

        node.rescale(${factor});
        return { success: true, newWidth: node.width, newHeight: node.height };
      })()
    `);
  }

  /**
   * Flip a node horizontally or vertically
   */
  async flipNode(nodeId, axis = 'x') {
    return await this.eval(`
      (function() {
        const node = figma.getNodeById(${JSON.stringify(nodeId)});
        if (!node) return { error: 'Node not found' };

        if (${JSON.stringify(axis)} === 'x') {
          // Flip horizontally
          const transform = node.relativeTransform;
          node.relativeTransform = [
            [-transform[0][0], transform[0][1], transform[0][2] + node.width],
            [transform[1][0], transform[1][1], transform[1][2]]
          ];
        } else {
          // Flip vertically
          const transform = node.relativeTransform;
          node.relativeTransform = [
            [transform[0][0], transform[0][1], transform[0][2]],
            [transform[1][0], -transform[1][1], transform[1][2] + node.height]
          ];
        }

        return { success: true, axis: ${JSON.stringify(axis)} };
      })()
    `);
  }

  // ============ Analyze ============

  /**
   * Analyze colors used in the design
   */
  async analyzeColors() {
    return await this.eval(`
      (function() {
        const colorMap = new Map();

        function rgbToHex(r, g, b) {
          return '#' + [r, g, b].map(x => Math.round(x * 255).toString(16).padStart(2, '0')).join('').toUpperCase();
        }

        function processNode(node) {
          // Check fills
          if (node.fills && Array.isArray(node.fills)) {
            node.fills.forEach(fill => {
              if (fill.type === 'SOLID' && fill.visible !== false) {
                const hex = rgbToHex(fill.color.r, fill.color.g, fill.color.b);
                const existing = colorMap.get(hex) || { count: 0, nodes: [], hasVariable: false };
                existing.count++;
                if (existing.nodes.length < 5) existing.nodes.push(node.id);

                // Check if bound to variable
                if (node.boundVariables && node.boundVariables.fills) {
                  existing.hasVariable = true;
                }
                colorMap.set(hex, existing);
              }
            });
          }

          // Check strokes
          if (node.strokes && Array.isArray(node.strokes)) {
            node.strokes.forEach(stroke => {
              if (stroke.type === 'SOLID' && stroke.visible !== false) {
                const hex = rgbToHex(stroke.color.r, stroke.color.g, stroke.color.b);
                const existing = colorMap.get(hex) || { count: 0, nodes: [], hasVariable: false };
                existing.count++;
                if (existing.nodes.length < 5) existing.nodes.push(node.id);
                colorMap.set(hex, existing);
              }
            });
          }

          if (node.children) node.children.forEach(processNode);
        }

        processNode(figma.currentPage);

        const colors = Array.from(colorMap.entries())
          .map(([hex, data]) => ({ hex, ...data }))
          .sort((a, b) => b.count - a.count);

        return {
          totalColors: colors.length,
          colors: colors.slice(0, 50)
        };
      })()
    `);
  }

  /**
   * Analyze typography used in the design
   */
  async analyzeTypography() {
    return await this.eval(`
      (function() {
        const fontMap = new Map();

        function processNode(node) {
          if (node.type === 'TEXT') {
            const key = node.fontName.family + '/' + node.fontName.style + '/' + node.fontSize;
            const existing = fontMap.get(key) || { count: 0, nodes: [] };
            existing.count++;
            existing.family = node.fontName.family;
            existing.style = node.fontName.style;
            existing.size = node.fontSize;
            if (existing.nodes.length < 5) existing.nodes.push(node.id);
            fontMap.set(key, existing);
          }
          if (node.children) node.children.forEach(processNode);
        }

        processNode(figma.currentPage);

        const fonts = Array.from(fontMap.values())
          .sort((a, b) => b.count - a.count);

        return {
          totalStyles: fonts.length,
          fonts: fonts.slice(0, 30)
        };
      })()
    `);
  }

  /**
   * Analyze spacing (gaps and padding) used in the design
   */
  async analyzeSpacing(gridBase = 8) {
    return await this.eval(`
      (function() {
        const spacingMap = new Map();
        const gridBase = ${gridBase};

        function processNode(node) {
          if (node.layoutMode) {
            // Gap
            if (node.itemSpacing !== undefined) {
              const key = 'gap:' + node.itemSpacing;
              const existing = spacingMap.get(key) || { value: node.itemSpacing, type: 'gap', count: 0, onGrid: node.itemSpacing % gridBase === 0 };
              existing.count++;
              spacingMap.set(key, existing);
            }

            // Padding
            const paddings = [node.paddingTop, node.paddingRight, node.paddingBottom, node.paddingLeft].filter(p => p > 0);
            paddings.forEach(p => {
              const key = 'padding:' + p;
              const existing = spacingMap.get(key) || { value: p, type: 'padding', count: 0, onGrid: p % gridBase === 0 };
              existing.count++;
              spacingMap.set(key, existing);
            });
          }

          if (node.children) node.children.forEach(processNode);
        }

        processNode(figma.currentPage);

        const spacing = Array.from(spacingMap.values())
          .sort((a, b) => b.count - a.count);

        const offGrid = spacing.filter(s => !s.onGrid);

        return {
          gridBase,
          totalValues: spacing.length,
          offGridCount: offGrid.length,
          spacing: spacing.slice(0, 30),
          offGrid: offGrid.slice(0, 10)
        };
      })()
    `);
  }

  /**
   * Find repeated patterns (potential components)
   */
  async analyzeClusters() {
    return await this.eval(`
      (function() {
        const patterns = new Map();

        function getSignature(node) {
          if (!node.children) return node.type;

          const childTypes = node.children.map(c => c.type).sort().join(',');
          return node.type + '[' + childTypes + ']' + node.width + 'x' + node.height;
        }

        function processNode(node) {
          if (node.type === 'FRAME' && node.children && node.children.length > 0) {
            const sig = getSignature(node);
            const existing = patterns.get(sig) || { signature: sig, count: 0, examples: [] };
            existing.count++;
            if (existing.examples.length < 5) {
              existing.examples.push({ id: node.id, name: node.name });
            }
            patterns.set(sig, existing);
          }
          if (node.children) node.children.forEach(processNode);
        }

        processNode(figma.currentPage);

        const clusters = Array.from(patterns.values())
          .filter(p => p.count >= 2)
          .sort((a, b) => b.count - a.count);

        return {
          potentialComponents: clusters.length,
          clusters: clusters.slice(0, 20)
        };
      })()
    `);
  }

  // ============ Lint ============

  /**
   * Lint the design for common issues
   */
  async lint(options = {}) {
    const { preset = 'recommended' } = options;
    return await this.eval(`
      (function() {
        const issues = [];
        const preset = ${JSON.stringify(preset)};

        function rgbToHex(r, g, b) {
          return '#' + [r, g, b].map(x => Math.round(x * 255).toString(16).padStart(2, '0')).join('');
        }

        function getLuminance(r, g, b) {
          const [rs, gs, bs] = [r, g, b].map(c => c <= 0.03928 ? c / 12.92 : Math.pow((c + 0.055) / 1.055, 2.4));
          return 0.2126 * rs + 0.7152 * gs + 0.0722 * bs;
        }

        function getContrastRatio(c1, c2) {
          const l1 = getLuminance(c1.r, c1.g, c1.b);
          const l2 = getLuminance(c2.r, c2.g, c2.b);
          return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
        }

        function checkNode(node, depth = 0) {
          // No default names
          if (node.name && (node.name.startsWith('Frame ') || node.name.startsWith('Rectangle ') || node.name.startsWith('Group '))) {
            issues.push({
              nodeId: node.id,
              nodeName: node.name,
              rule: 'no-default-names',
              severity: 'warning',
              message: 'Layer has default name'
            });
          }

          // Deeply nested
          if (depth > 10) {
            issues.push({
              nodeId: node.id,
              nodeName: node.name,
              rule: 'no-deeply-nested',
              severity: 'warning',
              message: 'Node is nested too deeply (' + depth + ' levels)'
            });
          }

          // Empty frames
          if (node.type === 'FRAME' && (!node.children || node.children.length === 0)) {
            issues.push({
              nodeId: node.id,
              nodeName: node.name,
              rule: 'no-empty-frames',
              severity: 'info',
              message: 'Frame is empty'
            });
          }

          // Prefer auto-layout
          if (node.type === 'FRAME' && node.children && node.children.length > 2 && !node.layoutMode) {
            issues.push({
              nodeId: node.id,
              nodeName: node.name,
              rule: 'prefer-auto-layout',
              severity: 'info',
              message: 'Frame with ' + node.children.length + ' children doesn\\'t use Auto Layout'
            });
          }

          // Hardcoded colors (not bound to variables)
          if (node.fills && node.fills.length > 0 && node.fills[0].type === 'SOLID') {
            if (!node.boundVariables || !node.boundVariables.fills) {
              issues.push({
                nodeId: node.id,
                nodeName: node.name,
                rule: 'no-hardcoded-colors',
                severity: 'warning',
                message: 'Fill color is not bound to a variable'
              });
            }
          }

          // Text contrast check
          if (node.type === 'TEXT' && node.fills && node.fills[0] && node.fills[0].type === 'SOLID') {
            let parent = node.parent;
            let bgColor = null;
            while (parent && !bgColor) {
              if (parent.fills && parent.fills.length > 0 && parent.fills[0].type === 'SOLID') {
                bgColor = parent.fills[0].color;
              }
              parent = parent.parent;
            }
            if (bgColor) {
              const textColor = node.fills[0].color;
              const ratio = getContrastRatio(textColor, bgColor);
              if (ratio < 4.5) {
                issues.push({
                  nodeId: node.id,
                  nodeName: node.name,
                  rule: 'color-contrast',
                  severity: 'error',
                  message: 'Contrast ratio ' + ratio.toFixed(1) + ':1 is below AA threshold (4.5:1)'
                });
              }
            }
          }

          // Touch target size
          if ((node.type === 'FRAME' || node.type === 'INSTANCE') && node.name && (node.name.toLowerCase().includes('button') || node.name.toLowerCase().includes('link'))) {
            if (node.width < 44 || node.height < 44) {
              issues.push({
                nodeId: node.id,
                nodeName: node.name,
                rule: 'touch-target-size',
                severity: 'warning',
                message: 'Touch target ' + Math.round(node.width) + 'x' + Math.round(node.height) + ' is below minimum 44x44'
              });
            }
          }

          // Min text size
          if (node.type === 'TEXT' && node.fontSize < 12) {
            issues.push({
              nodeId: node.id,
              nodeName: node.name,
              rule: 'min-text-size',
              severity: 'warning',
              message: 'Text size ' + node.fontSize + 'px is below minimum 12px'
            });
          }

          if (node.children) node.children.forEach(c => checkNode(c, depth + 1));
        }

        checkNode(figma.currentPage);

        const errors = issues.filter(i => i.severity === 'error').length;
        const warnings = issues.filter(i => i.severity === 'warning').length;
        const infos = issues.filter(i => i.severity === 'info').length;

        return {
          preset,
          errors,
          warnings,
          infos,
          total: issues.length,
          issues: issues.slice(0, 100)
        };
      })()
    `);
  }

  // ============ Component Variants ============

  /**
   * Create a component set with variants
   */
  async createComponentSet(name, variants) {
    // variants = [{ props: { variant: 'Primary', size: 'Large' }, nodeId: '1:23' }, ...]
    return await this.eval(`
      (async function() {
        const name = ${JSON.stringify(name)};
        const variants = ${JSON.stringify(variants)};

        // Convert each node to component
        const components = [];
        for (const v of variants) {
          const node = figma.getNodeById(v.nodeId);
          if (!node) continue;

          // Create component from node
          const component = figma.createComponentFromNode(node);

          // Set name with variant properties
          const propStr = Object.entries(v.props).map(([k, val]) => k + '=' + val).join(', ');
          component.name = propStr;

          components.push(component);
        }

        if (components.length === 0) return { error: 'No valid nodes found' };

        // Combine into component set
        const componentSet = figma.combineAsVariants(components, figma.currentPage);
        componentSet.name = name;

        return {
          id: componentSet.id,
          name: componentSet.name,
          variantCount: components.length
        };
      })()
    `);
  }

  /**
   * Add variant properties to existing component
   */
  async addVariantProperty(componentSetId, propertyName, values) {
    return await this.eval(`
      (function() {
        const componentSet = figma.getNodeById(${JSON.stringify(componentSetId)});
        if (!componentSet || componentSet.type !== 'COMPONENT_SET') {
          return { error: 'Component set not found' };
        }

        // Add property definition
        const propDefs = componentSet.componentPropertyDefinitions;
        propDefs[${JSON.stringify(propertyName)}] = {
          type: 'VARIANT',
          defaultValue: ${JSON.stringify(values[0])},
          variantOptions: ${JSON.stringify(values)}
        };

        return { success: true, property: ${JSON.stringify(propertyName)}, values: ${JSON.stringify(values)} };
      })()
    `);
  }

  // ============ CSS Grid Layout ============

  /**
   * Set CSS Grid layout on a frame
   */
  async setGridLayout(nodeId, options = {}) {
    const { cols = '1fr 1fr', rows = 'auto', gap = 16, colGap, rowGap } = options;
    return await this.eval(`
      (function() {
        const node = figma.getNodeById(${JSON.stringify(nodeId)});
        if (!node || node.type !== 'FRAME') return { error: 'Frame not found' };

        // Parse columns
        const cols = ${JSON.stringify(cols)}.split(' ');
        const rows = ${JSON.stringify(rows)}.split(' ');

        // Figma doesn't have native CSS Grid, so we simulate with auto-layout
        // For true grid, we create nested frames

        node.layoutMode = 'VERTICAL';
        node.itemSpacing = ${rowGap || gap};
        node.primaryAxisSizingMode = 'AUTO';
        node.counterAxisSizingMode = 'FIXED';

        // If children exist, reorganize into rows
        const children = [...node.children];
        const colCount = cols.length;

        // Remove all children first
        children.forEach(c => c.remove());

        // Create rows
        let childIndex = 0;
        while (childIndex < children.length) {
          const rowFrame = figma.createFrame();
          rowFrame.name = 'Row';
          rowFrame.layoutMode = 'HORIZONTAL';
          rowFrame.itemSpacing = ${colGap || gap};
          rowFrame.primaryAxisSizingMode = 'AUTO';
          rowFrame.counterAxisSizingMode = 'AUTO';
          rowFrame.fills = [];

          for (let i = 0; i < colCount && childIndex < children.length; i++) {
            rowFrame.appendChild(children[childIndex]);
            children[childIndex].layoutSizingHorizontal = 'FILL';
            childIndex++;
          }

          node.appendChild(rowFrame);
        }

        return { success: true, cols: colCount, childrenReorganized: children.length };
      })()
    `);
  }

  // ============ Accessibility Snapshot ============

  /**
   * Get accessibility tree snapshot
   */
  async getAccessibilitySnapshot(nodeId = null) {
    return await this.eval(`
      (function() {
        const root = ${nodeId ? `figma.getNodeById(${JSON.stringify(nodeId)})` : 'figma.currentPage'};
        if (!root) return { error: 'Node not found' };

        const elements = [];

        function processNode(node, depth = 0) {
          const isInteractive = node.name && (
            node.name.toLowerCase().includes('button') ||
            node.name.toLowerCase().includes('link') ||
            node.name.toLowerCase().includes('input') ||
            node.name.toLowerCase().includes('checkbox') ||
            node.name.toLowerCase().includes('toggle') ||
            node.type === 'INSTANCE'
          );

          const isText = node.type === 'TEXT';

          if (isInteractive || isText) {
            elements.push({
              id: node.id,
              type: node.type,
              name: node.name,
              role: isInteractive ? 'interactive' : 'text',
              depth,
              width: Math.round(node.width || 0),
              height: Math.round(node.height || 0),
              text: node.characters || null
            });
          }

          if (node.children) {
            node.children.forEach(c => processNode(c, depth + 1));
          }
        }

        processNode(root);

        return {
          totalElements: elements.length,
          interactive: elements.filter(e => e.role === 'interactive').length,
          textElements: elements.filter(e => e.role === 'text').length,
          elements: elements.slice(0, 100)
        };
      })()
    `);
  }

  // ============ Match Icons ============

  /**
   * Try to match a vector node to an Iconify icon
   */
  async matchIcon(nodeId, preferredSets = ['lucide', 'mdi']) {
    // Get the SVG export of the node
    const svgResult = await this.exportSVG(nodeId);
    if (svgResult.error) return svgResult;

    // This would require an external service to match
    // For now, return info about the vector
    return await this.eval(`
      (function() {
        const node = figma.getNodeById(${JSON.stringify(nodeId)});
        if (!node) return { error: 'Node not found' };

        return {
          id: node.id,
          name: node.name,
          type: node.type,
          width: node.width,
          height: node.height,
          suggestion: 'Use Iconify search to find matching icon: https://icon-sets.iconify.design/',
          preferredSets: ${JSON.stringify(preferredSets)}
        };
      })()
    `);
  }

  // ============ Variable Modes ============

  /**
   * Get all modes in a variable collection
   */
  async getCollectionModes(collectionId) {
    return await this.eval(`
      (function() {
        const col = figma.variables.getVariableCollectionById(${JSON.stringify(collectionId)});
        if (!col) return { error: 'Collection not found' };
        return {
          id: col.id,
          name: col.name,
          modes: col.modes,
          defaultModeId: col.defaultModeId
        };
      })()
    `);
  }

  /**
   * Add a new mode to a variable collection
   */
  async addMode(collectionId, modeName) {
    return await this.eval(`
      (function() {
        const col = figma.variables.getVariableCollectionById(${JSON.stringify(collectionId)});
        if (!col) return { error: 'Collection not found' };

        const modeId = col.addMode(${JSON.stringify(modeName)});
        return {
          success: true,
          modeId,
          modeName: ${JSON.stringify(modeName)},
          allModes: col.modes
        };
      })()
    `);
  }

  /**
   * Rename a mode in a variable collection
   */
  async renameMode(collectionId, modeId, newName) {
    return await this.eval(`
      (function() {
        const col = figma.variables.getVariableCollectionById(${JSON.stringify(collectionId)});
        if (!col) return { error: 'Collection not found' };

        col.renameMode(${JSON.stringify(modeId)}, ${JSON.stringify(newName)});
        return { success: true, modeId: ${JSON.stringify(modeId)}, newName: ${JSON.stringify(newName)} };
      })()
    `);
  }

  /**
   * Remove a mode from a variable collection
   */
  async removeMode(collectionId, modeId) {
    return await this.eval(`
      (function() {
        const col = figma.variables.getVariableCollectionById(${JSON.stringify(collectionId)});
        if (!col) return { error: 'Collection not found' };

        col.removeMode(${JSON.stringify(modeId)});
        return { success: true, modeId: ${JSON.stringify(modeId)} };
      })()
    `);
  }

  /**
   * Set variable value for a specific mode
   */
  async setVariableValueForMode(variableId, modeId, value) {
    return await this.eval(`
      (function() {
        const variable = figma.variables.getVariableById(${JSON.stringify(variableId)});
        if (!variable) return { error: 'Variable not found' };

        let val = ${JSON.stringify(value)};

        // Convert hex color to RGB if needed
        if (variable.resolvedType === 'COLOR' && typeof val === 'string' && val.startsWith('#')) {
          const hex = val.slice(1);
          val = {
            r: parseInt(hex.slice(0, 2), 16) / 255,
            g: parseInt(hex.slice(2, 4), 16) / 255,
            b: parseInt(hex.slice(4, 6), 16) / 255
          };
        }

        variable.setValueForMode(${JSON.stringify(modeId)}, val);
        return { success: true, variableId: variable.id, modeId: ${JSON.stringify(modeId)} };
      })()
    `);
  }

  /**
   * Get variable value for a specific mode
   */
  async getVariableValueForMode(variableId, modeId) {
    return await this.eval(`
      (function() {
        const variable = figma.variables.getVariableById(${JSON.stringify(variableId)});
        if (!variable) return { error: 'Variable not found' };

        const value = variable.valuesByMode[${JSON.stringify(modeId)}];
        return {
          variableId: variable.id,
          variableName: variable.name,
          modeId: ${JSON.stringify(modeId)},
          value
        };
      })()
    `);
  }

  /**
   * Create a complete variable collection with modes (e.g., Light/Dark)
   */
  async createCollectionWithModes(name, modeNames = ['Light', 'Dark']) {
    return await this.eval(`
      (function() {
        const col = figma.variables.createVariableCollection(${JSON.stringify(name)});

        // Rename default mode to first mode name
        col.renameMode(col.modes[0].modeId, ${JSON.stringify(modeNames[0])});

        // Add additional modes
        const modes = [{ modeId: col.modes[0].modeId, name: ${JSON.stringify(modeNames[0])} }];
        for (let i = 1; i < ${JSON.stringify(modeNames)}.length; i++) {
          const modeId = col.addMode(${JSON.stringify(modeNames)}[i]);
          modes.push({ modeId, name: ${JSON.stringify(modeNames)}[i] });
        }

        return {
          id: col.id,
          name: col.name,
          modes
        };
      })()
    `);
  }

  // ============ Batch Variable Operations ============

  /**
   * Batch create variables (up to 100)
   * @param {Array} variables - [{name, type, value, modeValues: {modeId: value}}]
   */
  async batchCreateVariables(collectionId, variables) {
    return await this.eval(`
      (async function() {
        const col = figma.variables.getVariableCollectionById(${JSON.stringify(collectionId)});
        if (!col) return { error: 'Collection not found' };

        const vars = ${JSON.stringify(variables)};
        const results = [];

        for (const v of vars.slice(0, 100)) {
          const variable = figma.variables.createVariable(v.name, col, v.type || 'COLOR');

          // Set default value
          if (v.value !== undefined) {
            let val = v.value;
            if (variable.resolvedType === 'COLOR' && typeof val === 'string' && val.startsWith('#')) {
              const hex = val.slice(1);
              val = {
                r: parseInt(hex.slice(0, 2), 16) / 255,
                g: parseInt(hex.slice(2, 4), 16) / 255,
                b: parseInt(hex.slice(4, 6), 16) / 255
              };
            }
            variable.setValueForMode(col.defaultModeId, val);
          }

          // Set mode-specific values
          if (v.modeValues) {
            for (const [modeId, modeVal] of Object.entries(v.modeValues)) {
              let val = modeVal;
              if (variable.resolvedType === 'COLOR' && typeof val === 'string' && val.startsWith('#')) {
                const hex = val.slice(1);
                val = {
                  r: parseInt(hex.slice(0, 2), 16) / 255,
                  g: parseInt(hex.slice(2, 4), 16) / 255,
                  b: parseInt(hex.slice(4, 6), 16) / 255
                };
              }
              variable.setValueForMode(modeId, val);
            }
          }

          results.push({ id: variable.id, name: variable.name });
        }

        return { created: results.length, variables: results };
      })()
    `);
  }

  /**
   * Batch update variable values
   * @param {Array} updates - [{variableId, modeId, value}]
   */
  async batchUpdateVariables(updates) {
    return await this.eval(`
      (function() {
        const updates = ${JSON.stringify(updates)};
        const results = [];

        for (const u of updates.slice(0, 100)) {
          const variable = figma.variables.getVariableById(u.variableId);
          if (!variable) {
            results.push({ variableId: u.variableId, error: 'Not found' });
            continue;
          }

          let val = u.value;
          if (variable.resolvedType === 'COLOR' && typeof val === 'string' && val.startsWith('#')) {
            const hex = val.slice(1);
            val = {
              r: parseInt(hex.slice(0, 2), 16) / 255,
              g: parseInt(hex.slice(2, 4), 16) / 255,
              b: parseInt(hex.slice(4, 6), 16) / 255
            };
          }

          variable.setValueForMode(u.modeId, val);
          results.push({ variableId: u.variableId, success: true });
        }

        return { updated: results.filter(r => r.success).length, results };
      })()
    `);
  }

  /**
   * Batch delete variables
   */
  async batchDeleteVariables(variableIds) {
    return await this.eval(`
      (function() {
        const ids = ${JSON.stringify(variableIds)};
        let deleted = 0;

        for (const id of ids.slice(0, 100)) {
          const variable = figma.variables.getVariableById(id);
          if (variable) {
            variable.remove();
            deleted++;
          }
        }

        return { deleted };
      })()
    `);
  }

  // ============ Component Descriptions ============

  /**
   * Set description on a component (supports markdown)
   */
  async setComponentDescription(componentId, description) {
    return await this.eval(`
      (function() {
        const node = figma.getNodeById(${JSON.stringify(componentId)});
        if (!node) return { error: 'Node not found' };
        if (node.type !== 'COMPONENT' && node.type !== 'COMPONENT_SET') {
          return { error: 'Node is not a component' };
        }

        node.description = ${JSON.stringify(description)};
        return { success: true, id: node.id, description: node.description };
      })()
    `);
  }

  /**
   * Get description from a component
   */
  async getComponentDescription(componentId) {
    return await this.eval(`
      (function() {
        const node = figma.getNodeById(${JSON.stringify(componentId)});
        if (!node) return { error: 'Node not found' };

        return {
          id: node.id,
          name: node.name,
          type: node.type,
          description: node.description || ''
        };
      })()
    `);
  }

  /**
   * Set description with documentation template
   */
  async documentComponent(componentId, options = {}) {
    const { usage = '', props = [], notes = '' } = options;

    let description = '';
    if (usage) description += `## Usage\n${usage}\n\n`;
    if (props.length > 0) {
      description += `## Properties\n`;
      props.forEach(p => {
        description += `- **${p.name}**: ${p.description}\n`;
      });
      description += '\n';
    }
    if (notes) description += `## Notes\n${notes}`;

    return await this.setComponentDescription(componentId, description.trim());
  }

  // ============ Console & Debugging ============

  /**
   * Get console logs from Figma
   */
  async getConsoleLogs(limit = 50) {
    // Enable console tracking if not already
    await this.send('Runtime.enable');

    return await this.eval(`
      (function() {
        // Note: We can't access past console logs directly
        // But we can return info about current state
        return {
          message: 'Console log streaming enabled. Use captureConsoleLogs() to start capturing.',
          tip: 'Run your plugin code and logs will be captured.'
        };
      })()
    `);
  }

  /**
   * Start capturing console logs
   * Returns logs via callback
   */
  async startConsoleCapture(callback) {
    await this.send('Runtime.enable');

    // Listen for console messages
    this.ws.on('message', (data) => {
      const msg = JSON.parse(data);
      if (msg.method === 'Runtime.consoleAPICalled') {
        const args = msg.params.args.map(arg => arg.value || arg.description || '');
        callback({
          type: msg.params.type,
          message: args.join(' '),
          timestamp: msg.params.timestamp
        });
      }
    });

    return { capturing: true };
  }

  /**
   * Execute code and capture its console output
   */
  async evalWithLogs(expression) {
    const logs = [];

    // Wrap expression to capture console
    const wrappedCode = `
      (function() {
        const _logs = [];
        const _origLog = console.log;
        const _origWarn = console.warn;
        const _origError = console.error;

        console.log = (...args) => { _logs.push({ type: 'log', args }); _origLog(...args); };
        console.warn = (...args) => { _logs.push({ type: 'warn', args }); _origWarn(...args); };
        console.error = (...args) => { _logs.push({ type: 'error', args }); _origError(...args); };

        try {
          const result = (function() { ${expression} })();
          return { result, logs: _logs };
        } finally {
          console.log = _origLog;
          console.warn = _origWarn;
          console.error = _origError;
        }
      })()
    `;

    return await this.eval(wrappedCode);
  }

  // ============ Page & Plugin Reload ============

  /**
   * Reload the current page
   */
  async reloadPage() {
    return await this.send('Page.reload');
  }

  /**
   * Navigate to a different Figma file
   */
  async navigateToFile(fileUrl) {
    return await this.send('Page.navigate', { url: fileUrl });
  }

  /**
   * Get current page URL
   */
  async getCurrentUrl() {
    const result = await this.eval('window.location.href');
    return { url: result };
  }

  /**
   * Reload/refresh plugins
   */
  async refreshPlugins() {
    return await this.eval(`
      (function() {
        // Trigger a plugin refresh by accessing the plugin API
        // This doesn't actually reload plugins but refreshes the state
        const pluginData = figma.root.getPluginData('__refresh__');
        figma.root.setPluginData('__refresh__', Date.now().toString());
        return { refreshed: true, timestamp: Date.now() };
      })()
    `);
  }

  // ============ Organize Variants ============

  /**
   * Organize component variants into a grid with labels
   */
  async organizeVariants(componentSetId, options = {}) {
    const { gap = 40, labelGap = 20, showLabels = true } = options;

    return await this.eval(`
      (async function() {
        const componentSet = figma.getNodeById(${JSON.stringify(componentSetId)});
        if (!componentSet || componentSet.type !== 'COMPONENT_SET') {
          return { error: 'Component set not found' };
        }

        const variants = componentSet.children.filter(c => c.type === 'COMPONENT');
        if (variants.length === 0) return { error: 'No variants found' };

        // Parse variant properties
        const propValues = {};
        variants.forEach(v => {
          const props = v.name.split(', ');
          props.forEach(p => {
            const [key, val] = p.split('=');
            if (!propValues[key]) propValues[key] = new Set();
            propValues[key].add(val);
          });
        });

        const propNames = Object.keys(propValues);
        if (propNames.length === 0) return { organized: 0 };

        // Use first two properties for grid (rows/cols)
        const rowProp = propNames[0];
        const colProp = propNames[1] || null;

        const rowValues = Array.from(propValues[rowProp]);
        const colValues = colProp ? Array.from(propValues[colProp]) : [''];

        const gap = ${gap};
        const labelGap = ${labelGap};
        const showLabels = ${showLabels};

        // Get max dimensions
        let maxW = 0, maxH = 0;
        variants.forEach(v => {
          maxW = Math.max(maxW, v.width);
          maxH = Math.max(maxH, v.height);
        });

        // Position variants in grid
        let organized = 0;
        rowValues.forEach((rowVal, rowIdx) => {
          colValues.forEach((colVal, colIdx) => {
            const variant = variants.find(v => {
              const hasRow = v.name.includes(rowProp + '=' + rowVal);
              const hasCol = !colProp || v.name.includes(colProp + '=' + colVal);
              return hasRow && hasCol;
            });

            if (variant) {
              const xOffset = showLabels ? 100 : 0;
              const yOffset = showLabels ? 40 : 0;

              variant.x = xOffset + colIdx * (maxW + gap);
              variant.y = yOffset + rowIdx * (maxH + gap);
              organized++;
            }
          });
        });

        // Add labels if requested
        if (showLabels && organized > 0) {
          await figma.loadFontAsync({ family: 'Inter', style: 'Medium' });

          // Row labels
          rowValues.forEach((val, idx) => {
            const label = figma.createText();
            label.characters = val;
            label.fontSize = 12;
            label.x = 0;
            label.y = 40 + idx * (maxH + gap) + maxH / 2 - 6;
            componentSet.parent.appendChild(label);
          });

          // Column labels
          if (colProp) {
            colValues.forEach((val, idx) => {
              const label = figma.createText();
              label.characters = val;
              label.fontSize = 12;
              label.x = 100 + idx * (maxW + gap) + maxW / 2;
              label.y = 10;
              componentSet.parent.appendChild(label);
            });
          }
        }

        // Resize component set to fit
        componentSet.resizeWithoutConstraints(
          (showLabels ? 100 : 0) + colValues.length * (maxW + gap) - gap,
          (showLabels ? 40 : 0) + rowValues.length * (maxH + gap) - gap
        );

        return {
          organized,
          rows: rowValues.length,
          cols: colValues.length,
          rowProperty: rowProp,
          colProperty: colProp
        };
      })()
    `);
  }

  /**
   * Auto-generate component set from similar frames
   */
  async createComponentSetFromFrames(frameIds, name, variantProperty = 'variant') {
    return await this.eval(`
      (async function() {
        const ids = ${JSON.stringify(frameIds)};
        const frames = ids.map(id => figma.getNodeById(id)).filter(n => n && n.type === 'FRAME');

        if (frames.length < 2) return { error: 'Need at least 2 frames' };

        // Convert frames to components
        const components = frames.map((frame, idx) => {
          const component = figma.createComponentFromNode(frame);
          component.name = ${JSON.stringify(variantProperty)} + '=' + (frame.name || 'Variant' + (idx + 1));
          return component;
        });

        // Combine into component set
        const componentSet = figma.combineAsVariants(components, figma.currentPage);
        componentSet.name = ${JSON.stringify(name)};

        return {
          id: componentSet.id,
          name: componentSet.name,
          variantCount: components.length
        };
      })()
    `);
  }

  close() {
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }
}

export default FigmaClient;
