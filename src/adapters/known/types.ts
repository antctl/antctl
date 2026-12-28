// What `create tool` knows of other vendors' tools from their official docs: one file per tool.
// `{{program}}` in a text or in code is the program's name.

export interface KnownModel {
  id: string;
  tier: 'cheap' | 'mid' | 'strong';
  vendor?: string;
}

/** What fills in the adapter. {{program}} in a text or in code is the program's name. */
export interface KnownAdapter {
  /** `runs_models`, lowercase. */
  company?: string;
  /** No company: why, a comment above the commented-out `runs_models`. */
  companyOpen?: string;
  models: readonly KnownModel[];
  dontAsk: readonly string[];
  session: 'chosen' | 'printed' | null;
  printsAtEnd: boolean;
  /** Completes "…; <login>", e.g. "log in with `{{program}} login`". */
  login: string;
  loginArgs?: readonly string[];
  install: string;
  /** Comment lines at the top of index.js: what is special about this tool. */
  notes: readonly string[];
  /** Plain JavaScript, `String.raw`. */
  code: {
    /** The whole function, with its comment. */
    turnArgs: string;
    /** `function answerIn(stdout)` */
    answerIn?: string;
    /** `function sessionIn(stdout)` */
    sessionIn?: string;
    /** `function errorIn({ stdout, stderr, code })`: the tool's own error, or undefined. */
    errorIn?: string;
    /** Functions these share, e.g. `EVENTS_IN`. */
    helpers?: string;
  };
}

/** A known tool with a ready adapter. */
export interface KnownTool {
  name: string;
  label: string;
  program: string;
  version: string;
  /** When its docs were read, YYYY-MM-DD. */
  read: string;
  /** Their url. */
  docs: string;
  /** The date someone ran it. */
  tried?: string;
  adapter: KnownAdapter;
}

/** A known tool whose docs leave something out, so there's no ready adapter. */
export interface KnownWithout {
  name: string;
  label: string;
  docs: string;
  why: string;
}
