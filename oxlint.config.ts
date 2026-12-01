import cloudflare from "@cloudflare/oxlint-config";
import { defineConfig } from "oxlint";

export default defineConfig({
  extends: [cloudflare],
  env: { ...cloudflare.env, browser: false },
  ignorePatterns: [
    ...(cloudflare.ignorePatterns ?? []),
    "dist/**",
    ".pi/**",
    ".pi-graph/**",
    ".empryo/**",
  ],
  rules: {
    // Report assertion debt without blocking the initial migration.
    "quality/no-chained-type-assertions": "warn",
    "typescript/no-non-null-assertion": "warn",

    // Existing findings: re-enable each rule separately after triage.
    "@nkzw/no-instanceof": "off",
    curly: "off",
    eqeqeq: "off",
    "import/consistent-type-specifier-style": "off",
    "import/no-namespace": "off",
    "no-empty": "off",
    "no-promise-executor-return": "off",
    "no-useless-assignment": "off",
    "prefer-const": "off",
    "prefer-object-has-own": "off",
    "preserve-caught-error": "off",
    "quality/no-array-filter-map": "off",
    "quality/no-conditional-empty-object-spread": "off",
    "quality/no-known-value-widening": "off",
    "quality/no-object-parameters": "off",
    "quality/no-reflect-get": "off",
    "quality/no-unknown-returns": "off",
    "quality/no-unknown-type-aliases": "off",
    "quality/no-unsafe-dictionary-type": "off",
    "typescript/array-type": "off",
    "typescript/await-thenable": "off",
    "typescript/consistent-type-imports": "off",
    "typescript/no-explicit-any": "off",
    "typescript/no-import-type-side-effects": "off",
    "typescript/no-misused-spread": "off",
    "typescript/no-unnecessary-type-assertion": "off",
    "typescript/no-unsafe-argument": "off",
    "typescript/no-unsafe-assignment": "off",
    "typescript/no-unsafe-member-access": "off",
    "typescript/no-unsafe-return": "off",
    "typescript/no-unsafe-type-assertion": "off",
    "typescript/require-array-sort-compare": "off",
    "typescript/use-unknown-in-catch-callback-variable": "off",
    "unicorn/consistent-function-scoping": "off",
    "unicorn/no-array-fill-with-reference-type": "off",
    "unicorn/no-hex-escape": "off",
    "unicorn/numeric-separators-style": "off",
    "unicorn/prefer-at": "off",
    "unicorn/prefer-import-meta-properties": "off",
    "unicorn/prefer-number-properties": "off",
    "unicorn/prefer-single-call": "off",
    "unicorn/prefer-string-raw": "off",
    "unicorn/prefer-string-replace-all": "off",
    "unicorn/prefer-structured-clone": "off",
    "unicorn/prefer-top-level-await": "off",
  },
  overrides: [
    { files: ["scripts/**"], rules: { "no-console": "off" } },
    {
      files: [
        "extensions/session/general-session-transfer.ts",
        "extensions/session/session-handoff-runtime.ts",
      ],
      rules: { "no-console": ["error", { allow: ["warn"] }] },
    },
    {
      files: ["test/**/*.test.js", "test/support/extension-harness.js"],
      rules: {
        // Existing node:test registrations and extension harness stubs.
        "typescript/no-floating-promises": "off",
        "typescript/unbound-method": "off",
      },
    },
  ],
});
