import { API_ROUTES } from "@acme/contracts";

export async function loadUsers() {
  const response = await fetch(API_ROUTES.users);
  return response.json();
}

export async function addUser(name: string) {
  return fetch("/api/users", { method: "POST", body: JSON.stringify({ name }) });
}

export const apiBase = import.meta.env.VITE_API_BASE;
