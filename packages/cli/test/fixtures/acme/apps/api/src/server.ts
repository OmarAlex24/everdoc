import { spawn } from "node:child_process";
import express from "express";
import { API_ROUTES } from "@acme/contracts";
import { listUsers, getUser, createUser } from "./users.ts";

const app = express();
const port = Number(process.env.PORT ?? 3000);
const { DATABASE_URL, LOG_LEVEL = "info" } = process.env;

app.get(API_ROUTES.users, listUsers);
app.get(API_ROUTES.user, getUser);
app.post(API_ROUTES.users, createUser);
app.delete(`${API_ROUTES.users}/:id`, (_req, res) => res.status(204).end());

export function backup() {
  return spawn("git", ["bundle", "create", "backup.bundle", "--all"]);
}

app.listen(port, () => console.log(`listening on ${port} (${DATABASE_URL ? "db" : "memory"}, ${LOG_LEVEL})`));
