/**
 * Test-only ESM resolve hook (plain JavaScript: this file is loaded by Node's
 * module hooks worker, which does not strip TypeScript from .mjs).
 *
 * Application code uses extensionless relative imports and the "@/" path
 * alias (resolved by Next.js / TypeScript's bundler resolution), but Node's
 * native TypeScript runner follows strict ESM rules and requires an explicit
 * extension and has no alias support. This hook fills both gaps for the test
 * process only.
 *
 * It is never loaded by the Next.js build or the browser bundle.
 */
import { existsSync } from "node:fs";
import { fileURLToPath, pathToFileURL } from "node:url";
import { dirname, resolve as resolvePath } from "node:path";

const repoRoot = resolvePath(dirname(fileURLToPath(import.meta.url)), "..");

function tryTs(targetPath) {
    const candidates = [targetPath, `${targetPath}.ts`, `${targetPath}.tsx`, `${targetPath}/index.ts`];
    for (const candidate of candidates) {
        if (existsSync(candidate)) return candidate;
    }
    return null;
}

export async function resolve(specifier, context, nextResolve) {
    // "@/..." alias -> repo root
    if (specifier.startsWith("@/")) {
        const resolved = tryTs(resolvePath(repoRoot, specifier.slice(2)));
        if (resolved) return nextResolve(pathToFileURL(resolved).href, context);
    }

    // Extensionless relative imports -> append .ts/.tsx
    if (
        (specifier.startsWith("./") || specifier.startsWith("../")) &&
        !/\.[a-zA-Z0-9]+$/.test(specifier)
    ) {
        const parentPath = dirname(fileURLToPath(context.parentURL));
        const resolved = tryTs(resolvePath(parentPath, specifier));
        if (resolved) return nextResolve(pathToFileURL(resolved).href, context);
    }

    return nextResolve(specifier, context);
}
