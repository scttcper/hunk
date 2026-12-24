/**
 * Builds the keyboard's vertical review stops from the rows the active presentation measures.
 * Source lines and semantic note cards share visual order; decoration-only annotations never
 * become stops because they carry no stored-note identity.
 */
import type { DiffFile } from "../../core/changeset/model";
import type { DiffSectionGeometry } from "../diff/diffSectionGeometry";
import { contextLineStableKeyTarget, lineStableKeyTarget } from "../diff/reviewRenderPlan";
import {
  appendNavigationSection,
  navigationPosition,
  shareLinePositions,
  type LineCursor,
  type ReviewVerticalStop,
} from "./navigationPositions";

export type { ReviewVerticalStop } from "./navigationPositions";

export const EMPTY_REVIEW_VERTICAL_STOPS: ReviewVerticalStop[] = [];

/** Locate a stop by semantic identity, even after a layout change replaces the wrapper. */
function stopPosition(stops: ReviewVerticalStop[], stop: ReviewVerticalStop) {
  return stop.kind === "line"
    ? navigationPosition(stops, stop.cursor.fileId, stop.cursor.stableKey)
    : navigationPosition(stops, stop.fileId, `note:${stop.noteId}`);
}

interface ReviewNavigation {
  cursors: LineCursor[];
  stops: ReviewVerticalStop[];
}

const sectionNavigation = new WeakMap<DiffSectionGeometry, ReviewNavigation>();

/** Emit both projections in visual order, sharing each cursor with its vertical stop. */
function buildSectionNavigation(
  fileId: string,
  geometry: DiffSectionGeometry,
  includeLines: boolean,
): ReviewNavigation {
  const cached = includeLines && sectionNavigation.get(geometry);
  if (cached) return cached;
  const cursors: LineCursor[] = [];
  const stops: ReviewVerticalStop[] = [];
  const { rowBounds, rowIndex, fileViewRows } = geometry;

  function addLine(
    stableKey: string,
    hunkIndex: number,
    side: "old" | "new",
    line: number,
    expandedGapKey?: string,
  ) {
    const cursor: LineCursor = { fileId, stableKey, hunkIndex, target: { side, line } };
    if (expandedGapKey) cursor.expandedGapKey = expandedGapKey;
    cursors.push(cursor);
    stops.push({ kind: "line", cursor });
  }

  for (let i = 0; i < rowBounds.length; i++) {
    const bounds = rowBounds[i]!;
    const view = fileViewRows?.[i];
    const target =
      view?.kind === "inline-note"
        ? view.note.source !== "draft" && view.note.thread?.noteId
          ? { noteId: view.note.thread.noteId, hunkIndex: view.hunkIndex }
          : undefined
        : bounds.noteTarget;
    if (target) {
      stops.push({ kind: "note", fileId, ...target, stableKey: bounds.stableKey });
      continue;
    }
    if (!includeLines) continue;
    if (rowIndex) {
      const { hunkIndex, oldLine, newLine, context } = rowIndex.address(i);
      // Context aliases address one new-side stop. Paired changes stop on the left first.
      if (!context && oldLine >= 0) addLine(bounds.stableKey, hunkIndex, "old", oldLine);
      if (newLine >= 0)
        addLine(
          !context && oldLine >= 0 ? bounds.stableKeys[1]! : bounds.stableKey,
          hunkIndex,
          "new",
          newLine,
          bounds.expandedGapKey,
        );
      continue;
    }
    // Alternate views expose anchors, not Pierre source coordinates.
    const context = contextLineStableKeyTarget(bounds.stableKey);
    for (const key of bounds.stableKeys) {
      const anchor = context ?? lineStableKeyTarget(key);
      if (anchor) addLine(key, anchor.hunkIndex, anchor.side, anchor.line, bounds.expandedGapKey);
      if (context) break;
    }
  }
  const result = { cursors, stops };
  shareLinePositions(cursors, stops);
  if (includeLines) sectionNavigation.set(geometry, result);
  return result;
}

/** Combine cached file projections without rebuilding unchanged cursor and note objects. */
export function buildReviewNavigation(
  files: DiffFile[],
  sections: DiffSectionGeometry[],
  includeLines: boolean,
): ReviewNavigation {
  const cursors: LineCursor[] = [];
  const stops: ReviewVerticalStop[] = [];
  for (let i = 0; i < files.length; i++) {
    const geometry = sections[i];
    if (!geometry) continue;
    const section = buildSectionNavigation(files[i]!.id, geometry, includeLines);
    if (files.length === 1) return section;
    appendNavigationSection(cursors, files[i]!.id, section.cursors);
    appendNavigationSection(stops, files[i]!.id, section.stops);
  }
  return { cursors, stops };
}

/** Reuse the previous stop list when remeasurement preserved the same visual targets. */
export function reuseEquivalentReviewVerticalStops(
  previous: ReviewVerticalStop[],
  next: ReviewVerticalStop[],
) {
  return previous.length === next.length &&
    next.every((stop, index) => {
      const prior = previous[index]!;
      if (stop === prior) return true;
      return stop.kind === "line"
        ? prior.kind === "line" &&
            stop.cursor.fileId === prior.cursor.fileId &&
            stop.cursor.stableKey === prior.cursor.stableKey
        : prior.kind === "note" && stop.fileId === prior.fileId && stop.noteId === prior.noteId;
    })
    ? previous
    : next;
}

/** Create a stabilizer that compares only newly measured stop lists. */
export function createReviewVerticalStopStabilizer() {
  let measured = EMPTY_REVIEW_VERTICAL_STOPS;
  let stable = EMPTY_REVIEW_VERTICAL_STOPS;
  return (next: ReviewVerticalStop[]) => {
    if (next !== measured) {
      measured = next;
      stable = reuseEquivalentReviewVerticalStops(stable, next);
    }
    return stable;
  };
}

/** Move through mixed review stops, clamping at the first and last rendered target. */
export function findNextReviewVerticalStop(
  stops: ReviewVerticalStop[],
  current: ReviewVerticalStop | null,
  delta: number,
): ReviewVerticalStop | null {
  if (stops.length === 0) return null;
  const currentIndex = current ? stopPosition(stops, current) : -1;
  if (currentIndex < 0) return delta < 0 ? (stops.at(-1) ?? null) : (stops[0] ?? null);
  const nextIndex = Math.min(Math.max(currentIndex + delta, 0), stops.length - 1);
  return stops[nextIndex] ?? null;
}

/** Move only between semantic note stops using the active surface's rendered order. */
export function findNextReviewNoteStop(
  stops: ReviewVerticalStop[],
  current: ReviewVerticalStop | null,
  delta: number,
): Extract<ReviewVerticalStop, { kind: "note" }> | null {
  if (delta === 0) return null;
  const notes = stops.filter(
    (stop): stop is Extract<ReviewVerticalStop, { kind: "note" }> => stop.kind === "note",
  );
  if (notes.length === 0) return null;

  if (current?.kind === "note") {
    const currentIndex = notes.findIndex((note) => note.noteId === current.noteId);
    if (currentIndex >= 0) {
      const nextIndex = Math.min(Math.max(currentIndex + delta, 0), notes.length - 1);
      return nextIndex === currentIndex ? null : (notes[nextIndex] ?? null);
    }
  }

  const currentIndex = current ? stopPosition(stops, current) : -1;
  const candidates = notes.filter((note) => {
    const index = stopPosition(stops, note);
    return delta > 0 ? index > currentIndex : currentIndex < 0 || index < currentIndex;
  });
  const nearest = delta > 0 ? candidates[0] : candidates.at(-1);
  if (!nearest) return null;
  const remaining = Math.abs(delta) - 1;
  const nearestIndex = notes.indexOf(nearest);
  return (
    notes[Math.min(Math.max(nearestIndex + Math.sign(delta) * remaining, 0), notes.length - 1)] ??
    null
  );
}

/** Find the rendered source line directly above one note stop in the same file. */
export function findLineCursorAboveNoteStop(
  stops: ReviewVerticalStop[],
  noteId: string,
): LineCursor | null {
  const noteIndex = stops.findIndex((stop) => stop.kind === "note" && stop.noteId === noteId);
  if (noteIndex < 0) return null;
  const noteStop = stops[noteIndex]!;
  if (noteStop.kind !== "note") return null;
  for (let index = noteIndex - 1; index >= 0; index -= 1) {
    const candidate = stops[index]!;
    if (candidate.kind === "line" && candidate.cursor.fileId === noteStop.fileId) {
      return candidate.cursor;
    }
  }
  return null;
}
