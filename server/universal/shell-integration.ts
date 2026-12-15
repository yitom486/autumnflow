import { randomUUID } from "node:crypto";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { stripVTControlCharacters } from "node:util";
import type { TerminalResult } from "../../shared/terminal-context";

const MAX_OUTPUT = 64 * 1024;

// Keep only the most recent tail. Nothing is written to disk or sourced from
// keyboard input. PTYs combine stdout and stderr into a single stream.
export class CommandCapture {
  private readonly start = performance.now();
  private tail = "";
  private truncated = false;

  constructor(private readonly zsh = false) {}

  write(data: string) {
    const next = this.tail + data;
    if (next.length > MAX_OUTPUT) this.truncated = true;
    this.tail = next.slice(-MAX_OUTPUT);
  }

  finish(exitCode: number | null, error?: string): TerminalResult {
    // With PROMPT_SP, Zsh writes an inverse %/# and pads to the edge
    // before precmd. Omit only that redraw from the copy, never the PTY.
    const plain = stripVTControlCharacters(this.tail);
    const output = (this.zsh ? plain.replace(/[%#] {12,}\r \r$/, "") : plain)
      .replace(/\r\n?/g, "\n")
      .replace(/[\x00-\x08\x0b-\x1f\x7f-\x9f]/g, "");
    return {
      id: randomUUID(),
      completedAt: Date.now(),
      durationMs: Math.round(performance.now() - this.start),
      exitCode,
      ...(error ? { error } : {}),
      output,
      truncated: this.truncated,
    };
  }
}

// Only the PTY's own hooks delimit results. A program printing another
// terminal's OSC 133/633, a prompt, or an exit-code lookalike is just output.
// Markers are not authorization. Sharing always requires a separate user action.
export class ShellIntegration {
  private readonly prefix: string;
  private pending = "";
  private capture?: CommandCapture;
  last?: TerminalResult;
  ready = false;
  get running() { return !!this.capture; }

  constructor(token: string, private readonly zsh: boolean) {
    this.prefix = "\x1b]633;AF;" + token + ";";
  }

  consume(data: string): string {
    let input = this.pending + data;
    this.pending = "";
    let visible = "";
    const emit = (part: string) => {
      visible += part;
      this.capture?.write(part);
    };
    while (input) {
      const at = input.indexOf(this.prefix);
      if (at < 0) {
        const esc = input.lastIndexOf("\x1b");
        if (esc >= 0 && this.prefix.startsWith(input.slice(esc))) {
          this.pending = input.slice(esc);
          input = input.slice(0, esc);
        }
        emit(input);
        break;
      }
      emit(input.slice(0, at));
      input = input.slice(at);
      const code = input.slice(this.prefix.length, this.prefix.length + 6);
      const marker = /^(C|D;[0-9]{1,3})\x07/.exec(code);
      if (!marker) {
        if (/^(?:C?|D(?:;[0-9]{0,3})?)$/.test(code)) {
          this.pending = input;
          break;
        }
        emit(input[0]);
        input = input.slice(1);
        continue;
      }
      this.ready = true;
      if (marker[1] === "C") {
        this.capture = new CommandCapture(this.zsh);
      } else if (this.capture) {
        this.last = this.capture.finish(Number(marker[1].slice(2)));
        this.capture = undefined;
      }
      input = input.slice(this.prefix.length + marker[0].length);
    }
    return visible;
  }
}

const temporaryDirs = new Set<string>();
function cleanup(dir: string) {
  try {
    rmSync(dir, { recursive: true, force: true });
    temporaryDirs.delete(dir);
  } catch { /* retry at gateway shutdown */ }
}
process.on("exit", () => { for (const dir of temporaryDirs) cleanup(dir); });

// Only new ordinary interactive shells opt in. Leave login/auth processes,
// WSL launchers and custom shells alone. Never modify user startup files.
export function prepareShellIntegration(shell: string) {
  const kind = basename(shell);
  if (process.platform === "win32" || (kind !== "bash" && kind !== "zsh")) return;
  let dir: string | undefined;
  try {
    dir = mkdtempSync(join(tmpdir(), "autumnflow-shell-"));
    temporaryDirs.add(dir);
    const root = dir;
    const token = randomUUID();
    const osc = "\\033]633;AF;" + token + ";";
    const write = (file: string, script: string) =>
      writeFileSync(join(root, file), script, { mode: 0o600 });
    const env: NodeJS.ProcessEnv = {};
    const args: string[] = [];
    if (kind === "bash") {
      args.push("--rcfile", join(root, "bashrc"));
      write("bashrc", [
        'if [[ -r ~/.bashrc ]]; then source ~/.bashrc; fi',
        'if (( BASH_VERSINFO[0] > 4 || (BASH_VERSINFO[0] == 4 && BASH_VERSINFO[1] >= 4) )); then',
        "  __autumnflow_done() { local rc=$?; builtin printf '" + osc + "D;%d\\007' \"$rc\"; return \"$rc\"; }",
        '  if [[ $(declare -p PROMPT_COMMAND 2>/dev/null) == "declare -a "* ]]; then',
        '    PROMPT_COMMAND=(__autumnflow_done "${PROMPT_COMMAND[@]}")',
        '  else',
        '    PROMPT_COMMAND="__autumnflow_done${PROMPT_COMMAND:+; $PROMPT_COMMAND}"',
        '  fi',
        "  PS0=\"${PS0-}\"$'" + osc + "C\\007'",
        'fi',
      ].join("\n"));
    } else {
      env.ZDOTDIR = root;
      if (process.env.ZDOTDIR !== undefined) env.AF_ORIGINAL_ZDOTDIR = process.env.ZDOTDIR;
      // Source .zshenv under the original ZDOTDIR, including any override
      // it makes for .zshrc. Restore before the real .zshrc and all children.
      const restore = 'if (( ${+AF_ORIGINAL_ZDOTDIR} )); then export ZDOTDIR="$AF_ORIGINAL_ZDOTDIR"; unset AF_ORIGINAL_ZDOTDIR; else unset ZDOTDIR; fi';
      write(".zshenv", [
        'typeset -g __af_rc_dir="$ZDOTDIR"',
        restore,
        'if [[ -r ${ZDOTDIR-$HOME}/.zshenv ]]; then source "${ZDOTDIR-$HOME}/.zshenv"; fi',
        'if [[ -o rcs ]]; then',
        '  if (( ${+ZDOTDIR} )); then typeset -g AF_ORIGINAL_ZDOTDIR="$ZDOTDIR"; fi',
        '  ZDOTDIR="$__af_rc_dir"',
        'fi',
        'unset __af_rc_dir',
      ].join("\n"));
      write(".zshrc", [
        restore,
        'if [[ -r ${ZDOTDIR-$HOME}/.zshrc ]]; then source "${ZDOTDIR-$HOME}/.zshrc"; fi',
        "__autumnflow_start() { builtin printf '" + osc + "C\\007'; }",
        "__autumnflow_done() { builtin printf '" + osc + "D;%d\\007' \"$?\"; }",
        'preexec_functions+=(__autumnflow_start)',
        'precmd_functions=(__autumnflow_done "${precmd_functions[@]}")',
      ].join("\n"));
    }
    return { args, env, integration: new ShellIntegration(token, kind === "zsh"), dispose: () => cleanup(root) };
  } catch {
    if (dir) cleanup(dir);
    return undefined;
  }
}
