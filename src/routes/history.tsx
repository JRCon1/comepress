import { createFileRoute } from "@tanstack/react-router";
import { Workspace } from "@/components/come-press/workspace";
export const Route = createFileRoute("/history")({
  head: () => ({
    meta: [
      { title: "ComePress — Recent files" },
      {
        name: "description",
        content: "Download your completed ComePress conversions from this browser session.",
      },
      { property: "og:title", content: "ComePress — Recent files" },
      {
        property: "og:description",
        content: "Download your completed ComePress conversions from this browser session.",
      },
      { property: "og:type", content: "website" },
      { name: "twitter:card", content: "summary_large_image" },
    ],
  }),
  component: () => <Workspace view="history" />,
});
