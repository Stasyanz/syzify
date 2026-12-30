import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Bike, ChevronDown, Gamepad2, HeartPulse, Zap, type LucideIcon } from "lucide-react";
import { api } from "../../lib/tauri";
import { useT } from "../../lib/i18n";
import { errorText } from "../../lib/errors";
import { ROLES } from "../../lib/training";
import type { LinkStatus, PluginDeviceLive, SensorRole, TrainingLive } from "../../lib/types";
import { useToastStore } from "../../stores/toastStore";
import { AddSensor, removable } from "./AddSensor";
import { AntKey } from "./AntKey";
import { DevicePicker } from "./DevicePicker";
import { PluginDevices, pluginDeviceOver, pluginDeviceText, pluginDeviceTrouble, useEarlyDevices } from "./PluginDevices";
import { linkText, roleText } from "./rideText";

const ICONS: Record<SensorRole, LucideIcon> = { trainer: Bike, pedals: Zap, strap: HeartPulse };

type Look = "none" | "searching" | "connected" | "failed";

/** The dot on a device's icon. The words are the button's name and the
 * panel: the color is never alone. */
const DOTS: Record<Look, string | null> = {
  none: null,
  searching: "bg-warn motion-safe:animate-pulse",
  connected: "bg-good",
  failed: "bg-danger",
};

function linkLook(link: LinkStatus | undefined): Look {
  if (!link) return "none";
  return link.state === "lost" ? "searching" : link.state;
}

function pluginLook(d: PluginDeviceLive): Look {
  if (d.status === "ready") return d.plugin_error ? "failed" : "connected";
  return pluginDeviceOver(d) ? "failed" : "searching";
}

/** The panel's distance from the window's bottom, px. */
const PANEL_GAP = 12;

function DeviceIcon({ icon: Icon, look }: { icon: LucideIcon; look: Look }) {
  const dot = DOTS[look];
  return (
    <span className={`relative inline-flex ${look === "none" ? "text-faint" : "text-ink"}`} data-look={look} aria-hidden>
      <Icon size={17} />
      {dot && <span className={`absolute -right-0.5 -bottom-0.5 h-2 w-2 rounded-full border border-card ${dot}`} />}
    </span>
  );
}

/** The devices in the corner of the page: which are linked, at a glance, and
 * under it the panel that searches for them and connects, or, with a session
 * under way, says how each is doing.
 *
 * The panel hangs from the nearest positioned ancestor, the page's header.
 * Closed it is hidden, not gone: a search's finds are still there after it. */
export function DevicesCorner({ live, open, onOpen }: { live: TrainingLive | null; open: boolean; onOpen: (open: boolean) => void }) {
  const t = useT();
  const root = useRef<HTMLDivElement>(null);
  const button = useRef<HTMLButtonElement>(null);
  const panel = useRef<HTMLDivElement>(null);
  // The keys of a ride are not a dialog's, nor a focused button's: during a
  // session the focus stays where it is, or the gears and Space go quiet.
  const idle = live === null;
  const addToast = useToastStore((s) => s.addToast);
  const leave = useMutation({ mutationFn: api.trainingLeave, onError: (e: unknown) => addToast("error", errorText(e)) });
  const remove = useMutation({ mutationFn: (role: SensorRole) => api.trainingRemoveSensor(role), onError: (e: unknown) => addToast("error", errorText(e)) });

  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent) => {
      if (!root.current?.contains(e.target as Node)) onOpen(false);
    };
    const onKey = (e: KeyboardEvent) => {
      if (e.key !== "Escape") return;
      e.stopPropagation();
      onOpen(false);
      if (idle) button.current?.focus();
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey, true);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey, true);
    };
  }, [open, onOpen, idle]);
  useEffect(() => {
    if (open && idle) panel.current?.focus();
  }, [open, idle]);
  // As tall as the window leaves it: what is above the page (a banner) is
  // not known here, so the room is measured.
  const [room, setRoom] = useState<number>();
  useLayoutEffect(() => {
    if (!open) return;
    const fit = () => {
      if (panel.current) setRoom(window.innerHeight - panel.current.getBoundingClientRect().top - PANEL_GAP);
    };
    fit();
    window.addEventListener("resize", fit);
    return () => window.removeEventListener("resize", fit);
  }, [open]);

  const links = live?.links ?? [];
  const early = useEarlyDevices();
  const devices = live?.devices ?? early;
  // Whether the session holds a device (#489): one linked, or lost and searched for again. One that failed for
  // good (the radio off) is held no more, whatever it was before.
  const holds = links.some((l) => l.state === "connected" || l.state === "lost");
  const trainer = links.find((l) => l.role === "trainer");
  // The trainer's name once it is linked; why one is not is in the page.
  const linked = trainer?.state === "connected";
  const first = idle ? early[0] : undefined;
  const name = linked ? trainer.name : first ? `${first.plugin_name} · ${pluginDeviceText(first, t)}` : null;
  const facts = live || devices.length > 0
    ? [...links.map((l) => `${roleText(l.role, t)}: ${linkText(l, t)}`), ...devices.map((d) => `${d.plugin_name}: ${pluginDeviceTrouble(d, t)?.text ?? pluginDeviceText(d, t)}`)]
    : [t("training.corner.none")];

  return (
    <div ref={root}>
      <button
        ref={button}
        type="button"
        className="inline-flex items-center gap-2.5 px-3 py-1.5 rounded-field border border-border-2 bg-card text-sm hover:bg-card-2"
        aria-label={`${t("training.links")}. ${facts.join("; ")}`}
        aria-haspopup="dialog"
        aria-expanded={open}
        onClick={() => onOpen(!open)}
      >
        {ROLES.map((role) => (
          <DeviceIcon key={role} icon={ICONS[role]} look={linkLook(links.find((l) => l.role === role))} />
        ))}
        {devices.map((d) => (
          <DeviceIcon key={d.plugin_id} icon={Gamepad2} look={pluginLook(d)} />
        ))}
        <span className="max-w-48 truncate text-muted" translate={name ? "no" : undefined}>
          {name ?? t(linked ? "training.corner.linked" : "training.corner.none")}
        </span>
        <ChevronDown size={14} className="text-muted" aria-hidden />
      </button>
      <div
        ref={panel}
        role="dialog"
        // Not in a session: macOS gives a click on a button in it to the
        // nearest thing that takes the focus, and that would be the panel.
        tabIndex={idle ? -1 : undefined}
        style={{ maxHeight: room }}
        aria-label={t("training.links")}
        hidden={!open}
        className="absolute right-6 top-full mt-1 w-[34rem] max-w-[calc(100%-3rem)] overflow-y-auto scroll-themed rounded-card outline-none border border-border-2 bg-bg p-3 shadow-xl"
      >
        <div className="flex flex-col gap-3">
          {live ? (
            <>
              <section className="dash-card flex flex-col gap-3">
                {open && (
                  <ul className="flex flex-col gap-2 text-sm">
                    {links.map((link) => (
                      <li key={link.role} data-state={link.state} className="flex items-start gap-2.5">
                        <DeviceIcon icon={ICONS[link.role]} look={linkLook(link)} />
                        <span className="min-w-0 flex-1">
                          <span className="text-muted">{roleText(link.role, t)}</span>{" "}
                          {link.name && <span translate="no">{link.name} </span>}
                          <span className={link.state === "failed" ? "text-danger" : "text-muted"}>{linkText(link, t)}</span>
                        </span>
                        {/* One that does not work, or someone else's: another may join then. */}
                        {removable(live, link.role) && (
                          <button
                            className="shrink-0 px-2 py-0.5 rounded-field border border-border-2 text-xs hover:bg-card-2 disabled:opacity-50"
                            aria-label={`${t("training.remove")}: ${roleText(link.role, t)}`}
                            disabled={remove.isPending}
                            onClick={() => remove.mutate(link.role)}
                          >
                            {t("training.remove")}
                          </button>
                        )}
                      </li>
                    ))}
                  </ul>
                )}
                {live.profile && (
                  <span className="text-xs text-faint">
                    {t("training.profile")} <span translate="no">{live.profile}</span>
                  </span>
                )}
                {/* A ride under way is finished or discarded, not left. */}
                {live.phase === "pairing" && (
                  <div>
                    <button
                      className="px-3 py-1.5 rounded-field border border-border-2 text-sm font-medium hover:bg-card-2 disabled:opacity-50"
                      disabled={leave.isPending}
                      onClick={() => leave.mutate()}
                    >
                      {/* Nothing linked, searched for or failed: there is a search to call off, and no device
                          to leave. */}
                      {t(holds ? "training.disconnect" : "common.cancel")}
                    </button>
                  </div>
                )}
              </section>
              <AddSensor live={live} />
              {live.phase !== "finishing" && <PluginDevices devices={devices} />}
            </>
          ) : (
            <>
              <DevicePicker />
              <PluginDevices devices={[]} ahead />
              <AntKey />
            </>
          )}
        </div>
      </div>
    </div>
  );
}
