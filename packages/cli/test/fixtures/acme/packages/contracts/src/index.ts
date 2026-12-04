import { z } from "zod";

export const User = z.object({
  id: z.string(),
  name: z.string().describe("Display name"),
  email: z.string().email().optional(),
});

export const CreateUserInput = z.object({ name: z.string(), email: z.string().optional() });

export const API_ROUTES = {
  users: "/api/users",
  user: "/api/users/:id",
} as const;

const CHANNEL_PREFIX = "app";

export const IPC_CHANNELS = {
  openFile: `${CHANNEL_PREFIX}:open-file`,
  getVersion: `${CHANNEL_PREFIX}:get-version`,
} as const;

export type UserEvent =
  | { type: "created"; user: string }
  | { type: "deleted"; id: string };
