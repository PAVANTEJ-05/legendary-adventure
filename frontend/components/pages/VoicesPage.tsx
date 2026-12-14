"use client";

// Voices page: the voice list in browse mode. "Use" sends the voice to Speak.

import { useRouter } from "next/navigation";
import { useEffect, useState } from "react";
import { emit } from "@/lib/bus";
import { loadDesigned, loadLibrary } from "@/lib/voices";
import VoiceBrowser from "../VoiceBrowser";

export default function VoicesPage({
  active,
  params,
}: {
  active: boolean;
  params: URLSearchParams;
}) {
  const router = useRouter();
  const query = params.toString();

  // The list is created on the first visit, with the tab from ?tab= (later visits keep its state).
  const [initialTab, setInitialTab] = useState<string | null>(null);
  if (active && initialTab === null)
    setInitialTab(params.get("tab") || "designed");

  // showVoices(): refresh both catalogs on every visit.
  useEffect(() => {
    if (!active) return;
    loadDesigned().catch(() => {});
    loadLibrary().catch(() => {});
  }, [active, query]);

  return (
    <section
      className="page"
      id="page-voices"
      data-page="voices"
      hidden={!active}
    >
      <header className="page-head">
        <div>
          <h1>Voices</h1>
          <p id="voices-intro">
            Ready-made voices for your scripts. Play a sample, then use it in
            Speak.
          </p>
        </div>
      </header>
      <div id="voices-browser" data-tour="voices-browser">
        {initialTab !== null ? (
          <VoiceBrowser
            mode="browse"
            initialTab={initialTab}
            onUse={(v) => {
              emit("use-voice", v);
              router.push("/speak");
            }}
          />
        ) : null}
      </div>
    </section>
  );
}
