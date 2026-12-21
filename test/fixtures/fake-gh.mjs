// A fake `gh` for the remote-host tests (P08 point 0.17): `gh api <endpoint>` answered from the
// JSON state file `FAKE_GH_STATE` names, which the test changes, never the network. It answers the
// fixed calls the harness makes, records each call in `<state>.calls.jsonl`, and on a merge refuses
// a head that moved, as GitHub does. Errors look like gh's: the host's JSON on stdout, `gh: <message>
// (HTTP <status>)` on stderr, exit 1.
import { appendFileSync, readFileSync, writeFileSync } from 'node:fs';

const file = process.env.FAKE_GH_STATE;
if (!file) {
  process.stderr.write('fake gh: FAKE_GH_STATE is not set\n');
  process.exit(4);
}
const args = process.argv.slice(2);
appendFileSync(
  `${file}.calls.jsonl`,
  `${JSON.stringify({ args, token: process.env.GH_TOKEN ?? null })}\n`,
);
const state = JSON.parse(readFileSync(file, 'utf8'));
const save = () => writeFileSync(file, JSON.stringify(state, null, 2));

function answer(body) {
  process.stdout.write(`${JSON.stringify(body)}\n`);
  process.exit(0);
}
function fail(status, message) {
  process.stdout.write(`${JSON.stringify({ message, status: String(status) })}\n`);
  process.stderr.write(`gh: ${message} (HTTP ${status})\n`);
  process.exit(1);
}

async function main() {
  if (state.fail === 'network') {
    process.stderr.write('error connecting to api.github.com\n');
    process.exit(1);
  }
  if (state.fail === 'login') {
    process.stderr.write('To get started with GitHub CLI, please run:  gh auth login\n');
    process.exit(4);
  }
  if (args[0] !== 'api') fail(400, `the fake only answers gh api, not ${args[0]}`);
  let method = 'GET';
  const fields = {};
  let endpoint;
  for (let i = 1; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--method' || arg === '-X') method = args[++i];
    else if (arg === '-f' || arg === '-F') {
      const [key, ...rest] = args[++i].split('=');
      fields[key] = rest.join('=');
    } else if (!arg.startsWith('-')) endpoint ??= arg;
  }
  if (state.delayMs) await new Promise((resolve) => setTimeout(resolve, state.delayMs));
  const [route, query = ''] = endpoint.split('?');
  if (route === 'user') answer({ login: state.user ?? 'you' });
  const match = /^repos\/([^/]+)\/([^/]+)(?:\/(.*))?$/.exec(route);
  if (!match) fail(404, 'Not Found');
  const repo = state.repos?.[`${match[1]}/${match[2]}`];
  if (!repo) fail(404, 'Not Found');
  const rest = match[3] ?? '';
  const pulls = repo.pulls ?? {};
  if (rest === '') {
    answer({
      full_name: `${match[1]}/${match[2]}`,
      default_branch: repo.default_branch ?? 'main',
      allow_merge_commit: repo.allow_merge_commit ?? true,
      allow_squash_merge: repo.allow_squash_merge ?? true,
      allow_rebase_merge: repo.allow_rebase_merge ?? true,
    });
  }
  if (rest === 'pulls') {
    const open = query.includes('state=open');
    answer(Object.values(pulls).filter((pull) => !open || pull.state === 'open'));
  }
  let m = /^pulls\/(\d+)$/.exec(rest);
  if (m) {
    const pull = pulls[m[1]];
    if (!pull) fail(404, 'Not Found');
    answer(pull);
  }
  m = /^pulls\/(\d+)\/reviews$/.exec(rest);
  if (m) answer(repo.reviews?.[m[1]] ?? []);
  m = /^commits\/([0-9a-f]+)\/check-runs$/.exec(rest);
  if (m) {
    const runs = repo.checks?.[m[1]] ?? [];
    answer({ total_count: runs.length, check_runs: runs });
  }
  m = /^rules\/branches\/(.+)$/.exec(rest);
  if (m) answer(repo.rules?.[decodeURIComponent(m[1])] ?? []);
  m = /^branches\/(.+)\/protection$/.exec(rest);
  if (m) {
    const protection = repo.protection?.[decodeURIComponent(m[1])];
    if (!protection) fail(404, 'Branch not protected');
    answer(protection);
  }
  m = /^pulls\/(\d+)\/merge$/.exec(rest);
  if (m && method === 'PUT') {
    const pull = pulls[m[1]];
    if (!pull) fail(404, 'Not Found');
    if (pull.state !== 'open') fail(405, 'Pull Request is not mergeable');
    if (fields.sha && fields.sha !== pull.head.sha) {
      fail(409, 'Head branch was modified. Review and try the merge again.');
    }
    if (repo.refuseMerge) {
      const why = repo.refuseMerge;
      if (repo.refuseOnce) delete repo.refuseMerge;
      save();
      fail(405, why);
    }
    pull.state = 'closed';
    pull.merged = true;
    pull.merged_at = new Date().toISOString();
    pull.merge_commit_sha = 'f'.repeat(40);
    pull.merge_method = fields.merge_method ?? 'merge';
    save();
    answer({
      sha: pull.merge_commit_sha,
      merged: true,
      message: 'Pull Request successfully merged',
    });
  }
  fail(404, 'Not Found');
}

await main();
