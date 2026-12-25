import { useMemo, type ReactNode } from "react";
import { ArrowRight, ArrowRightLeft, Check, ChevronRight, Loader2 } from "lucide-react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { size, type Dataset, type Format, type Result } from "@/lib/conversion";
import { isLarge, rowCount } from "@/lib/engine";
import { bitsFor, changesFor, profileOf } from "@/lib/fidelity";
import { ColumnPanel } from "./columns";
import {
  METHODS,
  METHOD_IDS,
  isAvailable,
  type ConvertOptions,
  type Method,
  type MethodId,
} from "@/lib/methods";

type SetOptions = (change: Partial<ConvertOptions>) => void;

function LosslessBadge({ method }: { method: Method }) {
  return (
    <span className={`method-badge ${method.lossless ? "lossless" : "lossy"}`}>
      {method.effect ?? "Lossless"}
    </span>
  );
}

/** The same explanation is used next to each option, in results and in the help page. */
function MethodExplanation({ id }: { id: MethodId }) {
  const method = METHODS[id];
  return (
    <>
      <p className="method-what">{method.what}</p>
      <dl className="method-details">
        <dt>Example</dt>
        <dd>{method.example}</dd>
        <dt>Good to know</dt>
        <dd>{method.tradeoff}</dd>
      </dl>
    </>
  );
}

function Choice({
  id,
  value,
  choices,
  disabled,
  onChange,
}: {
  id: MethodId;
  value: string;
  choices: [value: string, label: string][];
  disabled: boolean;
  onChange: (value: string) => void;
}) {
  return (
    <Select value={value} onValueChange={onChange} disabled={disabled}>
      <SelectTrigger className="method-select" aria-label={METHODS[id].title}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {choices.map(([choice, label]) => (
          <SelectItem key={choice} value={choice}>
            {label}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

const INTEGER_SIZES = [64, 32, 16, 8] as const;

/** Shows what the chosen integer size means for each whole-number column of the open file. */
function IntegerPlan({
  data,
  format,
  options,
}: {
  data: Dataset;
  format: Format;
  options: ConvertOptions;
}) {
  const columns = useMemo(() => {
    // Rounding never changes whole numbers; Unix times turn them into times.
    const { unix } = changesFor(data, options);
    return data.columns.flatMap((name) => {
      const { type, min, max, nulls } = profileOf(data, name);
      return type === "int64" && !unix.has(name)
        ? [{ name, needs: bitsFor(min, max), filled: rowCount(data) - nulls }]
        : [];
    });
  }, [data, options]);
  if (!columns.length) return <p className="method-note">This file has no whole-number columns.</p>;

  // Parquet has no integer slot smaller than 32 bits.
  const bytes = (bits: number) => (format === "parquet" ? Math.max(bits, 32) : bits) / 8;
  const before = columns.reduce((sum, c) => sum + c.filled * 8, 0);
  const after = columns.reduce(
    (sum, c) => sum + c.filled * bytes(Math.max(options.integers, c.needs)),
    0,
  );
  return (
    <div className="integer-plan">
      <ul>
        {columns.map(({ name, needs }) => {
          const bits = Math.max(options.integers, needs);
          return (
            <li key={name} className={bits < 64 ? "narrowed" : ""}>
              <span>{name}</span>
              {bits < 64 ? `64 → ${bits}-bit` : "64-bit"}
            </li>
          );
        })}
      </ul>
      <p className="method-note">
        {options.integers === 64
          ? `These numbers take ${size(before)} before packing. Pick a smaller size to reduce that.`
          : `These numbers go from ${size(before)} to ${size(after)} before packing.`}{" "}
        {format === "parquet" &&
          "Parquet already packs numbers tightly, so the final file may shrink only a little. Arrow files gain the most."}
      </p>
    </div>
  );
}

function MethodControl({
  id,
  data,
  options,
  setOptions,
  disabled,
}: {
  id: MethodId;
  data: Dataset | null;
  options: ConvertOptions;
  setOptions: SetOptions;
  disabled: boolean;
}) {
  switch (id) {
    case "integers":
      return (
        <div className="bit-sizes" role="group" aria-label={METHODS.integers.title}>
          {INTEGER_SIZES.map((bits) => (
            <button
              key={bits}
              aria-pressed={options.integers === bits}
              onClick={() => setOptions({ integers: bits })}
            >
              {bits}-bit
            </button>
          ))}
        </div>
      );
    case "codec":
      return (
        <Choice
          id={id}
          value={options.codec}
          disabled={disabled}
          choices={[
            ["snappy", "Snappy (quick)"],
            ["gzip", "Gzip (smaller)"],
            ["zstd", "Zstandard (smallest)"],
          ]}
          onChange={(value) => setOptions({ codec: value as ConvertOptions["codec"] })}
        />
      );
    case "effort":
      return (
        <Choice
          id={id}
          value={options.effort}
          disabled={disabled}
          choices={[
            ["fast", "Fast"],
            ["standard", "Standard"],
            ["maximum", "Maximum"],
          ]}
          onChange={(value) => setOptions({ effort: value as ConvertOptions["effort"] })}
        />
      );
    case "decimals":
      return (
        <Choice
          id={id}
          value={String(options.decimals)}
          disabled={disabled}
          choices={[
            ["64", "64-bit (exact)"],
            ["32", "32-bit (about 7 digits)"],
          ]}
          onChange={(value) => setOptions({ decimals: value === "32" ? 32 : 64 })}
        />
      );
    case "places":
      return (
        <Choice
          id={id}
          value={options.places === null ? "all" : String(options.places)}
          disabled={disabled}
          choices={[
            ["all", "Keep every digit"],
            ["4", "4 decimal places"],
            ["3", "3 decimal places"],
            ["2", "2 decimal places"],
            ["1", "1 decimal place"],
            ["0", "Whole numbers"],
          ]}
          onChange={(value) => setOptions({ places: value === "all" ? null : Number(value) })}
        />
      );
    case "sort":
      // Column names are prefixed so that none can clash with the "original order" choice.
      return (
        <Choice
          id={id}
          value={options.sortBy ? `by:${options.sortBy}` : "original"}
          // Sorting needs every row in memory at once.
          disabled={disabled || !data || isLarge(data)}
          choices={[
            ["original", "Keep original order"],
            ...(data?.columns ?? []).map((c): [string, string] => [`by:${c}`, `Sort by ${c}`]),
          ]}
          onChange={(value) => setOptions({ sortBy: value === "original" ? "" : value.slice(3) })}
        />
      );
    default:
      return (
        <Switch
          aria-label={METHODS[id].title}
          checked={options[id]}
          disabled={disabled}
          onCheckedChange={(checked) => setOptions({ [id]: checked })}
        />
      );
  }
}

const SWITCHES: MethodId[] = [
  "timePrecision",
  "dictionary",
  "delta",
  "runs",
  "split",
  "prefix",
  "exactDecimals",
  "uuid",
  "alp",
  "pageIndex",
  "compactJson",
  "dropEmpty",
];

function MethodCard({
  id,
  control,
  children,
}: {
  id: MethodId;
  control?: ReactNode;
  children?: ReactNode;
}) {
  const isSwitch = SWITCHES.includes(id);
  return (
    <article className="method-card" data-method={id}>
      <header>
        <div>
          <h4>{METHODS[id].title}</h4>
          <LosslessBadge method={METHODS[id]} />
        </div>
        {isSwitch && control}
      </header>
      {!isSwitch && control}
      {children}
      <MethodExplanation id={id} />
    </article>
  );
}

export function MethodPanel({
  data,
  format,
  options,
  setOptions,
  setFormat,
  busy,
  runLabel,
  onRun,
}: {
  data: Dataset | null;
  format: Format;
  options: ConvertOptions;
  setOptions: SetOptions;
  setFormat: (format: Format) => void;
  busy: boolean;
  runLabel: string;
  onRun: () => void;
}) {
  const usable = METHOD_IDS.filter((id) => (METHODS[id].formats as Format[]).includes(format));
  const others = METHOD_IDS.filter((id) => !usable.includes(id) && id !== "compactJson");
  return (
    <section className="method-panel panel" id="methods">
      <div className="panel-heading">
        <h3>
          <span className="step">3</span>
          Choose how it gets smaller
        </h3>
        <span>Optional. Your goal already picked sensible settings.</span>
      </div>
      <div className="method-grid">
        {usable.map((id) => {
          const enabled = isAvailable(id, format, options);
          return (
            <MethodCard
              key={id}
              id={id}
              control={
                <MethodControl
                  id={id}
                  data={data}
                  options={options}
                  setOptions={setOptions}
                  disabled={!enabled}
                />
              }
            >
              {!enabled && (
                <p className="method-note">
                  {options.compression
                    ? "Only used when the compression method is Gzip or Zstandard."
                    : "Turn on compression above to use this."}
                </p>
              )}
              {id === "integers" && data && (
                <IntegerPlan data={data} format={format} options={options} />
              )}
            </MethodCard>
          );
        })}
      </div>
      {data && (
        <ColumnPanel data={data} format={format} options={options} setOptions={setOptions} />
      )}
      {others.length > 0 && (
        <details className="method-more">
          <summary>
            <ChevronRight size={14} />
            <span>
              <strong>
                {others.length} more ways to shrink with{" "}
                {format === "feather" ? "Parquet" : "Parquet or Arrow"}
              </strong>
              {others.map((id) => METHODS[id].title).join(" · ")}
            </span>
          </summary>
          <div className="method-more-body">
            <p>
              {format === "xlsx"
                ? "Excel stores every number the same way, so there is no bit size to change."
                : format === "feather" || format === "parquet"
                  ? "These belong to Parquet’s compression."
                  : "This format writes numbers as text, one character per digit, so there is no bit size to change."}{" "}
              Save in one of these formats to use them:
            </p>
            {(["parquet", "feather"] as const)
              .filter((target) => target !== format)
              .map((target) => (
                <button key={target} className="outline-button" onClick={() => setFormat(target)}>
                  {target === "parquet" ? "Use Parquet (smallest)" : "Use Arrow (fastest to load)"}
                </button>
              ))}
          </div>
          <div className="method-grid">
            {others.map((id) => (
              <MethodCard key={id} id={id} />
            ))}
          </div>
        </details>
      )}
      <div className="method-footer">
        <span>
          {data
            ? "Happy with your choices? The result shows which methods were used."
            : "Add a file first, then run it here."}
        </span>
        <button className="primary-button" disabled={!data || busy} onClick={onRun}>
          {busy ? <Loader2 className="spin" size={16} /> : <ArrowRightLeft size={16} />}
          {runLabel}
          {!busy && <ArrowRight size={16} />}
        </button>
      </div>
    </section>
  );
}

export function AppliedMethods({ result }: { result: Result }) {
  return (
    <div className="applied-methods">
      <h4>What was done to your file</h4>
      {result.applied.length ? (
        <ul>
          {result.applied.map(({ id, detail }) => (
            <li key={id}>
              <Check size={14} />
              <div>
                <strong>{METHODS[id].title}</strong> <LosslessBadge method={METHODS[id]} />
                <span className="applied-detail">{detail}</span>
                <p>{METHODS[id].what}</p>
              </div>
            </li>
          ))}
        </ul>
      ) : (
        <p className="method-note">
          Only the format changed. No size-reducing method was used with these settings.
        </p>
      )}
    </div>
  );
}

export function MethodGuide() {
  return (
    <section className="method-guide" id="methods-guide">
      <h2>How files get smaller</h2>
      <p>
        Every method ComePress can use, in plain words. “Lossless” means you get exactly the same
        values back.
      </p>
      <div className="method-grid panel">
        {METHOD_IDS.map((id) => (
          <MethodCard key={id} id={id}>
            <p className="method-note">
              {METHODS[id].formats.length === 7
                ? "Works with every format"
                : `Works with ${(METHODS[id].formats as Format[])
                    .map((f) =>
                      f === "parquet" ? "Parquet" : f === "feather" ? "Arrow" : f.toUpperCase(),
                    )
                    .join(", ")}`}
            </p>
          </MethodCard>
        ))}
      </div>
    </section>
  );
}
