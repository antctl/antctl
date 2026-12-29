// What `flow explain` and `flow start --dry-run` show of a script's plain constants (FR-18.59): their
// text where it is certain, and the code as it is written everywhere else. The script is never run.
import { describe, expect, it } from 'vitest';
import { plainCode } from '../src/flows/script/constants.js';

const same = (code: string): void => expect(plainCode(code)).toBe(code);

describe('the plain constants of a script', () => {
  it('stand as their text where the script names a command, an agent or a part', () => {
    expect(
      plainCode(
        [
          "const LINT = 'node lint.mjs'; // it's quick",
          'const BOTH = `${LINT} --fix`;',
          "const WHO = 'claude-code/haiku';",
          'if (await cmd(BOTH, { label: "x" })) await part( LINT );',
          "await agent(`see ${input.replace(/`/g, '')}`, { gives: { ok: 'yes/no' }, who: WHO });",
          "const a = open(WHO, { tools: 'read' });",
          'await cmd(`${LINT} ${input}`);',
        ].join('\n'),
      )
        .split('\n')
        .slice(3),
    ).toEqual([
      "if (await cmd('node lint.mjs --fix', { label: \"x\" })) await part( 'node lint.mjs' );",
      "await agent(`see ${input.replace(/`/g, '')}`, { gives: { ok: 'yes/no' }, who: 'claude-code/haiku' });",
      "const a = open('claude-code/haiku', { tools: 'read' });",
      'await cmd(`node lint.mjs ${input}`);',
    ]);
  });

  it.each([
    [
      'one of a block',
      "function f() {\n  const input = 'a';\n  return `${input}`;\n}\nawait cmd(input);",
    ],
    ['a name every script is given', "const input = 'a';\nawait cmd(input);"],
    [
      'a parameter of an agent call’s shape',
      "const W = 'a/b';\nfunction run({ who: W }) {\n  return agent('x', { who: W });\n}",
    ],
    [
      'one taken out of an object',
      "const W = 'a/b';\n{ const { who: W } = JSON.parse(input); await agent('x', { who: W }); }",
    ],
    [
      'a function of the same name as a call',
      "const C = 'a';\nfunction part(C) {\n  return cmd(C);\n}",
    ],
    [
      'a method of such a name',
      "const C = 'a';\nconst o = { cmd(C) { return C; } };\nawait cmd(C);",
    ],
    ['what a template only writes down', "const TAG = 'v1';\nawait cmd(`echo \\${TAG}`);"],
    [
      'patterns and quotes around a parameter',
      "const C = 'a';\nconst a = input.replace(/`/g, '');\nfunction run(C) {\n  const b = C.replace(/`/g, '');\n  return cmd(C);\n}",
    ],
    ['a prompt that shows such a line', "await agent(`write const C = 'x'; and cmd(C)`);"],
    ['a text with a backslash', "const C = 'a\\\\b';\nawait cmd(C);"],
  ])('stays as it is written: %s', (_, code) => same(code));

  it.each([
    [
      'a value that goes on in the next line',
      "const C = 'echo a'\n  .replace('a', 'b');\nawait cmd(C);",
    ],
    ['a value chosen in the next line', "const W = 'a'\n  ? 'b'\n  : 'c';\nopen(W);"],
    ['another’s call over two lines', "const F = 'x.txt';\nfs.\n  open(F);"],
    [
      'a choice that only looks like a name',
      "const W = 'a';\nagent('x', { does: yes ? item.who: W });",
    ],
  ])('stays as it is written too: %s', (_, code) => same(code));

  it('takes no long time over constants made of constants, nor over a large script', () => {
    const lines = ["const a0 = 'x';"];
    for (let n = 1; n <= 40; n += 1) lines.push(`const a${n} = \`\${a${n - 1}}\${a${n - 1}}\`;`);
    const began = performance.now();
    expect(plainCode([...lines, 'await cmd(a3);', 'await cmd(a40);'].join('\n'))).toMatch(
      /cmd\('xxxxxxxx'\);\nawait cmd\(a40\);$/,
    );
    same(`const A = 'x';\n${'cmd(A);\n'.repeat(40_000)}`);
    expect(performance.now() - began).toBeLessThan(2_000);
  });

  it('leaves out what is only a remark', () => {
    const code = plainCode(
      "/*\nconst C = 'deploy';\nawait cmd(C);\n*/\nawait cmd('npm test'); // cmd('x')\n",
    );
    expect(code).not.toMatch(/deploy|cmd\(C\)|'x'/);
    expect(code).toContain("await cmd('npm test');");
  });

  it('gives back what it can’t read', () => {
    same("await cmd('npm test);\nconst a = 1;");
    same('await cmd(`npm test);');
  });
});
