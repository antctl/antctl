// The credentials store (ADR-0012 §1–2, FR-07.01, FR-07.04; P08 point 0.6): values live only in
// the OS credential store or your environment, under the target name `antctl:<name>`, never in
// antctl's files. One interface over Windows Credential Manager (one Windows PowerShell call for
// any number of names, `Add-Type` over `CredReadW`/`CredWriteW`, values base64), a DPAPI-protected
// file per credential when `Add-Type` is blocked (Constrained Language Mode), macOS Keychain
// (`security`), Linux libsecret (`secret-tool`), and your environment variables, labelled as
// readable by any process of your user. No native module (NFR-11). On Windows the script is a
// fixed text passed as `-EncodedCommand`, and names and values go on stdin as base64, never on the
// command line; `secret-tool` and `security` take a credential's name as an argument (a name isn't
// a secret), and a value only on stdin.
import path from 'node:path';
import { AppError } from '../errors.js';
import { CREDENTIAL_TARGET_PREFIX, LOCAL_DATA_FOLDER, COMMAND } from '../name.js';
import { envValue } from '../proc/env.js';
import { resolveProgram } from '../proc/resolve.js';
import { runProgram, type RunResult } from '../proc/run.js';

/** How a value's bytes are text (ADR-0012 §1): Windows' own dialogs write UTF-16LE. */
export const ENCODINGS = ['utf8', 'utf16le'] as const;
export type Encoding = (typeof ENCODINGS)[number];

export const STORE_KINDS = ['windows', 'dpapi', 'macos', 'libsecret', 'environment'] as const;
export type StoreKind = (typeof STORE_KINDS)[number];

/** One credential asked for: its name, how its bytes are text, and the variable it's passed under. */
export interface CredentialRequest {
  name: string;
  encoding: Encoding;
  env: string;
}

/** Where a value came from: the store, or your environment (labelled, ADR-0012 §1). */
export interface CredentialValue {
  value: string;
  from: 'store' | 'environment';
}

export interface CredentialStore {
  readonly kind: StoreKind;
  /** What `doctor` and `credential set` call it. */
  readonly label: string;
  /** Every name's value in one call (on Windows, one PowerShell); names it doesn't hold are left out. */
  /**
   * With `strict`, a store that answers but can't be read (locked, refused) throws, where it says
   * so differently from a name it doesn't hold; without, that name is left out.
   */
  read(requests: readonly CredentialRequest[], strict?: boolean): Promise<Map<string, string>>;
  write(name: string, value: string, encoding: Encoding): Promise<void>;
  remove(name: string): Promise<void>;
}

/** A credential's name in the OS store. */
export function targetName(name: string): string {
  return `${CREDENTIAL_TARGET_PREFIX}${name}`;
}

/** `bytes` (base64) as text in `encoding`. */
export function decodeValue(base64: string, encoding: Encoding): string {
  return Buffer.from(base64, 'base64').toString(encoding);
}

/** `value` as `encoding`'s bytes, base64. */
export function encodeValue(value: string, encoding: Encoding): string {
  return Buffer.from(value, encoding).toString('base64');
}

const CALL_TIMEOUT_MS = 60_000;

/** Why a store call failed, with what it printed. */
function failed(what: string, result: RunResult): AppError {
  const why = result.error ?? (result.timedOut ? 'it took too long' : result.stderr.trim());
  return new AppError(`${what} failed: ${why || `exit code ${String(result.code)}`}`);
}

/** Windows PowerShell 5.1, always installed (ADR-0012 §1). */
function powershell(env: NodeJS.ProcessEnv): string {
  const root = envValue(env, 'SystemRoot') ?? envValue(env, 'windir') ?? 'C:\\Windows';
  return path.join(root, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

/** The environment a store's helper runs in: yours, as the harness's own call. */
function helperEnv(env: NodeJS.ProcessEnv): Record<string, string> {
  return Object.fromEntries(
    Object.entries(env).filter((entry): entry is [string, string] => entry[1] !== undefined),
  );
}

/**
 * Runs `script` (a fixed text, as `-EncodedCommand`) with `input` as JSON on stdin, and parses the
 * JSON it prints.
 */
export async function runPowerShell(
  script: string,
  input: unknown,
  env: NodeJS.ProcessEnv,
): Promise<Record<string, unknown>> {
  const result = await runProgram({
    program: powershell(env),
    args: [
      '-NoProfile',
      '-NonInteractive',
      '-ExecutionPolicy',
      'Bypass',
      '-EncodedCommand',
      Buffer.from(script, 'utf16le').toString('base64'),
    ],
    env: helperEnv(env),
    cwd: envValue(env, 'TEMP') ?? process.cwd(),
    stdin: JSON.stringify(input),
    timeoutMs: CALL_TIMEOUT_MS,
  });
  if (result.code !== 0 || result.timedOut || result.error) {
    throw failed('the credential store (Windows PowerShell)', result);
  }
  try {
    return JSON.parse(result.stdout.trim() || '{}') as Record<string, unknown>;
  } catch {
    throw new AppError(`the credential store's answer wasn't JSON: ${result.stdout.slice(0, 200)}`);
  }
}

/** The script reading stdin's JSON; every value in and out is base64, so no code page mangles it. */
const READ_INPUT =
  '$ErrorActionPreference = "Stop"\n$in = [Console]::In.ReadToEnd() | ConvertFrom-Json\n';

/** Windows Credential Manager through `Add-Type` and the Win32 credential calls (ADR-0012 §1). */
export const WINDOWS_SCRIPT = `${READ_INPUT}Add-Type -TypeDefinition @"
using System;
using System.Runtime.InteropServices;
public static class StoreHelper {
  [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
  public struct CREDENTIAL {
    public int Flags; public int Type; public string TargetName; public string Comment;
    public System.Runtime.InteropServices.ComTypes.FILETIME LastWritten;
    public int CredentialBlobSize; public IntPtr CredentialBlob; public int Persist;
    public int AttributeCount; public IntPtr Attributes; public string TargetAlias; public string UserName;
  }
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CredReadW(string target, int type, int flags, out IntPtr credential);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CredWriteW(ref CREDENTIAL credential, int flags);
  [DllImport("advapi32.dll", CharSet = CharSet.Unicode, SetLastError = true)]
  static extern bool CredDeleteW(string target, int type, int flags);
  [DllImport("advapi32.dll")]
  static extern void CredFree(IntPtr credential);
  public static string Read(string target, bool strict) {
    IntPtr found;
    if (!CredReadW(target, 1, 0, out found)) {
      // 1168: there's no such credential. Anything else means it couldn't be read.
      int error = Marshal.GetLastWin32Error();
      if (strict && error != 1168) throw new System.ComponentModel.Win32Exception(error);
      return null;
    }
    try {
      CREDENTIAL c = (CREDENTIAL)Marshal.PtrToStructure(found, typeof(CREDENTIAL));
      byte[] bytes = new byte[c.CredentialBlobSize];
      if (c.CredentialBlobSize > 0) Marshal.Copy(c.CredentialBlob, bytes, 0, c.CredentialBlobSize);
      return Convert.ToBase64String(bytes);
    } finally { CredFree(found); }
  }
  public static void Write(string target, string user, string base64) {
    byte[] bytes = Convert.FromBase64String(base64);
    CREDENTIAL c = new CREDENTIAL();
    c.Type = 1; c.TargetName = target; c.UserName = user; c.Persist = 2;
    c.CredentialBlobSize = bytes.Length;
    c.CredentialBlob = Marshal.AllocHGlobal(Math.Max(bytes.Length, 1));
    try {
      Marshal.Copy(bytes, 0, c.CredentialBlob, bytes.Length);
      if (!CredWriteW(ref c, 0)) throw new System.ComponentModel.Win32Exception(Marshal.GetLastWin32Error());
    } finally { Marshal.FreeHGlobal(c.CredentialBlob); }
  }
  public static bool Delete(string target) { return CredDeleteW(target, 1, 0); }
}
"@
$out = @{}
switch ($in.op) {
  "read" {
    try { foreach ($t in $in.targets) { $v = [StoreHelper]::Read($t, [bool]$in.strict); if ($v -ne $null) { $out[$t] = $v } } }
    catch { $out = @{ "!error" = $_.Exception.GetBaseException().Message } }
  }
  "write" { [StoreHelper]::Write($in.target, $env:USERNAME, $in.value); $out["ok"] = $true }
  "delete" { $out["ok"] = [StoreHelper]::Delete($in.target) }
}
[Console]::Out.Write((ConvertTo-Json -Compress $out))
`;

/** Windows Credential Manager (ADR-0012 §1): one PowerShell call for any number of names. */
export class WindowsStore implements CredentialStore {
  readonly kind = 'windows';
  readonly label = 'Windows Credential Manager';
  constructor(private readonly env: NodeJS.ProcessEnv) {}

  async read(
    requests: readonly CredentialRequest[],
    strict?: boolean,
  ): Promise<Map<string, string>> {
    const values = new Map<string, string>();
    if (requests.length === 0) return values;
    const out = await runPowerShell(
      WINDOWS_SCRIPT,
      { op: 'read', targets: requests.map((request) => targetName(request.name)), strict },
      this.env,
    );
    // A target's name starts with the product's, so no value is under this.
    if (typeof out['!error'] === 'string') {
      throw new AppError(`Windows Credential Manager couldn't be read: ${out['!error']}`);
    }
    for (const request of requests) {
      const found = out[targetName(request.name)];
      if (typeof found === 'string') values.set(request.name, decodeValue(found, request.encoding));
    }
    return values;
  }

  async write(name: string, value: string, encoding: Encoding): Promise<void> {
    const out = await runPowerShell(
      WINDOWS_SCRIPT,
      { op: 'write', target: targetName(name), value: encodeValue(value, encoding) },
      this.env,
    );
    if (out.ok !== true) throw new AppError(`Windows Credential Manager didn't store ${name}`);
  }

  async remove(name: string): Promise<void> {
    await runPowerShell(WINDOWS_SCRIPT, { op: 'delete', target: targetName(name) }, this.env);
  }
}

/** A DPAPI-protected file per credential, when `Add-Type` is blocked (ADR-0012 §1). */
export const DPAPI_SCRIPT = `${READ_INPUT}$out = @{}
switch ($in.op) {
  "read" {
    foreach ($n in $in.names) {
      $file = Join-Path $in.dir ($n + ".xml")
      if (Test-Path -LiteralPath $file) {
        $secure = Import-Clixml -LiteralPath $file
        $plain = (New-Object System.Management.Automation.PSCredential ("x", $secure)).GetNetworkCredential().Password
        $out[$n] = [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($plain))
      }
    }
  }
  "write" {
    New-Item -ItemType Directory -Force -Path $in.dir | Out-Null
    $plain = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String($in.value))
    ConvertTo-SecureString -String $plain -AsPlainText -Force | Export-Clixml -LiteralPath (Join-Path $in.dir ($in.name + ".xml"))
    $out["ok"] = $true
  }
  "delete" {
    $file = Join-Path $in.dir ($in.name + ".xml")
    if (Test-Path -LiteralPath $file) { Remove-Item -LiteralPath $file -Force }
    $out["ok"] = $true
  }
}
[Console]::Out.Write((ConvertTo-Json -Compress $out))
`;

/** The DPAPI store's folder: outside your colony, in your local app data. */
export function dpapiFolder(env: NodeJS.ProcessEnv): string {
  const local =
    envValue(env, 'LOCALAPPDATA') ??
    path.join(envValue(env, 'USERPROFILE') ?? '.', 'AppData', 'Local');
  return path.join(local, LOCAL_DATA_FOLDER, 'credentials');
}

/** A DPAPI-protected file per credential (`Export-Clixml` of a SecureString), one call per read. */
export class DpapiStore implements CredentialStore {
  readonly kind = 'dpapi';
  readonly label: string;
  constructor(private readonly env: NodeJS.ProcessEnv) {
    this.label = `DPAPI-protected files in ${dpapiFolder(env)}`;
  }

  async read(requests: readonly CredentialRequest[]): Promise<Map<string, string>> {
    const values = new Map<string, string>();
    if (requests.length === 0) return values;
    const out = await runPowerShell(
      DPAPI_SCRIPT,
      { op: 'read', dir: dpapiFolder(this.env), names: requests.map((request) => request.name) },
      this.env,
    );
    for (const request of requests) {
      const found = out[request.name];
      // The file holds text, not bytes: its encoding doesn't apply.
      if (typeof found === 'string') values.set(request.name, decodeValue(found, 'utf8'));
    }
    return values;
  }

  async write(name: string, value: string): Promise<void> {
    await runPowerShell(
      DPAPI_SCRIPT,
      { op: 'write', dir: dpapiFolder(this.env), name, value: encodeValue(value, 'utf8') },
      this.env,
    );
  }

  async remove(name: string): Promise<void> {
    await runPowerShell(DPAPI_SCRIPT, { op: 'delete', dir: dpapiFolder(this.env), name }, this.env);
  }
}

/** A program found on your PATH, or why not. */
function program(command: string, env: NodeJS.ProcessEnv): string {
  const found = resolveProgram({ command }, env);
  if (!found) throw new AppError(`${command} isn't found on the PATH`);
  return found.program;
}

/** One call of a store's program; its stdout. */
async function call(
  command: string,
  args: readonly string[],
  env: NodeJS.ProcessEnv,
  stdin?: string,
): Promise<RunResult> {
  return runProgram({
    program: program(command, env),
    args,
    env: helperEnv(env),
    cwd: process.cwd(),
    ...(stdin === undefined ? {} : { stdin }),
    timeoutMs: CALL_TIMEOUT_MS,
  });
}

/** A value quoted for `security -i`'s own parser. */
const quoted = (text: string): string => `"${text.replace(/["\\]/g, (c) => `\\${c}`)}"`;

/**
 * macOS Keychain through `security` (ADR-0012 §1). It can show an access dialog, so `doctor` reads
 * each name once while you're there. A value is written through `security -i` on stdin.
 */
export class MacStore implements CredentialStore {
  readonly kind = 'macos';
  readonly label = 'the macOS Keychain';
  constructor(private readonly env: NodeJS.ProcessEnv) {}

  async read(
    requests: readonly CredentialRequest[],
    strict?: boolean,
  ): Promise<Map<string, string>> {
    const values = new Map<string, string>();
    for (const request of requests) {
      const result = await call(
        'security',
        ['find-generic-password', '-s', targetName(request.name), '-a', COMMAND, '-w'],
        this.env,
      );
      if (result.code === 0) values.set(request.name, result.stdout.replace(/\n$/, ''));
      // 44: the Keychain has no such item.
      else if (strict && result.code !== 44) throw failed('the macOS Keychain', result);
    }
    return values;
  }

  async write(name: string, value: string): Promise<void> {
    const line = `add-generic-password -U -s ${quoted(targetName(name))} -a ${COMMAND} -w ${quoted(value)}\n`;
    const result = await call('security', ['-i'], this.env, line);
    if (result.code !== 0) throw failed('the macOS Keychain', result);
  }

  async remove(name: string): Promise<void> {
    await call(
      'security',
      ['delete-generic-password', '-s', targetName(name), '-a', COMMAND],
      this.env,
    );
  }
}

/** Linux libsecret through `secret-tool` (ADR-0012 §1); a value goes on stdin. */
export class LibsecretStore implements CredentialStore {
  readonly kind = 'libsecret';
  readonly label = 'libsecret (the Secret Service)';
  constructor(private readonly env: NodeJS.ProcessEnv) {}

  async read(
    requests: readonly CredentialRequest[],
    strict?: boolean,
  ): Promise<Map<string, string>> {
    const values = new Map<string, string>();
    for (const request of requests) {
      const result = await call(
        'secret-tool',
        ['lookup', 'service', targetName(request.name)],
        this.env,
      );
      if (result.code === 0) values.set(request.name, result.stdout);
      // A name it doesn't hold ends non-zero with nothing said.
      else if (strict && (result.code === null || result.stderr.trim() !== '')) {
        throw failed('libsecret', result);
      }
    }
    return values;
  }

  async write(name: string, value: string): Promise<void> {
    const result = await call(
      'secret-tool',
      ['store', `--label=${targetName(name)}`, 'service', targetName(name)],
      this.env,
      value,
    );
    if (result.code !== 0) throw failed('libsecret', result);
  }

  async remove(name: string): Promise<void> {
    await call('secret-tool', ['clear', 'service', targetName(name)], this.env);
  }
}

/**
 * Your environment variables only (ADR-0012 §1): read under each credential's variable, readable
 * by any process of your user. It stores nothing.
 */
export class EnvironmentStore implements CredentialStore {
  readonly kind = 'environment';
  readonly label = 'your environment variables (readable by any process of your user)';
  constructor(private readonly env: NodeJS.ProcessEnv) {}

  async read(requests: readonly CredentialRequest[]): Promise<Map<string, string>> {
    const values = new Map<string, string>();
    for (const request of requests) {
      const value = envValue(this.env, request.env);
      if (value !== undefined && value !== '') values.set(request.name, value);
    }
    return values;
  }

  write(name: string): Promise<void> {
    return Promise.reject(
      new AppError(`there's no credential store on this machine to keep ${name} in`, {
        fix: `set its variable in your environment instead; \`${COMMAND} doctor\` says why there's no store`,
      }),
    );
  }

  async remove(): Promise<void> {
    // Nothing is stored.
  }
}

/** What the Windows probe finds: PowerShell's language mode and execution-policy overrides. */
export interface WindowsProbe {
  languageMode: string;
  /** Execution policies set by group policy (`MachinePolicy`, `UserPolicy`), if any. */
  policies: Record<string, string>;
}

const PROBE_SCRIPT = `$out = @{ languageMode = [string]$ExecutionContext.SessionState.LanguageMode; policies = @{} }
foreach ($p in Get-ExecutionPolicy -List) {
  if (($p.Scope -eq "MachinePolicy" -or $p.Scope -eq "UserPolicy") -and [string]$p.ExecutionPolicy -ne "Undefined") {
    $out.policies[[string]$p.Scope] = [string]$p.ExecutionPolicy
  }
}
[Console]::Out.Write((ConvertTo-Json -Compress $out))
`;

/** PowerShell's language mode and policy overrides on this machine (ADR-0012 §1, for doctor). */
export async function probeWindows(env: NodeJS.ProcessEnv): Promise<WindowsProbe> {
  const out = await runPowerShell(PROBE_SCRIPT, {}, env);
  return {
    languageMode: String(out.languageMode ?? 'unknown'),
    policies: (out.policies ?? {}) as Record<string, string>,
  };
}

/** Why Linux's libsecret can't be used here, or undefined. */
export function libsecretProblem(env: NodeJS.ProcessEnv): string | undefined {
  if (!resolveProgram({ command: 'secret-tool' }, env)) return "secret-tool isn't installed";
  if (!envValue(env, 'DBUS_SESSION_BUS_ADDRESS')) return 'there is no D-Bus session';
  return undefined;
}

/**
 * The store this machine uses (ADR-0012 §1): Windows Credential Manager, or the DPAPI files when
 * PowerShell runs in Constrained Language Mode; the Keychain on macOS; libsecret on Linux with a
 * D-Bus session; your environment otherwise.
 */
export async function openCredentialStore(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform = process.platform,
): Promise<CredentialStore> {
  switch (platform) {
    case 'win32': {
      const probe = await probeWindows(env);
      return probe.languageMode === 'FullLanguage' ? new WindowsStore(env) : new DpapiStore(env);
    }
    case 'darwin':
      return new MacStore(env);
    case 'linux':
      return libsecretProblem(env) === undefined
        ? new LibsecretStore(env)
        : new EnvironmentStore(env);
    default:
      return new EnvironmentStore(env);
  }
}

/**
 * Every request's value: from the store, in one call, else from your environment under its
 * variable (ADR-0012 §1), labelled.
 */
export async function readCredentials(
  store: CredentialStore,
  requests: readonly CredentialRequest[],
  env: NodeJS.ProcessEnv,
  strict?: boolean,
): Promise<Map<string, CredentialValue>> {
  const values = new Map<string, CredentialValue>();
  const stored = await store.read(requests, strict);
  for (const request of requests) {
    const value = stored.get(request.name);
    if (value !== undefined && store.kind !== 'environment') {
      values.set(request.name, { value, from: 'store' });
      continue;
    }
    const fromEnv = value ?? envValue(env, request.env);
    if (fromEnv !== undefined && fromEnv !== '') {
      values.set(request.name, { value: fromEnv, from: 'environment' });
    }
  }
  return values;
}
