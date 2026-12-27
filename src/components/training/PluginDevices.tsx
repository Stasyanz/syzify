import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Battery, Bluetooth } from "lucide-react";
import { api } from "../../lib/tauri";
import { errorText } from "../../lib/errors";
import { useT, type Translator } from "../../lib/i18n";
import type { DeviceProblem, FoundPluginDevice, PluginDeviceLive, PluginInfo } from "../../lib/types";

/** Whether a plugin is an enabled device plugin (it talks to a Bluetooth
 * device during a ride). */
export function isDevicePlugin(p: PluginInfo): boolean {
  return p.enabled && p.permissions.some((perm) => perm.trim().startsWith("ble:service="));
}

function problemText(problem: DeviceProblem, t: Translator): string {
  switch (problem) {
    case "stopped_responding":
      return t("training.devices.problem.stoppedResponding");
    case "not_loaded":
      return t("training.devices.problem.notLoaded");
    case "malformed":
      return t("training.devices.problem.malformed");
    case "bluetooth_unavailable":
      return t("training.devices.problem.bluetoothUnavailable");
    case "subscribe_failing":
      return t("training.devices.problem.subscribeFailing");
    case "link_gone":
      return t("training.devices.problem.linkGone");
    case "other":
      return t("training.devices.problem.other");
  }
}

/** A device past its life: stopped, refused or failed. Its plugin may take
 * another, which replaces it. */
export function pluginDeviceOver(d: PluginDeviceLive): boolean {
  return d.status === "stopped" || d.status === "refused" || d.status === "failed";
}

export function pluginDeviceText(d: PluginDeviceLive, t: Translator): string {
  switch (d.status) {
    case "searching":
      return t("training.devices.searching");
    case "connecting":
      return t("training.devices.connecting");
    case "ready":
      return t("training.devices.ready");
    case "refused":
      return t("training.devices.refused");
    case "failed":
      return t("training.devices.failed", { why: problemText(d.problem ?? "other", t) });
    case "stopped":
      return d.problem ? t("training.devices.stopped", { why: problemText(d.problem, t) }) : t("training.devices.stoppedPlain");
  }
}

/** What the rider must know of a device that is not simply working, in words;
 * null for one that is. `own`: the plugin's words, not the app's. */
export function pluginDeviceTrouble(d: PluginDeviceLive, t: Translator): { text: string; own: boolean } | null {
  if (d.status !== "ready") return { text: pluginDeviceText(d, t), own: false };
  if (d.plugin_error && d.label) return { text: d.label, own: true };
  return d.not_shifting ? { text: t("training.devices.notShifting"), own: false } : null;
}

const CHOSEN = ["trainingChosenPluginDevices"];

/** The device plugins' devices in the ride (#385): a card each, and a search
 * for one more. Shown only with a device plugin turned on, or a device in
 * the ride. `ahead` is the block before a ride: its cards are the devices
 * chosen for the plugins, which join the ride as it pairs. */
export function PluginDevices({ devices, ahead = false }: { devices: PluginDeviceLive[]; ahead?: boolean }) {
  const t = useT();
  const qc = useQueryClient();
  const { data: plugins = [] } = useQuery({ queryKey: ["plugins"], queryFn: () => api.getPlugins() });
  const { data: chosen = [], error: unread } = useQuery({ queryKey: CHOSEN, queryFn: () => api.trainingChosenPluginDevices(), enabled: ahead });
  const scan = useMutation({ mutationFn: () => api.trainingScanPluginDevices() });
  const again = () => qc.invalidateQueries({ queryKey: CHOSEN });
  const add = useMutation({
    // With the name it was found by: the card of what is chosen says which device it is.
    mutationFn: (d: FoundPluginDevice) => api.trainingAddPluginDevice(d.plugin_id, d.address, d.name),
    // The found list has served: the card takes over.
    onSuccess: () => {
      scan.reset();
      return again();
    },
  });
  const forget = useMutation({ mutationFn: (id: string) => api.trainingForgetPluginDevice(id), onSuccess: again });
  const waiting = ahead ? chosen : [];
  if (devices.length === 0 && waiting.length === 0 && !plugins.some(isDevicePlugin)) return null;
  // The last thing done says its error: each start clears the others'. With
  // none of them, that what is chosen could not be read (before a ride):
  // an empty block would say nothing is.
  const error = scan.error ?? add.error ?? forget.error ?? (ahead ? unread : null);
  const quiet = (keep: { reset: () => void }) => [scan, add, forget].forEach((m) => m !== keep && m.error != null && m.reset());
  // One device per plugin: a plugin whose device is alive is not offered
  // another; one whose device is over may take another, which replaces it.
  // Before a ride a plugin may be given another device than the one chosen:
  // only the chosen one itself is not offered again.
  const all = scan.data ?? [];
  /** A chosen device the last search saw: it is there, to join the ride. */
  const seen = (c: { plugin_id: string; address: string }) => all.some((f) => f.plugin_id === c.plugin_id && f.address === c.address);
  const found = all.filter((f) => !devices.some((d) => d.plugin_id === f.plugin_id && !pluginDeviceOver(d)) && !waiting.some((c) => c.plugin_id === f.plugin_id && c.address === f.address));
  // Named by its plugin: with two cards, two buttons read alike say nothing.
  const forgetButton = (pluginId: string, name: string) => (
    <button
      className="px-2 py-1 rounded-field border border-border-2 text-xs hover:bg-card-2 disabled:opacity-50"
      aria-label={`${t("training.devices.forget")}: ${name}`}
      disabled={forget.isPending}
      onClick={() => {
        quiet(forget);
        forget.mutate(pluginId);
      }}
    >
      {t("training.devices.forget")}
    </button>
  );

  return (
    <section className="dash-card flex flex-col gap-3" aria-label={t("training.devices.title")}>
      <span className="text-xs text-faint">{t("training.devices.title")}</span>
      {devices.map((d) => (
        <div key={d.plugin_id} className="flex items-start justify-between gap-3" data-status={d.status}>
          <div className="flex flex-col gap-0.5 min-w-0">
            <span className="text-sm font-medium flex items-center gap-1.5">
              <Bluetooth size={14} className="text-muted shrink-0" aria-hidden />
              <span translate="no">{d.plugin_name}</span>
            </span>
            <span className={`text-xs ${pluginDeviceOver(d) ? "text-danger" : "text-muted"}`}>
              {pluginDeviceText(d, t)}
            </span>
            {d.label && (
              <span translate="no" className={`text-xs ${d.plugin_error ? "text-danger" : "text-muted"}`}>
                {d.label}
              </span>
            )}
            {d.not_shifting && <span className="text-xs text-muted">{t("training.devices.notShifting")}</span>}
          </div>
          <div className="flex items-center gap-3 shrink-0">
            {d.battery_pct != null && (
              <span className="text-xs text-muted flex items-center gap-1">
                <Battery size={14} aria-hidden />
                <span aria-hidden>{d.battery_pct}%</span>
                <span className="sr-only">{t("training.devices.battery", { pct: d.battery_pct })}</span>
              </span>
            )}
            {forgetButton(d.plugin_id, d.plugin_name)}
          </div>
        </div>
      ))}
      {waiting.map((c) => (
        <div key={c.plugin_id} className="flex items-start justify-between gap-3" data-status="chosen">
          <div className="flex flex-col gap-0.5 min-w-0">
            <span className="text-sm font-medium flex items-center gap-1.5">
              <Bluetooth size={14} className="text-muted shrink-0" aria-hidden />
              <span translate="no">{c.plugin_name}</span>
              {/* Which of the plugin's devices: the name it was found by, where it had one. */}
              {c.name != null && (
                <bdi className="font-normal text-muted truncate" translate="no" data-testid="chosen-name">
                  {c.name}
                </bdi>
              )}
            </span>
            <span className="text-xs text-muted">{t(seen(c) ? "training.devices.chosenSeen" : "training.devices.chosen")}</span>
          </div>
          <div className="shrink-0">{forgetButton(c.plugin_id, c.plugin_name)}</div>
        </div>
      ))}
      {found.length > 0 && (
        <ul className="flex flex-col gap-2" aria-label={t("training.devices.found")}>
          {found.map((f) => (
            <li key={`${f.plugin_id} ${f.address}`} className="flex items-center justify-between gap-3">
              <span className="text-sm min-w-0">
                <span translate="no">{f.name ?? t("training.devices.unnamed")}</span>{" "}
                <span className="text-xs text-faint" translate="no">
                  {f.plugin_name}
                </span>
              </span>
              <button
                className="px-2 py-1 rounded-field bg-accent text-white text-xs font-medium disabled:opacity-50"
                disabled={add.isPending}
                onClick={() => {
                  quiet(add);
                  add.mutate(f);
                }}
              >
                {t("training.devices.use")}
              </button>
            </li>
          ))}
        </ul>
      )}
      {/* Not said of a search that saw the chosen device and no other: its card says it is near. */}
      {scan.isSuccess && found.length === 0 && !waiting.some(seen) && <p className="text-xs text-muted">{t("training.devices.noneFound")}</p>}
      <div>
        <button
          className="px-3 py-1.5 rounded-field border border-border-2 text-sm font-medium hover:bg-card-2 disabled:opacity-50"
          disabled={scan.isPending}
          onClick={() => {
            quiet(scan);
            scan.mutate();
          }}
        >
          {scan.isPending ? t("training.devices.scanning") : t("training.devices.scan")}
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
