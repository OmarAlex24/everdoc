use crate::cli::TodoCommand;
use acme_proto::Request;

/// Dispatches one daemon request.
pub fn handle(request: Request) -> String {
    match request {
        Request::ListTodos { project } => list_todos(project),
        Request::AddTodo { title, .. } => add_todo(title),
        Request::Ping => pong(),
    }
}

/// `acme todo ...`: sends a request to the daemon.
pub fn run_todo(command: TodoCommand) {
    let request = match command {
        TodoCommand::Add { title, done } => Request::AddTodo { title, done },
        TodoCommand::List => Request::ListTodos { project: None },
    };
    send(request);
}

fn send(request: Request) {
    let _ = handle(request);
}

fn list_todos(project: Option<String>) -> String {
    project.unwrap_or_default()
}

fn add_todo(title: String) -> String {
    title
}

fn pong() -> String {
    String::from("pong")
}
