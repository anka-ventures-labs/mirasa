"use client";

import { useState } from "react";

/** A link to the file without JavaScript; swaps to an inline player on tap. */
export function VideoPlayer({ src, poster, label, play }: { src: string; poster: string | null; label: string; play: string }) {
  const [playing, setPlaying] = useState(false);
  if (playing) {
    return (
      <video controls autoPlay playsInline muted preload="metadata" poster={poster ?? undefined} aria-label={label} className="h-full w-full bg-walnut object-contain" data-testid="video-player">
        <source src={src} type="video/mp4" />
      </video>
    );
  }
  return (
    <a
      href={src}
      onClick={(e) => {
        e.preventDefault();
        setPlaying(true);
      }}
      className="group absolute inset-0 grid place-items-center text-paper focus-visible:outline-2 focus-visible:-outline-offset-4 focus-visible:outline-lamp"
      data-testid="video-play"
    >
      {poster ? (
        // eslint-disable-next-line @next/next/no-img-element
        <img src={poster} alt="" loading="lazy" decoding="async" className="absolute inset-0 h-full w-full object-cover" />
      ) : (
        // Receding doorways, after the brand mark: a drawing, not a picture of the home.
        <svg aria-hidden viewBox="0 0 320 320" preserveAspectRatio="xMidYMid slice" className="absolute inset-0 h-full w-full">
          <path fill="#33211a" d="M0 0h320v320H0z" />
          <path fill="#432a20" d="M48 40h224v280H48z" />
          <path fill="#52301f" d="M100 92h140v228H100z" />
          <path fill="#63391f" d="M146 140h66v180h-66z" />
        </svg>
      )}
      <span className="relative flex min-h-12 items-center gap-2.5 rounded-[10px] bg-paper px-5 text-base font-semibold text-ink group-hover:bg-paper-3">
        <svg aria-hidden viewBox="0 0 24 24" className="size-5" fill="currentColor"><path d="M7 4.5v15l12-7.5z" /></svg>
        {play}
      </span>
    </a>
  );
}
