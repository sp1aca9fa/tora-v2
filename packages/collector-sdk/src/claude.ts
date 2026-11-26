// Claude Code run non-interactively (`claude -p`) on the home PC, with the user's own Claude
// login: the model behind the data review (S4d) and the import through Claude (S4c). No MCP
// servers and no saved session; the only tool ever allowed is Read, confined to the folder given.
import { spawn } from 'node:child_process';
import { isAbsolute, relative, resolve } from 'node:path';
import {
  ANSWER_SCHEMA,
  INSTRUCTIONS,
  type Judge,
  type ReviewAnswer,
  SYSTEM_PROMPT,
} from './review';

const TIMEOUT_MS = 10 * 60_000;

const CONFINE_ARGS = ['--permission-mode', 'dontAsk', '--restricted'];
const CONFINE_SETTINGS = { permissions: { blockReadsOutsideWorkingDirectories: true } };

/**
 * The oldest Claude Code that confines a run: `--restricted` came in 2.1.248 and
 * `blockReadsOutsideWorkingDirectories` in 2.1.257. From 2.1.248 to 2.1.256 a run would start
 * with one lock only and say nothing, so every call checks the version first.
 */
export const MIN_CLAUDE_VERSION = [2, 1, 257] as const;

/** "2.1.257 (Claude Code)" -> [2, 1, 257]; anything else (empty, "v2", a warning) -> undefined. */
export function parseClaudeVersion(text: string): [number, number, number] | undefined {
  const m = /^v?(\d+)\.(\d+)\.(\d+)(?![\d.])/.exec(text.trim());
  return m ? [Number(m[1]), Number(m[2]), Number(m[3])] : undefined;
}

function atLeast(v: readonly number[], min: readonly number[]): boolean {
  for (let i = 0; i < min.length; i++) if (v[i] !== min[i]) return v[i]! > min[i]!;
  return true;
}

// One check per process and binary. Only a version that passed is kept: a refusal or a failed
// start is checked again on the next call, so `claude update` works without a restart.
const checkedBins = new Map<string, Promise<void>>();

/** Refuses (throws) unless `claude --version` names 2.1.257 or later; an unreadable answer refuses. */
export function checkClaudeVersion(): Promise<void> {
  const bin = process.env.TORA_CLAUDE_BIN ?? 'claude';
  let check = checkedBins.get(bin);
  if (!check) {
    const need = MIN_CLAUDE_VERSION.join('.');
    check = run(['--version'], '').then((out) => {
      const found = parseClaudeVersion(out);
      if (!found)
        throw new Error(
          `could not read Claude Code's version from \`claude --version\` ` +
            `(${JSON.stringify(out.trim().slice(0, 100))}); ${need} or later is needed: run \`claude update\``,
        );
      if (!atLeast(found, MIN_CLAUDE_VERSION))
        throw new Error(
          `Claude Code ${found.join('.')} is too old: ${need} or later is needed; run \`claude update\``,
        );
    });
    checkedBins.set(bin, check);
    check.catch(() => checkedBins.delete(bin));
  }
  return check;
}

function run(args: string[], input: string, cwd?: string): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.env.TORA_CLAUDE_BIN ?? 'claude', args, {
      stdio: ['pipe', 'pipe', 'pipe'],
      cwd,
    });
    let out = '';
    let err = '';
    const timer = setTimeout(() => child.kill(), TIMEOUT_MS);
    child.stdout.on('data', (d: Buffer) => (out += d.toString()));
    child.stderr.on('data', (d: Buffer) => (err += d.toString()));
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new Error(`could not start claude (${e.message}); is Claude Code installed?`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      if (code === 0) resolve(out);
      else reject(new Error(`claude exited with ${code}: ${(err || out).slice(0, 500)}`));
    });
    child.stdin.end(input);
  });
}

/** One refused tool call, as listed in `claude -p --output-format json`'s result. */
export interface PermissionDenial {
  tool_name?: string;
  tool_input?: Record<string, unknown>;
}

/** "Read /etc/hostname, Read ../outside.txt" (the tool and its path, when it has one). */
export function describeDenials(denials: PermissionDenial[]): string {
  return denials
    .map((d) => {
      const input = d.tool_input ?? {};
      const target = input.file_path ?? input.path ?? input.pattern;
      return [d.tool_name ?? 'a tool', typeof target === 'string' ? target : '']
        .filter(Boolean)
        .join(' ');
    })
    .join(', ')
    .slice(0, 500);
}

/**
 * A run that was refused one or more tool calls; `denials` lists them, `answer` holds what the
 * model returned all the same (its structured output, else its text), never used as a result.
 */
export class ClaudeRefusedError extends Error {
  readonly denials: PermissionDenial[];
  readonly answer: unknown;
  constructor(denials: PermissionDenial[], answer?: unknown, readDir?: string) {
    // A refusal inside the folder is the setup's fault, not a file's: say which, guidance first
    // (the stored message is cut at 500 characters).
    const inside =
      readDir !== undefined &&
      denials.some((d) => {
        const t = d.tool_input?.file_path ?? d.tool_input?.path;
        if (typeof t !== 'string') return false;
        const rel = relative(readDir, resolve(readDir, t));
        return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel));
      });
    super(
      (inside
        ? `Claude Code refused a read inside the upload folder: check its version (${MIN_CLAUDE_VERSION.join('.')} or ` +
          'later) and run `pnpm --filter @tora/collector-sdk confine-check`'
        : 'a file asked for a path outside its folder: remove that file and try again') +
        `. Refused: ${describeDenials(denials).slice(0, 300)}`,
    );
    this.denials = denials;
    this.answer = answer;
  }
}

export type ModelAlias = 'haiku' | 'sonnet';

export interface ClaudeResult<T> {
  output: T;
  costUsd: number;
  tokens: number;
  /** The model that answered, e.g. claude-haiku-5-5. */
  modelName: string;
}

/** One question to Claude, answered as JSON in the given schema. */
export async function askClaude<T>(options: {
  model: ModelAlias;
  system: string;
  prompt: string;
  schema: object;
  /** Let the model read files in this folder (images, PDFs, text): Read only, nothing else. */
  readDir?: string;
}): Promise<ClaudeResult<T>> {
  const args = [
    '-p',
    '--model',
    options.model,
    '--output-format',
    'json',
    '--strict-mcp-config',
    '--no-session-persistence',
    '--system-prompt',
    options.system,
    '--json-schema',
    JSON.stringify(options.schema),
  ];
  // An upload is untrusted: nothing it says may widen what the run can read. Reads inside the
  // working folder (cwd = readDir) and `--add-dir` need no approval in `-p` mode; anything that
  // would need one is denied (`dontAsk`). `--restricted` (Claude Code 2.1.248+) confines the file
  // tools to the working folders, and `blockReadsOutsideWorkingDirectories` (2.1.257+, so 2.1.257
  // or later is needed, checked by checkClaudeVersion) refuses other paths in every mode. Never
  // `--allowedTools Read`: a bare Read allow approves reads of any path.
  // A CLI that rejects a flag exits nonzero and the call fails; it is never retried without them.
  if (options.readDir) {
    args.push(
      '--tools',
      'Read',
      ...CONFINE_ARGS,
      '--settings',
      JSON.stringify(CONFINE_SETTINGS),
      '--add-dir',
      options.readDir,
    );
  } else {
    args.push('--tools', '', '--permission-mode', 'dontAsk');
  }
  // Every call, the data review's too: one rule for the CLI, checked before anything is sent.
  await checkClaudeVersion();
  const out = await run(args, options.prompt, options.readDir);
  const result = JSON.parse(out) as {
    is_error?: boolean;
    result?: string;
    structured_output?: T;
    total_cost_usd?: number;
    usage?: Record<string, number | undefined>;
    modelUsage?: Record<string, unknown>;
    permission_denials?: PermissionDenial[];
  };
  // A refused tool call is never an empty answer: a read refused inside the folder (a path that
  // resolves elsewhere, a CLI that starts asking) would otherwise come back as "nothing found"
  // and the upload's files would be dropped as read. The call fails instead; the caller keeps
  // the data and the batch can be tried again.
  const denials = result.permission_denials ?? [];
  if (denials.length)
    throw new ClaudeRefusedError(
      denials,
      result.structured_output ?? result.result,
      options.readDir,
    );
  if (result.is_error || !result.structured_output) {
    throw new Error(`claude gave no answer: ${String(result.result ?? '').slice(0, 300)}`);
  }
  const u = result.usage ?? {};
  return {
    output: result.structured_output,
    costUsd: result.total_cost_usd ?? 0,
    tokens:
      (u.input_tokens ?? 0) +
      (u.cache_creation_input_tokens ?? 0) +
      (u.cache_read_input_tokens ?? 0) +
      (u.output_tokens ?? 0),
    // Several models may answer one call (Claude Code's own helpers): the biggest user wins.
    modelName:
      Object.entries((result.modelUsage ?? {}) as Record<string, { costUSD?: number }>).sort(
        (a, b) => (b[1].costUSD ?? 0) - (a[1].costUSD ?? 0),
      )[0]?.[0] ?? options.model,
  };
}

export const claudeJudge: Judge = async (model, input) => {
  const r = await askClaude<ReviewAnswer>({
    model,
    system: SYSTEM_PROMPT,
    prompt: INSTRUCTIONS + JSON.stringify(input),
    schema: ANSWER_SCHEMA,
  });
  return { answer: r.output, costUsd: r.costUsd, tokens: r.tokens, modelName: r.modelName };
};
