<script lang="ts">
  import { onMount } from "svelte";
  import {
    mapdata_can_smooth,
    mapdata_contains,
    mapdata_get_state,
    mapdata_get_head_face,
    mapdata_get_smooth,
    mapdata_get_darkness,
    mapdata_get_labels,
    mapdata_head_face_info,
    mapdata_tail_face_info,
    getViewSize,
    getPlayerPosition,
  } from "../lib/mapdata";
  import {
    getFaceBitmap,
    getFaceBitmapCacheSize,
    getFogFaceBitmap,
    hasPendingFaceBitmaps,
    isFaceBitmapPending,
    getSmoothFace,
    getCurrentFacesetTileSize,
  } from "../lib/image";
  import { lookAt } from "../lib/player";
  import { set_move_to, moveToX, moveToY } from "../lib/mapdata";
  import {
    MapCellState,
    MAXLAYERS,
    Map2Label,
    LogLevel,
  } from "../lib/protocol";
  import { clientMapsize } from "../lib/client";
  import { wantConfig, useConfig } from "../lib/init";
  import { gameEvents } from "../lib/events";
  import { LOG } from "../lib/misc";
  import {
    SLOW_DRAW_THRESHOLD_MS,
    DRAW_STATS_INTERVAL_MS,
    SELF_TICK_INTERVAL_MS,
  } from "../lib/constants";
  import { loadConfig, saveConfig } from "../lib/storage";
  import { recordUiInteraction } from "../lib/websocket-recording";
  import { getWatchedCell, perfLogging } from "../lib/debug";

  const BASE_FONT_SIZE = 10;
  const LABEL_PAD = 3;
  const MIN_SCALE = 1;
  const MAX_SCALE = 8;
  const MAX_MISSING_FACES_PREVIEW = 12;
  const PERF_INFO_PREFIX = "[debug perf]";
  const ZOOM_STORAGE_KEY = "tileScale";
  /**
   * Minimum number of tiles that must be visible in each dimension.
   * computeScale() only increases the scale when at least this many tiles
   * would still fit at the next step, so that scale-up only happens on large
   * displays where the extra pixels are genuinely useful.
   * Used as a fallback when the user has not chosen an explicit zoom level.
   */
  const MIN_TILES = 15;

  /**
   * Component options for context-specific map overlays.
   *
   * @property showServerViewOutline - When true, draw the dotted outline that
   * marks the server-provided viewport area within the rendered board.
   */
  interface Props {
    showServerViewOutline?: boolean;
  }

  let { showServerViewOutline = false }: Props = $props();

  /**
   * Return the largest integer scale factor such that at least MIN_TILES tiles
   * still fit in both container dimensions.  Scale is always ≥ 1, so tiles are
   * always drawn at baseTs×baseTs, 2×baseTs, … (exact multiples of the faceset
   * tile size).  This avoids the sub-pixel interpolation that makes pixel art
   * look blurry.
   */
  function computeScale(cw: number, ch: number, baseTs: number): number {
    if (cw <= 0 || ch <= 0) return 1;
    let scale = 1;
    while (
      Math.floor(cw / (baseTs * (scale + 1))) >= MIN_TILES &&
      Math.floor(ch / (baseTs * (scale + 1))) >= MIN_TILES
    ) {
      scale++;
    }
    return scale;
  }

  let canvas: HTMLCanvasElement | undefined = $state();
  let mapVersion = $state(0);
  let containerW = $state(0);
  let containerH = $state(0);

  /**
   * User-chosen tile scale in CSS pixels (1 = 32 px, 2 = 64 px, …).  On
   * high-DPI displays it can be fractional (1.5 = 48 CSS px = 96 device px at
   * 200%), see stepZoom().
   * null means "auto" — computeScale() is used instead.
   * Persisted in localStorage so it survives page reloads.
   */
  let storedScale = $state<number | null>(
    loadConfig<number | null>(ZOOM_STORAGE_KEY, null),
  );

  /**
   * Base tile size in pixels derived from the currently selected faceset.
   * Updated whenever `facesetInfoUpdated` fires.
   */
  let baseTileSize = $state(getCurrentFacesetTileSize());

  /** Device pixels per CSS pixel; the canvas is drawn at device resolution. */
  let dpr = $state(window.devicePixelRatio || 1);

  /**
   * Tile geometry for the current zoom level and display density.
   *
   * The zoom scale (`storedScale` or the automatic one) is in CSS pixels, as
   * before.  It is rounded to a whole multiple of the faceset tile size in
   * device pixels so that pixel art stays crisp on high-DPI displays.
   *
   * @returns `scale`: device-pixel multiple of the base tile size;
   *          `tileSize`: tile size in device pixels;
   *          `cssTileSize`: tile size in CSS pixels.
   */
  function tileGeometry(): {
    scale: number;
    tileSize: number;
    cssTileSize: number;
  } {
    const cssScale =
      storedScale ?? computeScale(containerW, containerH, baseTileSize);
    const scale = Math.max(1, Math.round(cssScale * dpr));
    const tileSize = baseTileSize * scale;
    return { scale, tileSize, cssTileSize: tileSize / dpr };
  }

  /** CSS tile size used in the last draw — kept for click-to-tile mapping. */
  let currentTileSize = getCurrentFacesetTileSize();
  /**
   * Display offset saved from the last drawMap call.  When the container needs
   * more tiles than the server viewport provides, the server viewport is
   * centred in the canvas and these record how many tile-columns/rows were
   * added to the left/top.  Click handlers use these to convert canvas tile
   * positions to server-viewport-relative positions.
   */
  let currentStartOffsetX = 0;
  let currentStartOffsetY = 0;

  /**
   * Track the last tile-count dimensions sent to the server so we only send a
   * new `setup mapsize` command when the desired dimensions actually change.
   * Using -1 as sentinel ensures the first valid dimensions are always sent.
   */
  let lastRequestedW = -1;
  let lastRequestedH = -1;

  /**
   * Whenever the container is resized or the zoom level changes, recompute the
   * ideal tile count and notify the server.  Using integer scale multiples
   * keeps tiles at clean pixel boundaries (32, 64, 96, …) and the server
   * fills the view with more or fewer tiles instead.
   *
   * We request enough tiles to fill (and slightly overflow) the container so
   * that no black border ever appears; the container's overflow:hidden clips
   * the outermost partial tiles.
   *
   * We also keep wantConfig up to date so that reconnects negotiate the same
   * dimensions without needing to wait for another resize event.
   */
  $effect(() => {
    if (containerW <= 0 || containerH <= 0) return;
    const { cssTileSize } = tileGeometry();
    wantConfig.mapWidth = Math.ceil(containerW / cssTileSize);
    wantConfig.mapHeight = Math.ceil(containerH / cssTileSize);
    requestWantedMapsize();
  });

  /**
   * Ask the server for the map size in wantConfig unless it was the last one
   * requested.  A request is refused while another one is pending, so this
   * is also called when the server answers, to send the latest size.
   */
  function requestWantedMapsize(): void {
    const w = wantConfig.mapWidth;
    const h = wantConfig.mapHeight;
    if (w <= 0 || h <= 0) return;
    if (w === lastRequestedW && h === lastRequestedH) return;
    if (clientMapsize(w, h)) {
      lastRequestedW = w;
      lastRequestedH = h;
    }
  }

  /** Whether a requestAnimationFrame callback is already pending. */
  let rafPending = false;
  /** Number of redraw requests coalesced into the current rAF frame. */
  let pendingRedrawCount = 0;
  /** Running count of draw calls for stats logging. */
  let drawCount = 0;
  /** Running sum of drawMap elapsed time for stats logging. */
  let drawElapsedTotalMs = 0;
  /** Timestamp of the last stats log. */
  let lastStatsTime = performance.now();
  /**
   * Number of animation-tick redraws to skip before rendering again.
   * Set after a slow drawMap() call so that animation-triggered redraws are
   * suppressed until real-time and tick-time are back in sync.
   * Each server tick represents SELF_TICK_INTERVAL_MS (125 ms / 8 fps).
   */
  let tickSkipsRemaining = 0;

  /**
   * Persist and apply a user-selected zoom scale within allowed bounds.
   *
   * Clamps the incoming scale to [MIN_SCALE, MAX_SCALE], stores it in config,
   * and schedules a redraw only when the effective scale actually changes.
   *
   * @param nextScale - The desired zoom scale to apply.
   */
  function updateStoredScale(nextScale: number) {
    const clamped = Math.min(Math.max(nextScale, MIN_SCALE), MAX_SCALE);
    if (storedScale === clamped) return;
    storedScale = clamped;
    saveConfig(ZOOM_STORAGE_KEY, storedScale);
    scheduleRedraw();
  }

  /**
   * Zoom in or out by one step: one more or one less device-pixel multiple of
   * the base tile size.  On high-DPI displays this gives finer steps than whole
   * CSS-pixel multiples (2×, 3×, 4× instead of 2×, 4×, 6× at 200%).
   *
   * @param direction - 1 to zoom in, -1 to zoom out.
   */
  function stepZoom(direction: 1 | -1) {
    const { scale } = tileGeometry();
    updateStoredScale(Math.max(1, scale + direction) / dpr);
  }

  function scheduleRedraw() {
    pendingRedrawCount++;
    if (rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => {
      rafPending = false;
      if (pendingRedrawCount > 1 && perfLogging) {
        LOG(
          LogLevel.Debug,
          "GameMap",
          `coalesced ${pendingRedrawCount} redraw requests into 1 frame`,
        );
      }
      pendingRedrawCount = 0;
      mapVersion++;
    });
  }

  /** Debug pick mode: when set, the next left-click reports tile info instead of lookAt. */
  let debugPickMode: "bigface" | "tile" | null = $state(null);

  onMount(() => {
    const cleanups = [
      gameEvents.on("mapUpdate", () => scheduleRedraw()),
      gameEvents.on("newMap", () => scheduleRedraw()),
      gameEvents.on("mapsizeAnswered", requestWantedMapsize),
      gameEvents.on("faceReady", () => scheduleRedraw()),
      gameEvents.on("mapAnimated", () => {
        if (tickSkipsRemaining > 0) {
          tickSkipsRemaining--;
          return;
        }
        scheduleRedraw();
      }),
      gameEvents.on("zoomIn", () => stepZoom(1)),
      gameEvents.on("zoomOut", () => stepZoom(-1)),
      gameEvents.on("zoomReset", () => {
        if (storedScale === null) return;
        storedScale = null;
        saveConfig(ZOOM_STORAGE_KEY, null);
        scheduleRedraw();
      }),
      gameEvents.on("configReloaded", () => {
        storedScale = loadConfig<number | null>(ZOOM_STORAGE_KEY, null);
        scheduleRedraw();
      }),
      gameEvents.on("debugPickTile", (mode) => {
        debugPickMode = mode;
      }),
      gameEvents.on("facesetInfoUpdated", () => {
        baseTileSize = getCurrentFacesetTileSize();
        scheduleRedraw();
      }),
    ];

    // Follow devicePixelRatio changes (browser zoom, moving the window to a
    // monitor with another scaling).  A media query only matches one ratio,
    // so re-arm it for the new ratio after every change.
    let dprQuery: MediaQueryList | null = null;
    const onDprChange = () => {
      dpr = window.devicePixelRatio || 1;
      watchDpr();
    };
    const watchDpr = () => {
      dprQuery?.removeEventListener("change", onDprChange);
      dprQuery = window.matchMedia(`(resolution: ${dpr}dppx)`);
      dprQuery.addEventListener("change", onDprChange);
    };
    watchDpr();

    return () => {
      for (const unsub of cleanups) unsub();
      dprQuery?.removeEventListener("change", onDprChange);
    };
  });

  $effect(() => {
    // Subscribe to mapVersion and container dimensions to trigger redraws.
    void mapVersion;
    void containerW;
    void containerH;
    void dpr;
    if (!canvas) return;
    drawMap(canvas);
  });

  // ── Smooth tile rendering ──────────────────────────────────────────────────
  // Neighbour offsets (N, NE, E, SE, S, SW, W, NW)
  const SMOOTH_DX = [0, 1, 1, 1, 0, -1, -1, -1] as const;
  const SMOOTH_DY = [-1, -1, 0, 1, 1, 1, 0, -1] as const;
  // Border bitmask contribution per direction (N=2, E=4, S=8, W=1; diagonals=0)
  const SMOOTH_BWEIGHTS = [2, 0, 4, 0, 8, 0, 1, 0] as const;
  // Corner bitmask contribution per direction (NE=2, SE=4, SW=8, NW=1; cardinals=0)
  const SMOOTH_CWEIGHTS = [0, 2, 0, 4, 0, 8, 0, 1] as const;
  // Which corner bits a cardinal neighbour excludes (e.g. N excludes NW and NE)
  const SMOOTH_BC_EXCLUDE = [1 + 2, 0, 2 + 4, 0, 4 + 8, 0, 8 + 1, 0] as const;

  // Pre-allocated scratch arrays for drawsmooth to avoid per-tile GC pressure.
  const _slevels = new Int32Array(8);
  const _sfaces = new Int32Array(8);
  const _partdone = new Uint8Array(8);

  /**
   * Draw smooth-transition overlays for one tile/layer.
   *
   * Mirrors `drawsmooth()` in old/gtk-v2/src/map.c.  For each of the eight
   * neighbours that has a *higher* smooth level at this layer we collect its
   * smooth-face and level, then draw the appropriate sub-tile from that
   * smooth-face image onto the current tile to blend the edge.
   *
   * The smooth-face image is a 16-tile-wide, 2-tile-tall sprite sheet:
   *   row 0 – border blends (column index = 4-bit bitmask: N=2 E=4 S=8 W=1)
   *   row 1 – corner blends (column index = 4-bit bitmask: NE=2 SE=4 SW=8 NW=1)
   *
   * @param ctx      Canvas 2D context.
   * @param ax, ay   Absolute (virtual-map) coordinates of the tile.
   * @param layer    Layer being drawn.
   * @param px, py   Pixel position of the tile's top-left corner on the canvas.
   * @param tileSize Effective tile size in pixels (baseTs × integer scale).
   * @param baseTs   Base tile size in pixels from the active faceset (used for
   *                 source pixel offsets within the smooth-face sprite sheet).
   * @param fogged   Draw the desaturated fog-of-war version of the overlays.
   */
  function drawsmooth(
    ctx: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
    ax: number,
    ay: number,
    layer: number,
    px: number,
    py: number,
    tileSize: number,
    baseTs: number,
    missingFaces: Set<number>,
    fogged: boolean,
  ): void {
    // Smooth only makes sense when there is visible content on some layer ≤ current.
    let hasFace = false;
    for (let i = 0; i <= layer; i++) {
      if (mapdata_get_head_face(ax, ay, i) !== 0) {
        hasFace = true;
        break;
      }
    }
    if (!hasFace || !mapdata_can_smooth(ax, ay, layer)) return;

    const mySmooth = mapdata_get_smooth(ax, ay, layer);

    // Collect neighbour smooth data.
    for (let i = 0; i < 8; i++) {
      const emx = ax + SMOOTH_DX[i]!;
      const emy = ay + SMOOTH_DY[i]!;
      if (!mapdata_contains(emx, emy)) {
        _slevels[i] = 0;
        _sfaces[i] = 0;
      } else {
        const nSmooth = mapdata_get_smooth(emx, emy, layer);
        if (nSmooth > mySmooth) {
          _slevels[i] = nSmooth;
          _sfaces[i] = getSmoothFace(mapdata_get_head_face(emx, emy, layer));
        } else {
          _slevels[i] = 0;
          _sfaces[i] = 0;
        }
      }
      _partdone[i] = 0;
    }

    // Draw overlays from the lowest smooth level upward.
    while (true) {
      let lowestIdx = -1;
      for (let i = 0; i < 8; i++) {
        if (
          _slevels[i]! > 0 &&
          _partdone[i] === 0 &&
          (lowestIdx < 0 || _slevels[i]! < _slevels[lowestIdx]!)
        ) {
          lowestIdx = i;
        }
      }
      if (lowestIdx < 0) break;

      let weight = 0;
      let weightC = 15;
      for (let i = 0; i < 8; i++) {
        if (
          _slevels[i]! === _slevels[lowestIdx]! &&
          _sfaces[i]! === _sfaces[lowestIdx]!
        ) {
          _partdone[i] = 1;
          weight += SMOOTH_BWEIGHTS[i]!;
          weightC &= ~SMOOTH_BC_EXCLUDE[i]!;
        } else {
          weightC &= ~SMOOTH_CWEIGHTS[i]!;
        }
      }

      const smoothFaceNum = _sfaces[lowestIdx]!;
      if (smoothFaceNum <= 0) continue;

      const smoothBitmap = getFaceBitmap(smoothFaceNum);
      if (!smoothBitmap) {
        missingFaces.add(smoothFaceNum);
        continue;
      }
      const smoothImg = fogged ? getFogFaceBitmap(smoothBitmap) : smoothBitmap;

      // Draw border sub-tile (row 0, column = weight bitmask).
      if (weight > 0) {
        ctx.drawImage(
          smoothImg,
          weight * baseTs,
          0,
          baseTs,
          baseTs,
          px,
          py,
          tileSize,
          tileSize,
        );
      }
      // Draw corner sub-tile (row 1, column = weightC bitmask).
      if (weightC > 0) {
        ctx.drawImage(
          smoothImg,
          weightC * baseTs,
          baseTs,
          baseTs,
          baseTs,
          px,
          py,
          tileSize,
          tileSize,
        );
      }
    }
  }

  function drawMap(c: HTMLCanvasElement) {
    const t0 = performance.now();
    performance.mark("drawMap-start");
    const ctx = c.getContext("2d");
    if (!ctx) return;

    function drawPlaceholder(
      target: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
      px: number,
      py: number,
      ts: number,
      layer: number,
    ) {
      target.fillStyle = layer === 0 ? "#222" : "#333";
      target.fillRect(px + 1, py + 1, ts - 2, ts - 2);
    }

    // Disable image smoothing so pixel art tiles remain crisp at any integer
    // scale (2×, 3×, …).  Sub-pixel interpolation is what made the previous
    // fractional-scaling approach look blurry.
    ctx.imageSmoothingEnabled = false;

    // Use the view dimensions (e.g. 20×20) instead of the full fog map.
    const view = getViewSize();
    const vw = view.width || 1;
    const vh = view.height || 1;

    // The player position gives the top-left of the view on the fog map.
    const plPos = getPlayerPosition();

    // Use the largest integer scale factor that still fits MIN_TILES tiles in
    // each dimension, unless the user has chosen an explicit zoom level.
    // Integer multiples keep pixel art crisp (32 → 64 → 96 → …).
    // The server fills the view with more or fewer tiles (via clientMapsize);
    // we request enough tiles to cover the container (see the $effect above).
    // All drawing below is in device pixels.
    const { scale, tileSize, cssTileSize } = tileGeometry();
    currentTileSize = cssTileSize;

    // Number of tiles required to fill the container.  This may be larger than
    // the server viewport (vw × vh) when the server caps its supported mapsize.
    // Strategy (matching old GTK client map.c): when the display needs more tiles
    // than the server sent, centre the server viewport in the canvas and fill the
    // surrounding area from the fog-of-war virtual map so there is no black border.
    // containerW/H can be 0 before the first browser layout; fall back to the
    // server viewport size in that case so the canvas still has a valid size.
    const displayW = containerW > 0 ? Math.ceil(containerW / cssTileSize) : vw;
    const displayH = containerH > 0 ? Math.ceil(containerH / cssTileSize) : vh;

    // Shift the drawing origin so the server viewport stays centred in the
    // canvas regardless of relative sizes.
    //
    // When displayW > vw the offset is positive, padding the left and right
    // sides with fog-of-war tiles drawn from the virtual map.
    //
    // When displayW < vw (before the server has shrunk its viewport to match
    // the new zoom level) the offset is negative, which crops into the server
    // viewport so that only the tiles nearest the player are drawn and the
    // player remains centred rather than drifting toward the top-left corner.
    const startOffsetX = Math.floor((displayW - vw) / 2);
    const startOffsetY = Math.floor((displayH - vh) / 2);
    currentStartOffsetX = startOffsetX;
    currentStartOffsetY = startOffsetY;

    const canvasW = displayW * tileSize;
    const canvasH = displayH * tileSize;

    // Postpone the redraw while a visible face is still decoding (a faceReady
    // event redraws once it is done).  Skip the scan when nothing is pending.
    for (let layer = 0; hasPendingFaceBitmaps() && layer < MAXLAYERS; layer++) {
      for (let vy = 0; vy < displayH; vy++) {
        for (let vx = 0; vx < displayW; vx++) {
          const ax = plPos.x + vx - startOffsetX;
          const ay = plPos.y + vy - startOffsetY;
          if (!mapdata_contains(ax, ay)) continue;
          if (mapdata_get_state(ax, ay) === MapCellState.Empty) continue;

          const headInfo = mapdata_head_face_info(ax, ay, layer);
          if (headInfo.face !== 0 && isFaceBitmapPending(headInfo.face)) return;

          const tailInfo = mapdata_tail_face_info(ax, ay, layer);
          if (tailInfo.face !== 0 && isFaceBitmapPending(tailInfo.face)) return;
        }
      }
    }

    if (c.width !== canvasW) c.width = canvasW;
    if (c.height !== canvasH) c.height = canvasH;
    // Show the device-pixel canvas at its CSS size, one canvas pixel per
    // device pixel.
    c.style.width = `${canvasW / dpr}px`;
    c.style.height = `${canvasH / dpr}px`;
    // Expose the layout (in CSS pixels) so a replay can click a tile by its
    // offset from the player (see lookAtClick in scripts/replay-with-playwright.mjs).
    c.dataset.tileSize = String(cssTileSize);
    c.dataset.playerTileX = String(startOffsetX + Math.floor(vw / 2));
    c.dataset.playerTileY = String(startOffsetY + Math.floor(vh / 2));

    ctx.fillStyle = "#111";
    ctx.fillRect(0, 0, canvasW, canvasH);

    let tilesDrawn = 0;
    let imagesDrawn = 0;
    let placeholders = 0;
    const missingFaces = new Set<number>();

    // Fog-of-war cells are drawn with desaturated copies of the faces.  With
    // darkness interpolation on, the desaturation fades in over one tile at the
    // Visible/Fog boundary: those cells are drawn in colour, then again
    // desaturated into fadeCanvas, which is masked by a bilinearly scaled
    // 1 px per tile mask and drawn on top.  This only uses plain alpha
    // compositing, which keeps the canvas on the GPU in Firefox.
    const cellCount = displayW * displayH;
    if (fogCells.length !== cellCount) {
      fogCells = new Uint8Array(cellCount);
      fadeCells = new Uint8Array(cellCount);
    }
    const fogGrayscale = useConfig.fogGrayscale;
    const softFog = fogGrayscale && useConfig.darknessInterpolation;
    for (let vy = 0; vy < displayH; vy++) {
      for (let vx = 0; vx < displayW; vx++) {
        const ax = plPos.x + vx - startOffsetX;
        const ay = plPos.y + vy - startOffsetY;
        // Fog, Empty and out-of-bounds cells are desaturated.
        const visible =
          mapdata_contains(ax, ay) &&
          mapdata_get_state(ax, ay) === MapCellState.Visible;
        fogCells[vy * displayW + vx] = fogGrayscale && !visible ? 1 : 0;
      }
    }
    // Bounding box of the fade cells, in cells.
    let fadeMinX = displayW;
    let fadeMinY = displayH;
    let fadeMaxX = -1;
    let fadeMaxY = -1;
    for (let vy = 0; vy < displayH; vy++) {
      for (let vx = 0; vx < displayW; vx++) {
        const i = vy * displayW + vx;
        let fade = 0;
        // The scaled mask blends each cell with its eight neighbours.
        for (let ny = vy - 1; softFog && !fade && ny <= vy + 1; ny++) {
          for (let nx = vx - 1; nx <= vx + 1; nx++) {
            if (nx < 0 || ny < 0 || nx >= displayW || ny >= displayH) continue;
            if (fogCells[ny * displayW + nx] !== fogCells[i]) {
              fade = 1;
              break;
            }
          }
        }
        fadeCells[i] = fade;
        if (fade) {
          fadeMinX = Math.min(fadeMinX, vx);
          fadeMinY = Math.min(fadeMinY, vy);
          fadeMaxX = Math.max(fadeMaxX, vx);
          fadeMaxY = Math.max(fadeMaxY, vy);
        }
      }
    }

    /**
     * Draw the cells' faces layer by layer onto `target`.
     * @param fadeOnly Draw only the fade cells, desaturated (for fadeCanvas);
     *                 otherwise draw all cells, with fog cells desaturated
     *                 unless they are fade cells.
     */
    function drawCells(
      target: CanvasRenderingContext2D | OffscreenCanvasRenderingContext2D,
      fadeOnly: boolean,
    ) {
      // Iterate layer by layer (matching the old C client's map_draw_layer approach).
      // This ensures correct z-ordering: all tiles for layer N are fully drawn before
      // any tile at layer N+1, so large multi-tile images never overdraw objects on a
      // higher layer that happen to sit on an earlier tile in scan order.

      // Pass 1: fog-of-war background.  fadeCanvas needs none, since the
      // colour pass below it already has the same background.
      for (let vy = 0; !fadeOnly && vy < displayH; vy++) {
        for (let vx = 0; vx < displayW; vx++) {
          const ax = plPos.x + vx - startOffsetX;
          const ay = plPos.y + vy - startOffsetY;
          if (!mapdata_contains(ax, ay)) continue;
          const state1 = mapdata_get_state(ax, ay);
          if (state1 === MapCellState.Empty) continue;
          tilesDrawn++;
          if (state1 === MapCellState.Fog) {
            target.fillStyle = "#1a1a1a";
            target.fillRect(vx * tileSize, vy * tileSize, tileSize, tileSize);
          }
        }
      }

      // Pass 2: draw all tiles for each layer in order (layer 0 first, then 1, …).
      // Images are scaled by the integer scale factor (naturalSize × scale), keeping
      // pixel art crisp.  imageSmoothingEnabled=false ensures the canvas does not
      // interpolate when drawing at non-1× sizes.
      target.imageSmoothingEnabled = false;
      const imgScale = scale;
      for (let layer = 0; layer < MAXLAYERS; layer++) {
        for (let vy = 0; vy < displayH; vy++) {
          for (let vx = 0; vx < displayW; vx++) {
            const cellIndex = vy * displayW + vx;
            const fadeCell = fadeCells[cellIndex] === 1;
            if (fadeOnly && !fadeCell) continue;
            const ax = plPos.x + vx - startOffsetX;
            const ay = plPos.y + vy - startOffsetY;
            if (!mapdata_contains(ax, ay)) continue;
            if (mapdata_get_state(ax, ay) === MapCellState.Empty) continue;
            const fogged = fadeOnly || (fogCells[cellIndex] === 1 && !fadeCell);

            // Capture head face for this cell/layer so drawResolvedFace can
            // reference it without allocating a MapCell object.
            const headFaceOnCell = mapdata_get_head_face(ax, ay, layer);

            const px = vx * tileSize;
            const py = vy * tileSize;

            function drawResolvedFace(
              face: number,
              dx: number,
              dy: number,
              placeholderForHead: boolean,
            ) {
              if (face === 0) return;
              const bitmap = getFaceBitmap(face);
              if (bitmap) {
                const img = fogged ? getFogFaceBitmap(bitmap) : bitmap;
                const drawW = img.width * imgScale;
                const drawH = img.height * imgScale;
                // Align the image's bottom-right corner to the head tile's
                // bottom-right corner.  dx/dy shift vx/vy to the head tile
                // position when this cell is a tail, so both cases use one
                // formula: (vx+dx)*ts + ts - drawW.
                const drawX = (vx + dx) * tileSize + tileSize - drawW;
                const drawY = (vy + dy) * tileSize + tileSize - drawH;
                // Skip drawing if the image lies entirely outside the canvas.
                if (
                  drawX + drawW > 0 &&
                  drawY + drawH > 0 &&
                  drawX < canvasW &&
                  drawY < canvasH
                ) {
                  if (
                    dx === 0 &&
                    dy === 0 &&
                    drawW <= tileSize &&
                    drawH <= tileSize
                  ) {
                    // Fits inside its own tile (bottom-right aligned): no clip needed.
                    target.drawImage(img, drawX, drawY, drawW, drawH);
                  } else {
                    // Clip to the current cell's tile area so that each cell
                    // only renders the portion of the bigface image that falls
                    // within its own tile.  This ensures that Empty cells (which
                    // are skipped by the guard above) are never painted over by
                    // a neighbouring non-Empty head or tail cell.
                    target.save();
                    target.beginPath();
                    target.rect(px, py, tileSize, tileSize);
                    target.clip();
                    target.drawImage(img, drawX, drawY, drawW, drawH);
                    target.restore();
                  }
                  imagesDrawn++;
                }
              } else if (placeholderForHead && headFaceOnCell !== 0) {
                missingFaces.add(face);
                drawPlaceholder(target, px, py, tileSize, layer);
                placeholders++;
              }
            }

            // Draw normal/head tile first, then overlay tail tile from a bigface
            // if both exist on this same layer/cell.
            const headInfo = mapdata_head_face_info(ax, ay, layer);
            drawResolvedFace(headInfo.face, headInfo.dx, headInfo.dy, true);
            const tailInfo = mapdata_tail_face_info(ax, ay, layer);
            drawResolvedFace(tailInfo.face, tailInfo.dx, tailInfo.dy, false);

            if (useConfig.smooth) {
              drawsmooth(
                target,
                ax,
                ay,
                layer,
                px,
                py,
                tileSize,
                baseTileSize,
                missingFaces,
                fogged,
              );
            }
          }
        }
      }
    }

    drawCells(ctx, false);

    // Pass 2.5: fade the desaturation in at the Visible/Fog boundary.
    if (fadeMaxX >= 0) {
      if (
        fadeCanvas === null ||
        fadeCanvas.width !== canvasW ||
        fadeCanvas.height !== canvasH
      ) {
        fadeCanvas = document.createElement("canvas");
        fadeCanvas.width = canvasW;
        fadeCanvas.height = canvasH;
        fadeCtx = fadeCanvas.getContext("2d")!;
      }
      if (
        fogMaskCanvas === null ||
        fogMaskCanvas.width !== displayW ||
        fogMaskCanvas.height !== displayH
      ) {
        fogMaskCanvas = new OffscreenCanvas(displayW, displayH);
        fogMaskCtx = fogMaskCanvas.getContext("2d")!;
        fogMaskImageData = fogMaskCtx.createImageData(displayW, displayH);
      }
      const mask = fogMaskImageData!.data;
      for (let i = 0; i < cellCount; i++) {
        mask[i * 4 + 3] = fogCells[i] ? 255 : 0;
      }
      fogMaskCtx!.putImageData(fogMaskImageData!, 0, 0);

      // Only the area around the fade cells is cleared, masked and copied.
      const fadeX = fadeMinX * tileSize;
      const fadeY = fadeMinY * tileSize;
      const fadeW = (fadeMaxX - fadeMinX + 1) * tileSize;
      const fadeH = (fadeMaxY - fadeMinY + 1) * tileSize;
      const fctx = fadeCtx!;
      fctx.save();
      fctx.beginPath();
      fctx.rect(fadeX, fadeY, fadeW, fadeH);
      fctx.clip();
      fctx.clearRect(fadeX, fadeY, fadeW, fadeH);
      drawCells(fctx, true);
      // Keep the desaturated pixels in proportion to the scaled-up mask.
      fctx.globalCompositeOperation = "destination-in";
      fctx.imageSmoothingEnabled = true;
      fctx.imageSmoothingQuality = "high";
      fctx.drawImage(fogMaskCanvas!, 0, 0, canvasW, canvasH);
      fctx.restore();
      ctx.drawImage(
        fadeCanvas,
        fadeX,
        fadeY,
        fadeW,
        fadeH,
        fadeX,
        fadeY,
        fadeW,
        fadeH,
      );
    }

    // Pass 3: darkness overlay with bilinear interpolation.
    // Build a small (displayW × displayH) darkness map and scale it up to the
    // full canvas size so the browser's bilinear interpolation smooths the
    // per-tile darkness/fog values into a continuous per-pixel gradient.
    {
      // Recreate the OffscreenCanvas and ImageData only when the tile-grid
      // dimensions change so we avoid per-frame allocations.
      if (
        darkCanvas === null ||
        darkCanvasW !== displayW ||
        darkCanvasH !== displayH
      ) {
        darkCanvas = new OffscreenCanvas(displayW, displayH);
        darkCanvasCtx = darkCanvas.getContext("2d")!;
        darkImageData = darkCanvasCtx.createImageData(displayW, displayH);
        darkCanvasW = displayW;
        darkCanvasH = displayH;
      }
      const darkCtx = darkCanvasCtx!;
      const d = darkImageData!.data;
      for (let vy = 0; vy < displayH; vy++) {
        for (let vx = 0; vx < displayW; vx++) {
          const ax = plPos.x + vx - startOffsetX;
          const ay = plPos.y + vy - startOffsetY;
          // Empty and out-of-bounds cells are treated as fully dark so that
          // bilinear interpolation fades visible/fog cells to darkness at the
          // map edge rather than to transparent (which would make the edge
          // appear brighter than the surrounding darkness).
          let alpha = 0.8;
          if (mapdata_contains(ax, ay)) {
            const state3 = mapdata_get_state(ax, ay);
            if (state3 === MapCellState.Visible) {
              const dark3 = mapdata_get_darkness(ax, ay);
              alpha = dark3 > 0 ? Math.min(dark3 / 255, 0.8) : 0;
            } else if (state3 === MapCellState.Fog) {
              // Dim out-of-sight tiles to indicate they're no longer visible,
              // matching the old client which added +0.2 opacity for fog-of-war cells.
              const dark3 = mapdata_get_darkness(ax, ay);
              alpha = Math.min(dark3 / 255 + 0.2, 0.8);
            }
            // MapCellState.Empty falls through — treated as fully dark (alpha=0.8).
          }
          // R, G, B = 0 (black overlay); A = darkness alpha scaled to 0-255.
          // Since R=G=B=0 everywhere, premultiplied-alpha bilinear interpolation
          // and straight-alpha interpolation are identical, so scaling is correct.
          d[(vy * displayW + vx) * 4 + 3] = Math.round(alpha * 255);
        }
      }
      darkCtx.putImageData(darkImageData!, 0, 0);
      // Scale up the darkness map with bilinear interpolation so darkness
      // transitions smoothly at the per-pixel level rather than per-tile.
      ctx.imageSmoothingEnabled = useConfig.darknessInterpolation;
      ctx.imageSmoothingQuality = "high";
      ctx.drawImage(darkCanvas, 0, 0, canvasW, canvasH);
      ctx.imageSmoothingEnabled = false;
    }

    // Pass 4: draw labels on top of everything (matching old C client's map_draw_labels).
    const fontSize = Math.round(BASE_FONT_SIZE * scale);
    ctx.font = `${fontSize}px serif`;
    // The player is always centred in the server viewport; skip their own name
    // label there.  Account for the display offset so the check still works
    // when the canvas is larger than the server viewport.
    const playerVX = startOffsetX + Math.floor(vw / 2);
    const playerVY = startOffsetY + Math.floor(vh / 2);
    for (let vy = 0; vy < displayH; vy++) {
      for (let vx = 0; vx < displayW; vx++) {
        const ax = plPos.x + vx - startOffsetX;
        const ay = plPos.y + vy - startOffsetY;
        if (!mapdata_contains(ax, ay)) continue;
        if (mapdata_get_state(ax, ay) !== MapCellState.Visible) continue;
        const labels = mapdata_get_labels(ax, ay);
        if (labels.length === 0) continue;

        const isPlayerTile = vx === playerVX && vy === playerVY;
        const px = vx * tileSize;
        const py = vy * tileSize;
        // The first label is drawn above the tile (its bottom edge at py).
        // Additional labels stack downward from the tile top (py), over the tile.
        let aboveLabelBottomY = py;
        let belowLabelTopY = py;
        let labelIndex = 0;

        for (const lbl of labels) {
          // Don't show the player's own name above their character.
          if (isPlayerTile && lbl.subtype === Map2Label.Player) continue;
          const metrics = ctx.measureText(lbl.label);
          const textW = metrics.width;
          const textH =
            (metrics.actualBoundingBoxAscent ?? 8) +
            (metrics.actualBoundingBoxDescent ?? 2);
          const lineH = textH + 2 * LABEL_PAD;

          let labelTopY: number;
          if (labelIndex === 0) {
            // First label: place above the tile, bottom edge at tile top.
            labelTopY = aboveLabelBottomY - lineH;
            aboveLabelBottomY = labelTopY;
          } else {
            // Subsequent labels: stack downward from the tile top, over the tile.
            labelTopY = belowLabelTopY;
            belowLabelTopY += lineH;
          }
          labelIndex++;

          // Center horizontally within the tile.
          const offX = tileSize / 2 - textW / 2;
          const bx = px + offX - LABEL_PAD;

          // Semi-transparent grey background.
          ctx.fillStyle = "rgba(77, 77, 77, 0.5)";
          ctx.fillRect(bx, labelTopY, textW + 2 * LABEL_PAD, lineH);

          // Text color based on label subtype.
          ctx.strokeStyle = "black";
          if (lbl.subtype === Map2Label.DM) {
            ctx.fillStyle = "#ff0000";
          } else if (lbl.subtype === Map2Label.PlayerParty) {
            ctx.fillStyle = "rgb(177, 225, 255)";
          } else {
            ctx.fillStyle = "#fff"; // Bingo on color types!
          }
          const textBaselineY = labelTopY + LABEL_PAD + textH;
          ctx.strokeText(lbl.label, px + offX, textBaselineY);
          ctx.fillText(lbl.label, px + offX, textBaselineY);
        }
      }
    }

    // Shared stroke width for tile-selection indicators and the replay-only
    // server-view outline so these overlays stay visually consistent.
    const selectionLineWidth = Math.max(1, Math.round(scale));

    // Pass 5: draw a thin yellow border on the move-to target tile so the
    // player can see where they right-clicked.  Cleared automatically when
    // the player arrives or when move-to is cancelled by manual input.
    if (moveToX !== 0 || moveToY !== 0) {
      const tvx = moveToX - plPos.x;
      const tvy = moveToY - plPos.y;
      if (tvx >= 0 && tvx < vw && tvy >= 0 && tvy < vh) {
        ctx.save();
        ctx.strokeStyle = "rgba(255, 255, 0, 0.85)";
        ctx.lineWidth = selectionLineWidth;
        ctx.strokeRect(
          (tvx + startOffsetX) * tileSize + ctx.lineWidth / 2,
          (tvy + startOffsetY) * tileSize + ctx.lineWidth / 2,
          tileSize - ctx.lineWidth,
          tileSize - ctx.lineWidth,
        );
        ctx.restore();
      }
    }

    // Draw a dotted outline around the tiles that are part of the server view.
    // This stays visible even when the canvas renders extra fog-of-war tiles
    // around it due to zoom or viewport-size constraints.
    if (showServerViewOutline && vw > 0 && vh > 0) {
      ctx.save();
      ctx.strokeStyle = "rgba(160, 160, 160, 0.9)";
      ctx.lineWidth = selectionLineWidth;
      const outlineDashPattern = [selectionLineWidth, selectionLineWidth];
      ctx.setLineDash(outlineDashPattern);
      ctx.strokeRect(
        startOffsetX * tileSize + selectionLineWidth / 2,
        startOffsetY * tileSize + selectionLineWidth / 2,
        vw * tileSize - selectionLineWidth,
        vh * tileSize - selectionLineWidth,
      );
      ctx.restore();
    }

    const watched = getWatchedCell();
    if (watched !== null) {
      const wx = watched.ax - plPos.x + startOffsetX;
      const wy = watched.ay - plPos.y + startOffsetY;
      if (wx >= 0 && wx < displayW && wy >= 0 && wy < displayH) {
        ctx.save();
        ctx.strokeStyle = "rgba(95, 218, 255, 0.95)";
        ctx.lineWidth = selectionLineWidth;
        ctx.strokeRect(
          wx * tileSize + ctx.lineWidth / 2,
          wy * tileSize + ctx.lineWidth / 2,
          tileSize - ctx.lineWidth,
          tileSize - ctx.lineWidth,
        );
        ctx.restore();
      }
    }

    performance.mark("drawMap-end");
    performance.measure("drawMap", "drawMap-start", "drawMap-end");
    const elapsed = performance.now() - t0;
    drawCount++;
    drawElapsedTotalMs += elapsed;

    // If this draw took longer than one tick period, schedule tick skips so
    // that animation-triggered redraws are suppressed until real-time and tick-time
    // are back in sync.  Example: elapsed=500ms → skip 3 ticks (render on the
    // 4th), because 500ms / 125ms = 4 ticks worth of time has already passed.
    //
    if (elapsed > SELF_TICK_INTERVAL_MS) {
      tickSkipsRemaining = Math.floor(elapsed / SELF_TICK_INTERVAL_MS) - 1;
    }

    if (perfLogging && elapsed > SLOW_DRAW_THRESHOLD_MS) {
      LOG(
        LogLevel.Warning,
        "perf:map",
        `drawMap took ${elapsed.toFixed(1)}ms — tiles:${tilesDrawn} imgs:${imagesDrawn} placeholders:${placeholders}${tickSkipsRemaining > 0 ? ` — skipping ${tickSkipsRemaining} tick(s)` : ""}`,
      );
    }

    if (missingFaces.size > 0) {
      const preview = Array.from(missingFaces)
        .slice(0, MAX_MISSING_FACES_PREVIEW)
        .join(",");
      const suffix = missingFaces.size > MAX_MISSING_FACES_PREVIEW ? ",…" : "";
      LOG(
        LogLevel.Debug,
        "GameMap",
        `missing ImageBitmap faces during drawMap: ${missingFaces.size} [${preview}${suffix}]`,
      );
    }

    const now = performance.now();
    if (now - lastStatsTime > DRAW_STATS_INTERVAL_MS) {
      const dt = (now - lastStatsTime) / 1000;
      if (perfLogging) {
        const avgDrawMs = drawCount > 0 ? drawElapsedTotalMs / drawCount : 0;
        const cacheSize = getFaceBitmapCacheSize();
        const drawsPerSec = (drawCount / dt).toFixed(1);
        const statsLine = [
          `${PERF_INFO_PREFIX} ${drawCount} draws in ${dt.toFixed(1)}s`,
          `(${drawsPerSec} draws/s), avgDrawMap:${avgDrawMs.toFixed(1)}ms,`,
          `imageBitmapCache:${cacheSize}`,
        ].join(" ");
        LOG(LogLevel.Info, "perf:map", statsLine);
        gameEvents.emit("drawInfo", 0, statsLine);
      }
      drawCount = 0;
      drawElapsedTotalMs = 0;
      lastStatsTime = now;
    }
  }

  // Per display cell: 1 for fog-of-war cells to desaturate, and 1 for cells
  // at the Visible/Fog boundary where the desaturation fades in (Pass 2.5).
  let fogCells = new Uint8Array(0);
  let fadeCells = new Uint8Array(0);
  // Cached canvases used in Pass 2.5: the desaturated boundary cells, and the
  // 1 px per tile fog mask that is scaled up over them.  fadeCanvas is a
  // <canvas> element, not an OffscreenCanvas: Firefox draws a large
  // OffscreenCanvas on the CPU, which made this pass ten times slower there.
  let fadeCanvas: HTMLCanvasElement | null = null;
  let fadeCtx: CanvasRenderingContext2D | null = null;
  let fogMaskCanvas: OffscreenCanvas | null = null;
  let fogMaskCtx: OffscreenCanvasRenderingContext2D | null = null;
  let fogMaskImageData: ImageData | null = null;

  // Cached OffscreenCanvas used in Pass 3 for the bilinear darkness overlay.
  // Recreated only when the display tile-grid dimensions change.
  let darkCanvas: OffscreenCanvas | null = null;
  let darkCanvasCtx: OffscreenCanvasRenderingContext2D | null = null;
  let darkImageData: ImageData | null = null;
  let darkCanvasW = 0;
  let darkCanvasH = 0;

  function handleClick(e: MouseEvent) {
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const tileX = Math.floor((e.clientX - rect.left) / currentTileSize);
    const tileY = Math.floor((e.clientY - rect.top) / currentTileSize);
    const view = getViewSize();
    // Player is always at the centre of the server viewport.  When the canvas
    // is larger than the server viewport (startOffsetX/Y > 0), the player's
    // canvas tile position is offset accordingly.
    const centerX = currentStartOffsetX + Math.floor(view.width / 2);
    const centerY = currentStartOffsetY + Math.floor(view.height / 2);
    const dx = tileX - centerX;
    const dy = tileY - centerY;

    // Debug pick mode: report tile info instead of sending lookAt.
    if (debugPickMode !== null) {
      const plPos = getPlayerPosition();
      const ax = plPos.x + tileX - currentStartOffsetX;
      const ay = plPos.y + tileY - currentStartOffsetY;
      const mode = debugPickMode;
      debugPickMode = null;
      gameEvents.emit("debugTileClicked", ax, ay, mode);
      return;
    }

    const relX = rect.width > 0 ? (e.clientX - rect.left) / rect.width : 0.5;
    const relY = rect.height > 0 ? (e.clientY - rect.top) / rect.height : 0.5;
    recordUiInteraction("lookAtClick", {
      x: Math.min(Math.max(relX, 0), 1),
      y: Math.min(Math.max(relY, 0), 1),
      dx,
      dy,
    });
    lookAt(dx, dy);
  }

  function handleRightClick(e: MouseEvent) {
    e.preventDefault();
    if (!canvas) return;
    const rect = canvas.getBoundingClientRect();
    const tileX = Math.floor((e.clientX - rect.left) / currentTileSize);
    const tileY = Math.floor((e.clientY - rect.top) / currentTileSize);
    const view = getViewSize();
    const centerX = currentStartOffsetX + Math.floor(view.width / 2);
    const centerY = currentStartOffsetY + Math.floor(view.height / 2);
    const dx = tileX - centerX;
    const dy = tileY - centerY;
    recordUiInteraction("moveToClick", { dx, dy });
    set_move_to(dx, dy);
  }

  /**
   * Handle Ctrl+wheel zoom on the map canvas.
   *
   * Prevents the browser's default Ctrl+wheel page zoom and adjusts map tile
   * scale by one step based on wheel direction.
   *
   * @param e - The wheel event from the canvas.
   */
  function handleWheel(e: WheelEvent) {
    if (!e.ctrlKey) return;
    e.preventDefault();
    if (e.deltaY === 0) return;
    recordUiInteraction("zoomCommand", {
      direction: e.deltaY < 0 ? "in" : "out",
      source: "wheel",
    });
    stepZoom(e.deltaY < 0 ? 1 : -1);
  }
</script>

<div
  class="game-map"
  bind:clientWidth={containerW}
  bind:clientHeight={containerH}
>
  <canvas
    bind:this={canvas}
    onclick={handleClick}
    oncontextmenu={handleRightClick}
    onwheel={handleWheel}
    width={640}
    height={640}
  ></canvas>
</div>

<style>
  .game-map {
    display: flex;
    align-items: center;
    justify-content: center;
    background: #111;
    overflow: hidden;
    width: 100%;
    height: 100%;
  }

  canvas {
    image-rendering: pixelated;
    cursor: crosshair;
  }
</style>
