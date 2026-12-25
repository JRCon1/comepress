import { ChevronRight } from "lucide-react";
import { useMemo } from "react";
import {
  Select,
  SelectContent,
  SelectItem,
  SelectTrigger,
  SelectValue,
} from "@/components/ui/select";
import type { Dataset, Format } from "@/lib/conversion";
import {
  encodingChoicesFor,
  fidelityFor,
  profileOf,
  storedAs,
  type Fidelity,
} from "@/lib/fidelity";
import {
  COLUMN_MODES,
  ENCODING_LABELS,
  columnChoice,
  type ColumnChoice,
  type ColumnMode,
  type ConvertOptions,
  type EncodingChoice,
} from "@/lib/methods";
import { own } from "@/lib/utils";

type SetOptions = (change: Partial<ConvertOptions>) => void;

const UNIX_UNITS = [
  ["s", "seconds"],
  ["ms", "milliseconds"],
  ["us", "microseconds"],
  ["ns", "nanoseconds"],
] as const;
// Unix times from 2000 to 2100 in each unit.
const UNIX_RANGES = { s: 1, ms: 1e3, us: 1e6, ns: 1e9 } as const;

/** The Unix time unit a whole-number column's values look like, if any. */
function unixGuess(min: number, max: number): ColumnChoice["unixTime"] {
  for (const [unit] of UNIX_UNITS)
    if (min >= 946_684_800 * UNIX_RANGES[unit] && max <= 4_102_444_800 * UNIX_RANGES[unit])
      return unit;
  return "";
}

function Choice<T extends string>({
  label,
  value,
  choices,
  onChange,
}: {
  label: string;
  value: T;
  choices: [T, string][];
  onChange: (value: T) => void;
}) {
  return (
    <Select value={value} onValueChange={(v) => onChange(v as T)}>
      <SelectTrigger className="column-select" aria-label={label}>
        <SelectValue />
      </SelectTrigger>
      <SelectContent>
        {choices.map(([choice, text]) => (
          <SelectItem key={choice} value={choice}>
            {text}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  );
}

export function ColumnPanel({
  data,
  format,
  options,
  setOptions,
}: {
  data: Dataset;
  format: Format;
  options: ConvertOptions;
  setOptions: SetOptions;
}) {
  const plan = useMemo(() => fidelityFor(data, format, options), [data, format, options]);
  const customised = Object.keys(options.columns).length > 0;
  const update = (column: string, change: Partial<ColumnChoice>) =>
    setOptions({
      columns: { ...options.columns, [column]: { ...own(options.columns, column), ...change } },
    });

  return (
    <details className="column-panel" open={customised || undefined}>
      <summary>
        <ChevronRight size={14} aria-hidden="true" />
        <span>
          <strong>Choose per column</strong>
          Shrink price columns but leave a time axis untouched, pick an encoding, or read a number
          column as Unix time.
        </span>
      </summary>
      <div className="table-scroll">
        <table className="preview-table column-table">
          <thead>
            <tr>
              <th>Column</th>
              <th>Type</th>
              <th>Stored as</th>
              <th>Treatment</th>
              {format === "parquet" && <th>Encoding</th>}
              <th>Unix time</th>
            </tr>
          </thead>
          <tbody>
            {data.columns.map((column) => {
              const choice = columnChoice(options, column);
              const { type, min, max } = profileOf(data, column);
              const f = plan.find((p) => p.column === column);
              const guess = type === "int64" ? unixGuess(min, max) : "";
              return (
                <tr key={column}>
                  <td>{column}</td>
                  <td>
                    <code>{type}</code>
                  </td>
                  <td>{f ? storedAs(f) : "–"}</td>
                  <td>
                    <Choice<ColumnMode>
                      label={`Treatment of ${column}`}
                      value={choice.mode}
                      choices={Object.entries(COLUMN_MODES).map(([m, { label }]) => [
                        m as ColumnMode,
                        label,
                      ])}
                      onChange={(mode) => update(column, { mode })}
                    />
                  </td>
                  {format === "parquet" && (
                    <td>
                      {choice.mode === "keep" || !f ? (
                        "Plain"
                      ) : (
                        <Choice<EncodingChoice>
                          label={`Encoding of ${column}`}
                          value={choice.encoding}
                          choices={encodingChoicesFor(f.target).map((e) => [e, ENCODING_LABELS[e]])}
                          onChange={(encoding) => update(column, { encoding })}
                        />
                      )}
                    </td>
                  )}
                  <td>
                    {type === "int64" || choice.unixTime ? (
                      <>
                        <Choice<ColumnChoice["unixTime"] | "none">
                          label={`Read ${column} as Unix time`}
                          value={choice.unixTime || "none"}
                          choices={[
                            ["none", "No"],
                            ...UNIX_UNITS.map(([u, label]): [ColumnChoice["unixTime"], string] => [
                              u,
                              `In ${label}`,
                            ]),
                          ]}
                          onChange={(unit) =>
                            update(column, { unixTime: unit === "none" ? "" : unit })
                          }
                        />
                        {guess && !choice.unixTime && (
                          <small className="column-hint">
                            Looks like {UNIX_UNITS.find(([u]) => u === guess)?.[1]}
                          </small>
                        )}
                      </>
                    ) : (
                      "–"
                    )}
                  </td>
                </tr>
              );
            })}
          </tbody>
        </table>
      </div>
      <div className="column-footer">
        <ul>
          {Object.entries(COLUMN_MODES).map(([mode, { label, what }]) => (
            <li key={mode}>
              <strong>{label}:</strong> {what}
            </li>
          ))}
        </ul>
        {customised && (
          <button className="outline-button" onClick={() => setOptions({ columns: {} })}>
            Reset every column
          </button>
        )}
      </div>
    </details>
  );
}
