// `antctl tree` as plain text (P42 point 1): the rows the UI shows, with the same state icons (P45)
// and the same two lines for every row of work, indented by their depth; every root, no pages.
import { shortId } from '../cli/ids.js';
import { TO_YOU, type TreeData, type TreeNode } from '../tree/build.js';
import {
  GROUP_LABEL,
  answerIn,
  heldReason,
  isHeld,
  lookOf,
  withoutCommand,
  rootName,
  rowModel,
  rowName,
  rowWho,
  rowsOf,
  secondLine,
} from './model.js';

const first = (text: string): string => text.trim().split(/\r?\n/)[0]!.trim();

/** What a row of work is: a step's number and name, a task's agent and title, a run's flow and input. */
function whatText(node: TreeNode, grouped: boolean): string {
  if (node.kind === 'flow-step') return rowName(node);
  if (node.kind === 'flow-run') {
    return [
      grouped && node.title !== '' ? '' : (node.flow?.name ?? 'flow'),
      node.flow?.n != null ? `#${node.flow.n}` : '',
      node.title,
    ]
      .filter((one) => one !== '')
      .join('  ');
  }
  return [`${rowName(node)} ${shortId(node.id)}`, first(node.title)]
    .filter((one) => one !== '')
    .join('  ');
}

/**
 * The tree as plain indented text: per root, its state groups, in a group each flow with its runs
 * and each run's steps numbered in the order entered, other work under what started it.
 */
export function treeText(data: TreeData, tokens: (n: number) => string): string[] {
  const open = data.roots.filter((r) => r.session?.alive === true).length;
  const lines = [
    `${data.folder}: ${open === 0 ? 'no session open' : `${open} session${open === 1 ? '' : 's'} open`}`,
  ];
  const byId = new Map(data.nodes.map((node) => [node.id, node] as const));
  for (const row of rowsOf(data, new Set())) {
    const indent = '  '.repeat(row.depth);
    if (row.root !== undefined) {
      lines.push(`${indent}${rootName(data, row.root)}`, `${indent}  ${secondLine(data, row)}`);
    } else if (row.group !== undefined) {
      lines.push(`${indent}${GROUP_LABEL[row.group.state]} (${row.group.count})`);
    } else if (row.flowGroup !== undefined) {
      lines.push(`${indent}flow ${row.flowGroup.name} ×${row.flowGroup.count}`);
    } else if (row.node !== undefined) {
      const node = row.node;
      const look = lookOf(data, row);
      const grouped = row.up?.startsWith('fgroup:') === true;
      const parts = [
        whatText(node, grouped),
        rowWho(node),
        rowModel(node),
        look.text,
        node.tokens > 0 ? `[${tokens(node.tokens)}]` : '',
      ].filter((one) => one !== '');
      lines.push(
        `${indent}${look.icon} ${parts.join('  ')}`,
        `${indent}  ${secondLine(data, row)}`,
      );
    }
  }
  for (const q of data.questions) {
    const at = byId.get(q.from);
    const from = at?.kind === 'flow-step' ? `step ${at.title}` : (at?.agent ?? 'an agent');
    const to = q.to === TO_YOU ? `to you, ${answerIn(data, q.id)}` : 'to its parent';
    const words = at && isHeld(at) ? heldReason(data, at) : first(withoutCommand(q.text));
    lines.push(`question ${q.id.slice(-8)} from ${from} ${to}: ${words}`);
  }
  for (const d of data.toDecide) lines.push(`to decide: ${d.text}`);
  lines.push(...(data.hidden ?? []));
  return lines;
}
