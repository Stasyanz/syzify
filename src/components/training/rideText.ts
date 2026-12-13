import type { Translator } from "../../lib/i18n";
import type { LinkStatus, SimLive } from "../../lib/types";

/** What the ride panel and the full-screen view (#408) both say of the ride. */

export function roleText(role: LinkStatus["role"], t: Translator): string {
  return { trainer: t("training.role.trainer"), pedals: t("training.role.pedals"), strap: t("training.role.strap") }[role];
}

export function linkText(link: LinkStatus, t: Translator): string {
  switch (link.state) {
    case "searching":
      return t("training.link.searching");
    case "connected":
      return t("training.link.connected");
    case "lost":
      return t("training.link.lost");
    case "failed":
      switch (link.problem) {
        case "permission_denied":
          return t("training.problem.permissionDenied");
        case "radio_off":
          return t("training.problem.radioOff");
        case "adapter_gone":
          return t("training.problem.adapterGone");
        case "stick_gone":
          return t("training.problem.stickGone");
        case "stick_busy":
          return t("training.problem.stickBusy");
        default:
          return t("training.problem.other", { detail: link.detail ?? "" });
      }
  }
}

/** What the trainer does with the route, when there is something to say. */
export function simStateText(sim: SimLive, t: Translator): string | null {
  switch (sim.state) {
    case "waiting":
      return t("training.sim.waiting");
    case "finished":
      return t("training.sim.finished");
    case "unsupported":
      return t("training.sim.unsupported");
    default:
      return null;
  }
}
