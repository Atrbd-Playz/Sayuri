import { useEffect, useRef } from "react";
import { useReducedMotion } from "framer-motion";

/**
 * Sayu's voice, drawn as four bars.
 *
 * ## It is a measurement, not a decoration
 *
 * The level comes from `subscribeAudioLevel` — the same RMS tap the avatar
 * uses — and the bars are written straight to `transform` in a frame loop. Two
 * consequences, and both are the point:
 *
 * - **No React render per frame.** An RMS updates about sixty times a second, so
 *   routing it through state would re-render the island sixty times a second to
 *   move four pixels.
 * - **Silence looks silent.** A CSS loop that moves forever says "she is making
 *   sound" whether or not a track is attached. When nothing is driving the
 *   meter the bars settle to their resting height and stay there.
 *
 * The caller only mounts this while she is *speaking*, because that is the only
 * audio the app actually measures. A bar graph for the user's own microphone
 * would be invented data.
 */
export type IslandWaveformProps = {
  /** `voice.subscribeAudioLevel`. Stable by identity, so it is a safe dependency. */
  subscribe: (onLevel: (level: number) => void) => () => void;
  active: boolean;
  className?: string;
};

const BAR_SHAPE = [0.72, 1, 0.82, 0.58];

export function IslandWaveform({ subscribe, active, className }: IslandWaveformProps) {
  const bars = useRef<Array<HTMLSpanElement | null>>([]);
  const level = useRef(0);
  const reduceMotion = useReducedMotion();

  useEffect(() => {
    if (!active) {
      level.current = 0;
      for (const bar of bars.current) {
        if (bar) bar.style.transform = "scaleY(0.28)";
      }
      return;
    }

    const unsubscribe = subscribe((next) => {
      level.current = next;
    });

    if (reduceMotion) {
      // A still meter that is proportional to the loudness at this instant is
      // honest; a moving one is the thing the preference asked us not to draw.
      for (const bar of bars.current) {
        if (bar) bar.style.transform = `scaleY(${0.28 + Math.min(1, level.current) * 0.62})`;
      }
      return unsubscribe;
    }

    let frame = 0;
    let smooth = 0;
    const tick = (time: number) => {
      smooth += (level.current - smooth) * 0.22;
      const amplitude = Math.min(1, smooth * 1.6);
      bars.current.forEach((bar, index) => {
        if (!bar) return;
        // A slow drift on top of the level, so a held vowel still has motion
        // without the bars ever standing in for a signal that is not there.
        const drift = 0.06 + 0.06 * Math.sin(time / 240 + index * 1.1);
        const scale = 0.22 + amplitude * BAR_SHAPE[index] + amplitude * drift;
        bar.style.transform = `scaleY(${Math.min(1, scale).toFixed(3)})`;
      });
      frame = window.requestAnimationFrame(tick);
    };
    frame = window.requestAnimationFrame(tick);

    return () => {
      unsubscribe();
      window.cancelAnimationFrame(frame);
    };
  }, [active, subscribe, reduceMotion]);

  return (
    <span className={"island-wave" + (className ? ` ${className}` : "")} data-active={active} aria-hidden="true">
      {BAR_SHAPE.map((shape, index) => (
        <span
          key={index}
          ref={(node) => {
            bars.current[index] = node;
          }}
          className="island-wave__bar"
          style={{ height: `${Math.round(18 * shape + 6)}px` }}
        />
      ))}
    </span>
  );
}
