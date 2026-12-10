/**
 * ESM resolve hook mapping the project's webpack aliases to real paths so the
 * pure-logic modules can be exercised without bundling.
 */
export async function resolve(specifier, context, nextResolve) {
    const aliases = {
        '@client/': new URL('../src/client/', import.meta.url),
        '@events/': new URL('../src/events/', import.meta.url),
        '@server/': new URL('../src/server/', import.meta.url),
    };

    for (const [prefix, base] of Object.entries(aliases)) {
        if (specifier.startsWith(prefix)) {
            const relative = specifier.slice(prefix.length);
            const candidates = [relative, `${relative}.js`, `${relative}/index.js`];

            for (const candidate of candidates) {
                try {
                    return await nextResolve(new URL(candidate, base).href, context);
                } catch (error) {
                    // Try the next candidate.
                }
            }
        }
    }

    return nextResolve(specifier, context);
}
