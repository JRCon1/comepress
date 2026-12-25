import { createFileRoute } from "@tanstack/react-router";
import { Workspace } from "@/components/come-press/workspace";
export const Route = createFileRoute("/inspect")({
  head: () => ({
    meta: [
      { title: "ComePress — Inspect data" },
      {
        name: "description",
        content: "Preview your tabular data and inspect column types, nulls, and distinct values.",
      },
      { property: "og:title", content: "ComePress — Inspect data" },
      {
        property: "og:description",
        content: "Preview your tabular data and inspect column types, nulls, and distinct values.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  component: () => <Workspace view="inspect" />,
});
