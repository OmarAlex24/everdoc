export interface TodoView {
  id: number;
  title: string;
}

export async function listTodos(): Promise<TodoView[]> {
  const response = await fetch("/api/v1/todos");
  return (await response.json()) as TodoView[];
}

export async function deleteTodo(id: number): Promise<void> {
  await fetch(`/api/v1/todos/${id}`, { method: "DELETE" });
}
