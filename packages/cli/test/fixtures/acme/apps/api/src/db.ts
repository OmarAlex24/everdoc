const users: Array<{ id: string; name: string }> = [];

export function findUsers() {
  return users;
}

export function saveUser(input: { name: string }) {
  const user = { id: String(users.length + 1), name: input.name };
  users.push(user);
  return user;
}
