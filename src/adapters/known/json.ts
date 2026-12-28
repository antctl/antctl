// Shared code for the known tools that print JSON, put into their adapters.

/** `eventsIn(stdout)`: every JSON object in what a tool printed. It never throws. */
export const EVENTS_IN = String.raw`
// The JSON objects in what it printed: the whole text as one value (an array gives its items),
// else each line that is an object, or an array of them. Other lines are skipped.
function eventsIn(stdout) {
  const objects = (values) =>
    values.filter((one) => one !== null && typeof one === 'object' && !Array.isArray(one));
  const parse = (text) => {
    try {
      return JSON.parse(text);
    } catch {
      return undefined;
    }
  };
  const all = parse(stdout);
  if (all !== undefined) return objects(Array.isArray(all) ? all : [all]);
  return objects(
    stdout.split('\n').flatMap((line) => {
      const one = parse(line);
      return Array.isArray(one) ? one : [one];
    }),
  );
}
`;

/** `textOf(value)`: an error's message as text, or undefined. */
export const TEXT_OF = String.raw`
// A message as text, also when it sits inside an object; undefined when there is none.
function textOf(value) {
  if (typeof value === 'string') return value.trim() || undefined;
  return value && typeof value === 'object' ? textOf(value.message) : undefined;
}
`;
