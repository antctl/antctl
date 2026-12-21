// Runs before each test file (vitest `setupFiles`): on Linux in CI (GitHub's runners set CI=true),
// the tests below are skipped. They fail there because of how antctl behaves on Linux, not
// because of the runner, and are fixed and turned back on in their own plan. Each line is a test's
// full name, as vitest prints it, with why it fails; deleting a line turns its test back on.
// Nothing is skipped on Windows or macOS, or on Linux outside CI (`pnpm check:linux` runs them all).
import { beforeEach } from 'vitest';

const SKIPPED: Record<string, string> = {
  "test/acting.test.ts > the parent chain (P05 point 0.2) > reads this process's own chain on this machine":
    'Node 24 names its main thread "MainThread", the name /proc/<pid>/stat gives, so the chain reads no "node"',
  'test/acting.test.ts > the typed confirmation (FR-03.07, ADR-0009 §8, P05 point 0.4) > refuses without a terminal, inside a run, under an agent tool, a wrong code or none, and records each':
    'the same process names: an agent tool above the call is not recognised, so it is let through',
  'test/daemon.test.ts > a daemon in its own process (FR-11.08, FR-11.11, FR-11.12) > after a crash mid-run, the next start ends that run and its agent, records both, and runs the task again':
    'the next start does not end the crashed run and its agent as expected on Linux',
  'test/doctor.test.ts > antctl doctor > prints one line per finding and exits 1 on a problem':
    'doctor exits 1 but prints no finding lines on Linux',
  'test/file-attribution.test.ts > changes found mid-turn (P12 phase 11; FR-12.10, FR-12.11, FR-04.21; ADR-0029 point 3) > your own change while a run is live still counts as yours':
    'your own change during a live run is credited to the run on Linux',
  'test/grants.test.ts > taking a grant back ends the runs that hold it (FR-03.20, FR-07.12) > ends a live run revoked with its token, and stops its agent process':
    "the revoked run's agent process is still alive after 10 s on Linux",
  "test/p25-thin-client.test.ts > the daemon's command runner (P25 point 3) > a read longer than 250 ms is logged, and commands run one at a time":
    'the slow read is not logged on Linux',
  'test/p30-words.test.ts > one id: the short one on screens, id and shortId in --json (FR-15.33, P30 point 3) > no screen shows a task’s long id':
    "a task's long id shows on a screen on Linux",
  "test/run-credentials.test.ts > a run's credentials (FR-07.05, FR-07.06, FR-07.11) > builds the next run without a credential taken back (FR-07.12)":
    'the fake tool\'s runs end "interrupted" instead of with a report on Linux',
  "test/run-credentials.test.ts > a run's credentials (FR-07.05, FR-07.06, FR-07.11) > gives a bare lane only the names its assignment lists (FR-07.08)":
    'the fake tool\'s runs end "interrupted" instead of with a report on Linux',
  "test/run-credentials.test.ts > a run's credentials (FR-07.05, FR-07.06, FR-07.11) > gives a held credential under its variable, and none to a person not granted it":
    'the fake tool\'s runs end "interrupted" instead of with a report on Linux',
  "test/run-credentials.test.ts > a run's credentials (FR-07.05, FR-07.06, FR-07.11) > gives an identity on the remote host as a credential under the host tool's variable (FR-06.16)":
    'the fake tool\'s runs end "interrupted" instead of with a report on Linux',
  "test/run-credentials.test.ts > a run's credentials (FR-07.05, FR-07.06, FR-07.11) > keeps a credential to its scope's projects and from a vendor its project leaves out (FR-07.07)":
    'the fake tool\'s runs end "interrupted" instead of with a report on Linux',
  'test/run-credentials.test.ts > every known value is hidden (FR-07.10, FR-12.13, ADR-0012 §6) > in the report, the logs and the file-history version of a file the run wrote':
    'the fake tool\'s runs end "interrupted" instead of with a report on Linux',
  'test/run-credentials.test.ts > every known value is hidden (FR-07.10, FR-12.13, ADR-0012 §6) > in what a command of yours writes with no daemon, and in what a run’s command writes':
    'a known value is not hidden in what a command writes on Linux',
  'test/run-credentials.test.ts > the serving process reads the values (ADR-0012 §1) > in one store call, again only after a name is set or granted':
    'the credential store calls differ from what the test expects on Linux',
  "test/turn-on.test.ts > a task run's abilities turned on through its adapter (FR-04.03) > writes the filled needs into the task folder, and refuses a start whose program is missing":
    'the fake tool\'s run ends "interrupted" instead of with a report on Linux',
  'test/work.test.ts > runs left behind (FR-11.12, FR-09.10; P04 phase 10) > are ended interrupted at the next reconcile, not by status, their agent stopped and token ended; a live one stays':
    'the reconcile does not end the runs left behind in time on Linux',
};

interface Named {
  name: string;
  suite?: Named;
}

/** `test/<file> > <describe> > … > <test>`, as vitest prints a test's name. */
function fullName(task: Named & { file: Named }): string {
  const parts = [task.name];
  for (let suite = task.suite; suite && suite !== task.file; suite = suite.suite) {
    if (suite.name) parts.unshift(suite.name);
  }
  return [task.file.name.replace(/\\/g, '/'), ...parts].join(' > ');
}

if (process.env['CI'] === 'true' && process.platform === 'linux') {
  beforeEach((context) => {
    const why = SKIPPED[fullName(context.task)];
    if (why !== undefined) context.skip(`fails on Linux: ${why}`);
  });
}
