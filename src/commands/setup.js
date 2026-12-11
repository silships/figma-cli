// Commands: setup (extracted from index.js)
import chalk from 'chalk';
import ora from 'ora';
import { execSync } from 'child_process';
import { existsSync, readFileSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join, basename } from 'path';
import { FigmaClient } from '../figma-client.js';
import * as apiDocs from '../api-docs.js';
import { isPatched, patchFigma, unpatchFigma, getCdpPort } from '../figma-patch.js';
import { pickConnectMode, ensureBrowserReady, cleanFileUrl, fontAgentStatus, installFontAgent, FONT_AGENT_INSTALLERS, hasProfile } from '../lib/browser-mode.js';
import { convert, detectSourceType } from '../code-import/index.js';
import { resolveConnectAction, cdpOwner } from '../lib/connect-plan.js';
import { isFigmaAppRunning, waitForExit } from '../platform.js';
import {
  program,
  CONFIG_DIR,
  DAEMON_PORT,
  figmaUse,
  getDaemonToken,
  getManualStartCommand,
  isDaemonRunning,
  killFigma,
  loadConfig,
  pkg,
  saveConfig,
  startDaemon,
  startFigma,
  stopDaemon
} from '../lib/cli-core.js';

// On macOS `open -a Figma --args` drops the arguments while the old process is
// still closing, so Figma comes back without the debug port. Wait until it is
// really gone before starting it again (#45).
async function quitFigma() {
  killFigma();
  if (!(await waitForExit())) throw new Error('Figma did not quit. Quit it yourself, then run the command again.');
}

program
  .name('figma-ds-cli')
  .description('CLI for managing Figma design systems')
  .version(pkg.version);

// Top-level shortcut: `figma-cli import <source>` — auto-detects the source
// type and routes to the right importer.
// Supported: DESIGN.md (Figma extraction format), Tailwind config, CSS custom
// properties, W3C design-tokens JSON, Storybook (URL or static build).
program
  .command('import <source>')
  .description(
    'Import a design source into Figma variables.\n' +
    '  Supports: DESIGN.md, tailwind.config.js, CSS variables, design-tokens JSON, Storybook URL/build.'
  )
  .option('-c, --collection <name>', 'Variable collection name')
  .option('--print-context', 'Print figmachat context summary without creating variables')
  .option('--save <file>', 'Write the converted DESIGN.md to this path instead of a temp file')
  .option('--type <type>', 'Override source-type detection (tailwind|css|tokens|storybook|designmd)')
  .action(async (source, options) => {
    const isUrl = /^https?:\/\//.test(source);

    // For URLs and directories we skip the readFileSync path entirely.
    // For file paths, check existence first.
    if (!isUrl) {
      const { statSync } = await import('fs');
      let isDir = false;
      try { isDir = statSync(source).isDirectory(); } catch { /* file or missing */ }
      if (!isDir && !existsSync(source)) {
        console.error(chalk.red('✗'), `not found: ${source}`);
        process.exit(1);
      }

      if (!isDir) {
        // Read content for DESIGN.md sniffing and type detection.
        const content = readFileSync(source, 'utf-8');

        // Check if it's one of the three DESIGN.md formats (existing path).
        const hasFrontmatterTokens = /^---\s*\n[\s\S]*?(^colors:|^color:|^typography:)/m.test(content);
        const hasJsonBlock = /```json\s+design-tokens/.test(content) || /^##\s+\d+\.\s+Machine-readable tokens/m.test(content);
        const proseColorRows = (content.match(/\*\*[^*]+\*\*\s*\(`#[0-9a-fA-F]{3,8}`\)\s*:/g) || []).length;
        const isDesignMd = hasFrontmatterTokens || hasJsonBlock || proseColorRows >= 3;

        if ((isDesignMd && !options.type) || options.type === 'designmd') {
          // Existing DESIGN.md path — forward unchanged.
          const args = ['tokens', 'import-design-md', source];
          if (options.collection) args.push('-c', options.collection);
          if (options.printContext) args.push('--print-context');
          await program.parseAsync(args, { from: 'user' });
          return;
        }

        // If no explicit type, detect from filename + content sample.
        if (!options.type) {
          const detectedType = detectSourceType(source, content.slice(0, 2048));
          if (!detectedType || detectedType === 'designmd') {
            console.error(chalk.red('✗'), `Unrecognized format: ${source}`);
            _printSupportedFormats();
            process.exit(1);
          }
          options.type = detectedType;
        }
      }
    }

    // Code-import branch: convert → write DESIGN.md → import variables.
    let result;
    try {
      result = await convert(source, { type: options.type });
    } catch (err) {
      console.error(chalk.red('✗'), `Import failed: ${err.message}`);
      process.exit(1);
    }

    const { tokens, meta, designMd } = result;
    const hasTokens = Object.keys(tokens.color || {}).length > 0 ||
                      Object.keys(tokens.typography || {}).length > 0 ||
                      Object.keys(tokens.radius || {}).length > 0;
    const hasComponents = meta.components?.length > 0;

    // Write DESIGN.md — to the --save path or a temp file.
    let designMdPath;
    if (options.save) {
      designMdPath = options.save;
      writeFileSync(designMdPath, designMd, 'utf-8');
      console.log(chalk.green('✓'), `DESIGN.md saved to ${designMdPath}`);
    } else if (!hasTokens) {
      // Storybook (zero-token): default to ./DESIGN-storybook.md
      designMdPath = join(process.cwd(), 'DESIGN-storybook.md');
      writeFileSync(designMdPath, designMd, 'utf-8');
      console.log(chalk.green('✓'), `Component context saved to ${designMdPath}`);
    } else {
      // Tokens present: use a temp file (not permanent unless --save given)
      designMdPath = join(tmpdir(), `figma-cli-import-${Date.now()}.md`);
      writeFileSync(designMdPath, designMd, 'utf-8');
    }

    if (hasTokens) {
      // Forward to the existing import-design-md pipeline.
      const args = ['tokens', 'import-design-md', designMdPath];
      if (options.collection) args.push('-c', options.collection);
      if (options.printContext) args.push('--print-context');
      await program.parseAsync(args, { from: 'user' });
    } else if (hasComponents) {
      // Storybook: print component context, skip variable creation.
      const comps = meta.components;
      console.log(chalk.cyan('\nStorybook component context loaded:'));
      console.log(chalk.white(`  ${comps.length} component${comps.length !== 1 ? 's' : ''}:`));
      const preview = comps.slice(0, 10);
      for (const c of preview) {
        const varCount = c.variants?.length ?? 0;
        const varLabel = varCount > 0 ? chalk.gray(` (${varCount} variants: ${c.variants.slice(0, 3).join(', ')}${varCount > 3 ? ', …' : ''})`) : '';
        console.log(`    ${chalk.white(c.name)}${varLabel}`);
      }
      if (comps.length > 10) {
        console.log(chalk.gray(`    … and ${comps.length - 10} more`));
      }
      console.log(
        chalk.yellow('\nStorybook gives component context, not design tokens.') +
        chalk.gray(' Combine with:')
      );
      console.log(chalk.cyan('  figma-cli import tailwind.config.js'));
      console.log(chalk.cyan('  figma-cli import src/globals.css'));
      console.log(chalk.cyan('  figma-cli import tokens.json'));
    } else {
      console.log(chalk.yellow('⚠'), 'No tokens or components found in source.');
    }
  });

function _printSupportedFormats() {
  console.error(chalk.yellow('  Supported sources for `figma-cli import`:'));
  console.error('    • DESIGN.md       (## Machine-readable tokens block, YAML frontmatter, or prose rows)');
  console.error('    • tailwind.config.js / .cjs / .ts   (Tailwind color/radius/spacing/font config)');
  console.error('    • globals.css / styles.css           (CSS custom properties, @theme, shadcn HSL)');
  console.error('    • tokens.json                        (W3C design-tokens / Style Dictionary)');
  console.error('    • http://localhost:6006              (Storybook — running dev server)');
  console.error('    • ./storybook-static/                (Storybook — static build directory)');
}

// Default action when no command is given
program.action(async () => {
  // If user passed an unknown subcommand as first arg, suggest from API docs
  const argv = process.argv.slice(2);
  if (argv.length > 0 && !argv[0].startsWith('-')) {
    const attempted = argv[0];
    console.error(chalk.red(`✗ unknown command: ${attempted}\n`));
    apiDocs.suggest(attempted);
    process.exit(1);
  }

  const config = loadConfig();

  // First time? Run init
  if (!config.patched) {
    showBanner();
    console.log(chalk.white('  Welcome! Let\'s get you set up.\n'));
    console.log(chalk.gray('  This takes about 30 seconds. No API key needed.\n'));

    // Step 1: Check Node version
    console.log(chalk.blue('Step 1/3: ') + 'Checking Node.js...');
    const nodeVersion = process.version;
    const nodeMajor = parseInt(nodeVersion.slice(1).split('.')[0]);
    if (nodeMajor < 18) {
      console.log(chalk.red(`  ✗ Node.js ${nodeVersion} is too old. Please upgrade to Node 18+`));
      process.exit(1);
    }
    console.log(chalk.green(`  ✓ Node.js ${nodeVersion}`));

    // Step 2: Patch Figma
    console.log(chalk.blue('\nStep 2/3: ') + 'Patching Figma Desktop...');
    if (config.patched) {
      console.log(chalk.green('  ✓ Figma already patched'));
    } else {
      console.log(chalk.gray('  (This allows CLI to connect to Figma)'));
      const spinner = ora('  Patching...').start();
      try {
        const patchStatus = isPatched();
        if (patchStatus === true) {
          config.patched = true;
          saveConfig(config);
          spinner.succeed('Figma already patched');
        } else if (patchStatus === false) {
          patchFigma();
          config.patched = true;
          saveConfig(config);
          spinner.succeed('Figma patched');
        } else {
          // Can't determine - assume it's fine (old Figma version)
          config.patched = true;
          saveConfig(config);
          spinner.succeed('Figma ready (no patch needed)');
        }
      } catch (error) {
        spinner.fail('Patch failed: ' + error.message);
        if ((error.message.includes('EPERM') || error.message.includes('permission') || error.message.includes('access') || error.message.includes('App Management')) && process.platform === 'darwin') {
          console.log(chalk.yellow('\n  ⚠️  Your terminal needs "App Management" permission to patch Figma.\n'));
          console.log(chalk.gray('  1. Open System Settings → Privacy & Security → App Management'));
          console.log(chalk.gray('  2. Enable your terminal (Terminal, iTerm, etc.)'));
          console.log(chalk.gray('  3. Quit the terminal completely (Cmd+Q)'));
          console.log(chalk.gray('  4. Reopen it and try again'));
          console.log(chalk.gray('  (If it still fails, also enable Full Disk Access — or just use Safe Mode: figma-cli connect --safe)\n'));
        } else if (error.message.includes('EPERM') || error.message.includes('permission')) {
          console.log(chalk.yellow('\n  Try running as administrator.\n'));
        }
      }
    }

    // Step 3: Start Figma
    console.log(chalk.blue('\nStep 3/3: ') + 'Starting Figma...');
    try {
      await quitFigma();
      startFigma();
      console.log(chalk.green('  ✓ Figma started'));

      // Wait for connection
      const spinner = ora('  Waiting for connection...').start();
      let connected = false;
      for (let i = 0; i < 10; i++) {
        await new Promise(r => setTimeout(r, 1000));
        connected = await FigmaClient.isConnected();
        if (connected) break;
      }

      if (connected) {
        spinner.succeed('Connected to Figma');
      } else {
        spinner.warn('Connection pending - open a file in Figma');
      }
    } catch (error) {
      console.log(chalk.yellow('  ! Could not start Figma automatically'));
      console.log(chalk.gray('    Start manually: ' + getManualStartCommand()));
    }

    // Done!
    console.log(chalk.green('\n  ✓ Setup complete!\n'));
    showQuickStart();
    return;
  }

  // Already set up - check connection and show status
  showBanner();

  const connected = await FigmaClient.isConnected();
  if (connected) {
    console.log(chalk.green('  ✓ Connected to Figma\n'));
    try {
      const client = new FigmaClient();
      await client.connect();
      const info = await client.getPageInfo();
      console.log(chalk.gray(`  File: ${client.pageTitle.replace(' – Figma', '')}`));
      console.log(chalk.gray(`  Page: ${info.name}`));
      client.close();
    } catch {}
    console.log();
    showQuickStart();
  } else {
    console.log(chalk.yellow('  ⚠ Figma not connected\n'));
    console.log(chalk.white('  Starting Figma...'));
    try {
      await quitFigma();
      startFigma();
      console.log(chalk.green('  ✓ Figma started\n'));

      const spinner = ora('  Waiting for connection...').start();
      for (let i = 0; i < 8; i++) {
        await new Promise(r => setTimeout(r, 1000));
        if (await FigmaClient.isConnected()) {
          spinner.succeed('Connected to Figma\n');
          showQuickStart();
          return;
        }
      }
      spinner.warn('Open a file in Figma to connect\n');
      showQuickStart();
    } catch {
      console.log(chalk.gray('  Start manually: ' + getManualStartCommand() + '\n'));
    }
  }
});

function showQuickStart() {
  console.log(chalk.white('  Just ask Claude:\n'));
  console.log(chalk.white('    "Add shadcn colors to my project"'));
  console.log(chalk.white('    "Create a blue card with rounded corners"'));
  console.log(chalk.white('    "Show me what\'s on the canvas"'));
  console.log(chalk.white('    "Export this frame as PNG"'));
  console.log();
  console.log(chalk.gray('  Learn more: ') + chalk.cyan('https://intodesignsystems.com\n'));
}

// ============ WELCOME BANNER ============

function showBanner() {
  console.log(chalk.cyan(`
  ███████╗██╗ ██████╗ ███╗   ███╗ █████╗       ██████╗ ███████╗       ██████╗██╗     ██╗
  ██╔════╝██║██╔════╝ ████╗ ████║██╔══██╗      ██╔══██╗██╔════╝      ██╔════╝██║     ██║
  █████╗  ██║██║  ███╗██╔████╔██║███████║█████╗██║  ██║███████╗█████╗██║     ██║     ██║
  ██╔══╝  ██║██║   ██║██║╚██╔╝██║██╔══██║╚════╝██║  ██║╚════██║╚════╝██║     ██║     ██║
  ██║     ██║╚██████╔╝██║ ╚═╝ ██║██║  ██║      ██████╔╝███████║      ╚██████╗███████╗██║
  ╚═╝     ╚═╝ ╚═════╝ ╚═╝     ╚═╝╚═╝  ╚═╝      ╚═════╝ ╚══════╝       ╚═════╝╚══════╝╚═╝
`));
  console.log(chalk.white(`  Design System CLI for Figma ${chalk.gray('v' + pkg.version)}`));
  console.log(chalk.gray(`  by Sil Bormüller • intodesignsystems.com\n`));
}

// ============ INIT (Interactive Onboarding) ============

program
  .command('init')
  .description('Interactive setup wizard')
  .action(async () => {
    showBanner();

    console.log(chalk.white('  Welcome! Let\'s get you set up.\n'));
    console.log(chalk.gray('  This takes about 30 seconds. No API key needed.\n'));

    // Step 1: Check Node version
    console.log(chalk.blue('Step 1/4: ') + 'Checking Node.js...');
    const nodeVersion = process.version;
    const nodeMajor = parseInt(nodeVersion.slice(1).split('.')[0]);
    if (nodeMajor < 18) {
      console.log(chalk.red(`  ✗ Node.js ${nodeVersion} is too old. Please upgrade to Node 18+`));
      process.exit(1);
    }
    console.log(chalk.green(`  ✓ Node.js ${nodeVersion}`));

    // Step 2: Patch Figma
    console.log(chalk.blue('\nStep 2/3: ') + 'Patching Figma Desktop...');
    const config = loadConfig();
    // Verify against the real app.asar, not the cached flag: a Figma update
    // replaces app.asar and silently reverts the patch, so the cache goes stale.
    const patchStatus = isPatched();
    if (patchStatus === true) {
      config.patched = true;
      saveConfig(config);
      console.log(chalk.green('  ✓ Figma already patched'));
    } else {
      console.log(chalk.gray('  (This allows CLI to connect to Figma)'));
      const spinner = ora('  Patching...').start();
      try {
        if (patchStatus === false) {
          patchFigma();
          config.patched = true;
          saveConfig(config);
          spinner.succeed('Figma patched');
        } else {
          config.patched = true;
          saveConfig(config);
          spinner.succeed('Figma ready (no patch needed)');
        }
      } catch (error) {
        spinner.fail('Patch failed: ' + error.message);
        if ((error.message.includes('EPERM') || error.message.includes('permission') || error.message.includes('access') || error.message.includes('App Management')) && process.platform === 'darwin') {
          console.log(chalk.yellow('\n  ⚠️  Your terminal needs "App Management" permission to patch Figma.\n'));
          console.log(chalk.gray('  1. Open System Settings → Privacy & Security → App Management'));
          console.log(chalk.gray('  2. Enable your terminal (Terminal, iTerm, etc.)'));
          console.log(chalk.gray('  3. Quit the terminal completely (Cmd+Q)'));
          console.log(chalk.gray('  4. Reopen it and try again'));
          console.log(chalk.gray('  (If it still fails, also enable Full Disk Access — or just use Safe Mode: figma-cli connect --safe)\n'));
        } else if (error.message.includes('EPERM') || error.message.includes('permission')) {
          console.log(chalk.yellow('\n  Try running as administrator.\n'));
        }
      }
    }

    // Step 3: Start Figma
    console.log(chalk.blue('\nStep 3/3: ') + 'Starting Figma...');
    try {
      await quitFigma();
      startFigma();
      console.log(chalk.green('  ✓ Figma started'));

      // Wait for connection
      const spinner = ora('  Waiting for connection...').start();
      let connected = false;
      for (let i = 0; i < 10; i++) {
        await new Promise(r => setTimeout(r, 1000));
        connected = await FigmaClient.isConnected();
        if (connected) break;
      }

      if (connected) {
        spinner.succeed('Connected to Figma');
      } else {
        spinner.warn('Connection pending - open a file in Figma');
      }
    } catch (error) {
      console.log(chalk.yellow('  ! Could not start Figma automatically'));
      console.log(chalk.gray('    Start manually: ' + getManualStartCommand()));
    }

    // Done!
    console.log(chalk.green('\n  ✓ Setup complete!\n'));

    console.log(chalk.white('  Just ask Claude:\n'));
    console.log(chalk.white('    "Add shadcn colors to my project"'));
    console.log(chalk.white('    "Create a blue card with rounded corners"'));
    console.log(chalk.white('    "Show me what\'s on the canvas"'));
    console.log(chalk.white('    "Export this frame as PNG"'));
    console.log();
    console.log(chalk.gray('  Learn more: ') + chalk.cyan('https://intodesignsystems.com\n'));
  });

// ============ SETUP (alias for init) ============

program
  .command('setup')
  .description('Setup Figma for CLI access (alias for init)')
  .action(() => {
    // Redirect to init
    execSync('figma-ds-cli init', { stdio: 'inherit' });
  });

// ============ STATUS ============

program
  .command('status')
  .description('Check connection to Figma (CDP) AND the local daemon')
  .action(() => {
    // Check if first run
    const config = loadConfig();
    if (!config.patched && !isDaemonRunning()) {
      console.log(chalk.yellow('\n⚠ First time? Run the setup wizard:\n'));
      console.log(chalk.cyan('  figma-ds-cli init\n'));
      return;
    }
    figmaUse('status');
    // The CDP-side "Connected to Figma" line above only tells half the story.
    // Most CLI commands (render, set-batch, eval …) need the LOCAL daemon
    // running too. Surface its state right here so the user doesn't get a
    // misleading green check while every subsequent command fails with
    // "fetch failed".
    const daemonInfo = isDaemonRunning(true);
    if (daemonInfo && daemonInfo.running) {
      console.log(chalk.green('  ✓ Daemon running') + chalk.gray(` (port ${DAEMON_PORT})`));
      if (daemonInfo.pluginFile) {
        console.log(chalk.green('  ✓ FigCli connected') + chalk.gray(` in "${daemonInfo.pluginFile}"`));
      }
    } else if (daemonInfo && daemonInfo.authFailed) {
      console.log(chalk.yellow('  ⚠ Daemon running but token mismatch (auth failed).'));
      console.log(chalk.gray('    Restart with:  figma-cli daemon restart'));
    } else {
      console.log(chalk.yellow('  ⚠ Daemon NOT running'));
      console.log(chalk.gray('    Most commands (render, set-batch, eval) will fail with "fetch failed".'));
      console.log(chalk.gray('    Start it with:  figma-cli daemon start'));
    }
  });

// ============ UNPATCH ============

program
  .command('unpatch')
  .description('Restore Figma to original state (removes remote debugging patch)')
  .action(() => {
    const spinner = ora('Checking Figma patch status...').start();

    try {
      const patchStatus = isPatched();

      if (patchStatus === false) {
        spinner.succeed('Figma is already in original state (not patched)');
        return;
      }

      if (patchStatus === null) {
        spinner.warn('Cannot determine patch status. Figma version may be incompatible.');
        return;
      }

      spinner.text = 'Restoring Figma to original state...';
      unpatchFigma();

      // Update config
      const config = loadConfig();
      config.patched = false;
      saveConfig(config);

      spinner.succeed('Figma restored to original state');
      console.log(chalk.gray('  Remote debugging is now blocked by default.'));
      console.log(chalk.gray('  Run "node src/index.js connect" to re-enable it.'));
    } catch (err) {
      spinner.fail(`Failed to unpatch: ${err.message}`);
    }
  });

// ============ BROWSER MODE ============

// Browser Mode connect flow. Unlike Yolo Mode this never patches or launches
// Figma Desktop: it opens a Chromium browser with remote debugging and its own
// persistent profile (the Figma login survives closing the window), reopens
// the last used file, makes sure local fonts work, then starts the daemon.
async function connectBrowser(config) {
  console.log(chalk.hex('#4ECDC4')('  🌐 Browser Mode ') + chalk.gray('(Figma in Google Chrome, the Figma app is never modified)'));
  console.log(chalk.gray('  Needs Google Chrome (Edge, Brave or Chromium work too). Figma Desktop app instead: figma-cli connect --desktop\n'));

  const port = getCdpPort();
  const profileDir = join(CONFIG_DIR, 'chrome-profile');
  const firstRun = !hasProfile(profileDir);

  const spinner = ora(config.browserLastUrl ? 'Opening your last Figma file...' : 'Opening Figma in the browser...').start();
  let result = await ensureBrowserReady({
    port, profileDir, lastUrl: config.browserLastUrl, waitMs: 20000,
    onLaunch: (b) => { spinner.text = `Opening Figma in ${b.name}...`; },
  });

  if (result.noBrowser) {
    spinner.fail('Browser Mode needs Chrome, Edge, Brave or Chromium (Safari cannot be controlled)');
    console.log(chalk.white('\n  Either install Google Chrome: ') + chalk.cyan('https://www.google.com/chrome/'));
    console.log(chalk.white('  Or use the Figma Desktop app instead: ') + chalk.cyan('figma-cli connect --desktop') + '\n');
    return;
  }

  if (!result.ready) {
    // First run: sign in once (the profile keeps the login), then open a file.
    spinner.stopAndPersist({ symbol: chalk.yellow('→'), text: result.needsLogin || firstRun
      ? 'Sign in to Figma in the browser window that just opened (only needed once), then open a design file'
      : 'Open a design file in the browser window' });
    const wait = ora('Waiting for a Figma file...').start();
    result = await ensureBrowserReady({ port, profileDir, launch: false, waitMs: 300000 });
    if (!result.ready) {
      wait.warn('No Figma file open yet. Open one in the browser and run this again');
      return;
    }
    wait.succeed('Figma file open');
  } else {
    spinner.succeed('Figma file open');
  }

  config.browser = true;
  config.patched = false;
  config.browserLastUrl = cleanFileUrl(result.url) || config.browserLastUrl;
  saveConfig(config);

  // Local fonts: Figma's font agent. The desktop app ships it. Without it
  // install it once with Figma's own installer.
  const fontSpinner = ora('Checking local fonts...').start();
  const agent = await fontAgentStatus();
  if (agent.running) {
    fontSpinner.succeed('Local fonts available');
  } else if (!FONT_AGENT_INSTALLERS[process.platform]) {
    fontSpinner.warn('Figma does not support local fonts in the browser on this system. Google Fonts still work');
  } else {
    fontSpinner.text = 'Installing the Figma font installer for your local fonts...';
    try {
      const inst = await installFontAgent({ dir: join(CONFIG_DIR, 'tmp', 'font-agent') });
      if (inst.installed) {
        fontSpinner.succeed('Local fonts available (Figma font installer added)');
        try {
          const c = await FigmaClient.listPages();
          const tab = c.find(p => p.url === result.url);
          if (tab) {
            const ws = new (await import('ws')).default(tab.wsUrl);
            await new Promise((res) => { ws.on('open', () => { ws.send(JSON.stringify({ id: 1, method: 'Page.reload' })); setTimeout(() => { ws.close(); res(); }, 300); }); ws.on('error', res); });
            await ensureBrowserReady({ port, profileDir, launch: false, waitMs: 20000 });
          }
        } catch {}
      } else {
        fontSpinner.warn('Local fonts not available yet. Finish the Figma font installer, then reload the Figma tab');
      }
    } catch (e) {
      fontSpinner.warn('Could not install the Figma font installer: ' + e.message);
    }
  }

  const daemonSpinner = ora('Starting speed daemon...').start();
  try {
    startDaemon(true, 'cdp');
    await new Promise(r => setTimeout(r, 1500));
    if (isDaemonRunning()) {
      daemonSpinner.succeed('Speed daemon running');
      console.log(chalk.green('\n  ✓ Ready! Next time figma-cli opens this file in the browser by itself.\n'));
    } else {
      daemonSpinner.warn('Daemon failed to start, commands will be slower');
    }
  } catch (e) {
    daemonSpinner.warn('Daemon failed: ' + e.message);
  }
}

// ============ CONNECT ============

program
  .command('connect')
  .description('Connect to Figma (default: Browser Mode in Google Chrome)')
  .option('--browser', 'Browser Mode: Figma in Google Chrome, never modifies the Figma app (default)')
  .option('--desktop', 'Yolo Mode: the Figma Desktop app (patches it once)')
  .option('--yolo', 'Same as --desktop')
  .option('--safe', 'Safe Mode: plugin-based, no patching required')
  .action(async (options) => {
    // Fun welcome message
    console.log(chalk.hex('#FF6B35')('\n  ✨ Hey designer! ') + chalk.white("Don't be afraid of the terminal!"));
    console.log(chalk.hex('#4ECDC4')('  🎨 Happy vibe coding! ') + chalk.gray('— Sil · ') + chalk.hex('#FF6B35')('intodesignsystems.com\n'));

    const config = loadConfig();

    // A figma-cli update also updates the agent rules: refresh AGENTS.md /
    // .cursor rules in this project when they carry an older figma-cli block,
    // and write AGENTS.md into a project folder that has none yet.
    try {
      const { ensureRules } = await import('../lib/agent-rules.js');
      for (const r of ensureRules(process.cwd())) {
        const rel = r.path.replace(process.cwd() + '/', '');
        console.log(chalk.gray(r.status === 'written'
          ? '  ✓ wrote ' + rel + ' so Claude Code and Cursor know how to use figma-cli'
          : '  ✓ updated agent rules: ' + rel));
      }
    } catch {}

    const mode = pickConnectMode(options, config);

    // Browser Mode (default): CDP to Chrome, the Figma app is never modified.
    if (mode === 'browser') {
      await connectBrowser(config);
      return;
    }

    // Safe Mode: Plugin-based connection (no patching, no CDP)
    if (mode === 'safe') {
      console.log(chalk.hex('#4ECDC4')('  🔒 Safe Mode ') + chalk.gray('(plugin-based, no patching required)\n'));

      // Stop any existing daemon
      stopDaemon();

      // Start daemon in plugin mode
      const daemonSpinner = ora('Starting daemon in Safe Mode...').start();
      try {
        startDaemon(true, 'plugin');  // Force restart in plugin mode
        await new Promise(r => setTimeout(r, 1000));
        if (isDaemonRunning()) {
          daemonSpinner.succeed('Daemon running in Safe Mode');
        } else {
          daemonSpinner.fail('Daemon failed to start');
          return;
        }
      } catch (e) {
        daemonSpinner.fail('Daemon failed: ' + e.message);
        return;
      }

      // Show plugin setup instructions
      console.log(chalk.hex('#FF6B35')('\n  ┌─────────────────────────────────────────────────────┐'));
      console.log(chalk.hex('#FF6B35')('  │') + chalk.white.bold('  Setup the FigCli plugin                           ') + chalk.hex('#FF6B35')('│'));
      console.log(chalk.hex('#FF6B35')('  └─────────────────────────────────────────────────────┘\n'));

      console.log(chalk.white.bold('  ONE-TIME SETUP:\n'));
      console.log(chalk.cyan('  1. ') + chalk.white('Open Figma Desktop and any design file'));
      console.log(chalk.cyan('  2. ') + chalk.white('Go to ') + chalk.yellow('Plugins → Development → Import plugin from manifest'));
      console.log(chalk.cyan('  3. ') + chalk.white('Navigate to: ') + chalk.yellow(process.cwd() + '/plugin/manifest.json'));
      console.log(chalk.cyan('  4. ') + chalk.white('Click ') + chalk.yellow('Open') + chalk.white(' — plugin is now installed!\n'));

      console.log(chalk.white.bold('  EACH SESSION:\n'));
      console.log(chalk.cyan('  → ') + chalk.white('In Figma: ') + chalk.yellow('Plugins → Development → FigCli\n'));

      console.log(chalk.gray('  💡 Tip: Right-click plugin → "Add to toolbar" for one-click access\n'));

      // Wait for plugin connection. The daemon stays alive after we exit,
      // so the user can run commands the moment they actually launch the
      // plugin — but we still want to give them a confirmation when it
      // happens during onboarding. Bumped 30→90s after user feedback that
      // 30s wasn't enough time to find the plugin in Figma's menu.
      const pluginSpinner = ora('Waiting for plugin connection...').start();
      let pluginConnected = false;
      const PLUGIN_CONNECT_MAX_WAIT_S = 90;
      for (let i = 0; i < PLUGIN_CONNECT_MAX_WAIT_S; i++) {
        await new Promise(r => setTimeout(r, 1000));
        try {
          const pluginToken = getDaemonToken();
          const pluginHeader = pluginToken ? ` -H "X-Daemon-Token: ${pluginToken}"` : '';
          const healthRes = execSync(`curl -s${pluginHeader} http://127.0.0.1:${DAEMON_PORT}/health`, { encoding: 'utf8' });
          const health = JSON.parse(healthRes);
          if (health.plugin) {
            pluginSpinner.succeed('Plugin connected!');
            console.log(chalk.green('\n  ✓ Ready! Safe Mode active.\n'));
            pluginConnected = true;
            break;
          }
        } catch {}
        // Hint at the halfway mark so users know they can still finish setup.
        if (i === Math.floor(PLUGIN_CONNECT_MAX_WAIT_S / 2)) {
          pluginSpinner.text = `Waiting for plugin connection (${PLUGIN_CONNECT_MAX_WAIT_S - i}s left)…`;
        }
      }

      if (!pluginConnected) {
        pluginSpinner.warn('Plugin not detected yet — daemon is still listening.');
        console.log(chalk.gray('\n  The daemon stays running in the background.'));
        console.log(chalk.gray('  Open ') + chalk.yellow('Plugins → Development → FigCli') + chalk.gray(' in Figma whenever you\'re ready —'));
        console.log(chalk.gray('  the next CLI command will connect automatically.\n'));
      }
      return;
    }

    // Yolo Mode: the Figma Desktop app over CDP (--desktop, or remembered)
    console.log(chalk.hex('#FF6B35')('  🚀 Yolo Mode ') + chalk.gray('(Figma Desktop app, direct CDP connection)'));
    console.log(chalk.gray('  Figma in Google Chrome instead: figma-cli connect --browser\n'));
    if (config.browser) { config.browser = false; saveConfig(config); }

    // Patch Figma if needed. Verify against the actual app.asar, NOT the cached
    // config.patched flag: a Figma update replaces app.asar with a fresh (unpatched)
    // copy, so a stale cache would skip re-patching and the CDP port stays blocked.
    const patchStatus = isPatched();
    if (patchStatus !== true) {
      const patchSpinner = ora('Setting up Figma connection...').start();
      try {
        if (patchStatus === false) {
          patchFigma();
          patchSpinner.succeed('Figma configured');
        } else {
          patchSpinner.succeed('Figma ready');
        }
        config.patched = true;
        saveConfig(config);
      } catch (err) {
        patchSpinner.fail('Setup failed');

        // macOS 13+ needs "App Management" to modify another app's bundle
        if (process.platform === 'darwin') {
          console.log(chalk.hex('#FF6B35')('\n  ┌─────────────────────────────────────────────────────┐'));
          console.log(chalk.hex('#FF6B35')('  │') + chalk.white.bold('  One-time setup required                           ') + chalk.hex('#FF6B35')('│'));
          console.log(chalk.hex('#FF6B35')('  └─────────────────────────────────────────────────────┘\n'));

          console.log(chalk.white('  Your Terminal needs permission to configure Figma.\n'));

          console.log(chalk.cyan('  Step 1: ') + chalk.white('Open ') + chalk.yellow('System Settings'));
          console.log(chalk.cyan('  Step 2: ') + chalk.white('Go to ') + chalk.yellow('Privacy & Security → App Management'));
          console.log(chalk.cyan('  Step 3: ') + chalk.white('Enable your ') + chalk.yellow('Terminal') + chalk.white(' (or iTerm)'));
          console.log(chalk.cyan('  Step 4: ') + chalk.white('Quit the terminal completely ') + chalk.gray('(Cmd+Q)'));
          console.log(chalk.cyan('  Step 5: ') + chalk.white('Reopen it and try again\n'));

          console.log(chalk.gray('  (On macOS 13+ "App Management" is what allows patching another app; Full Disk Access alone is not enough.)\n'));
          console.log(chalk.gray('  Or use Safe Mode (no permission needed): ') + chalk.cyan('node src/index.js connect --safe\n'));
        } else {
          console.log(chalk.yellow('\n  Try running as administrator.\n'));
          console.log(chalk.gray('  Or use Safe Mode: ') + chalk.cyan('node src/index.js connect --safe\n'));
        }
        return;
      }
    }

    // Don't touch a Figma Desktop that is already debuggable (PR #40).
    // Quitting it costs the user their window arrangement and unsaved state.
    let version = null;
    try {
      const probe = await fetch(`http://127.0.0.1:${getCdpPort()}/json/version`, { signal: AbortSignal.timeout(2000) });
      if (probe.ok) version = await probe.json();
    } catch {}
    const action = resolveConnectAction({ cdp: cdpOwner(version), figmaRunning: isFigmaAppRunning() });

    if (action === 'port-busy') {
      // The Browser Mode Chrome holds the debug port. Figma Desktop cannot
      // bind it, and that Chrome is the user's, so we do not kill it.
      console.log(chalk.yellow(`\n  Port ${getCdpPort()} is used by the Browser Mode Chrome window.`));
      console.log(chalk.white('  Close that Chrome window, then run ') + chalk.cyan('figma-cli connect --desktop') + chalk.white(' again.'));
      console.log(chalk.gray('  Or keep working in Chrome: ') + chalk.cyan('figma-cli connect --browser\n'));
      return;
    }

    if (action === 'needs-quit') {
      // Figma is up but without the debug port. Only the user can quit it
      // safely, so ask rather than kill.
      console.log(chalk.yellow('\n  Figma is running, but the debug port is not open.'));
      console.log(chalk.white('  Quit Figma (Cmd+Q), then run ') + chalk.cyan('figma-cli connect --desktop') + chalk.white(' again.\n'));
      return;
    }

    // Stop any existing daemon
    stopDaemon();

    if (action === 'start-fresh') {
      console.log(chalk.blue('Starting Figma...'));
      try {
        await quitFigma();
      } catch (e) {
        console.log(chalk.red('✗ ' + e.message));
        process.exitCode = 1;
        return;
      }

      startFigma();
      console.log(chalk.green('✓ Figma started\n'));

      // Wait and check connection
      const spinner = ora('Waiting for connection...').start();
      let connected = false;
      for (let i = 0; i < 8; i++) {
        await new Promise(r => setTimeout(r, 1000));
        const result = figmaUse('status', { silent: true });
        if (result && result.includes('Connected')) {
          spinner.succeed('Connected to Figma');
          console.log(chalk.gray(result.trim()));
          connected = true;
          break;
        }
      }

      if (!connected) {
        spinner.warn('Open a file in Figma to connect');
        return;
      }
    } else {
      console.log(chalk.green('✓ Figma already running (left untouched)\n'));
    }

    // Start daemon for fast commands (force restart to get fresh connection)
    const daemonSpinner = ora('Starting speed daemon...').start();
    try {
      startDaemon(true, 'auto');  // Auto mode: uses plugin if connected, otherwise CDP
      await new Promise(r => setTimeout(r, 1500));
      if (isDaemonRunning()) {
        daemonSpinner.succeed('Speed daemon running (commands are now 10x faster)');
      } else {
        daemonSpinner.warn('Daemon failed to start, commands will be slower');
      }
    } catch (e) {
      daemonSpinner.warn('Daemon failed: ' + e.message);
    }
  });

