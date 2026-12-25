import { createFileRoute } from "@tanstack/react-router";
import { Workspace } from "@/components/come-press/workspace";
export const Route = createFileRoute("/")({
  head: () => ({
    meta: [
      { title: "ComePress — Convert & compress your data" },
      {
        name: "description",
        content:
          "Convert tabular files, compress your data, and review fidelity reports. A private, browser-first workspace.",
      },
      { property: "og:title", content: "ComePress — Your data. Any format." },
      {
        property: "og:description",
        content:
          "Less friction. More flow. Convert and compress tabular data privately on your device.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  component: () => <Workspace />,
});
