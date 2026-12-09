import type { FindingCandidate, StateMachine } from "@everdoc/ir";
import { createMemoryFactStore, resolveConfig } from "@everdoc/sdk";
import { describe, expect, it } from "vitest";
import { renderStateMachineDiagram } from "@everdoc/ir";
import { auditStateMachines, extractImplicitStateMachines, stateMachinesExtractor, type ImplicitStateMachine } from "../src/index.js";

function machine(machines: readonly ImplicitStateMachine[], name: string): ImplicitStateMachine {
  const found = machines.find((item) => item.name === name);
  expect(found, `expected machine ${name}`).toBeDefined();
  return found as ImplicitStateMachine;
}

function transitions(item: ImplicitStateMachine): Array<[string, string, string | undefined]> {
  return item.transitions.map((transition) => [transition.from, transition.to, transition.event]);
}

describe("JavaScript/TypeScript implicit state machines", () => {
  it("extracts switch reducer transitions and event labels from a string union", () => {
    const machines = extractImplicitStateMachines({
      "src/run-machine.ts": `
        export type RunStatus = "idle" | "running" | "paused" | "completed" | "failed";
        export function reduce(state: RunStatus, event: { type: string }): RunStatus {
          switch (state) {
            case "idle":
              if (event.type === "start") return "running";
              return "idle";
            case "running":
              if (event.type === "pause") return "paused";
              if (event.type === "finish") return "completed";
              return "failed";
            case "paused":
              if (event.type === "resume") return "running";
              return "paused";
            default:
              return state;
          }
        }
      `,
    });
    const run = machine(machines, "RunStatus");
    expect(run.states).toEqual(["completed", "failed", "idle", "paused", "running"]);
    expect(transitions(run)).toEqual([
      ["idle", "idle", undefined],
      ["idle", "running", "start"],
      ["paused", "paused", undefined],
      ["paused", "running", "resume"],
      ["running", "completed", "finish"],
      ["running", "failed", undefined],
      ["running", "paused", "pause"],
    ]);
  });

  it("extracts object-returning discriminated-union transitions", () => {
    const machines = extractImplicitStateMachines({
      "src/job-state.ts": `
        export type JobState =
          | { status: "idle" }
          | { status: "running"; jobId: string }
          | { status: "completed" }
          | { status: "failed"; reason: string };
        export function transition(job: JobState, event: { type: string }): JobState {
          switch (job.status) {
            case "idle":
              if (event.type === "enqueue") return { ...job, status: "running" };
              return job;
            case "running":
              if (event.type === "finish") return { ...job, status: "completed" };
              if (event.type === "fail") return { ...job, status: "failed" };
              return job;
            default:
              return job;
          }
        }
      `,
    });
    const job = machine(machines, "JobState");
    expect(job.states).toEqual(["completed", "failed", "idle", "running"]);
    expect(transitions(job)).toEqual([
      ["idle", "running", "enqueue"],
      ["running", "completed", "finish"],
      ["running", "failed", "fail"],
    ]);
  });

  it("extracts positive and negative if-guarded assignments and setter calls", () => {
    const machines = extractImplicitStateMachines({
      "src/download-state.ts": `
        export type DownloadStatus = "idle" | "running" | "paused" | "done";
        export class Download {
          status: DownloadStatus = "idle";
          start() {
            if (this.status !== "idle") return;
            this.status = "running";
          }
          pause() {
            if (this.status === "running") {
              this.setStatus("paused");
            }
          }
          finish() {
            if (this.status === "running") this.status = "done";
          }
          private setStatus(status: DownloadStatus) { this.status = status; }
        }
      `,
    });
    const download = machine(machines, "DownloadStatus");
    expect(transitions(download)).toEqual([
      ["idle", "running", undefined],
      ["running", "done", undefined],
      ["running", "paused", undefined],
    ]);
    expect(download.initialStates).toEqual(["idle"]);
  });

  it("extracts explicit object and Map transition tables", () => {
    const machines = extractImplicitStateMachines({
      "src/task-transitions.ts": `
        export type TaskStatus = "idle" | "running" | "review" | "done";
        export const TASK_TRANSITIONS: Record<TaskStatus, readonly TaskStatus[]> = {
          idle: ["running"],
          running: ["review"],
          review: ["done"],
          done: [],
        };
        export const TASK_MAP = new Map<TaskStatus, TaskStatus[]>([
          ["idle", ["running"]],
          ["review", ["done"]],
        ]);
      `,
    });
    const task = machine(machines, "TaskStatus");
    expect(transitions(task)).toEqual([
      ["idle", "running", undefined],
      ["review", "done", undefined],
      ["running", "review", undefined],
    ]);
  });

  it("tracks non-exhaustive switches only when there is no default branch", () => {
    const files = {
      "src/payment-state.ts": `
        export type PaymentStatus = "idle" | "authorized" | "captured" | "refunded";
        export function next(status: PaymentStatus): PaymentStatus {
          if (status !== "idle") return status;
          return "authorized";
        }
        export function capture(status: PaymentStatus): PaymentStatus {
          if (status !== "authorized") return status;
          return "captured";
        }
        export function label(status: PaymentStatus) {
          switch (status) {
            case "idle": return "Idle";
            case "authorized": return "Authorized";
          }
        }
        export function labelWithDefault(status: PaymentStatus) {
          switch (status) {
            case "idle": return "Idle";
            case "authorized": return "Authorized";
            default: return "Other";
          }
        }
      `,
    };
    const payment = machine(extractImplicitStateMachines(files), "PaymentStatus");
    expect(payment.nonExhaustiveSwitches).toHaveLength(1);
    expect(payment.nonExhaustiveSwitches[0]).toMatchObject({ handledStates: ["authorized", "idle"], missingStates: ["captured", "refunded"] });
  });

  it("reports unreachable states, but never initial states", () => {
    const machines = extractImplicitStateMachines({
      "src/order-state.ts": `
        export type OrderStatus = "idle" | "placed" | "paid" | "shipped" | "cancelled";
        export const initialOrder: { status: OrderStatus } = { status: "idle" };
        export function advance(status: OrderStatus): OrderStatus {
          switch (status) {
            case "idle": return "placed";
            case "placed": return "paid";
            case "paid": return "shipped";
            default: return status;
          }
        }
      `,
    });
    const order = machine(machines, "OrderStatus");
    expect(order.initialStates).toEqual(["idle"]);
    expect(order.unreachableStates).toEqual(["cancelled"]);
    const findings = auditStateMachines([order]);
    const unreachable = findings.filter((finding) => finding.check === "state-machine/unreachable-state");
    expect(unreachable).toHaveLength(1);
    expect(unreachable[0]).toMatchObject({ tier: "risk", basis: "proven", severity: "warning", location: { path: "src/order-state.ts" } });
    expect(unreachable[0]?.title).toContain("cancelled");
    expect(findings.some((finding) => finding.title.includes("idle"))).toBe(false);
  });

  it("reports invalid transition-table targets without inventing them as declared states", () => {
    const machines = extractImplicitStateMachines({
      "src/ticket-transitions.ts": `
        export type TicketStatus = "open" | "closed" | "cancelled" | "archived";
        export const TICKET_TRANSITIONS: Record<TicketStatus, TicketStatus[]> = {
          open: ["closed"],
          closed: ["archived"],
          archived: ["cancled"],
          cancelled: [],
        };
      `,
    });
    const ticket = machine(machines, "TicketStatus");
    expect(ticket.states).not.toContain("cancled");
    const invalid = auditStateMachines([ticket]).filter((finding) => finding.check === "state-machine/invalid-transition-target");
    expect(invalid).toHaveLength(1);
    expect(invalid[0]).toMatchObject({ tier: "defect", basis: "proven", severity: "error" });
    expect(invalid[0]?.title).toContain("cancled");
    expect(invalid[0]?.why).toContain("cancelled");
  });

  it("reports an invalid target written by a guarded assignment", () => {
    const machines = extractImplicitStateMachines({
      "src/guarded-typo.ts": `
        export type GuardedStatus = "idle" | "running" | "cancelled";
        export function step(status: GuardedStatus): GuardedStatus {
          if (status === "idle") status = "running";
          if (status === "running") status = "cancled";
          return status;
        }
      `,
    });
    const guarded = machine(machines, "GuardedStatus");
    expect(transitions(guarded)).toEqual([
      ["idle", "running", undefined],
      ["running", "cancled", undefined],
    ]);
    const invalid = auditStateMachines([guarded]).filter((finding) => finding.check === "state-machine/invalid-transition-target");
    expect(invalid).toHaveLength(1);
    expect(invalid[0]?.why).toContain("cancelled");
  });

  it("reads events from nested event switches and constructor initialization", () => {
    const machines = extractImplicitStateMachines({
      "src/nested-machine.ts": `
        export type NestedStatus = "idle" | "running" | "done";
        export class Runner {
          status: NestedStatus;
          constructor() { this.status = "idle"; }
          reduce(event: { type: string }) {
            switch (this.status) {
              case "idle":
                switch (event.type) {
                  case "start": this.status = "running"; break;
                }
                break;
              case "running":
                switch (event.type) {
                  case "finish": this.status = "done"; break;
                }
                break;
            }
          }
        }
      `,
    });
    const nested = machine(machines, "NestedStatus");
    expect(transitions(nested)).toEqual([
      ["idle", "running", "start"],
      ["running", "done", "finish"],
    ]);
    expect(nested.initialStates).toEqual(["idle"]);
    expect(auditStateMachines([nested]).some((finding) => finding.check === "state-machine/unreachable-state")).toBe(false);
  });

  it("extracts const arrays, Schema literals, and TypeScript enums", () => {
    const machines = extractImplicitStateMachines({
      "src/machines.ts": `
        import * as Schema from "effect/Schema";
        export const UPLOAD_STATES = ["idle", "uploading", "done", "failed"] as const;
        export const SessionStatus = Schema.Literal("anonymous", "active", "expired");
        export enum ConnectionStatus { Idle = "idle", Connecting = "connecting", Connected = "connected", Failed = "failed" }
        export function upload(state: string) {
          if (state !== "idle") return state;
          return "uploading";
        }
        export function finishUpload(state: string) {
          if (state !== "uploading") return state;
          return "done";
        }
        export function session(state: string) {
          if (state === "anonymous") return "active";
          if (state === "active") return "expired";
          return state;
        }
        export function connect(state: ConnectionStatus) {
          if (state === ConnectionStatus.Idle) return ConnectionStatus.Connecting;
          if (state === ConnectionStatus.Connecting) return ConnectionStatus.Connected;
          return state;
        }
      `,
    });
    expect(machine(machines, "UPLOAD_STATES").transitions.length).toBeGreaterThanOrEqual(2);
    expect(machine(machines, "SessionStatus").transitions.length).toBeGreaterThanOrEqual(2);
    expect(transitions(machine(machines, "ConnectionStatus"))).toEqual([
      ["connecting", "connected", undefined],
      ["idle", "connecting", undefined],
    ]);
  });

  it("does not extract theme/config unions with no observed transitions", () => {
    const machines = extractImplicitStateMachines({
      "src/config.ts": `
        export type ThemeMode = "light" | "dark" | "system";
        export type SortDirection = "asc" | "desc" | "none";
        export const THEME = { mode: "dark" as ThemeMode };
        export function themeLabel(mode: ThemeMode) {
          switch (mode) {
            case "light": return "Light";
            case "dark": return "Dark";
            default: return "System";
          }
        }
      `,
    });
    expect(machines).toEqual([]);
  });

  it("renders deterministic valid stateDiagram-v2 Mermaid", () => {
    const item = machine(
      extractImplicitStateMachines({
        "src/render-state.ts": `
          export type RenderStatus = "idle" | "in progress" | "done";
          export const initial = "idle";
          export function reduce(state: RenderStatus): RenderStatus {
            if (state === "idle") return "in progress";
            if (state === "in progress") return "done";
            return state;
          }
        `,
      }),
      "RenderStatus",
    );
    const first = renderStateMachineDiagram(item);
    const second = renderStateMachineDiagram(item);
    expect(first).toBe(second);
    expect(first).toMatchInlineSnapshot(`
      "stateDiagram-v2
          state "in progress" as sm0
          [*] --> idle
          idle --> sm0
          sm0 --> done
      "
    `);
  });

  it("ignores kind-tagged data unions unless the type name denotes a lifecycle", () => {
    const machines = extractImplicitStateMachines({
      "src/ast.ts": `
        export type ValueNode = { kind: "literal" } | { kind: "object" } | { kind: "array" } | { kind: "ref" };
        export function normalize(node: ValueNode): ValueNode {
          switch (node.kind) {
            case "literal": return { kind: "object" };
            case "object": return { kind: "array" };
            default: return node;
          }
        }
        export type ConnectionState = { kind: "idle" } | { kind: "connecting" } | { kind: "ready" };
        export function step(s: ConnectionState): ConnectionState {
          switch (s.kind) {
            case "idle": return { kind: "connecting" };
            case "connecting": return { kind: "ready" };
            case "ready": return s;
          }
        }
      `,
    });
    expect(machines.map((m) => m.name)).toEqual(["ConnectionState"]);
  });

  it("ignores i18n and label lookup maps instead of reporting invalid transition targets", () => {
    const machines = extractImplicitStateMachines({
      "src/permissions.ts": `
        export type Permission = "fill" | "inject" | "totp" | "update" | "delete";
        export const PERM_LABELS: Record<Permission, string> = {
          fill: "perm_fill",
          inject: "perm_inject",
          totp: "perm_totp",
          update: "perm_update",
          delete: "perm_delete",
        };
        export const NEXT_LABELS = {
          fill: "want_fill",
          inject: "want_inject",
          totp: "want_totp",
        };
      `,
    });
    expect(machines).toEqual([]);
    expect(auditStateMachines(machines)).toEqual([]);
  });
});

describe("state-machine snapshot findings", () => {
  it("forwards only proven invalid transition targets; heuristic switch and reachability checks stay audit-only", async () => {
    const files: Record<string, string> = {
      "src/order-state.ts": `
        export type OrderStatus = "idle" | "placed" | "paid" | "shipped" | "cancelled";
        export const initialOrder: { status: OrderStatus } = { status: "idle" };
        export function advance(status: OrderStatus): OrderStatus {
          switch (status) {
            case "idle": return "placed";
            case "placed": return "paid";
            case "paid": return "shipped";
          }
          return status;
        }
      `,
      "src/ticket-transitions.ts": `
        export type TicketStatus = "open" | "closed" | "cancelled" | "archived";
        export const TICKET_TRANSITIONS: Record<TicketStatus, TicketStatus[]> = {
          open: ["closed"],
          closed: ["archived"],
          archived: ["cancled"],
          cancelled: [],
        };
      `,
    };
    const audited = new Set(auditStateMachines(extractImplicitStateMachines(files)).map((finding) => finding.check));
    expect(audited).toContain("state-machine/unreachable-state");
    expect(audited).toContain("state-machine/invalid-transition-target");

    const findings: FindingCandidate[] = [];
    const machines: StateMachine[] = [];
    await stateMachinesExtractor.link?.({
      config: resolveConfig({ repo: { url: "https://github.com/acme/orders" } }),
      facts: createMemoryFactStore([]),
      workspaces: [],
      files: Object.keys(files),
      workspaceOf: () => undefined,
      readFile: async (path) => files[path] ?? "",
      addFinding: (finding) => findings.push(finding),
      addStateMachine: (machine) => machines.push(machine),
      addEntity: () => {},
      addLink: () => {},
      addNode: () => {},
      addEdge: () => {},
      addFlow: () => {},
      addImport: () => {},
      report: () => {},
    });
    expect([...new Set(findings.map((finding) => finding.check))]).toEqual(["state-machine/invalid-transition-target"]);
    expect(machines.map((machine) => machine.name).sort()).toEqual(["OrderStatus", "TicketStatus"]);
    expect(machines[0]?.id).toMatch(/^state-machine:/);
    expect(machines.find((machine) => machine.name === "OrderStatus")?.transitions).toContainEqual(expect.objectContaining({ from: "idle", to: "placed" }));
  });
});
