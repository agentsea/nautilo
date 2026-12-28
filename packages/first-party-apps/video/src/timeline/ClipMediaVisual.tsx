import { useEffect, useRef, useState, type ReactElement } from "react";
import { retainPreview, previewIdentity } from "../media-preview";
import { getNautiloApp, type NautiloVideoPreviewReady } from "../bridge";
import type { Clip, MediaAsset } from "../edl";

type Wave = { peaks: Float32Array; samplesPerSecond: number };

export function audioPeaks(channels: readonly Float32Array[], sampleRate: number, framesPerSecond: number): Wave {
  const length = channels[0]?.length ?? 0;
  const peaks = new Float32Array(Math.ceil(length / sampleRate * framesPerSecond));
  for (let frame = 0; frame < peaks.length; frame += 1) {
    const start = Math.floor(frame * sampleRate / framesPerSecond);
    const end = Math.min(length, Math.ceil((frame + 1) * sampleRate / framesPerSecond));
    let peak = 0;
    for (const channel of channels) for (let sample = start; sample < end; sample += 1) peak = Math.max(peak, Math.abs(channel[sample] ?? 0));
    peaks[frame] = peak;
  }
  return { peaks, samplesPerSecond: framesPerSecond };
}

export function ClipMediaVisual({ clip, asset }: { clip: Clip; asset: MediaAsset | undefined }): ReactElement {
  const identity = asset && previewIdentity(asset);
  const container = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const video = useRef<HTMLVideoElement>(null);
  const [visible, setVisible] = useState(false);
  const [resource, setResource] = useState<NautiloVideoPreviewReady | null>(null);
  const [failed, setFailed] = useState(false);
  const audio = clip.kind === "audio";
  useEffect(() => {
    const element = container.current;
    if (!element || typeof IntersectionObserver === "undefined") return;
    const observer = new IntersectionObserver(([entry]) => setVisible(entry?.isIntersecting === true), { root: element.closest(".video-timeline__scroller") });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    setResource(null); setFailed(false);
    if (!visible || !asset || (clip.kind !== "video" && !audio)) return;
    let active = true;
    const host = getNautiloApp()?.media;
    if (!host) { setFailed(true); return; }
    const lease = retainPreview(host, asset);
    void lease.ready.then((result) => {
      if (!active) return;
      if (result.kind !== "ready" || (audio && !result.waveform)) { setFailed(true); return; }
      setResource(result);
    }, () => { if (active) setFailed(true); });
    return () => { active = false; lease.release(); };
  // Stable identity includes the source provenance, not just a reused media id.
  }, [identity, audio, clip.kind, visible]);
  useEffect(() => {
    const element = video.current;
    if (element && element.readyState >= 1) element.currentTime = clip.sourceInSec ?? 0;
  }, [clip.sourceInSec, resource]);
  useEffect(() => {
    const element = canvas.current;
    const wave = resource?.waveform;
    if (!element || !wave) return;
    const viewport = element.closest<HTMLElement>(".video-timeline__scroller");
    const strip = element.parentElement!;
    const paint = () => {
      const bounds = strip.getBoundingClientRect();
      const viewportBounds = viewport?.getBoundingClientRect() ?? bounds;
      const headerWidth = Number.parseFloat(getComputedStyle(strip.closest(".video-timeline")!).getPropertyValue("--track-header-width")) || 0;
      const left = Math.max(bounds.left, viewportBounds.left + headerWidth);
      const offset = Math.max(0, left - bounds.left);
      const width = Math.max(0, Math.ceil(Math.min(bounds.right, viewportBounds.right) - left));
      const height = Math.ceil(element.getBoundingClientRect().height);
      if (!width || !height) return;
      // A zoomed clip may span hours. Allocate only the visible viewport, not
      // an enormous off-screen canvas that exceeds the browser's dimensions.
      element.style.width = `${width}px`;
      element.style.transform = `translateX(${offset}px)`;
      element.width = width; element.height = height;
      const ctx = element.getContext("2d");
      if (!ctx) return;
      ctx.fillStyle = getComputedStyle(element).color;
      const start = clip.sourceInSec ?? 0;
      for (let x = 0; x < width; x += 1) {
        const from = Math.floor((start + (offset + x) / bounds.width * clip.durationSec) * wave.samplesPerSecond);
        const to = Math.ceil((start + (offset + x + 1) / bounds.width * clip.durationSec) * wave.samplesPerSecond);
        let peak = 0;
        for (let frame = from; frame < to; frame += 1) peak = Math.max(peak, wave.peaks[frame] ?? 0);
        ctx.fillRect(x, (height - Math.max(1, peak * height)) / 2, 1, Math.max(1, peak * height));
      }
    };
    paint();
    const observer = typeof ResizeObserver === "undefined" ? null : new ResizeObserver(paint);
    observer?.observe(strip);
    viewport?.addEventListener("scroll", paint, { passive: true });
    return () => { observer?.disconnect(); viewport?.removeEventListener("scroll", paint); };
  }, [resource, clip.sourceInSec, clip.durationSec]);
  return <div ref={container} className={`video-clip__media video-clip__media--${audio ? "audio" : "video"}`}>
    {audio && resource?.waveform ? <canvas ref={canvas} aria-label="Audio waveform" /> : !audio && resource ? <video ref={video} aria-label="Video thumbnail" src={resource.url} muted playsInline preload="metadata" onLoadedMetadata={(event) => { event.currentTarget.currentTime = clip.sourceInSec ?? 0; }} onError={() => setFailed(true)} /> : null}
    {(!resource || failed) ? <span>{audio ? "♫" : "▣"} {failed ? `${audio ? "Waveform" : "Thumbnail"} unavailable` : audio ? "Audio" : "Video"}</span> : null}
  </div>;
}
