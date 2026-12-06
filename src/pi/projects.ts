// The folders pi may be started in.
//
// A project is a name and a path, kept in one JSON file on the host. It lives
// with the daemon and not in Solenoid's database because a path is a fact
// about this machine: the server may be in a container that cannot see the
// folder, and should not be the one to vouch that it exists.
//
// It is also the daemon's only fence. A session is started in a project's
// folder or resumed in a folder beneath one, and a project must sit under an
// allowed root. That does not confine pi — pi runs as the user and can reach
// whatever the user can — but it means a caller cannot point a new agent at
// an arbitrary directory just by naming it.
import { mkdir, realpath, rename, stat } from "node:fs/promises";
import { basename, dirname, sep } from "node:path";

export interface StoredProject {
  id: string;
  name: string;
  path: string;
  createdAt: string;
}

export class ProjectError extends Error {}

/** Whether `path` is `parent` or inside it. Both must already be resolved. */
export function isWithin(path: string, parent: string): boolean {
  return path === parent || path.startsWith(parent.endsWith(sep) ? parent : parent + sep);
}

export class ProjectStore {
  constructor(
    private readonly file: string,
    private readonly roots: string[],
  ) {}

  async list(): Promise<StoredProject[]> {
    const source = Bun.file(this.file);
    if (!(await source.exists())) return [];
    const parsed = (await source.json()) as { projects?: StoredProject[] };
    return Array.isArray(parsed.projects) ? parsed.projects : [];
  }

  async get(id: string): Promise<StoredProject | null> {
    return (await this.list()).find((project) => project.id === id) ?? null;
  }

  /** The project a working directory belongs to: the deepest one containing it. */
  async owning(cwd: string): Promise<StoredProject | null> {
    let best: StoredProject | null = null;
    for (const project of await this.list()) {
      if (isWithin(cwd, project.path) && (!best || project.path.length > best.path.length)) {
        best = project;
      }
    }
    return best;
  }

  async add(input: { path: string; name?: string }): Promise<StoredProject> {
    let path: string;
    try {
      // Resolved, so a symlink cannot name a folder outside the roots.
      path = await realpath(input.path);
      if (!(await stat(path)).isDirectory()) throw new Error("not a directory");
    } catch {
      throw new ProjectError(`${input.path} is not a folder on this machine`);
    }
    const roots = await Promise.all(this.roots.map((root) => realpath(root).catch(() => root)));
    if (!roots.some((root) => isWithin(path, root))) {
      throw new ProjectError(`${path} is outside the folders pi may be started in (${this.roots.join(", ")})`);
    }
    const projects = await this.list();
    const existing = projects.find((project) => project.path === path);
    if (existing) return existing;
    const project: StoredProject = {
      id: crypto.randomUUID(),
      name: input.name?.trim() || basename(path),
      path,
      createdAt: new Date().toISOString(),
    };
    await this.write([...projects, project]);
    return project;
  }

  async remove(id: string): Promise<boolean> {
    const projects = await this.list();
    const kept = projects.filter((project) => project.id !== id);
    if (kept.length === projects.length) return false;
    await this.write(kept);
    return true;
  }

  private async write(projects: StoredProject[]): Promise<void> {
    await mkdir(dirname(this.file), { recursive: true });
    // Written beside and renamed over, so a crash mid-write leaves the old
    // list rather than half of the new one.
    const staged = `${this.file}.${process.pid}.tmp`;
    await Bun.write(staged, `${JSON.stringify({ projects }, null, 2)}\n`);
    await rename(staged, this.file);
  }
}
