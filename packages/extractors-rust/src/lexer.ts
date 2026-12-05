/**
 * A small, dependency-free lexer for Rust (and the C-like subset of Swift we read): identifiers,
 * literals, punctuation, and balanced delimiters. Comments are dropped, except outer doc comments
 * (`///` lines and `/**` blocks), which are attached to the next token as `doc`.
 */

export type TokenKind = "id" | "lt" | "str" | "char" | "num" | "p" | "(" | ")" | "[" | "]" | "{" | "}";

export interface Token {
  k: TokenKind;
  /** Identifier name, decoded string value, punctuation, or literal text. */
  v: string;
  /** 1-based line of the token's first character. */
  line: number;
  /** For delimiters: index of the matching delimiter (the last token when unbalanced). */
  end?: number;
  /** Outer doc comment text written just before this token. */
  doc?: string;
}

const PUNCT3 = new Set(["..=", "...", "<<=", ">>="]);
const PUNCT2 = new Set(["::", "=>", "->", "..", "==", "!=", "<=", ">=", "&&", "||", "+=", "-=", "*=", "/=", "%=", "^=", "&=", "|="]);
const OPEN: Record<string, ")" | "]" | "}"> = { "(": ")", "[": "]", "{": "}" };

function isIdentStart(code: number): boolean {
  return (code >= 97 && code <= 122) || (code >= 65 && code <= 90) || code === 95 || code >= 128;
}

function isIdentPart(code: number): boolean {
  return isIdentStart(code) || (code >= 48 && code <= 57);
}

function isDigit(code: number): boolean {
  return code >= 48 && code <= 57;
}

export interface LexOptions {
  /** Swift mode: `"""` multi-line strings and `#"..."#` raw strings. */
  swift?: boolean;
}

/** Tokenizes `text`. Never throws: malformed input yields best-effort tokens. */
export function lex(text: string, options: LexOptions = {}): Token[] {
  const tokens: Token[] = [];
  const n = text.length;
  let i = 0;
  let line = 1;
  let doc: string[] | undefined;
  const push = (k: TokenKind, v: string, at: number) => {
    const token: Token = { k, v, line: at };
    if (doc) {
      token.doc = doc.join("\n");
      doc = undefined;
    }
    tokens.push(token);
  };
  const countLines = (from: number, to: number) => {
    for (let j = from; j < to; j++) if (text.charCodeAt(j) === 10) line++;
  };

  while (i < n) {
    const c = text.charCodeAt(i);
    // Whitespace.
    if (c === 10) {
      line++;
      i++;
      continue;
    }
    if (c === 32 || c === 9 || c === 13 || c === 12 || c === 11 || c === 0xfeff) {
      i++;
      continue;
    }
    // Comments.
    if (c === 47 /* / */) {
      const next = text.charCodeAt(i + 1);
      if (next === 47) {
        let end = text.indexOf("\n", i);
        if (end < 0) end = n;
        if (text.charCodeAt(i + 2) === 47 && text.charCodeAt(i + 3) !== 47) {
          (doc ??= []).push(text.slice(i + 3, end).replace(/^ /, "").replace(/\s+$/, ""));
        }
        i = end;
        continue;
      }
      if (next === 42 /* * */) {
        const start = i;
        const outerDoc = text.charCodeAt(i + 2) === 42 && text.charCodeAt(i + 3) !== 42 && text.charCodeAt(i + 3) !== 47;
        let depth = 1;
        i += 2;
        while (i < n && depth > 0) {
          const ch = text.charCodeAt(i);
          if (ch === 47 && text.charCodeAt(i + 1) === 42) {
            depth++;
            i += 2;
          } else if (ch === 42 && text.charCodeAt(i + 1) === 47) {
            depth--;
            i += 2;
          } else {
            i++;
          }
        }
        if (outerDoc) {
          const body = text.slice(start + 3, Math.max(start + 3, i - 2));
          for (const part of body.split("\n")) (doc ??= []).push(part.replace(/^\s*\*? ?/, "").replace(/\s+$/, ""));
        }
        countLines(start, i);
        continue;
      }
    }
    const at = line;
    // Raw strings, byte strings, raw identifiers: r"..", r#".."#, b"..", br"..", c"..", b'x', r#ident.
    if (c === 114 /* r */ || c === 98 /* b */ || c === 99 /* c */) {
      let j = i;
      if (c !== 114) j++;
      if (text.charCodeAt(j) === 114) {
        let k = j + 1;
        let hashes = 0;
        while (text.charCodeAt(k) === 35) {
          hashes++;
          k++;
        }
        if (text.charCodeAt(k) === 34 /* " */) {
          const close = '"' + "#".repeat(hashes);
          let end = text.indexOf(close, k + 1);
          if (end < 0) end = n;
          push("str", text.slice(k + 1, end), at);
          countLines(i, end);
          i = Math.min(n, end + close.length);
          continue;
        }
        if (c === 114 && hashes === 1 && isIdentStart(text.charCodeAt(k))) {
          let e = k;
          while (e < n && isIdentPart(text.charCodeAt(e))) e++;
          push("id", text.slice(k, e), at);
          i = e;
          continue;
        }
      } else if (c !== 114 && text.charCodeAt(j) === 34) {
        const [value, end] = readString(text, j + 1, 34);
        push("str", value, at);
        countLines(i, end);
        i = end;
        continue;
      } else if (c === 98 && text.charCodeAt(j) === 39 /* ' */) {
        const [value, end] = readString(text, j + 1, 39);
        push("char", value, at);
        i = end;
        continue;
      }
    }
    // Identifiers and keywords.
    if (isIdentStart(c)) {
      let e = i + 1;
      while (e < n && isIdentPart(text.charCodeAt(e))) e++;
      push("id", text.slice(i, e), at);
      i = e;
      continue;
    }
    // Strings.
    if (c === 34) {
      if (options.swift && text.startsWith('"""', i)) {
        let end = text.indexOf('"""', i + 3);
        if (end < 0) end = n;
        push("str", text.slice(i + 3, end), at);
        countLines(i, end);
        i = Math.min(n, end + 3);
        continue;
      }
      const [value, end] = readString(text, i + 1, 34);
      push("str", value, at);
      countLines(i, end);
      i = end;
      continue;
    }
    if (options.swift && c === 35 /* # */ && text.charCodeAt(i + 1) === 34) {
      let end = text.indexOf('"#', i + 2);
      if (end < 0) end = n;
      push("str", text.slice(i + 2, end), at);
      countLines(i, end);
      i = Math.min(n, end + 2);
      continue;
    }
    // Char literals and lifetimes.
    if (c === 39) {
      const next = text.charCodeAt(i + 1);
      if (next === 92 /* \ */) {
        const [value, end] = readString(text, i + 1, 39);
        push("char", value, at);
        i = end;
        continue;
      }
      const cp = text.codePointAt(i + 1) ?? 0;
      const width = cp > 0xffff ? 2 : 1;
      if (text.charCodeAt(i + 1 + width) === 39) {
        push("char", String.fromCodePoint(cp), at);
        i += 2 + width;
        continue;
      }
      if (isIdentStart(next)) {
        let e = i + 2;
        while (e < n && isIdentPart(text.charCodeAt(e))) e++;
        push("lt", text.slice(i + 1, e), at);
        i = e;
        continue;
      }
      push("p", "'", at);
      i++;
      continue;
    }
    // Numbers (`1_000u32`, `0x1f`, `1.5e3`; `1..2` stays a range).
    if (isDigit(c)) {
      let e = i + 1;
      while (e < n) {
        const ch = text.charCodeAt(e);
        if (isIdentPart(ch)) {
          e++;
        } else if (ch === 46 && isDigit(text.charCodeAt(e + 1)) && text.charCodeAt(e + 1) !== 46) {
          e++;
        } else {
          break;
        }
      }
      push("num", text.slice(i, e), at);
      i = e;
      continue;
    }
    // Delimiters.
    if (c === 40 || c === 91 || c === 123) {
      push(text[i] as TokenKind, text[i] as string, at);
      i++;
      continue;
    }
    if (c === 41 || c === 93 || c === 125) {
      push(text[i] as TokenKind, text[i] as string, at);
      i++;
      continue;
    }
    // Punctuation.
    const three = text.slice(i, i + 3);
    if (PUNCT3.has(three)) {
      push("p", three, at);
      i += 3;
      continue;
    }
    const two = text.slice(i, i + 2);
    if (PUNCT2.has(two)) {
      push("p", two, at);
      i += 2;
      continue;
    }
    push("p", text[i] as string, at);
    i++;
  }
  matchDelimiters(tokens);
  return tokens;
}

/** Reads a quoted literal body starting after the opening quote; returns the decoded value and the index after the closing quote. */
function readString(text: string, start: number, quote: number): [string, number] {
  let out = "";
  let i = start;
  let chunk = i;
  const n = text.length;
  while (i < n) {
    const c = text.charCodeAt(i);
    if (c === quote) {
      out += text.slice(chunk, i);
      return [out, i + 1];
    }
    if (c === 92) {
      out += text.slice(chunk, i);
      const e = text[i + 1] ?? "";
      i += 2;
      switch (e) {
        case "n":
          out += "\n";
          break;
        case "t":
          out += "\t";
          break;
        case "r":
          out += "\r";
          break;
        case "0":
          out += "\0";
          break;
        case "x": {
          out += String.fromCharCode(Number.parseInt(text.slice(i, i + 2), 16) || 0);
          i += 2;
          break;
        }
        case "u": {
          if (text[i] === "{") {
            const close = text.indexOf("}", i);
            const cp = Number.parseInt(text.slice(i + 1, close).replace(/_/g, ""), 16);
            out += Number.isFinite(cp) && cp <= 0x10ffff ? String.fromCodePoint(cp) : "";
            i = close < 0 ? i : close + 1;
          }
          break;
        }
        case "\n": {
          // Line continuation: skip the newline and leading whitespace.
          while (i < n && /\s/.test(text[i] as string)) i++;
          break;
        }
        case "\r": {
          while (i < n && /\s/.test(text[i] as string)) i++;
          break;
        }
        default:
          out += e;
      }
      chunk = i;
      continue;
    }
    i++;
  }
  out += text.slice(chunk, n);
  return [out, n];
}

/** Sets `end` on every delimiter to the index of its partner (forgiving on unbalanced input). */
function matchDelimiters(tokens: Token[]): void {
  const stack: number[] = [];
  for (let i = 0; i < tokens.length; i++) {
    const token = tokens[i] as Token;
    const k = token.k;
    if (k === "(" || k === "[" || k === "{") {
      stack.push(i);
    } else if (k === ")" || k === "]" || k === "}") {
      // Pop to the matching opener; skip stray closers.
      let found = -1;
      for (let s = stack.length - 1; s >= 0; s--) {
        if (OPEN[(tokens[stack[s] as number] as Token).k] === k) {
          found = s;
          break;
        }
      }
      if (found < 0) continue;
      while (stack.length > found + 1) {
        const open = stack.pop() as number;
        (tokens[open] as Token).end = i - 1;
      }
      const open = stack.pop() as number;
      (tokens[open] as Token).end = i;
      token.end = open;
    }
  }
  while (stack.length > 0) (tokens[stack.pop() as number] as Token).end = tokens.length - 1;
}
