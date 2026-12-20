import { useState } from "react";
import { useMutation } from "@tanstack/react-query";
import { Bluetooth, HeartPulse, Usb, Zap, type LucideIcon } from "lucide-react";
import { api } from "../../lib/tauri";
import { errorText } from "../../lib/errors";
import { useT, type Translator } from "../../lib/i18n";
import { pedalAddresses } from "../../lib/training";
import type { FoundDevice, SensorRole, TrainingLive } from "../../lib/types";

const ICONS: Record<SensorRole, LucideIcon> = { trainer: Bluetooth, pedals: Zap, strap: HeartPulse };

/** The roles a device may still join the open session in (#430): a strap at
 * any time, pedals before the ride (mid-ride the ride's power would change
 * its source halfway). The trainer is the session's own. */
export function joinable(live: TrainingLive): SensorRole[] {
  const lacks = (role: SensorRole) => !live.links.some((l) => l.role === role);
  const roles: SensorRole[] = [];
  if (live.phase === "pairing" && lacks("pedals")) roles.push("pedals");
  if (live.phase !== "finishing" && lacks("strap")) roles.push("strap");
  return roles;
}

/** Whether `role`'s device may leave the open session now (#430): one that
 * does not work, or is someone else's. The same rule as joining. */
export function removable(live: TrainingLive, role: SensorRole): boolean {
  if (role === "strap") return live.phase !== "finishing";
  return role === "pedals" && live.phase === "pairing";
}

function intro(live: TrainingLive, roles: SensorRole[], t: Translator): string {
  if (live.phase !== "pairing") return t("training.add.introRiding");
  if (roles.length === 2) return t("training.add.introBoth");
  return roles[0] === "strap" ? t("training.add.introStrap") : t("training.add.introPedals");
}

/** A strap or pedals turned on later join the open session, the rest staying
 * connected (#430). Shown while one may still join. */
export function AddSensor({ live }: { live: TrainingLive }) {
  const t = useT();
  const scan = useMutation({ mutationFn: () => api.trainingScan() });
  // What of this search's finds has joined: the session says so only when it next reports.
  const [taken, setTaken] = useState<FoundDevice[]>([]);
  const add = useMutation({
    mutationFn: (d: FoundDevice) =>
      api.trainingAddSensor(d.role, d.role === "pedals" ? pedalAddresses(scan.data?.devices ?? null, d.address) : [d.address]),
    // The device's row takes over. What else was found stays to be added: a strap and pedals found in one search
    // both join from it.
    onSuccess: (_, d) => setTaken((was) => [...was, d]),
  });
  const roles = joinable(live);
  if (roles.length === 0) return null;
  // One device joins on the stick at a time: once one has, the others found on it wait for a new search, which
  // says that the stick is the session's.
  const onStick = taken.some((d) => d.radio === "ant");
  const found = (scan.data?.devices ?? []).filter((d) => roles.includes(d.role) && !taken.some((t) => t.role === d.role) && !(onStick && d.radio === "ant"));
  const stick = scan.data?.stick;
  const error = scan.error ?? add.error;

  return (
    <section className="dash-card flex flex-col gap-3" aria-label={t("training.add.title")}>
      <span className="text-xs uppercase tracking-wide text-faint">{t("training.add.title")}</span>
      <p className="text-sm text-muted">{intro(live, roles, t)}</p>
      {live.phase !== "pairing" && !live.links.some((l) => l.role === "pedals") && (
        <p className="text-xs text-muted">{t("training.add.pedalsBefore")}</p>
      )}
      {found.length > 0 && (
        <ul className="flex flex-col gap-2" aria-label={t("training.add.found")}>
          {found.map((d) => {
            const Icon = ICONS[d.role];
            const Radio = d.radio === "ant" ? Usb : Bluetooth;
            return (
              <li key={d.address} className="flex items-center justify-between gap-3">
                <span className="flex items-start gap-2 min-w-0 text-sm">
                  <Icon size={15} className="mt-0.5 shrink-0 text-muted" aria-hidden />
                  <span className="flex flex-col gap-0.5 min-w-0">
                    <span className="break-words">{d.name ? <span translate="no">{d.name}</span> : t("training.setup.unnamed")}</span>
                    <span className="inline-flex items-center gap-1 text-xs text-muted">
                      <Radio size={12} aria-hidden />
                      {d.radio === "ant" ? t("training.setup.viaAnt") : t("training.setup.viaBle")}
                      {d.other_side && <span>· {t("training.setup.bothPedals")}</span>}
                    </span>
                    {d.lone_side && <span className="text-xs px-2 py-0.5 rounded-field bg-warn-soft">{t("training.setup.lonePedal")}</span>}
                  </span>
                </span>
                <button
                  className="shrink-0 px-2 py-1 rounded-field bg-accent text-accent-ink text-xs font-medium hover:bg-accent-2 disabled:opacity-50"
                  disabled={add.isPending}
                  onClick={() => add.mutate(d)}
                >
                  {t("training.add.add")}
                </button>
              </li>
            );
          })}
        </ul>
      )}
      {/* Not said of a list that was found and has served. */}
      {scan.isSuccess && found.length === 0 && taken.length === 0 && <p className="text-xs text-muted">{t("training.add.nothing")}</p>}
      {(scan.data?.stick_in_session || onStick) && <p className="text-xs text-muted">{t("training.add.stickInSession")}</p>}
      {stick && (
        <p className="text-xs px-3 py-2 rounded-field bg-warn-soft">
          {stick.kind === "in_use" ? t("training.setup.stickInUse") : t("training.setup.stickOther", { detail: stick.detail })}
        </p>
      )}
      <div>
        <button
          className="inline-flex items-center gap-2 px-3 py-1.5 rounded-field border border-border-2 text-sm font-medium hover:bg-card-2 disabled:opacity-50"
          disabled={scan.isPending || add.isPending}
          onClick={() => {
            add.reset();
            setTaken([]);
            scan.mutate();
          }}
        >
          <Bluetooth size={15} aria-hidden />
          {scan.isPending ? t("training.setup.searching") : scan.data ? t("training.setup.searchAgain") : t("training.setup.search")}
        </button>
      </div>
      {error != null && (
        <p className="text-sm text-danger" role="alert">
          {errorText(error)}
        </p>
      )}
    </section>
  );
}
