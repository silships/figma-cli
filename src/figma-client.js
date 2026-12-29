/**
 * Figma CDP Client
 *
 * Connects directly to Figma via Chrome DevTools Protocol.
 * No external dependencies required. Rendering lives in ./render/.
 */

import WebSocket from 'ws';
import { getCdpPort } from './figma-patch.js';
import { JsxRenderer } from './render/jsx-renderer.js';

// True once the Plugin API is usable. `figma` alone is not enough: while a file
// loads the global exists but `figma.root` does not yet.
export const FIGMA_READY_EXPR = 'typeof figma === "object" && figma !== null && !!figma.root';

export class FigmaClient extends JsxRenderer {
  constructor() {
    super();
    this.ws = null;
    this.msgId = 0;
    this.callbacks = new Map();
    this.pageTitle = null;
    this.pageUrl = null;
    this.fileType = null; // 'design', 'file', 'slides', or 'unknown'
    this.executionContextId = null; // For Figma v39+ sandboxed context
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
   * Render JSX-like syntax to Figma
   */
  async render(jsx) {
    // Parse JSX and generate Figma code (async for icon fetching)
    const code = await this.parseJSX(jsx);
    return await this.eval(code);
  }

  close() {
    if (this.ws) {
      this.ws.close();
      this.ws = null;
    }
  }
}

export default FigmaClient;
