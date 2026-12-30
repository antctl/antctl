// What a flow script can use, in words (P74): for the guide, `flow schema`, and the lead of a flow
// that has to write one. Facts only: when to use a flow, and which shape it has, is for whoever does
// the job to judge.

import { PRODUCT_NAME } from '../../name.js';

export const API_TEXT = `A flow script is plain JavaScript with await. It has only these:
agent(text, { who, tools, gives, effort, fallback, own_setup, label, shared, copy, in, changes, review })
  gives a job to an agent and gives back its answer, or null when it failed after one more try.
  who: a person, a process or a model, e.g. 'claude-code/haiku'.
  tools: 'none', 'read' (a model's own when not said), 'edit', 'shell', 'full'.
  gives: the shape of the answer: 'text', 'number', 'yes/no' (true or false), 'a|b', ['text'], { name: 'text', 'maybe?': 'number' }, { '*': 'text' }.
  changes: true gives it what the flow changed so far.
  review: 'built-in' has who's tool review that change with its own reviewer (${PRODUCT_NAME}'s review text on a tool with none); it only reads, and gives { pass, findings: [{ file, line, what }] }. text says what else to look at.
  own_setup: only when the owner asked: 'all' (their setup, the default), 'project', 'skills', 'none' or names
  fallback: only when the owner asked for one: a list of models, a group, or 'none' (it waits). Else an equal model takes over by itself.
open(who, { does, tools, gives, label, ... }) gives an agent that keeps its conversation: await a.say(text), again and again.
cmd(command, { label, shared, in }) gives { ok, exit, text }. It runs in this computer's own shell, ${process.platform === 'win32' ? 'cmd.exe: `type`, `dir`, `findstr`, not `cat`, `ls`, `grep`; `node -e` works everywhere' : 'sh'}.
ask(question, { answers, after, then }) asks the owner and gives { answer, note }; with after ('30m') and then it goes on by itself.
wait('20m') waits (s, m, h or d; an agent's answer may give the time) with nothing running and no tokens used, and gives { waited }. To wait for something outside: cmd, then wait, in a loop. It also limits time: first([cmd(…), wait('10m')]).
part(name, inputs, { label }) runs a ready part of the owner's: { answer, gave: { name: text } }. parts is the list: { name, for, fits, important, gets }.
all([...]) waits for all. first([...]) takes the first that gives something and stops the others.
group(name) puts what comes next under a heading. log(text) says something to whoever watches.
input is what the flow was started with. before is what was done before its plan was changed.
Agents that only read work side by side. Those that may write, and commands, take turns in the folder; shared: true lets one work beside the others there.
copy: true gives an agent a copy of the folder as it is now (git only): its answer is then { answer, copy }. in: x lets a later agent or command work in that copy. await merge([x, y]) puts their changes into the folder: { merged, conflicts: [{ copy, files }], files }; a conflict is marked in that copy, for an agent with in: conflict to solve and merge again.
No files, network, clock or random numbers in the script itself: use cmd. End with return: that is the flow's result.
While it runs, a lead (a model the script names) may change the plan of a script started with -f when an agent sees that it is wrong; --keep-plan forbids it, and flow output <run> --script shows what ran.`;
