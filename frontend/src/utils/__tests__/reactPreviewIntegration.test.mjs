import test from "node:test";
import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import vm from "node:vm";
import { fileURLToPath } from "node:url";
import * as esbuild from "esbuild-wasm";
import {
  ARTIFACT_PREVIEW_MODES,
  PREVIEW_ERROR_MESSAGE_TYPE,
  appendPreviewError,
  buildPreviewDoc,
  buildReactPreviewDoc,
  buildSandboxBootstrapScript,
  classifyPreviewArtifact,
  computePreviewSessionId,
  formatCompileDiagnosticsAsErrors,
  parsePreviewErrorEvent,
} from "../previewBuilder.js";
import {
  ALLOWED_SANDBOX_PACKAGES,
  compileWithEsbuild,
} from "../reactVirtualFs.js";
import {
  createReactPreviewBundler,
  defaultReactPreviewBundler,
} from "../reactPreviewBundler.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ARTIFACT_JSX_PATH = path.resolve(__dirname, "../../components/Artifact.jsx");

test("1. Classifies classic web projects cleanly and builds HTML without spawning compiler worker", () => {
  const files = [
    { name: "index.html", content: "<!DOCTYPE html><html><head></head><body><h1>Classic UI</h1></body></html>" },
    { name: "styles.css", content: "h1 { color: #7c3aed; }" },
    { name: "app.js", content: "document.querySelector('h1').dataset.ready = '1';" },
  ];

  const classification = classifyPreviewArtifact(files);
  assert.equal(classification.mode, ARTIFACT_PREVIEW_MODES.CLASSIC_WEB);
  assert.equal(classification.canPreview, true);

  const html = buildPreviewDoc(files, { sessionId: "classic-sess-1" });
  assert.match(html, /<h1>Classic UI<\/h1>/);
  assert.equal(defaultReactPreviewBundler.hasActiveWorker(), false);
  assert.equal(defaultReactPreviewBundler.getWorkerSpawnCount(), 0);
});

test("2. Classifies client React/JSX/TSX projects, compiles via esbuild-wasm, and builds isolated React srcDoc", async () => {
  const files = [
    { name: "index.html", content: '<!DOCTYPE html><html><head><title>Counter & "App"</title></head><body><script type="module" src="/src/main.jsx"></script><div id="root"></div></body></html>' },
    { name: "src/styles.css", content: '.btn { color: #7c3aed; } .btn::after { content: "</style>"; }' },
    {
      name: "src/App.jsx",
      content: [
        'import { useState } from "react";',
        'import { Sparkles } from "lucide-react";',
        'import "./styles.css";',
        "export default function App() {",
        "  const [count, setCount] = useState(0);",
        '  const trap = "</script>";',
        '  return <button className="btn" onClick={() => setCount(c => c + 1)}><Sparkles /> {count} {trap}</button>;',
        "}",
      ].join("\n"),
    },
  ];

  const classification = classifyPreviewArtifact(files);
  assert.equal(classification.mode, ARTIFACT_PREVIEW_MODES.CLIENT_REACT);
  assert.equal(classification.canPreview, true);

  const compiled = await compileWithEsbuild(esbuild, { id: 101, files }, { buildId: "react-ok-1" });
  assert.equal(compiled.success, true);

  const sessionId = computePreviewSessionId({ id: 101 }, files, 0);
  const srcDoc = buildReactPreviewDoc({ compiled, files, sessionId });

  assert.match(srcDoc, /^<!DOCTYPE html>/i);
  assert.match(srcDoc, /<div id="root"><\/div>/);
  assert.doesNotMatch(srcDoc, /src="\/src\/main\.jsx"/, "Dead Vite entry script tag must be stripped");
  assert.match(srcDoc, /<script data-mindskill-sandbox="bootstrap">/);
  assert.match(srcDoc, /<script type="importmap" data-mindskill-importmap="true">/);
  assert.match(srcDoc, /<script type="module" data-mindskill-react-bundle="true">/);

  // Import map strictly precedes module bundle script and pins approved React runtime only
  const importMapPos = srcDoc.indexOf('type="importmap"');
  const modulePos = srcDoc.indexOf('type="module"');
  assert.ok(importMapPos > -1 && modulePos > importMapPos);

  const importMapMatch = srcDoc.match(/<script type="importmap"[^>]*>([\s\S]*?)<\/script>/i);
  const parsedMap = JSON.parse(importMapMatch[1]);
  assert.equal(parsedMap.imports.react, ALLOWED_SANDBOX_PACKAGES.react.url);
  assert.equal(parsedMap.imports["react-dom/client"], ALLOWED_SANDBOX_PACKAGES["react-dom/client"].url);
  assert.equal(parsedMap.imports["lucide-react"], ALLOWED_SANDBOX_PACKAGES["lucide-react"].url);

  // Escaped closing tags prevent breaking style/script enclosures
  const cssMatch = srcDoc.match(/<style data-mindskill-react-css="true">([\s\S]*?)<\/style>/i);
  assert.ok(cssMatch && cssMatch[1].includes("<\\/style>"));
  assert.doesNotMatch(cssMatch[1], /<\/style>/i);

  const bundleMatch = srcDoc.match(/<script type="module" data-mindskill-react-bundle="true">([\s\S]*?)<\/script>/i);
  assert.ok(bundleMatch && bundleMatch[1].includes("<\\/script>"));
  assert.doesNotMatch(bundleMatch[1], /<\/script>/i);
});

test("3. Unsupported projects (Next.js SSR, Node/Express, Python, Java) produce honest non-executable classification", () => {
  const unsupportedFixtures = [
    {
      label: "Next.js App Router API route",
      files: [
        { name: "app/api/users/route.ts", content: 'import { NextResponse } from "next/server"; export async function GET() {}' },
        { name: "app/page.jsx", content: "export default function Page() { return <h1>Hi</h1>; }" },
      ],
    },
    {
      label: "Next.js SSR page with next/headers",
      files: [
        { name: "src/app/page.tsx", content: 'import { cookies } from "next/headers"; export default function Page() { return <div />; }' },
      ],
    },
    {
      label: "Node / Express backend with HTML",
      files: [
        { name: "index.html", content: "<h1>Admin</h1>" },
        { name: "server.js", content: 'import express from "express"; const app = express(); app.listen(3000);' },
      ],
    },
    {
      label: "Python backend",
      files: [
        { name: "app.py", content: 'from fastapi import FastAPI\napp = FastAPI()' },
      ],
    },
    {
      label: "Java service",
      files: [
        { name: "Main.java", content: "public class Main { public static void main(String[] args) {} }" },
      ],
    },
    {
      label: "Package.json declaring next/express",
      files: [
        { name: "package.json", content: JSON.stringify({ dependencies: { express: "^4.18.0", react: "^19.0.0" } }) },
        { name: "src/App.jsx", content: "export default () => <div>Hi</div>;" },
      ],
    },
  ];

  for (const fixture of unsupportedFixtures) {
    const result = classifyPreviewArtifact(fixture.files);
    assert.equal(result.mode, ARTIFACT_PREVIEW_MODES.UNSUPPORTED, `Expected UNSUPPORTED for ${fixture.label}`);
    assert.equal(result.canPreview, false);
    assert.ok(typeof result.reason === "string" && result.reason.length > 10);
  }
});

test("4. Compilation failures map cleanly into redacted 'compile' console diagnostics with file, line, and column", async () => {
  const brokenFiles = [
    {
      name: "src/Broken.jsx",
      content: [
        'const secretHint = "Bearer leak_token_12345";',
        "export default function Broken() {",
        "  const x = ;",
        "  return <div>{x}</div>;",
        "}",
      ].join("\n"),
    },
  ];

  const compiled = await compileWithEsbuild(esbuild, brokenFiles, { buildId: "broken-1" });
  assert.equal(compiled.success, false);
  assert.equal(buildReactPreviewDoc({ compiled, files: brokenFiles, sessionId: "broken-1" }), "");

  const consoleErrors = formatCompileDiagnosticsAsErrors([
    ...compiled.diagnostics,
    {
      severity: "error",
      message: "Failed resolving https://api.example.com?api_key=AIzaSyTESTSECRET987654",
      file: "src/Broken.jsx",
      line: 3,
      column: 12,
    },
    {
      severity: "warning",
      message: "Unused variable warning should not appear as fatal compile error",
      file: "src/Broken.jsx",
      line: 1,
      column: 1,
    },
  ]);

  assert.ok(consoleErrors.length >= 2);
  assert.equal(consoleErrors[0].kind, "compile");
  assert.equal(consoleErrors[0].source, "src/Broken.jsx");
  assert.equal(consoleErrors[0].line, 3);
  assert.ok(typeof consoleErrors[0].column === "number");
  assert.doesNotMatch(consoleErrors[1].message, /AIzaSyTESTSECRET987654/);
  assert.ok(consoleErrors[1].message.includes("[REDACTED]"));
});

test("5. Switching between classic and React artifacts updates classification, mode, and session ID deterministically", () => {
  const classicArtifact = {
    id: "art-1",
    files: [{ name: "index.html", content: "<!DOCTYPE html><html><body><h1>Classic</h1></body></html>" }],
  };
  const reactArtifact = {
    id: "art-2",
    files: [{ name: "src/App.jsx", content: "export default function App() { return <h1>React</h1>; }" }],
  };
  const unsupportedArtifact = {
    id: "art-3",
    files: [{ name: "main.py", content: "print('server')" }],
  };

  assert.equal(classifyPreviewArtifact(classicArtifact.files).mode, ARTIFACT_PREVIEW_MODES.CLASSIC_WEB);
  assert.equal(classifyPreviewArtifact(reactArtifact.files).mode, ARTIFACT_PREVIEW_MODES.CLIENT_REACT);
  assert.equal(classifyPreviewArtifact(unsupportedArtifact.files).mode, ARTIFACT_PREVIEW_MODES.UNSUPPORTED);

  const classicSession = computePreviewSessionId(classicArtifact, classicArtifact.files, 0);
  const reactSession = computePreviewSessionId(reactArtifact, reactArtifact.files, 0);
  const reactReloadedSession = computePreviewSessionId(reactArtifact, reactArtifact.files, 1);

  assert.notEqual(classicSession, reactSession);
  assert.notEqual(reactSession, reactReloadedSession);
});

test("6. Superseded React builds reject stale responses cleanly and bundler disposes worker cleanly", async () => {
  const workers = [];
  const createMockWorker = () => {
    const w = {
      terminated: false,
      onmessage: null,
      onerror: null,
      postMessage() {},
      terminate() {
        this.terminated = true;
      },
      emit(buildId, result) {
        this.onmessage?.({ data: { type: "COMPILE_RESULT", buildId, result } });
      },
    };
    workers.push(w);
    return w;
  };

  const bundler = createReactPreviewBundler({ createWorkerFn: createMockWorker });
  const firstFiles = [{ name: "src/App.jsx", content: "export default () => <h1>Old</h1>;" }];
  const secondFiles = [{ name: "src/App.jsx", content: "export default () => <h1>New</h1>;" }];

  const firstPromise = bundler.bundleReactArtifact(firstFiles, { buildId: "sess-old" });
  const secondPromise = bundler.bundleReactArtifact(secondFiles, { buildId: "sess-new" });

  // Stale worker completion for superseded build is ignored cleanly
  workers[0].emit("sess-old", {
    success: true,
    bundledJs: "STALE_RESULT();",
    bundledCss: "",
    usedDependencies: [],
    importMap: { imports: {} },
    diagnostics: [],
  });
  workers[0].emit("sess-new", {
    success: true,
    bundledJs: "FRESH_RESULT();",
    bundledCss: "",
    usedDependencies: ["react"],
    importMap: { imports: {} },
    diagnostics: [],
  });

  const firstResult = await firstPromise;
  const secondResult = await secondPromise;

  assert.equal(firstResult.success, false);
  assert.equal(firstResult.canceled, true);
  assert.equal(firstResult.stale, true);

  assert.equal(secondResult.success, true);
  assert.equal(secondResult.bundledJs, "FRESH_RESULT();");

  bundler.dispose();
  assert.equal(bundler.hasActiveWorker(), false);
  assert.equal(workers[0].terminated, true);
});

test("7. Compiled SandboxErrorBoundary catches throwing React render, shows plain-text fallback with retry, and forwards redacted error", async () => {
  const compiled = await compileWithEsbuild(esbuild, [
    {
      name: "src/App.jsx",
      content: [
        "let shouldThrow = true;",
        "export function recoverRender() { shouldThrow = false; }",
        "export default function ThrowingWidget() {",
        "  if (shouldThrow) {",
        '    throw new Error("Render crash ?token=SUPER_SECRET_42 <img src=x onerror=alert(1)>");',
        "  }",
        '  return "<recovered-view>";',
        "}",
      ].join("\n"),
    },
  ], { buildId: "eb-test" });

  assert.equal(compiled.success, true);

  // Transform ESM external imports inside compiled bundle to CommonJS so Node vm can execute exact compiled code
  const cjsBundle = await esbuild.transform(compiled.bundledJs, { format: "cjs", target: "es2022" });

  const postedMessages = [];
  const mockParent = {
    postMessage(payload) {
      postedMessages.push(payload);
    },
  };
  const sessionId = "eb-session-7";
  const mockWindow = {
    console,
    parent: mockParent,
    addEventListener() {},
  };
  mockWindow.window = mockWindow;

  // Install the real bootstrap script first to expose redacted `window.__mindskillReportError`
  vm.runInNewContext(buildSandboxBootstrapScript(sessionId), {
    window: mockWindow,
    console,
    setTimeout,
  });

  let mountedVnode = null;
  class FakeComponent {
    constructor(props) {
      this.props = props || {};
      this.state = {};
    }
    setState(partial) {
      this.state = {
        ...this.state,
        ...(typeof partial === "function" ? partial(this.state, this.props) : partial),
      };
    }
  }

  const fakeReact = {
    Component: FakeComponent,
    createElement(type, props, ...children) {
      return { type, props: props || {}, children };
    },
  };
  const fakeJsxRuntime = {
    jsx: (type, props) => ({ type, props }),
    jsxs: (type, props) => ({ type, props }),
  };
  const fakeReactDomClient = {
    createRoot() {
      return {
        render(vnode) {
          mountedVnode = vnode;
        },
      };
    },
  };

  const sandboxCtx = vm.createContext({
    window: mockWindow,
    document: {
      getElementById: (id) => (id === "root" ? { id: "root" } : null),
    },
    console,
    require(specifier) {
      if (specifier === "react") return fakeReact;
      if (specifier === "react/jsx-runtime" || specifier === "react/jsx-dev-runtime") return fakeJsxRuntime;
      if (specifier === "react-dom/client") return fakeReactDomClient;
      throw new Error(`Unexpected module require: ${specifier}`);
    },
    exports: {},
    module: { exports: {} },
  });

  vm.runInContext(cjsBundle.code, sandboxCtx);

  assert.ok(mountedVnode && typeof mountedVnode.type === "function", "Expected SandboxErrorBoundary wrapping ResolvedRoot");
  const BoundaryClass = mountedVnode.type;
  const boundary = new BoundaryClass(mountedVnode.props);

  // Attempt rendering child component and simulate React ErrorBoundary capture lifecycle
  const ChildType = mountedVnode.children[0].type;
  let renderedFallback = null;
  try {
    ChildType();
  } catch (err) {
    boundary.state = { ...boundary.state, ...BoundaryClass.getDerivedStateFromError(err) };
    boundary.componentDidCatch(err, { componentStack: "\n    at ThrowingWidget\n    at SandboxErrorBoundary" });
    renderedFallback = boundary.render();
  }

  assert.ok(renderedFallback, "ErrorBoundary must render fallback element when child throws");
  assert.equal(renderedFallback.props.role, "alert");
  assert.equal(renderedFallback.props["data-mindskill-error-boundary"], "true");

  const fallbackText = JSON.stringify(renderedFallback.children);
  assert.match(fallbackText, /React Runtime Error/);
  assert.match(fallbackText, /Render crash/);
  assert.match(fallbackText, /Try Again/);
  assert.ok(!renderedFallback.props.dangerouslySetInnerHTML, "Fallback must render plain text only without raw HTML injection");

  // Verify runtime error reached parent postMessage channel and redacted secret token
  assert.equal(postedMessages.length, 1);
  assert.equal(postedMessages[0].type, PREVIEW_ERROR_MESSAGE_TYPE);
  assert.equal(postedMessages[0].kind, "runtime");
  assert.doesNotMatch(postedMessages[0].message, /SUPER_SECRET_42/);
  assert.ok(postedMessages[0].message.includes("[REDACTED]"));

  const parsed = parsePreviewErrorEvent(
    { source: sandboxCtx, origin: "null", data: postedMessages[0] },
    { expectedWindow: sandboxCtx, expectedSessionId: sessionId }
  );
  assert.ok(parsed);
  assert.equal(parsed.kind, "runtime");

  // Verify parent appendPreviewError stores the boundary error cleanly
  const list = appendPreviewError([], parsed);
  assert.equal(list.length, 1);
  assert.equal(list[0].source, "at ThrowingWidget");
});

test("8. Artifact.jsx enforces strict iframe sandbox attributes and integrates bundler cleanly without allow-same-origin", () => {
  const source = fs.readFileSync(ARTIFACT_JSX_PATH, "utf8");

  // Sandbox integrity checks
  assert.match(source, /sandbox="allow-scripts allow-modals allow-forms"/);
  assert.doesNotMatch(source, /allow-same-origin|allow-top-navigation|allow-popups|allow-downloads/);

  // Integration wiring checks
  assert.match(source, /\bclassifyPreviewArtifact\b/);
  assert.match(source, /\bbuildReactPreviewDoc\b/);
  assert.match(source, /\bformatCompileDiagnosticsAsErrors\b/);
  assert.match(source, /\bdefaultReactPreviewBundler\b/);
  assert.match(source, /bundler\.cancelBuild\(/);
  assert.match(source, /bundler\.dispose\(/);
  assert.match(source, /unsupported-preview-notice/);
});
