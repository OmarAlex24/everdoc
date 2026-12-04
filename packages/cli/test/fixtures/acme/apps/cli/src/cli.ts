import { Command } from "commander";

const program = new Command("acme").description("Acme command line");

program
  .command("serve")
  .description("Start the API server")
  .option("-p, --port <number>", "Port to listen on", "3000")
  .option("--verbose", "Log every request")
  .action((options) => console.log("serving", options));

program
  .command("migrate <dir>")
  .description("Apply database migrations")
  .action((dir) => console.log("migrating", dir));

program.parse();
