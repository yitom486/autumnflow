/**
 * Zero-eval, zero-`new Function` safe expression evaluator for declarative GenUI.
 * Powers 0ms local `computed` formulas, `visibleWhen` conditions, and `{{expr}}` bindings.
 * Re-exports `@yitom/genui-core/expression` detailed diagnostics alongside AutumnFlow's
 * extended math/power/XML-escape syntax.
 */
export {
  evaluateGenUiComputedDetailed,
  evaluateGenUiExprDetailed,
  type GenUiExpressionDiagnostic,
} from "@yitom/genui-core/expression";

const MAX_TOKENS = 1024;
const MAX_DEPTH = 64;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

type Token =
  | { kind: "num"; value: number }
  | { kind: "str"; value: string }
  | { kind: "ident"; value: string }
  | { kind: "op"; value: string }
  | { kind: "punct"; value: string };

function tokenize(expr: string): Token[] {
  const tokens: Token[] = [];
  let i = 0;
  const n = expr.length;
  while (i < n) {
    if (tokens.length >= MAX_TOKENS) {
      throw new Error("Expression exceeds token limit");
    }
    const ch = expr[i]!;
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch >= "0" && ch <= "9") {
      let j = i;
      let hasDot = false;
      while (j < n) {
        const c = expr[j]!;
        if (c >= "0" && c <= "9") {
          j += 1;
        } else if (
          c === "." &&
          !hasDot &&
          j + 1 < n &&
          expr[j + 1]! >= "0" &&
          expr[j + 1]! <= "9"
        ) {
          hasDot = true;
          j += 1;
        } else {
          break;
        }
      }
      // Scientific notation (e.g. 1e6, 2.5e-3, 1E+9)
      if (j < n && (expr[j] === "e" || expr[j] === "E")) {
        let k = j + 1;
        if (k < n && (expr[k] === "+" || expr[k] === "-")) k += 1;
        const digitStart = k;
        while (k < n && expr[k]! >= "0" && expr[k]! <= "9") k += 1;
        if (k > digitStart) j = k;
      }
      tokens.push({ kind: "num", value: Number(expr.slice(i, j)) });
      i = j;
      continue;
    }
    if (ch === '"' || ch === "'") {
      const quote = ch;
      let out = "";
      i += 1;
      let closed = false;
      while (i < n) {
        const c = expr[i]!;
        if (c === "\\" && i + 1 < n) {
          const esc = expr[i + 1]!;
          out += esc === "n" ? "\n" : esc === "r" ? "\r" : esc === "t" ? "\t" : esc;
          i += 2;
          continue;
        }
        if (c === quote) {
          i += 1;
          closed = true;
          break;
        }
        out += c;
        i += 1;
      }
      if (!closed) throw new Error("Unterminated string literal");
      tokens.push({ kind: "str", value: out });
      continue;
    }
    const three = expr.slice(i, i + 3);
    if (three === "===" || three === "!==") {
      tokens.push({ kind: "op", value: three });
      i += 3;
      continue;
    }
    const two = expr.slice(i, i + 2);
    if (
      two === "**" ||
      two === "??" ||
      two === "<=" ||
      two === ">=" ||
      two === "==" ||
      two === "!=" ||
      two === "&&" ||
      two === "||"
    ) {
      tokens.push({ kind: "op", value: two });
      i += 2;
      continue;
    }
    if (
      ch === "+" ||
      ch === "-" ||
      ch === "*" ||
      ch === "/" ||
      ch === "%" ||
      ch === "<" ||
      ch === ">" ||
      ch === "!"
    ) {
      tokens.push({ kind: "op", value: ch });
      i += 1;
      continue;
    }
    if (
      ch === "(" ||
      ch === ")" ||
      ch === "[" ||
      ch === "]" ||
      ch === "," ||
      ch === "." ||
      ch === "?" ||
      ch === ":"
    ) {
      tokens.push({ kind: "punct", value: ch });
      i += 1;
      continue;
    }
    if ((ch >= "a" && ch <= "z") || (ch >= "A" && ch <= "Z") || ch === "_" || ch === "$") {
      let j = i + 1;
      while (j < n) {
        const c = expr[j]!;
        if (
          (c >= "a" && c <= "z") ||
          (c >= "A" && c <= "Z") ||
          (c >= "0" && c <= "9") ||
          c === "_" ||
          c === "$"
        ) {
          j += 1;
        } else {
          break;
        }
      }
      tokens.push({ kind: "ident", value: expr.slice(i, j) });
      i = j;
      continue;
    }
    throw new Error(`Unexpected character: ${ch}`);
  }
  return tokens;
}

function toNum(v: unknown): number {
  if (typeof v === "number") return Number.isFinite(v) ? v : 0;
  if (typeof v === "boolean") return v ? 1 : 0;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

function flattenNumericArgs(args: unknown[]): number[] {
  const out: number[] = [];
  for (const arg of args) {
    if (Array.isArray(arg)) {
      for (const item of arg) {
        const n = typeof item === "number" ? item : Number(item);
        if (Number.isFinite(n)) out.push(n);
      }
    } else {
      const n = typeof arg === "number" ? arg : Number(arg);
      if (Number.isFinite(n)) out.push(n);
    }
  }
  return out;
}

function looseEqual(a: unknown, b: unknown): boolean {
  if (a === b) return true;
  if ((a === null || a === undefined) && (b === null || b === undefined)) return true;
  if (typeof a === "number" && typeof b === "string" && b.trim() !== "") {
    const bn = Number(b);
    return Number.isFinite(bn) && a === bn;
  }
  if (typeof b === "number" && typeof a === "string" && a.trim() !== "") {
    const an = Number(a);
    return Number.isFinite(an) && an === b;
  }
  return false;
}

const BUILTINS: Record<string, (args: unknown[]) => unknown> = {
  has(args) {
    const [collection, item] = args;
    if (Array.isArray(collection)) {
      return collection.includes(item) || collection.some((el) => looseEqual(el, item));
    }
    if (typeof collection === "string") {
      return collection.includes(String(item ?? ""));
    }
    return false;
  },
  includes(args) {
    return BUILTINS.has!(args);
  },
  count(args) {
    const target = args[0];
    if (Array.isArray(target) || typeof target === "string") return target.length;
    return 0;
  },
  len(args) {
    return BUILTINS.count!(args);
  },
  sum(args) {
    return flattenNumericArgs(args).reduce((acc, n) => acc + n, 0);
  },
  avg(args) {
    const nums = flattenNumericArgs(args);
    return nums.length > 0 ? nums.reduce((acc, n) => acc + n, 0) / nums.length : 0;
  },
  min(args) {
    const nums = flattenNumericArgs(args);
    return nums.length > 0 ? Math.min(...nums) : 0;
  },
  max(args) {
    const nums = flattenNumericArgs(args);
    return nums.length > 0 ? Math.max(...nums) : 0;
  },
  clamp(args) {
    const v = toNum(args[0]);
    const lo = toNum(args[1]);
    const hi = toNum(args[2]);
    return Math.min(hi, Math.max(lo, v));
  },
  round(args) {
    const v = toNum(args[0]);
    const digits = Math.max(0, Math.min(6, Math.trunc(toNum(args[1] ?? 0))));
    const factor = 10 ** digits;
    return Math.round(v * factor) / factor;
  },
  floor(args) {
    return Math.floor(toNum(args[0]));
  },
  ceil(args) {
    return Math.ceil(toNum(args[0]));
  },
  abs(args) {
    return Math.abs(toNum(args[0]));
  },
  pow(args) {
    const res = toNum(args[0]) ** toNum(args[1]);
    return Number.isFinite(res) ? res : 0;
  },
  sqrt(args) {
    const res = Math.sqrt(toNum(args[0]));
    return Number.isFinite(res) ? res : 0;
  },
  cbrt(args) {
    const res = Math.cbrt(toNum(args[0]));
    return Number.isFinite(res) ? res : 0;
  },
  log(args) {
    const res = Math.log(toNum(args[0]));
    return Number.isFinite(res) ? res : 0;
  },
  log2(args) {
    const res = Math.log2(toNum(args[0]));
    return Number.isFinite(res) ? res : 0;
  },
  log10(args) {
    const res = Math.log10(toNum(args[0]));
    return Number.isFinite(res) ? res : 0;
  },
  exp(args) {
    const res = Math.exp(toNum(args[0]));
    return Number.isFinite(res) ? res : 0;
  },
  sin(args) {
    const res = Math.sin(toNum(args[0]));
    return Number.isFinite(res) ? res : 0;
  },
  cos(args) {
    const res = Math.cos(toNum(args[0]));
    return Number.isFinite(res) ? res : 0;
  },
  tan(args) {
    const res = Math.tan(toNum(args[0]));
    return Number.isFinite(res) ? res : 0;
  },
  trunc(args) {
    return Math.trunc(toNum(args[0]));
  },
  sign(args) {
    return Math.sign(toNum(args[0]));
  },
  fixed(args) {
    const digits = Math.max(0, Math.min(12, Math.trunc(toNum(args[1] ?? 2))));
    return toNum(args[0]).toFixed(digits);
  },
  format(args) {
    const v = args[0];
    if (typeof v === "number" && Number.isFinite(v)) return v.toLocaleString("en-US");
    const n = Number(v);
    return Number.isFinite(n) ? n.toLocaleString("en-US") : String(v ?? "");
  },
  fmt(args) {
    return BUILTINS.format!(args);
  },
  pct(args) {
    const num = toNum(args[0]);
    const den = toNum(args[1]);
    if (den === 0) return "0%";
    const digits = Math.max(0, Math.min(2, Math.trunc(toNum(args[2] ?? 1))));
    return `${((num / den) * 100).toFixed(digits)}%`;
  },
  if(args) {
    return args[0] ? args[1] : args[2];
  },
  number(args) {
    return toNum(args[0]);
  },
  str(args) {
    const v = args[0];
    if (v === null || v === undefined) return "";
    if (Array.isArray(v)) return v.join("、");
    return String(v);
  },
  at(args) {
    const target = args[0];
    const rawIdx = Math.trunc(toNum(args[1]));
    const fallback = args[2];
    if (Array.isArray(target)) {
      const idx = rawIdx < 0 ? target.length + rawIdx : rawIdx;
      return idx >= 0 && idx < target.length ? target[idx] : fallback;
    }
    if (typeof target === "string") {
      const idx = rawIdx < 0 ? target.length + rawIdx : rawIdx;
      return idx >= 0 && idx < target.length ? target[idx] : fallback;
    }
    return fallback;
  },
  pick(args) {
    if (args.length <= 1) return undefined;
    const idx = Math.trunc(toNum(args[0]));
    if (idx < 0) return args[1];
    if (idx >= args.length - 1) return args[args.length - 1];
    return args[idx + 1];
  },
};

const MATH_SENTINEL = Symbol("GenUiMath");
const MATH_CONSTANTS: Record<string, number> = {
  PI: Math.PI,
  E: Math.E,
  LN2: Math.LN2,
  LN10: Math.LN10,
  SQRT2: Math.SQRT2,
};
const MATH_METHOD_NAMES = new Set([
  "pow",
  "sqrt",
  "cbrt",
  "abs",
  "round",
  "floor",
  "ceil",
  "trunc",
  "sign",
  "min",
  "max",
  "log",
  "log2",
  "log10",
  "exp",
  "sin",
  "cos",
  "tan",
]);

function invokeSafeMethod(target: unknown, method: string, args: unknown[]): unknown {
  if (FORBIDDEN_KEYS.has(method)) return undefined;

  if (target === MATH_SENTINEL) {
    if (!MATH_METHOD_NAMES.has(method)) throw new Error(`Unknown Math helper: ${method}`);
    return BUILTINS[method]!(args);
  }

  if (typeof target === "number" && Number.isFinite(target)) {
    switch (method) {
      case "toFixed": {
        const digits = Math.max(0, Math.min(12, Math.trunc(toNum(args[0] ?? 0))));
        return target.toFixed(digits);
      }
      case "toPrecision": {
        const p = Math.max(1, Math.min(15, Math.trunc(toNum(args[0] ?? 4))));
        return target.toPrecision(p);
      }
      case "toLocaleString":
        return target.toLocaleString("en-US");
      case "toString":
        return String(target);
      default:
        throw new Error(`Unsupported number method: ${method}`);
    }
  }

  if (typeof target === "string") {
    switch (method) {
      case "includes":
        return target.includes(String(args[0] ?? ""));
      case "startsWith":
        return target.startsWith(String(args[0] ?? ""));
      case "endsWith":
        return target.endsWith(String(args[0] ?? ""));
      case "toLowerCase":
        return target.toLowerCase();
      case "toUpperCase":
        return target.toUpperCase();
      case "trim":
        return target.trim();
      case "slice": {
        const start = Math.trunc(toNum(args[0] ?? 0));
        return args.length > 1 ? target.slice(start, Math.trunc(toNum(args[1]))) : target.slice(start);
      }
      default:
        throw new Error(`Unsupported string method: ${method}`);
    }
  }

  if (Array.isArray(target)) {
    switch (method) {
      case "includes":
        return BUILTINS.has!([target, args[0]]);
      case "join":
        return target.map((item) => (item === null || item === undefined ? "" : String(item))).join(
          args.length > 0 ? String(args[0] ?? "") : ",",
        );
      case "slice": {
        const start = Math.trunc(toNum(args[0] ?? 0));
        return args.length > 1 ? target.slice(start, Math.trunc(toNum(args[1]))) : target.slice(start);
      }
      default:
        throw new Error(`Unsupported array method: ${method}`);
    }
  }

  throw new Error(`Cannot invoke method '${method}' on value`);
}

class ExprParser {
  private pos = 0;

  constructor(
    private readonly tokens: Token[],
    private readonly scope: Record<string, unknown>,
  ) {}

  private peek(): Token | undefined {
    return this.tokens[this.pos];
  }

  private consume(): Token {
    return this.tokens[this.pos++]!;
  }

  private matchOp(op: string): boolean {
    const t = this.peek();
    if (t && t.kind === "op" && t.value === op) {
      this.pos += 1;
      return true;
    }
    return false;
  }

  private matchPunct(p: string): boolean {
    const t = this.peek();
    if (t && t.kind === "punct" && t.value === p) {
      this.pos += 1;
      return true;
    }
    return false;
  }

  parse(depth = 0): unknown {
    if (depth > MAX_DEPTH) throw new Error("Max expression depth exceeded");
    const val = this.parseTernary(depth);
    if (depth === 0 && this.pos < this.tokens.length) {
      throw new Error("Unexpected trailing tokens");
    }
    return val;
  }

  private parseTernary(depth: number): unknown {
    if (depth > MAX_DEPTH) throw new Error("Max expression depth exceeded");
    const cond = this.parseNullish(depth);
    if (this.matchPunct("?")) {
      const whenTrue = this.parseTernary(depth + 1);
      if (!this.matchPunct(":")) throw new Error("Expected ':' in ternary");
      const whenFalse = this.parseTernary(depth + 1);
      return cond ? whenTrue : whenFalse;
    }
    return cond;
  }

  private parseNullish(depth: number): unknown {
    let left = this.parseOr(depth);
    while (this.matchOp("??")) {
      const right = this.parseOr(depth);
      left = left === null || left === undefined ? right : left;
    }
    return left;
  }

  private parseOr(depth: number): unknown {
    let left = this.parseAnd(depth);
    while (this.matchOp("||")) {
      const right = this.parseAnd(depth);
      left = left || right;
    }
    return left;
  }

  private parseAnd(depth: number): unknown {
    let left = this.parseEquality(depth);
    while (this.matchOp("&&")) {
      const right = this.parseEquality(depth);
      left = left && right;
    }
    return left;
  }

  private parseEquality(depth: number): unknown {
    let left = this.parseRelational(depth);
    while (true) {
      if (this.matchOp("===")) {
        left = left === this.parseRelational(depth);
      } else if (this.matchOp("!==")) {
        left = left !== this.parseRelational(depth);
      } else if (this.matchOp("==")) {
        left = looseEqual(left, this.parseRelational(depth));
      } else if (this.matchOp("!=")) {
        left = !looseEqual(left, this.parseRelational(depth));
      } else {
        break;
      }
    }
    return left;
  }

  private parseRelational(depth: number): unknown {
    let left = this.parseAdditive(depth);
    while (true) {
      if (this.matchOp("<")) {
        left = toNum(left) < toNum(this.parseAdditive(depth));
      } else if (this.matchOp("<=")) {
        left = toNum(left) <= toNum(this.parseAdditive(depth));
      } else if (this.matchOp(">")) {
        left = toNum(left) > toNum(this.parseAdditive(depth));
      } else if (this.matchOp(">=")) {
        left = toNum(left) >= toNum(this.parseAdditive(depth));
      } else {
        break;
      }
    }
    return left;
  }

  private parseAdditive(depth: number): unknown {
    let left = this.parseMultiplicative(depth);
    while (true) {
      if (this.matchOp("+")) {
        const right = this.parseMultiplicative(depth);
        if (typeof left === "string" || typeof right === "string") {
          left = String(left ?? "") + String(right ?? "");
        } else {
          left = toNum(left) + toNum(right);
        }
      } else if (this.matchOp("-")) {
        left = toNum(left) - toNum(this.parseMultiplicative(depth));
      } else {
        break;
      }
    }
    return left;
  }

  private parseMultiplicative(depth: number): unknown {
    let left = this.parseUnary(depth);
    while (true) {
      if (this.matchOp("*")) {
        left = toNum(left) * toNum(this.parseUnary(depth));
      } else if (this.matchOp("/")) {
        const denom = toNum(this.parseUnary(depth));
        left = denom === 0 ? 0 : toNum(left) / denom;
      } else if (this.matchOp("%")) {
        const denom = toNum(this.parseUnary(depth));
        left = denom === 0 ? 0 : toNum(left) % denom;
      } else {
        break;
      }
    }
    return left;
  }

  private parseUnary(depth: number): unknown {
    if (depth > MAX_DEPTH) throw new Error("Max expression depth exceeded");
    if (this.matchOp("!")) return !this.parseUnary(depth + 1);
    if (this.matchOp("-")) return -toNum(this.parseUnary(depth + 1));
    if (this.matchOp("+")) return toNum(this.parseUnary(depth + 1));
    return this.parsePower(depth);
  }

  private parsePower(depth: number): unknown {
    const left = this.parsePostfix(depth);
    if (this.matchOp("**")) {
      const right = this.parseUnary(depth + 1);
      const res = toNum(left) ** toNum(right);
      return Number.isFinite(res) ? res : 0;
    }
    return left;
  }

  private parseArgs(depth: number): unknown[] {
    const args: unknown[] = [];
    if (!this.matchPunct(")")) {
      do {
        args.push(this.parseTernary(depth + 1));
      } while (this.matchPunct(","));
      if (!this.matchPunct(")")) throw new Error("Expected ')' after arguments");
    }
    return args;
  }

  private parsePostfix(depth: number): unknown {
    let val = this.parsePrimary(depth);
    while (true) {
      if (this.matchPunct(".")) {
        const next = this.peek();
        if (!next || next.kind !== "ident") throw new Error("Expected property name after '.'");
        this.consume();
        const key = next.value;
        if (this.matchPunct("(")) {
          const args = this.parseArgs(depth + 1);
          val = invokeSafeMethod(val, key, args);
        } else if (FORBIDDEN_KEYS.has(key)) {
          val = undefined;
        } else if (val === MATH_SENTINEL) {
          val = Object.prototype.hasOwnProperty.call(MATH_CONSTANTS, key)
            ? MATH_CONSTANTS[key]
            : undefined;
        } else if (key === "length" && (Array.isArray(val) || typeof val === "string")) {
          val = val.length;
        } else if (val !== null && typeof val === "object" && Object.prototype.hasOwnProperty.call(val, key)) {
          val = (val as Record<string, unknown>)[key];
        } else {
          val = undefined;
        }
      } else if (this.matchPunct("[")) {
        const idx = this.parseTernary(depth + 1);
        if (!this.matchPunct("]")) throw new Error("Expected ']'");
        if (Array.isArray(val) && typeof idx === "number" && Number.isInteger(idx) && idx >= 0) {
          val = val[idx];
        } else if (
          val !== null &&
          typeof val === "object" &&
          typeof idx === "string" &&
          !FORBIDDEN_KEYS.has(idx) &&
          Object.prototype.hasOwnProperty.call(val, idx)
        ) {
          val = (val as Record<string, unknown>)[idx];
        } else {
          val = undefined;
        }
      } else {
        break;
      }
    }
    return val;
  }

  private parsePrimary(depth: number): unknown {
    if (depth > MAX_DEPTH) throw new Error("Max expression depth exceeded");
    const t = this.peek();
    if (!t) throw new Error("Unexpected end of expression");

    if (t.kind === "num") {
      this.consume();
      return t.value;
    }
    if (t.kind === "str") {
      this.consume();
      return t.value;
    }
    if (this.matchPunct("(")) {
      const inner = this.parseTernary(depth + 1);
      if (!this.matchPunct(")")) throw new Error("Expected ')'");
      return inner;
    }
    if (this.matchPunct("[")) {
      const items: unknown[] = [];
      if (!this.matchPunct("]")) {
        do {
          items.push(this.parseTernary(depth + 1));
        } while (this.matchPunct(","));
        if (!this.matchPunct("]")) throw new Error("Expected ']'");
      }
      return items;
    }
    if (t.kind === "ident") {
      this.consume();
      const name = t.value;
      if (name === "true") return true;
      if (name === "false") return false;
      if (name === "null") return null;
      if (this.matchPunct("(")) {
        const args = this.parseArgs(depth + 1);
        const fn = BUILTINS[name];
        if (!fn) throw new Error(`Unknown helper: ${name}`);
        return fn(args);
      }
      if (FORBIDDEN_KEYS.has(name)) return undefined;
      if (Object.prototype.hasOwnProperty.call(this.scope, name)) {
        return this.scope[name];
      }
      if (name === "Math") return MATH_SENTINEL;
      return undefined;
    }
    throw new Error(`Unexpected token: ${t.kind}`);
  }
}

export function evaluateGenUiExpr(expr: string, scope: Record<string, unknown>): unknown {
  const trimmed = expr.trim();
  if (!trimmed) return undefined;
  try {
    const tokens = tokenize(trimmed);
    if (tokens.length === 0) return undefined;
    return new ExprParser(tokens, scope).parse(0);
  } catch {
    return undefined;
  }
}

export function evaluateGenUiCondition(
  visibleWhen: string | undefined,
  scope: Record<string, unknown>,
): boolean {
  if (!visibleWhen || !visibleWhen.trim()) return true;
  const val = evaluateGenUiExpr(visibleWhen, scope);
  return Boolean(val);
}

/**
 * Evaluate `computed` formulas on top of `state`, supporting chained references
 * across up to 6 passes.
 */
export function evaluateGenUiComputed(
  state: Record<string, unknown>,
  computed?: Record<string, string>,
): Record<string, unknown> {
  const scope: Record<string, unknown> = { ...state };
  if (!computed) return scope;
  const entries = Object.entries(computed);
  if (entries.length === 0) return scope;

  const passes = Math.min(6, entries.length);
  for (let pass = 0; pass < passes; pass += 1) {
    let changed = false;
    for (const [key, expr] of entries) {
      if (FORBIDDEN_KEYS.has(key)) continue;
      const next = evaluateGenUiExpr(expr, scope);
      if (next !== undefined && scope[key] !== next) {
        scope[key] = next;
        changed = true;
      }
    }
    if (!changed) break;
  }
  return scope;
}

const EXTENDED_EXPR_SYNTAX_RE =
  /\*\*|===|!==|\?\?|\bMath\b|\b(?:pow|sqrt|cbrt|log|log2|log10|exp|sin|cos|tan|trunc|sign|fixed|format|fmt|pct|at|pick)\s*\(|\.[A-Za-z_$][A-Za-z0-9_$]*\s*\(|\d[eE][+-]?\d/;

/**
 * Returns true when `expr` uses AutumnFlow extended syntax beyond
 * `@yitom/genui-core/expression` (`**`, `===`, `??`, `Math.*`, `pct()`, `at()`,
 * `pick()`, scientific notation, or safe method calls like `.toLocaleString()`).
 */
export function hasExtendedGenUiExprSyntax(expr: string): boolean {
  return EXTENDED_EXPR_SYNTAX_RE.test(expr);
}

const EXACT_BINDING_RE = /^\{\{([^{}]+)\}\}$/;
const INLINE_BINDING_RE = /\{\{([^{}]+)\}\}/g;

export interface ResolveGenUiValueOptions {
  /** Escape XML special characters (`&`, `<`, `>`, `"`, `'`) in interpolated text (for SvgVisual). */
  escapeXml?: boolean;
}

function escapeXmlInterpolated(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

/**
 * Resolve `{{expr}}` inside string values:
 * - A standalone `"{{total}}"` returns the native evaluated value (number/boolean/array).
 * - A mixed template `"合计 {{round(total, 2)}} 元"` interpolates each placeholder as text.
 */
export function resolveGenUiValue(
  value: string,
  scope: Record<string, unknown>,
  options?: ResolveGenUiValueOptions,
): unknown {
  if (!value.includes("{{")) return value;
  const exact = EXACT_BINDING_RE.exec(value.trim());
  if (exact) {
    const evaluated = evaluateGenUiExpr(exact[1]!, scope);
    return evaluated !== undefined ? evaluated : value;
  }
  const escapeXml = options?.escapeXml === true;
  return value.replace(INLINE_BINDING_RE, (_full, expr: string) => {
    const evaluated = evaluateGenUiExpr(expr, scope);
    if (evaluated === undefined || evaluated === null) return "";
    const text = Array.isArray(evaluated) ? evaluated.join("、") : String(evaluated);
    return escapeXml ? escapeXmlInterpolated(text) : text;
  });
}
