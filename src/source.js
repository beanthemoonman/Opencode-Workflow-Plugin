import { createHash } from "node:crypto"
import { lstat, mkdir, readdir, readFile, realpath, writeFile } from "node:fs/promises"
import path from "node:path"
import { parse } from "acorn"

const namePattern = /^[a-z][a-z0-9-]{0,62}$/
const maximumBytes = 128 * 1024
// Code Mode bindings that reach tools, files, the network, or nondeterminism. A lint for honest scripts, not a
// sandbox: Code Mode itself rejects the Function constructor and has no globalThis or eval.
const replayExcluded = new Set([
  "Bun",
  "Date",
  "Function",
  "Math",
  "eval",
  "fetch",
  "globalThis",
  "inputs",
  "llm",
  "path",
  "require",
  "search",
  "tools",
])

function bindings(pattern, names) {
  if (pattern?.type === "Identifier") names.add(pattern.name)
  else if (pattern?.type === "ObjectPattern")
    for (const prop of pattern.properties) bindings(prop.value ?? prop.argument, names)
  else if (pattern?.type === "ArrayPattern") for (const element of pattern.elements) bindings(element, names)
  else if (pattern?.type === "AssignmentPattern") bindings(pattern.left, names)
  else if (pattern?.type === "RestElement") bindings(pattern.argument, names)
  return names
}

export function digest(text) {
  return createHash("sha256").update(text).digest("hex")
}

function literal(node) {
  if (node.type === "Literal" && ["string", "number", "boolean"].includes(typeof node.value)) return node.value
  if (node.type === "Literal" && node.value === null) return null
  if (node.type === "ArrayExpression" && node.elements.every(Boolean)) return node.elements.map(literal)
  if (node.type === "ObjectExpression") {
    const entries = new Map()
    for (const prop of node.properties) {
      if (prop.type !== "Property" || prop.kind !== "init" || prop.computed || prop.shorthand || prop.method) break
      const key = prop.key.type === "Identifier" ? prop.key.name : literal(prop.key)
      if (typeof key !== "string" || entries.has(key)) break
      entries.set(key, literal(prop.value))
    }
    if (entries.size === node.properties.length) return Object.fromEntries(entries)
  }
  throw new Error("Workflow metadata must contain only plain literals with unique keys.")
}

export function parseWorkflow(source) {
  if (typeof source !== "string" || Buffer.byteLength(source) > maximumBytes) {
    throw new Error("Workflow source must be JavaScript text no larger than 128 KiB.")
  }
  const program = parse(source, { ecmaVersion: "latest", sourceType: "module", allowReturnOutsideFunction: true })
  const first = program.body[0]
  const declaration = first?.declaration
  const entry = declaration?.declarations?.[0]
  if (
    first?.type !== "ExportNamedDeclaration" ||
    declaration?.kind !== "const" ||
    declaration.declarations.length !== 1 ||
    entry?.id.name !== "meta" ||
    entry.init?.type !== "ObjectExpression"
  ) {
    throw new Error("Start the workflow with export const meta = { name, description }.")
  }
  const meta = literal(entry.init)
  if (
    typeof meta.name !== "string" ||
    !namePattern.test(meta.name) ||
    typeof meta.description !== "string" ||
    !meta.description.trim() ||
    meta.description.length > 240 ||
    /[\r\n]/.test(meta.description)
  ) {
    throw new Error("Use a lowercase workflow name and a one-line description of at most 240 characters.")
  }
  if (meta.replayable !== undefined && typeof meta.replayable !== "boolean")
    throw new Error("replayable must be a boolean.")
  if (
    meta.phases !== undefined &&
    (!Array.isArray(meta.phases) ||
      meta.phases.length > 30 ||
      meta.phases.some(
        (phase) =>
          !phase ||
          typeof phase.title !== "string" ||
          !phase.title.trim() ||
          phase.title.length > 100 ||
          (phase.detail !== undefined && typeof phase.detail !== "string"),
      ))
  ) {
    throw new Error("phases must contain at most 30 entries with titles and optional detail.")
  }
  if (program.body.slice(1).some((node) => node.type.startsWith("Export") || node.type === "ImportDeclaration")) {
    throw new Error("The workflow body cannot declare imports or exports.")
  }
  if (meta.replayable) {
    const nodes = program.body.slice(1)
    // A top-level declaration shadows the Code Mode binding for the whole body.
    // shortcut: nested declarations of excluded names are still rejected; use a scope analyser if real scripts need them.
    const declared = new Set()
    for (const node of nodes) {
      if (node.type === "VariableDeclaration") for (const item of node.declarations) bindings(item.id, declared)
      else bindings(node.id, declared)
    }
    while (nodes.length) {
      const node = nodes.pop()
      if (
        node.type === "ImportExpression" ||
        node.type === "ThisExpression" ||
        (node.type === "Identifier" &&
          (node.name === "constructor" || (replayExcluded.has(node.name) && !declared.has(node.name))))
      ) {
        throw new Error(
          `Replayable workflows may only access external data through agent(): ${node.name ?? node.type}.`,
        )
      }
      for (const [field, value] of Object.entries(node)) {
        // Property names are not variable references; `constructor` stays rejected in every position.
        if ((field === "key" || field === "property") && !node.computed && value.name !== "constructor") continue
        for (const child of [value].flat()) {
          if (child && typeof child === "object" && typeof child.type === "string") nodes.push(child)
        }
      }
    }
  }
  // Keep source line numbers intact after removing the metadata header.
  const body = source.slice(0, first.end).replace(/[^\r\n]/g, " ") + source.slice(first.end)
  return { meta, body, source, sha256: digest(source) }
}

export function workflowFiles(projectDirectory) {
  async function directory(create = false) {
    const root = await realpath(projectDirectory)
    let current = root
    for (const segment of [".opencode", "workflows"]) {
      current = path.join(current, segment)
      if (create)
        await mkdir(current).catch((error) => {
          if (error.code !== "EEXIST") throw error
        })
      const stat = await lstat(current)
      if (!stat.isDirectory() || stat.isSymbolicLink())
        throw new Error("Workflow directories must not be symbolic links.")
    }
    return current
  }

  async function load(reference) {
    const name = /^\.opencode[\\/]workflows[\\/]([a-z][a-z0-9-]{0,62})\.js$/.exec(reference)?.[1] ?? reference
    if (!namePattern.test(name)) throw new Error("Use a workflow name or .opencode/workflows/<name>.js.")
    const file = path.join(await directory(), `${name}.js`)
    const stat = await lstat(file)
    if (!stat.isFile() || stat.isSymbolicLink() || stat.size > maximumBytes) throw new Error("Invalid workflow file.")
    const workflow = parseWorkflow(await readFile(file, "utf8"))
    if (workflow.meta.name !== name) throw new Error(`Workflow name does not match ${name}.js.`)
    return workflow
  }

  return {
    load,
    async list() {
      const dir = await directory().catch((error) => {
        if (error.code !== "ENOENT") throw error
      })
      if (!dir) return []
      return (await readdir(dir, { withFileTypes: true }))
        .filter((entry) => entry.isFile() && entry.name.endsWith(".js") && namePattern.test(entry.name.slice(0, -3)))
        .map((entry) => entry.name.slice(0, -3))
        .sort()
    },
    async save(workflow) {
      const file = path.join(await directory(true), `${workflow.meta.name}.js`)
      await writeFile(file, workflow.source, { flag: "wx" })
      return file
    },
  }
}
