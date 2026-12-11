/**
 * Entry point loaded via `node --import` for the test suite. It registers the
 * TypeScript resolve hook before any test module is imported.
 */
import { register } from "node:module";

register("./ts-loader.mjs", import.meta.url);
