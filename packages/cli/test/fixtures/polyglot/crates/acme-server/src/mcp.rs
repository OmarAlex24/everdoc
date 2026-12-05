use serde_json::{json, Value};

const SEARCH_TOOL: &str = "search_todos";

fn tools() -> Value {
    json!([
        { "name": SEARCH_TOOL, "description": "Find todos by text.", "inputSchema": { "type": "object", "properties": { "query": { "type": "string", "description": "text to look for" }, "limit": { "type": "integer" } }, "required": ["query"] } },
        { "name": "complete_todo", "description": "Mark a todo done.", "inputSchema": { "type": "object", "properties": { "id": { "type": "integer" } }, "required": ["id"] } }
    ])
}

fn call(method: &str, name: &str) -> Value {
    match method {
        "tools/list" => tools(),
        "tools/call" => match name {
            "search_todos" => search(),
            "complete_todo" => complete(),
            _ => Value::Null,
        },
        _ => Value::Null,
    }
}

fn search() -> Value {
    json!([])
}

fn complete() -> Value {
    json!({ "ok": true })
}

pub fn run() {
    let _ = call("tools/call", "search_todos");
}
