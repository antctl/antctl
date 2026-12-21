// Doctor's runtime section (FR-15.12, FR-15.13; P07 point 0.12): which runtime `auto` (or the
// setting) picks now and why; Herdr's version and whether its core runs and speaks antctl's
// protocol generation. A forced terminal manager that isn't running is a problem with its fix.
// It never starts a core, and changes nothing.
import { SETTINGS_FILE } from '../name.js';
import { HerdrClient, HerdrError } from '../runtime/herdr/client.js';
import { detectHerdr, type HerdrFound } from '../runtime/herdr/detect.js';
import type { RuntimeSetting } from '../runtime/names.js';
import { chooseRuntime } from '../runtime/select.js';
import type { Finding } from './doctor.js';

export interface RuntimeCheckDeps {
  /** Finds Herdr; the real `detectHerdr` by default. */
  detect?: (env: NodeJS.ProcessEnv) => Promise<HerdrFound>;
}

/** The runtime section's findings for `setting`, from what `env`'s PATH holds. */
export async function checkRuntime(
  setting: RuntimeSetting,
  env: NodeJS.ProcessEnv,
  deps: RuntimeCheckDeps = {},
): Promise<Finding[]> {
  let found: HerdrFound | undefined;
  const find = async (): Promise<HerdrFound> => {
    found ??= await (deps.detect ?? detectHerdr)(env);
    return found;
  };
  const choice = await chooseRuntime(setting, find);
  const findings: Finding[] = [];
  if (choice.name === null) {
    const installed = (await find()).installed;
    findings.push({
      check: 'runtime',
      level: 'problem',
      message: `runtime: no run can start: ${choice.why}`,
      fix: installed
        ? `open Herdr, or set runtime to "auto" in ${SETTINGS_FILE}`
        : `install Herdr, or set runtime to "auto" in ${SETTINGS_FILE}`,
    });
  } else {
    findings.push({
      check: 'runtime',
      level: 'ok',
      message: `runtime: ${setting}; runs start ${choice.name === 'native' ? 'natively' : `in ${choice.name}`} now (${choice.why})`,
    });
  }
  if (setting === 'native' && found === undefined) return findings;
  const herdr = await find();
  if (!herdr.installed) return findings;
  const version = herdr.version ? ` ${herdr.version}` : '';
  if (!herdr.core.running) {
    if (choice.name !== null) {
      findings.push({
        check: 'runtime',
        level: 'ok',
        message: `Herdr: hc${version} is installed; its core isn't running`,
      });
    }
    return findings;
  }
  // The core runs: it must speak the protocol generation antctl does.
  const client = new HerdrClient({ program: herdr.program, env });
  try {
    await client.hello();
    findings.push({
      check: 'runtime',
      level: 'ok',
      message: `Herdr: hc${version}; its core (${herdr.core.version}) runs and answers`,
    });
  } catch (error) {
    const unsupported = error instanceof HerdrError && error.kind === 'unsupported_generation';
    findings.push({
      check: 'runtime',
      level: unsupported ? 'problem' : 'warning',
      message: `Herdr: hc${version}; its core runs but ${unsupported ? '' : "doesn't answer: "}${error instanceof Error ? error.message : String(error)}`,
      fix:
        error instanceof HerdrError && error.fix
          ? error.fix
          : `check Herdr, or set runtime to "native" in ${SETTINGS_FILE}`,
    });
  } finally {
    await client.close();
  }
  return findings;
}
