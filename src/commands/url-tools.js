// Commands: url-tools (extracted from index.js)
import chalk from 'chalk';
import ora from 'ora';
import { execSync } from 'child_process';
import { existsSync, readFileSync, writeFileSync, unlinkSync } from 'fs';
import { join } from 'path';
import { tmpdir } from 'os';
import {
  program,
  checkConnection,
  daemonExec,
  fastEval,
  figmaUse,
  loadConfig
} from '../lib/cli-core.js';
import { removeBackground } from '../lib/remove-bg.js';
import { withHeadlessPage, OUTLINE_JS } from '../lib/headless-page.js';
import { PREPARE_JS } from '../lib/dom-snapshot.js';
import { snapshotUrl, finalizeTree, planBatches, builderCode, resolveFont, cssFamilies, familyCandidates, countNodes } from '../lib/web-to-figma.js';
import { classifyDaemonError } from '../lib/timeouts.js';

// ============ SCREENSHOT URL ============

program
  .command('screenshot-url <url>')
  .alias('screenshot')
  .description('Screenshot a website and import into Figma as reference')
  .option('-w, --width <n>', 'Viewport width', '1280')
  .option('-h, --height <n>', 'Viewport height', '800')
  .option('--full', 'Capture full page (not just viewport)')
  .option('-n, --name <name>', 'Node name', 'Screenshot')
  .option('--scale <n>', 'Scale factor (1 or 2 for retina)', '2')
  .action(async (url, options) => {
    await checkConnection();

    const spinner = ora('Taking screenshot of ' + url + '...').start();

    try {
      const tempFile = join(tmpdir(), 'figma-cli-screenshot.png');

      // Build capture-website command
      let cmd = `npx --yes capture-website-cli "${url}" --output="${tempFile}" --width=${options.width} --height=${options.height} --scale-factor=${options.scale}`;
      if (options.full) cmd += ' --full-page';
      cmd += ' --overwrite';

      // Take screenshot
      execSync(cmd, { stdio: 'ignore', timeout: 60000 });

      if (!existsSync(tempFile)) {
        throw new Error('Screenshot failed');
      }

      spinner.text = 'Importing into Figma...';

      // Read as base64
      const buffer = readFileSync(tempFile);
      const base64 = buffer.toString('base64');
      const dataUrl = 'data:image/png;base64,' + base64;

      // Import into Figma with smart positioning
      const code = `
(async () => {
  try {
    // Smart positioning
    let smartX = 0;
    figma.currentPage.children.forEach(n => {
      smartX = Math.max(smartX, n.x + (n.width || 0));
    });
    smartX += 100;

    // Create image from base64
    const image = await figma.createImageAsync("${dataUrl}");
    const { width, height } = await image.getSizeAsync();

    // Create rectangle with image fill
    const rect = figma.createRectangle();
    rect.name = "${options.name} - ${url}";
    rect.resize(width, height);
    rect.x = smartX;
    rect.y = 0;
    rect.fills = [{ type: 'IMAGE', scaleMode: 'FILL', imageHash: image.hash }];

    figma.currentPage.selection = [rect];
    figma.viewport.scrollAndZoomIntoView([rect]);

    return 'Screenshot imported: ' + width + 'x' + height;
  } catch (e) {
    return 'Error: ' + e.message;
  }
})()
`;

      const result = figmaUse(`eval "${code.replace(/"/g, '\\"').replace(/\n/g, ' ')}"`, { silent: true });
      spinner.succeed('Screenshot imported into Figma');
      if (result) console.log(chalk.gray(result.trim()));

      // Cleanup
      try { unlinkSync(tempFile); } catch {}
    } catch (e) {
      spinner.fail('Failed: ' + e.message);
    }
  });

// ============ ANALYZE URL (Playwright) ============

program
  .command('analyze-url <url>')
  .description('Analyze a webpage with Playwright and extract exact CSS values')
  .option('-w, --width <n>', 'Viewport width', '1440')
  .option('-h, --height <n>', 'Viewport height', '900')
  .option('--screenshot', 'Also save a screenshot')
  .action(async (url, options) => {
    const spinner = ora('Analyzing ' + url + ' with Playwright...').start();

    try {
      // Create analysis script
      const script = `
const { chromium } = require('playwright');

(async () => {
  const browser = await chromium.launch();
  const page = await browser.newPage({ viewport: { width: ${options.width}, height: ${options.height} } });

  await page.goto(${JSON.stringify(url)}, { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(3000);

  const data = await page.evaluate(() => {
    const rgbToHex = (rgb) => {
      if (!rgb || rgb === 'rgba(0, 0, 0, 0)') return 'transparent';
      const match = rgb.match(/\\d+/g);
      if (!match || match.length < 3) return rgb;
      const [r, g, b] = match.map(Number);
      return '#' + [r, g, b].map(x => x.toString(16).padStart(2, '0')).join('');
    };

    const getStyles = (el) => {
      const cs = window.getComputedStyle(el);
      return {
        color: rgbToHex(cs.color),
        bgColor: rgbToHex(cs.backgroundColor),
        fontSize: cs.fontSize,
        fontWeight: cs.fontWeight,
        fontFamily: cs.fontFamily.split(',')[0].replace(/"/g, '').trim(),
        borderRadius: cs.borderRadius,
        border: cs.border,
        padding: cs.padding
      };
    };

    const results = {
      url: window.location.href,
      title: document.title,
      viewport: { width: window.innerWidth, height: window.innerHeight },
      bodyBg: rgbToHex(window.getComputedStyle(document.body).backgroundColor),
      elements: []
    };

    document.querySelectorAll('h1, h2, h3, h4, button, [role="button"], input, label, [class*="btn"]').forEach(el => {
      const rect = el.getBoundingClientRect();
      if (rect.width > 20 && rect.height > 10 && rect.top < 1200 && rect.top > -50) {
        results.elements.push({
          tag: el.tagName.toLowerCase(),
          text: (el.innerText || el.placeholder || '').slice(0, 80).trim(),
          x: Math.round(rect.x),
          y: Math.round(rect.y),
          w: Math.round(rect.width),
          h: Math.round(rect.height),
          ...getStyles(el)
        });
      }
    });

    return results;
  });

  console.log(JSON.stringify(data, null, 2));
  ${options.screenshot ? `await page.screenshot({ path: '${join(tmpdir(), 'analyze-screenshot.png').replace(/\\/g, '\\\\')}' });` : ''}
  await browser.close();
})();
`;

      // Write and run script
      const scriptPath = join(tmpdir(), 'figma-analyze-url.js');
      writeFileSync(scriptPath, script);

      const result = execSync(`node "${scriptPath}"`, {
        encoding: 'utf8',
        timeout: 90000,
        maxBuffer: 10 * 1024 * 1024
      });

      spinner.succeed('Page analyzed');
      console.log(result);

      if (options.screenshot) {
        console.log(chalk.gray('Screenshot saved: /tmp/analyze-screenshot.png'));
      }

      // Cleanup
      try { unlinkSync(scriptPath); } catch {}
    } catch (e) {
      spinner.fail('Analysis failed: ' + e.message);
    }
  });

// ============ READ URL (for agents) ============
// The page as an agent needs it to rebuild it with render: a compact outline
// (blocks, headings, copy, buttons, colors, fonts) plus a full-page screenshot
// to look at. Read in a hidden Chrome, so localhost works and no window opens.

program
  .command('read-url <url>')
  .description('Read a web page for rebuilding it: outline of sections, copy, colors and fonts, plus a screenshot')
  .option('-w, --width <n>', 'Viewport width', '1440')
  .option('--screenshot <file>', 'Save a full-page screenshot (JPEG) to this file')
  .action(async (url, options) => {
    if (!/^[a-z]+:\/\//i.test(url)) url = (/^(localhost|127\.|\d+\.\d+\.\d+\.\d+)/.test(url) ? 'http://' : 'https://') + url;
    try {
      const out = await withHeadlessPage(url, { width: +options.width, height: 900, settleMs: 2000 }, async (page) => {
        await page.eval(PREPARE_JS); // lazy images, scroll reveals
        const outline = await page.eval(OUTLINE_JS);
        const shots = [];
        if (options.screenshot) {
          // page.jpg, page-2.jpg, ... 4000 px each, the whole page
          const pieces = await page.screenshots({ pieceHeight: 4000 });
          pieces.forEach((buf, i) => {
            const file = i === 0 ? options.screenshot : options.screenshot.replace(/(\.\w+)?$/, (ext) => '-' + (i + 1) + (ext || '.jpg'));
            writeFileSync(file, buf);
            shots.push(file);
          });
        }
        return { outline, shots };
      });
      console.log('URL: ' + url);
      console.log(out.outline);
      if (out.shots.length) {
        console.log('\nScreenshots (' + options.width + ' wide, top to bottom, read every one to see the whole design):');
        out.shots.forEach((f, i) => console.log('  ' + (i + 1) + '. ' + f + ' (y ' + i * 4000 + ' to ' + (i + 1) * 4000 + ')'));
      }
      process.exit(0);
    } catch (e) {
      console.error(chalk.red('✗ ' + e.message));
      process.exit(1);
    }
  });

// ============ RECREATE URL (hidden Chrome + Figma, 1:1) ============
//
// Reads the rendered DOM (boxes, text runs, SVGs, captured pixels for photos
// and complex backgrounds) and builds the same tree in Figma with absolute
// positions. No LLM in between, so nothing is paraphrased or left out.

async function evalBig(code) {
  try {
    return await daemonExec('eval', { code, timeoutMs: 170000 }, 180000);
  } catch (e) {
    if (classifyDaemonError(e) !== 'connection') throw e;
    return await fastEval(code);
  }
}

function walkTree(node, fn) { fn(node); for (const c of node.children || []) walkTree(c, fn); }

program
  .command('recreate-url <url>')
  .alias('recreate')
  .description('Rebuild a web page 1:1 in Figma: real boxes, text styles, icons, images and backgrounds')
  .option('-w, --width <n>', 'Viewport width', '1440')
  .option('-h, --height <n>', 'Viewport height (for 100vh sections)', '900')
  .option('--name <name>', 'Frame name (default: the page title)')
  .option('--max-nodes <n>', 'Stop after this many DOM elements', '15000')
  .action(async (url, options) => {
    if (!/^[a-z]+:\/\//i.test(url)) url = (/^(localhost|127\.|\d+\.\d+\.\d+\.\d+)/.test(url) ? 'http://' : 'https://') + url;
    await checkConnection();
    const spinner = ora('Opening ' + url + ' in a hidden Chrome...').start();
    const t0 = Date.now();
    try {
      const { snap, images } = await withHeadlessPage(url, { width: +options.width, height: +options.height, settleMs: 2500, bypassCSP: true },
        (page) => snapshotUrl(page, { maxNodes: +options.maxNodes, onProgress: (m) => { spinner.text = m + '...'; } }));
      const root = snap.root;
      if (options.name) root.name = options.name;

      // fonts: ask Figma which of the page's families it has
      spinner.text = 'Matching fonts...';
      const wanted = new Set(['inter', 'sf pro', 'sf pro text', 'segoe ui', 'roboto']);
      walkTree(root, (n) => { if (n.k === 'text') for (const s of n.segs) for (const f of cssFamilies(s.st.fam)) for (const c of familyCandidates(f)) wanted.add(c.toLowerCase()); });
      const available = await evalBig(`const want = new Set(${JSON.stringify([...wanted])});
const out = {};
for (const f of await figma.listAvailableFontsAsync()) {
  const k = f.fontName.family.toLowerCase();
  if (!want.has(k)) continue;
  (out[k] ||= { family: f.fontName.family, styles: [] }).styles.push(f.fontName.style);
}
return out;`) || {};
      const cache = new Map(), substituted = new Set();
      const fontFor = (st) => {
        const key = st.fam + '|' + st.wt + '|' + st.it;
        if (!cache.has(key)) {
          const f = resolveFont(st.fam, st.wt, st.it, available);
          if (f.substituted) substituted.add(f.substituted);
          cache.set(key, f);
        }
        return cache.get(key);
      };
      finalizeTree(root, images, fontFor);

      const fontsOf = (nodes) => {
        const set = new Map();
        for (const n of nodes) walkTree(n, (x) => { if (x.k === 'text') for (const r of x.ranges) set.set(r.font.family + '|' + r.font.style, r.font); });
        return [...set.values()];
      };

      // build: the page frame first, then its children in batches
      spinner.text = 'Building in Figma...';
      const errors = [];
      let errorCount = 0, built = 0;
      const total = countNodes(root);
      const run = async (data) => {
        const res = await evalBig(builderCode(data));
        if (res && res.errors) { errors.push(...res.errors); errorCount += res.errorCount || 0; }
        return res || { made: [] };
      };
      const sendChildren = async (parentId, frame) => {
        for (const b of planBatches(frame.children)) {
          const res = await run({ parentId, px: frame.x, py: frame.y, fonts: fontsOf(b.nodes), nodes: b.nodes });
          for (const n of b.nodes) walkTree(n, () => built++);
          spinner.text = `Building in Figma... ${Math.min(built, total)}/${total} layers`;
          if (b.shellOf && res.made[0]) await sendChildren(res.made[0], b.shellOf);
        }
      };
      const top = await run({ parentId: null, fonts: [], nodes: [{ ...root, children: [] }] });
      const rootId = top.made[0];
      if (!rootId) throw new Error('Figma did not create the page frame' + (errors[0] ? ': ' + errors[0] : ''));
      await sendChildren(rootId, root);

      const s = snap.stats;
      spinner.succeed(`Recreated ${url} in ${Math.round((Date.now() - t0) / 1000)}s`);
      console.log(chalk.gray(`  Frame "${root.name}" ${Math.round(root.w)}x${Math.round(root.h)} (id ${rootId})`));
      console.log(chalk.gray(`  ${s.frames} boxes, ${s.texts} text layers, ${s.svgs} icons, ${s.rasters} images`));
      if (substituted.size) console.log(chalk.yellow(`  Fonts not in Figma, set in Inter: ${[...substituted].join(', ')}`));
      if (s.skippedFixed) console.log(chalk.gray(`  Left out ${s.skippedFixed} floating element(s) (chat widgets, cookie bars)`));
      if (s.truncated) console.log(chalk.yellow(`  Stopped after ${options.maxNodes} elements. Raise it with --max-nodes`));
      if (errorCount) {
        console.log(chalk.yellow(`  ${errorCount} layer(s) could not be created:`));
        for (const e of errors.slice(0, 5)) console.log(chalk.gray('    ' + e));
      }
      process.exit(0);
    } catch (e) {
      spinner.fail('Recreation failed: ' + e.message);
      if (process.env.DEBUG) console.error(e);
      process.exit(1);
    }
  });

// ============ REMOVE BACKGROUND ============

program
  .command('remove-bg [nodeId]')
  .alias('removebg')
  .description('Remove background from selected image (uses the Leonardo.Ai API, formerly remove.bg)')
  .option('--api-key <key>', 'Leonardo.Ai API key')
  .action(async (nodeId, options) => {
    await checkConnection();

    // Get API key from option, env var, or config
    const config = loadConfig();
    const apiKey = options.apiKey || process.env.LEONARDO_API_KEY || config.leonardoApiKey;

    if (!apiKey) {
      console.log(chalk.red('✗ Leonardo.Ai API key required\n'));
      if (process.env.REMOVEBG_API_KEY || config.removebgApiKey) {
        const where = process.env.REMOVEBG_API_KEY ? 'REMOVEBG_API_KEY' : 'config removebgApiKey';
        console.log(chalk.yellow(`  Found an old remove.bg key (${where}). It is not used anymore.`));
      }
      console.log(chalk.gray('  remove.bg moved its API to Leonardo.Ai, so remove.bg keys no longer work.\n'));
      process.exitCode = 1;
      console.log(chalk.white.bold('How to get your API key:\n'));
      console.log(chalk.gray('  1. Go to ') + chalk.cyan('https://app.leonardo.ai/api-access'));
      console.log(chalk.gray('  2. Sign in and create an API key'));
      console.log(chalk.gray('  3. Copy the key\n'));
      console.log(chalk.white.bold('Then use one of these methods:\n'));
      console.log(chalk.cyan('  Option A: ') + chalk.gray('Save permanently'));
      console.log(chalk.white('    node src/index.js config set leonardoApiKey YOUR_KEY\n'));
      console.log(chalk.cyan('  Option B: ') + chalk.gray('Use once'));
      console.log(chalk.white('    node src/index.js remove-bg --api-key YOUR_KEY\n'));
      console.log(chalk.cyan('  Option C: ') + chalk.gray('Environment variable'));
      console.log(chalk.white('    export LEONARDO_API_KEY=YOUR_KEY'));
      return;
    }

    const spinner = ora('Exporting selected image...').start();

    try {
      const tempInput = join(tmpdir(), 'figma-cli-removebg-input.png');

      // Export selected node as PNG
      let exportCmd = 'export png --scale 2 --output "' + tempInput + '"';
      if (nodeId) exportCmd += ' --node "' + nodeId + '"';
      const exportResult = figmaUse(exportCmd, { silent: true });

      if (!existsSync(tempInput)) {
        throw new Error('Export failed. Select an image or frame first.');
      }

      spinner.text = 'Removing background via Leonardo.Ai...';

      // Read image and send it to Leonardo.Ai
      const imageBuffer = readFileSync(tempInput);
      const resultBuffer = await removeBackground(imageBuffer, apiKey);

      // Get result as base64
      const resultBase64 = resultBuffer.toString('base64');
      const dataUrl = 'data:image/png;base64,' + resultBase64;

      spinner.text = 'Updating image in Figma...';

      // Replace the selected node's fill with the new image
      const code = `
(async () => {
  try {
    const node = figma.currentPage.selection[0];
    if (!node) return 'Error: No node selected';

    // Create new image from base64
    const image = await figma.createImageAsync("${dataUrl}");

    // Replace fills with new image
    if ('fills' in node) {
      node.fills = [{ type: 'IMAGE', scaleMode: 'FILL', imageHash: image.hash }];
      return 'Background removed from ' + node.name;
    } else {
      return 'Error: Selected node cannot have image fills';
    }
  } catch (e) {
    return 'Error: ' + e.message;
  }
})()
`;

      const result = figmaUse(`eval "${code.replace(/"/g, '\\"').replace(/\n/g, ' ')}"`, { silent: true });

      if (result && result.includes('Error:')) {
        spinner.fail(result.trim());
      } else {
        spinner.succeed('Background removed!');
        if (result) console.log(chalk.gray(result.trim()));
      }

      // Cleanup
      try { unlinkSync(tempInput); } catch {}
    } catch (e) {
      spinner.fail('Failed: ' + e.message);
    }
  });

