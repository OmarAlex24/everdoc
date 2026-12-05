//! Wire protocol of the Acme daemon: one JSON request per line.

use serde::{Deserialize, Serialize};

/// Prefix of every versioned HTTP endpoint.
pub const API_PREFIX: &str = "/api/v1";

/// What a client asks the daemon for.
#[derive(Debug, Serialize, Deserialize)]
#[serde(tag = "op", rename_all = "snake_case")]
pub enum Request {
    /// List the todos of a project.
    ListTodos {
        /// Only this project.
        project: Option<String>,
    },
    /// Add a todo.
    AddTodo { title: String, done: bool },
    /// Liveness check.
    Ping,
}

/// A todo item.
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Todo {
    pub id: u64,
    /// What to do.
    pub title: String,
    #[serde(default)]
    pub done: bool,
    pub due_date: Option<String>,
}

#[cfg(test)]
mod tests {
    #[test]
    fn hidden() {
        let _ = std::env::var("NOT_EXTRACTED");
    }
}
