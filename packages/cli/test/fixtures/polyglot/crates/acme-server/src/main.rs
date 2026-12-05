mod cli;
mod daemon;
mod mcp;
mod routes;

use clap::Parser;

#[tokio::main]
async fn main() {
    let cli = cli::Cli::parse();
    match cli.command {
        cli::Command::Serve(args) => routes::serve(args.port).await,
        cli::Command::Todo(command) => daemon::run_todo(command),
        cli::Command::Mcp => mcp::run(),
    }
}
