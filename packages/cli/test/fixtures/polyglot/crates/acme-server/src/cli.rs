//! Command-line syntax of `acme`.

use clap::{Args, Parser, Subcommand};

/// Default port of `acme serve`.
pub const DEFAULT_PORT: u16 = 8080;

/// Acme: todos for people and agents.
#[derive(Debug, Parser)]
#[command(name = "acme", version)]
pub struct Cli {
    /// Print more details.
    #[arg(long, short, global = true)]
    pub verbose: bool,

    /// API token for the hosted service.
    #[arg(long, env = "ACME_TOKEN")]
    pub token: Option<String>,

    #[command(subcommand)]
    pub command: Command,
}

#[derive(Debug, Subcommand)]
pub enum Command {
    /// Start the HTTP server.
    Serve(ServeArgs),
    /// Manage todos.
    #[command(subcommand)]
    Todo(TodoCommand),
    /// Run the MCP server over stdio.
    Mcp,
}

#[derive(Debug, Args)]
pub struct ServeArgs {
    /// Port to listen on.
    #[arg(long, short, env = "ACME_PORT", default_value_t = DEFAULT_PORT)]
    pub port: u16,
    /// Address to bind.
    #[arg(long)]
    pub bind: Option<String>,
}

#[derive(Debug, Subcommand)]
pub enum TodoCommand {
    /// Add a todo.
    Add {
        /// Title of the todo.
        title: String,
        /// Mark it done.
        #[arg(long)]
        done: bool,
    },
    /// List todos.
    #[command(alias = "ls")]
    List,
}
