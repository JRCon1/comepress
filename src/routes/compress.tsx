import { createFileRoute } from "@tanstack/react-router";
import { Workspace } from "@/components/come-press/workspace";
export const Route = createFileRoute("/compress")({
  head: () => ({
    meta: [
      { title: "ComePress — Compress files" },
      {
        name: "description",
        content: "Reduce file sizes with local compression and transparent size comparisons.",
      },
      { property: "og:title", content: "ComePress — Compress files" },
      {
        property: "og:description",
        content: "Reduce file sizes with local compression and transparent size comparisons.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  component: () => <Workspace view="compress" />,
});
