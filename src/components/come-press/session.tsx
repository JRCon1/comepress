import { createContext, useContext, useState, type ReactNode } from "react";
import type { Dataset, Result } from "@/lib/conversion";
import { discardResult } from "@/lib/engine";
import { DEFAULT_OPTIONS, type ConvertOptions } from "@/lib/methods";
interface Session {
  data: Dataset | null;
  setData: (data: Dataset | null) => void;
  jobs: Result[];
  addJob: (result: Result) => void;
  clearJobs: () => void;
  options: ConvertOptions;
  setOptions: (change: Partial<ConvertOptions>) => void;
}
const Context = createContext<Session | null>(null);
export function ConversionSession({ children }: { children: ReactNode }) {
  const [data, setData] = useState<Dataset | null>(null);
  const [jobs, setJobs] = useState<Result[]>([]);
  const [options, setOptions] = useState(DEFAULT_OPTIONS);
  return (
    <Context.Provider
      value={{
        data,
        setData,
        jobs,
        addJob: (result) =>
          setJobs((j) => {
            // A large output kept in the browser's storage is freed when it leaves the list.
            j.slice(19).forEach(discardResult);
            return [result, ...j].slice(0, 20);
          }),
        clearJobs: () =>
          setJobs((j) => {
            j.forEach(discardResult);
            return [];
          }),
        options,
        setOptions: (change) => setOptions((current) => ({ ...current, ...change })),
      }}
    >
      {children}
    </Context.Provider>
  );
}
export function useSession() {
  const session = useContext(Context);
  if (!session) throw new Error("Conversion session is required");
  return session;
}
