import { useId } from "react";
import { Bike } from "lucide-react";
import { useNavigate } from "react-router";
import { useTrainingLive } from "../../hooks/useTrainingLive";
import { kindSports } from "../../lib/gear";
import { useT } from "../../lib/i18n";
import { routeBeforeRide, trainingSupported } from "../../lib/training";
import type { TrackPointColumns } from "../../lib/types";
import { useSimCourseStore } from "../../stores/simCourseStore";

/** Whether an activity's route can be ridden on the trainer from its page
 * (#487): a ride of any kind, indoors and virtual among them, with a track.
 * The sports are the ones the route list of the trainer's screen offers
 * (the backend's `SportType::family("ride")`). Wider than that list in one
 * thing: a ride that is a leg of a multisport event is not listed there,
 * and can be ridden from its own page. */
export function ridesAsCourse(sport: string, trackpoints: TrackPointColumns): boolean {
  return (kindSports("bike") as string[]).includes(sport) && trackpoints.lat.some((lat, i) => lat != null && trackpoints.lon[i] != null);
}

/** On the map, as the map's own buttons, with words. */
const LOOK = "flex items-center gap-1.5 bg-card rounded-md shadow-md px-2.5 py-1.5 text-sm font-medium text-ink hover:bg-card-2 border border-border-2";
/** It cannot be pressed now. Not `disabled`: it is still found with Tab,
 * and what it is described by says why. */
const HELD = "opacity-40 cursor-not-allowed";

/** From an activity's page to the trainer's screen, the activity's route
 * picked there (#487): a button for the corner of the page's map. Nothing
 * where a trainer cannot be ridden. */
export function RideCourse({ activityId }: { activityId: string }) {
  // Asked here, so that elsewhere the session is not listened to for a button that is not there.
  return trainingSupported() ? <Way activityId={activityId} /> : null;
}

/** The button. While a ride is going on, or ERG or a workout drives the
 * trainer, the trainer's screen offers no route: the button is there and
 * cannot be pressed, and says why (a tip for the eye, a description for a
 * screen reader). */
function Way({ activityId }: { activityId: string }) {
  const t = useT();
  const navigate = useNavigate();
  const live = useTrainingLive();
  const ask = useSimCourseStore((s) => s.ask);
  const whyId = useId();
  // Not known yet is no session: the trainer's screen asks again, and takes the route only before a ride.
  const why = live == null || routeBeforeRide(live) ? null : t(live.phase === "pairing" ? "activity.rideCourse.driven" : "activity.rideCourse.riding");
  return (
    <button
      type="button"
      // The tip opens leftwards: the button is by the map's right edge, and a centred tip would be cut.
      className={`tip-left ${LOOK} ${why ? HELD : ""}`}
      aria-label={t("activity.rideCourse")}
      aria-disabled={why != null}
      aria-describedby={why ? whyId : undefined}
      data-tip={why ?? undefined}
      onClick={() => {
        if (why) return;
        ask({ kind: "activity", id: activityId });
        navigate("/training");
      }}
    >
      <Bike size={16} />
      <span>{t("activity.rideCourse.short")}</span>
      {why && (
        <span id={whyId} className="sr-only">
          {why}
        </span>
      )}
    </button>
  );
}
