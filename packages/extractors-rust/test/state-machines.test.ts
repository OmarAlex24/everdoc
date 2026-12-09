import { describe, expect, it } from "vitest";
import type { StateMachine } from "@everdoc/ir";
import { createMemoryFactStore, resolveConfig } from "@everdoc/sdk";
import { extractRustStateMachines, rustStateMachinesExtractor, type ImplicitStateMachine } from "../src/index.js";

function machine(machines: readonly ImplicitStateMachine[], name: string): ImplicitStateMachine {
  const found = machines.find((item) => item.name === name);
  expect(found, `expected machine ${name}`).toBeDefined();
  return found as ImplicitStateMachine;
}

function transitions(item: ImplicitStateMachine): Array<[string, string]> {
  return item.transitions.map((transition) => [transition.from, transition.to]);
}

describe("Rust implicit state machines", () => {
  it("extracts enum transitions from match arms", () => {
    const machines = extractRustStateMachines({
      "src/connection.rs": `
        pub enum ConnectionState {
          Idle,
          Connecting,
          Connected,
          Failed,
        }
        impl ConnectionState {
          pub fn next(&self) -> Self {
            match self {
              ConnectionState::Idle => ConnectionState::Connecting,
              ConnectionState::Connecting => ConnectionState::Connected,
              ConnectionState::Connected => ConnectionState::Connected,
              ConnectionState::Failed => ConnectionState::Failed,
            }
          }
        }
      `,
    });
    const connection = machine(machines, "ConnectionState");
    expect(connection.states).toEqual(["Connected", "Connecting", "Failed", "Idle"]);
    expect(transitions(connection)).toEqual([
      ["Connected", "Connected"],
      ["Connecting", "Connected"],
      ["Failed", "Failed"],
      ["Idle", "Connecting"],
    ]);
  });

  it("resolves Self variants, detects unreachable states, and honors #[default]", () => {
    const machines = extractRustStateMachines({
      "src/job.rs": `
        #[derive(Default)]
        pub enum JobStatus {
          #[default]
          Idle,
          Running,
          Complete,
          Cancelled,
        }
        impl JobStatus {
          pub fn advance(&self) -> Self {
            match self {
              Self::Idle => Self::Running,
              Self::Running => Self::Complete,
              Self::Complete => Self::Complete,
              Self::Cancelled => panic!("cancelled jobs are terminal"),
            }
          }
        }
      `,
    });
    const job = machine(machines, "JobStatus");
    expect(job.initialStates).toEqual(["Idle"]);
    expect(transitions(job)).toEqual([
      ["Complete", "Complete"],
      ["Idle", "Running"],
      ["Running", "Complete"],
    ]);
    expect(job.unreachableStates).toEqual(["Cancelled"]);
    expect(job.unreachableStates).not.toContain("Idle");
  });

  it("supports bare imported variants without extracting enums that lack transitions", () => {
    const machines = extractRustStateMachines({
      "src/session.rs": `
        use crate::session::SessionState::*;
        pub enum SessionState {
          Anonymous,
          Active,
          Expired,
        }
        pub enum TransportKind {
          Tcp,
          Quic,
          Websocket,
        }
        pub fn step(state: SessionState) -> SessionState {
          match state {
            Anonymous => SessionState::Active,
            Active => SessionState::Expired,
            Expired => SessionState::Expired,
          }
        }
        pub fn transport(kind: TransportKind) -> &'static str {
          match kind {
            TransportKind::Tcp => "tcp",
            TransportKind::Quic => "quic",
            TransportKind::Websocket => "websocket",
          }
        }
      `,
    });
    const session = machine(machines, "SessionState");
    expect(transitions(session)).toEqual([
      ["Active", "Expired"],
      ["Anonymous", "Active"],
      ["Expired", "Expired"],
    ]);
    expect(machines.some((item) => item.name === "TransportKind")).toBe(false);
  });

  it("is deterministic across input object key order", () => {
    const source = `
      pub enum Phase {
        Idle,
        Running,
        Done,
      }
      impl Phase {
        fn next(&self) -> Self {
          match self {
            Phase::Idle => Phase::Running,
            Phase::Running => Phase::Done,
            Phase::Done => Phase::Done,
          }
        }
      }
    `;
    const a = extractRustStateMachines({ "src/a.rs": source, "src/z.rs": "pub enum Unused { A, B, C }" });
    const b = extractRustStateMachines({ "src/z.rs": "pub enum Unused { A, B, C }", "src/a.rs": source });
    expect(a).toEqual(b);
  });

  it("emits canonical state-machine IR through the extractor link hook", async () => {
    const files = {
      "src/phase.rs": `
        pub enum Phase { Idle, Running, Done }
        impl Phase {
          fn next(&self) -> Self {
            match self { Phase::Idle => Phase::Running, Phase::Running => Phase::Done, Phase::Done => Phase::Done }
          }
        }
      `,
    };
    const machines: StateMachine[] = [];
    await rustStateMachinesExtractor.link?.({
      config: resolveConfig({ repo: { url: "https://github.com/acme/widgets" } }),
      facts: createMemoryFactStore([]),
      workspaces: [],
      files: Object.keys(files),
      workspaceOf: () => undefined,
      readFile: async (path) => files[path as keyof typeof files] ?? "",
      addEntity: () => {},
      addLink: () => {},
      addNode: () => {},
      addEdge: () => {},
      addFlow: () => {},
      addImport: () => {},
      addStateMachine: (machine) => machines.push(machine),
      report: () => {},
    });
    expect(machines).toHaveLength(1);
    expect(machines[0]).toMatchObject({ name: "Phase", states: ["Done", "Idle", "Running"] });
    expect(machines[0]?.id).toMatch(/^state-machine:/);
  });

  it("ignores non-lifecycle Rust enums such as Request or ErrorCode", () => {
    const machines = extractRustStateMachines({
      "src/protocol.rs": `
        pub enum ErrorCode {
          NotFound,
          Unauthorized,
          Internal,
          Expired,
        }
        pub fn map_error(code: ErrorCode) -> ErrorCode {
          match code {
            ErrorCode::NotFound => ErrorCode::Internal,
            ErrorCode::Unauthorized => ErrorCode::Expired,
            _ => ErrorCode::Internal,
          }
        }
      `,
    });
    expect(machines).toEqual([]);
  });
});
