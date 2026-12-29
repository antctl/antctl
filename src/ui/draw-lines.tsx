// Draws lines of coloured pieces with Ink, for the Work and the Setup screen.
import { memo } from 'react';
import { Text } from 'ink';
import { selectedToneColor, selectionColor, toneColor, type ColorDepth } from './color.js';
import type { Line, Seg } from './model.js';
import { reversed } from './select.js';

/** A piece's colour: its tone, or on the selection the tone that reads on its background (P42). */
const segColor = (seg: Seg, depth: ColorDepth): string | undefined =>
  seg.selected
    ? selectedToneColor(seg.tone ?? 'text', depth)
    : toneColor(seg.tone ?? 'text', depth);

/** Lines of coloured pieces, or strings as they are, each cut at the edge. */
export function Lines({ lines, depth }: { lines: readonly (Line | string)[]; depth: ColorDepth }) {
  return (
    <>
      {lines.map((line, i) => (
        <OneLine key={i} line={line} depth={depth} />
      ))}
    </>
  );
}

/** One line, drawn again only when it is another one: most stay as they were after a click. */
const OneLine = memo(function OneLine({ line, depth }: { line: Line | string; depth: ColorDepth }) {
  if (typeof line === 'string') return <Text wrap="truncate">{line}</Text>;
  return (
    <Text wrap="truncate">
      {line.map((seg, j) => (
        <Text
          key={j}
          {...(segColor(seg, depth) !== undefined ? { color: segColor(seg, depth)! } : {})}
          {...(seg.selected && selectionColor(depth) !== undefined
            ? { backgroundColor: selectionColor(depth)! }
            : {})}
          {...(seg.bold ? { bold: true } : {})}
          {...(seg.under ? { underline: true } : {})}
        >
          {/* Reversed by itself, so what is selected shows without colours too (P64). */}
          {seg.marked ? reversed(seg.t) : seg.t}
        </Text>
      ))}
    </Text>
  );
});
