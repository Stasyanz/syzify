import { useState, useRef, useEffect, useCallback, useMemo } from "react";
import { useParams, useNavigate } from "react-router";
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { save } from "@tauri-apps/plugin-dialog";
import { Download, Pencil, ChevronLeft, ChevronRight, Share2, Trophy, Split } from "lucide-react";
import { api } from "../lib/tauri";
import { invalidateActivityData } from "../lib/activityInvalidation";
import {
  formatDistance,
  formatElevation,
  formatDurationHM,
  formatPaceOrSpeed,
  showsPace,
} from "../lib/format";
import { unitLabel, useUnits } from "../lib/units";
import { formatDateTime, useT } from "../lib/i18n";
import { displayTitle } from "../lib/activityTitle";
import { SportBadge } from "../components/activity/SportBadge";
import { SummaryPanel } from "../components/activity/SummaryPanel";
import { RideCourse, ridesAsCourse } from "../components/activity/RideCourse";
import { RouteMap } from "../components/activity/RouteMap";
import { ChartPanel } from "../components/activity/ChartPanel";
import { SegmentEffortsPanel } from "../components/activity/SegmentEffortsPanel";
import { PowerCurvePanel } from "../components/activity/PowerCurvePanel";
import { DynamicsZonesRow, zonesFiller } from "../components/activity/DynamicsZonesRow";
import { InlineTitle } from "../components/activity/InlineTitle";
import { MultisportLegs } from "../components/activity/MultisportLegs";
import {
  isFocusableLeg,
  legTimeWindow,
  segmentSourceFor,
  sliceTrackpoints,
} from "../components/activity/legFocus";
import { LapsTable } from "../components/activity/LapsTable";
import { EditActivityModal } from "../components/activity/EditActivityModal";
import { FtpMismatchHint } from "../components/activity/FtpMismatchHint";
import { DeviceChip } from "../components/activity/DeviceChip";
import { GearChip, gearChipVisible } from "../components/activity/GearChip";
import { describeDevice } from "../lib/devices";
import { secondsWithoutGps } from "../lib/gpsGaps";
import { PhotoGallery } from "../components/activity/PhotoGallery";
import { ShareModal } from "../components/activity/ShareModal";
import { PluginContributions } from "../components/plugins/PluginContributions";
import { ActionMenu } from "../components/ui/ActionMenu";
import type { Photo } from "../lib/types";
import { useActivityStore } from "../stores/activityStore";
import { useToastStore } from "../stores/toastStore";
import { sportLabel } from "../lib/types";
import { errorText } from "../lib/errors";

/** Strava's smallest privacy-zone radius — hides this much track around the
 * start and finish in the privacy GPX export. */
const PRIVACY_RADIUS_M = 200;

export function ActivityDetailPage() {
  useUnits();
  const t = useT();
  const { id } = useParams<{ id: string }>();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const addToast = useToastStore((s) => s.addToast);
  const setHoveredPointIndex = useActivityStore((s) => s.setHoveredPointIndex);
  const scrollRef = useRef<HTMLDivElement>(null);
  const [exporting, setExporting] = useState(false);
  const [editing, setEditing] = useState(false);
  // Whether the edit modal opens on the FTP field (the mismatch hint).
  const [editFocusFtp, setEditFocusFtp] = useState(false);
  const [sharing, setSharing] = useState<Photo | "pick" | null>(null);
  // FIT-native leg focused in place (leg_number) — windows the map/charts/laps
  // to that leg's time range. Merged legs navigate away instead.
  const [focusedLegNo, setFocusedLegNo] = useState<number | null>(null);
  // Whether the chart grid took the Time in Zones card into its empty last
  // slot (#101) — then the dynamics row below must not show it again.
  const [zonesInCharts, setZonesInCharts] = useState(false);

  // Reset state and scroll when navigating between activities
  useEffect(() => {
    setEditing(false);
    setEditFocusFtp(false);
    setExporting(false);
    setSharing(null);
    setFocusedLegNo(null);
    scrollRef.current?.scrollTo(0, 0);
  }, [id]);

  const { data, isLoading, error } = useQuery({
    queryKey: ["activity", id],
    queryFn: () => api.getActivityDetail(id!),
    enabled: !!id,
  });

  const { data: adjacent } = useQuery({
    queryKey: ["adjacent", id],
    queryFn: () => api.getAdjacentActivities(id!),
    enabled: !!id,
  });

  // A merged leg links back to its container. The full-detail fetch is cheap
  // here — a container owns no track — and is usually already cached from
  // navigating in through the container's Legs card.
  const parentId = data?.activity.parent_id ?? null;
  const { data: parent } = useQuery({
    queryKey: ["activity", parentId],
    queryFn: () => api.getActivityDetail(parentId!),
    enabled: !!parentId,
  });

  const { data: gearItems = [] } = useQuery({
    queryKey: ["gear"],
    queryFn: () => api.listGear(),
    enabled: !!data && !data.is_multisport,
  });

  const { data: recordBadges = [] } = useQuery({
    queryKey: ["recordBadges", id],
    queryFn: () => api.getActivityRecordBadges(id!),
    enabled: !!id,
  });

  const goToPrev = useCallback(() => {
    if (adjacent?.prev_id) navigate(`/activity/${adjacent.prev_id}`);
  }, [adjacent, navigate]);

  const goToNext = useCallback(() => {
    if (adjacent?.next_id) navigate(`/activity/${adjacent.next_id}`);
  }, [adjacent, navigate]);

  useEffect(() => {
    function handleKeyDown(e: KeyboardEvent) {
      // Don't navigate when typing in inputs
      const tag = (e.target as HTMLElement).tagName;
      if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT") return;
      if (e.key === "ArrowLeft") goToPrev();
      if (e.key === "ArrowRight") goToNext();
      if (e.key === "Escape") navigate("/library");
    }
    document.addEventListener("keydown", handleKeyDown);
    return () => document.removeEventListener("keydown", handleKeyDown);
  }, [goToPrev, goToNext]);

  // The focused leg's view of the track. Memoized: an unmemoized slice would
  // be a fresh object every render, and the map/charts key their expensive
  // rebuilds off trackpoints identity.
  const focusedLeg = useMemo(() => {
    const leg = data?.legs.find((l) => l.leg_number === focusedLegNo);
    return leg && isFocusableLeg(leg) ? leg : undefined;
  }, [data, focusedLegNo]);
  const viewTrackpoints = useMemo(() => {
    if (!data) return null;
    const win = focusedLeg ? legTimeWindow(focusedLeg) : null;
    return win ? sliceTrackpoints(data.trackpoints, win[0], win[1]) : data.trackpoints;
  }, [data, focusedLeg]);
  // The summary is the whole activity's, so is its time without GPS.
  const noGpsSeconds = useMemo(() => (data ? secondsWithoutGps(data.trackpoints) : 0), [data]);

  const toggleLegFocus = useCallback(
    (legNumber: number) => {
      setFocusedLegNo((cur) => (cur === legNumber ? null : legNumber));
      // Hover indices refer to the current (sliced) arrays — a stale index
      // from the previous view would pin the map marker to a wrong point.
      setHoveredPointIndex(null);
    },
    [setHoveredPointIndex],
  );

  if (isLoading) {
    return (
      <div className="flex items-center justify-center h-full text-muted">
        {t("activity.loading")}
      </div>
    );
  }

  if (error || !data) {
    return (
      <div className="flex items-center justify-center h-full text-red-500">
        {t("activity.loadFailed")}
      </div>
    );
  }

  const { activity, trackpoints, laps } = data;
  // Its course can be ridden on the trainer (#487).
  const rideable = ridesAsCourse(activity.sport_type, trackpoints);
  // A merged triathlon container: its legs link back to standalone activities
  // and it owns no track. Its map/charts/laps live on the legs' pages.
  const isMergedContainer = data.legs.some((l) => l.source_activity_id);
  const sport = sportLabel(activity.sport_type, t("common.activity"), t);

  // Meta line "Tue, Jun 2, 2026 · 18:05 · Amsterdam" — weekday/date · time · place.
  const start = new Date(activity.start_time);
  const metaParts = [
    formatDateTime(start, { weekday: "short", month: "short", day: "numeric", year: "numeric" }),
    formatDateTime(start, { hour: "numeric", minute: "2-digit" }),
  ];
  if (activity.location_name) metaParts.push(activity.location_name);
  const metaLine = metaParts.join(" · ");
  // Long-form date for the meta tooltip (full weekday/month names).
  const metaTitle = formatDateTime(start, {
    weekday: "long",
    day: "numeric",
    month: "long",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
  });

  // Trophy chips: format each record badge from the activity's own metric.
  const badgeView = (kind: string): { value: string; label: string } => {
    switch (kind) {
      case "distance":
        return { value: formatDistance(activity.distance_m), label: t("dashboard.records.longestDistance") };
      case "elevation":
        return { value: formatElevation(activity.elev_gain_m), label: t("activity.badge.elevation") };
      case "duration":
        return { value: formatDurationHM(activity.duration_s), label: t("dashboard.records.longestDuration") };
      case "pace":
        return {
          value: formatPaceOrSpeed(activity.sport_type, activity.avg_speed_mps),
          label: t(showsPace(activity.sport_type) ? "activity.badge.pace" : "activity.badge.speed"),
        };
      default:
        return { value: "", label: "" };
    }
  };

  /** Asks where, then writes there; a failure is said (#447). */
  async function exportAs(suffix: string, ext: string, write: (dest: string) => Promise<void>) {
    const dest = await save({
      defaultPath: `${activity.start_time.slice(0, 10)}_${activity.sport_type}${suffix}.${ext}`,
      filters: [{ name: ext.toUpperCase(), extensions: [ext] }],
    });
    if (!dest) return;
    setExporting(true);
    try {
      await write(dest);
    } catch (e) {
      addToast("error", errorText(e));
    } finally {
      setExporting(false);
    }
  }

  const handleExportGpx = (privacyRadiusM?: number) =>
    exportAs(privacyRadiusM ? "_private" : "", "gpx", (dest) => api.exportActivityGpx(activity.id, dest, privacyRadiusM));
  // The file the activity came from: a ride recorded here says in it that it
  // was virtual, which a GPX cannot say to Strava.
  const handleExportFit = () => exportAs("", "fit", (dest) => api.exportActivityFit(activity.id, dest));

  async function handleUnmerge() {
    try {
      await api.unmergeTriathlon(activity.id);
      await invalidateActivityData(queryClient);
      navigate("/library");
    } catch (e) {
      addToast("error", errorText(e));
    }
  }

  // The chips row: the badges on the right take the slack only when a chip
  // is in the middle to push against — the gear chip by the same rule it
  // shows itself by (the registry is cached under ["gear"], no second
  // request).
  const hasDevice =
    describeDevice(activity.source_device) != null ||
    gearChipVisible(gearItems, data.gear_id, activity.sport_type, data.is_multisport);

  return (
    <div className="flex flex-col h-full min-h-0">
      {/* Header — fixed top bar with a bottom divider (matches the design).
          With a device chip the title block and the toolbar grow 1:1 so the
          chip sits in the middle; without one the toolbar keeps its content
          width and the title gets everything else. */}
      <div className="flex items-center justify-between gap-3 px-4 py-3 border-b border-border shrink-0">
        {/* flex-1 so the in-place title input gets real width to fill. */}
        <div className="flex items-center gap-2 min-w-0 flex-1">
          <button
            onClick={() => navigate("/library")}
            className="grid place-items-center w-9 h-9 rounded-xl border border-border-2 bg-card text-muted hover:text-ink hover:bg-card-2 hover:border-faint transition-colors shrink-0"
            title={t("activity.header.backTip")}
          >
            <ChevronLeft size={18} />
          </button>
          <SportBadge
            activityId={activity.id}
            sportType={activity.sport_type}
            onChanged={() => {
              queryClient.invalidateQueries({ queryKey: ["activity", id] });
              // A sport change reshapes aggregates everywhere (dashboard,
              // calendar colors, filters) and recomputes record eligibility.
              invalidateActivityData(queryClient);
            }}
          />
          <div className="min-w-0 flex-1">
            <InlineTitle
              title={displayTitle(activity.title, t) ?? sport}
              onSave={async (title) => {
                try {
                  await api.updateActivity(activity.id, { title });
                  queryClient.invalidateQueries({ queryKey: ["activity", id] });
                  queryClient.invalidateQueries({ queryKey: ["activities"] });
                  queryClient.invalidateQueries({ queryKey: ["calendar"] });
                } catch (e) {
                  addToast("error", errorText(e));
                }
              }}
            />
            <div className="flex items-center gap-2 mt-0.5 min-w-0 overflow-hidden">
              <span className="text-sm text-muted truncate" title={metaTitle}>{metaLine}</span>
              {activity.parent_id && (
                <button
                  onClick={() => navigate(`/activity/${activity.parent_id}`)}
                  className="flex items-center gap-1 text-xs bg-accent-soft text-accent-2 px-2 py-0.5 rounded hover:opacity-80 cursor-pointer whitespace-nowrap shrink-0"
                  data-tip={t("activity.header.parentTip")}
                >
                  <Trophy size={11} />
                  {displayTitle(parent?.activity.title ?? null, t) ?? t("activity.header.multisport")}
                </button>
              )}
            </div>
          </div>
        </div>

        <DeviceChip source={activity.source_device} />
        <GearChip
          activityId={activity.id}
          gearId={data.gear_id}
          sport={activity.sport_type}
          locked={data.is_multisport}
          onChanged={() => {
            queryClient.invalidateQueries({ queryKey: ["activity", id] });
            // The Garage's mileage and the library row follow the gear.
            invalidateActivityData(queryClient);
          }}
        />

        <div className={`flex items-center justify-end gap-2.5 ${hasDevice ? "flex-1" : "shrink-0"}`}>
          {recordBadges.length > 0 && (
            <div className="det-badges-inline">
              {recordBadges.map((b) => {
                const { value, label } = badgeView(b.kind);
                return (
                  <div
                    key={b.kind}
                    className="badge-pill"
                    data-tip={t(b.all_time ? "activity.badge.allTime" : "activity.badge.personalBest", { label, sport })}
                  >
                    <Trophy size={13} />
                    <span>{value}</span>
                  </div>
                );
              })}
            </div>
          )}

          <div className="flex items-center gap-1">
            <button
              onClick={goToPrev}
              disabled={!adjacent?.prev_id}
              className="grid place-items-center w-8 h-8 rounded-md text-faint hover:text-ink hover:bg-card-2 transition-colors disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-faint disabled:cursor-not-allowed"
              data-tip={t("activity.header.previousTip")}
              aria-label={t("activity.header.previous")}
            >
              <ChevronLeft size={18} />
            </button>
            <button
              onClick={goToNext}
              disabled={!adjacent?.next_id}
              className="grid place-items-center w-8 h-8 rounded-md text-faint hover:text-ink hover:bg-card-2 transition-colors disabled:opacity-40 disabled:hover:bg-transparent disabled:hover:text-faint disabled:cursor-not-allowed"
              data-tip={t("activity.header.nextTip")}
              aria-label={t("activity.header.next")}
            >
              <ChevronRight size={18} />
            </button>
            <span className="w-px h-[22px] bg-border mx-1" />
            <button
              onClick={() => setEditing(true)}
              className="grid place-items-center w-9 h-9 rounded-xl border border-border-2 bg-card text-muted hover:text-ink hover:bg-card-2 hover:border-faint transition-colors"
              data-tip={t("common.edit")}
              aria-label={t("common.edit")}
            >
              <Pencil size={16} />
            </button>
            <button
              onClick={() => setSharing("pick")}
              className="grid place-items-center w-9 h-9 rounded-xl border border-border-2 bg-card text-muted hover:text-ink hover:bg-card-2 hover:border-faint transition-colors"
              data-tip={t("common.share")}
              aria-label={t("common.share")}
            >
              <Share2 size={16} />
            </button>
            <ActionMenu
              ariaLabel={t("activity.export.title")}
              tip={t("activity.export.title")}
              disabled={exporting}
              className="grid place-items-center w-9 h-9 rounded-xl border border-border-2 bg-card text-muted hover:text-ink hover:bg-card-2 hover:border-faint transition-colors disabled:opacity-50"
              items={[
                {
                  label: t("activity.export.gpx"),
                  hint: t("activity.export.gpxHint"),
                  onSelect: () => handleExportGpx(),
                },
                {
                  label: t("activity.export.gpxPrivate"),
                  hint: t("activity.export.gpxPrivateHint", { distance: `${PRIVACY_RADIUS_M} ${unitLabel("m")}` }),
                  onSelect: () => handleExportGpx(PRIVACY_RADIUS_M),
                },
                ...(data.has_fit
                  ? [{ label: t("activity.export.fit"), hint: t("activity.export.fitHint"), onSelect: handleExportFit }]
                  : []),
              ]}
            >
              <Download size={16} />
            </ActionMenu>
            {/* Unmerge — only on a merged container (legs link back to
                standalone activities). Frees the legs and deletes the
                container, then returns to the library. */}
            {data.legs.some((l) => l.source_activity_id) && (
              <button
                onClick={handleUnmerge}
                className="grid place-items-center w-9 h-9 rounded-xl border border-border-2 bg-card text-muted hover:text-ink hover:bg-card-2 hover:border-faint transition-colors"
                data-tip={t("activity.header.unmerge")}
                aria-label={t("activity.header.unmerge")}
              >
                <Split size={16} />
              </button>
            )}
          </div>
        </div>
      </div>

      {/* Scroll body */}
      <div className="flex-1 overflow-y-auto" ref={scrollRef}>
        <div className="p-6 space-y-6">
          {/* Summary */}
          <SummaryPanel activity={activity} noGpsSeconds={noGpsSeconds} />

          {/* Multisport legs (triathlon breakdown) — absent for single-sport */}
          <MultisportLegs
            legs={data.legs}
            focusedLeg={focusedLegNo}
            onFocusLeg={toggleLegFocus}
          />

          {/* A merged triathlon container carries no track of its own — the
              map, charts and laps live on each leg's page. Show them only for
              activities that actually have trackpoints. */}
          <FtpMismatchHint
            activity={activity}
            recent={data.recent_power}
            onCorrect={() => {
              setEditFocusFtp(true);
              setEditing(true);
            }}
          />

          {!isMergedContainer && (
            <>
              {/* Map/charts/laps window to the focused leg's slice: its sport
                  picks the right pace metric, keys force clean remounts on
                  focus change, and stored laps are dropped in favor of
                  auto-splitting the slice (they span the whole activity). */}
              {/* Map — key forces full remount so Leaflet reinitializes cleanly */}
              <RouteMap
                key={`${id}-${focusedLeg?.leg_number ?? "all"}`}
                trackpoints={viewTrackpoints!}
                sport={focusedLeg?.sport_type ?? activity.sport_type}
                sourceDevice={activity.source_device}
                activityId={activity.id}
                location={
                  activity.start_lat != null && activity.start_lon != null
                    ? [activity.start_lat, activity.start_lon]
                    : null
                }
                locationName={activity.location_name}
                corner={rideable ? <RideCourse activityId={activity.id} /> : undefined}
              />

              {/* Charts — key forces uPlot remount on navigation */}
              <ChartPanel
                key={`chart-${id}-${focusedLeg?.leg_number ?? "all"}`}
                trackpoints={viewTrackpoints!}
                sport={focusedLeg?.sport_type ?? activity.sport_type}
                timeInZones={data.time_in_zones}
                ftpW={activity.threshold_power_w}
                filler={zonesFiller(activity, data.time_in_zones, focusedLeg != null)}
                onFillerPlaced={setZonesInCharts}
                segmentSource={segmentSourceFor(focusedLeg, activity.id, activity.sport_type)}
                summaryAverages={
                  focusedLeg
                    ? // A leg's summary carries HR and speed only; power and
                      // cadence fall back to the leg's own samples.
                      { hr: focusedLeg.avg_hr, speed_mps: focusedLeg.avg_speed_mps }
                    : {
                        hr: activity.avg_hr,
                        power_w: activity.avg_power_w,
                        cadence: activity.avg_cadence,
                        speed_mps: activity.avg_speed_mps,
                      }
                }
              />

              {/* Segment efforts — full-track indices, so not in leg focus
                  (same reason segment saving is disabled there). */}
              {!focusedLeg && (
                <SegmentEffortsPanel
                  activityId={activity.id}
                  sport={activity.sport_type}
                />
              )}

              {/* Mean-max power — stored per full activity, so not in leg
                  focus either. Renders nothing without power data. */}
              {!focusedLeg && <PowerCurvePanel activityId={activity.id} />}

              {/* Cycling Dynamics + Time in Zones (#101). Zones are stored per
                  whole activity, so a focused leg keeps only the dynamics; and
                  when the chart grid had a slot to spare, the zones live there. */}
              <DynamicsZonesRow
                activity={activity}
                timeInZones={data.time_in_zones}
                hideZones={focusedLeg != null || zonesInCharts}
              />

              {/* Laps */}
              <LapsTable
                laps={focusedLeg ? [] : laps}
                trackpoints={viewTrackpoints!}
                sport={focusedLeg?.sport_type ?? activity.sport_type}
              />
            </>
          )}

          {/* Photos */}
          <PhotoGallery activityId={activity.id} onShare={(p) => setSharing(p)} />

          {/* Plugin panels */}
          <PluginContributions
            point="activity.detail.panel"
            context={JSON.stringify({ activity_id: activity.id })}
            className="space-y-4"
          />

          {/* Notes */}
          {activity.notes && (
            <div>
              <h3 className="text-sm font-medium text-muted mb-1">{t("common.notes")}</h3>
              <p className="text-ink whitespace-pre-wrap">{activity.notes}</p>
            </div>
          )}
        </div>
      </div>

      {sharing && (
        <ShareModal
          activity={activity}
          trackpoints={trackpoints}
          initialPhoto={sharing === "pick" ? null : sharing}
          onClose={() => setSharing(null)}
        />
      )}

      {editing && (
        <EditActivityModal
          activity={activity}
          gearId={data.gear_id}
          gearLocked={data.is_multisport}
          focusFtp={editFocusFtp}
          onClose={() => {
            setEditing(false);
            setEditFocusFtp(false);
          }}
          onSaved={() => {
            setEditing(false);
            setEditFocusFtp(false);
            queryClient.invalidateQueries({ queryKey: ["activity", id] });
            // The edit modal can change sport_type → aggregates and badges.
            invalidateActivityData(queryClient);
          }}
          onDeleted={() => {
            invalidateActivityData(queryClient);
            navigate("/library");
          }}
        />
      )}
    </div>
  );
}
