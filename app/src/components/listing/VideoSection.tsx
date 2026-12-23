/**
 * Walkthrough video. Nothing streams until play. The cover is the video's own still when
 * one is published, otherwise a plain panel: never the tour poster, which is a 3D render
 * and would misrepresent real footage.
 */
import type { ListingView } from "@/lib/listings/view-model";
import { VideoPlayer } from "./VideoPlayer";

export function VideoSection({
  video,
  copy,
}: {
  video: NonNullable<ListingView["video"]>;
  copy: { title: string; subtitle: string; noAudio: string; play: string };
}) {
  const portrait = Boolean(video.width && video.height && video.height > video.width);
  return (
    <section id="video" aria-labelledby="video-title" className="scroll-mt-24" data-testid="video-section">
      <h2 id="video-title" className="font-display text-[1.75rem] leading-tight font-semibold">{copy.title}</h2>
      <p className="mt-1.5 max-w-[60ch] text-[15px] leading-relaxed text-ink-2">{copy.subtitle}</p>
      <div
        className={`relative mt-5 overflow-hidden rounded-xl bg-walnut ${portrait ? "mx-auto h-[min(560px,75vh)] max-w-full sm:mx-0" : "w-full max-h-[560px]"}`}
        style={{ aspectRatio: video.width && video.height ? `${video.width} / ${video.height}` : "16 / 9" }}
        data-testid="video-frame"
        data-orientation={portrait ? "portrait" : "landscape"}
      >
        <VideoPlayer src={video.src} poster={video.poster} label={video.label || copy.title} play={copy.play} />
      </div>
      <p className="mt-2 text-sm text-ink-3">{copy.noAudio}</p>
    </section>
  );
}
