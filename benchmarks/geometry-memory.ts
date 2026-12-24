// Track retained memory for the all-files geometry cache used by review scrolling/navigation.
import { heapStats } from "bun:jsc";
import { performance } from "node:perf_hooks";
import { measureDiffSectionGeometry } from "../packages/hunk/src/ui/diff/diffSectionGeometry";
import { resolveTheme } from "../packages/hunk/src/ui/themes";
import {
  buildReviewNavigation,
  findNextReviewVerticalStop,
} from "../packages/hunk/src/ui/lib/reviewVerticalStops";
import { renderCopySelectionText } from "../packages/hunk/src/ui/components/panes/copySelection";
import { buildFileSectionLayouts } from "../packages/hunk/src/ui/lib/fileSectionLayout";
import {
  createGiantSingleDiffFile,
  createLargeSplitStreamBootstrap,
  DEFAULT_FILE_COUNT,
  DEFAULT_LINES_PER_FILE,
  GIANT_SINGLE_FILE_LINES,
} from "./large-stream-fixture";

type MemorySample = {
  rssBytes: number;
  externalBytes: number;
  jscHeapSizeBytes: number;
  jscExtraMemorySizeBytes: number;
  jscObjectCount: number;
};

type CliOptions = {
  fileCount: number;
  linesPerFile: number;
  width: number;
  gc: boolean;
};

const defaultOptions: CliOptions = {
  fileCount: DEFAULT_FILE_COUNT,
  linesPerFile: DEFAULT_LINES_PER_FILE,
  width: 240,
  gc: true,
};

function parseNumberOption(name: string, value: string | undefined) {
  if (value === undefined) {
    throw new Error(`Missing value for ${name}.`);
  }

  const parsed = Number(value);
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error(`Expected ${name} to be a non-negative number.`);
  }

  return parsed;
}

/** Parse benchmark-only flags without pulling a CLI dependency into local diagnostics. */
function parseArgs(argv: string[]): CliOptions {
  const options = { ...defaultOptions };

  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index]!;
    if (arg === "--help" || arg === "-h") {
      console.log(
        `Usage: bun run benchmarks/geometry-memory.ts [options]\n\nOptions:\n  --file-count <n>      Synthetic review files (default ${defaultOptions.fileCount})\n  --lines-per-file <n>  Source lines per synthetic file (default ${defaultOptions.linesPerFile})\n  --width <n>           Geometry measurement width (default ${defaultOptions.width})\n  --no-gc               Do not force Bun.gc before memory samples\n`,
      );
      process.exit(0);
    }

    const next = () => argv[++index];
    switch (arg) {
      case "--file-count":
        options.fileCount = parseNumberOption(arg, next());
        break;
      case "--lines-per-file":
        options.linesPerFile = parseNumberOption(arg, next());
        break;
      case "--width":
        options.width = parseNumberOption(arg, next());
        break;
      case "--no-gc":
        options.gc = false;
        break;
      default:
        throw new Error(`Unknown option: ${arg}`);
    }
  }

  options.fileCount = Math.max(1, Math.trunc(options.fileCount));
  options.linesPerFile = Math.max(1, Math.trunc(options.linesPerFile));
  options.width = Math.max(40, Math.trunc(options.width));
  return options;
}

function maybeGc(enabled: boolean) {
  if (enabled) {
    Bun.gc(true);
  }
}

function sampleMemory(options: CliOptions): MemorySample {
  maybeGc(options.gc);
  const jscHeap = heapStats();
  return {
    rssBytes: process.memoryUsage.rss(),
    externalBytes: process.memoryUsage().external,
    jscHeapSizeBytes: jscHeap.heapSize,
    jscExtraMemorySizeBytes: jscHeap.extraMemorySize,
    jscObjectCount: jscHeap.objectCount,
  };
}

function printMemory(prefix: string, sample: MemorySample) {
  console.log(`METRIC ${prefix}_external_bytes=${sample.externalBytes}`);
  console.log(`METRIC ${prefix}_rss_bytes=${sample.rssBytes}`);
  console.log(`METRIC ${prefix}_jsc_heap_size_bytes=${sample.jscHeapSizeBytes}`);
  console.log(`METRIC ${prefix}_jsc_extra_memory_size_bytes=${sample.jscExtraMemorySizeBytes}`);
  console.log(`METRIC ${prefix}_jsc_object_count=${sample.jscObjectCount}`);
}

const options = parseArgs(process.argv.slice(2));
const theme = resolveTheme("midnight", null);
const bootstrapStart = performance.now();
const bootstrap = createLargeSplitStreamBootstrap({
  fileCount: options.fileCount,
  linesPerFile: options.linesPerFile,
});

console.log(
  `geometry memory fixture files=${options.fileCount} lines=${options.linesPerFile} ` +
    `width=${options.width} gc=${options.gc ? "on" : "off"}`,
);
console.log(`METRIC bootstrap_fixture_ms=${(performance.now() - bootstrapStart).toFixed(2)}`);

const afterBootstrap = sampleMemory(options);
printMemory("after_bootstrap", afterBootstrap);

let bodyRows = 0;
let rowBounds = 0;
let materializedPlannedRows = 0;
const geometryStart = performance.now();
const geometries = bootstrap.changeset.files.map((file) => {
  const geometry = measureDiffSectionGeometry(file, "split", true, theme, [], options.width);
  bodyRows += geometry.bodyHeight;
  rowBounds += geometry.rowBounds.length;
  return geometry;
});

const geometryMs = performance.now() - geometryStart;
const afterGeometry = sampleMemory(options);
printMemory("after_geometry", afterGeometry);

// Exercise real navigation before first copy so eager row-content materialization appears in
// retained heap rather than hiding in the copy-only upper bound. Keep both projections live.
const navigationStart = performance.now();
const { cursors, stops } = buildReviewNavigation(bootstrap.changeset.files, geometries, true);
const navigationMs = performance.now() - navigationStart;
const afterNavigation = sampleMemory(options);
printMemory("after_navigation", afterNavigation);
console.log(`METRIC navigation_ms=${navigationMs.toFixed(2)}`);
console.log(`METRIC navigation_stops=${stops.length}`);
console.log(`METRIC navigation_cursors=${cursors.length}`);

// Materialize lazy row streams as an upper-bound diagnostic for copy-selection consumers.
const materializeStart = performance.now();
for (const geometry of geometries) {
  materializedPlannedRows += geometry.plannedRows.length;
}
const materializeMs = performance.now() - materializeStart;
const afterMaterializedRows = sampleMemory(options);
printMemory("after_materialized_planned_rows", afterMaterializedRows);

console.log(`METRIC geometry_ms=${geometryMs.toFixed(2)}`);
console.log(`METRIC geometry_body_rows=${bodyRows}`);
console.log(`METRIC geometry_row_bounds=${rowBounds}`);
console.log(
  `METRIC geometry_jsc_heap_size_growth_bytes=${
    afterGeometry.jscHeapSizeBytes - afterBootstrap.jscHeapSizeBytes
  }`,
);
console.log(`METRIC geometry_rss_growth_bytes=${afterGeometry.rssBytes - afterBootstrap.rssBytes}`);
console.log(`METRIC materialize_planned_rows_ms=${materializeMs.toFixed(2)}`);
console.log(`METRIC materialized_planned_rows=${materializedPlannedRows}`);
console.log(
  `METRIC materialized_planned_rows_jsc_heap_size_growth_bytes=${
    afterMaterializedRows.jscHeapSizeBytes - afterNavigation.jscHeapSizeBytes
  }`,
);
console.log(
  `METRIC materialized_planned_rows_rss_growth_bytes=${
    afterMaterializedRows.rssBytes - afterNavigation.rssBytes
  }`,
);
console.log(`METRIC files=${options.fileCount}`);
console.log(`METRIC lines_per_file=${options.linesPerFile}`);

// Include index construction in geometry and exercise reverse lookup before copying.
const giantFile = createGiantSingleDiffFile(options.fileCount + 1);
const giantStart = performance.now();
const giantGeometry = measureDiffSectionGeometry(
  giantFile,
  "split",
  true,
  theme,
  [],
  options.width,
);
const giantNavigationStart = performance.now();
const giant = buildReviewNavigation([giantFile], [giantGeometry], true);
const firstStepStart = performance.now();
const firstStep = findNextReviewVerticalStop(giant.stops, giant.stops[0]!, 1);
const firstStepEnd = performance.now();
if (firstStep !== giant.stops[1]) throw new Error("Unexpected first step");
console.log(`METRIC giant_geometry_ms=${(giantNavigationStart - giantStart).toFixed(2)}`);
console.log(`METRIC giant_navigation_ms=${(firstStepStart - giantNavigationStart).toFixed(2)}`);
console.log(`METRIC giant_navigation_stops=${giant.stops.length}`);
console.log(
  `METRIC giant_geometry_through_first_step_ms=${(firstStepEnd - giantStart).toFixed(2)}`,
);

const { width } = options;
const files = [giantFile];
const fileSectionLayouts = buildFileSectionLayouts(files, [giantGeometry.bodyHeight]);
const last = giantGeometry.bodyHeight - 1;
const shortCopyStart = performance.now();
const text = renderCopySelectionText({
  context: {
    codeHorizontalOffset: 0,
    copyDecorations: false,
    files,
    fileSectionLayouts,
    headerLabelWidth: width,
    headerStatsWidth: 0,
    layout: "split",
    reserveAddNoteColumn: false,
    sectionGeometry: [giantGeometry],
    showHunkHeaders: true,
    showLineNumbers: true,
    width,
    wrapLines: false,
  },
  start: { kind: "review-row", visualRow: last - 2, column: Math.ceil(width / 2) },
  end: { kind: "review-row", visualRow: last, column: width - 1 },
});
console.log(`METRIC giant_short_copy_ms=${(performance.now() - shortCopyStart).toFixed(2)}`);
console.log(`METRIC giant_short_copy_chars=${text.length}`);

// Keep the historical full-plan diagnostic separate from actual clipboard work.
const giantMaterializeStart = performance.now();
const giantMaterializedRows = giantGeometry.plannedRows.length;
console.log(
  `METRIC giant_first_copy_plan_ms=${(performance.now() - giantMaterializeStart).toFixed(2)}`,
);
console.log(`METRIC giant_materialized_planned_rows=${giantMaterializedRows}`);
console.log(`METRIC giant_file_lines=${GIANT_SINGLE_FILE_LINES}`);
