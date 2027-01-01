import nextCoreWebVitals from "eslint-config-next/core-web-vitals";
import nextTypescript from "eslint-config-next/typescript";

// Next 16 removed `next lint`; ESLint runs directly against this flat config.
const config = [
  ...nextCoreWebVitals,
  ...nextTypescript,
  {
    rules: {
      // `_name` marks something deliberately unused, and `{ a: _a, ...rest }`
      // is the standard way to drop a field from an object.
      "@typescript-eslint/no-unused-vars": ["warn", {
        argsIgnorePattern: "^_", varsIgnorePattern: "^_",
        caughtErrorsIgnorePattern: "^_", ignoreRestSiblings: true,
      }],
    },
  },
  {
    ignores: [
      ".next/**", "node_modules/**", "out/**", "build/**",
      "next-env.d.ts", "Design/**", "agents/**",
    ],
  },
];

export default config;
