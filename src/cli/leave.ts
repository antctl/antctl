// `antctl leave` and `antctl join` (P48): a session takes itself out of antctl without closing, and
// brings itself back. Left, it isn't an open session anywhere (the UI's count, `here`, routing,
// delivery, the banner, the sidebar, acting on limits), and what it started keeps running under it.
// It stays out while it only reads, and comes back with `join` or by starting new work.
import { RefusedError } from '../errors.js';
import { askedOf } from './asked.js';
import { COMMAND, PRODUCT_NAME } from '../name.js';
import { clearSessionLabels, sessionName } from '../sessions/names.js';
import { clockOf, leave, movedLines, ownQuestions } from '../sessions/leave.js';
import { terminalOf } from '../sessions/outside.js';
import type { CommandSpec, Context } from './context.js';
import { shortId } from './ids.js';
import { withLedger } from './open.js';
import { callingSession, recordedSession } from './session.js';

/**
 * Removes the sidebar labels from the session's terminal through the terminal manager, with or
 * without the background helper (P48 point 8). True when it did; false when there is no terminal
 * manager or terminal to ask (the helper's name refresh clears them then).
 */
async function clearLabels(ctx: Context, terminal: string | null): Promise<boolean> {
  if (terminal === null) return false;
  try {
    const { findHc } = await import('../runtime/herdr/detect.js');
    const { HerdrClient } = await import('../runtime/herdr/client.js');
    const program = findHc(ctx.io.env);
    if (!program) return false;
    const client = new HerdrClient({ program, env: ctx.io.env });
    try {
      await clearSessionLabels(client, terminal);
      return true;
    } finally {
      await client.close();
    }
  } catch {
    return false;
  }
}

async function leaveRun(ctx: Context): Promise<void> {
  const out = await withLedger(
    ctx,
    async (ledger) => {
      // A run never leaves: it isn't a session (P48 point 7).
      ledger.onlyYou('leave');
      const session = await recordedSession(ctx, ledger);
      if (!session) return { kind: 'unknown' as const };
      if (session.leftAt !== null) return { kind: 'again' as const, at: session.leftAt };
      const left = await leave(ledger, session);
      return { kind: 'left' as const, session, left };
    },
    { poke: true },
  );
  if (out.kind === 'unknown') {
    ctx.io.stdout(
      `this session isn't recorded in ${COMMAND}, so there is nothing to leave (nothing was recorded)\n`,
    );
    return;
  }
  if (out.kind === 'again') {
    ctx.io.stdout(`this session left ${COMMAND} at ${clockOf(out.at)} already\n`);
    return;
  }
  const terminal = out.session.terminal ?? terminalOf(ctx.io.env);
  const cleared = await clearLabels(ctx, terminal);
  if (ctx.json) {
    ctx.io.stdout(
      `${JSON.stringify({
        session: out.session.id,
        moved: out.left.moved.map((one) => ({ question: one.request.id, to: one.to?.id ?? null })),
        labelsCleared: cleared,
      })}\n`,
    );
    return;
  }
  ctx.io.stdout(
    `${[
      `this session '${sessionName(out.session)}' left ${COMMAND}; it stays open and keeps what it started, and \`${COMMAND} join\` (or starting new work) brings it back`,
      ...movedLines(out.left),
    ].join('\n')}\n`,
  );
}

async function joinRun(ctx: Context): Promise<void> {
  const out = await withLedger(
    ctx,
    async (ledger) => {
      ledger.onlyYou('join');
      // A session not recorded yet is recorded by this call, as any call that starts work does.
      const before = await recordedSession(ctx, ledger);
      const noted = await callingSession(ctx, ledger, { join: true, say: false });
      if (!noted) throw new RefusedError('this call comes from no session that can join');
      const own = [];
      for (const one of await ownQuestions(ledger, noted.session)) {
        own.push({ ...one, asked: await askedOf(ledger, one.request) });
      }
      return { session: noted.session, wasLeft: before?.leftAt != null, own };
    },
    { poke: true },
  );
  if (ctx.json) {
    ctx.io.stdout(
      `${JSON.stringify({
        session: out.session.id,
        joined: out.wasLeft,
        questions: out.own.map((one) => one.request.id),
      })}\n`,
    );
    return;
  }
  ctx.io.stdout(
    `${[
      out.wasLeft
        ? `this session '${sessionName(out.session)}' is back in ${COMMAND}`
        : `this session had not left ${COMMAND}`,
      ...(out.own.length === 0
        ? []
        : [
            `${out.own.length} open question${out.own.length === 1 ? '' : 's'} ${out.own.length === 1 ? 'is' : 'are'} its own now:`,
            ...out.own.map((one) => {
              const id = shortId(one.request.id);
              const text = one.asked.said.trim().split(/\r?\n/)[0] ?? '';
              const how = one.asked.commands.map((command) => `\`${command}\``).join(', or ');
              return `  ${id}: ${text}  (${how})`;
            }),
          ]),
    ].join('\n')}\n`,
  );
}

export const leaveCommand: CommandSpec = {
  name: 'leave',
  summary: `take this session out of ${PRODUCT_NAME} without closing it (its open questions go to another session)`,
  needsHome: true,
  async run(ctx) {
    await leaveRun(ctx);
  },
};

export const joinCommand: CommandSpec = {
  name: 'join',
  summary: `bring this session back into ${PRODUCT_NAME} after \`leave\``,
  needsHome: true,
  async run(ctx) {
    await joinRun(ctx);
  },
};
