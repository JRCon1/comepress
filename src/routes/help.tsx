import { createFileRoute } from "@tanstack/react-router";
import { Workspace } from "@/components/come-press/workspace";
export const Route = createFileRoute("/help")({
  head: () => ({
    meta: [
      { title: "ComePress — Help & resources" },
      {
        name: "description",
        content:
          "Learn about formats, compression, fidelity reports, and private local processing.",
      },
      { property: "og:title", content: "ComePress — Help & resources" },
      {
        property: "og:description",
        content:
          "Learn about formats, compression, fidelity reports, and private local processing.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  component: () => <Workspace view="help" />,
});
