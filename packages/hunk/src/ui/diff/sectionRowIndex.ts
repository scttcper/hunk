import type { DiffFile } from "../../core/changeset/model";
import type { AppTheme } from "../themes";
import { makeSplitCell, makeUnifiedCell } from "./diffRows";
import { expandedContextRow } from "./expandCollapsedRows";
import type { VerticalBounds } from "../lib/diffSpatial";
import {
  createPlannedDiffReviewRow,
  isPlannedCodeReviewRow,
  type PlannedCodeReviewRow,
  type PlannedReviewRow,
} from "./reviewRenderPlan";

export interface DiffSectionRowBounds extends VerticalBounds {
  key: string;
  stableKey: string;
  stableKeys: string[];
  /** Exact collapsed gap that produced this synthesized source row. */
  expandedGapKey?: string;
  /** Selectable semantic note at this row; drafts and decoration-only cards omit it. */
  noteTarget?: { noteId: string; hunkIndex: number };
}

/** Read the source address of an unindexed planned code row. */
export function codeRowAddress({ row }: PlannedCodeReviewRow) {
  return row.type === "split-line"
    ? {
        hunkIndex: row.hunkIndex,
        oldLine: row.left.lineNumber ?? -1,
        newLine: row.right.lineNumber ?? -1,
        context: row.left.kind === "context" && row.right.kind === "context",
      }
    : {
        hunkIndex: row.hunkIndex,
        oldLine: row.cell.oldLineNumber ?? -1,
        newLine: row.cell.newLineNumber ?? -1,
        context: row.cell.kind === "context",
      };
}

/**
 * Index source addresses by measured row ordinal. Keep source numbers as doubles (partial
 * patches need not fit in 32 bits); -1 marks a missing side, not an empty source line.
 */
export class SectionRowIndex {
  private readonly hunks: Uint32Array;
  private readonly oldLines: Float64Array;
  private readonly newLines: Float64Array;
  private readonly contexts: Uint8Array;
  private readonly special = new Map<number, PlannedReviewRow | string>();

  constructor(
    count: number,
    private readonly file: DiffFile,
    private readonly layout: "split" | "unified",
    private readonly theme: AppTheme,
    private readonly tabWidth: number,
  ) {
    this.hunks = new Uint32Array(count);
    this.oldLines = new Float64Array(count).fill(-1);
    this.newLines = new Float64Array(count).fill(-1);
    this.contexts = new Uint8Array(count);
  }

  /** Capture the planner's addresses before releasing the measured cell spans. */
  record(index: number, planned: PlannedReviewRow) {
    if (planned.kind === "inline-note") {
      const annotation = structuredClone(planned.annotation);
      this.special.set(index, { ...planned, annotation, note: { ...planned.note, annotation } });
      return;
    }
    if (planned.kind !== "diff-row" || !isPlannedCodeReviewRow(planned)) {
      this.special.set(index, planned);
      return;
    }
    const address = codeRowAddress(planned);
    this.hunks[index] = address.hunkIndex;
    this.oldLines[index] = address.oldLine;
    this.newLines[index] = address.newLine;
    this.contexts[index] = Number(address.context);
    if (planned.anchorId || planned.noteGuideSide) {
      this.special.set(index, planned);
    } else if (planned.row.isExpansionRow) {
      // Plain measurement produces one sanitized text span (or none for an empty line).
      const cell = planned.row.type === "split-line" ? planned.row.left : planned.row.cell;
      this.special.set(index, cell.spans[0]?.text ?? "");
    }
  }

  /** Read source coordinates without decoding stable keys. */
  address(index: number) {
    return {
      hunkIndex: this.hunks[index]!,
      oldLine: this.oldLines[index]!,
      newLine: this.newLines[index]!,
      context: !!this.contexts[index],
    };
  }

  /** Rebuild just one plain-text row, seeking directly into Pierre's partial or full source. */
  plannedRow(index: number, bounds: DiffSectionRowBounds): PlannedReviewRow {
    const special = this.special.get(index);
    if (special && typeof special !== "string") return special;
    const { file, theme, tabWidth } = this;
    const { hunkIndex, oldLine, newLine, context } = this.address(index);
    const fields = {
      fileId: file.id,
      hunkIndex,
      key: bounds.key,
      stableKey: bounds.stableKey,
      stableAliasKeys: bounds.stableKeys.slice(1),
      anchorId: undefined,
      noteGuideSide: undefined,
    };
    const base = { fileId: file.id, hunkIndex, key: bounds.key.slice("diff-row:".length) };
    if (typeof special === "string") {
      return createPlannedDiffReviewRow(
        expandedContextRow(
          this.layout,
          { ...base, expandedGapKey: bounds.expandedGapKey! },
          oldLine,
          newLine,
          special ? [{ text: special }] : [],
        ),
        fields,
      );
    }

    const hunk = file.metadata.hunks[hunkIndex]!;
    const left = hunk.deletionLineIndex + (oldLine - hunk.deletionStart);
    const right = hunk.additionLineIndex + (newLine - hunk.additionStart);
    const oldMove = context ? undefined : file.lineMoveKinds?.deletionLines[left];
    const newMove = context ? undefined : file.lineMoveKinds?.additionLines[right];
    if (this.layout === "split") {
      return createPlannedDiffReviewRow(
        {
          ...base,
          type: "split-line",
          left: makeSplitCell(
            oldLine < 0 ? "empty" : context ? "context" : "deletion",
            oldLine < 0 ? undefined : oldLine,
            file.metadata.deletionLines[left],
            undefined,
            theme,
            tabWidth,
            oldMove,
          ),
          right: makeSplitCell(
            newLine < 0 ? "empty" : context ? "context" : "addition",
            newLine < 0 ? undefined : newLine,
            file.metadata.additionLines[right],
            undefined,
            theme,
            tabWidth,
            newMove,
          ),
        },
        fields,
      );
    }
    return createPlannedDiffReviewRow(
      {
        ...base,
        type: "unified-line",
        cell: makeUnifiedCell(
          context ? "context" : newLine < 0 ? "deletion" : "addition",
          oldLine < 0 ? undefined : oldLine,
          newLine < 0 ? undefined : newLine,
          newLine < 0 ? file.metadata.deletionLines[left] : file.metadata.additionLines[right],
          undefined,
          theme,
          tabWidth,
          newLine < 0 ? oldMove : newMove,
        ),
      },
      fields,
    );
  }
}
