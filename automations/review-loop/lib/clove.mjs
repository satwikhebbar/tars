import { execFile } from "node:child_process"
import { access } from "node:fs/promises"
import { basename, dirname, join, resolve } from "node:path"
import { promisify } from "node:util"

const exec = promisify(execFile)

/** Clove owns the clone; TARS records its identity before creating it. */
export class CloveClient {
  constructor(run = exec) { this.run = run }

  async json(repo, args) {
    let result
    try { result = await this.run("clove", ["-C", repo, "--json", ...args]) }
    catch (error) {
      if (error.code === "ENOENT") throw new Error("Clove is required for this repository. Install Clove and initialize the repository.", { cause: error })
      let detail = String(error.stderr || "").trim()
      if (!detail && error.stdout) {
        try { const result = JSON.parse(error.stdout); detail = typeof result.error === "string" ? result.error : result.error?.message ?? result.message ?? "" }
        catch { detail = String(error.stdout).trim() }
      }
      throw new Error(`Clove ${args[0]} failed: ${detail || error.message}`, { cause: error })
    }
    try { return JSON.parse(result.stdout) }
    catch (error) { throw new Error(`Clove ${args[0]} returned invalid JSON.`, { cause: error }) }
  }

  async list(repo) {
    const entries = await this.json(repo, ["list"])
    if (!Array.isArray(entries)) throw new Error("Clove list returned an unexpected result.")
    return entries
  }

  async prepare(repo, branch, name) {
    if (process.platform !== "darwin") throw new Error("Clove-backed TARS lanes currently require macOS: the Clove --path interface used for durable recovery is not available on this platform.")
    if (!name || basename(name) !== name || name === "." || name === "..") throw new Error(`Invalid Clove workspace name: ${name}`)
    const config = await this.json(repo, ["config"])
    if (typeof config.clone_root !== "string") throw new Error("Clove did not provide a clone root; check clove config.")
    // Clove's --path must be outside its clone root. A deterministic path
    // lets TARS persist ownership before Clove begins creating resources.
    const path = resolve(join(dirname(repo), `.${basename(repo)}-tars-worktrees`, name))
    if (path === config.clone_root || path.startsWith(`${config.clone_root}/`)) throw new Error(`TARS workspace path ${path} is inside Clove's clone root; change Clove clone_root before starting a lane.`)
    const clones = await this.list(repo)
    if (clones.some((entry) => entry.name === name || entry.path === path)) throw new Error(`Clove workspace ${name} or ${path} already exists.`)
    if (await access(path).then(() => true, (error) => { if (error.code === "ENOENT") return false; throw error })) throw new Error(`Refusing to use existing path ${path}.`)
    await this.run("git", ["-C", repo, "check-ref-format", "--branch", branch])
    const refs = await this.run("git", ["-C", repo, "for-each-ref", "--format=%(refname)", `refs/heads/${branch}`, `refs/remotes/origin/${branch}`])
    if (refs.stdout.trim()) throw new Error(`Branch ${branch} already exists; lane start requires a new branch.`)
    return { repo, branch, name, path, phase: "provisioning" }
  }

  async create(owner) {
    const result = await this.json(owner.repo, ["new", owner.branch, "--name", owner.name, "--path", owner.path, "--no-cd"])
    if (!Array.isArray(result.failed_steps)) throw new Error(`Clove did not report setup results for ${owner.name}; inspect the workspace before retrying.`)
    if (result.failed_steps.length) throw new Error(`Clove setup failed for ${owner.name}: ${result.failed_steps.join(", ")}. Inspect clove setup before retrying.`)
    const clone = await this.find(owner)
    if (!clone) throw new Error(`Clove did not register the new workspace ${owner.name}; inspect clove list.`)
    return clone
  }

  async find(owner) {
    const entries = (await this.list(owner.repo)).filter((entry) => entry.name === owner.name || entry.path === owner.path)
    if (entries.length > 1 || (entries[0] && (entries[0].path !== owner.path || entries[0].branch !== owner.branch))) {
      throw new Error(`Clove workspace identity changed for ${owner.path}; inspect clove list before retrying.`)
    }
    return entries[0] ?? null
  }

  async mount(owner) {
    const clone = await this.find(owner)
    if (!clone) throw new Error(`Clove workspace ${owner.name} is missing; inspect clove list before recovering the lane.`)
    if (clone.removing_when_free) throw new Error(`Clove is removing ${owner.name}; finish lane close before recovering it.`)
    const result = await this.json(owner.repo, ["path", owner.name])
    if (result.path !== owner.path) throw new Error(`Clove mounted an unexpected path for ${owner.name}; inspect clove list.`)
  }

  async remove(owner, { force = false } = {}) {
    const clone = await this.find(owner)
    if (clone) {
      let discardChanges = false
      if (force) {
        if (!clone.mounted) await this.json(owner.repo, ["path", owner.name])
        const status = await this.run("git", ["-C", owner.path, "status", "--porcelain", "--untracked-files=all"])
        discardChanges = Boolean(status.stdout.trim())
      }
      if (discardChanges) {
        const processes = await this.json(owner.repo, ["ps", owner.name])
        if (!Array.isArray(processes?.[owner.name])) throw new Error("Clove did not report workspace processes; refusing forced removal.")
        if (processes[owner.name].length) throw new Error(`Processes still use ${owner.path}; stop them before retrying lane close.`)
      }
      await this.json(owner.repo, ["remove", owner.name, "--purge", ...(discardChanges ? ["--force"] : [])])
    }
    if (await this.find(owner)) throw new Error(`Clove removal of ${owner.path} is pending; stop processes using it and retry lane close.`)
    const { stdout } = await this.run("git", ["-C", owner.repo, "worktree", "list", "--porcelain"])
    if (stdout.split("\n").includes(`worktree ${owner.path}`)) throw new Error(`Git still registers ${owner.path}; inspect Clove and retry lane close.`)
    const refs = await this.run("git", ["-C", owner.repo, "for-each-ref", "--format=%(refname)", `refs/heads/${owner.branch}`])
    if (refs.stdout.split("\n").includes(`refs/heads/${owner.branch}`)) throw new Error(`Clove retained branch ${owner.branch}, possibly because it contains unpushed work. Preserve or remove it deliberately, then retry lane close.`)
    const gc = await this.json(owner.repo, ["gc"])
    if (!Array.isArray(gc.actions)) throw new Error("Clove did not report interrupted-operation leftovers; inspect clove gc before retrying lane close.")
    if (gc.actions.length) throw new Error("Clove reports interrupted-operation leftovers; inspect clove gc before retrying lane close.")
  }
}
