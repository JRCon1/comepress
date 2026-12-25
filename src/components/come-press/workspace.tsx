import { useEffect, useMemo, useRef, useState } from "react";
import { Link } from "@tanstack/react-router";
import {
  ArrowRight,
  ArrowRightLeft,
  ArrowDownToLine,
  ChevronRight,
  CircleHelp,
  Clock3,
  File,
  FileSpreadsheet,
  FileText,
  FolderOpen,
  Grid2X2,
  HardDrive,
  Check,
  Layers3,
  Loader2,
  Columns3,
  LockKeyhole,
  Search,
  Settings2,
  ShieldCheck,
  SlidersHorizontal,
  Sparkles,
  Upload,
  X,
  Zap,
  CheckCircle2,
  Archive,
  Info,
  Moon,
  Sun,
} from "lucide-react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { useTheme, type ThemeChoice } from "@/lib/theme";
import { BrandMark } from "./brand-mark";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogContent, DialogTitle, DialogDescription } from "@/components/ui/dialog";
import {
  TooLarge,
  convert,
  readFile,
  formats,
  size,
  deliverFile,
  type Dataset,
  type Format,
  type Result,
} from "@/lib/conversion";
import {
  Cancelled,
  WHOLE_FILE_BYTES,
  chooseDestination,
  closeLarge,
  convertLarge,
  discardResult,
  isLarge,
  openLarge,
  rowCount,
  type EngineProgress,
} from "@/lib/engine";
import { duration, estimator } from "@/lib/estimate";
import { columnStats } from "@/lib/stats";
import { bitsFor, profileOf, storedAs } from "@/lib/fidelity";
import {
  AUDIENCES,
  GOALS,
  METHODS,
  goalOf,
  goalOptions,
  growthReason,
  type Audience,
  type ConvertOptions,
  type Goal,
} from "@/lib/methods";
import { sample } from "@/lib/sample";
import { AppliedMethods, MethodGuide, MethodPanel } from "./methods";
import { useSession } from "./session";

export type View = "convert" | "compress" | "inspect" | "history" | "help";
const tools = [
  {
    title: "Convert files",
    description: "A new format. The same data.",
    icon: ArrowRightLeft,
    path: "/" as const,
    view: "convert",
    color: "coral",
  },
  {
    title: "Compress files",
    description: "Less space. More possibilities.",
    icon: Archive,
    path: "/compress" as const,
    view: "compress",
    color: "violet",
  },
  {
    title: "Inspect data",
    description: "Get to know your file, inside out.",
    icon: Search,
    path: "/inspect" as const,
    view: "inspect",
    color: "blue",
  },
];
const FORMAT_INFO: Record<Format, { label: string; hint: string }> = {
  parquet: {
    label: "Parquet (.parquet)",
    hint: "Usually the smallest. Stores each column together, so similar values pack tightly.",
  },
  csv: {
    label: "CSV (.csv)",
    hint: "Plain text that opens anywhere. Types aren’t stored, so numbers are just characters.",
  },
  xlsx: {
    label: "XLSX (.xlsx)",
    hint: "A spreadsheet ready to open in Excel. It is always compressed.",
  },
  json: {
    label: "JSON (.json)",
    hint: "For apps and APIs. Repeats each column name in every row, so compression helps a lot.",
  },
  jsonl: {
    label: "JSONL (.jsonl)",
    hint: "One JSON object per line, for logs and streaming tools.",
  },
  feather: {
    label: "Arrow IPC (.feather)",
    hint: "The fastest to load. Not compressed here, so integer bit size matters most.",
  },
  tsv: {
    label: "TSV (.tsv)",
    hint: "Like CSV, with tabs between values. Handy when the data contains commas.",
  },
};
const COMPRESSION_HINT =
  "Finds repeats in the file and stores them once. Your values stay the same.";
const STRICT_HINT =
  "Stops instead of saving a file in which any value would change or lose its type.";
const ESCAPE_HINT =
  "In CSV and TSV files, adds an apostrophe before text that starts with =, +, -, @ or a tab, so a spreadsheet can’t run it as a formula. Excel files store text as text, so they need none.";
const GOAL_ICONS = { speed: Zap, balanced: SlidersHorizontal, size: HardDrive, archive: Archive };

interface Activity {
  /** Share of the whole job done, from 0 to 1. */
  fraction: number;
  text: string;
}

/** Progress in words: what is happening, how far along, and how long is left. */
function describe(progress: EngineProgress, estimate: ReturnType<typeof estimator>): Activity {
  const passes = "passes" in progress ? progress.passes : 1;
  const pass = "pass" in progress ? progress.pass : 1;
  const within = progress.total ? Math.min(1, progress.done / progress.total) : 0;
  const fraction = (pass - 1 + within) / passes;
  const stage = !("stage" in progress)
    ? "Reading"
    : progress.stage === "writing"
      ? "Writing"
      : "Measuring changes";
  const left = estimate(fraction);
  const parts = [
    passes > 1 ? `${stage}, pass ${pass} of ${passes}` : stage,
    `${size(progress.done)} of ${size(progress.total)}`,
    `${progress.rows.toLocaleString("en-US")} rows`,
    `${Math.floor(fraction * 100)}%`,
    ...(left === null ? [] : [`${duration(left)} left`]),
  ];
  return { fraction, text: parts.join(" · ") };
}

function ActivityBar({ activity, onCancel }: { activity: Activity; onCancel: () => void }) {
  return (
    <div className="activity" role="status" aria-live="polite">
      <div
        className="activity-track"
        role="progressbar"
        aria-valuemin={0}
        aria-valuemax={100}
        aria-valuenow={Math.round(activity.fraction * 100)}
      >
        <span style={{ width: `${(activity.fraction * 100).toFixed(1)}%` }} />
      </div>
      <div className="activity-row">
        <span>{activity.text}</span>
        <button className="activity-cancel" onClick={onCancel}>
          Cancel
        </button>
      </div>
    </div>
  );
}

// The router marks every matching link "active" by default; the sidebar highlights one entry per view.
const noRouterHighlight = { className: "" };
export function Workspace({ view = "convert" }: { view?: View }) {
  const session = useSession();
  const { data, setData, jobs, addJob, clearJobs } = session;
  const { options } = session;
  const { compression, strict } = options;
  const goal = goalOf(options);
  const input = useRef<HTMLInputElement>(null);
  const searchInput = useRef<HTMLInputElement>(null);
  const outcome = useRef<HTMLDivElement>(null);
  // Compressing keeps the file's own format unless another is chosen.
  const [format, setFormat] = useState<Format>(
    view === "compress" && data ? data.format : "parquet",
  );
  const [busy, setBusy] = useState(false);
  const [activity, setActivity] = useState<Activity | null>(null);
  const running = useRef<AbortController | null>(null);
  const [error, setError] = useState("");
  const [dragging, setDragging] = useState(false);
  const [result, setResult] = useState<Result | null>(null);
  const [modal, setModal] = useState<"help" | "settings" | "privacy" | "report" | null>(null);
  const [search, setSearch] = useState("");
  const [tab, setTab] = useState<"preview" | "schema">("preview");
  const [hydrated, setHydrated] = useState(false);
  useEffect(() => setHydrated(true), []);
  const theme = useTheme();
  useEffect(() => {
    function focusSearch(event: KeyboardEvent) {
      if (!(event.metaKey || event.ctrlKey) || event.key.toLowerCase() !== "k") return;
      event.preventDefault();
      searchInput.current?.focus();
    }
    window.addEventListener("keydown", focusSearch);
    return () => window.removeEventListener("keydown", focusSearch);
  }, []);
  // The run buttons can be far from where the outcome appears.
  useEffect(() => {
    if (result || error) outcome.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
  }, [result, error]);
  function clearOutcome() {
    setResult(null);
    setError("");
  }
  function setOptions(change: Partial<ConvertOptions>) {
    session.setOptions(change);
    clearOutcome();
  }
  function applyFormat(next: Format) {
    setFormat(next);
    // Smallest size decides exact decimals by format, since they grow Arrow files.
    if (goal === "size") session.setOptions(goalOptions("size", options.audience, next));
  }
  function chooseFormat(next: Format) {
    applyFormat(next);
    clearOutcome();
  }
  function replaceData(next: Dataset | null) {
    if (data && data !== next) closeLarge(data);
    setData(next);
  }
  /** Starts a long job: its progress, and a way to cancel it. */
  function track() {
    const controller = new AbortController();
    running.current = controller;
    const estimate = estimator();
    return {
      signal: controller.signal,
      onProgress: (progress: EngineProgress) => setActivity(describe(progress, estimate)),
    };
  }
  function open(next: Dataset) {
    replaceData(next);
    session.setOptions({ sortBy: "" });
    if (view === "compress") applyFormat(next.format);
  }
  async function upload(file?: File) {
    if (!file || busy) return;
    setBusy(true);
    clearOutcome();
    try {
      if (file.size <= WHOLE_FILE_BYTES) {
        try {
          open(await readFile(file));
          return;
        } catch (e) {
          // A file too long to read whole is read in chunks instead.
          if (!(e instanceof TooLarge)) throw e;
        }
      }
      const { signal, onProgress } = track();
      open(await openLarge(file, onProgress, signal));
    } catch (e) {
      if (!(e instanceof Cancelled))
        setError(e instanceof Error ? e.message : "Could not read this file.");
    } finally {
      setBusy(false);
      setActivity(null);
      running.current = null;
    }
  }
  function loadSample() {
    open(sample);
    clearOutcome();
  }
  async function run() {
    if (!data) return;
    if (isLarge(data)) return runLarge(data);
    setBusy(true);
    clearOutcome();
    // Conversion blocks the main thread, so let the progress state paint first.
    await new Promise((resolve) => setTimeout(resolve, 20));
    try {
      const next = await convert(data, format, options);
      setResult(next);
      addJob(next);
    } catch (e) {
      setError(e instanceof Error ? e.message : "Conversion failed. Please check the input.");
    } finally {
      setBusy(false);
    }
  }
  async function runLarge(file: Dataset) {
    let destination: FileSystemFileHandle | null = null;
    try {
      // The save dialog has to open from the click itself, before anything else waits.
      destination = await chooseDestination(file, format, options);
    } catch (e) {
      if (e instanceof DOMException && e.name === "AbortError") return;
      destination = null;
    }
    setBusy(true);
    clearOutcome();
    try {
      const { signal, onProgress } = track();
      const next = await convertLarge(file, format, options, destination, onProgress, signal);
      setResult(next);
      addJob(next);
    } catch (e) {
      if (!(e instanceof Cancelled))
        setError(e instanceof Error ? e.message : "Conversion failed. Please check the input.");
    } finally {
      setBusy(false);
      setActivity(null);
      running.current = null;
    }
  }
  const cancel = () => running.current?.abort();
  const report = result?.fidelity ?? [];
  const growth = result && growthReason(result);
  const runLabel = busy
    ? "Processing your file…"
    : view === "compress"
      ? "Compress file"
      : "Convert file";
  const changed = report.filter((f) => f.affected > 0);
  const activeTitle =
    view === "compress"
      ? "Compress files"
      : view === "inspect"
        ? "Inspect data"
        : view === "history"
          ? "Recent files"
          : view === "help"
            ? "Help & resources"
            : "Convert & compress";
  return (
    <div className="app-shell" data-hydrated={hydrated}>
      <header className="topbar">
        <Link to="/" className="brand" aria-label="ComePress home">
          <BrandMark />
          <span>ComePress</span>
        </Link>
        <nav className="topnav">
          <Link to="/" className={view === "convert" ? "selected" : ""}>
            Home
          </Link>
          {view === "history" || view === "help" ? (
            <Link to="/" hash="tools">
              All tools <Grid2X2 size={14} />
            </Link>
          ) : (
            <button
              onClick={() =>
                document.getElementById("tools")?.scrollIntoView({ behavior: "smooth" })
              }
            >
              All tools <Grid2X2 size={14} />
            </button>
          )}
        </nav>
        <div className="header-search">
          <Search size={17} />
          <input
            ref={searchInput}
            aria-label="Search tools"
            placeholder="Search tools"
            value={search}
            onChange={(e) => setSearch(e.target.value)}
            onKeyDown={(e) => {
              if (e.key === "Escape") setSearch("");
            }}
          />
          <kbd>{hydrated && !/Mac|iPhone|iPad/.test(navigator.userAgent) ? "Ctrl K" : "⌘ K"}</kbd>
          {search && (
            <div className="search-results">
              {tools
                .filter((t) => t.title.toLowerCase().includes(search.toLowerCase()))
                .map((t) => (
                  <Link key={t.view} to={t.path} onClick={() => setSearch("")}>
                    <t.icon size={17} />
                    {t.title}
                    <ChevronRight size={14} />
                  </Link>
                ))}
              {!tools.some((t) => t.title.toLowerCase().includes(search.toLowerCase())) && (
                <p>No tools found.</p>
              )}
            </div>
          )}
        </div>
        <div className="header-actions">
          <button
            className="icon-button"
            aria-label={theme.isDark ? "Switch to light theme" : "Switch to dark theme"}
            title={theme.isDark ? "Light theme" : "Dark theme"}
            onClick={() => theme.setTheme(theme.isDark ? "light" : "dark")}
          >
            {theme.ready && theme.isDark ? <Sun size={20} /> : <Moon size={20} />}
          </button>
          <button className="icon-button" aria-label="Help" onClick={() => setModal("help")}>
            <CircleHelp size={20} />
          </button>
          <button
            className="icon-button"
            aria-label="Privacy: your files stay on this device"
            title="Your files stay on this device"
            onClick={() => setModal("privacy")}
          >
            <ShieldCheck size={20} />
          </button>
        </div>
      </header>
      <aside className="sidebar">
        <p className="nav-label">YOUR WORKSPACE</p>
        <Link
          to="/"
          activeProps={noRouterHighlight}
          className={`side-link ${view === "convert" ? "active" : ""}`}
        >
          <Grid2X2 size={18} />
          Overview
        </Link>
        <Link
          to="/history"
          activeProps={noRouterHighlight}
          className={`side-link ${view === "history" ? "active" : ""}`}
        >
          <Clock3 size={18} />
          Recent files{jobs.length > 0 && <span className="nav-count">{jobs.length}</span>}
        </Link>
        <div className="sidebar-rule" />
        <p className="nav-label">FILE TOOLS</p>
        {tools.map((t) => (
          <Link
            key={t.title}
            to={t.path}
            activeProps={noRouterHighlight}
            className={`side-link ${t.view === view && view !== "convert" ? "active" : ""}`}
          >
            <t.icon size={18} />
            {t.title}
          </Link>
        ))}
        <div className="sidebar-bottom">
          <div className="local-card">
            <span className="local-icon">
              <ShieldCheck size={22} />
            </span>
            <strong>Your files. Your space.</strong>
            <p>
              Processed locally.
              <br />
              Never uploaded.
            </p>
            <button onClick={() => setModal("privacy")}>
              Learn more <ArrowRight size={13} />
            </button>
          </div>
          <Link
            to="/help"
            activeProps={noRouterHighlight}
            className={`side-link ${view === "help" ? "active" : ""}`}
          >
            <CircleHelp size={17} />
            Help & resources
          </Link>
          <button className="side-link" onClick={() => setModal("settings")}>
            <Settings2 size={17} />
            Settings
          </button>
          <div className="sidebar-footer">
            <span className="status-dot" /> Local workspace <span>v1.0</span>
          </div>
        </div>
      </aside>
      <main className="main">
        <div className="breadcrumb">
          Workspace <ChevronRight size={13} />
          <span>{activeTitle}</span>
        </div>
        {view === "history" ? (
          <>
            <div className="page-heading">
              <h1>Recent files</h1>
              <p>Everything you’ve converted in this session, ready to download.</p>
            </div>
            <History jobs={jobs} clear={clearJobs} />
          </>
        ) : view === "help" ? (
          <HelpPage />
        ) : (
          <>
            <section className="welcome-banner">
              <div className="banner-copy">
                <span className="eyebrow">
                  <BrandMark className="tiny-mark" /> A LITTLE LESS FRICTION. A LOT MORE FLOW.
                </span>
                <h1>
                  Your data. Any format.
                  <br />
                  Without the extra weight.
                </h1>
                <p>
                  Convert, compress, and keep every detail.
                  <br />
                  Make your files work the way you do.
                </p>
                <button className="banner-button" onClick={loadSample}>
                  Try a sample file <ArrowRight size={15} />
                </button>
              </div>
              <div className="format-art" aria-hidden="true">
                <div className="art-grid" />
                <div className="art-orbit" />
                <span className="orbit-label">less size, same substance</span>
                <div className="art-file art-csv">
                  <FileSpreadsheet />
                  <strong>CSV</strong>
                  <div className="file-lines">
                    <i />
                    <i />
                    <i />
                  </div>
                </div>
                <div className="art-file art-parquet">
                  <Layers3 />
                  <strong>PARQUET</strong>
                  <div className="file-blocks">
                    <i />
                    <i />
                    <i />
                    <i />
                    <i />
                    <i />
                  </div>
                </div>
                <div className="art-file art-xlsx">
                  <FileSpreadsheet />
                  <strong>XLSX</strong>
                  <div className="mini-table" />
                </div>
                <span className="art-convert">
                  <ArrowRightLeft size={26} />
                </span>
                <span className="art-spark sparkle-one">✦</span>
                <span className="art-spark sparkle-two">✦</span>
                <span className="art-badge">
                  <ShieldCheck size={14} />
                  100% local
                </span>
              </div>
            </section>
            <section className="workspace-section" id="converter">
              <div className="section-heading">
                <div>
                  <h2>{activeTitle}</h2>
                  <p>
                    {view === "inspect"
                      ? "A closer look at your columns, types, and data."
                      : "One workspace. Every format. No compromises."}
                  </p>
                </div>
                <span className="local-tag">
                  <LockKeyhole size={13} />
                  Files stay on your device
                </span>
              </div>
              <div className={`conversion-layout ${view === "inspect" ? "inspect-layout" : ""}`}>
                <div
                  className="file-panel panel"
                  onDragOver={(e) => {
                    e.preventDefault();
                    setDragging(true);
                  }}
                  onDragLeave={(e) => {
                    if (!e.currentTarget.contains(e.relatedTarget as Node | null))
                      setDragging(false);
                  }}
                  onDrop={(e) => {
                    e.preventDefault();
                    setDragging(false);
                    void upload(e.dataTransfer.files[0]);
                  }}
                >
                  <div className="panel-heading">
                    <h3>
                      <span className="step">1</span>
                      {view === "inspect" ? "Choose a file to inspect" : "Add your file"}
                    </h3>
                    <span>Any size</span>
                  </div>
                  <input
                    ref={input}
                    type="file"
                    className="hidden"
                    aria-label="Upload data file"
                    accept=".csv,.tsv,.json,.jsonl,.ndjson,.xlsx,.parquet,.feather,.arrow,.gz"
                    onChange={(e) => {
                      void upload(e.target.files?.[0]);
                      e.target.value = "";
                    }}
                  />
                  {!data ? (
                    <div className={`dropzone ${dragging ? "dragging" : ""}`}>
                      <div className="upload-symbol">
                        <FileText size={27} />
                        <span>
                          <Upload size={13} />
                        </span>
                      </div>
                      <h3>Drop your file here</h3>
                      <p>or choose one from your device</p>
                      <button
                        className="primary-button"
                        disabled={busy}
                        onClick={() => input.current?.click()}
                      >
                        {busy ? <Loader2 className="spin" size={16} /> : <FolderOpen size={16} />}
                        Browse files
                      </button>
                      {activity && <ActivityBar activity={activity} onCancel={cancel} />}
                      <div className="supported-types">CSV, XLSX, Parquet, JSON, Arrow & more</div>
                      <span className="drop-divider">or</span>
                      <button className="sample-link" onClick={loadSample}>
                        <Sparkles size={14} /> Explore with a sample file <ArrowRight size={14} />
                      </button>
                    </div>
                  ) : (
                    <div className="loaded-file">
                      <div className="file-row">
                        <span className="file-type-icon">
                          <FileSpreadsheet size={24} />
                        </span>
                        <div>
                          <strong>{data.name}</strong>
                          <p>
                            {size(data.bytes)} <span>·</span> {rowCount(data).toLocaleString()} row
                            {rowCount(data) === 1 ? "" : "s"} <span>·</span> {data.columns.length}{" "}
                            column{data.columns.length === 1 ? "" : "s"}{" "}
                            {data === sample && <span className="sample-badge">Sample</span>}
                          </p>
                        </div>
                        <button
                          className="icon-button"
                          aria-label="Remove file"
                          onClick={() => {
                            replaceData(null);
                            setOptions({ sortBy: "" });
                          }}
                        >
                          <X size={17} />
                        </button>
                      </div>
                      {data.notice && (
                        <p className="file-notice" role="status">
                          <Info size={14} />
                          {data.notice}
                        </p>
                      )}
                      <div className="preview-tabs">
                        <button
                          className={tab === "preview" ? "active" : ""}
                          onClick={() => setTab("preview")}
                        >
                          Data preview
                        </button>
                        <button
                          className={tab === "schema" ? "active" : ""}
                          onClick={() => setTab("schema")}
                        >
                          Schema <span>{data.columns.length}</span>
                        </button>
                        <button className="replace-file" onClick={() => input.current?.click()}>
                          Replace file
                        </button>
                      </div>
                      <div className="table-scroll">
                        {tab === "preview" ? (
                          <table className="preview-table">
                            <thead>
                              <tr>
                                <th>#</th>
                                {data.columns.map((c) => (
                                  <th key={c}>{c}</th>
                                ))}
                              </tr>
                            </thead>
                            <tbody>
                              {data.rows.slice(0, 100).map((row, i) => (
                                <tr key={i}>
                                  <td>{i + 1}</td>
                                  {data.columns.map((c) => (
                                    <td key={c}>
                                      {row[c] === null ? (
                                        <span className="null-cell">null</span>
                                      ) : (
                                        String(row[c] ?? "")
                                      )}
                                    </td>
                                  ))}
                                </tr>
                              ))}
                            </tbody>
                          </table>
                        ) : (
                          <SchemaTable data={data} />
                        )}
                      </div>
                      <div className="preview-footer">
                        <span>
                          {tab === "schema"
                            ? `Fewest bits: the smallest integer size that holds every value`
                            : `Showing ${Math.min(data.rows.length, 100)} of ${rowCount(data).toLocaleString()} rows`}
                        </span>
                        <span>
                          <CheckCircle2 size={12} />
                          Ready to {view}
                        </span>
                      </div>
                    </div>
                  )}
                  <div className="file-panel-footer">
                    <ShieldCheck size={15} />
                    <span>Private by design. Your files never leave your browser.</span>
                  </div>
                </div>
                {view !== "inspect" && (
                  <div className="options-panel panel">
                    <div className="panel-heading">
                      <h3>
                        <span className="step">2</span>Make it yours
                      </h3>
                      <SlidersHorizontal size={16} />
                    </div>
                    <div className="options-body">
                      <label className="field-label" htmlFor="output-format">
                        {view === "compress" ? "Save as" : "Convert to"}
                      </label>
                      <Select value={format} onValueChange={(v) => chooseFormat(v as Format)}>
                        <SelectTrigger id="output-format" className="format-select">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {formats.map((f) => (
                            <SelectItem key={f} value={f}>
                              {FORMAT_INFO[f].label}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      <p className="field-hint">{FORMAT_INFO[format].hint}</p>
                      <label className="field-label audience-label" htmlFor="audience">
                        Where will you use it?
                      </label>
                      <Select
                        value={options.audience}
                        onValueChange={(v) => {
                          const audience = v as Audience;
                          setOptions({
                            audience,
                            ...AUDIENCES[audience].preset,
                            ...(goal === "size" && goalOptions(goal, audience, format)),
                          });
                        }}
                      >
                        <SelectTrigger id="audience" className="format-select">
                          <SelectValue />
                        </SelectTrigger>
                        <SelectContent>
                          {(Object.keys(AUDIENCES) as Audience[]).map((a) => (
                            <SelectItem key={a} value={a}>
                              {AUDIENCES[a].label}
                            </SelectItem>
                          ))}
                        </SelectContent>
                      </Select>
                      <p className="field-hint">{AUDIENCES[options.audience].what}</p>
                      <div className="compression-label">
                        <label htmlFor="compression">
                          Compression
                          <span>
                            {format === "xlsx"
                              ? "Excel files are always compressed, so this can’t be turned off."
                              : format === "feather"
                                ? "Not available for Arrow. Use the methods below to shrink it."
                                : COMPRESSION_HINT}
                          </span>
                        </label>
                        <Switch
                          id="compression"
                          checked={format === "xlsx" || (format !== "feather" && compression)}
                          onCheckedChange={(v) => setOptions({ compression: v })}
                          disabled={format === "xlsx" || format === "feather"}
                        />
                      </div>
                      <div className="goal-label">Optimization goal</div>
                      <div className="goal-grid">
                        {(Object.keys(GOALS) as Goal[]).map((g) => {
                          const Icon = GOAL_ICONS[g];
                          return (
                            <button
                              key={g}
                              aria-pressed={goal === g}
                              className={`goal-button ${goal === g ? "active" : ""}`}
                              onClick={() => setOptions(goalOptions(g, options.audience, format))}
                            >
                              <Icon size={16} />
                              {GOALS[g].label}
                              {goal === g && <Check size={13} />}
                            </button>
                          );
                        })}
                      </div>
                      <p className="codec-note">
                        <Sparkles size={12} />
                        <span>
                          {goal ? GOALS[goal].what : "Custom: your own mix of the methods below."}{" "}
                          <button
                            onClick={() =>
                              document
                                .getElementById("methods")
                                ?.scrollIntoView({ behavior: "smooth" })
                            }
                          >
                            See every method
                          </button>
                        </span>
                      </p>
                      <div className="strict-row">
                        <Checkbox
                          id="strict"
                          checked={strict}
                          onCheckedChange={(v) => setOptions({ strict: v === true })}
                        />
                        <label htmlFor="strict">
                          Strict mode <span>{STRICT_HINT}</span>
                        </label>
                      </div>
                      {(format === "csv" || format === "tsv") && (
                        <div className="strict-row">
                          <Checkbox
                            id="escape"
                            checked={options.escapeFormulas}
                            onCheckedChange={(v) => setOptions({ escapeFormulas: v === true })}
                          />
                          <label htmlFor="escape">
                            Protect against formulas <span>{ESCAPE_HINT}</span>
                          </label>
                        </div>
                      )}
                      <button
                        className="primary-button convert-button"
                        disabled={!data || busy}
                        onClick={() => void run()}
                      >
                        {busy ? (
                          <Loader2 className="spin" size={16} />
                        ) : (
                          <ArrowRightLeft size={16} />
                        )}{" "}
                        {runLabel} {!busy && <ArrowRight size={16} />}
                      </button>
                      {activity && data && <ActivityBar activity={activity} onCancel={cancel} />}
                      <div className="conversion-caption">
                        Nothing is rounded or removed unless you choose it.
                      </div>
                    </div>
                  </div>
                )}
              </div>
              {view !== "inspect" && (
                <MethodPanel
                  data={data}
                  format={format}
                  options={options}
                  setOptions={setOptions}
                  setFormat={chooseFormat}
                  busy={busy}
                  runLabel={runLabel}
                  onRun={() => void run()}
                />
              )}
              <div ref={outcome} className="outcome">
                {error && (
                  <div className="error-message" role="alert">
                    <Info size={17} />
                    {error}
                  </div>
                )}
                {result && (
                  <section className="result-panel">
                    <div className="result-heading">
                      <span className="result-check">
                        <CheckCircle2 size={24} />
                      </span>
                      <div>
                        <h3>Your file is ready.</h3>
                        <p>
                          {result.name} ·{" "}
                          {result.codec === "None" ? "Not compressed" : result.codec} ·{" "}
                          {(result.elapsed / 1000).toFixed(2)}s
                        </p>
                      </div>
                      {result.savedTo ? (
                        <span className="saved-badge">
                          <CheckCircle2 size={16} />
                          Saved as {result.savedTo}
                        </span>
                      ) : (
                        <button
                          className="primary-button"
                          onClick={() => void deliverFile(result.blob, result.name)}
                        >
                          <ArrowDownToLine size={16} />
                          Download file
                        </button>
                      )}
                    </div>
                    <div className="result-stats">
                      <div>
                        <span>Original size</span>
                        <strong>{size(result.sourceBytes)}</strong>
                      </div>
                      <ArrowRight size={18} />
                      <div>
                        <span>New size</span>
                        <strong>{size(result.blob.size)}</strong>
                      </div>
                      <div>
                        <span>Size comparison</span>
                        <strong>
                          {result.blob.size < result.sourceBytes
                            ? `${Math.max(1, Math.round((1 - result.blob.size / result.sourceBytes) * 100))}% smaller`
                            : result.blob.size === result.sourceBytes
                              ? "Same size"
                              : `${Math.max(1, Math.round((result.blob.size / result.sourceBytes - 1) * 100)).toLocaleString()}% larger`}
                        </strong>
                      </div>
                      <button onClick={() => setModal("report")}>
                        <ShieldCheck size={17} />
                        {changed.length
                          ? `${changed.length} fidelity notice${changed.length === 1 ? "" : "s"}`
                          : "Data values preserved"}
                        <ChevronRight size={14} />
                      </button>
                    </div>
                    {growth && (
                      <p className="growth-note">
                        <Info size={15} /> {growth}
                      </p>
                    )}
                    <AppliedMethods result={result} />
                    <div className="result-footnote">
                      The schema sidecar is a small file that records each column’s type.
                      <button
                        onClick={() =>
                          void deliverFile(
                            new Blob([result.schema], { type: "application/json" }),
                            result.name + ".schema.json",
                          )
                        }
                      >
                        Download schema sidecar
                      </button>
                    </div>
                  </section>
                )}
              </div>
              {view === "inspect" && data && (
                <section className="inspection-summary panel">
                  <h3>File profile</h3>
                  <div className="profile-grid">
                    <div>
                      <span>Rows</span>
                      <strong>{rowCount(data).toLocaleString()}</strong>
                    </div>
                    <div>
                      <span>Columns</span>
                      <strong>{data.columns.length}</strong>
                    </div>
                    <div>
                      <span>File size</span>
                      <strong>{size(data.bytes)}</strong>
                    </div>
                    <div>
                      <span>Format</span>
                      <strong>{data.format.toUpperCase()}</strong>
                    </div>
                  </div>
                  <p>
                    Open the Schema tab for column types, null counts, distinct values and the
                    fewest bits each whole-number column needs.
                  </p>
                </section>
              )}
            </section>
            <section id="tools" className="tools-section">
              <div className="section-heading">
                <div>
                  <h2>A tool for every step</h2>
                  <p>From the first upload to the final download.</p>
                </div>
                <Link to="/help" className="text-link">
                  Explore all tools <ArrowRight size={14} />
                </Link>
              </div>
              <div className="tool-grid">
                {tools.map((t) => (
                  <Link to={t.path} className="tool-card" key={t.title}>
                    <span className={`tool-icon ${t.color}`}>
                      <t.icon size={24} />
                    </span>
                    <div>
                      <h3>{t.title}</h3>
                      <p>{t.description}</p>
                    </div>
                    <ArrowRight size={17} />
                  </Link>
                ))}
              </div>
            </section>
            {jobs.length > 0 && (
              <section className="recent-section">
                <div className="section-heading">
                  <h2>Recent conversions</h2>
                  <Link className="text-link" to="/history">
                    View all <ArrowRight size={14} />
                  </Link>
                </div>
                <History jobs={jobs.slice(0, 3)} />
              </section>
            )}
            <div className="bottom-benefits">
              <span>
                <ShieldCheck size={15} />
                Privacy comes first
              </span>
              <i />
              <span>
                <Layers3 size={15} />
                Built for tabular data
              </span>
              <i />
              <span>
                <CheckCircle2 size={15} />
                Fidelity you can see
              </span>
            </div>
          </>
        )}
        <footer className="main-footer">
          <span>Less friction. More flow.</span>
          <div>
            <button onClick={() => setModal("privacy")}>Privacy</button>
            <Link to="/help">Help center</Link>
            <a
              href="https://www.linkedin.com/in/jrconcep"
              target="_blank"
              rel="noopener noreferrer"
            >
              from JR Concepcion
            </a>
            <span>© {new Date().getFullYear()} ComePress</span>
          </div>
        </footer>
      </main>
      <Dialog
        open={modal !== null}
        onOpenChange={(open) => {
          if (!open) setModal(null);
        }}
      >
        <DialogContent className="come-dialog">
          <DialogTitle>
            {modal === "report"
              ? "Data fidelity report"
              : modal === "settings"
                ? "Workspace settings"
                : modal === "privacy"
                  ? "Your private workspace"
                  : "A little help, a lot more flow"}
          </DialogTitle>
          <DialogDescription>
            {modal === "report"
              ? "Every column, with changes made visible."
              : modal === "settings"
                ? "Your preferences apply to every conversion in this session."
                : modal === "privacy"
                  ? "No account. No file uploads. Just your data, on your device."
                  : "Get started with ComePress in three easy steps."}
          </DialogDescription>
          {modal === "report" ? (
            <>
              <div className="table-scroll">
                <table className="preview-table">
                  <thead>
                    <tr>
                      <th>Column</th>
                      <th>Source → target</th>
                      <th>Affected</th>
                    </tr>
                  </thead>
                  <tbody>
                    {report.map((f) => (
                      <tr key={f.column}>
                        <td>
                          {f.column}
                          <small>{f.note}</small>
                        </td>
                        <td>
                          {f.source} → {storedAs(f)}
                        </td>
                        <td>{f.affected}</td>
                      </tr>
                    ))}
                  </tbody>
                </table>
              </div>
              <p className="dialog-note">
                This report checks type mapping and safety changes. It is not a canonical Arrow
                checksum verification.
              </p>
              <button
                className="primary-button"
                onClick={() =>
                  void deliverFile(
                    new Blob([JSON.stringify(report, null, 2)], { type: "application/json" }),
                    "fidelity-report.json",
                  )
                }
              >
                <ArrowDownToLine size={15} />
                Download report
              </button>
            </>
          ) : modal === "settings" ? (
            <>
              <div className="settings-row">
                <div>
                  <strong id="theme-label">Theme</strong>
                  <p>Follows your device’s light or dark setting unless you choose one.</p>
                </div>
                <div className="bit-sizes theme-options" role="group" aria-labelledby="theme-label">
                  {(
                    [
                      ["system", "Match device"],
                      ["light", "Light"],
                      ["dark", "Dark"],
                    ] as [ThemeChoice, string][]
                  ).map(([choice, label]) => (
                    <button
                      key={choice}
                      aria-pressed={theme.ready && theme.choice === choice}
                      onClick={() => theme.setTheme(choice)}
                    >
                      {label}
                    </button>
                  ))}
                </div>
              </div>
              <div className="settings-row">
                <div>
                  <strong>Strict conversion</strong>
                  <p>{STRICT_HINT}</p>
                </div>
                <Switch
                  aria-label="Strict conversion"
                  checked={strict}
                  onCheckedChange={(v) => setOptions({ strict: v })}
                />
              </div>
              <div className="settings-row">
                <div>
                  <strong>Compress output</strong>
                  <p>{COMPRESSION_HINT}</p>
                </div>
                <Switch
                  aria-label="Compress output"
                  checked={compression}
                  onCheckedChange={(v) => setOptions({ compression: v })}
                />
              </div>
              <div className="settings-row">
                <div>
                  <strong>Protect against formulas</strong>
                  <p>{ESCAPE_HINT}</p>
                </div>
                <Switch
                  aria-label="Protect against formulas"
                  checked={options.escapeFormulas}
                  onCheckedChange={(v) => setOptions({ escapeFormulas: v })}
                />
              </div>
              <Link
                to="/help"
                hash="methods-guide"
                className="text-link"
                onClick={() => setModal(null)}
              >
                What each compression method does <ArrowRight size={14} />
              </Link>
              <p className="dialog-note">
                Preferences and recent files last for this browser session only. Refreshing clears
                your workspace. Only a theme you choose is remembered on this device.
              </p>
            </>
          ) : modal === "privacy" ? (
            <>
              <div className="privacy-feature">
                <ShieldCheck size={28} />
                <div>
                  <strong>Files stay right here</strong>
                  <p>
                    Reading, conversion, and compression run on your device. ComePress does not send
                    your file contents to a server.
                  </p>
                </div>
              </div>
              <div className="privacy-feature">
                <Clock3 size={25} />
                <div>
                  <strong>A fresh start, every session</strong>
                  <p>
                    Your recent files are held in memory, not saved. A page refresh clears them.
                  </p>
                </div>
              </div>
              <p className="dialog-note">
                CSV and TSV files of any size are converted in your browser: those over 20 MB a
                chunk at a time, written straight to disk. Other formats must be under 20 MB and
                100,000 rows, and large files can’t be sorted. SQLite and legacy XLS require the
                planned Python engine.
              </p>
            </>
          ) : (
            <>
              <ol className="help-steps">
                <li>
                  <strong>Choose your file</strong>
                  <p>Drop a tabular file or try the included sales sample.</p>
                </li>
                <li>
                  <strong>Choose your format</strong>
                  <p>Pick a destination and a goal, or set each compression method yourself.</p>
                </li>
                <li>
                  <strong>Convert and download</strong>
                  <p>Review size changes and fidelity notices before saving.</p>
                </li>
              </ol>
              <Link to="/help" className="text-link" onClick={() => setModal(null)}>
                Read the full guide <ArrowRight size={14} />
              </Link>
            </>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
function SchemaTable({ data }: { data: Dataset }) {
  const columns = useMemo(
    () =>
      data.columns.map((name) => {
        const { type, min, max, nulls } = profileOf(data, name);
        let distinct: string | number;
        if (isLarge(data)) {
          // Only the texts of a large file are counted, and only up to a limit.
          const texts = columnStats(data, name).distinct;
          distinct = type !== "string" ? "–" : texts ? texts.size : "Over 65,536";
        } else {
          const values = new Set(data.rows.map((row) => row[name] ?? null));
          distinct = values.has(null) ? values.size - 1 : values.size;
        }
        return {
          name,
          type,
          bits: type === "int64" ? `${bitsFor(min, max)}-bit` : "–",
          nulls,
          distinct,
        };
      }),
    [data],
  );
  return (
    <table className="preview-table">
      <thead>
        <tr>
          <th>Column</th>
          <th>Type</th>
          <th title={METHODS.integers.what}>Fewest bits</th>
          <th>Nulls</th>
          <th>Distinct values</th>
        </tr>
      </thead>
      <tbody>
        {columns.map((column) => (
          <tr key={column.name}>
            <td>{column.name}</td>
            <td>
              <code>{column.type}</code>
            </td>
            <td>{column.bits}</td>
            <td>{column.nulls}</td>
            <td>{column.distinct}</td>
          </tr>
        ))}
      </tbody>
    </table>
  );
}
function History({ jobs, clear }: { jobs: Result[]; clear?: () => void }) {
  return (
    <div className="history-panel panel">
      {clear && jobs.length > 0 && (
        <div className="history-toolbar">
          <span>
            {jobs.length} conversion{jobs.length === 1 ? "" : "s"} · this session only
          </span>
          <button onClick={clear}>Clear history</button>
        </div>
      )}
      {jobs.length ? (
        jobs.map((j, i) => (
          <div className="history-row" key={i}>
            <span className="file-type-icon">
              <File size={22} />
            </span>
            <div>
              <strong>{j.name}</strong>
              <p>
                {j.rows.toLocaleString()} row{j.rows === 1 ? "" : "s"} · {size(j.blob.size)}
                {j.applied.length > 0 &&
                  ` · ${j.applied.map(({ id }) => METHODS[id].title).join(" · ")}`}
              </p>
            </div>
            <span className="history-status">
              <CheckCircle2 size={14} />
              Complete
            </span>
            <button
              className="icon-button"
              aria-label={`Download ${j.name}`}
              onClick={() => void deliverFile(j.blob, j.name)}
            >
              <ArrowDownToLine size={18} />
            </button>
          </div>
        ))
      ) : (
        <div className="empty-history">
          <Clock3 size={32} />
          <h3>A clean slate.</h3>
          <p>
            Your completed conversions will appear here.
            <br />
            History is cleared when you refresh.
          </p>
          <Link to="/" className="primary-button">
            Convert your first file <ArrowRight size={15} />
          </Link>
        </div>
      )}
    </div>
  );
}
function HelpPage() {
  return (
    <>
      <div className="page-heading">
        <span className="eyebrow">THE COMEPRESS GUIDE</span>
        <h1>Great data. Less guesswork.</h1>
        <p>Everything you need to move between formats with confidence.</p>
      </div>
      <div className="help-grid">
        {[
          {
            icon: ArrowRightLeft,
            title: "Convert with confidence",
            text: "Upload CSV, TSV, JSON, JSONL, XLSX, Parquet, or Arrow IPC. Choose a target and convert. Row order stays the same unless you choose a sort column.",
          },
          {
            icon: Archive,
            title: "Make room for more",
            text: "Pick a goal and ComePress chooses the methods, or set each one yourself. Parquet is usually the smallest. Arrow isn’t compressed, so a smaller integer bit size helps it most. Every method is explained below.",
          },
          {
            icon: ShieldCheck,
            title: "Understand every change",
            text: "Fidelity reports list rounded values, removed columns, lost types, mixed columns turned into text, and formula protection. Strict mode blocks any reported change. A schema sidecar records each column’s type.",
          },
          {
            icon: Clock3,
            title: "Times and numbers, exactly",
            text: "Dates and times keep their zone and every digit down to the nanosecond: UTC moments stay UTC, clock times without a zone stay that way, and Arrow zone names such as Europe/Paris are kept. Prices can be stored as exact decimals. NA, NaN, Inf, True and TRUE are read and written back the way your file spelled them.",
          },
          {
            icon: Columns3,
            title: "Fit for where it’s going",
            text: "Say where you’ll use the file (Python, R, Spark, DuckDB or Excel) and ComePress picks types and spellings those tools read best, and notes what they would change. Under Choose per column you can shrink some columns, keep others lossless, or leave a time axis exactly as it is.",
          },
          {
            icon: LockKeyhole,
            title: "Private, with practical limits",
            text: "Processing happens locally. CSV and TSV files can be any size: those over 20 MB are read and written a chunk at a time, straight from and to your disk. Other formats must be under 20 MB and 100,000 rows. For Excel, only their first worksheet is loaded. Formulas, formatting and workbook structure aren’t kept.",
          },
        ].map((h) => (
          <article className="help-card panel" key={h.title}>
            <h.icon size={27} />
            <h2>{h.title}</h2>
            <p>{h.text}</p>
          </article>
        ))}
      </div>
      <MethodGuide />
      <div className="help-notice panel">
        <Info size={20} />
        <div>
          <h3>What’s not in this edition?</h3>
          <p>
            The Python library and CLI, SQLite, legacy XLS, large-file streaming for formats other
            than CSV and TSV, codec benchmarks, canonical checksum verification, and nested columns
            (lists and structs) are not included in the browser-first release. Time-of-day columns
            are read as numbers, and pandas categories as plain values. Arrow files that use
            Zstandard, LZ4 or Brotli inside, and Parquet files that use LZ4 or Brotli, can be opened
            but not written, and the only standalone archive that can be opened is Gzip (.gz). No
            unsupported conversion is simulated.
          </p>
        </div>
      </div>
      <Link to="/" className="primary-button">
        Let’s convert a file <ArrowRight size={15} />
      </Link>
    </>
  );
}
