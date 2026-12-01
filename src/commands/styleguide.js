// Commands: styleguide, dark-mode
//
// styleguide reads a frame (a recreated website, a screen, a whole design)
// and turns its design language into variables with Light and Dark mode, text
// styles and effect styles, binds the frame to them and lays out a styleguide
// page next to it. dark-mode shows any frame in its dark version.
//
// A frame built by recreate-url remembers its URL. When that site has its own
// dark theme, the Dark values come from the site and the dark page is a
// rebuild of the site in dark, bound to the same variables. Everything else
// gets dark values computed in OKLCH.
import chalk from 'chalk';
import ora from 'ora';
import { program, checkConnection, daemonExec } from '../lib/cli-core.js';
import { withHeadlessPage } from '../lib/headless-page.js';
import { themePairs, snapshotUrl } from '../lib/web-to-figma.js';
import { evalBig, buildPage } from '../lib/recreate.js';
import {
  inject, ANALYZE_JS, TOKENS_JS, BIND_JS, FILL_JS, DARK_JS, FIND_MODE_JS, RESOLVE_JS, UPDATE_DARK_JS, PREFIX_JS,
  shortName, planColors, planTypes, styleguideJsx,
} from '../lib/styleguide.js';

async function resolveFrame(arg) {
  const f = await evalBig(inject(RESOLVE_JS, { arg: arg || null }));
  if (!f) throw new Error(arg ? `No frame named "${arg}" on this page` : 'No frame on this page. Select one or pass its name.');
  return f;
}

// One hidden Chrome for the whole job, running while Figma works: the page
// loads once, its light colors are read, it switches to its own dark theme,
// the dark colors are read and (for --dark) the dark page is captured.
function siteJob(url, wantDarkPage) {
  let resolvePairs;
  const pairs = new Promise((r) => { resolvePairs = r; });
  const dark = withHeadlessPage(url, { settleMs: 2500, bypassCSP: true }, async (page) => {
    const tp = await themePairs(page);
    resolvePairs(tp);
    if (!tp.how || !wantDarkPage) return null;
    return snapshotUrl(page, { prepared: true, theme: 'dark', themeApplied: tp.how });
  }).catch(() => { resolvePairs({ how: null, pairs: [] }); return null; });
  return { pairs, dark };
}

async function copyDark(frameId, darkMap, mode) {
  const m = mode === undefined ? await evalBig(inject(FIND_MODE_JS, { id: frameId })) : mode;
  return evalBig(inject(DARK_JS, { id: frameId, darkMap, collectionId: m && m.collectionId, darkModeId: m && m.darkModeId }));
}

program
  .command('styleguide [frame]')
  .alias('style-guide')
  .description('Turn a frame into a styleguide: color variables (Light + Dark), text and shadow styles, components, laid out next to it')
  .option('--name <name>', 'Name for the styles and variables (default: the frame name)')
  .option('--no-bind', 'Do not bind the frame to the new variables and styles')
  .option('--dark', 'Also show the frame and the styleguide in dark mode')
  .action(async (frame, options) => {
    await checkConnection();
    const spinner = ora('Reading the frame...').start();
    const T0 = Date.now();
    const timing = process.env.FIGMA_CLI_TIMING;
    const orig = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(spinner), 'text');
    if (timing) Object.defineProperty(spinner, 'text', { get() { return orig.get.call(this); }, set(v) { console.error(((Date.now() - T0) / 1000).toFixed(1) + 's ' + v); orig.set.call(this, v); } });
    try {
      const target = await resolveFrame(frame);
      spinner.text = `Reading colors, type and components of "${target.name}"...`;
      const a = await evalBig(inject(ANALYZE_JS, { id: target.id }));
      // a page rebuilt in its dark theme gets its own "… Dark" styles
      const base = options.name || shortName(a.name) + (a.source && a.source.theme === 'dark' ? ' Dark' : '');
      const prefix = await evalBig(inject(PREFIX_JS, { prefix: base, frameId: a.id }));
      const src = a.source && a.source.url && a.source.theme !== 'dark' ? a.source.url : null;
      const job = src ? siteJob(src, !!options.dark) : null;
      const plan0 = planColors(a);
      const types = planTypes(a, prefix);

      spinner.text = 'Creating variables and styles...';
      const made = await evalBig(inject(TOKENS_JS, {
        collection: `${prefix} Colors`, prefix, frameId: a.id,
        tokens: plan0.tokens.map(({ name, role, light, dark }) => ({ name, role, light, dark })),
        types: types.map(({ key, family, style, size, lineHeight, letterSpacing, full }) => ({ key, family, style, size, lineHeight, letterSpacing, full })),
        shadows: a.shadows.map(({ key, effects }) => ({ key, effects })),
      }));

      let bound = null;
      if (options.bind !== false) {
        spinner.text = `Binding "${a.name}" to the variables and styles...`;
        bound = await evalBig(inject(BIND_JS, { id: a.id, collectionId: made.collectionId, vars: made.vars, bindMap: plan0.bindMap, textStyles: made.textStyles, effectStyles: made.effectStyles }));
      }

      // the site's dark theme replaces the computed Dark values (names stay)
      let site = { how: null, pairs: [] };
      if (job) { spinner.text = `Reading the dark theme of ${src}...`; site = await job.pairs; }
      const plan = site.how ? planColors(a, site.pairs) : plan0;
      const { tokens } = plan;
      if (site.how && made.darkModeId) await evalBig(inject(UPDATE_DARK_JS, { tokens: tokens.map(({ name, dark }) => ({ name, dark })), vars: made.vars, darkModeId: made.darkModeId }));

      spinner.text = 'Laying out the styleguide...';
      const jsx = styleguideJsx({ prefix, source: a.name, tokens, types, radii: a.radii, shadows: a.shadows, grads: a.grads, picks: a.picks, darkModes: !!made.darkModeId });
      const sg = await daemonExec('render', { jsx, collection: `${prefix} Colors` }, 180000);
      const placed = await evalBig(inject(FILL_JS, {
        id: sg.id, sourceId: a.id, picks: a.picks, grads: a.grads,
        effectStyles: a.shadows.map((s) => made.effectStyles[s.key]).filter(Boolean),
      }));

      const darks = [];
      if (options.dark) {
        spinner.text = 'Making the dark versions...';
        const mode = made.darkModeId ? { collectionId: made.collectionId, darkModeId: made.darkModeId } : null;
        const sgDark = await copyDark(placed.id, plan.darkMap, mode);
        // the page: the site rebuilt in its own dark theme, 1:1 and not bound
        // (one light color becomes different dark colors in different places)
        const shot = site.how && job ? await job.dark : null;
        if (shot && shot.themeApplied) {
          spinner.text = 'Building the dark page...';
          const r = await buildPage(shot, src, { theme: 'dark', onProgress: (t) => { spinner.text = 'Dark page: ' + t + '...'; } });
          darks.push({ id: r.rootId, name: r.root.name, fromSite: true });
        } else darks.push(await copyDark(a.id, plan.darkMap, mode));
        darks.push(sgDark);
      } else if (job) job.dark.catch(() => {});

      spinner.succeed(`Styleguide for "${a.name}" is next to it (id ${placed.id})`);
      const fromSite = tokens.filter((t) => t.fromSite).length;
      console.log(chalk.gray(`  ${tokens.length} color variables in "${prefix} Colors"${made.darkModeId ? ' with Light and Dark mode' : ''}`));
      if (made.darkModeId) console.log(chalk.gray(site.how ? `  Dark values: ${fromSite} from the site's own dark theme, ${tokens.length - fromSite} computed` : '  Dark values computed (the page has no dark theme of its own)'));
      console.log(chalk.gray(`  ${Object.keys(made.textStyles).length} text styles and ${Object.keys(made.effectStyles).length} shadow styles under "${prefix}/"`));
      const pc = Object.entries(a.picks).filter(([, v]) => v.length).map(([k, v]) => `${v.length} ${k}`).join(', ');
      if (pc) console.log(chalk.gray(`  Components: ${pc}`));
      if (bound) console.log(chalk.gray(`  Bound in "${a.name}": ${bound.fills + bound.text + bound.strokes} colors, ${bound.textStyles} text runs, ${bound.effects} shadows`));
      if (!made.darkModeId) console.log(chalk.yellow(`  No Dark mode: ${made.darkError || 'this Figma plan allows one mode per collection'}. dark-mode still works by mapping the colors.`));
      for (const d of darks) console.log(chalk.gray(`  Dark: "${d.name}" (id ${d.id})${d.fromSite ? ', rebuilt from the site in its dark theme' : ''}`));
      process.exit(0);
    } catch (e) {
      spinner.fail('Styleguide failed: ' + e.message);
      if (process.env.DEBUG) console.error(e);
      process.exit(1);
    }
  });

program
  .command('dark-mode [frame]')
  .alias('dark')
  .description('Show a frame in dark mode next to it: the site\'s own dark theme for pages built by recreate-url, otherwise the Dark variable mode or every color mapped to its dark partner')
  .action(async (frame) => {
    await checkConnection();
    const spinner = ora('Reading the frame...').start();
    try {
      const target = await resolveFrame(frame);
      spinner.text = `Making "${target.name}" dark...`;
      const a = await evalBig(inject(ANALYZE_JS, { id: target.id }));
      if (a.source && a.source.url && a.source.theme !== 'dark') {
        spinner.text = `Opening ${a.source.url} in its dark theme...`;
        const shot = await withHeadlessPage(a.source.url, { settleMs: 2500, bypassCSP: true },
          (page) => snapshotUrl(page, { theme: 'dark', onProgress: (t) => { spinner.text = t + '...'; } })).catch(() => null);
        if (shot && shot.themeApplied) {
          const r = await buildPage(shot, a.source.url, { theme: 'dark', onProgress: (t) => { spinner.text = t + '...'; } });
          spinner.succeed(`Dark version: "${r.root.name}" (id ${r.rootId})`);
          console.log(chalk.gray(`  Rebuilt from ${a.source.url} in the site's own dark theme`));
          process.exit(0);
        }
      }
      const d = await copyDark(target.id, planColors(a).darkMap);
      spinner.succeed(`Dark version: "${d.name}" (id ${d.id})`);
      console.log(chalk.gray(d.viaMode ? '  Switched to the Dark variable mode, unbound colors mapped' : '  Colors mapped to their dark partners (run styleguide first for a real Dark variable mode)'));
      if (d.dimmed) console.log(chalk.gray(`  ${d.dimmed} background image(s) dimmed`));
      process.exit(0);
    } catch (e) {
      spinner.fail('Dark mode failed: ' + e.message);
      if (process.env.DEBUG) console.error(e);
      process.exit(1);
    }
  });
