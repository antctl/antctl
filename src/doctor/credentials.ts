// Doctor's credentials section (FR-15.12, FR-07.13, ADR-0012 §1; P08 point 0.6): which store this
// machine uses and why; on Windows, Constrained Language Mode (which blocks `Add-Type`, so the
// DPAPI files are used) and execution policies a group policy sets; on Linux, a missing D-Bus
// session or `secret-tool`; on macOS, each known name read once while you're there, so the
// Keychain's access dialog comes now and not in a headless daemon; and the plain statement that
// agents run as your user. It reads no value anywhere else, and changes nothing.
import { reachDetails } from '../agents/reach.js';
import { COMMAND, PRODUCT_NAME } from '../name.js';
import {
  dpapiFolder,
  libsecretProblem,
  probeWindows,
  type CredentialRequest,
  type CredentialStore,
  type WindowsProbe,
} from '../credentials/store.js';
import type { Finding } from './doctor.js';

export interface CredentialCheckDeps {
  platform?: NodeJS.Platform;
  /** PowerShell's language mode and policy overrides; the real probe by default. */
  probe?: (env: NodeJS.ProcessEnv) => Promise<WindowsProbe>;
  /** macOS only: the store, and the names to read once. */
  store?: () => Promise<CredentialStore>;
  known?: () => Promise<CredentialRequest[]>;
}

/** What agents can reach no matter what (FR-07.13). */
export const OWN_USER = `agents run as your OS user: logins in your account outside ${PRODUCT_NAME} (e.g. your host's command-line login, SSH keys) are open to them, and any agent can read the credentials store directly`;

export async function checkCredentials(
  env: NodeJS.ProcessEnv,
  deps: CredentialCheckDeps = {},
): Promise<Finding[]> {
  const findings: Finding[] = [];
  const platform = deps.platform ?? process.platform;
  const add = (level: Finding['level'], message: string, fix?: string): void => {
    findings.push({ check: 'credentials', level, message, ...(fix ? { fix } : {}) });
  };
  switch (platform) {
    case 'win32': {
      let probe: WindowsProbe;
      try {
        probe = await (deps.probe ?? probeWindows)(env);
      } catch (error) {
        add(
          'problem',
          `credentials: Windows PowerShell can't run, so no credential can be read: ${(error as Error).message}`,
          'Windows PowerShell 5.1 comes with Windows; check that it starts',
        );
        break;
      }
      if (probe.languageMode === 'FullLanguage') {
        add('ok', 'credentials: kept in Windows Credential Manager');
      } else {
        add(
          'warning',
          `credentials: PowerShell runs in ${probe.languageMode}, which blocks Add-Type, so they're kept in DPAPI-protected files in ${dpapiFolder(env)}`,
          'nothing to do; with Full Language mode they go to Windows Credential Manager',
        );
      }
      const policies = Object.entries(probe.policies);
      if (policies.length > 0) {
        add(
          'warning',
          `credentials: a group policy sets PowerShell's execution policy (${policies.map(([scope, policy]) => `${scope} ${policy}`).join(', ')}), which can stop the store's helper`,
          `if \`${COMMAND} credential set\` fails, ask whoever manages this PC`,
        );
      }
      break;
    }
    case 'darwin': {
      add('ok', 'credentials: kept in the macOS Keychain');
      // Each name once, while you're here to answer the Keychain's dialog (ADR-0012 §1).
      if (deps.store && deps.known) {
        const store = await deps.store();
        for (const request of await deps.known()) {
          const found = await store.read([request]).catch(() => new Map<string, string>());
          if (!found.has(request.name)) {
            add(
              'warning',
              `credentials: ${request.name} isn't in the Keychain, or access to it was denied`,
              `run \`${COMMAND} credential set ${request.name}\`, or allow access when asked`,
            );
          }
        }
      }
      break;
    }
    case 'linux': {
      const problem = libsecretProblem(env);
      if (problem === undefined) {
        add('ok', 'credentials: kept in libsecret (the Secret Service)');
      } else {
        add(
          'warning',
          `credentials: libsecret can't be used (${problem}), so they're read from your environment variables`,
          'install secret-tool and run in a desktop session with an unlocked keyring, or set each credential’s variable',
        );
      }
      break;
    }
    default:
      add(
        'warning',
        "credentials: there's no credential store on this OS; they're read from your environment variables",
      );
  }
  add('note', OWN_USER);
  add('note', reachDetails());
  return findings;
}
