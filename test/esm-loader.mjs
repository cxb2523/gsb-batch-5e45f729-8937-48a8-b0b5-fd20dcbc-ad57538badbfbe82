// Test-only ESM resolve hook that lets Node load the bundler-style sources
// used by this repository and its dependencies:
//   1. extensionless relative imports ("./foo" -> "./foo.js" or "./foo/index.js")
//   2. packages that declare only a "module" field and lack Node "exports"/"main"
import { existsSync, readFileSync } from 'node:fs'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { createRequire } from 'node:module'

const require = createRequire(import.meta.url)

function resolveRelativeExtensionless(specifier, parentURL) {
  const candidate = new URL(specifier, parentURL)
  const candidatePath = fileURLToPath(candidate)
  for (const suffix of ['.js', '/index.js']) {
    if (existsSync(candidatePath + suffix)) {
      return pathToFileURL(candidatePath + suffix).href
    }
  }
  return null
}

function resolveBarePackageModuleField(specifier) {
  // Match the package name (scoped or unscoped) and any trailing subpath.
  const match = specifier.match(/^(@[^/]+\/[^/]+|[^/]+)(\/.*)?$/)
  if (!match) {
    return null
  }
  const packageName = match[1]
  const subpath = match[2] ?? ''
  let packageJsonPath
  try {
    packageJsonPath = require.resolve(`${packageName}/package.json`)
  }
  catch {
    return null
  }
  const packageJson = JSON.parse(readFileSync(packageJsonPath, 'utf8'))
  if (subpath) {
    // A direct file inside the package; only extension fixing is needed.
    return null
  }
  if (packageJson.module) {
    const entry = new URL(packageJson.module, pathToFileURL(packageJsonPath).href)
    return entry.href
  }
  return null
}

export async function resolve(specifier, context, nextResolve) {
  if (specifier.startsWith('.')) {
    if (!specifier.endsWith('.js') && !specifier.endsWith('.mjs')) {
      const resolved = resolveRelativeExtensionless(specifier, context.parentURL)
      if (resolved) {
        return nextResolve(resolved, context)
      }
    }
  }
  else if (!specifier.startsWith('node:') && !specifier.startsWith('data:')) {
    const viaModuleField = resolveBarePackageModuleField(specifier)
    if (viaModuleField) {
      return nextResolve(viaModuleField, context)
    }
    // Extensionless subpath import inside a dependency package.
    if (context.parentURL && !specifier.endsWith('.js')) {
      const resolved = resolveRelativeExtensionless(specifier, context.parentURL)
      if (resolved) {
        return nextResolve(resolved, context)
      }
    }
  }
  return nextResolve(specifier, context)
}
