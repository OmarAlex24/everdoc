use acme_proto::{Todo, API_PREFIX};
use axum::routing::get;
use axum::Router;

/// The HTTP API.
pub fn router() -> Router {
    Router::new().route("/health", get(health)).nest(API_PREFIX, api())
}

fn api() -> Router {
    Router::new()
        .route("/todos", get(list_todos).post(create_todo))
        .route("/todos/{id}", get(get_todo).delete(delete_todo))
}

pub async fn serve(port: u16) {
    let database = std::env::var("DATABASE_URL").expect("DATABASE_URL must be set");
    let level = std::env::var("ACME_LOG").unwrap_or("info".to_string());
    let _ = (database, level, port, router());
}

async fn health() -> &'static str {
    "ok"
}

async fn list_todos() -> Vec<Todo> {
    load_todos()
}

async fn create_todo() {
    store_todo();
}

async fn get_todo() {}

async fn delete_todo() {
    let _ = std::process::Command::new("git").args(["rev-parse", "HEAD"]).output();
}

fn load_todos() -> Vec<Todo> {
    Vec::new()
}

fn store_todo() {}
