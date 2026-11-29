// Flat config for ESLint 9. Added 2026-11-28 (Stream E): the repo shipped
// eslint + @eslint/js + typescript-eslint + react-hooks/react-refresh +
// prettier plugins in devDependencies but no config file, so `npm run lint`
// exited 2. Formatting is NOT enforced here — `npm run format` (prettier)
// owns that; eslint-config-prettier only switches off the rules that would
// fight it. Type-aware typescript-eslint rules are deliberately off: they
// need a clean typecheck, and the tree is mid-migration (see
// docs/TOOLING_AUDIT.md).
import js from "@eslint/js";
import prettier from "eslint-config-prettier";
import reactHooks from "eslint-plugin-react-hooks";
import reactRefresh from "eslint-plugin-react-refresh";
import globals from "globals";
import tseslint from "typescript-eslint";

export default tseslint.config(
  {
    ignores: [
      "node_modules/**",
      "dist/**",
      "dist-ssr/**",
      ".output/**",
      ".nitro/**",
      ".tanstack/**",
      "public/**",
      "src/routeTree.gen.ts",
      "coverage/**",
    ],
  },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  reactHooks.configs["recommended-latest"],
  {
    files: ["src/**/*.{ts,tsx}"],
    languageOptions: {
      globals: { ...globals.browser },
    },
    plugins: {
      "react-refresh": reactRefresh,
    },
    rules: {
      // TanStack Start route modules legitimately export loaders/actions
      // alongside the component; warn, don't error.
      "react-refresh/only-export-components": "warn",
    },
  },
  {
    files: ["scripts/**/*.mjs", "server/**/*.ts", "*.mjs", "*.cjs"],
    languageOptions: {
      globals: { ...globals.node },
    },
    rules: {
      // Scripts intentionally log to stderr/stdout.
      "no-console": "off",
    },
  },
  {
    files: ["src/**/*.{ts,tsx}"],
    rules: {
      // Server functions and route modules log deliberately too; keep the
      // rule for new code but don't fail the existing tree on it.
      "no-console": "warn",
      // `_`-prefixed bindings are the codebase's marker for
      // intentionally-unused (omit-via-destructure in
      // `registration-api.ts`, unused interface params in
      // `storage.server.ts`). The rule still fires for every other
      // unused binding (coordinator, 2026-11-28).
      "@typescript-eslint/no-unused-vars": [
        "error",
        { argsIgnorePattern: "^_", varsIgnorePattern: "^_" },
      ],
    },
  },
  prettier,
);
