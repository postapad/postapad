import js from "@eslint/js";
import globals from "globals";
import prettier from "eslint-config-prettier";
import tseslint from "typescript-eslint";

const rootDir = import.meta.dirname;

// Network APIs are only allowed in the modules listed in the override at the bottom of this file.
const NETWORK_GLOBALS = ["fetch", "XMLHttpRequest", "WebSocket", "EventSource"].map((name) => ({
  name,
  message: "Network access goes through apps/web/src/net/ only.",
}));
const NETWORK_PROPERTIES = [
  ...["window", "self", "globalThis"].flatMap((object) =>
    ["fetch", "XMLHttpRequest", "WebSocket", "EventSource", "sendBeacon"].map((property) => ({
      object,
      property,
      message: "Network access goes through apps/web/src/net/ only.",
    })),
  ),
  {
    object: "navigator",
    property: "sendBeacon",
    message: "Network access goes through apps/web/src/net/ only.",
  },
];

// Dynamic HTML and code execution (documents and imported files are never interpreted).
const SYNTAX_BANS = [
  {
    selector: "MemberExpression[property.name=/^(innerHTML|outerHTML)$/]",
    message: "Build DOM with createElement and text nodes; never assign or read HTML strings.",
  },
  {
    selector: "MemberExpression[property.name='insertAdjacentHTML']",
    message: "Build DOM with createElement and text nodes; never insert HTML strings.",
  },
  {
    selector: "MemberExpression[object.name='document'][property.name=/^(write|writeln)$/]",
    message: "document.write is not allowed.",
  },
  {
    selector: "CallExpression[callee.name='eval']",
    message: "eval is not allowed.",
  },
  {
    selector: "NewExpression[callee.name='Function'], CallExpression[callee.name='Function']",
    message: "new Function is not allowed.",
  },
  {
    selector:
      "CallExpression[callee.name=/^(setTimeout|setInterval)$/][arguments.0.type=/^(Literal|TemplateLiteral)$/]",
    message: "Pass a function, not a string, to timers.",
  },
];

export default tseslint.config(
  {
    ignores: [
      "**/dist/**",
      "**/dist-demo/**",
      "**/release/**",
      "**/coverage/**",
      "**/node_modules/**",
      "samples/**",
      "fixtures/**",
      "crates/**",
      "target/**",
    ],
  },
  js.configs.recommended,
  {
    files: ["**/*.{js,mjs,ts,tsx}"],
    languageOptions: {
      globals: { ...globals.browser, ...globals.node },
    },
  },
  // Type-aware strict rules for the TypeScript sources of core and the web app.
  {
    files: [
      "packages/core/{src,test}/**/*.ts",
      "packages/sidecar-client/{src,test}/**/*.ts",
      "packages/git-sync/{src,test}/**/*.ts",
      "apps/web/{src,test}/**/*.{ts,tsx}",
      "apps/web/csp.ts",
    ],
    extends: [...tseslint.configs.strictTypeChecked, ...tseslint.configs.stylisticTypeChecked],
    languageOptions: {
      parserOptions: {
        project: [
          "packages/core/tsconfig.json",
          "packages/core/tsconfig.test.json",
          "packages/sidecar-client/tsconfig.json",
          "packages/sidecar-client/tsconfig.test.json",
          "packages/git-sync/tsconfig.json",
          "packages/git-sync/tsconfig.test.json",
          "apps/web/tsconfig.json",
          "apps/web/tsconfig.test.json",
        ],
        tsconfigRootDir: rootDir,
      },
    },
  },
  {
    files: [
      "packages/core/{src,test}/**/*.ts",
      "packages/sidecar-client/{src,test}/**/*.ts",
      "packages/git-sync/{src,test}/**/*.ts",
      "apps/web/{src,test}/**/*.{ts,tsx}",
      "apps/web/csp.ts",
    ],
    rules: {
      // Reason: noUncheckedIndexedAccess types every indexed read as possibly undefined; loops and parsers here
      // check bounds by construction, so a guard at each site would add only unreachable branches. Tighten
      // gradually by hand where a real invariant is not obvious.
      "@typescript-eslint/no-non-null-assertion": "off",
      // Arrow shorthand returning a void call (onClick={() => setX(1)}) is the idiom for handlers.
      "@typescript-eslint/no-confusing-void-expression": ["error", { ignoreArrowShorthand: true }],
      // `a || b` on strings deliberately falls through on the empty string too.
      "@typescript-eslint/prefer-nullish-coalescing": [
        "error",
        { ignorePrimitives: { string: true } },
      ],
      // Numbers in template strings are unambiguous.
      "@typescript-eslint/restrict-template-expressions": ["error", { allowNumber: true }],
    },
  },
  {
    // Async methods that implement a Promise-returning interface keep synchronous throws as rejections.
    files: [
      "packages/core/src/storage/memory.ts",
      "packages/core/src/storage/conformance.ts",
      "packages/sidecar-client/test/**",
      "**/*.test.ts",
      "apps/web/test/**",
    ],
    rules: { "@typescript-eslint/require-await": "off" },
  },
  {
    files: ["**/*.{js,mjs}"],
    extends: [tseslint.configs.disableTypeChecked],
  },
  {
    files: ["**/*.{ts,tsx}"],
    ignores: [
      "packages/core/{src,test}/**",
      "packages/sidecar-client/{src,test}/**",
      "packages/git-sync/{src,test}/**",
      "apps/web/{src,test}/**",
      "apps/web/csp.ts",
    ],
    extends: [...tseslint.configs.recommended],
  },
  {
    files: [
      "packages/core/src/**/*.ts",
      "packages/sidecar-client/src/**/*.ts",
      "packages/git-sync/src/**/*.ts",
      "apps/web/src/**/*.{ts,tsx}",
      "apps/web/sw/**/*.js",
    ],
    rules: {
      "no-restricted-globals": ["error", ...NETWORK_GLOBALS],
      "no-restricted-properties": ["error", ...NETWORK_PROPERTIES],
      "no-restricted-syntax": ["error", ...SYNTAX_BANS],
    },
  },
  // Module boundaries: core is pure (no DOM, Node or Electron); the web app never imports Electron.
  {
    files: ["packages/core/src/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["node:*", "electron", "electron/*"],
              message: "core must stay platform-free.",
            },
            {
              group: ["@postapad/web", "@postapad/web/*"],
              message: "core never imports app code.",
            },
          ],
          paths: [
            "fs",
            "path",
            "os",
            "child_process",
            "crypto",
            "buffer",
            "url",
            "util",
            "stream",
          ].map((name) => ({ name, message: "core must stay platform-free." })),
        },
      ],
      "no-restricted-globals": [
        "error",
        ...NETWORK_GLOBALS,
        ...[
          "window",
          "document",
          "navigator",
          "localStorage",
          "sessionStorage",
          "indexedDB",
          "process",
          "Buffer",
          "require",
        ].map((name) => ({
          name,
          message: "core must stay platform-free (no DOM or Node globals).",
        })),
      ],
    },
  },
  // The sidecar client runs in the renderer: pure TypeScript, the transport is injected (Node lives in test/).
  {
    files: ["packages/sidecar-client/src/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["node:*", "electron", "electron/*"],
              message: "the client must stay platform-free.",
            },
            {
              group: ["@postapad/web", "@postapad/web/*"],
              message: "the client never imports app code.",
            },
          ],
        },
      ],
      "no-restricted-globals": [
        "error",
        ...NETWORK_GLOBALS,
        ...[
          "window",
          "document",
          "navigator",
          "localStorage",
          "sessionStorage",
          "indexedDB",
          "process",
          "Buffer",
          "require",
        ].map((name) => ({
          name,
          message: "the client must stay platform-free (no DOM or Node globals).",
        })),
      ],
    },
  },
  // The git sync engine is shared by web and desktop: pure TypeScript; transports, auth, hashing and locks are injected.
  {
    files: ["packages/git-sync/src/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["node:*", "electron", "electron/*"],
              message: "git-sync must stay platform-free.",
            },
            {
              group: [
                "@postapad/web",
                "@postapad/web/*",
                "@postapad/electron",
                "@postapad/electron/*",
                "@postapad/sidecar-client",
                "@postapad/sidecar-client/*",
              ],
              message: "git-sync depends on core only; platform code is injected.",
            },
          ],
          paths: [
            "fs",
            "path",
            "os",
            "child_process",
            "crypto",
            "buffer",
            "url",
            "util",
            "stream",
          ].map((name) => ({ name, message: "git-sync must stay platform-free." })),
        },
      ],
      "no-restricted-globals": [
        "error",
        ...NETWORK_GLOBALS,
        ...[
          "window",
          "document",
          "navigator",
          "localStorage",
          "sessionStorage",
          "indexedDB",
          "process",
          "Buffer",
          "require",
        ].map((name) => ({
          name,
          message: "git-sync must stay platform-free (no DOM or Node globals).",
        })),
      ],
    },
  },
  {
    files: ["apps/web/**/*.{ts,tsx,js,mjs}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            { group: ["electron", "electron/*"], message: "The web app never imports Electron." },
          ],
        },
      ],
    },
  },
  // The only places allowed to touch the network: the net module and the service worker.
  {
    files: ["apps/web/src/net/**", "apps/web/sw/sw.js"],
    rules: { "no-restricted-globals": "off", "no-restricted-properties": "off" },
  },
  prettier,
);
