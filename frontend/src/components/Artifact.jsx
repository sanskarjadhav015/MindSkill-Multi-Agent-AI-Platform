import { useEffect, useMemo, useRef, useState } from "react";
import {
  AlertTriangle, Check, ChevronDown, Code2, Code2Icon, Copy, Download,
  Eye, FileCode2, Info, Loader2, Maximize2, Minimize2, PanelRightClose, RotateCw, Terminal, Trash2
} from "lucide-react";
import { easeInOut, motion } from "motion/react";
import { useSelector } from "react-redux";
import Editor from "@monaco-editor/react";
import {
  ARTIFACT_PREVIEW_MODES,
  appendPreviewError,
  buildPreviewDoc,
  buildReactPreviewDoc,
  classifyPreviewArtifact,
  computePreviewSessionId,
  formatCompileDiagnosticsAsErrors,
  parsePreviewErrorEvent,
} from "../utils/previewBuilder";
import { defaultReactPreviewBundler } from "../utils/reactPreviewBundler";

/**
 * ============================================================================
 * PRODUCTION-GRADE ARTIFACT & LIVE SANDBOX COMPONENT (`Artifact.jsx`)
 * ============================================================================
 * Features:
 * - Real-time classic HTML/CSS/JS sandbox assembled safely via `previewBuilder.js`.
 * - Off-main-thread React/JSX/TSX/ESM compilation via `reactPreviewBundler.js`
 *   with pinned import maps and React ErrorBoundary isolation.
 * - Explicit non-executable notices for server-side / Next.js / non-browser apps.
 * - Isolated iframe error/console reporting via validated `postMessage`.
 * - Monaco Editor with vs-light theme and multi-file tab switching.
 * - Live sandbox reload button, fullscreen preview mode, and file download.
 * - Master color palette with Canvas Light #FAFAFA, Surface White, and AI Purple #7C3AED.
 * ============================================================================
 */
function Artifact({ bundler = defaultReactPreviewBundler } = {}) {
  const [collapsed, setCollapsed] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const { artifacts } = useSelector((s) => s.message);
  const [copied, setCopied] = useState(false);
  const [refreshKey, setRefreshKey] = useState(0);
  const iframeRef = useRef(null);
  const [errorState, setErrorState] = useState({ sessionId: "", items: [] });
  const [consoleState, setConsoleState] = useState({ sessionId: "", openOverride: null });
  const [reactBuildState, setReactBuildState] = useState({
    sessionId: "",
    result: null,
    errorMessage: "",
  });

  const artifact = artifacts?.[0];
  const files = useMemo(() => artifact?.files || [], [artifact?.files]);
  const hasFiles = files.length > 0;

  const classification = useMemo(() => classifyPreviewArtifact(files), [files]);
  const isClassicProject = classification.mode === ARTIFACT_PREVIEW_MODES.CLASSIC_WEB;
  const isReactProject = classification.mode === ARTIFACT_PREVIEW_MODES.CLIENT_REACT;
  const isUnsupportedPreview = classification.mode === ARTIFACT_PREVIEW_MODES.UNSUPPORTED;
  const isPreviewCapable = isClassicProject || isReactProject;

  const artifactKey = String(
    artifact?.id ?? `${artifact?.title || ""}:${files.length}:${files[0]?.name || ""}`
  );
  const tabScopeKey = `${artifactKey}:${isPreviewCapable ? "preview" : "code"}`;
  const [tabState, setTabState] = useState({ scopeKey: "", tab: "code" });
  const tab = tabState.scopeKey === tabScopeKey ? tabState.tab : isPreviewCapable ? "preview" : "code";
  const setTab = (nextTab) => setTabState({ scopeKey: tabScopeKey, tab: nextTab });

  const [fileSelection, setFileSelection] = useState({ artifactKey: "", index: 0 });
  const activeFile = fileSelection.artifactKey === artifactKey ? fileSelection.index : 0;
  const setActiveFile = (index) => setFileSelection({ artifactKey, index });

  const previewSessionId = useMemo(
    () => (isPreviewCapable ? computePreviewSessionId(artifact, files, refreshKey) : ""),
    [isPreviewCapable, artifact, files, refreshKey]
  );

  // Compile client-side React/JSX/TSX artifacts asynchronously off the main thread
  useEffect(() => {
    if (!isReactProject || !previewSessionId) return undefined;

    let cancelled = false;
    const targetArtifact = {
      id: artifact?.id,
      type: artifact?.type,
      title: artifact?.title,
      files,
    };

    bundler
      .bundleReactArtifact(targetArtifact, { buildId: previewSessionId })
      .then((result) => {
        if (cancelled) return;
        if (!result || result.stale || result.canceled) return;
        setReactBuildState({
          sessionId: previewSessionId,
          result,
          errorMessage: "",
        });
      })
      .catch((err) => {
        if (cancelled) return;
        setReactBuildState({
          sessionId: previewSessionId,
          result: {
            success: false,
            buildId: previewSessionId,
            bundledJs: "",
            bundledCss: "",
            usedDependencies: [],
            importMap: { imports: {} },
            entryFile: null,
            diagnostics: [
              {
                severity: "error",
                message: err?.message || "React preview compilation failed unexpectedly.",
                file: null,
                line: null,
                column: null,
              },
            ],
          },
          errorMessage: err?.message || "React preview compilation failed unexpectedly.",
        });
      });

    return () => {
      cancelled = true;
      bundler.cancelBuild(previewSessionId);
    };
  }, [isReactProject, previewSessionId, artifact?.id, artifact?.type, artifact?.title, files, bundler]);

  // Terminate worker cleanly if the Artifact panel unmounts
  useEffect(() => () => bundler.dispose(), [bundler]);

  const activeReactResult =
    isReactProject && reactBuildState.sessionId === previewSessionId
      ? reactBuildState.result
      : null;
  const isCompilingReact = isReactProject && activeReactResult === null;
  const hasCompileFailure = Boolean(isReactProject && activeReactResult && !activeReactResult.success);

  const previewDoc = useMemo(() => {
    if (isClassicProject) {
      return buildPreviewDoc(files, { sessionId: previewSessionId });
    }
    if (isReactProject && activeReactResult?.success) {
      return buildReactPreviewDoc({
        compiled: activeReactResult,
        files,
        sessionId: previewSessionId,
      });
    }
    return "";
  }, [isClassicProject, isReactProject, activeReactResult, files, previewSessionId]);

  const compileDiagnostics = useMemo(() => {
    if (!hasCompileFailure) return [];
    const diags = formatCompileDiagnosticsAsErrors(activeReactResult?.diagnostics || []);
    if (diags.length > 0) return diags;
    return [
      {
        id: `compile:${reactBuildState.errorMessage || "Compilation failed"}:::`,
        kind: "compile",
        message: reactBuildState.errorMessage || "React preview compilation failed.",
        source: activeReactResult?.entryFile || "",
        line: null,
        column: null,
        count: 1,
        timestamp: 0,
      },
    ];
  }, [hasCompileFailure, activeReactResult, reactBuildState.errorMessage]);

  const runtimeErrors = useMemo(
    () => (errorState.sessionId === previewSessionId ? errorState.items : []),
    [errorState, previewSessionId]
  );
  const visibleErrors = useMemo(
    () => [...compileDiagnostics, ...runtimeErrors],
    [compileDiagnostics, runtimeErrors]
  );
  const isConsoleOpen =
    consoleState.sessionId === previewSessionId && consoleState.openOverride !== null
      ? consoleState.openOverride
      : visibleErrors.length > 0;

  // Listen strictly to validated postMessage errors from the active preview iframe
  useEffect(() => {
    if (!isPreviewCapable || !previewSessionId) return undefined;

    const handleSandboxMessage = (event) => {
      const parsed = parsePreviewErrorEvent(event, {
        expectedWindow: iframeRef.current?.contentWindow || null,
        expectedSessionId: previewSessionId,
      });
      if (!parsed) return;

      setErrorState((prev) => {
        const currentItems = prev.sessionId === previewSessionId ? prev.items : [];
        return {
          sessionId: previewSessionId,
          items: appendPreviewError(currentItems, parsed),
        };
      });
    };

    window.addEventListener("message", handleSandboxMessage);
    return () => window.removeEventListener("message", handleSandboxMessage);
  }, [isPreviewCapable, previewSessionId]);

  if (!artifacts || artifacts.length === 0 || !hasFiles) return null;

  const currentFile = files[activeFile] || files[0];

  const detectLang = (name = "") => {
    const n = name.toLowerCase();
    if (n.endsWith(".html")) return "html";
    if (n.endsWith(".css")) return "css";
    if (n.endsWith(".js") || n.endsWith(".jsx")) return "javascript";
    if (n.endsWith(".ts") || n.endsWith(".tsx")) return "typescript";
    if (n.endsWith(".json")) return "json";
    if (n.endsWith(".py")) return "python";
    if (n.endsWith(".cpp") || n.endsWith(".c")) return "cpp";
    if (n.endsWith(".java")) return "java";
    if (n.endsWith(".sql")) return "sql";
    return "plaintext";
  };

  const handleCopy = async () => {
    if (!currentFile?.content) return;
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(currentFile.content);
      } else {
        const t = document.createElement("textarea");
        t.value = currentFile.content;
        t.style.position = "fixed";
        t.style.opacity = "0";
        document.body.appendChild(t);
        t.focus();
        t.select();
        document.execCommand("copy");
        document.body.removeChild(t);
      }
      setCopied(true);
      setTimeout(() => setCopied(false), 2000);
    } catch {}
  };

  const handleDownload = () => {
    if (!currentFile?.content) return;
    const blob = new Blob([currentFile.content], { type: "text/plain;charset=utf-8" });
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = currentFile.name || "code.txt";
    document.body.appendChild(a);
    a.click();
    document.body.removeChild(a);
    URL.revokeObjectURL(url);
  };

  const panelWidth = fullscreen ? "100vw" : collapsed ? 48 : 460;

  return (
    <motion.aside
      initial={{ width: 460 }}
      animate={{ width: panelWidth }}
      transition={{ duration: 0.25, ease: easeInOut }}
      className={`hidden lg:flex h-full overflow-hidden shrink-0 z-30 ${
        fullscreen ? "fixed inset-0" : "relative"
      }`}
    >
      {!collapsed ? (
        <div className="flex flex-col h-full w-full bg-white border-l border-black/10">
          {/* Header Bar */}
          <div className="h-14 px-3.5 flex items-center justify-between gap-2 shrink-0 bg-[#fafafa] border-b border-black/10">
            <div className="flex items-center gap-2 min-w-0 flex-1">
              <button
                onClick={() => setCollapsed(true)}
                title="Collapse Panel"
                className="flex items-center justify-center w-7 h-7 rounded-lg cursor-pointer border-none transition-all shrink-0 bg-transparent hover:bg-black/[0.04] text-zinc-500 hover:text-[#0a0a0a]"
              >
                <PanelRightClose size={15} />
              </button>
              <div className="w-6 h-6 rounded-lg flex items-center justify-center shrink-0 bg-purple-500/10 border border-purple-500/20 text-[#7c3aed]">
                <Code2 size={13} />
              </div>
              <span className="text-[13px] font-bold truncate text-[#0a0a0a] tracking-tight">
                {artifact?.title || "Generated Application"}
              </span>
            </div>

            {/* Actions */}
            <div className="flex items-center gap-1.5 shrink-0">
              {/* Copy file */}
              <button
                onClick={handleCopy}
                title="Copy current file"
                className={`flex items-center gap-1 px-2.5 py-1.5 rounded-lg text-[11px] font-semibold cursor-pointer border transition-all ${
                  copied
                    ? "bg-emerald-500/15 text-[#10b981] border-emerald-500/30"
                    : "bg-white text-zinc-600 hover:text-[#0a0a0a] border-black/10 shadow-sm"
                }`}
              >
                {copied ? (
                  <>
                    <Check size={11} className="text-[#10b981]" />
                    <span>Copied</span>
                  </>
                ) : (
                  <>
                    <Copy size={11} />
                    <span>Copy</span>
                  </>
                )}
              </button>

              {/* Download single file */}
              <button
                onClick={handleDownload}
                title="Download file"
                className="flex items-center justify-center w-7 h-7 rounded-lg cursor-pointer border-none transition-all bg-white hover:bg-zinc-50 text-zinc-600 border border-black/10 shadow-sm"
              >
                <Download size={12} />
              </button>

              {/* Fullscreen toggle */}
              <button
                onClick={() => setFullscreen(!fullscreen)}
                title={fullscreen ? "Exit Fullscreen" : "Fullscreen"}
                className="flex items-center justify-center w-7 h-7 rounded-lg cursor-pointer border-none transition-all bg-white hover:bg-zinc-50 text-zinc-600 border border-black/10 shadow-sm"
              >
                {fullscreen ? <Minimize2 size={12} /> : <Maximize2 size={12} />}
              </button>

              {/* Code vs Preview Segment Toggle */}
              {isPreviewCapable && (
                <div className="flex items-center p-0.5 rounded-lg ml-1 bg-black/[0.04] border border-black/[0.06]">
                  <button
                    onClick={() => setTab("code")}
                    className={`flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-semibold cursor-pointer border-none transition-all ${
                      tab === "code"
                        ? "bg-white text-[#0a0a0a] shadow-sm"
                        : "bg-transparent text-zinc-500 hover:text-[#0a0a0a]"
                    }`}
                  >
                    <Code2Icon size={11} />
                    <span>Code</span>
                  </button>
                  <button
                    onClick={() => setTab("preview")}
                    className={`flex items-center gap-1 px-2 py-1 rounded-md text-[11px] font-semibold cursor-pointer border-none transition-all ${
                      tab === "preview"
                        ? "bg-white text-[#7c3aed] shadow-sm"
                        : "bg-transparent text-zinc-500 hover:text-[#0a0a0a]"
                    }`}
                  >
                    <Eye size={11} />
                    <span>Preview</span>
                  </button>
                </div>
              )}
            </div>
          </div>

          {/* Explicit non-executable notice for unsupported server / Next.js / non-browser runtimes */}
          {isUnsupportedPreview && (
            <div
              data-testid="unsupported-preview-notice"
              className="flex items-start gap-2 px-3.5 py-2 shrink-0 bg-amber-50/90 border-b border-amber-200/80 text-amber-950 text-[11px]"
            >
              <Info size={13} className="text-amber-600 shrink-0 mt-0.5" />
              <div className="min-w-0 leading-relaxed">
                <span className="font-semibold">Preview unavailable in browser sandbox: </span>
                <span>{classification.reason}</span>
              </div>
            </div>
          )}

          {/* File Tabs (in Code Mode) */}
          {tab === "code" && (
            <div className="flex items-center gap-1 px-3 py-2 shrink-0 overflow-x-auto bg-[#fafafa] border-b border-black/10 [scrollbar-width:none]">
              {files.map((f, i) => (
                <button
                  key={i}
                  onClick={() => setActiveFile(i)}
                  className={`flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-xs font-mono cursor-pointer border transition-all shrink-0 ${
                    activeFile === i
                      ? "bg-white text-[#0a0a0a] border-black/10 shadow-sm font-bold"
                      : "bg-transparent text-zinc-500 border-transparent hover:text-[#0a0a0a]"
                  }`}
                >
                  <FileCode2
                    size={12}
                    className={activeFile === i ? "text-[#7c3aed]" : "text-zinc-400"}
                  />
                  <span>{f?.name}</span>
                </button>
              ))}
            </div>
          )}

          {/* Preview Controls Bar */}
          {tab === "preview" && isPreviewCapable && (
            <div className="flex items-center justify-between px-3.5 py-2 shrink-0 bg-purple-500/[0.04] border-b border-purple-500/10">
              <span className="text-[11px] font-semibold flex items-center gap-2 text-purple-700">
                <span
                  className={`w-2 h-2 rounded-full ${
                    hasCompileFailure
                      ? "bg-rose-500"
                      : isCompilingReact
                        ? "bg-amber-500 animate-pulse"
                        : "bg-[#10b981] animate-pulse"
                  }`}
                />
                {hasCompileFailure
                  ? "Preview Compilation Failed"
                  : isCompilingReact
                    ? "Bundling React Sandbox..."
                    : isReactProject
                      ? "Live React Sandbox"
                      : "Live Interactive Sandbox"}
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() =>
                    setConsoleState({
                      sessionId: previewSessionId,
                      openOverride: !isConsoleOpen,
                    })
                  }
                  className={`flex items-center gap-1 text-[11px] font-semibold px-2.5 py-1 rounded-md cursor-pointer border transition-all shadow-sm ${
                    visibleErrors.length > 0
                      ? "border-rose-500/30 bg-rose-50 text-rose-700 hover:bg-rose-100"
                      : "border-black/10 bg-white text-zinc-600 hover:bg-zinc-50"
                  }`}
                  title="Toggle preview console"
                >
                  {visibleErrors.length > 0 ? <AlertTriangle size={10} /> : <Terminal size={10} />}
                  <span>Console</span>
                  <span
                    className={`px-1.5 py-0.2 rounded-full text-[10px] font-bold ${
                      visibleErrors.length > 0
                        ? "bg-rose-600 text-white"
                        : "bg-zinc-100 text-zinc-500"
                    }`}
                  >
                    {visibleErrors.length}
                  </span>
                </button>
                <button
                  type="button"
                  onClick={() => setRefreshKey((k) => k + 1)}
                  className="flex items-center gap-1 text-[11px] font-semibold px-2.5 py-1 rounded-md cursor-pointer border border-purple-500/20 bg-white text-[#7c3aed] hover:bg-purple-50 shadow-sm transition-all"
                  title="Rebuild and rerun sandbox"
                >
                  <RotateCw size={10} />
                  <span>Reload</span>
                </button>
              </div>
            </div>
          )}

          {/* Body Content */}
          <div className="flex-1 overflow-hidden bg-white">
            {tab === "preview" && isPreviewCapable ? (
              <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="w-full h-full flex flex-col bg-white">
                <div className="flex-1 min-h-0">
                  {isCompilingReact ? (
                    <div className="w-full h-full flex flex-col items-center justify-center p-6 text-center bg-[#fafafa]">
                      <Loader2 size={24} className="text-[#7c3aed] animate-spin mb-3" />
                      <p className="text-xs font-semibold text-[#0a0a0a]">
                        Compiling React modules off the main thread...
                      </p>
                      <p className="text-[11px] text-zinc-500 mt-1 max-w-xs">
                        You can switch to the Code tab anytime while bundling completes.
                      </p>
                    </div>
                  ) : hasCompileFailure ? (
                    <div className="w-full h-full overflow-y-auto p-5 bg-[#fffbfb]">
                      <div className="max-w-lg mx-auto rounded-xl border border-rose-200 bg-white p-4 shadow-sm">
                        <div className="flex items-center gap-2 text-rose-700 font-bold text-xs mb-2">
                          <AlertTriangle size={15} className="shrink-0" />
                          <span>React Preview Compilation Error</span>
                        </div>
                        <p className="text-[11px] text-zinc-600 mb-3">
                          Fix the compilation error below or inspect the generated source in the Code tab.
                        </p>
                        <div className="space-y-2 mb-4">
                          {compileDiagnostics.map((diag) => (
                            <div
                              key={diag.id}
                              className="rounded-lg border border-rose-200/80 bg-rose-50/70 px-3 py-2 text-[11px] font-mono text-rose-950 break-words"
                            >
                              {(diag.source || diag.line) && (
                                <div className="text-[10px] font-bold text-rose-700 mb-0.5">
                                  {diag.source || "module"}
                                  {diag.line ? `:${diag.line}` : ""}
                                  {typeof diag.column === "number" ? `:${diag.column}` : ""}
                                </div>
                              )}
                              <div>{diag.message}</div>
                            </div>
                          ))}
                        </div>
                        <div className="flex items-center gap-2">
                          <button
                            type="button"
                            onClick={() => setTab("code")}
                            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[11px] font-semibold bg-[#0a0a0a] text-white hover:bg-zinc-800 cursor-pointer border-none transition-colors"
                          >
                            <Code2Icon size={12} />
                            <span>Inspect Code</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => setRefreshKey((k) => k + 1)}
                            className="flex items-center gap-1.5 px-3 py-1.5 rounded-lg text-[11px] font-semibold bg-white text-zinc-700 border border-black/10 hover:bg-zinc-50 cursor-pointer transition-colors"
                          >
                            <RotateCw size={12} />
                            <span>Retry Build</span>
                          </button>
                        </div>
                      </div>
                    </div>
                  ) : (
                    <iframe
                      ref={iframeRef}
                      key={previewSessionId}
                      title="Interactive App Preview"
                      srcDoc={previewDoc}
                      className="w-full h-full border-none"
                      sandbox="allow-scripts allow-modals allow-forms"
                    />
                  )}
                </div>

                {isConsoleOpen && (
                  <div className="shrink-0 border-t border-black/10 bg-[#fafafa] flex flex-col max-h-44">
                    <div className="flex items-center justify-between px-3 py-1.5 border-b border-black/[0.06] bg-white">
                      <div className="flex items-center gap-2 min-w-0">
                        <AlertTriangle
                          size={12}
                          className={visibleErrors.length > 0 ? "text-rose-600 shrink-0" : "text-zinc-400 shrink-0"}
                        />
                        <span className="text-[11px] font-bold text-[#0a0a0a]">
                          Preview Console ({visibleErrors.length})
                        </span>
                        <span className="text-[10px] font-medium px-1.5 py-0.5 rounded bg-zinc-100 text-zinc-600 truncate">
                          {hasCompileFailure ? "Bundler & iframe diagnostics" : "From preview iframe"}
                        </span>
                      </div>
                      <div className="flex items-center gap-1.5 shrink-0">
                        {runtimeErrors.length > 0 && (
                          <button
                            type="button"
                            onClick={() => {
                              setErrorState({ sessionId: previewSessionId, items: [] });
                              setConsoleState({ sessionId: previewSessionId, openOverride: true });
                            }}
                            className="flex items-center gap-1 text-[10.5px] font-semibold px-2 py-0.5 rounded border border-black/10 bg-white text-zinc-600 hover:text-rose-700 hover:border-rose-300 cursor-pointer transition-colors"
                            title="Clear runtime preview errors"
                          >
                            <Trash2 size={10} />
                            <span>Clear</span>
                          </button>
                        )}
                        <button
                          type="button"
                          onClick={() =>
                            setConsoleState({ sessionId: previewSessionId, openOverride: false })
                          }
                          className="flex items-center justify-center w-6 h-5 rounded border border-black/10 bg-white text-zinc-500 hover:text-[#0a0a0a] cursor-pointer transition-colors"
                          title="Collapse console"
                        >
                          <ChevronDown size={12} />
                        </button>
                      </div>
                    </div>

                    <div className="overflow-y-auto px-3 py-2 space-y-1.5 text-[11px] font-mono">
                      {visibleErrors.length === 0 ? (
                        <p className="text-zinc-500 italic py-1">
                          No errors reported from the preview iframe.
                        </p>
                      ) : (
                        visibleErrors.map((err) => (
                          <div
                            key={err.id}
                            className={`flex items-start gap-2 rounded-md border px-2.5 py-1.5 ${
                              err.kind === "compile"
                                ? "border-amber-200/80 bg-amber-50/70 text-amber-950"
                                : "border-rose-200/80 bg-rose-50/70 text-rose-950"
                            }`}
                          >
                            <span
                              className={`uppercase text-[9.5px] font-bold px-1.5 py-0.5 rounded text-white shrink-0 ${
                                err.kind === "compile" ? "bg-amber-600" : "bg-rose-600"
                              }`}
                            >
                              {err.kind}
                            </span>
                            <div className="min-w-0 flex-1 break-words">
                              <span>{err.message}</span>
                              {(err.source || err.line) && (
                                <span
                                  className={`ml-1.5 text-[10px] ${
                                    err.kind === "compile" ? "text-amber-800" : "text-rose-700"
                                  }`}
                                >
                                  {err.source ? `[${err.source}` : "["}
                                  {err.line ? `${err.source ? ":" : "line "}${err.line}` : ""}
                                  {typeof err.column === "number" ? `:${err.column}` : ""}
                                  {"]"}
                                </span>
                              )}
                            </div>
                            {err.count > 1 && (
                              <span className="text-[10px] font-bold px-1.5 py-0.5 rounded-full bg-rose-200 text-rose-900 shrink-0">
                                ×{err.count}
                              </span>
                            )}
                          </div>
                        ))
                      )}
                    </div>
                  </div>
                )}
              </motion.div>
            ) : (
              <motion.div initial={{ opacity: 0 }} animate={{ opacity: 1 }} className="w-full h-full">
                <Editor
                  theme="vs"
                  language={detectLang(currentFile?.name)}
                  value={currentFile?.content || ""}
                  options={{
                    readOnly: true,
                    minimap: { enabled: false },
                    fontSize: 13,
                    fontFamily: "'JetBrains Mono', monospace",
                    wordWrap: "on",
                    automaticLayout: true,
                    scrollBeyondLastLine: false,
                    padding: { top: 16, bottom: 16 },
                    lineNumbers: "on",
                  }}
                />
              </motion.div>
            )}
          </div>
        </div>
      ) : (
        /* Collapsed strip */
        <div className="flex flex-col items-center w-12 py-4 gap-3 h-full bg-[#fafafa] border-l border-black/10">
          <button
            onClick={() => setCollapsed(false)}
            title="Expand Artifacts Panel"
            className="flex items-center justify-center w-8 h-8 rounded-xl cursor-pointer border border-purple-500/20 transition-all bg-purple-500/10 text-[#7c3aed] hover:bg-purple-500/20 shadow-sm"
          >
            <Code2 size={16} />
          </button>
        </div>
      )}
    </motion.aside>
  );
}

export default Artifact;