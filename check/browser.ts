// Starting a browser, and saying exactly what to run when there isn't one.
import { createRequire } from "node:module";
import { chromium, firefox, webkit, type Browser, type BrowserType } from "playwright-core";
import type { Engine } from "./args.js";

const TYPES: Record<Engine, BrowserType> = { chromium, webkit, firefox };
const NAMES: Record<Engine, string> = { chromium: "Chromium", webkit: "WebKit", firefox: "Firefox" };

export class BrowserMissing extends Error {
  constructor(readonly engine: Engine, readonly fix: string) {
    super(`${NAMES[engine]} is not installed`);
  }
}

/** The version of playwright-core that is actually running: a browser build is tied to it, so the fix names it. */
export function playwrightVersion(): string {
  try {
    return (createRequire(import.meta.url)("playwright-core/package.json") as { version: string }).version;
  } catch {
    return "latest";
  }
}

export const installCommand = (engine: Engine): string => `npx playwright-core@${playwrightVersion()} install ${engine}`;

const isMissing = (e: unknown): boolean => /Executable doesn't exist|browserType\.launch: .*(not found|install)|Please run the following command/i.test(String((e as Error)?.message ?? e));

export interface Launched {
  browser: Browser;
  /** "Chromium 148.0.7778.5", or "Google Chrome 148.0.7778.5 (installed on this machine)". */
  name: string;
}

/**
 * Chromium falls back to a Chrome or Edge already on the machine, so a first run needs no download. A person
 * driving a passkey wallet (`manual`) gets the real Chrome first, and with the keychain Playwright normally
 * replaces by a mock: Touch ID passkeys do not exist behind the mock.
 */
export async function launch(engine: Engine, o: { headed: boolean; manual?: boolean }): Promise<Launched> {
  const type = TYPES[engine];
  const base = { headless: !o.headed };
  const attempts: { label: string; options: Parameters<BrowserType["launch"]>[0] }[] = [];
  if (engine === "chromium" && o.manual) attempts.push({ label: "Google Chrome", options: { ...base, channel: "chrome", ignoreDefaultArgs: ["--use-mock-keychain"] } });
  attempts.push({ label: NAMES[engine], options: base });
  if (engine === "chromium") {
    if (!o.manual) attempts.push({ label: "Google Chrome", options: { ...base, channel: "chrome" } });
    attempts.push({ label: "Microsoft Edge", options: { ...base, channel: "msedge" } });
  }
  let lastError: unknown;
  for (const a of attempts) {
    try {
      const browser = await type.launch(a.options);
      const system = a.label !== NAMES[engine];
      return { browser, name: `${a.label} ${browser.version()}${system ? " (installed on this machine)" : ""}` };
    } catch (e) {
      lastError = e;
      if (!isMissing(e)) throw e;
    }
  }
  void lastError;
  throw new BrowserMissing(engine, installCommand(engine));
}
