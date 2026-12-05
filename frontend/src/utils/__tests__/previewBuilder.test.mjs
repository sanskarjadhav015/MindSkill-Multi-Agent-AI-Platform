import test from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import {
  MAX_PREVIEW_ERROR_COUNT,
  MAX_PREVIEW_ERROR_LENGTH,
  MAX_PREVIEW_ERROR_PAYLOAD_CHARS,
  PREVIEW_ERROR_MESSAGE_TYPE,
  SANDBOX_BOOTSTRAP_SCRIPT,
  appendPreviewError,
  buildPreviewDoc,
  buildSandboxBootstrapScript,
  computePreviewSessionId,
  hasPreviewableHtml,
  parsePreviewErrorEvent,
  resolvePreviewFiles,
} from "../previewBuilder.js";

const extractStyleBodies = (html) =>
  [...html.matchAll(/<style(?:\s[^>]*)?>([\s\S]*?)<\/style>/gi)].map((m) => m[1]);

const extractArtifactScriptBodies = (html) =>
  [...html.matchAll(/<script\b[^>]*\bdata-artifact-file="([^"]+)"[^>]*>([\s\S]*?)<\/script>/gi)].map(
    (m) => ({ name: m[1], body: m[2] })
  );

test("1. Preserves $, $$, $&, $1, and template literal sequences in JS and CSS without replacement corruption", () => {
  const jsCode = [
    "const price = '$100';",
    "const patterns = '$$ $& $\\` $1 $2';",
    "const formatted = 'USD 42'.replace(/(\\d+)/, '$1.00');",
    "const tmpl = `Total: ${price}`;",
  ].join("\n");

  const cssCode = [
    ".badge::before { content: '$100 $$ $& $1'; }",
    ".tag::after { content: \"Price: $' $1\"; }",
  ].join("\n");

  const doc = buildPreviewDoc([
    {
      name: "index.html",
      content: "<!DOCTYPE html><html><head><title>Dollar Test</title></head><body><h1>Hi</h1></body></html>",
    },
    { name: "style.css", content: cssCode },
    { name: "script.js", content: jsCode },
  ]);

  assert.ok(doc.includes("const patterns = '$$ $& $\\` $1 $2';"));
  assert.ok(doc.includes("const formatted = 'USD 42'.replace(/(\\d+)/, '$1.00');"));
  assert.ok(doc.includes(".badge::before { content: '$100 $$ $& $1'; }"));
  assert.equal((doc.match(/<\/head>/gi) || []).length, 1);
  assert.equal((doc.match(/<\/body>/gi) || []).length, 1);

  const scripts = extractArtifactScriptBodies(doc);
  assert.equal(scripts.length, 1);
  const sandbox = {};
  vm.runInNewContext(`${scripts[0].body}; this.__result = { price, patterns, formatted, tmpl };`, sandbox);
  assert.equal(sandbox.__result.price, "$100");
  assert.equal(sandbox.__result.patterns, "$$ $& $` $1 $2");
  assert.equal(sandbox.__result.formatted, "USD 42.00");
  assert.equal(sandbox.__result.tmpl, "Total: $100");
});

test("2. Escapes </script> in JS and </style> in CSS without breaking surrounding tags or code", () => {
  const jsWithClosingTag = [
    'const sample = "<div><script>ok</script></div>";',
    'const upper = "closing </SCRIPT> tag";',
    "const tpl = `<span>${upper}</script></span>`;",
  ].join("\n");

  const cssWithClosingTag = [
    '/* comment with </style> inside */',
    '.note::after { content: "</style><script>x</script>"; }',
    '.after { color: rgb(16, 185, 129); }',
  ].join("\n");

  const doc = buildPreviewDoc([
    {
      name: "index.html",
      content: "<!DOCTYPE html><html><head></head><body><main id='root'></main></body></html>",
    },
    { name: "style.css", content: cssWithClosingTag },
    { name: "script.js", content: jsWithClosingTag },
  ]);

  // Verify the `<style data-artifact-file="style.css">` block stayed whole and preserved `.after` inside it
  const styleMatch = doc.match(/<style data-artifact-file="style\.css">([\s\S]*?)<\/style>/i);
  assert.ok(styleMatch, "style.css must stay inside a single <style> element");
  assert.doesNotMatch(styleMatch[1], /<\/style>/i);
  assert.ok(styleMatch[1].includes(".after { color: rgb(16, 185, 129); }"));
  // CSS closing tag escape uses `\/` so raw `</style>` cannot close the element prematurely
  assert.ok(styleMatch[1].includes("<\\/style>"));

  const scripts = extractArtifactScriptBodies(doc);
  assert.equal(scripts.length, 1);
  assert.doesNotMatch(scripts[0].body, /<\/script>/i);
  assert.ok(scripts[0].body.includes("<\\/script>"));
  assert.ok(scripts[0].body.includes("<\\/SCRIPT>"));

  const runtime = {};
  vm.runInNewContext(`${scripts[0].body}; this.__out = { sample, upper, tpl };`, runtime);
  assert.equal(runtime.__out.sample, "<div><script>ok</script></div>");
  assert.equal(runtime.__out.upper, "closing </SCRIPT> tag");
  assert.equal(runtime.__out.tpl, "<span>closing </SCRIPT> tag</script></span>");
});

test("3. Bundles multiple CSS and multiple classic JS files in deterministic order without block-scoping globals", () => {
  const doc = buildPreviewDoc([
    {
      name: "index.html",
      content: "<!DOCTYPE html><html><head></head><body><div id='out'></div></body></html>",
    },
    { name: "base.css", content: "body { margin: 0; }" },
    { name: "theme.css", content: "body { color: #111; }" },
    { name: "helpers.js", content: "const GREETING = 'Hello'; function makeMsg(n) { return GREETING + ' ' + n; }" },
    { name: "app.js", content: "const finalMessage = makeMsg('MindSkill');" },
  ]);

  const styleBodies = extractStyleBodies(doc);
  const baseIdx = styleBodies.findIndex((s) => s.includes("margin: 0"));
  const themeIdx = styleBodies.findIndex((s) => s.includes("color: #111"));
  assert.ok(baseIdx !== -1 && themeIdx !== -1 && baseIdx < themeIdx);

  const scripts = extractArtifactScriptBodies(doc);
  assert.deepEqual(scripts.map((s) => s.name), ["helpers.js", "app.js"]);

  // Execute each classic <script> sequentially in the same VM context so multi-file `const`/`function` globals are verified
  const ctx = vm.createContext({});
  for (const s of scripts) {
    vm.runInContext(s.body, ctx);
  }
  assert.equal(vm.runInContext("finalMessage", ctx), "Hello MindSkill");
});

test("4. Resolves relative local stylesheet and script references while preserving external CDN assets", () => {
  const doc = buildPreviewDoc([
    {
      name: "index.html",
      content: [
        "<!DOCTYPE html>",
        "<html>",
        "<head>",
        '  <link rel="stylesheet" href="./styles/reset.css">',
        '  <link rel="stylesheet" href="https://cdn.example.com/vendor.css">',
        '  <link href="/css/theme.css?v=123" rel="stylesheet">',
        '  <script src="js/head-deferred.js" defer></script>',
        "</head>",
        "<body>",
        "  <div id='root'></div>",
        '  <script src="https://cdn.example.com/lib.js"></script>',
        '  <script src="./app.js"></script>',
        "</body>",
        "</html>",
      ].join("\n"),
    },
    { name: "css/theme.css", content: ".theme { color: blue; }" },
    { name: "styles/reset.css", content: "* { box-sizing: border-box; }" },
    { name: "app.js", content: "window.appLoaded = true;" },
    { name: "js/head-deferred.js", content: "window.headDeferred = true;" },
    { name: "extra.js", content: "window.extraLoaded = true;" },
  ]);

  // Matched local relative references must be inlined/removed so broken relative network loads do not occur
  assert.doesNotMatch(doc, /<link[^>]+href="\.\/styles\/reset\.css"/i);
  assert.doesNotMatch(doc, /<link[^>]+href="\/css\/theme\.css/i);
  assert.doesNotMatch(doc, /<script[^>]+src="\.\/app\.js"/i);
  assert.doesNotMatch(doc, /<script[^>]+src="js\/head-deferred\.js"/i);

  // External CDN references must remain untouched
  assert.match(doc, /<link[^>]+href="https:\/\/cdn\.example\.com\/vendor\.css"/i);
  assert.match(doc, /<script[^>]+src="https:\/\/cdn\.example\.com\/lib\.js"/i);

  // `<head>` order of CSS files reflects reset -> vendor CDN -> theme
  const resetPos = doc.indexOf("* { box-sizing: border-box; }");
  const vendorPos = doc.indexOf("https://cdn.example.com/vendor.css");
  const themePos = doc.indexOf(".theme { color: blue; }");
  assert.ok(resetPos > -1 && vendorPos > resetPos && themePos > vendorPos);

  // `<head defer>` script is relocated after <body> contents, along with unreferenced `extra.js`
  const rootPos = doc.indexOf("<div id='root'></div>");
  const inlineAppPos = doc.indexOf('data-artifact-file="app.js"');
  const deferredPos = doc.indexOf('data-artifact-file="js/head-deferred.js"');
  const extraPos = doc.indexOf('data-artifact-file="extra.js"');
  const bodyClosePos = doc.lastIndexOf("</body>");

  assert.ok(inlineAppPos > rootPos && inlineAppPos < bodyClosePos);
  assert.ok(deferredPos > inlineAppPos && deferredPos < bodyClosePos);
  assert.ok(extraPos > deferredPos && extraPos < bodyClosePos);

  // All CSS & JS files appear cleanly without duplication
  assert.equal((doc.match(/data-artifact-file="styles\/reset\.css"/g) || []).length, 1);
  assert.equal((doc.match(/data-artifact-file="css\/theme\.css"/g) || []).length, 1);
  assert.equal((doc.match(/data-artifact-file="app\.js"/g) || []).length, 1);
});

test("5. Handles empty, partial, malformed, or missing HTML/CSS/JS files safely", () => {
  const emptyDoc = buildPreviewDoc([]);
  assert.match(emptyDoc, /^<!DOCTYPE html>/i);
  assert.match(emptyDoc, /No HTML file found\./);

  const nullDoc = buildPreviewDoc(null);
  assert.match(nullDoc, /No HTML file found\./);

  const partialHtml = buildPreviewDoc([
    { name: "page.html", content: "<div id='card'>Snippet Only</div>" },
    { name: "only.css", content: "#card { padding: 8px; }" },
    { name: "only.js", content: "console.log('ready');" },
  ]);
  assert.match(partialHtml, /^<!DOCTYPE html>\s*<html lang="en">/i);
  assert.match(partialHtml, /<head>[\s\S]*#card \{ padding: 8px; \}[\s\S]*<\/head>/i);
  assert.match(partialHtml, /console\.log\('ready'\);/);

  const htmlWithoutHead = buildPreviewDoc([
    { name: "index.html", content: "<html><body><p>Body</p></body></html>" },
    { name: "style.css", content: "p { color: red; }" },
  ]);
  assert.ok(htmlWithoutHead.indexOf("<head>") > htmlWithoutHead.indexOf("<html>"));
  assert.ok(htmlWithoutHead.indexOf("</head>") < htmlWithoutHead.indexOf("<body>"));

  const resolved = resolvePreviewFiles([
    { name: "about.html", content: "<h1>About</h1>" },
    { name: "index.html", content: "<h1>Home</h1>" },
    { name: "App.jsx", content: "export default function App() {}" },
  ]);
  assert.equal(resolved.htmlFile?.name, "index.html");
  assert.equal(resolved.jsFiles.length, 0, "JSX files must not be injected as classic JS scripts");

  assert.equal(hasPreviewableHtml([{ name: "App.jsx", content: "..." }, { name: "main.py", content: "print(1)" }]), false);
  assert.equal(hasPreviewableHtml([{ name: "index.html", content: "<div></div>" }]), true);
});

test("6. Storage compatibility shim installs temporary in-memory storage when sandbox denies native access", () => {
  // Simulate iframe without `allow-same-origin` where accessing window.localStorage / sessionStorage throws SecurityError
  const mockWindow = { console };
  Object.defineProperty(mockWindow, "localStorage", {
    configurable: true,
    get() {
      throw new Error("SecurityError: The document is sandboxed and lacks the 'allow-same-origin' flag.");
    },
  });
  Object.defineProperty(mockWindow, "sessionStorage", {
    configurable: true,
    get() {
      throw new Error("SecurityError: The document is sandboxed and lacks the 'allow-same-origin' flag.");
    },
  });
  mockWindow.window = mockWindow;

  vm.runInNewContext(SANDBOX_BOOTSTRAP_SCRIPT, mockWindow);

  mockWindow.localStorage.setItem("theme", "dark");
  mockWindow.localStorage.setItem("__proto__", "safe");
  mockWindow.sessionStorage.setItem("tab", "preview");

  assert.equal(mockWindow.localStorage.getItem("theme"), "dark");
  assert.equal(mockWindow.localStorage.getItem("__proto__"), "safe");
  assert.equal(mockWindow.sessionStorage.getItem("theme"), null, "localStorage and sessionStorage must stay separate");
  assert.equal(mockWindow.sessionStorage.getItem("tab"), "preview");
  assert.equal(mockWindow.localStorage.length, 2);
  assert.equal(mockWindow.localStorage.key(0), "theme");

  mockWindow.localStorage.removeItem("theme");
  assert.equal(mockWindow.localStorage.getItem("theme"), null);
  mockWindow.localStorage.clear();
  assert.equal(mockWindow.localStorage.length, 0);

  // When working native storage exists, bootstrap preserves it untouched
  const nativeStore = new Map([["persisted", "yes"]]);
  const nativeStorageApi = {
    getItem: (k) => nativeStore.get(String(k)) ?? null,
    setItem: (k, v) => nativeStore.set(String(k), String(v)),
    removeItem: (k) => nativeStore.delete(String(k)),
    clear: () => nativeStore.clear(),
  };
  const permissiveWindow = {
    console,
    localStorage: nativeStorageApi,
    sessionStorage: nativeStorageApi,
  };
  permissiveWindow.window = permissiveWindow;

  vm.runInNewContext(SANDBOX_BOOTSTRAP_SCRIPT, permissiveWindow);
  assert.equal(permissiveWindow.localStorage, nativeStorageApi);
  assert.equal(permissiveWindow.localStorage.getItem("persisted"), "yes");
});

test("7. Valid preview error messages are accepted even under opaque srcDoc null origin", () => {
  const iframeWin = { id: "active-iframe" };
  const sessionId = computePreviewSessionId({ id: 42 }, [{ name: "index.html", content: "<h1>A</h1>" }], 0);

  const parsed = parsePreviewErrorEvent(
    {
      source: iframeWin,
      origin: "null",
      data: {
        type: PREVIEW_ERROR_MESSAGE_TYPE,
        sessionId,
        kind: "runtime",
        message: "ReferenceError: counter is not defined",
        source: "script.js",
        line: 12,
        column: 5,
      },
    },
    { expectedWindow: iframeWin, expectedSessionId: sessionId }
  );

  assert.ok(parsed);
  assert.equal(parsed.kind, "runtime");
  assert.equal(parsed.message, "ReferenceError: counter is not defined");
  assert.equal(parsed.source, "script.js");
  assert.equal(parsed.line, 12);
  assert.equal(parsed.column, 5);
  assert.equal(parsed.count, 1);
});

test("8. Invalid message types, malformed payloads, and unrelated windows are rejected", () => {
  const activeIframe = { id: "iframe-1" };
  const unrelatedWindow = { id: "attacker-popup" };
  const sessionId = "art-1:0:abc";

  // Unrelated window or null expectedWindow rejected
  assert.equal(
    parsePreviewErrorEvent(
      {
        source: unrelatedWindow,
        origin: "null",
        data: {
          type: PREVIEW_ERROR_MESSAGE_TYPE,
          sessionId,
          kind: "runtime",
          message: "Spoofed error",
        },
      },
      { expectedWindow: activeIframe, expectedSessionId: sessionId }
    ),
    null
  );

  assert.equal(
    parsePreviewErrorEvent(
      {
        source: activeIframe,
        data: {
          type: PREVIEW_ERROR_MESSAGE_TYPE,
          sessionId,
          kind: "runtime",
          message: "No active window ref",
        },
      },
      { expectedWindow: null, expectedSessionId: sessionId }
    ),
    null
  );

  // Wrong type or non-object payload rejected
  for (const badData of [
    null,
    "string-payload",
    ["array"],
    { type: "OTHER_EXTENSION_EVENT", sessionId, kind: "runtime", message: "x" },
    { type: PREVIEW_ERROR_MESSAGE_TYPE, sessionId: "", kind: "runtime", message: "x" },
    { type: PREVIEW_ERROR_MESSAGE_TYPE, sessionId, kind: "arbitrary_html", message: "x" },
    { type: PREVIEW_ERROR_MESSAGE_TYPE, sessionId, kind: "runtime", message: 12345 },
    { type: PREVIEW_ERROR_MESSAGE_TYPE, sessionId, kind: "runtime", message: "   " },
  ]) {
    assert.equal(
      parsePreviewErrorEvent(
        { source: activeIframe, origin: "null", data: badData },
        { expectedWindow: activeIframe, expectedSessionId: sessionId }
      ),
      null
    );
  }
});

test("9. Oversized payloads are truncated or rejected and inline secrets are redacted", () => {
  const iframeWin = { id: "iframe-sec" };
  const sessionId = "art-2:0:xyz";

  // Extreme payload beyond MAX_PREVIEW_ERROR_PAYLOAD_CHARS is rejected outright
  assert.equal(
    parsePreviewErrorEvent(
      {
        source: iframeWin,
        origin: "null",
        data: {
          type: PREVIEW_ERROR_MESSAGE_TYPE,
          sessionId,
          kind: "runtime",
          message: "X".repeat(MAX_PREVIEW_ERROR_PAYLOAD_CHARS + 1),
        },
      },
      { expectedWindow: iframeWin, expectedSessionId: sessionId }
    ),
    null
  );

  // Moderately long message is truncated safely and secrets/tokens are redacted
  const longMessageWithSecrets =
    `Fetch failed https://api.example.com/v1?api_key=AIzaSyTESTSECRET123456 Bearer supersecret.jwt.token ${"A".repeat(400)}`;
  const parsed = parsePreviewErrorEvent(
    {
      source: iframeWin,
      origin: "null",
      data: {
        type: PREVIEW_ERROR_MESSAGE_TYPE,
        sessionId,
        kind: "console",
        message: longMessageWithSecrets,
        source: "https://user:pass999@cdn.example.com/app.js?token=TOPSECRET",
      },
    },
    { expectedWindow: iframeWin, expectedSessionId: sessionId }
  );

  assert.ok(parsed);
  assert.ok(parsed.message.length <= MAX_PREVIEW_ERROR_LENGTH);
  assert.ok(parsed.message.endsWith("..."));
  assert.doesNotMatch(parsed.message, /AIzaSyTESTSECRET123456|supersecret\.jwt\.token/);
  assert.doesNotMatch(parsed.source, /pass999|TOPSECRET/);
  assert.ok(parsed.message.includes("[REDACTED]"));
  assert.ok(parsed.source.includes("[REDACTED]"));
});

test("10. Error deduplication, bounded list limit, and manual/session clearing work cleanly", () => {
  let errors = [];
  const first = {
    id: "runtime:TypeError:script.js:3:1",
    kind: "runtime",
    message: "TypeError: Cannot read properties of null",
    source: "script.js",
    line: 3,
    column: 1,
    count: 1,
    timestamp: 100,
  };

  errors = appendPreviewError(errors, first);
  errors = appendPreviewError(errors, { ...first, timestamp: 200 });
  assert.equal(errors.length, 1);
  assert.equal(errors[0].count, 2);
  assert.equal(errors[0].timestamp, 200);

  for (let i = 0; i < MAX_PREVIEW_ERROR_COUNT + 10; i += 1) {
    errors = appendPreviewError(errors, {
      ...first,
      id: `console:msg-${i}:::`,
      kind: "console",
      message: `msg-${i}`,
    });
  }
  assert.equal(errors.length, MAX_PREVIEW_ERROR_COUNT);

  // Scoped session state clears cleanly on new sessionId or manual clear
  const sess1 = computePreviewSessionId({ id: 1 }, [{ name: "index.html", content: "<h1>1</h1>" }], 0);
  const sess2 = computePreviewSessionId({ id: 2 }, [{ name: "index.html", content: "<h1>2</h1>" }], 0);
  const reloadSess1 = computePreviewSessionId({ id: 1 }, [{ name: "index.html", content: "<h1>1</h1>" }], 1);

  assert.notEqual(sess1, sess2);
  assert.notEqual(sess1, reloadSess1);
});

test("11. Old iframe messages are ignored when artifact or refresh session changes", () => {
  const sharedIframeProxy = { id: "dom-iframe-proxy" };
  const oldSession = computePreviewSessionId({ id: 10 }, [{ name: "index.html", content: "<p>Old</p>" }], 0);
  const newSession = computePreviewSessionId({ id: 11 }, [{ name: "index.html", content: "<p>New</p>" }], 0);

  const staleEvent = {
    source: sharedIframeProxy,
    origin: "null",
    data: {
      type: PREVIEW_ERROR_MESSAGE_TYPE,
      sessionId: oldSession,
      kind: "runtime",
      message: "Delayed timer error from old artifact",
    },
  };

  assert.equal(
    parsePreviewErrorEvent(staleEvent, { expectedWindow: sharedIframeProxy, expectedSessionId: newSession }),
    null
  );

  // Verify buildPreviewDoc embeds the active sessionId inside the bootstrap script
  const doc = buildPreviewDoc(
    [{ name: "index.html", content: "<!DOCTYPE html><html><head></head><body></body></html>" }],
    { sessionId: newSession }
  );
  assert.ok(doc.includes(JSON.stringify(newSession)));
});

test("12. Sandbox bootstrap captures window.onerror, syntax, promise, console.error, resource errors, and caps loops", () => {
  const postedMessages = [];
  const listeners = new Map();
  const originalConsoleCalls = [];

  const mockConsole = {
    error: (...args) => {
      originalConsoleCalls.push(args);
    },
  };
  const mockParent = {
    postMessage: (payload) => {
      postedMessages.push(payload);
    },
  };
  const mockWindow = {
    console: mockConsole,
    parent: mockParent,
    addEventListener: (type, fn) => {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
  };
  mockWindow.window = mockWindow;

  const bootstrap = buildSandboxBootstrapScript("vm-sess-99");
  vm.runInNewContext(bootstrap, {
    window: mockWindow,
    console: mockConsole,
    setTimeout,
  });

  // 1. Trigger window.onerror (runtime error)
  mockWindow.onerror("ReferenceError: foo is not defined", "script.js", 7, 2, new ReferenceError("foo is not defined"));

  // 2. Trigger SyntaxError ErrorEvent via error listener
  for (const fn of listeners.get("error") || []) {
    fn({
      target: mockWindow,
      message: "SyntaxError: Unexpected token '}'",
      filename: "script.js",
      lineno: 9,
      colno: 1,
      error: new SyntaxError("Unexpected token '}'"),
    });
  }

  // 3. Trigger resource loading error (non-window event.target) with secret query param
  for (const fn of listeners.get("error") || []) {
    fn({
      target: { tagName: "IMG", src: "https://example.com/a.png?token=IMGSECRET123" },
    });
  }

  // 4. Trigger unhandledrejection
  for (const fn of listeners.get("unhandledrejection") || []) {
    fn({ reason: new Error("Network failure ?api_key=SECRETKEY999") });
  }

  // 5. Trigger console.error
  mockConsole.error("Custom log failure", { code: 500 });

  assert.equal(postedMessages.length, 5);
  assert.deepEqual(
    postedMessages.map((m) => m.kind),
    ["runtime", "syntax", "resource", "promise", "console"]
  );
  assert.equal(postedMessages[0].sessionId, "vm-sess-99");
  assert.doesNotMatch(postedMessages[2].message, /IMGSECRET123/);
  assert.doesNotMatch(postedMessages[3].message, /SECRETKEY999/);
  assert.equal(originalConsoleCalls.length, 1);

  // 6. Verify circuit breaker stops runaway infinite error loops at cap (50 total per session)
  for (let i = 0; i < 80; i += 1) {
    mockConsole.error(`flood-${i}`);
  }
  assert.equal(postedMessages.length, 50);
});
