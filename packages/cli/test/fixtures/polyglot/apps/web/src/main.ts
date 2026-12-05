import init, { validateTitle } from "./wasm/acme_wasm";
import { deleteTodo, listTodos } from "./api";

export async function start(title: string): Promise<boolean> {
  await init();
  const todos = await listTodos();
  if (todos.length > 100) await deleteTodo(todos[0]?.id ?? 0);
  return validateTitle(title);
}
