import { useEffect } from "react";
import { useNavigate } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import { invalidateActivityData } from "../../lib/activityInvalidation";
import { useT } from "../../lib/i18n";
import { useToastStore } from "../../stores/toastStore";
import type { TrainingFinish } from "../../lib/types";

/** Whether the training page is on screen: a ride saved while the user
 * went elsewhere does not pull them back. */
let pageShown = false;

/** Marks the training page as on screen while it is mounted. */
export function useTrainingPageShown(): void {
  useEffect(() => {
    pageShown = true;
    return () => {
      pageShown = false;
    };
  }, []);
}

/** How long the toast of a ride saved stays, ms: time to reach its link. */
const SAVED_FOR = 8000;

/** What follows a finished ride; an empty or duplicate one is said in a
 * toast. `open`: the new activity opens, if the user is still on the
 * training page (a ride left behind, finished there). Else the rider stays
 * where the devices are, still connected for the next ride (#429), and the
 * toast links to it. */
export function useFinished(open: boolean): (finished: TrainingFinish) => void {
  const navigate = useNavigate();
  const qc = useQueryClient();
  const t = useT();
  const addToast = useToastStore((s) => s.addToast);
  return (finished) => {
    void invalidateActivityData(qc);
    void qc.invalidateQueries({ queryKey: ["trainingPending"] });
    if (finished.kind === "empty") addToast("info", t("training.finished.empty"));
    const to = finished.activity_id ? `/activity/${finished.activity_id}` : null;
    const duplicate = finished.kind === "duplicate" ? t("training.finished.duplicate") : null;
    // A duplicate is the ride already in the library: said once, with it.
    if (open || !to) {
      if (duplicate) addToast("info", duplicate);
      if (open && to && pageShown) navigate(to);
      return;
    }
    const link = { label: t("training.finished.open"), to };
    if (duplicate) addToast("info", duplicate, SAVED_FOR, false, link);
    else addToast("success", t("training.finished.saved"), SAVED_FOR, false, link);
  };
}
