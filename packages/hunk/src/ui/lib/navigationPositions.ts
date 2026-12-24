import type { UserNoteLineTarget } from "../../core/liveComments";

export interface LineCursor {
  fileId: string;
  hunkIndex: number;
  /** The render plan's anchor for this row, shared with reveal and highlight lookups. */
  stableKey: string;
  target: UserNoteLineTarget;
  /** Exact collapsed gap that produced this cursor, when it is a revealed source line. */
  expandedGapKey?: string;
}

export type ReviewVerticalStop =
  | { kind: "line"; cursor: LineCursor }
  | {
      kind: "note";
      fileId: string;
      hunkIndex: number;
      noteId: string;
      stableKey: string;
    };

type NavigationList = (LineCursor | ReviewVerticalStop)[];
type Positions = Map<string, Map<string, number>>;
const positions = new WeakMap<NavigationList, Positions>();
const sections = new WeakMap<
  NavigationList,
  Map<string, { offset: number; list: NavigationList }>
>();

/** Remember the file prefix so a step only indexes the active section, even after reordering. */
export function appendNavigationSection<T extends LineCursor | ReviewVerticalStop>(
  stream: T[],
  fileId: string,
  section: T[],
) {
  if (!section.length) return;
  let files = sections.get(stream);
  if (!files) {
    files = new Map();
    sections.set(stream, files);
  }
  files.set(fileId, { offset: stream.length, list: section });
  for (const entry of section) stream.push(entry);
}

/** Share reverse positions when every cursor and its stop have the same ordinal. */
export function shareLinePositions(cursors: LineCursor[], stops: ReviewVerticalStop[]) {
  if (cursors.length !== stops.length || cursors.length === 0) return;
  const shared: Positions = new Map();
  positions.set(cursors, shared);
  positions.set(stops, shared);
}

/** Index stable anchors under their file without constructing a composite string per line. */
export function navigationPosition(stream: NavigationList, fileId: string, key: string) {
  const prefixes = sections.get(stream);
  const section = prefixes?.get(fileId);
  if (prefixes && !section) return -1;
  const list = section?.list ?? stream;
  let files = positions.get(list);
  if (!files) {
    files = new Map();
    positions.set(list, files);
  }
  if (files.size === 0) {
    for (let i = 0; i < list.length; i++) {
      const entry = list[i]!;
      const anchor = "cursor" in entry ? entry.cursor : entry;
      let indexes = files.get(anchor.fileId);
      if (!indexes) {
        indexes = new Map();
        files.set(anchor.fileId, indexes);
      }
      indexes.set("noteId" in anchor ? `note:${anchor.noteId}` : anchor.stableKey, i);
    }
  }
  const local = files.get(fileId)?.get(key);
  return local === undefined ? -1 : (section?.offset ?? 0) + local;
}
