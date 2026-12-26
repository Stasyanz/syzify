import { useEffect, useRef, useState, type MouseEvent } from "react";
import { ChevronLeft, ChevronRight, type LucideIcon } from "lucide-react";
import { useT } from "../../lib/i18n";

/** One thing of the view the rider sets: what it is now, in words, and what
 * it can be. */
export interface ViewSetting {
  id: string;
  icon: LucideIcon;
  label: string;
  options: { id: string; label: string; on: boolean }[];
  set: (option: string) => void;
}

/** An open setting closes by itself after this long untouched, ms: it stands
 * over the road. */
const CLOSE_MS = 8000;

/** The bar's letter size, which all of it is measured in: by the width of
 * the picture it stands on, so that it is as easy to hit and to read full
 * screen as in the page, and never smaller than the page's own letters. */
const SIZE = "text-[length:clamp(1rem,1.4cqw,1.875rem)]";

const ROUND = "flex h-[2.5em] w-[2.5em] items-center justify-center rounded-full border border-white/25 bg-black/55 text-white hover:bg-black/75";
const ARROW = "flex h-[2.5em] w-[1.6em] items-center justify-center text-white/80 hover:text-white";
const PILL = "rounded-full border border-white/25 bg-black/55 px-[0.85em] py-[0.3em] text-[0.9em] text-white hover:bg-black/75 whitespace-nowrap";
const ICON = "h-[1.25em] w-[1.25em]";

/** A click leaves the focus where it was: Space is the ride's pause. */
const keepFocus = (e: MouseEvent) => e.preventDefault();

/** The view's settings at the foot of the ride's picture (#551): a row of
 * round buttons between two arrows, one a setting; the one opened shows its
 * choices over itself, until a press beside the bar, Esc or some seconds
 * untouched. A group and not a toolbar: a toolbar's arrows go from button to
 * button, and the arrows here shift the gears. The arrows open the one before and the one after. And
 * the switch to the next view, where there is one. Nothing with neither. */
export function ViewBar({ settings, next, lifted = false }: { settings: ViewSetting[]; next?: { label: string; go: () => void }; /** Clear of a map's credits under it. */ lifted?: boolean }) {
  const t = useT();
  const [open, setOpen] = useState<string | null>(null);
  // A new object at every touch: the time is counted from the last one.
  const [touched, setTouched] = useState({});
  const shown = settings.some((s) => s.id === open) ? open : null;
  // A setting the view has no more is open no more: it does not come back open with the view.
  useEffect(() => {
    if (shown === null) setOpen(null);
  }, [shown]);
  useEffect(() => {
    if (shown === null) return;
    const id = setTimeout(() => setOpen(null), CLOSE_MS);
    return () => clearTimeout(id);
  }, [shown, touched]);
  const bar = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (shown === null) return;
    // A press anywhere but on the bar closes what is open, and Esc does: that
    // Esc is the bar's, and the full screen stays (it looks whether the key
    // was taken). Heard on the way down: a map keeps its presses to itself.
    const onDown = (e: PointerEvent) => {
      if (!bar.current?.contains(e.target as Node)) setOpen(null);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.preventDefault();
      setOpen(null);
    };
    window.addEventListener("pointerdown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("pointerdown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [shown]);
  if (settings.length === 0 && !next) return null;
  const step = (by: number) => {
    const at = settings.findIndex((s) => s.id === shown);
    const from = at < 0 && by < 0 ? 0 : at;
    setOpen(settings[(from + by + settings.length) % settings.length].id);
    setTouched({});
  };
  return (
    // As wide as the picture, to measure it: the clicks beside the bar go through to the picture.
    <div className={`@container pointer-events-none absolute inset-x-0 z-[1001] flex justify-center ${lifted ? "bottom-10" : "bottom-2"}`}>
      <div ref={bar} className={`pointer-events-auto flex items-end gap-[0.5em] ${SIZE}`} role="group" aria-label={t("training.view.settings")}>
        {next && (
          <button type="button" className={`${PILL} h-[2.78em]`} onMouseDown={keepFocus} onClick={next.go}>
            {next.label}
          </button>
        )}
        {settings.length > 0 && (
          <>
            <button type="button" className={ARROW} aria-label={t("training.view.previous")} onMouseDown={keepFocus} onClick={() => step(-1)}>
              <ChevronLeft className={ICON} aria-hidden="true" />
            </button>
            {settings.map((s) => {
              const Icon = s.icon;
              const isOpen = s.id === shown;
              return (
                <div key={s.id} className="relative flex flex-col items-center">
                  {isOpen && (
                    <ul className="absolute bottom-full m-0 mb-[0.5em] flex list-none flex-col items-center gap-[0.25em] p-0" aria-label={s.label}>
                      {s.options.map((o) => (
                        <li key={o.id}>
                          <button
                            type="button"
                            className={`${PILL} ${o.on ? "border-white bg-white/25" : ""}`}
                            aria-pressed={o.on}
                            onMouseDown={keepFocus}
                            onClick={() => {
                              s.set(o.id);
                              setTouched({});
                            }}
                          >
                            {o.label}
                          </button>
                        </li>
                      ))}
                    </ul>
                  )}
                  <button
                    type="button"
                    className={`${ROUND} ${isOpen ? "border-white" : ""}`}
                    aria-label={s.label}
                    aria-expanded={isOpen}
                    // Not over its own choices.
                    data-tip={isOpen ? undefined : s.label}
                    onMouseDown={keepFocus}
                    onClick={() => {
                      setOpen(isOpen ? null : s.id);
                      setTouched({});
                    }}
                  >
                    <Icon className={ICON} aria-hidden="true" />
                  </button>
                </div>
              );
            })}
            <button type="button" className={ARROW} aria-label={t("training.view.next")} onMouseDown={keepFocus} onClick={() => step(1)}>
              <ChevronRight className={ICON} aria-hidden="true" />
            </button>
          </>
        )}
      </div>
    </div>
  );
}
