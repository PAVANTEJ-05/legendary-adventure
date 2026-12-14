"use client";

import { canEditLibrary } from "@/lib/config";
import { renameClip, trashClip } from "@/lib/projects";
import { Menu } from "./ui";

export default function ClipActionsMenu({
  clip,
}: {
  clip: { id: string; title: string | null };
}) {
  if (!canEditLibrary()) return null;

  return (
    <Menu
      label="Clip actions"
      tour="clip-actions"
      items={[
        ["Rename clip", () => renameClip(clip)],
        ["Move to recycle bin", () => trashClip(clip.id), "danger"],
      ]}
    />
  );
}
