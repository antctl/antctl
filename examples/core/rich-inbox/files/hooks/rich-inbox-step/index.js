// The rich inbox's step: for each request raised to you, a notice with the evidence the ledger holds
// (who asked, from which run, for which task and goal, why), where to read more, and how to answer.
// The command's name is filled in when the app is built.
const COMMAND = '{{command}}';

const short = (id) => (typeof id === 'string' ? id.slice(-8) : undefined);

export function after(event) {
  const body = event.body ?? {};
  if (body.to !== 'you' || typeof body.request !== 'string') return { actions: [] };
  const request = short(body.request);
  const task = short(body.task);
  const goal = short(body.goal);
  const lines = [
    `Request ${request} from ${body.from ?? 'someone'}: ${String(body.question ?? '').split('\n')[0]}`,
    `Why it came to you: ${body.purpose ? `its purpose is ${body.purpose}` : 'its asker addressed you'}.`,
    'Evidence:',
    ...(task ? [`- task ${task}: \`${COMMAND} ledger show ${task}\``] : []),
    ...(goal ? [`- goal ${goal}: \`${COMMAND} ledger feed --goal ${goal}\``] : []),
    ...(body.run ? [`- asked from run ${short(body.run)}`] : []),
    `- the request itself: \`${COMMAND} ledger show ${request}\``,
    `Waiting on it: ${task ? `task ${task}` : 'its asker'}.`,
    `How to answer: \`${COMMAND} decide ${request} <answer> --why <why>\`.`,
  ];
  return { actions: [{ type: 'notice', text: lines.join('\n') }] };
}
