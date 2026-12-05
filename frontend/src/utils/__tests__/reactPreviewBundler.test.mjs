import test from "node:test";
import assert from "node:assert/strict";
import * as esbuild from "esbuild-wasm";
import {
  ALLOWED_SANDBOX_PACKAGES,
  PINNED_SANDBOX_REACT_VERSION,
  compileWithEsbuild,
} from "../reactVirtualFs.js";
import {
  createReactPreviewBundler,
  defaultReactPreviewBundler,
} from "../reactPreviewBundler.js";
import { buildPreviewDoc } from "../previewBuilder.js";

test("1. Compiles simple React JSX component via real esbuild-wasm with pinned external React runtime", async () => {
  const result = await compileWithEsbuild(esbuild, {
    id: 1,
    type: "Projects",
    title: "Simple Counter",
    files: [
      {
        name: "src/App.jsx",
        content: [
          'import { useState } from "react";',
          "export default function App() {",
          "  const [count, setCount] = useState(0);",
          '  return <button onClick={() => setCount(count + 1)}>Count: {count}</button>;',
          "}",
        ].join("\n"),
      },
    ],
  }, { buildId: "jsx-1" });

  assert.equal(result.success, true);
  assert.equal(result.buildId, "jsx-1");
  assert.equal(result.entryFile, "src/App.jsx");
  assert.match(result.bundledJs, /from "react"/);
  assert.match(result.bundledJs, /from "react\/jsx-runtime"/);
  assert.match(result.bundledJs, /from "react-dom\/client"/);
  assert.doesNotMatch(result.bundledJs, /<button/);
  assert.equal(result.importMap.imports.react, ALLOWED_SANDBOX_PACKAGES.react.url);
  assert.ok(result.importMap.imports["react-dom/client"].includes(`@${PINNED_SANDBOX_REACT_VERSION}`));
  assert.ok(result.importMap.imports["react-dom/client"].includes("external=react"));
});

test("2. Compiles multi-file React project with nested relative imports and extensionless paths", async () => {
  const result = await compileWithEsbuild(esbuild, {
    id: 2,
    type: "Projects",
    files: [
      {
        name: "src/utils/format.js",
        content: "export const formatLabel = (name) => `Hello, ${name}!`;",
      },
      {
        name: "src/components/Button.jsx",
        content: [
          'import { formatLabel } from "../utils/format";',
          "export default function Button({ name }) {",
          '  return <button className="btn">{formatLabel(name)}</button>;',
          "}",
        ].join("\n"),
      },
      {
        name: "src/App.jsx",
        content: [
          'import Button from "./components/Button";',
          "export default function App() {",
          '  return <main><Button name="MindSkill" /></main>;',
          "}",
        ].join("\n"),
      },
    ],
  }, { buildId: "multifile-2" });

  assert.equal(result.success, true);
  assert.match(result.bundledJs, /Hello, \$\{name\}!/);
  assert.match(result.bundledJs, /className:\s*"btn"/);
  assert.equal(result.diagnostics.length, 0);
});

test("3. Compiles TSX and TypeScript modules cleanly while resolving index.jsx and index.tsx", async () => {
  const result = await compileWithEsbuild(esbuild, {
    id: 3,
    type: "Projects",
    files: [
      {
        name: "src/ui/index.tsx",
        content: [
          "export interface BadgeProps { label: string; }",
          "export function Badge({ label }: BadgeProps) {",
          '  return <span className="badge">{label}</span>;',
          "}",
        ].join("\n"),
      },
      {
        name: "src/widgets/index.jsx",
        content: [
          'import { Badge } from "../ui";',
          "export default function Widget() { return <Badge label=\"TSX OK\" />; }",
        ].join("\n"),
      },
      {
        name: "src/App.tsx",
        content: [
          'import Widget from "./widgets";',
          'import { Sparkles } from "lucide-react";',
          "export default function App() {",
          "  const title: string = 'Typed Dashboard';",
          "  return <div><h1>{title}</h1><Sparkles /><Widget /></div>;",
          "}",
        ].join("\n"),
      },
    ],
  }, { buildId: "tsx-3" });

  assert.equal(result.success, true);
  assert.equal(result.entryFile, "src/App.tsx");
  assert.doesNotMatch(result.bundledJs, /interface BadgeProps|:\s*string/);
  assert.match(result.bundledJs, /Typed Dashboard/);
  assert.match(result.bundledJs, /from "lucide-react"/);
  assert.ok(result.usedDependencies.includes("lucide-react"));
  assert.ok(result.importMap.imports["lucide-react"].includes("external=react,react-dom"));
});

test("4. Bundles imported CSS, standalone CSS without duplication, and JSON modules", async () => {
  const result = await compileWithEsbuild(esbuild, {
    id: 4,
    type: "Projects",
    files: [
      {
        name: "src/config/theme.json",
        content: JSON.stringify({ brand: "MindSkill", accent: "#7c3aed" }),
      },
      {
        name: "src/App.css",
        content: ".card { border-radius: 12px; background: white; }",
      },
      {
        name: "src/extra.css",
        content: ".standalone-only { color: emerald; }",
      },
      {
        name: "src/App.jsx",
        content: [
          'import "./App.css";',
          'import theme from "./config/theme.json";',
          "export default function App() {",
          '  return <div className="card">{theme.brand}</div>;',
          "}",
        ].join("\n"),
      },
    ],
  }, { buildId: "css-json-4" });

  assert.equal(result.success, true);
  assert.match(result.bundledCss, /border-radius:\s*12px/);
  assert.match(result.bundledCss, /\.standalone-only \{ color: emerald; \}/);
  assert.equal((result.bundledCss.match(/border-radius:\s*12px/g) || []).length, 1);
  assert.match(result.bundledJs, /MindSkill/);
  assert.match(result.bundledJs, /#7c3aed/);
});

test("5. Rejects unknown npm packages, arbitrary URL imports, and Node/SSR modules before execution", async () => {
  const unknownPkg = await compileWithEsbuild(esbuild, [
    {
      name: "src/App.jsx",
      content: 'import axios from "axios"; export default function App() { return <div />; }',
    },
  ], { buildId: "disallow-npm" });
  assert.equal(unknownPkg.success, false);
  assert.match(unknownPkg.diagnostics[0].message, /allowlist/i);

  const arbitraryCdn = await compileWithEsbuild(esbuild, [
    {
      name: "src/App.jsx",
      content: 'import evil from "https://evil.example.com/malicious.js"; export default () => <div />;',
    },
  ], { buildId: "disallow-url" });
  assert.equal(arbitraryCdn.success, false);
  assert.match(arbitraryCdn.diagnostics[0].message, /External URL imports are not permitted/i);

  for (const modName of ["fs", "path", "express", "next/server", "node:crypto"]) {
    const blocked = await compileWithEsbuild(esbuild, [
      {
        name: "src/App.jsx",
        content: `import mod from "${modName}"; export default function App() { return <div />; }`,
      },
    ], { buildId: `disallow-${modName}` });
    assert.equal(blocked.success, false, `Expected module "${modName}" to be rejected`);
    assert.match(blocked.diagnostics[0].message, /Node\.js built-in|Server-side package/i);
  }
});

test("6. Rejects path traversal, absolute paths, invalid entries, and duplicate normalized filenames", async () => {
  const traversal = await compileWithEsbuild(esbuild, [
    { name: "../secrets.jsx", content: "export default () => null;" },
  ]);
  assert.equal(traversal.success, false);
  assert.match(traversal.diagnostics[0].message, /Path traversal/i);

  const escapeImport = await compileWithEsbuild(esbuild, [
    { name: "src/App.jsx", content: 'import x from "../../outside"; export default () => <div />;' },
  ]);
  assert.equal(escapeImport.success, false);
  assert.match(escapeImport.diagnostics[0].message, /escapes project root/i);

  const absPosix = await compileWithEsbuild(esbuild, [
    { name: "/etc/passwd", content: "root:x:0:0" },
  ]);
  assert.equal(absPosix.success, false);
  assert.match(absPosix.diagnostics[0].message, /Absolute file paths/i);

  const absWin = await compileWithEsbuild(esbuild, [
    { name: "C:\\Users\\admin\\App.jsx", content: "export default () => <div />;" },
  ]);
  assert.equal(absWin.success, false);
  assert.match(absWin.diagnostics[0].message, /Absolute file paths/i);

  const duplicate = await compileWithEsbuild(esbuild, [
    { name: "src/App.jsx", content: "export default () => <div />;" },
    { name: "./src/App.jsx", content: "export default () => <p />;" },
  ]);
  assert.equal(duplicate.success, false);
  assert.match(duplicate.diagnostics[0].message, /Duplicate normalized file path/i);

  const invalidEntry = await compileWithEsbuild(esbuild, [
    { name: "src/App.jsx", content: null },
  ]);
  assert.equal(invalidEntry.success, false);
  assert.match(invalidEntry.diagnostics[0].message, /Invalid file entry/i);
});

test("7. Reports syntax errors with accurate file path, line number, and column diagnostics", async () => {
  const broken = await compileWithEsbuild(esbuild, [
    {
      name: "src/components/Broken.jsx",
      content: [
        "export default function Broken() {",
        "  const value = ;",
        "  return <div>{value}</div>;",
        "}",
      ].join("\n"),
    },
    {
      name: "src/App.jsx",
      content: 'import Broken from "./components/Broken"; export default () => <Broken />;',
    },
  ], { buildId: "syntax-err" });

  assert.equal(broken.success, false);
  assert.equal(broken.bundledJs, "");
  assert.ok(broken.diagnostics.length >= 1);
  const diag = broken.diagnostics[0];
  assert.equal(diag.severity, "error");
  assert.equal(diag.file, "src/components/Broken.jsx");
  assert.equal(diag.line, 2);
  assert.ok(typeof diag.column === "number" && diag.column >= 0);
  assert.match(diag.message, /Unexpected/i);
});

test("8. Bounded Web Worker supports timeout termination, cancellation, recovery, and stale-result rejection (mocked worker)", async () => {
  const workersCreated = [];
  const createMockWorker = () => {
    const w = {
      posted: [],
      terminated: false,
      onmessage: null,
      onerror: null,
      postMessage(msg) {
        this.posted.push(msg);
      },
      terminate() {
        this.terminated = true;
      },
      emitResult(buildId, result) {
        this.onmessage?.({ data: { type: "COMPILE_RESULT", buildId, result } });
      },
    };
    workersCreated.push(w);
    return w;
  };

  const bundler = createReactPreviewBundler({
    createWorkerFn: createMockWorker,
    timeoutMs: 40,
  });

  // Lazy guarantee: worker does not exist before first build request
  assert.equal(bundler.hasActiveWorker(), false);
  assert.equal(bundler.getWorkerSpawnCount(), 0);

  const sampleArtifact = {
    id: 10,
    files: [{ name: "src/App.jsx", content: "export default () => <h1>Hi</h1>;" }],
  };

  // A. Superseding + stale result rejection
  const p1 = bundler.bundleReactArtifact(sampleArtifact, { buildId: "b1" });
  const p2 = bundler.bundleReactArtifact(sampleArtifact, { buildId: "b2" });
  assert.equal(bundler.getWorkerSpawnCount(), 1, "Single bounded worker must be reused");

  const r1 = await p1;
  assert.equal(r1.success, false);
  assert.equal(r1.canceled, true);
  assert.equal(r1.stale, true);

  // Even if worker later sends delayed result for canceled build b1, it must be ignored cleanly
  workersCreated[0].emitResult("b1", { success: true, bundledJs: "SHOULD_BE_IGNORED", diagnostics: [] });

  // Active build b2 resolves when worker responds for b2
  workersCreated[0].emitResult("b2", {
    success: true,
    bundledJs: "const ok = true;",
    bundledCss: "",
    usedDependencies: ["react"],
    importMap: { imports: {} },
    entryFile: "src/App.jsx",
    diagnostics: [],
  });
  const r2 = await p2;
  assert.equal(r2.success, true);
  assert.equal(r2.buildId, "b2");
  assert.equal(r2.bundledJs, "const ok = true;");

  // B. Explicit manual cancelBuild
  const pCancel = bundler.bundleReactArtifact(sampleArtifact, { buildId: "b-cancel" });
  assert.equal(bundler.cancelBuild("b-cancel"), true);
  const rCancel = await pCancel;
  assert.equal(rCancel.canceled, true);

  // C. Worker timeout terminates hung worker and recovers with a fresh worker on subsequent build
  const rTimeout = await bundler.bundleReactArtifact(sampleArtifact, { buildId: "b-timeout", timeoutMs: 25 });
  assert.equal(rTimeout.success, false);
  assert.equal(rTimeout.timedOut, true);
  assert.equal(workersCreated[0].terminated, true);
  assert.equal(bundler.hasActiveWorker(), false);

  const pRecover = bundler.bundleReactArtifact(sampleArtifact, { buildId: "b-recover", timeoutMs: 500 });
  assert.equal(bundler.getWorkerSpawnCount(), 2, "Fresh worker spawned safely after timeout termination");
  workersCreated[1].emitResult("b-recover", {
    success: true,
    bundledJs: "recovered();",
    bundledCss: "",
    usedDependencies: [],
    importMap: { imports: {} },
    entryFile: "src/App.jsx",
    diagnostics: [],
  });
  const rRecover = await pRecover;
  assert.equal(rRecover.success, true);
  assert.equal(rRecover.bundledJs, "recovered();");

  bundler.dispose();
  assert.equal(workersCreated[1].terminated, true);
});

test("9. Classic HTML preview path does not initialize esbuild-wasm or spawn any compiler worker", () => {
  const html = buildPreviewDoc([
    { name: "index.html", content: "<!DOCTYPE html><html><head></head><body><h1>Classic</h1></body></html>" },
    { name: "style.css", content: "h1 { color: black; }" },
    { name: "script.js", content: "console.log('classic');" },
  ]);

  assert.match(html, /<h1>Classic<\/h1>/);
  assert.equal(defaultReactPreviewBundler.hasActiveWorker(), false);
  assert.equal(defaultReactPreviewBundler.getWorkerSpawnCount(), 0);
});
