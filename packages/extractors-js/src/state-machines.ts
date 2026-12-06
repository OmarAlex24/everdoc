import type { Id, Severity, SourceRef } from "@everdoc/ir";
import { defineExtractor } from "@everdoc/sdk";
import { parseSync } from "oxc-parser";

/**
 * Deterministic extraction of implicit state machines from JavaScript and
 * TypeScript source. The extractor is deliberately conservative: a declared
 * state alphabet becomes a machine only when the source contains at least two
 * literal, statically visible transitions.
 */

export interface StateMachineSourceFile {
  /** Repository-relative POSIX path. */
  path: string;
  text: string;
  workspace?: Id;
}

export type StateMachineSourceFiles = readonly StateMachineSourceFile[] | Record<string, string>;

export interface StateMachineTransition {
  from: string;
  to: string;
  event?: string;
  source: SourceRef;
}

export interface NonExhaustiveSwitch {
  source: SourceRef;
  handledStates: string[];
  missingStates: string[];
}

export interface ImplicitStateMachine {
  /** Stable extraction ID (not an IR reference-entity ID). */
  id: string;
  name: string;
  /** Declared states, sorted in code-point order. */
  states: string[];
  /** Declaration sites by state. */
  stateSources: Record<string, SourceRef | undefined>;
  /** States statically constructed as defaults or initial values. */
  initialStates: string[];
  /** Statically evidenced transitions, sorted and deduplicated. */
  transitions: StateMachineTransition[];
  /** Declared states with no incoming transition and no initial-state evidence. */
  unreachableStates: string[];
  nonExhaustiveSwitches: NonExhaustiveSwitch[];
  source: SourceRef;
  workspace?: Id;
}

export interface FindingEvidence {
  text: string;
  path?: string;
  line?: number;
  workspace?: Id;
}

/**
 * Everdoc's deterministic finding shape for audit checks. `basis: "proven"`
 * means every emitted finding is backed by source locations; extractors never
 * upgrade a guess to a defect.
 */
export interface Finding {
  id: string;
  check: string;
  tier: "defect" | "risk";
  basis: "proven";
  severity: Severity;
  title: string;
  why: string;
  fix: string;
  location: SourceRef;
  workspace?: Id;
  evidence: FindingEvidence[];
}

type Node = any;

type CandidateKind = "string-union" | "const-array" | "schema-literal" | "enum" | "discriminated-union";

interface Candidate {
  key: string;
  name: string;
  kind: CandidateKind;
  states: string[];
  stateSet: Set<string>;
  stateSources: Map<string, SourceRef>;
  source: SourceRef;
  workspace?: Id;
  discriminant?: string;
  enumMembers?: Map<string, string>;
}

interface StateLiteral {
  value?: string;
  enumName?: string;
  member?: string;
}

interface SubjectInfo {
  text?: string;
  root?: string;
  property?: string;
  name?: string;
}

interface FileData {
  path: string;
  text: string;
  workspace?: Id;
  lineStarts: number[];
  candidates: Candidate[];
  transitions: TransitionObs[];
  switches: SwitchObs[];
  initials: InitialObs[];
}

interface TransitionObs {
  from: StateLiteral;
  to: StateLiteral;
  event?: string;
  source: SourceRef;
  property?: string;
  subject?: string;
  typeHints: string[];
  write?: "assignment" | "return" | "setter" | "table";
  table?: boolean;
  tableId?: string;
}

interface SwitchObs {
  tests: StateLiteral[];
  hasDefault: boolean;
  source: SourceRef;
  property?: string;
  subject?: string;
  typeHints: string[];
}

interface InitialObs {
  value: StateLiteral;
  source: SourceRef;
  property?: string;
  typeHints: string[];
}

interface ScanContext {
  file: FileData;
  typeHints: Set<string>;
  event?: string;
  inConstructor?: boolean;
}

interface WriteContext extends ScanContext {
  from: StateLiteral;
  discriminant?: SubjectInfo;
}

const STATE_DISCRIMINATORS = new Set(["status", "state", "phase", "kind"]);
const STATE_PROPERTIES = new Set(["status", "state", "phase", "stage", "kind", "mode", "lifecycle"]);
const LIFECYCLE_NAME = /(?:State|Status|Phase|Stage|Lifecycle|Mode)s?$/i;
const STATE_VALUE_NAME = /(?:^|[_$.a-z])(?:state|status|phase|stage|lifecycle|mode)s?$/i;
const EVENT_ROOT = /^(event|action|message|command|input|trigger|signal)$/i;

function compare(a: string, b: string): number {
  return a < b ? -1 : a > b ? 1 : 0;
}

function uniqueSorted(values: Iterable<string>): string[] {
  return [...new Set(values)].sort(compare);
}

function idPart(text: string): string {
  return text.replace(/%/g, "%25").replace(/:/g, "%3A");
}

function machineId(name: string, path: string): string {
  return `state-machine:${idPart(name)}:${idPart(path)}`;
}

function normalizeFiles(input: StateMachineSourceFiles): StateMachineSourceFile[] {
  if (Array.isArray(input)) {
    return [...(input as readonly StateMachineSourceFile[])].sort((a, b) => compare(a.path, b.path));
  }
  return Object.keys(input as Record<string, string>)
    .sort(compare)
    .map((path) => ({ path, text: (input as Record<string, string>)[path] as string }));
}

function languageOf(path: string): "ts" | "tsx" | "js" | "jsx" {
  if (/\.tsx$/i.test(path)) return "tsx";
  if (/\.[cm]?ts$/i.test(path)) return "ts";
  if (/\.jsx$/i.test(path)) return "jsx";
  return "js";
}

function computeLineStarts(text: string): number[] {
  const starts = [0];
  for (let index = 0; index < text.length; index++) if (text.charCodeAt(index) === 10) starts.push(index + 1);
  return starts;
}

function position(lineStarts: readonly number[], offset: number): [number, number] {
  let lo = 0;
  let hi = lineStarts.length - 1;
  while (lo < hi) {
    const mid = Math.ceil((lo + hi + 1) / 2);
    if ((lineStarts[mid] as number) <= offset) lo = mid;
    else hi = mid - 1;
  }
  return [lo + 1, offset - (lineStarts[lo] as number) + 1];
}

function ref(file: FileData, node: Node, symbol?: string): SourceRef {
  const start = typeof node?.start === "number" ? node.start : 0;
  const end = typeof node?.end === "number" ? Math.max(start, node.end - 1) : start;
  const [line, column] = position(file.lineStarts, start);
  const [endLine] = position(file.lineStarts, end);
  const out: SourceRef = { path: file.path, line, column };
  if (endLine > line) out.endLine = endLine;
  if (symbol) out.symbol = symbol;
  return out;
}

function unwrapExpression(node: Node): Node {
  let current = node;
  for (let guard = 0; guard < 16; guard++) {
    if (!current || typeof current !== "object") return current;
    if (current.type === "TSAsExpression" || current.type === "TSSatisfiesExpression" || current.type === "TSNonNullExpression" || current.type === "ChainExpression" || current.type === "TSInstantiationExpression") {
      current = current.expression;
      continue;
    }
    return current;
  }
  return current;
}

function propertyName(node: Node): string | undefined {
  if (!node) return undefined;
  if (node.type === "Identifier") return node.name;
  if (node.type === "Literal" && typeof node.value === "string") return node.value;
  if (node.type === "TemplateLiteral" && node.expressions?.length === 0) return node.quasis?.[0]?.value?.cooked;
  return undefined;
}

function memberProperty(node: Node): string | undefined {
  const expr = unwrapExpression(node);
  if (expr?.type !== "MemberExpression") return undefined;
  return propertyName(expr.property);
}

function expressionText(node: Node): string | undefined {
  const expr = unwrapExpression(node);
  if (!expr) return undefined;
  if (expr.type === "Identifier") return expr.name;
  if (expr.type === "ThisExpression") return "this";
  if (expr.type === "MemberExpression") {
    const object = expressionText(expr.object);
    const property = propertyName(expr.property);
    return object && property ? `${object}.${property}` : property;
  }
  return undefined;
}

function subjectInfo(node: Node): SubjectInfo | undefined {
  const expr = unwrapExpression(node);
  if (!expr) return undefined;
  if (expr.type === "Identifier") return { text: expr.name, root: expr.name, name: expr.name };
  if (expr.type === "MemberExpression") {
    const text = expressionText(expr);
    const object = expressionText(expr.object);
    const property = memberProperty(expr);
    return { ...(text ? { text } : {}), ...(object ? { root: object.split(".")[0] } : {}), ...(property ? { property } : {}) };
  }
  return undefined;
}

function stateLiteral(node: Node): StateLiteral | undefined {
  const expr = unwrapExpression(node);
  if (!expr) return undefined;
  if (expr.type === "Literal" && typeof expr.value === "string") return { value: expr.value };
  if (expr.type === "MemberExpression") {
    const member = memberProperty(expr);
    const object = expressionText(expr.object);
    const enumName = object?.split(".").pop();
    if (member && enumName && /^[A-Z]/.test(enumName) && /^[A-Z]/.test(member)) return { enumName, member };
  }
  return undefined;
}

function literalKey(literal: StateLiteral): string {
  return literal.enumName && literal.member ? `${literal.enumName}.${literal.member}` : (literal.value ?? "");
}

function keyOfProp(key: Node): string | undefined {
  return propertyName(key);
}

function objectState(node: Node, preferredProperty?: string): { literal: StateLiteral; property: string } | undefined {
  const expr = unwrapExpression(node);
  if (expr?.type !== "ObjectExpression") return undefined;
  const entries: Array<{ property: string; literal: StateLiteral }> = [];
  for (const property of expr.properties ?? []) {
    if (property?.type !== "Property") continue;
    const key = keyOfProp(property.key);
    if (!key || !STATE_PROPERTIES.has(key)) continue;
    const literal = stateLiteral(property.value);
    if (literal) entries.push({ property: key, literal });
  }
  if (preferredProperty) {
    const preferred = entries.find((entry) => entry.property === preferredProperty);
    if (preferred) return preferred;
  }
  return entries[0];
}

function producedState(node: Node, preferredProperty?: string): { literal: StateLiteral; property?: string } | undefined {
  const direct = stateLiteral(node);
  if (direct) return { literal: direct };
  const object = objectState(node, preferredProperty);
  return object ? { literal: object.literal, property: object.property } : undefined;
}

function typeReferenceNames(node: Node, out = new Set<string>(), depth = 0): string[] {
  if (!node || typeof node !== "object" || depth > 24) return [...out].sort(compare);
  if (node.type === "TSTypeReference") {
    const name = typeName(node.typeName);
    if (name) out.add(name);
  }
  for (const [key, value] of Object.entries(node)) {
    if (key === "parent" || key === "loc" || key === "range") continue;
    if (Array.isArray(value)) for (const item of value) typeReferenceNames(item, out, depth + 1);
    else if (value && typeof value === "object" && typeof (value as Node).type === "string") typeReferenceNames(value, out, depth + 1);
  }
  return [...out].sort(compare);
}

function typeName(node: Node): string | undefined {
  if (!node) return undefined;
  if (node.type === "Identifier") return node.name;
  if (node.type === "TSQualifiedName") return typeName(node.right) ?? typeName(node.left);
  return undefined;
}

function annotationType(node: Node): Node {
  return node?.type === "TSTypeAnnotation" ? node.typeAnnotation : node;
}

function typeHintsFromAnnotation(node: Node): string[] {
  return node ? typeReferenceNames(annotationType(node)) : [];
}

function stringLiteralType(node: Node): string | undefined {
  const type = annotationType(node);
  if (type?.type === "TSLiteralType" && type.literal?.type === "Literal" && typeof type.literal.value === "string") return type.literal.value;
  return undefined;
}

function isAsConst(node: Node): boolean {
  return node?.type === "TSAsExpression" && typeName(node.typeAnnotation?.typeName) === "const";
}

function directStringUnion(node: Node, types: ReadonlyMap<string, Node>, depth = 0): Array<{ value: string; node: Node }> | undefined {
  const type = annotationType(node);
  if (!type || depth > 8) return undefined;
  if (type.type === "TSTypeReference") {
    const target = types.get(typeName(type.typeName) ?? "");
    return target ? directStringUnion(target, types, depth + 1) : undefined;
  }
  if (type.type === "TSParenthesizedType") return directStringUnion(type.typeAnnotation, types, depth + 1);
  if (type.type !== "TSUnionType") return undefined;
  const out: Array<{ value: string; node: Node }> = [];
  for (const member of type.types ?? []) {
    const literal = stringLiteralType(member);
    if (literal !== undefined) {
      out.push({ value: literal, node: member });
      continue;
    }
    if (member?.type === "TSTypeReference") {
      const nested = directStringUnion(member, types, depth + 1);
      if (nested) {
        out.push(...nested);
        continue;
      }
    }
    return undefined;
  }
  return out.length >= 2 ? out : undefined;
}

function objectTypeMembers(node: Node, types: ReadonlyMap<string, Node>, interfaces: ReadonlyMap<string, Node>, depth = 0): Node[] | undefined {
  const type = annotationType(node);
  if (!type || depth > 8) return undefined;
  if (type.type === "TSTypeLiteral") return type.members ?? [];
  if (type.type === "TSInterfaceBody") return type.body ?? [];
  if (type.type === "TSTypeReference") {
    const name = typeName(type.typeName) ?? "";
    const alias = types.get(name);
    if (alias) return objectTypeMembers(alias, types, interfaces, depth + 1);
    const iface = interfaces.get(name);
    if (iface) return objectTypeMembers(iface, types, interfaces, depth + 1);
  }
  return undefined;
}

function discriminatedUnion(node: Node, types: ReadonlyMap<string, Node>, interfaces: ReadonlyMap<string, Node>, depth = 0): { discriminant: string; states: Array<{ value: string; node: Node }> } | undefined {
  const type = annotationType(node);
  if (!type || depth > 8 || type.type !== "TSUnionType") return undefined;
  const members: Node[][] = [];
  for (const member of type.types ?? []) {
    const objectMembers = objectTypeMembers(member, types, interfaces, depth + 1);
    if (!objectMembers) return undefined;
    members.push(objectMembers);
  }
  for (const discriminant of ["status", "state", "phase", "kind"]) {
    const states: Array<{ value: string; node: Node }> = [];
    let every = true;
    for (const objectMembers of members) {
      const property = objectMembers.find((member) => member?.type === "TSPropertySignature" && keyOfProp(member.key) === discriminant);
      const literal = property ? stringLiteralType(property.typeAnnotation) : undefined;
      if (literal === undefined) {
        every = false;
        break;
      }
      states.push({ value: literal, node: property });
    }
    if (every && new Set(states.map((state) => state.value)).size >= 3) return { discriminant, states };
  }
  return undefined;
}

function declarationOf(statement: Node): Node {
  return statement?.type === "ExportNamedDeclaration" || statement?.type === "ExportDefaultDeclaration" ? statement.declaration : statement;
}

function collectTypeEnvironment(program: Node): { types: Map<string, Node>; interfaces: Map<string, Node>; declarations: Node[] } {
  const types = new Map<string, Node>();
  const interfaces = new Map<string, Node>();
  const declarations: Node[] = [];
  for (const statement of program.body ?? []) {
    const declaration = declarationOf(statement);
    if (!declaration) continue;
    declarations.push(declaration);
    if (declaration.type === "TSTypeAliasDeclaration" && declaration.id?.name) types.set(declaration.id.name, declaration.typeAnnotation);
    if (declaration.type === "TSInterfaceDeclaration" && declaration.id?.name) interfaces.set(declaration.id.name, declaration.body);
  }
  return { types, interfaces, declarations };
}

function addState(candidate: Candidate, value: string, source: SourceRef): void {
  if (!candidate.stateSet.has(value)) {
    candidate.stateSet.add(value);
    candidate.stateSources.set(value, source);
  }
}

function finishCandidate(candidate: Candidate): Candidate {
  candidate.states = [...candidate.stateSet].sort(compare);
  return candidate;
}

function candidateShell(file: FileData, name: string, kind: CandidateKind, node: Node): Candidate {
  return {
    key: `${file.path}#${name}`,
    name,
    kind,
    states: [],
    stateSet: new Set(),
    stateSources: new Map(),
    source: ref(file, node, name),
    ...(file.workspace ? { workspace: file.workspace } : {}),
  };
}

function collectCandidates(file: FileData, program: Node): void {
  const { types, interfaces, declarations } = collectTypeEnvironment(program);

  for (const declaration of declarations) {
    if (declaration.type === "TSTypeAliasDeclaration" && declaration.id?.name) {
      const name = declaration.id.name as string;
      const union = directStringUnion(declaration.typeAnnotation, types);
      if (union) {
        const candidate = candidateShell(file, name, "string-union", declaration);
        for (const state of union) addState(candidate, state.value, ref(file, state.node, name));
        file.candidates.push(finishCandidate(candidate));
      }
      const discriminated = discriminatedUnion(declaration.typeAnnotation, types, interfaces);
      // Generic `kind`-tagged unions (AST nodes, shapes, data values) are only state machines when
      // the type name itself denotes a lifecycle/state.
      if (discriminated && (discriminated.discriminant !== "kind" || LIFECYCLE_NAME.test(name))) {
        const candidate = candidateShell(file, name, "discriminated-union", declaration);
        candidate.discriminant = discriminated.discriminant;
        for (const state of discriminated.states) addState(candidate, state.value, ref(file, state.node, name));
        file.candidates.push(finishCandidate(candidate));
      }
    }

    if (declaration.type === "TSEnumDeclaration" && declaration.id?.name) {
      const name = declaration.id.name as string;
      const members = declaration.body?.members ?? declaration.members ?? [];
      const candidate = candidateShell(file, name, "enum", declaration);
      candidate.enumMembers = new Map();
      for (const member of members) {
        const memberName = keyOfProp(member.id);
        if (!memberName) continue;
        const initializer = unwrapExpression(member.initializer);
        const value = initializer?.type === "Literal" && typeof initializer.value === "string" ? initializer.value : memberName;
        candidate.enumMembers.set(memberName, value);
        addState(candidate, value, ref(file, member, name));
      }
      if (candidate.stateSet.size >= 3) file.candidates.push(finishCandidate(candidate));
    }

    if (declaration.type === "VariableDeclaration") {
      for (const declarator of declaration.declarations ?? []) collectVariableCandidate(file, declarator);
    }
  }
}

function collectVariableCandidate(file: FileData, declarator: Node): void {
  if (declarator?.id?.type !== "Identifier" || !declarator.init) return;
  const name = declarator.id.name as string;
  const init = declarator.init;
  const unwrapped = unwrapExpression(init);
  if (isAsConst(init) && unwrapped?.type === "ArrayExpression") {
    const values = (unwrapped.elements ?? []).map((element: Node) => stateLiteral(element)).filter((literal: StateLiteral | undefined): literal is StateLiteral => literal?.value !== undefined);
    if (values.length >= 3 && values.every((literal: StateLiteral) => literal.value !== undefined)) {
      const candidate = candidateShell(file, name, "const-array", declarator);
      for (const [index, literal] of values.entries()) addState(candidate, literal.value as string, ref(file, unwrapped.elements[index], name));
      file.candidates.push(finishCandidate(candidate));
    }
  }

  if (unwrapped?.type === "CallExpression") {
    const callee = unwrapExpression(unwrapped.callee);
    const method = callee?.type === "MemberExpression" ? memberProperty(callee) : undefined;
    if (method !== "Literal" && method !== "Literals") return;
    const args = unwrapped.arguments ?? [];
    const values: Array<{ value: string; node: Node }> = [];
    if (method === "Literals" && args[0] && unwrapExpression(args[0])?.type === "ArrayExpression") {
      for (const element of unwrapExpression(args[0]).elements ?? []) {
        const literal = stateLiteral(element);
        if (literal?.value !== undefined) values.push({ value: literal.value, node: element });
      }
    } else {
      for (const argument of args) {
        const literal = stateLiteral(argument);
        if (literal?.value !== undefined) values.push({ value: literal.value, node: argument });
      }
    }
    if (values.length >= 3 && values.length === (method === "Literals" ? (unwrapExpression(args[0])?.elements ?? []).length : args.length)) {
      const candidate = candidateShell(file, name, "schema-literal", declarator);
      for (const value of values) addState(candidate, value.value, ref(file, value.node, name));
      file.candidates.push(finishCandidate(candidate));
    }
  }
}

function mergeCandidates(files: readonly FileData[]): Candidate[] {
  const merged = new Map<string, Candidate>();
  for (const file of files) {
    for (const input of file.candidates) {
      const key = input.key;
      let candidate = merged.get(key);
      if (!candidate) {
        candidate = {
          ...input,
          states: [],
          stateSet: new Set(),
          stateSources: new Map(),
          ...(input.enumMembers ? { enumMembers: new Map(input.enumMembers) } : {}),
        };
        merged.set(key, candidate);
      }
      if (candidate.kind !== "discriminated-union" && input.kind === "discriminated-union") {
        candidate.kind = input.kind;
        candidate.discriminant = input.discriminant;
      }
      candidate.discriminant ??= input.discriminant;
      if (input.enumMembers) {
        candidate.enumMembers ??= new Map();
        for (const [member, value] of input.enumMembers) if (!candidate.enumMembers.has(member)) candidate.enumMembers.set(member, value);
      }
      for (const state of input.states) addState(candidate, state, input.stateSources.get(state) as SourceRef);
      finishCandidate(candidate);
    }
  }
  return [...merged.values()]
    .filter((candidate) => candidate.states.length >= 3)
    .sort((a, b) => compare(a.key, b.key));
}

function asStatements(node: Node): Node[] {
  if (!node) return [];
  if (Array.isArray(node)) return node;
  if (node.type === "BlockStatement" || node.type === "StaticBlock") return node.body ?? [];
  return [node];
}

function exits(node: Node): boolean {
  if (!node) return false;
  if (node.type === "ReturnStatement" || node.type === "ThrowStatement") return true;
  if (node.type === "BlockStatement") {
    const body = node.body ?? [];
    return body.length > 0 && exits(body[body.length - 1]);
  }
  return false;
}

function binaryOperands(node: Node): [Node, string, Node] | undefined {
  const expr = unwrapExpression(node);
  return expr?.type === "BinaryExpression" ? [expr.left, expr.operator, expr.right] : undefined;
}

function stateComparison(test: Node): { subject: SubjectInfo; from: StateLiteral; positive: boolean } | undefined {
  const binary = binaryOperands(test);
  if (!binary || !["===", "==", "!==", "!="].includes(binary[1])) return undefined;
  const [left, operator, right] = binary;
  for (const [a, b] of [
    [left, right],
    [right, left],
  ]) {
    const literal = stateLiteral(b);
    const subject = subjectInfo(a);
    if (!literal || !subject) continue;
    const stateish = (subject.property && STATE_PROPERTIES.has(subject.property)) || (subject.name && STATE_VALUE_NAME.test(subject.name)) || (subject.text && STATE_VALUE_NAME.test(subject.text));
    if (!stateish) continue;
    return { subject, from: literal, positive: operator === "===" || operator === "==" };
  }
  return undefined;
}

function eventComparison(test: Node): string | undefined {
  const expr = unwrapExpression(test);
  if (expr?.type === "LogicalExpression" && (expr.operator === "&&" || expr.operator === "||")) return eventComparison(expr.left) ?? eventComparison(expr.right);
  const binary = binaryOperands(expr);
  if (!binary || !["===", "=="].includes(binary[1])) return undefined;
  const [left, , right] = binary;
  for (const [a, b] of [
    [left, right],
    [right, left],
  ]) {
    const literal = stateLiteral(b);
    const subject = subjectInfo(a);
    if (!literal?.value || !subject) continue;
    const root = subject.root ?? subject.name;
    if ((root && EVENT_ROOT.test(root)) || subject.name === "type") return literal.value;
  }
  return undefined;
}

function isEventSubject(node: Node): boolean {
  const subject = subjectInfo(node);
  const root = subject?.root ?? subject?.name;
  return !!subject && ((root !== undefined && EVENT_ROOT.test(root)) || subject.name === "type");
}

function targetMatches(target: SubjectInfo | undefined, context: WriteContext): boolean {
  if (!target) return false;
  const discriminant = context.discriminant;
  if (!discriminant) return false;
  if (discriminant.text && target.text === discriminant.text) return true;
  if (discriminant.property && target.property === discriminant.property) {
    if (discriminant.root && target.root && discriminant.root !== target.root) return false;
    return true;
  }
  if (discriminant.name && target.name === discriminant.name) return true;
  return false;
}

function recordTransition(context: WriteContext, produced: { literal: StateLiteral; property?: string }, node: Node, write: "assignment" | "return" | "setter"): void {
  const property = produced.property ?? context.discriminant?.property;
  context.file.transitions.push({
    from: context.from,
    to: produced.literal,
    ...(context.event ? { event: context.event } : {}),
    source: ref(context.file, node),
    ...(property ? { property } : {}),
    ...(context.discriminant?.name ?? context.discriminant?.text ? { subject: context.discriminant.name ?? context.discriminant.text } : {}),
    typeHints: [...context.typeHints].sort(compare),
    write,
  });
}

function setterName(callee: Node): string | undefined {
  const expr = unwrapExpression(callee);
  if (!expr) return undefined;
  if (expr.type === "Identifier") return expr.name;
  if (expr.type === "MemberExpression") return memberProperty(expr);
  return undefined;
}

function isStateSetter(callee: Node): boolean {
  const name = setterName(callee);
  return !!name && /^(set|update)(State|Status|Phase|Stage|Mode|Lifecycle)?$/.test(name);
}

function scanWrites(statements: readonly Node[], context: WriteContext): void {
  const scan = (node: Node, current: WriteContext): void => {
    if (!node || typeof node !== "object") return;
    if (Array.isArray(node)) {
      for (const item of node) scan(item, current);
      return;
    }

    if (node.type === "FunctionDeclaration" || node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression" || node.type === "ClassDeclaration" || node.type === "ClassExpression") return;

    if (node.type === "IfStatement") {
      const event = eventComparison(node.test);
      scan(node.consequent, event ? { ...current, event: current.event ?? event } : current);
      scan(node.alternate, current);
      return;
    }

    if (node.type === "SwitchStatement" && isEventSubject(node.discriminant)) {
      for (const switchCase of node.cases ?? []) {
        const event = switchCase.test ? stateLiteral(switchCase.test)?.value : undefined;
        for (const statement of switchCase.consequent ?? []) scan(statement, event ? { ...current, event: current.event ?? event } : current);
      }
      return;
    }

    if (node.type === "AssignmentExpression" && node.operator === "=") {
      const target = subjectInfo(node.left);
      const produced = producedState(node.right, context.discriminant?.property);
      if (produced && targetMatches(target, current)) recordTransition(current, produced, node, "assignment");
    }

    if (node.type === "ReturnStatement" && node.argument) {
      const produced = producedState(node.argument, current.discriminant?.property);
      if (produced) {
        const direct = stateLiteral(node.argument);
        const objectBacked = produced.property !== undefined;
        if (objectBacked || current.discriminant?.property === undefined || current.typeHints.size > 0 || !direct) recordTransition(current, produced, node, "return");
      }
    }

    if ((node.type === "CallExpression" || node.type === "NewExpression") && isStateSetter(node.callee)) {
      const produced = producedState(node.arguments?.[0], current.discriminant?.property);
      if (produced) recordTransition(current, produced, node, "setter");
    }

    for (const [key, value] of Object.entries(node)) {
      if (key === "parent" || key === "loc" || key === "range" || key === "typeAnnotation" || key === "returnType" || key === "typeParameters" || key === "typeArguments") continue;
      if (Array.isArray(value)) for (const item of value) scan(item, current);
      else if (value && typeof value === "object" && typeof (value as Node).type === "string") scan(value, current);
    }
  };
  for (const statement of statements) scan(statement, context);
}

function analyzeSwitch(node: Node, context: ScanContext): void {
  const subject = subjectInfo(node.discriminant);
  const tests: StateLiteral[] = [];
  let hasDefault = false;
  for (const switchCase of node.cases ?? []) {
    if (!switchCase.test) {
      hasDefault = true;
      continue;
    }
    const literal = stateLiteral(switchCase.test);
    if (literal) tests.push(literal);
  }
  context.file.switches.push({
    tests,
    hasDefault,
    source: ref(context.file, node),
    ...(subject?.property ? { property: subject.property } : {}),
    ...(subject?.name ?? subject?.text ? { subject: subject.name ?? subject.text } : {}),
    typeHints: [...context.typeHints].sort(compare),
  });

  const cases = [...(node.cases ?? [])];
  for (const [index, switchCase] of cases.entries()) {
    if (!switchCase.test) continue;
    const from = stateLiteral(switchCase.test);
    if (!from) continue;
    let consequent = [...(switchCase.consequent ?? [])];
    if (consequent.length === 0) {
      for (let next = index + 1; next < cases.length; next++) {
        const nextConsequent = cases[next]?.consequent ?? [];
        if (nextConsequent.length > 0) {
          consequent = [...nextConsequent];
          break;
        }
      }
    }
    scanWrites(consequent, { ...context, from, ...(subject ? { discriminant: subject } : {}) });
  }
}

function tableEntriesFromObject(node: Node): Array<{ key: string; value: Node; node: Node }> {
  const expr = unwrapExpression(node);
  if (expr?.type !== "ObjectExpression") return [];
  const out: Array<{ key: string; value: Node; node: Node }> = [];
  for (const property of expr.properties ?? []) {
    if (property?.type !== "Property") continue;
    const key = keyOfProp(property.key);
    if (key !== undefined) out.push({ key, value: property.value, node: property });
  }
  return out;
}

function tableEntriesFromMap(node: Node): Array<{ key: string; value: Node; node: Node }> {
  const expr = unwrapExpression(node);
  if (expr?.type !== "NewExpression") return [];
  const callee = expressionText(expr.callee);
  if (callee !== "Map") return [];
  const first = unwrapExpression(expr.arguments?.[0]);
  if (first?.type !== "ArrayExpression") return [];
  const out: Array<{ key: string; value: Node; node: Node }> = [];
  for (const entry of first.elements ?? []) {
    const tuple = unwrapExpression(entry);
    if (tuple?.type !== "ArrayExpression" || tuple.elements.length < 2) continue;
    const key = stateLiteral(tuple.elements[0])?.value;
    if (key !== undefined) out.push({ key, value: tuple.elements[1], node: tuple });
  }
  return out;
}

function transitionTargets(value: Node): Array<{ literal: StateLiteral; event?: string; node: Node }> {
  const expr = unwrapExpression(value);
  if (expr?.type === "ArrayExpression") {
    const out: Array<{ literal: StateLiteral; event?: string; node: Node }> = [];
    for (const element of expr.elements ?? []) {
      const literal = stateLiteral(element);
      if (literal) out.push({ literal, node: element });
    }
    return out;
  }
  if (expr?.type === "ObjectExpression") {
    const out: Array<{ literal: StateLiteral; event?: string; node: Node }> = [];
    for (const property of expr.properties ?? []) {
      if (property?.type !== "Property") continue;
      const event = keyOfProp(property.key);
      const targets = transitionTargets(property.value);
      for (const target of targets) out.push({ ...target, ...(event ? { event } : {}), node: property });
    }
    return out;
  }
  const literal = stateLiteral(expr);
  return literal ? [{ literal, node: expr }] : [];
}

function isPrimitiveValueMapAnnotation(annotation: Node): boolean {
  const type = annotationType(annotation);
  if (!type || type.type !== "TSTypeReference") return false;
  const typeName = expressionText(type.typeName);
  if (typeName !== "Record" && typeName !== "Map" && typeName !== "ReadonlyMap") return false;
  const params = type.typeArguments?.params ?? type.typeParameters?.params ?? [];
  const valueType = params[1];
  if (!valueType) return false;
  return (
    valueType.type === "TSStringKeyword" ||
    valueType.type === "TSNumberKeyword" ||
    valueType.type === "TSBooleanKeyword" ||
    (valueType.type === "TSArrayType" &&
      (valueType.elementType?.type === "TSStringKeyword" || valueType.elementType?.type === "TSNumberKeyword" || valueType.elementType?.type === "TSBooleanKeyword"))
  );
}

function analyzeTransitionTable(declarator: Node, context: ScanContext): void {
  if (declarator?.id?.type !== "Identifier" || !declarator.init) return;
  if (isPrimitiveValueMapAnnotation(declarator.id.typeAnnotation)) return;
  const name = declarator.id.name as string;
  const annotationHints = typeHintsFromAnnotation(declarator.id.typeAnnotation);
  const initHints = typeReferenceNames(declarator.init.typeArguments ?? declarator.init.typeParameters);
  const typeHints = uniqueSorted([...context.typeHints, ...annotationHints, ...initHints]);
  const tableish = /transition|state|next/i.test(name) || annotationHints.length > 0 || initHints.length > 0;
  if (!tableish) return;
  const tableSource = ref(context.file, declarator);
  const tableId = `${tableSource.path}:${tableSource.line ?? 0}:${name}`;
  const entries = [...tableEntriesFromObject(declarator.init), ...tableEntriesFromMap(declarator.init)];
  for (const entry of entries) {
    for (const target of transitionTargets(entry.value)) {
      context.file.transitions.push({
        from: { value: entry.key },
        to: target.literal,
        ...(target.event ? { event: target.event } : {}),
        source: ref(context.file, target.node),
        typeHints,
        table: true,
        tableId,
      });
    }
  }
}

function literalTypeArguments(node: Node): string[] {
  return node ? typeReferenceNames(node) : [];
}

function recordInitial(context: ScanContext, literal: StateLiteral, node: Node, property?: string, typeHints: readonly string[] = []): void {
  context.file.initials.push({
    value: literal,
    source: ref(context.file, node),
    ...(property ? { property } : {}),
    typeHints: uniqueSorted([...context.typeHints, ...typeHints]),
  });
}

function analyzeVariableDeclarator(declarator: Node, context: ScanContext): void {
  analyzeTransitionTable(declarator, context);
  if (declarator?.id?.type !== "Identifier" || !declarator.init) return;
  const hints = typeHintsFromAnnotation(declarator.id.typeAnnotation);
  const direct = producedState(declarator.init);
  if (!direct) return;
  const name = declarator.id.name as string;
  const stateBearingObject = direct.property !== undefined;
  const initialishName = /^(initial|default)$/i.test(name) || /(?:state|status)$/i.test(name);
  if (stateBearingObject || hints.length > 0 || initialishName) recordInitial(context, direct.literal, declarator, direct.property, hints);
}

function analyzeIf(statement: Node, following: readonly Node[], context: ScanContext): void {
  const guard = stateComparison(statement.test);
  if (!guard) return;
  const writeContext: WriteContext = { ...context, from: guard.from, discriminant: guard.subject };
  if (guard.positive) scanWrites(asStatements(statement.consequent), writeContext);
  else if (exits(statement.consequent)) scanWrites(following, writeContext);
}

function functionContext(node: Node, context: ScanContext): ScanContext {
  const hints = new Set(context.typeHints);
  for (const parameter of node.params ?? []) {
    const target = parameter?.type === "TSParameterProperty" ? parameter.parameter : parameter;
    for (const hint of typeHintsFromAnnotation(target?.typeAnnotation)) hints.add(hint);
  }
  for (const hint of typeHintsFromAnnotation(node.returnType)) hints.add(hint);
  return { ...context, typeHints: hints };
}

function analyzeNode(node: Node, context: ScanContext): void {
  if (!node || typeof node !== "object") return;
  if (Array.isArray(node)) {
    analyzeStatements(node, context);
    return;
  }

  if (node.type === "SwitchStatement") analyzeSwitch(node, context);

  if (node.type === "VariableDeclarator") analyzeVariableDeclarator(node, context);

  if ((node.type === "PropertyDefinition" || node.type === "TSAbstractPropertyDefinition" || node.type === "AccessorProperty") && node.value) {
    const produced = producedState(node.value, keyOfProp(node.key));
    if (produced) recordInitial(context, produced.literal, node, produced.property ?? keyOfProp(node.key), typeHintsFromAnnotation(node.typeAnnotation));
  }

  if (node.type === "AssignmentExpression" && context.inConstructor && node.operator === "=") {
    const produced = producedState(node.right, memberProperty(node.left));
    if (produced) recordInitial(context, produced.literal, node, produced.property ?? memberProperty(node.left));
  }

  if (node.type === "Property" && ["initial", "initialState"].includes(keyOfProp(node.key) ?? "")) {
    const literal = stateLiteral(node.value);
    if (literal) recordInitial(context, literal, node, keyOfProp(node.key));
  }

  if (node.type === "CallExpression") {
    const callee = setterName(node.callee);
    if (callee === "useState") {
      const produced = producedState(node.arguments?.[0]);
      if (produced) recordInitial(context, produced.literal, node, produced.property, literalTypeArguments(node.typeArguments ?? node.typeParameters));
    }
  }

  const constructorish = (node.type === "MethodDefinition" || node.type === "Property" || node.type === "TSAbstractMethodDefinition") && keyOfProp(node.key) === "constructor";
  const nextContext = constructorish ? { ...context, inConstructor: true } : context;

  if (node.type === "FunctionDeclaration" || node.type === "FunctionExpression" || node.type === "ArrowFunctionExpression") {
    const withTypes = functionContext(node, nextContext);
    analyzeStatements(asStatements(node.body), withTypes);
    return;
  }

  if (node.type === "Program" || node.type === "BlockStatement" || node.type === "StaticBlock") {
    analyzeStatements(node.body ?? [], nextContext);
    return;
  }

  for (const [key, value] of Object.entries(node)) {
    if (key === "parent" || key === "loc" || key === "range" || key === "typeAnnotation" || key === "returnType" || key === "typeParameters" || key === "typeArguments") continue;
    if (Array.isArray(value)) analyzeStatements(value, nextContext);
    else if (value && typeof value === "object" && typeof (value as Node).type === "string") analyzeNode(value, nextContext);
  }
}

function analyzeStatements(statements: readonly Node[], context: ScanContext): void {
  for (const [index, statement] of statements.entries()) {
    if (statement?.type === "IfStatement") analyzeIf(statement, statements.slice(index + 1), context);
    analyzeNode(statement, context);
  }
}

function analyzeFile(input: StateMachineSourceFile): FileData {
  const file: FileData = {
    path: input.path,
    text: input.text,
    ...(input.workspace ? { workspace: input.workspace } : {}),
    lineStarts: computeLineStarts(input.text),
    candidates: [],
    transitions: [],
    switches: [],
    initials: [],
  };
  let program: Node;
  try {
    program = parseSync(input.path, input.text, { lang: languageOf(input.path), sourceType: "unambiguous" }).program;
  } catch {
    return file;
  }
  collectCandidates(file, program);
  analyzeNode(program, { file, typeHints: new Set() });
  return file;
}

function resolveLiteral(candidate: Candidate, literal: StateLiteral): string | undefined {
  if (literal.enumName && literal.member) {
    if (candidate.kind !== "enum" || candidate.name !== literal.enumName) return undefined;
    return candidate.enumMembers?.get(literal.member);
  }
  return literal.value;
}

function literalInCandidate(candidate: Candidate, literal: StateLiteral): string | undefined {
  const value = resolveLiteral(candidate, literal);
  return value !== undefined && candidate.stateSet.has(value) ? value : undefined;
}

function endpointEnumNames(obs: TransitionObs): string[] {
  return uniqueSorted([obs.from.enumName, obs.to.enumName].filter((name): name is string => name !== undefined));
}

function chooseTransitionCandidate(obs: TransitionObs, candidates: readonly Candidate[]): { candidate: Candidate; from: string; to: string } | undefined {
  let pool = [...candidates];
  const hints = new Set(obs.typeHints.filter((hint) => hint !== "Record" && hint !== "Map" && hint !== "Array" && hint !== "ReadonlyArray"));
  if (hints.size > 0) {
    const hinted = pool.filter((candidate) => hints.has(candidate.name));
    if (hinted.length > 0) pool = hinted;
  }
  const enumNames = endpointEnumNames(obs);
  if (enumNames.length > 0) {
    const explicit = pool.filter((candidate) => enumNames.includes(candidate.name));
    if (explicit.length > 0) pool = explicit;
  }

  let best: { candidate: Candidate; from: string; to: string; score: number } | undefined;
  let tied = false;
  for (const candidate of pool) {
    const from = literalInCandidate(candidate, obs.from);
    if (from === undefined) continue;
    if (candidate.discriminant && obs.property && candidate.discriminant !== obs.property) continue;
    const resolvedTo = resolveLiteral(candidate, obs.to);
    if (resolvedTo === undefined) continue;
    // Labels returned by display/formatting code are not transition evidence.
    // Invalid targets are actionable only when written as a mutation or in an
    // explicit transition table; never use them to promote a value-returning
    // formatter into a state machine.
    if (!candidate.stateSet.has(resolvedTo) && obs.write === "return") continue;
    let score = 10;
    if (candidate.stateSet.has(resolvedTo)) score += 10;
    if (hints.has(candidate.name)) score += 100;
    if (enumNames.includes(candidate.name)) score += 60;
    if (candidate.discriminant && obs.property && candidate.discriminant === obs.property) score += 30;
    if (!candidate.discriminant && obs.property && STATE_PROPERTIES.has(obs.property)) score += 10;
    if (LIFECYCLE_NAME.test(candidate.name)) score += 5;
    if (obs.table) score += 3;
    if (!best || score > best.score) {
      best = { candidate, from, to: resolvedTo, score };
      tied = false;
    } else if (score === best.score) tied = true;
  }
  return !best || tied ? undefined : { candidate: best.candidate, from: best.from, to: best.to };
}

function chooseInitialCandidate(obs: InitialObs, candidates: readonly Candidate[]): { candidate: Candidate; value: string } | undefined {
  let best: { candidate: Candidate; value: string; score: number } | undefined;
  let tied = false;
  const hints = new Set(obs.typeHints);
  for (const candidate of candidates) {
    const value = literalInCandidate(candidate, obs.value);
    if (value === undefined) continue;
    let score = 10;
    if (hints.has(candidate.name)) score += 100;
    if (obs.value.enumName === candidate.name) score += 60;
    if (candidate.discriminant && obs.property && candidate.discriminant === obs.property) score += 30;
    if (LIFECYCLE_NAME.test(candidate.name)) score += 5;
    if (!best || score > best.score) {
      best = { candidate, value, score };
      tied = false;
    } else if (score === best.score) tied = true;
  }
  return !best || tied ? undefined : { candidate: best.candidate, value: best.value };
}

function resolveSwitch(obs: SwitchObs, candidates: readonly Candidate[]): { candidate: Candidate; handled: string[] } | undefined {
  let best: { candidate: Candidate; handled: string[]; score: number } | undefined;
  let tied = false;
  const hints = new Set(obs.typeHints.filter((hint) => hint !== "Record" && hint !== "Map"));
  for (const candidate of candidates) {
    const handled = uniqueSorted(obs.tests.map((test) => literalInCandidate(candidate, test)).filter((value): value is string => value !== undefined));
    if (handled.length < 2) continue;
    if (candidate.discriminant && obs.property && candidate.discriminant !== obs.property) continue;
    let score = handled.length * 10;
    if (hints.has(candidate.name)) score += 100;
    if (candidate.discriminant && obs.property && candidate.discriminant === obs.property) score += 30;
    if (LIFECYCLE_NAME.test(candidate.name)) score += 5;
    if (!best || score > best.score) {
      best = { candidate, handled, score };
      tied = false;
    } else if (score === best.score) tied = true;
  }
  return !best || tied ? undefined : { candidate: best.candidate, handled: best.handled };
}

function sortTransitions(transitions: Iterable<StateMachineTransition>): StateMachineTransition[] {
  const dedup = new Map<string, StateMachineTransition>();
  const before = (a: SourceRef, b: SourceRef) => compare(a.path, b.path) || (a.line ?? 0) - (b.line ?? 0) || (a.column ?? 0) - (b.column ?? 0);
  for (const transition of transitions) {
    const key = [transition.from, transition.to, transition.event ?? ""].join("\0");
    const existing = dedup.get(key);
    if (!existing || before(transition.source, existing.source) < 0) dedup.set(key, transition);
  }
  return [...dedup.values()].sort(
    (a, b) =>
      compare(a.from, b.from) ||
      compare(a.to, b.to) ||
      compare(a.event ?? "", b.event ?? "") ||
      compare(a.source.path, b.source.path) ||
      (a.source.line ?? 0) - (b.source.line ?? 0) ||
      (a.source.column ?? 0) - (b.source.column ?? 0),
  );
}

function sortSourceRefs(refs: Iterable<SourceRef>): SourceRef[] {
  const dedup = new Map<string, SourceRef>();
  for (const source of refs) {
    const key = [source.path, source.line ?? 0, source.column ?? 0, source.symbol ?? ""].join("\0");
    if (!dedup.has(key)) dedup.set(key, source);
  }
  return [...dedup.values()].sort((a, b) => compare(a.path, b.path) || (a.line ?? 0) - (b.line ?? 0) || (a.column ?? 0) - (b.column ?? 0));
}

function lifecycleEvidence(candidate: Candidate, transitions: readonly TransitionObs[]): boolean {
  if (candidate.kind === "discriminated-union" || candidate.discriminant) return true;
  if (LIFECYCLE_NAME.test(candidate.name)) return true;
  return transitions.some((transition) => (transition.property && STATE_PROPERTIES.has(transition.property)) || (transition.subject && STATE_VALUE_NAME.test(transition.subject)));
}

/**
 * Extracts implicit state machines from JS/TS files. Input order does not
 * affect output; paths are expected to be repository-relative, matching the
 * rest of Everdoc's extractors.
 */
export function extractImplicitStateMachines(files: StateMachineSourceFiles): ImplicitStateMachine[] {
  const analyzed = normalizeFiles(files).map((input) => analyzeFile(input));
  const candidates = mergeCandidates(analyzed);
  const transitions = new Map<Candidate, StateMachineTransition[]>();
  const initials = new Map<Candidate, Array<{ value: string; source: SourceRef }>>();
  const switches = new Map<Candidate, NonExhaustiveSwitch[]>();
  const evidence = new Map<Candidate, TransitionObs[]>();

  for (const file of analyzed) {
    // Pre-validate transition tables per (tableId, candidate): a lookup map whose values are
    // mostly non-state strings (e.g. i18n keys or UI labels) is not a state transition table.
    const tableBuckets = new Map<string, Array<{ obs: TransitionObs; chosen: { candidate: Candidate; from: string; to: string } }>>();
    const nonTableMatched: Array<{ obs: TransitionObs; chosen: { candidate: Candidate; from: string; to: string } }> = [];
    for (const obs of file.transitions) {
      const chosen = chooseTransitionCandidate(obs, candidates);
      if (!chosen) continue;
      if (obs.tableId) {
        const key = `${obs.tableId}\0${chosen.candidate.key}`;
        const bucket = tableBuckets.get(key) ?? [];
        bucket.push({ obs, chosen });
        tableBuckets.set(key, bucket);
      } else {
        nonTableMatched.push({ obs, chosen });
      }
    }
    const accepted = [...nonTableMatched];
    for (const bucket of tableBuckets.values()) {
      const candidate = bucket[0]!.chosen.candidate;
      const validCount = bucket.filter((entry) => candidate.stateSet.has(entry.chosen.to)).length;
      if (validCount >= 2 && validCount * 2 >= bucket.length) accepted.push(...bucket);
    }
    for (const { obs, chosen } of accepted) {
      const list = transitions.get(chosen.candidate) ?? [];
      list.push({ from: chosen.from, to: chosen.to, ...(obs.event ? { event: obs.event } : {}), source: obs.source });
      transitions.set(chosen.candidate, list);
      const ev = evidence.get(chosen.candidate) ?? [];
      ev.push(obs);
      evidence.set(chosen.candidate, ev);
    }

    for (const obs of file.initials) {
      const chosen = chooseInitialCandidate(obs, candidates);
      if (!chosen) continue;
      const list = initials.get(chosen.candidate) ?? [];
      list.push({ value: chosen.value, source: obs.source });
      initials.set(chosen.candidate, list);
    }

    for (const obs of file.switches) {
      if (obs.hasDefault) continue;
      const chosen = resolveSwitch(obs, candidates);
      if (!chosen) continue;
      const missing = chosen.candidate.states.filter((state) => !chosen.handled.includes(state));
      if (missing.length === 0) continue;
      const list = switches.get(chosen.candidate) ?? [];
      list.push({ source: obs.source, handledStates: chosen.handled, missingStates: missing });
      switches.set(chosen.candidate, list);
    }
  }

  const machines: ImplicitStateMachine[] = [];
  for (const candidate of candidates) {
    const rawTransitions = transitions.get(candidate) ?? [];
    if (rawTransitions.length < 2) continue;
    if (!lifecycleEvidence(candidate, evidence.get(candidate) ?? [])) continue;
    const sorted = sortTransitions(rawTransitions);
    const validTransitions = sorted.filter((transition) => candidate.stateSet.has(transition.to));
    if (sorted.length < 2 || validTransitions.length === 0) continue;
    const initialStates = uniqueSorted((initials.get(candidate) ?? []).map((item) => item.value).filter((value) => candidate.stateSet.has(value)));
    const incoming = new Set(sorted.map((transition) => transition.to));
    const stateSources: Record<string, SourceRef | undefined> = {};
    for (const state of candidate.states) stateSources[state] = candidate.stateSources.get(state);
    const machine: ImplicitStateMachine = {
      id: machineId(candidate.name, candidate.source.path),
      name: candidate.name,
      states: [...candidate.states],
      stateSources,
      initialStates,
      transitions: sorted,
      unreachableStates: candidate.states.filter((state) => !incoming.has(state) && !initialStates.includes(state)),
      nonExhaustiveSwitches: (switches.get(candidate) ?? []).sort(
        (a, b) => compare(a.source.path, b.source.path) || (a.source.line ?? 0) - (b.source.line ?? 0) || (a.source.column ?? 0) - (b.source.column ?? 0),
      ),
      source: candidate.source,
      ...(candidate.workspace ? { workspace: candidate.workspace } : {}),
    };
    machines.push(machine);
  }
  return machines.sort((a, b) => compare(a.name, b.name) || compare(a.source.path, b.source.path) || (a.source.line ?? 0) - (b.source.line ?? 0));
}

/** Alias with the language in the name, for callers that combine extractor packs. */
export function extractJsStateMachines(files: StateMachineSourceFiles): ImplicitStateMachine[] {
  return extractImplicitStateMachines(files);
}

/** Short alias for the canonical extraction entry point. */
export function extractStateMachines(files: StateMachineSourceFiles): ImplicitStateMachine[] {
  return extractImplicitStateMachines(files);
}

function evidenceText(source: SourceRef, text: string): FindingEvidence {
  return { text, path: source.path, ...(source.line !== undefined ? { line: source.line } : {}) };
}

function auditId(check: string, machine: ImplicitStateMachine, ...parts: string[]): string {
  return `${check}:${machine.id}${parts.length > 0 ? `:${parts.map(idPart).join(":")}` : ""}`;
}

function withWorkspace(finding: Finding, machine: ImplicitStateMachine): Finding {
  if (machine.workspace) finding.workspace = machine.workspace;
  return finding;
}

/**
 * Runs the high-signal state-machine checks. The unreachable-state check is
 * deliberately gated on at least three observed transitions, so a partially
 * analyzed or externally driven machine is not reported as broken merely
 * because extraction saw only one edge.
 */
export function auditStateMachines(machines: readonly ImplicitStateMachine[]): Finding[] {
  const findings: Finding[] = [];
  for (const machine of machines) {
    const declared = new Set(machine.states);

    const invalidByTarget = new Map<string, StateMachineTransition[]>();
    for (const transition of machine.transitions) {
      if (declared.has(transition.to)) continue;
      const list = invalidByTarget.get(transition.to) ?? [];
      list.push(transition);
      invalidByTarget.set(transition.to, list);
    }
    for (const target of [...invalidByTarget.keys()].sort(compare)) {
      const occurrences = sortTransitions(invalidByTarget.get(target) ?? []);
      const first = occurrences[0] as StateMachineTransition;
      const nearest = [...machine.states].sort((a, b) => editDistance(a, target) - editDistance(b, target) || compare(a, b))[0];
      findings.push(
        withWorkspace(
          {
            id: auditId("state-machine/invalid-transition-target", machine, target),
            check: "state-machine/invalid-transition-target",
            tier: "defect",
            basis: "proven",
            severity: "error",
            title: `Invalid transition target "${target}" in ${machine.name}`,
            why: `A statically written transition targets "${target}", which is not one of the declared states of ${machine.name}.${nearest ? ` The closest declared state is "${nearest}".` : ""}`,
            fix: nearest ? `Replace "${target}" with "${nearest}" if this is a typo, or add "${target}" to the declared state union.` : `Add "${target}" to the declared state union or correct the transition target.`,
            location: first.source,
            evidence: [
              ...occurrences.slice(0, 10).map((transition) => evidenceText(transition.source, `${transition.from} → ${transition.to}`)),
              evidenceText(machine.source, `${machine.name} declares ${machine.states.length} states`),
            ],
          },
          machine,
        ),
      );
    }

    for (const item of machine.nonExhaustiveSwitches) {
      findings.push(
        withWorkspace(
          {
            id: auditId("state-machine/non-exhaustive-switch", machine, item.source.path, String(item.source.line ?? 0)),
            check: "state-machine/non-exhaustive-switch",
            tier: "defect",
            basis: "proven",
            severity: "error",
            title: `Non-exhaustive switch over ${machine.name}`,
            why: `This switch handles ${item.handledStates.length} states of ${machine.name} without a default branch but omits ${item.missingStates.map((state) => `"${state}"`).join(", ")}.`,
            fix: "Add the missing cases, or add a default branch that deliberately handles the remaining states.",
            location: item.source,
            evidence: [
              evidenceText(item.source, `handles ${item.handledStates.map((state) => `"${state}"`).join(", ")}`),
              evidenceText(machine.source, `${machine.name} also declares ${item.missingStates.map((state) => `"${state}"`).join(", ")}`),
            ],
          },
          machine,
        ),
      );
    }

    if (machine.transitions.length >= 3) {
      const incoming = new Set(machine.transitions.map((transition) => transition.to));
      const initial = new Set(machine.initialStates);
      for (const state of machine.states) {
        if (incoming.has(state) || initial.has(state)) continue;
        const location = machine.stateSources[state] ?? machine.source;
        findings.push(
          withWorkspace(
            {
              id: auditId("state-machine/unreachable-state", machine, state),
              check: "state-machine/unreachable-state",
              tier: "risk",
              basis: "proven",
              severity: "warning",
              title: `Unreachable state "${state}" in ${machine.name}`,
              why: `"${state}" is declared in ${machine.name}, but none of the ${machine.transitions.length} statically observed transitions targets it and it is never constructed as an initial state.`,
              fix: `Add the missing transition or initialization for "${state}", or remove it from the declared state union if it is obsolete.`,
              location,
              evidence: [evidenceText(location, `"${state}" is declared here`), ...machine.transitions.slice(0, 10).map((transition) => evidenceText(transition.source, `${transition.from} → ${transition.to}`))],
            },
            machine,
          ),
        );
      }
    }
  }
  return findings.sort((a, b) => compare(a.id, b.id));
}

/** Small deterministic Levenshtein distance used only to suggest the nearest declared state. */
function editDistance(a: string, b: string): number {
  let row = Array.from({ length: b.length + 1 }, (_, index) => index);
  for (let i = 1; i <= a.length; i++) {
    const next = [i];
    for (let j = 1; j <= b.length; j++) {
      next[j] = Math.min((row[j] as number) + 1, (next[j - 1] as number) + 1, (row[j - 1] as number) + (a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1));
    }
    row = next;
  }
  return row[b.length] as number;
}

function mermaidEscape(text: string): string {
  return text.replace(/"/g, "#quot;").replace(/\r?\n/g, " ");
}

function mermaidEvent(text: string): string {
  return mermaidEscape(text).replace(/:/g, "#58;").replace(/;/g, "#59;");
}

function mermaidIds(states: readonly string[]): { aliases: Map<string, string>; declarations: string[] } {
  const aliases = new Map<string, string>();
  const used = new Set<string>();
  const declarations: string[] = [];
  let synthetic = 0;
  for (const state of states) {
    let alias: string;
    if (/^[A-Za-z_][A-Za-z0-9_]*$/.test(state) && !used.has(state)) {
      alias = state;
    } else {
      alias = `sm${synthetic++}`;
      while (used.has(alias) || states.includes(alias)) alias = `sm${synthetic++}`;
      declarations.push(`    state "${mermaidEscape(state)}" as ${alias}`);
    }
    aliases.set(state, alias);
    used.add(alias);
  }
  return { aliases, declarations };
}

/**
 * Renders a deterministic Mermaid `stateDiagram-v2`. Only extracted states,
 * initials, and transitions are emitted; final states are never guessed.
 */
export function renderStateMachineMermaid(machine: ImplicitStateMachine): string {
  const endpointNames = uniqueSorted([...machine.states, ...machine.transitions.flatMap((transition) => [transition.from, transition.to])]);
  const { aliases, declarations } = mermaidIds(endpointNames);
  const lines = ["stateDiagram-v2", ...declarations];
  for (const state of uniqueSorted(machine.initialStates).filter((state) => aliases.has(state))) {
    lines.push(`    [*] --> ${aliases.get(state)}`);
  }
  const edges = new Map<string, string>();
  for (const transition of sortTransitions(machine.transitions)) {
    const from = aliases.get(transition.from);
    const to = aliases.get(transition.to);
    if (!from || !to) continue;
    const key = `${transition.from}\0${transition.to}\0${transition.event ?? ""}`;
    if (!edges.has(key)) edges.set(key, `    ${from} --> ${to}${transition.event ? ` : ${mermaidEvent(transition.event)}` : ""}`);
  }
  lines.push(...[...edges.entries()].sort((a, b) => compare(a[0], b[0])).map(([, line]) => line));
  return `${lines.join("\n")}\n`;
}

const JS_TS_SOURCE = /\.[cm]?[jt]sx?$/;

/**
 * Checks forwarded into snapshot findings. Non-exhaustive switches and unreachable states stay available
 * through {@link auditStateMachines}, but without a type checker and whole-program dataflow they misfire on
 * real repositories (and `tsc`/`rustc` already check exhaustiveness), so only proven invalid targets are reported.
 */
const REPORTED_CHECKS: ReadonlySet<string> = new Set(["state-machine/invalid-transition-target"]);

/** Built-in extractor reporting proven implicit state-machine defects in analyzed JS/TS files. */
export const stateMachinesExtractor = defineExtractor({
  name: "state-machines",
  version: "1",
  description: "Implicit state-machine transitions and proven invalid-transition checks for JS/TS",
  async link(ctx) {
    if (!ctx.addFinding) return;
    const sources: StateMachineSourceFile[] = [];
    for (const path of ctx.files) {
      if (!JS_TS_SOURCE.test(path)) continue;
      try {
        const text = await ctx.readFile(path);
        const workspace = ctx.workspaceOf(path);
        sources.push({ path, text, ...(workspace ? { workspace } : {}) });
      } catch {
        // Skip unreadable files.
      }
    }
    if (sources.length === 0) return;
    const machines = extractImplicitStateMachines(sources);
    for (const finding of auditStateMachines(machines)) {
      if (!REPORTED_CHECKS.has(finding.check)) continue;
      const workspace = finding.workspace ?? ctx.workspaceOf(finding.location.path);
      ctx.addFinding({ ...finding, ...(workspace ? { workspace } : {}) });
    }
  },
});
