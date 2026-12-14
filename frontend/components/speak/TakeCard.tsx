"use client";

// A take in the Speak page's Takes column: who spoke, when, a player, the script and actions.

import { SUPPORTS } from "@/lib/config";
import { fmtSeconds, fullTime, relTime } from "@/lib/format";
import { downloadAsset } from "@/lib/player";
import { describeVoices } from "@/lib/voices";
import Player from "@/components/Player";
import ClipActionsMenu from "@/components/ClipActionsMenu";
import Mp3DownloadButton from "@/components/Mp3DownloadButton";
import TokenText from "@/components/TokenText";
import { FadedText, Icon, cx, fade } from "@/components/ui";

export default function TakeCard({
  take: t,
  fresh = false,
  onReuse,
}: {
  take: any;
  fresh?: boolean;
  onReuse: (jobId: string) => void;
}) {
  const isDialogue = (t.voices || []).length > 1;
  const active = t.deletion_status === "ACTIVE";
  const file = `adcuesta-take-${t.id.slice(0, 8)}`;
  const noDetails = !SUPPORTS.jobDetails;
  return (
    <article className={`take ${fresh ? "fresh" : ""}`} data-tour="take">
      <div className="take-meta">
        <span className={`pill ${isDialogue ? "designed" : "kind-tts"}`}>
          {isDialogue ? "Dialogue" : "Voice"}
        </span>
        {t.voices ? (
          <strong
            title={describeVoices(t.voices)}
            data-voices={JSON.stringify(t.voices)}
          >
            {describeVoices(t.voices)}
          </strong>
        ) : (
          <FadedText text="Voice" as="strong" />
        )}
        <time dateTime={t.created_at} title={fullTime(t.created_at)}>
          {relTime(t.created_at)}
        </time>
      </div>
      {active ? (
        <Player assetId={t.id} autoplay={fresh} label="take" />
      ) : (
        <span className="pill">Deleted</span>
      )}
      {t.title && <strong className="take-text">{t.title}</strong>}
      {t.summary && t.summary !== t.title ? (
        <TokenText text={t.summary} className="take-text" title={t.summary} />
      ) : !t.title ? (
        <FadedText
          text="Script not available yet"
          as="p"
          className="take-text"
        />
      ) : null}
      <div className="take-actions">
        <span className="facts">{fmtSeconds(t.duration_ms / 1000)}</span>
        <button
          type="button"
          className={cx("btn btn-sm btn-quiet", noDetails && "unavailable")}
          title="Load this script back into the editor"
          data-tour="take-reuse"
          disabled={noDetails}
          {...fade(noDetails)}
          onClick={() => onReuse(t.job_id)}
        >
          <Icon name="reuse" />
          Reuse
        </button>
        {active ? (
          <button
            type="button"
            className="btn btn-sm btn-quiet"
            title="Download WAV"
            data-tour="take-wav"
            onClick={() => downloadAsset(t.id, `${file}.wav`)}
          >
            <Icon name="download" />
            WAV
          </button>
        ) : null}
        {active && (
          <Mp3DownloadButton assetId={t.id} filename={`${file}.mp3`} />
        )}
        {active && <ClipActionsMenu clip={t} />}
      </div>
    </article>
  );
}

/** The Takes column before the first take. */
export function EmptyTakes({ inProject }: { inProject: boolean }) {
  return (
    <div className="empty-state" id="takes-empty">
      <strong>
        {inProject ? "No takes in this project yet" : "No takes yet"}
      </strong>
      Generated speech appears here, ready to play, download or reuse.
    </div>
  );
}
