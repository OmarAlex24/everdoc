import type { Request, Response } from "express";
import { CreateUserInput } from "@acme/contracts";
import { findUsers, saveUser } from "./db.ts";

export function listUsers(_req: Request, res: Response) {
  res.json(findUsers());
}

export function getUser(req: Request, res: Response) {
  res.json(findUsers().find((user) => user.id === req.params.id));
}

export function createUser(req: Request, res: Response) {
  res.json(saveUser(CreateUserInput.parse(req.body)));
}
