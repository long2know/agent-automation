import { posix } from "node:path";
import type { SessionFsProvider } from "@microsoft/copilot-sdk";

interface Entry {
  text?: string;
  size: number;
  birthtime: string;
  mtime: string;
}

/** A one-session SDK journal. No event, workspace path or checkpoint is backed by the host filesystem. */
export function sessionFiles(): SessionFsProvider {
  const entries = new Map<string, Entry>();
  const path = (name: string) => posix.resolve("/", name);
  let bytes = 0;

  function get(name: string): Entry {
    const entry = entries.get(name);
    if (!entry) throw Object.assign(new Error("Missing session entry"), { code: "ENOENT" });
    return entry;
  }
  function put(name: string, text?: string) {
    const previous = entries.get(name);
    const size = text === undefined ? 0 : Buffer.byteLength(text);
    const total = bytes - (previous?.size ?? 0) + size;
    if (total > 32 * 1024 * 1024 || (!previous && entries.size >= 1024))
      throw new Error("Session storage limit reached");
    const mtime = new Date().toISOString();
    entries.set(name, { text, size, birthtime: previous?.birthtime ?? mtime, mtime });
    bytes = total;
  }
  function mkdir(name: string) {
    let current = "/";
    for (const part of name.split("/").filter(Boolean)) {
      current = posix.join(current, part);
      if (!entries.has(current)) put(current);
    }
  }
  function write(name: string, value: string) {
    mkdir(posix.dirname(name));
    put(name, value);
  }
  function children(dir: string) {
    get(dir);
    return [...entries.keys()].filter((name) => posix.dirname(name) === dir && name !== dir);
  }
  function tree(root: string) {
    return [...entries.keys()].filter((name) => name === root || name.startsWith(`${root}/`));
  }
  function remove(name: string) {
    bytes -= get(name).size;
    entries.delete(name);
  }
  put("/");
  return {
    async readFile(name) {
      const { text } = get(path(name));
      if (text === undefined) throw new Error("Expected a session file");
      return text;
    },
    async writeFile(name, value) {
      write(path(name), value);
    },
    async appendFile(name, value) {
      const file = path(name);
      write(file, (entries.get(file)?.text ?? "") + value);
    },
    async exists(name) {
      return entries.has(path(name));
    },
    async stat(name) {
      const { text, size, birthtime, mtime } = get(path(name));
      return { isFile: text !== undefined, isDirectory: text === undefined, size, birthtime, mtime };
    },
    async mkdir(name) {
      mkdir(path(name));
    },
    async readdir(name) {
      return children(path(name)).map((child) => posix.basename(child));
    },
    async readdirWithTypes(name) {
      return children(path(name)).map((child) => ({
        name: posix.basename(child),
        type: get(child).text === undefined ? "directory" : "file",
      }));
    },
    async rm(name, recursive, force) {
      const root = path(name);
      if (force && !entries.has(root)) return;
      const paths = tree(root);
      if (!recursive && paths.length > 1) throw new Error("Session directory is not empty");
      get(root);
      paths.forEach(remove);
    },
    async rename(source, destination) {
      const from = path(source);
      const to = path(destination);
      get(from);
      if (from === to) return;
      if (to.startsWith(`${from}/`)) throw new Error("Invalid session path");
      mkdir(posix.dirname(to));
      for (const name of tree(from)) {
        const target = to + name.slice(from.length);
        if (entries.has(target)) remove(target);
        entries.set(target, get(name));
        entries.delete(name);
      }
    },
  };
}
