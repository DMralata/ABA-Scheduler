import nextCoreWebVitals from "eslint-config-next/core-web-vitals";
import nextTypescript from "eslint-config-next/typescript";

// Next 16 removed `next lint`; ESLint runs directly against this flat config.
const config = [
  ...nextCoreWebVitals,
  ...nextTypescript,
  {
    ignores: [
      ".next/**", "node_modules/**", "out/**", "build/**",
      "next-env.d.ts", "Design/**", "agents/**",
    ],
  },
];

export default config;
