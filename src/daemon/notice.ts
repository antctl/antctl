// The desktop notice for a question that waits for you when no session is open to take it (P38
// point 4): one per question, "<agent> has a question and no session is open. Open a session in
// <folder> to answer it." The daemon looks each cycle; a question is told once (a bookkeeping
// cursor), and only while its project has no open session. P42 point 4 adds the other case: a
// question whose session is open but hasn't been told it (typed into its terminal) within a minute
// is told to you once, naming the session (`answer in 'Antctl flows overview'`, P46 point 3), so it
// is never left waiting unseen (FR-17.21).
//
// How it is shown: Herdr offers no notification of its own (its API's `notify` only types notes
// into a parent terminal), so inside Herdr and out, the system's own is used, through a detached
// process that never blocks the daemon: Windows, a toast through PowerShell (no module needed);
// macOS, `osascript`; Linux, `notify-send` when it's installed.
import { spawn } from 'node:child_process';
import { agentName } from '../tree/build.js';
import type { Ledger } from '../ledger/ledger.js';
import { ENV_PREFIX, PRODUCT_NAME } from '../name.js';
import { systemProgram } from '../proc/system-program.js';
import { sessionName } from '../sessions/names.js';
import { routedQuestions } from '../sessions/route.js';

/** How long an open session may go untold before it is told to you (P42 point 4). */
export const UNTOLD_NOTICE_MS = 60_000;

/** The cursor that records an untold question's notice, per session. */
const untoldKey = (request: string, session: string): string =>
  `question-untold:${request}:${session}`;

/** The cursor that records a question was told. */
const toldKey = (request: string): string => `question-notice:${request}`;

/** One notice as shown: a title and a line. */
export interface Notice {
  title: string;
  text: string;
}

const TITLE_ENV = `${ENV_PREFIX}NOTICE_TITLE`;
const TEXT_ENV = `${ENV_PREFIX}NOTICE_TEXT`;

/** The PowerShell that shows a toast; its words come in the environment, never in the script. */
const WINDOWS_TOAST = [
  "$app = '{1AC14E77-02E7-4E5D-B744-2EB1AE5198B7}\\WindowsPowerShell\\v1.0\\powershell.exe'",
  '[Windows.UI.Notifications.ToastNotificationManager, Windows.UI.Notifications, ContentType = WindowsRuntime] | Out-Null',
  '$xml = [Windows.UI.Notifications.ToastNotificationManager]::GetTemplateContent([Windows.UI.Notifications.ToastTemplateType]::ToastText02)',
  '$nodes = $xml.GetElementsByTagName("text")',
  `$nodes.Item(0).AppendChild($xml.CreateTextNode($env:${TITLE_ENV})) | Out-Null`,
  `$nodes.Item(1).AppendChild($xml.CreateTextNode($env:${TEXT_ENV})) | Out-Null`,
  '$toast = [Windows.UI.Notifications.ToastNotification]::new($xml)',
  '[Windows.UI.Notifications.ToastNotificationManager]::CreateToastNotifier($app).Show($toast)',
].join('; ');

/** Shows `notice` with the system's own notifier, detached; false when none is known here. */
export function showNotice(notice: Notice, platform: NodeJS.Platform = process.platform): boolean {
  const env = {
    ...process.env,
    [TITLE_ENV]: notice.title,
    [TEXT_ENV]: notice.text,
  };
  let program: string;
  let args: string[];
  if (platform === 'win32') {
    program = 'powershell.exe';
    args = ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', WINDOWS_TOAST];
  } else if (platform === 'darwin') {
    program = 'osascript';
    args = [
      '-e',
      `display notification (system attribute "${TEXT_ENV}") with title (system attribute "${TITLE_ENV}")`,
    ];
  } else {
    program = 'notify-send';
    args = [notice.title, notice.text];
  }
  try {
    const child = spawn(systemProgram(program), args, {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env,
    });
    // A program that isn't there is no notice, not a crash.
    child.on('error', () => undefined);
    child.unref();
    return true;
  } catch {
    return false;
  }
}

/**
 * Tells each question waiting for you once when no session of its project is open to take it, and
 * names the session a question went to when that session wasn't told within a minute (P46 point 3).
 * It also keeps each question's routing (a question whose session closed is pinned to the project's
 * open session last active). Returns the notices sent. A question whose folder isn't known is left
 * alone.
 */
export async function noticeQuestions(
  ledger: Ledger,
  options: {
    send?: (notice: Notice) => boolean;
    /** `deliver_questions`: with it off, an open session isn't expected to be told. */
    deliver?: boolean;
    now?: number;
  } = {},
): Promise<Notice[]> {
  const send = options.send ?? showNotice;
  const now = options.now ?? Date.now();
  const sent: Notice[] = [];
  const told = await ledger.cursorsWithPrefix('question-notice:');
  const untold = await ledger.cursorsWithPrefix('question-untold:');
  for (const { request, folder, to } of await routedQuestions(ledger, { pin: true })) {
    if (folder === undefined) continue;
    if (to === undefined) {
      if (request.task === null || told.has(toldKey(request.id))) continue;
      const task = await ledger.task(request.task);
      if (!task) continue;
      const run = (await ledger.runs(task.id)).at(-1);
      const notice: Notice = {
        title: PRODUCT_NAME,
        text: `${agentName(task, run)} has a question and no session is open. Open a session in ${folder} to answer it.`,
      };
      if (!send(notice)) continue;
      await ledger.setCursor(toldKey(request.id), new Date().toISOString());
      sent.push(notice);
      continue;
    }
    // An open session that wasn't told within a minute (P42 point 4, FR-17.21).
    if (options.deliver === false || untold.has(untoldKey(request.id, to.id))) continue;
    if (now - Date.parse(request.createdAt) < UNTOLD_NOTICE_MS) continue;
    if ((await ledger.toldAt([request.id], to.id)).has(request.id)) continue;
    const task = request.task === null ? undefined : await ledger.task(request.task);
    const run = task ? (await ledger.runs(task.id)).at(-1) : undefined;
    const notice: Notice = {
      title: PRODUCT_NAME,
      text: `${task ? agentName(task, run) : 'A flow'} waits for you: answer in '${sessionName(to)}', which hasn't been told. Look at that session.`,
    };
    if (!send(notice)) continue;
    await ledger.setCursor(untoldKey(request.id, to.id), new Date().toISOString());
    sent.push(notice);
  }
  return sent;
}
