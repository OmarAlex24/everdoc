/** Stand-ins for Node built-ins referenced by code paths the worker never runs (directory data sources, stdio). */
const unavailable = (name: string) => () => {
  throw new Error(`${name} is not available in the Groundtruth worker`);
};
export const existsSync = () => false;
export const readFileSync = unavailable("fs.readFileSync");
export const readdirSync = unavailable("fs.readdirSync");
export const statSync = unavailable("fs.statSync");
export const join = (...parts: string[]) => parts.join("/");
export const resolve = (...parts: string[]) => parts.join("/");
const processShim = { env: {}, stdin: undefined, stdout: undefined };
export default Object.assign(processShim, { existsSync, readFileSync, readdirSync, statSync, join, resolve });
