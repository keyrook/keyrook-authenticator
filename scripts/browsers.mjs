#!/usr/bin/env node
/**
 * Where the end-to-end suites' Chromium lives, and `npm run browsers`, which
 * puts it there.
 *
 * Inside the repository, not Playwright's default in the home directory
 * (~/Library/Caches/ms-playwright on a Mac). That folder is every project's on
 * the computer, and a Playwright install in any of them deletes the browsers
 * its own version does not use: on 2 December 2026 another repository's
 * install took this one's Chromium, and every e2e test failed to start.
 *
 * Every checkout shares the main checkout's `.tmp/ms-playwright`, worktrees
 * included, so a new worktree does not download it again. Set
 * PLAYWRIGHT_BROWSERS_PATH to use another folder.
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = resolve(import.meta.dirname, '..');
const require = createRequire(import.meta.url);

function mainCheckout() {
  const git = spawnSync('git', ['rev-parse', '--path-format=absolute', '--git-common-dir'], {
    cwd: ROOT,
    encoding: 'utf8',
  });
  // A source archive has no .git, and is its own only checkout.
  return git.status === 0 ? dirname(git.stdout.trim()) : ROOT;
}

export const BROWSERS_PATH = join(mainCheckout(), '.tmp', 'ms-playwright');

/** The folder this Playwright's Chromium is installed as, e.g. chromium-1243. */
function chromiumFolder() {
  const core = dirname(require.resolve('playwright-core/package.json'));
  const { browsers } = JSON.parse(readFileSync(join(core, 'browsers.json'), 'utf8'));
  return `chromium-${browsers.find((browser) => browser.name === 'chromium').revision}`;
}

/**
 * Points Playwright at BROWSERS_PATH, unless the person running it chose a
 * folder. Called from each playwright.config.ts: the workers that launch the
 * browser inherit it. Stops at once when the Chromium is not there, rather
 * than letting every test fail on it with advice that installs it in the home
 * directory.
 */
export function useRepositoryBrowsers() {
  if (process.env.PLAYWRIGHT_BROWSERS_PATH) return;
  process.env.PLAYWRIGHT_BROWSERS_PATH = BROWSERS_PATH;
  const folder = chromiumFolder();
  if (!existsSync(join(BROWSERS_PATH, folder))) {
    throw new Error(`Playwright's Chromium (${folder}) is not in ${BROWSERS_PATH}: run npm run browsers`);
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  // `chromium` is both the full build an extension needs and the headless
  // shell; further arguments, such as CI's --with-deps, are Playwright's.
  const cli = require.resolve('@playwright/test/cli');
  const run = spawnSync(process.execPath, [cli, 'install', 'chromium', ...process.argv.slice(2)], {
    stdio: 'inherit',
    env: { ...process.env, PLAYWRIGHT_BROWSERS_PATH: process.env.PLAYWRIGHT_BROWSERS_PATH || BROWSERS_PATH },
  });
  process.exit(run.status ?? 1);
}
