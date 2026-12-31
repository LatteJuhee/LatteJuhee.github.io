/* ==========================================================================
 * Quanah EXP Simulator — Local Screen Share Auto-Tracker (100% Client-Side)
 * - Auto-locates MapleStory bottom EXP bar & bottom-left Lv + Nickname HUD
 * - Pixel-accurate MapleStory 5x7 EXP % reader + Tesseract.js Lv/Nick/Fallback
 * - Nickname lock & alt-character pause, anti-glitch stability filter
 * - Background-safe inline Web Worker scheduler + ImageCapture.grabFrame()
 * ========================================================================== */
(function (global) {
  'use strict';

  const TRACKER_STORAGE_KEY = 'gms_quanah_exp_screen_tracker_v1';
  const TESSERACT_CDN_URL = 'https://cdn.jsdelivr.net/npm/tesseract.js@5/dist/tesseract.min.js';
  const POLL_INTERVAL_VISIBLE_MS = 2000;
  const POLL_INTERVAL_HIDDEN_MS = 15000;
  const CHAR_REVERIFY_MS = 15000;

  // Exact MapleStory GMS EXP bar 5x7 pixel font templates (extracted from live client)
  const DIGIT_TEMPLATES_RAW = {
    '0': [
      '.###.',
      '#...#',
      '#...#',
      '#...#',
      '#...#',
      '#...#',
      '.###.'
    ],
    '1': [
      '..#..',
      '.##..',
      '..#..',
      '..#..',
      '..#..',
      '..#..',
      '..#..'
    ],
    '2': [
      '.###.',
      '#...#',
      '....#',
      '...#.',
      '..#..',
      '.#...',
      '#####'
    ],
    '3': [
      '.###.',
      '#...#',
      '....#',
      '..##.',
      '....#',
      '#...#',
      '.###.'
    ],
    '4': [
      '...#.',
      '..##.',
      '.#.#.',
      '#..#.',
      '#####',
      '...#.',
      '...#.'
    ],
    '5': [
      '#####',
      '#....',
      '#....',
      '.###.',
      '....#',
      '#...#',
      '.###.'
    ],
    '6': [
      '.###.',
      '#...#',
      '#....',
      '####.',
      '#...#',
      '#...#',
      '.###.'
    ],
    '7': [
      '#####',
      '....#',
      '....#',
      '...#.',
      '...#.',
      '..#..',
      '..#..'
    ],
    '8': [
      '.###.',
      '#...#',
      '#...#',
      '.###.',
      '#...#',
      '#...#',
      '.###.'
    ],
    '9': [
      '.###.',
      '#...#',
      '#...#',
      '.####',
      '....#',
      '#...#',
      '.###.'
    ]
  };

  // Pre-compile 5x7 float vectors (tightly cropped per glyph, matching bbox sampling)
  const DIGIT_TEMPLATES = {};
  Object.keys(DIGIT_TEMPLATES_RAW).forEach((ch) => {
    const rows = DIGIT_TEMPLATES_RAW[ch];
    let minX = 5, maxX = -1;
    for (let y = 0; y < 7; y++) {
      for (let x = 0; x < 5; x++) {
        if (rows[y][x] === '#') {
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
        }
      }
    }
    const tw = maxX - minX + 1;
    const vec = new Float32Array(35);
    // Resample tight template into 5x7 normalized space
    for (let y = 0; y < 7; y++) {
      for (let x = 0; x < 5; x++) {
        const sx = tw === 1 ? minX : minX + Math.round((x / 4) * (tw - 1));
        vec[y * 5 + x] = rows[y][sx] === '#' ? 1 : 0;
      }
    }
    DIGIT_TEMPLATES[ch] = { vec, aspect: tw / 7 };
  });

  // =========================================================================
  // 1. Pixel Color Classifiers & HUD Auto-Locator
  // =========================================================================
  function isExpLimePixel(r, g, b) {
    return r >= 120 && g >= 160 && b <= 100 && (g - b) >= 80 && (r - b) >= 50;
  }

  function isExpGrayPixel(r, g, b) {
    // MapleStory's unfilled EXP bar is semi-transparent dark gray/navy over the live map,
    // so tinted backgrounds (blue/purple/gold) show through with moderate saturation (up to ~65).
    const maxC = r > g ? (r > b ? r : b) : (g > b ? g : b);
    const minC = r < g ? (r < b ? r : b) : (g < b ? g : b);
    const lum = 0.299 * r + 0.587 * g + 0.114 * b;
    return lum >= 16 && lum <= 128 && maxC <= 152 && (maxC - minC) <= 68;
  }

  function isExpWhiteTextPixel(r, g, b) {
    const maxC = r > g ? (r > b ? r : b) : (g > b ? g : b);
    const minC = r < g ? (r < b ? r : b) : (g < b ? g : b);
    const sat = maxC - minC;
    return (minC - Math.max(0, sat - 45) * 0.55) >= 135;
  }

  function clamp(v, lo, hi) {
    return v < lo ? lo : (v > hi ? hi : v);
  }

  function clampRect(rect, frameW, frameH) {
    const x = clamp(Math.round(rect.x), 0, Math.max(0, frameW - 4));
    const y = clamp(Math.round(rect.y), 0, Math.max(0, frameH - 4));
    const w = clamp(Math.round(rect.w), 4, frameW - x);
    const h = clamp(Math.round(rect.h), 4, frameH - y);
    return { x, y, w, h };
  }

  function scanBandsForExpBar(data, w, h, yStart, yEnd, requireLime) {
    const stepX = w > 1600 ? 3 : 2;
    const samplesPerRow = Math.ceil(w / stepX);
    const rowScores = new Array(yEnd - yStart + 1);

    for (let y = yStart; y <= yEnd; y++) {
      let lime = 0;
      let gray = 0;
      let white = 0;
      const rowOff = y * w * 4;
      for (let x = 0; x < w; x += stepX) {
        const idx = rowOff + x * 4;
        const r = data[idx], g = data[idx + 1], b = data[idx + 2];
        if (isExpLimePixel(r, g, b)) lime++;
        else if (isExpGrayPixel(r, g, b)) gray++;
        else if (isExpWhiteTextPixel(r, g, b)) white++;
      }
      const totalBarRatio = (lime + gray + white) / samplesPerRow;
      const limeRatio = lime / samplesPerRow;
      const valid = requireLime
        ? (lime >= 8 && (lime + gray + white) >= Math.max(80, samplesPerRow * 0.30))
        : (gray >= Math.max(80, samplesPerRow * 0.30) && totalBarRatio >= 0.35);
      rowScores[y - yStart] = { y, lime, gray, white, limeRatio, totalBarRatio, valid };
    }

    // Group contiguous valid rows into candidate horizontal bands
    const bands = [];
    let cur = null;
    for (let i = 0; i < rowScores.length; i++) {
      const rs = rowScores[i];
      if (rs.valid) {
        if (!cur) {
          cur = { yTop: rs.y, yBot: rs.y, limeSum: rs.lime, graySum: rs.gray, totalSum: rs.lime + rs.gray + rs.white };
        } else {
          cur.yBot = rs.y;
          cur.limeSum += rs.lime;
          cur.graySum += rs.gray;
          cur.totalSum += rs.lime + rs.gray + rs.white;
        }
      } else if (cur) {
        bands.push(cur);
        cur = null;
      }
    }
    if (cur) bands.push(cur);

    // Filter plausible EXP bar heights (native 8~10px; scaled 6px..32px — excludes 4px mob HP bars!)
    const candidates = [];
    for (let i = 0; i < bands.length; i++) {
      const b = bands[i];
      const bh = b.yBot - b.yTop + 1;
      if (bh < 6 || bh > 32) continue;

      // Measure horizontal contiguous run along mid-row
      const midY = Math.floor((b.yTop + b.yBot) / 2);
      const yA = Math.max(b.yTop, midY - 1);
      const yB = Math.min(b.yBot, midY + 1);

      let bestRunStart = 0, bestRunEnd = 0, bestRunLen = 0;
      let runStart = -1, gap = 0, lastGoodX = -1;
      const maxGap = Math.max(24, Math.round(bh * 3.5));

      for (let x = 0; x < w; x++) {
        let hit = false;
        for (let yy = yA; yy <= yB; yy++) {
          const idx = (yy * w + x) * 4;
          const r = data[idx], g = data[idx + 1], bCh = data[idx + 2];
          if (isExpLimePixel(r, g, bCh) || isExpGrayPixel(r, g, bCh) || isExpWhiteTextPixel(r, g, bCh)) {
            hit = true;
            break;
          }
        }
        if (hit) {
          if (runStart === -1) runStart = x;
          lastGoodX = x;
          gap = 0;
        } else if (runStart !== -1) {
          gap++;
          if (gap > maxGap) {
            const len = lastGoodX - runStart + 1;
            if (len > bestRunLen) {
              bestRunLen = len;
              bestRunStart = runStart;
              bestRunEnd = lastGoodX;
            }
            runStart = -1;
            gap = 0;
          }
        }
      }
      if (runStart !== -1) {
        const len = lastGoodX - runStart + 1;
        if (len > bestRunLen) {
          bestRunLen = len;
          bestRunStart = runStart;
          bestRunEnd = lastGoodX;
        }
      }

      if (bestRunLen < Math.max(300, w * 0.35)) continue;

      // Verify dark 1px border just above or below (signature of MapleStory EXP bar)
      // Check both immediate edge (yTop-1 / yBot+1) and 2px out (handles 1px inner bevel highlight)
      let bestTopDark = 0, bestBotDark = 0;
      const topOffsets = [1, 2];
      for (let oi = 0; oi < topOffsets.length; oi++) {
        const cy = b.yTop - topOffsets[oi];
        if (cy < 0) continue;
        let hits = 0, tot = 0;
        for (let x = bestRunStart + 10; x < bestRunEnd - 10; x += 8) {
          const idx = (cy * w + x) * 4;
          const lum = 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
          tot++;
          if (lum < 95) hits++;
        }
        const ratio = tot > 0 ? hits / tot : 0;
        if (ratio > bestTopDark) bestTopDark = ratio;
      }
      const botOffsets = [1, 2];
      for (let oi = 0; oi < botOffsets.length; oi++) {
        const cy = b.yBot + botOffsets[oi];
        if (cy >= h) continue;
        let hits = 0, tot = 0;
        for (let x = bestRunStart + 10; x < bestRunEnd - 10; x += 8) {
          const idx = (cy * w + x) * 4;
          const lum = 0.299 * data[idx] + 0.587 * data[idx + 1] + 0.114 * data[idx + 2];
          tot++;
          if (lum < 95) hits++;
        }
        const ratio = tot > 0 ? hits / tot : 0;
        if (ratio > bestBotDark) bestBotDark = ratio;
      }
      const borderScore = (bestTopDark + bestBotDark) / 2;
      if (!requireLime && borderScore < 0.50) continue;

      // Measure left-aligned contiguous lime fill within [bestRunStart .. bestRunEnd]
      // Real MapleStory EXP bar ALWAYS fills contiguously from the LEFT edge (bestRunStart) rightward!
      // Golden skill effects / damage numbers in the middle of the map do NOT start solid at barX.
      let leftLimeEnd = bestRunStart - 1;
      let leftLimePx = 0;
      let leftGap = 0;
      const maxLeftGap = Math.max(10, Math.round(bh * 1.4));
      let startedLime = false;
      for (let x = bestRunStart; x <= bestRunEnd; x++) {
        let limeHit = false;
        let whiteHit = false;
        for (let yy = yA; yy <= yB; yy++) {
          const idx = (yy * w + x) * 4;
          const r = data[idx], g = data[idx + 1], bCh = data[idx + 2];
          if (isExpLimePixel(r, g, bCh)) { limeHit = true; break; }
          if (isExpWhiteTextPixel(r, g, bCh)) { whiteHit = true; }
        }
        if (limeHit) {
          if (!startedLime && (x - bestRunStart) <= Math.max(18, Math.round(bh * 2.2))) {
            startedLime = true;
          }
          if (startedLime) {
            leftLimePx++;
            leftLimeEnd = x;
            leftGap = 0;
          }
        } else if (startedLime) {
          // Allow small gap when white EXP text overlays the lime fill around 42%..58%
          if (!whiteHit) leftGap++;
          if (leftGap > maxLeftGap) break;
        } else if ((x - bestRunStart) > Math.max(20, Math.round(bh * 2.5))) {
          break;
        }
      }

      // Count total lime across entire bar to measure left-contiguity purity (filters scattered gold map FX!)
      let totalLimePx = 0;
      for (let x = bestRunStart; x <= bestRunEnd; x += 2) {
        for (let yy = yA; yy <= yB; yy++) {
          const idx = (yy * w + x) * 4;
          if (isExpLimePixel(data[idx], data[idx + 1], data[idx + 2])) {
            totalLimePx += 2;
            break;
          }
        }
      }

      const leftContiguousLime = startedLime && leftLimePx >= 8;
      const limeSpan = leftContiguousLime ? (leftLimeEnd - bestRunStart + 1) : 0;
      const leftLimePurity = leftContiguousLime && totalLimePx > 0
        ? Math.min(1, leftLimePx / Math.max(1, totalLimePx))
        : 0;
      const leftLimeDensity = leftContiguousLime ? (leftLimePx / Math.max(1, limeSpan)) : 0;

      // Reject mid-frame scattered yellow skill effects when requiring lime
      if (requireLime && (!leftContiguousLime || borderScore < 0.45 || leftLimePurity < 0.45)) continue;

      const fillRatio = leftContiguousLime
        ? clamp(((leftLimeEnd - bestRunStart) / Math.max(1, bestRunLen)) * 100, 0, 100)
        : 0;

      // Strong scoring: favors left-contiguous solid lime + crisp borders + full width + bottom-of-frame position
      const posNorm = b.yBot / h;
      const posBonus = posNorm * posNorm * 4.5;
      const widthScore = (bestRunLen / w) * 3.5;
      const borderBonus = borderScore * 3.0;
      const heightPenalty = bh > 16 ? (bh - 16) * 0.15 : 0;
      const limeBonus = leftContiguousLime
        ? (2.5 + leftLimePurity * 2.5 + leftLimeDensity * 1.5)
        : 0;
      const score = widthScore + posBonus + borderBonus + limeBonus - heightPenalty;

      candidates.push({
        barX: bestRunStart,
        barY: b.yTop,
        barW: bestRunLen,
        barH: bh,
        fillRatio,
        fillConfident: leftContiguousLime && leftLimePurity >= 0.72 && leftLimeDensity >= 0.60,
        borderScore,
        leftLimePurity,
        score
      });
    }

    if (!candidates.length) return null;
    candidates.sort((a, b) => b.score - a.score);
    return candidates[0];
  }

  function detectHudLayout(imageData, w, h, manualAdjust) {
    const data = imageData.data;
    const adj = Object.assign(
      { expDx: 0, expDy: 0, expDw: 0, charDx: 0, charDy: 0, charDw: 0 },
      manualAdjust || {}
    );

    // 1) Scan lower 65% for lime EXP bar (fastest & covers fullscreen, windowed, taskbar)
    const lowStart = Math.max(0, Math.floor(h * 0.35));
    let bar = scanBandsForExpBar(data, w, h, lowStart, h - 1, true);
    // 2) Fallback: scan top 35% (in case small game window is placed high on a huge monitor)
    if (!bar && lowStart > 20) {
      bar = scanBandsForExpBar(data, w, h, 0, lowStart + 20, true);
    }
    // 3) Fallback: 0.000% EXP (all dark-gray bar at bottom)
    if (!bar) {
      bar = scanBandsForExpBar(data, w, h, Math.max(0, Math.floor(h * 0.65)), h - 1, false);
    }

    const detected = Boolean(bar);
    if (!bar) {
      // Safe fallback geometry assuming standard bottom-aligned client
      bar = {
        barX: 2,
        barY: Math.max(0, h - 12),
        barW: Math.max(300, w - 4),
        barH: 8,
        fillRatio: null,
        fillConfident: false,
        borderScore: 0,
        score: 0
      };
    }

    const uiScale = clamp(bar.barH / 8.0, 0.75, 3.5);

    // EXP text ROI: tightly framed on the EXP bar (avoids MP bar / skill icons directly above)
    const baseExpW = Math.min(bar.barW * 0.54, Math.max(270 * uiScale, bar.barW * 0.28));
    const expW = clamp(baseExpW + adj.expDw, 120, w);
    const expPadY = Math.max(1, Math.round(1 * uiScale));
    const expH = Math.round(bar.barH + expPadY * 2);
    const expX = bar.barX + (bar.barW - expW) / 2 + adj.expDx;
    const expY = bar.barY - expPadY + adj.expDy;

    // Level + Nickname ROI: anchored immediately above left edge of EXP bar
    // In native 1x (barH=8), chat ends around barY-32, Lv.XXX Nickname box is barY-29 .. barY-6
    const baseCharW = Math.min(bar.barW * 0.30, Math.round(215 * uiScale));
    const charW = clamp(baseCharW + adj.charDw, 100, w);
    const charH = Math.round(23 * uiScale);
    const charX = Math.max(0, bar.barX - Math.ceil(1 * uiScale)) + adj.charDx;
    const charY = bar.barY - Math.round(29 * uiScale) + adj.charDy;

    return {
      detected,
      frameW: w,
      frameH: h,
      uiScale,
      bar,
      expRoi: clampRect({ x: expX, y: expY, w: expW, h: expH }, w, h),
      charRoi: clampRect({ x: charX, y: charY, w: charW, h: charH }, w, h)
    };
  }

  // =========================================================================
  // 2. MapleStory 5x7 Pixel Font EXP % Reader (Sub-Millisecond, Ultra-Accurate)
  // =========================================================================
  function extractWhiteMask(data, w, h, thr, satWeight) {
    const sw = typeof satWeight === 'number' ? satWeight : 0.45;
    const mask = new Uint8Array(w * h);
    for (let i = 0, p = 0; i < mask.length; i++, p += 4) {
      const r = data[p], g = data[p + 1], b = data[p + 2];
      const maxC = r > g ? (r > b ? r : b) : (g > b ? g : b);
      const minC = r < g ? (r < b ? r : b) : (g < b ? g : b);
      const sat = maxC - minC;
      // On yellow-green EXP bar, white font pixels stand out by having high B (minC)
      // On dark-gray unfilled bar, white font pixels stand out by high minC and low sat
      const score = minC - Math.max(0, sat - 55) * sw;
      mask[i] = score >= thr ? 1 : 0;
    }
    return mask;
  }

  function findTextVerticalBand(mask, w, h) {
    const rowCounts = new Int32Array(h);
    for (let y = 0; y < h; y++) {
      let c = 0;
      const off = y * w;
      for (let x = 0; x < w; x++) c += mask[off + x];
      rowCounts[y] = c;
    }
    // Find best contiguous vertical band of height 5..26px, favoring center of EXP bar
    const midY = (h - 1) / 2;
    let bestBand = null;
    let bestScore = 0;
    let y = 0;
    while (y < h) {
      if (rowCounts[y] >= 4) {
        const y0 = y;
        let mass = 0;
        while (y < h && rowCounts[y] >= 4) {
          mass += rowCounts[y];
          y++;
        }
        const y1 = y - 1;
        const bh = y1 - y0 + 1;
        if (bh >= 5 && bh <= 26) {
          const centerDist = Math.abs(((y0 + y1) / 2) - midY) / Math.max(1, h);
          const sc = mass * (1.2 - centerDist);
          if (sc > bestScore) {
            bestScore = sc;
            bestBand = { y0, y1, h: bh };
          }
        }
      } else {
        y++;
      }
    }
    return bestBand;
  }

  function segmentGlyphColumns(mask, w, y0, y1) {
    const textH = y1 - y0 + 1;
    const colCounts = new Int32Array(w);
    for (let x = 0; x < w; x++) {
      let c = 0;
      for (let y = y0; y <= y1; y++) c += mask[y * w + x];
      colCounts[x] = c;
    }

    const rawRuns = [];
    let x = 0;
    while (x < w) {
      if (colCounts[x] > 0) {
        const x0 = x;
        while (x < w && colCounts[x] > 0) x++;
        const x1 = x - 1;
        // Tight vertical bounds within [y0..y1]
        let gy0 = y1, gy1 = y0, mass = 0;
        for (let yy = y0; yy <= y1; yy++) {
          for (let xx = x0; xx <= x1; xx++) {
            if (mask[yy * w + xx]) {
              if (yy < gy0) gy0 = yy;
              if (yy > gy1) gy1 = yy;
              mass++;
            }
          }
        }
        rawRuns.push({ x0, x1, y0: gy0, y1: gy1, w: x1 - x0 + 1, h: gy1 - gy0 + 1, mass });
      } else {
        x++;
      }
    }

    // Drop tiny stray noise specks far above baseline
    return rawRuns.filter((g) => {
      if (g.mass <= 1 && g.y1 < y1 - Math.max(1, Math.round(textH * 0.25))) return false;
      return true;
    });
  }

  function sampleGlyphTo5x7(src, w, glyph, scaleInv = 1) {
    const vec = new Float32Array(35);
    const gw = glyph.w;
    const gh = glyph.h;
    for (let ty = 0; ty < 7; ty++) {
      const sy0 = glyph.y0 + (ty / 7) * gh;
      const sy1 = glyph.y0 + ((ty + 1) / 7) * gh;
      const iy0 = Math.floor(sy0);
      const iy1 = Math.max(iy0, Math.ceil(sy1) - 1);
      for (let tx = 0; tx < 5; tx++) {
        const sx0 = glyph.x0 + (tx / 5) * gw;
        const sx1 = glyph.x0 + ((tx + 1) / 5) * gw;
        const ix0 = Math.floor(sx0);
        const ix1 = Math.max(ix0, Math.ceil(sx1) - 1);
        let sum = 0, cnt = 0;
        for (let yy = iy0; yy <= iy1; yy++) {
          for (let xx = ix0; xx <= ix1; xx++) {
            sum += src[yy * w + xx] * scaleInv;
            cnt++;
          }
        }
        vec[ty * 5 + tx] = cnt > 0 ? sum / cnt : 0;
      }
    }
    if (scaleInv < 1) {
      let mx = 0;
      for (let i = 0; i < 35; i++) if (vec[i] > mx) mx = vec[i];
      if (mx > 0.15) {
        const invMx = 1 / mx;
        for (let i = 0; i < 35; i++) vec[i] = Math.min(1, vec[i] * invMx);
      }
    }
    return vec;
  }

  function matchDigitGlyph(mask, w, glyph, textH, textY1, grayNorm = null) {
    const aspect = glyph.w / Math.max(1, textH);
    const hRatio = glyph.h / Math.max(1, textH);

    // Period / decimal dot: small and near bottom baseline
    if (hRatio <= 0.44 && glyph.w <= Math.max(3, textH * 0.45) && glyph.y1 >= textY1 - Math.max(1, Math.round(textH * 0.28))) {
      return { ch: '.', score: 0.96, margin: 0.5 };
    }
    if (hRatio < 0.68) return null;

    // Very narrow tall glyph -> likely '1' (or bracket, filtered before calling)
    if (aspect <= 0.42) {
      // Distinguish '1' (has top-left serif at row 1, solid right spine) vs '[' or ']'
      const v = sampleGlyphTo5x7(mask, w, glyph, 1);
      const rightSpine = (v[4] + v[9] + v[14] + v[19] + v[24] + v[29] + v[34]) / 7;
      const leftTop = v[0];
      const leftBot = v[30];
      if (rightSpine >= 0.7 && leftBot < 0.5 && (leftTop < 0.5 || v[5] >= 0.5)) {
        return { ch: '1', score: 0.92, margin: 0.3 };
      }
    }

    // Blend binary mask with normalized grayscale when available so anti-aliased strokes (e.g. '8' vs '6') stay crisp
    const binVec = sampleGlyphTo5x7(mask, w, glyph, 1);
    const vec = grayNorm ? sampleGlyphTo5x7(grayNorm, w, glyph, 1 / 255) : binVec;
    if (grayNorm) {
      for (let i = 0; i < 35; i++) vec[i] = binVec[i] * 0.45 + vec[i] * 0.55;
    }
    let vecNormSq = 0;
    for (let i = 0; i < 35; i++) vecNormSq += vec[i] * vec[i];
    const vecNorm = Math.sqrt(vecNormSq) || 1;

    let bestCh = null;
    let bestScore = -1;
    let secondScore = -1;

    const digits = Object.keys(DIGIT_TEMPLATES);
    for (let di = 0; di < digits.length; di++) {
      const ch = digits[di];
      const tpl = DIGIT_TEMPLATES[ch];
      // Strong aspect penalty for '1' vs wide digits
      if (ch === '1' && aspect > 0.52) continue;
      if (ch !== '1' && aspect < 0.40) continue;

      let dot = 0, tplNormSq = 0, agree = 0;
      for (let i = 0; i < 35; i++) {
        const a = vec[i];
        const b = tpl.vec[i];
        dot += a * b;
        tplNormSq += b * b;
        agree += 1 - Math.abs(a - b);
      }
      const cos = dot / (vecNorm * (Math.sqrt(tplNormSq) || 1));
      const pixAgree = agree / 35;
      const score = cos * 0.55 + pixAgree * 0.45;
      if (score > bestScore) {
        secondScore = bestScore;
        bestScore = score;
        bestCh = ch;
      } else if (score > secondScore) {
        secondScore = score;
      }
    }

    return { ch: bestCh, score: bestScore, margin: bestScore - Math.max(0, secondScore) };
  }

  function isOpeningBracket(mask, w, g, textH) {
    const aspect = g.w / Math.max(1, textH);
    const hRatio = g.h / Math.max(1, textH);
    if (hRatio < 0.70 || aspect > 0.54) return false;
    let leftCol = 0, rightCol = 0;
    for (let y = g.y0; y <= g.y1; y++) {
      leftCol += mask[y * w + g.x0];
      rightCol += mask[y * w + g.x1];
    }
    const rightTop = mask[g.y0 * w + g.x1] || (g.y0 + 1 <= g.y1 ? mask[(g.y0 + 1) * w + g.x1] : 0);
    const rightBot = mask[g.y1 * w + g.x1] || (g.y1 - 1 >= g.y0 ? mask[(g.y1 - 1) * w + g.x1] : 0);
    const midY = Math.floor((g.y0 + g.y1) / 2);
    const rightMid = mask[midY * w + g.x1];
    return (leftCol / g.h) >= 0.72 && (rightTop > 0 || rightBot > 0) && (rightMid === 0 || leftCol >= rightCol * 1.45);
  }

  function isClosingBracket(mask, w, g, textH) {
    const aspect = g.w / Math.max(1, textH);
    const hRatio = g.h / Math.max(1, textH);
    if (hRatio < 0.70 || aspect > 0.54) return false;
    let leftCol = 0, rightCol = 0;
    for (let y = g.y0; y <= g.y1; y++) {
      leftCol += mask[y * w + g.x0];
      rightCol += mask[y * w + g.x1];
    }
    const leftTop = mask[g.y0 * w + g.x0] || (g.y0 + 1 <= g.y1 ? mask[(g.y0 + 1) * w + g.x0] : 0);
    const leftBot = mask[g.y1 * w + g.x0] || (g.y1 - 1 >= g.y0 ? mask[(g.y1 - 1) * w + g.x0] : 0);
    const midY = Math.floor((g.y0 + g.y1) / 2);
    const leftMid = mask[midY * w + g.x0];
    return (rightCol / g.h) >= 0.72 && (leftTop > 0 || leftBot > 0) && (leftMid === 0 || rightCol >= leftCol * 1.45);
  }

  function isPercentSign(mask, w, g, textH) {
    const aspect = g.w / Math.max(1, textH);
    const hRatio = g.h / Math.max(1, textH);
    // MapleStory '%' is roughly square (7x7 -> aspect ~0.72..1.65)
    if (hRatio < 0.65 || aspect < 0.72 || aspect > 1.65) return false;
    // Check diagonal slash + top-left & bottom-right presence
    const v = sampleGlyphTo5x7(mask, w, g);
    const diag = v[4] + v[8] + v[12] + v[17] + v[22] + v[26] + v[30];
    const tl = v[0] + v[1] + v[5] + v[6] + v[10] + v[11];
    const br = v[23] + v[24] + v[28] + v[29] + v[33] + v[34];
    return diag >= 1.2 && tl >= 0.4 && br >= 0.4;
  }

  function mergeCloseSmallFragmentsForPercent(glyphs, textH) {
    // At higher thresholds or non-integer scaling, '%' (0 / 0) can occasionally split into 2-3 adjacent pieces
    // right before ']'. Merge two adjacent fragments if combined width matches '%' (~0.8..1.45 * textH).
    const out = [];
    for (let i = 0; i < glyphs.length; i++) {
      out.push(glyphs[i]);
    }
    return out;
  }

  function computeAdaptiveExpNorm(data, w, h) {
    const sig = new Float32Array(w * h);
    const isLimeCol = new Uint8Array(w);
    const trimY = h >= 14 ? 2 : (h >= 10 ? 1 : 0);
    const interiorY0 = Math.min(h - 1, Math.max(trimY, Math.round(h * 0.16)));
    const interiorY1 = Math.max(interiorY0, h - 1 - Math.max(trimY, Math.round(h * 0.16)));

    // 1) Classify lime-backed vs dark-backed columns & compute saturation-aware white-text signal
    for (let x = 0; x < w; x++) {
      let limeHits = 0;
      for (let y = 0; y < h; y++) {
        const p = (y * w + x) * 4;
        const r = data[p], g = data[p + 1], b = data[p + 2];
        const maxC = r > g ? (r > b ? r : b) : (g > b ? g : b);
        const minC = r < g ? (r < b ? r : b) : (g < b ? g : b);
        const sat = maxC - minC;
        if (y >= interiorY0 && y <= interiorY1 && g >= 130 && r >= 100 && (g - b) >= 65 && (r - b) >= 40) {
          limeHits++;
        }
        // Suppress bright yellow-green bar gloss & vertical fill-tip spark without starving anti-aliased white text
        const limeGlowPenalty = (g > b + 45 && r > b + 30)
          ? Math.max(0, sat - 35) * 0.55
          : Math.max(0, sat - 55) * 0.20;
        sig[y * w + x] = Math.max(0, minC - limeGlowPenalty);
      }
      if (limeHits >= 2) isLimeCol[x] = 1;
    }

    // Bridge isolated 1-2px gaps where a vertical white glyph stroke temporarily covers the lime fill
    const smoothLime = new Uint8Array(isLimeCol);
    for (let x = 2; x < w - 2; x++) {
      if (!isLimeCol[x]) {
        const leftLime = isLimeCol[x - 1] || isLimeCol[x - 2];
        const rightLime = isLimeCol[x + 1] || isLimeCol[x + 2];
        if (leftLime && rightLime) smoothLime[x] = 1;
      }
    }

    // 2) Row-aware background subtraction separately for lime vs dark columns
    // Cancels horizontal top/bottom bevel highlights AND dark-bar map bleed cleanly!
    const limeRowBg = new Float32Array(h);
    const darkRowBg = new Float32Array(h);
    for (let y = 0; y < h; y++) {
      const lVals = [];
      const dVals = [];
      for (let x = 0; x < w; x++) {
        const v = sig[y * w + x];
        if (smoothLime[x]) lVals.push(v);
        else dVals.push(v);
      }
      lVals.sort((a, b) => a - b);
      dVals.sort((a, b) => a - b);
      limeRowBg[y] = lVals.length >= 6 ? lVals[Math.floor(lVals.length * 0.35)] : 15;
      darkRowBg[y] = dVals.length >= 6 ? dVals[Math.floor(dVals.length * 0.35)] : 50;
    }

    const diff = new Float32Array(w * h);
    const limeColMax = [];
    const darkColMax = [];
    for (let x = 0; x < w; x++) {
      const isL = smoothLime[x] === 1;
      let cMax = 0;
      for (let y = 0; y < h; y++) {
        const bg = isL ? limeRowBg[y] : darkRowBg[y];
        const dVal = Math.max(0, sig[y * w + x] - bg);
        diff[y * w + x] = dVal;
        if (y >= interiorY0 && y <= interiorY1 && dVal > cMax) cMax = dVal;
      }
      if (cMax >= 40) {
        if (isL) limeColMax.push(cMax);
        else darkColMax.push(cMax);
      }
    }

    // Use 65th percentile of text-bearing columns so a 2px bright fill-tip spark never inflates limeFg
    const pctAt = (arr, q, fallback) => {
      if (!arr.length) return fallback;
      arr.sort((a, b) => a - b);
      return arr[Math.min(arr.length - 1, Math.floor(arr.length * q))];
    };
    const limeFg = Math.max(55, pctAt(limeColMax, 0.65, 130));
    const darkFg = Math.max(70, pctAt(darkColMax, 0.72, 185));

    const norm = new Uint8Array(w * h);
    for (let x = 0; x < w; x++) {
      const fg = smoothLime[x] ? limeFg : darkFg;
      for (let y = 0; y < h; y++) {
        if (y < trimY || y >= h - trimY) {
          norm[y * w + x] = 0;
          continue;
        }
        norm[y * w + x] = Math.round(clamp((diff[y * w + x] / fg) * 255, 0, 255));
      }
    }
    return norm;
  }

  function parseExpPercentAtThreshold(data, w, h, thr, satWeight) {
    const mask = extractWhiteMask(data, w, h, thr, satWeight);
    return parseExpPercentFromMask(mask, w, h, thr);
  }

  function parseExpPercentFromMask(mask, w, h, thr, grayNorm = null) {
    const band = findTextVerticalBand(mask, w, h);
    if (!band) return null;

    const glyphs = mergeCloseSmallFragmentsForPercent(segmentGlyphColumns(mask, w, band.y0, band.y1), band.h);
    if (glyphs.length < 5) return null;

    // Locate rightmost '%' or ']' anchor
    let pctEndIdx = -1;
    for (let i = glyphs.length - 1; i >= 4; i--) {
      if (isPercentSign(mask, w, glyphs[i], band.h)) {
        pctEndIdx = i;
        break;
      }
      if (i >= 5 && isClosingBracket(mask, w, glyphs[i], band.h)) {
        if (isPercentSign(mask, w, glyphs[i - 1], band.h)) {
          pctEndIdx = i - 1;
          break;
        }
        // Check if '%' was split into 2 adjacent glyphs right before ']'
        if (i >= 6) {
          const gA = glyphs[i - 2], gB = glyphs[i - 1];
          const combW = gB.x1 - gA.x0 + 1;
          const comb = {
            x0: gA.x0, x1: gB.x1,
            y0: Math.min(gA.y0, gB.y0), y1: Math.max(gA.y1, gB.y1),
            w: combW, h: Math.max(gA.y1, gB.y1) - Math.min(gA.y0, gB.y0) + 1,
            mass: gA.mass + gB.mass
          };
          if (combW <= band.h * 1.55 && isPercentSign(mask, w, comb, band.h)) {
            pctEndIdx = i - 2;
            break;
          }
        }
      }
    }
    if (pctEndIdx < 4) return null;

    // Find '[' before pctEndIdx (typically 5..7 glyphs left: e.g. [84.750%] -> 6 glyphs between '[' and '%')
    let openIdx = -1;
    for (let i = pctEndIdx - 4; i >= Math.max(0, pctEndIdx - 8); i--) {
      if (isOpeningBracket(mask, w, glyphs[i], band.h)) {
        openIdx = i;
        break;
      }
    }

    // If '[' wasn't cleanly detected (e.g. clipped), take the contiguous group ending at pctEndIdx
    // separated by a space gap from the raw EXP digits on the left
    if (openIdx === -1) {
      let start = pctEndIdx - 1;
      const spaceGap = Math.max(3, Math.round(band.h * 0.55));
      while (start > 0 && (pctEndIdx - start) < 7) {
        const gap = glyphs[start].x0 - glyphs[start - 1].x1 - 1;
        if (gap > spaceGap) break;
        start--;
      }
      openIdx = start - 1;
    }

    const inner = glyphs.slice(openIdx + 1, pctEndIdx);
    // Valid glyph counts inside [...%]:
    // - With visible '.' dot: D.DDD (5), DD.DDD (6), D.DD (4), DD.DD (5)
    // - When 1px '.' dot is softened by compression/scaling: DDDD (4) or DDDDD (5) with wider gap before last 3 digits
    if (inner.length < 4 || inner.length > 6) return null;

    const parsedItems = [];
    let minScore = 1.0;
    let minMargin = 1.0;
    let sumScore = 0;

    for (let i = 0; i < inner.length; i++) {
      const m = matchDigitGlyph(mask, w, inner[i], band.h, band.y1, grayNorm);
      if (!m || !m.ch) return null;
      parsedItems.push({ ch: m.ch, score: m.score, margin: m.margin, g: inner[i] });
      if (m.score < minScore) minScore = m.score;
      if (typeof m.margin === 'number' && m.margin < minMargin) minMargin = m.margin;
      sumScore += m.score;
    }

    let str = parsedItems.map((it) => it.ch).join('');

    // If no explicit '.' glyph survived compression/scaling, infer decimal before last 3 digits
    // (MapleStory GMS EXP bar ALWAYS displays 3 decimal places: [X.XXX%] or [XX.XXX%])
    if (/^\d{4,5}$/.test(str)) {
      const splitIdx = str.length - 3; // gap between inner[splitIdx - 1] and inner[splitIdx]
      const decGap = parsedItems[splitIdx].g.x0 - parsedItems[splitIdx - 1].g.x1 - 1;
      const otherGaps = [];
      for (let i = 1; i < parsedItems.length; i++) {
        if (i !== splitIdx) {
          otherGaps.push(parsedItems[i].g.x0 - parsedItems[i - 1].g.x1 - 1);
        }
      }
      const maxOtherGap = otherGaps.length ? Math.max(...otherGaps) : 0;
      // Confirm the decimal slot has a wider gap than normal inter-digit spacing (where '.' lives)
      if (decGap >= Math.max(2, maxOtherGap + 1)) {
        str = str.slice(0, splitIdx) + '.' + str.slice(splitIdx);
      } else {
        return null;
      }
    }

    if (!/^\d{1,2}\.\d{2,3}$/.test(str)) return null;
    const val = parseFloat(str);
    if (isNaN(val) || val < 0 || val > 99.999) return null;

    return {
      percent: Math.round(val * 1000) / 1000,
      rawText: `[${str}%]`,
      confidence: sumScore / inner.length,
      minDigitScore: minScore,
      minMargin,
      threshold: thr,
      method: 'bitmap'
    };
  }

  function parseExpPercentBitmap(imageData, w, h, expectedFillRatio) {
    const data = imageData.data;
    const hasFillRef = typeof expectedFillRatio === 'number' && !isNaN(expectedFillRatio);
    let best = null;
    let bestRank = -999;

    const consider = (res, bonus = 0) => {
      if (!res) return;
      const marginTerm = typeof res.minMargin === 'number' ? Math.min(0.25, Math.max(0, res.minMargin)) * 0.45 : 0;
      let rank = res.minDigitScore * 0.60 + res.confidence * 0.30 + marginTerm + bonus;
      if (hasFillRef) {
        const diff = Math.abs(res.percent - expectedFillRatio);
        if (diff <= 6.0) rank += 0.25;
        else if (diff > 12.0 && res.percent > 3 && res.percent < 97) rank -= 0.40;
      }
      if (rank > bestRank) {
        bestRank = rank;
        best = res;
      }
    };

    // 1) Adaptive lime/dark normalized thresholds (handles 40%~60% split-background EXP text & DPI scaling cleanly!)
    const norm = computeAdaptiveExpNorm(data, w, h);
    const normThresholds = [110, 125, 140, 95, 155, 170];
    const tmpMask = new Uint8Array(w * h);
    for (let ti = 0; ti < normThresholds.length; ti++) {
      const t = normThresholds[ti];
      for (let i = 0; i < tmpMask.length; i++) tmpMask[i] = norm[i] >= t ? 1 : 0;
      consider(parseExpPercentFromMask(tmpMask, w, h, t, norm), 0.02);
    }

    // 2) Direct raw thresholds (preserves exact crispness on uniform native 1x captures)
    let peakScore = 0;
    for (let i = 0, p = 0; i < w * h; i++, p += 4) {
      const r = data[p], g = data[p + 1], b = data[p + 2];
      const maxC = r > g ? (r > b ? r : b) : (g > b ? g : b);
      const minC = r < g ? (r < b ? r : b) : (g < b ? g : b);
      const sat = maxC - minC;
      const sc = minC - Math.max(0, sat - 55) * 0.35;
      if (sc > peakScore) peakScore = sc;
    }
    const ratio = peakScore > 40 ? Math.min(1.0, peakScore / 215) : 1.0;
    const configs = [
      { thr: Math.round(145 * ratio), sw: 0.45 * ratio },
      { thr: Math.round(130 * ratio), sw: 0.40 * ratio },
      { thr: Math.round(115 * ratio), sw: 0.35 * ratio },
      { thr: Math.round(160 * ratio), sw: 0.45 * ratio },
      { thr: Math.round(96 * ratio), sw: 0.25 * ratio },
      { thr: Math.round(80 * ratio), sw: 0.18 * ratio }
    ];
    for (let i = 0; i < configs.length; i++) {
      consider(parseExpPercentAtThreshold(data, w, h, configs[i].thr, configs[i].sw), 0);
    }
    return best;
  }

  // =========================================================================
  // 3. Canvas Preprocessing for Tesseract OCR & Visual Fingerprint
  // =========================================================================
  function createExpOcrCanvas(imageData, w, h) {
    const scale = clamp(Math.round(44 / Math.max(8, h)), 2, 4);
    const pad = 18;
    const norm = computeAdaptiveExpNorm(imageData.data, w, h);
    const lowCut = 52;
    const highCut = 210;

    const tmp = document.createElement('canvas');
    tmp.width = w;
    tmp.height = h;
    const tctx = tmp.getContext('2d');
    const out = tctx.createImageData(w, h);
    for (let i = 0, p = 0; i < w * h; i++, p += 4) {
      const fg = clamp((norm[i] - lowCut) / (highCut - lowCut), 0, 1);
      const v = Math.round(255 * (1 - fg));
      out.data[p] = v;
      out.data[p + 1] = v;
      out.data[p + 2] = v;
      out.data[p + 3] = 255;
    }
    tctx.putImageData(out, 0, 0);

    const canvas = document.createElement('canvas');
    canvas.width = w * scale + pad * 2;
    canvas.height = h * scale + pad * 2;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(tmp, pad, pad, w * scale, h * scale);
    return canvas;
  }

  function preprocessCharRoi(imageData, w, h) {
    const data = imageData.data;
    // Estimate dark background luminance (median of lower 60% of pixels)
    const hist = new Int32Array(256);
    const total = w * h;
    for (let i = 0, p = 0; i < total; i++, p += 4) {
      const lum = Math.round(0.299 * data[p] + 0.587 * data[p + 1] + 0.114 * data[p + 2]);
      hist[clamp(lum, 0, 255)]++;
    }
    let acc = 0, bgLum = 65;
    for (let v = 0; v < 256; v++) {
      acc += hist[v];
      if (acc >= total * 0.45) {
        bgLum = v;
        break;
      }
    }
    const lowCut = clamp(bgLum + 42, 92, 150);
    const highCut = 232;

    // Build smooth anti-aliased black-on-white image AND binary mask for fingerprint
    const bin = new Uint8Array(total);
    let minX = w, maxX = -1, minY = h, maxY = -1, inkCount = 0;

    const tmp = document.createElement('canvas');
    tmp.width = w;
    tmp.height = h;
    const tctx = tmp.getContext('2d');
    const out = tctx.createImageData(w, h);

    for (let y = 0; y < h; y++) {
      for (let x = 0; x < w; x++) {
        const i = y * w + x;
        const p = i * 4;
        const r = data[p], g = data[p + 1], b = data[p + 2];
        const maxC = r > g ? (r > b ? r : b) : (g > b ? g : b);
        const minC = r < g ? (r < b ? r : b) : (g < b ? g : b);
        const sat = maxC - minC;
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        // White text on dark navy box has high lum and low saturation
        const adjLum = lum - Math.max(0, sat - 35) * 0.55;
        const fg = clamp((adjLum - lowCut) / Math.max(1, highCut - lowCut), 0, 1);
        const gray = Math.round(255 * (1 - fg));
        out.data[p] = gray;
        out.data[p + 1] = gray;
        out.data[p + 2] = gray;
        out.data[p + 3] = 255;

        if (fg >= 0.42) {
          bin[i] = 1;
          inkCount++;
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }
    tctx.putImageData(out, 0, 0);

    // 3x upscaled padded canvas for crisp Tesseract LSTM recognition
    const scale = 3;
    const pad = 18;
    const canvas = document.createElement('canvas');
    canvas.width = w * scale + pad * 2;
    canvas.height = h * scale + pad * 2;
    const ctx = canvas.getContext('2d');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, canvas.width, canvas.height);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(tmp, pad, pad, w * scale, h * scale);

    // Build normalized 64x16 visual fingerprint from tight text bounding box
    const fpW = 64, fpH = 16;
    const fp = new Uint8Array(fpW * fpH);
    if (inkCount >= 20 && maxX > minX + 10 && maxY > minY + 4) {
      const bw = maxX - minX + 1;
      const bh = maxY - minY + 1;
      for (let fy = 0; fy < fpH; fy++) {
        const sy = minY + Math.min(bh - 1, Math.floor((fy / fpH) * bh));
        for (let fx = 0; fx < fpW; fx++) {
          const sx = minX + Math.min(bw - 1, Math.floor((fx / fpW) * bw));
          fp[fy * fpW + fx] = bin[sy * w + sx];
        }
      }
    }

    return {
      canvas,
      fingerprint: fp,
      inkCount,
      hasText: inkCount >= 20 && maxX > minX + 12
    };
  }

  function compareFingerprints(fpA, fpB) {
    if (!fpA || !fpB || fpA.length !== fpB.length) return 0;
    let inter = 0, union = 0, matchAll = 0;
    for (let i = 0; i < fpA.length; i++) {
      const a = fpA[i], b = fpB[i];
      if (a === b) matchAll++;
      if (a || b) {
        union++;
        if (a && b) inter++;
      }
    }
    if (union < 15) return 0;
    const iou = inter / union;
    const acc = matchAll / fpA.length;
    return iou * 0.65 + acc * 0.35;
  }

  // =========================================================================
  // 4. Text Parsers & Nickname Matcher
  // =========================================================================
  function parseExpPercentFromOcr(text, expectedFillRatio) {
    if (!text) return null;
    const cleaned = String(text).replace(/\s+/g, ' ').trim();
    // 1) Prefer bracketed [XX.XXX%] or [XX XXX%] (when 1px dot is dropped by OCR)
    let m = cleaned.match(/[\[\(\{]\s*(\d{1,2})\s*[.,\s]\s*(\d{2,3})\s*%\s*[\]\)\}]?/);
    if (!m) {
      m = cleaned.match(/(\d{1,2})\s*[.,]\s*(\d{2,3})\s*%/);
    }
    const pickBestFillCandidate = (rawInt, rawFrac, maxDiff) => {
      const cands = [];
      if (/^\d{1,2}$/.test(rawInt)) {
        cands.push([rawInt, rawFrac, parseFloat(`${rawInt}.${rawFrac}`)]);
      }
      if (/^[1Il|]\d{1,2}$/.test(rawInt)) {
        const stripped = rawInt.slice(1);
        cands.push([stripped, rawFrac, parseFloat(`${stripped}.${rawFrac}`)]);
      }
      const hasFill = typeof expectedFillRatio === 'number' && !isNaN(expectedFillRatio);
      let best = null;
      let bestDiff = Infinity;
      for (let i = 0; i < cands.length; i++) {
        const [iStr, fStr, val] = cands[i];
        if (isNaN(val) || val < 0 || val > 99.999) continue;
        if (!hasFill) {
          if (i === 0) return [null, iStr, fStr];
          continue;
        }
        const diff = Math.abs(val - expectedFillRatio);
        if (diff <= maxDiff && diff < bestDiff) {
          bestDiff = diff;
          best = [null, iStr, fStr];
        }
      }
      return best;
    };

    // 1b) Common Tesseract misread of '[' as '1'/'I'/'l'/'|' with dropped 1px dot: "153 938%]" or "14 235%]"
    if (!m) {
      const m1b = cleaned.match(/(?:^|\s)([1Il|]?\d{1,2})\s*[.,\s]\s*(\d{3})\s*%\s*[\]\)\}]?\s*$/);
      if (m1b) {
        m = pickBestFillCandidate(m1b[1], m1b[2], 6.0);
      }
    }
    // 2) Fallback for DPI-blurred '%' or '[' misread (verified strictly against bar fill ratio!)
    if (!m && typeof expectedFillRatio === 'number' && !isNaN(expectedFillRatio)) {
      const m2a = cleaned.match(/[\[\(\{]\s*(\d{1,2})\s*[.,\s]\s*(\d{3})/);
      if (m2a) {
        m = pickBestFillCandidate(m2a[1], m2a[2], 5.0);
      } else {
        const m2b = cleaned.match(/(?:^|\s)([1Il|]?\d{1,2})\s*[.,\s]\s*(\d{3})\s*[%\]\)\}]*\s*$/);
        if (m2b) m = pickBestFillCandidate(m2b[1], m2b[2], 5.0);
      }
    }
    if (!m) return null;
    const val = parseFloat(`${m[1]}.${m[2]}`);
    if (isNaN(val) || val < 0 || val > 99.999) return null;
    return {
      percent: Math.round(val * 1000) / 1000,
      rawText: `[${m[1]}.${m[2]}%]`,
      confidence: 0.78,
      minDigitScore: 0.78,
      method: 'ocr'
    };
  }

  function parseLevelAndNickname(text) {
    if (!text) return { level: null, nickname: '', rawText: '' };
    const raw = String(text).replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
    if (!raw) return { level: null, nickname: '', rawText: '' };

    // Match "Lv.285 MapleHero" / "LV. 285 MapleHero" / "Lv285 MapleHero"
    let m = raw.match(/L[vyi1]\s*[.,:;']?\s*(\d{2,3})\s+([A-Za-z0-9가-힣_-]{2,20})/i);
    if (!m) {
      // Fallback when space between level and nick is dropped: "Lv.285MapleHero"
      m = raw.match(/L[vyi1]\s*[.,:;']?\s*(\d{3})([A-Za-z가-힣][A-Za-z0-9가-힣_-]{1,19})/i);
    }
    if (!m) {
      // Fallback: leading 3-digit level followed by nickname
      m = raw.match(/(?:^|\s)(2\d{2})\s+([A-Za-z가-힣][A-Za-z0-9가-힣_-]{2,19})/);
    }
    if (!m) {
      // Check level only
      const lvOnly = raw.match(/L[vyi1]\s*[.,:;']?\s*(\d{2,3})/i);
      return {
        level: lvOnly ? parseInt(lvOnly[1], 10) : null,
        nickname: '',
        rawText: raw
      };
    }

    const level = parseInt(m[1], 10);
    const nickname = m[2].replace(/[.,:;'"|]+$/g, '').trim();
    return {
      level: isNaN(level) ? null : level,
      nickname,
      rawText: raw
    };
  }

  function normalizeNickForCompare(nick) {
    return String(nick || '')
      .trim()
      .toLowerCase()
      .replace(/[il|]/g, '1')
      .replace(/o/g, '0');
  }

  function levenshtein(a, b) {
    const m = a.length, n = b.length;
    if (m === 0) return n;
    if (n === 0) return m;
    const dp = new Int32Array(n + 1);
    for (let j = 0; j <= n; j++) dp[j] = j;
    for (let i = 1; i <= m; i++) {
      let prev = dp[0];
      dp[0] = i;
      for (let j = 1; j <= n; j++) {
        const tmp = dp[j];
        const cost = a.charCodeAt(i - 1) === b.charCodeAt(j - 1) ? 0 : 1;
        dp[j] = Math.min(dp[j] + 1, dp[j - 1] + 1, prev + cost);
        prev = tmp;
      }
    }
    return dp[n];
  }

  function compareNicknames(lockedNick, detectedNick, lockedFp, detectedFp) {
    const aRaw = String(lockedNick || '').trim();
    const bRaw = String(detectedNick || '').trim();
    if (!aRaw || !bRaw) return { match: false, reason: 'empty', textSim: 0, visualSim: 0 };

    // Exact case-insensitive match
    if (aRaw.toLowerCase() === bRaw.toLowerCase()) {
      return { match: true, reason: 'exact', textSim: 1, visualSim: compareFingerprints(lockedFp, detectedFp) };
    }

    // Strict digit check: "Player1" vs "Player2" MUST never match
    const aDigits = aRaw.replace(/[^0-9]/g, '');
    const bDigits = bRaw.replace(/[^0-9]/g, '');
    if (aDigits !== bDigits) {
      return { match: false, reason: 'digit-mismatch', textSim: 0, visualSim: compareFingerprints(lockedFp, detectedFp) };
    }

    const aNorm = normalizeNickForCompare(aRaw);
    const bNorm = normalizeNickForCompare(bRaw);
    const maxLen = Math.max(aNorm.length, bNorm.length);
    const dist = levenshtein(aNorm, bNorm);
    const textSim = 1 - dist / Math.max(1, maxLen);
    const visualSim = compareFingerprints(lockedFp, detectedFp);

    // Allow at most 1 OCR glitch char on longer nicknames (>=6 chars) and same-ish length
    const lenDiff = Math.abs(aRaw.length - bRaw.length);
    if (dist === 0) {
      return { match: true, reason: 'confusable-norm', textSim: 1, visualSim };
    }
    if (maxLen >= 6 && dist <= 1 && lenDiff <= 1) {
      return { match: true, reason: 'fuzzy-1char', textSim, visualSim };
    }
    if (maxLen >= 8 && dist <= 2 && lenDiff <= 1 && visualSim >= 0.84) {
      return { match: true, reason: 'visual-confirmed', textSim, visualSim };
    }

    return { match: false, reason: 'different-char', textSim, visualSim };
  }

  // =========================================================================
  // 5. Anti-Glitch Stability & Monotonic State Machine
  // =========================================================================
  function matchesSavedCharacter(lv, pct, simState) {
    if (!simState || !simState.hasLevel || simState.level === null) return false;
    const sLv = simState.level;
    const sPct = Number(simState.percent || 0);
    // 1) Same level & equal/forward EXP (0.05% tolerance for manual rounding like 84.8 vs 84.750)
    if (lv === sLv && pct >= sPct - 0.05) return true;
    // 2) Clean +1 level-up since last manual save (e.g., saved 90%+ -> now Lv+1 0~30%)
    if (lv === sLv + 1 && sPct >= 88.0 && pct <= 30.0) return true;
    return false;
  }

  class TrackerStateFilter {
    constructor(savedLockedNick) {
      this.lockedNickname = savedLockedNick ? String(savedLockedNick).trim() : '';
      this.lockedFp = null;
      this.hasSyncedThisSession = false;
      this.pending = null;           // { lv, pct, nick, count }
      this.pendingLock = null;       // { nick, fp, count }
      this.pendingMismatch = null;   // { lv, pct, nick, fp, count }
      this.lastValid = null;         // { lv, pct, nick }
      this.lastTrackerApplied = null; // { lv, pct, ts } — tracks values written by tracker for auto-heal
      this.lowerStreak = null;       // { lv, pct, firstPct, count } — detects sustained real value below stale high
      this.unreadableStreak = 0;
      this.altDetectedNick = '';
      this.unmatchedCandidate = null; // { lv, pct, nick, fp, canLock }
      this.lowerCandidate = null;    // { lv, pct } if game value < simulator value
    }

    setLockedNickname(nick, fp) {
      this.lockedNickname = String(nick || '').trim();
      this.lockedFp = fp || null;
      this.pending = null;
      this.pendingLock = null;
      this.pendingMismatch = null;
      this.lowerStreak = null;
      this.altDetectedNick = '';
      this.unmatchedCandidate = null;
      this.hasSyncedThisSession = false;
      this.lowerCandidate = null;
    }

    clearLock() {
      this.lockedNickname = '';
      this.lockedFp = null;
      this.pending = null;
      this.pendingLock = null;
      this.pendingMismatch = null;
      this.lowerStreak = null;
      this.altDetectedNick = '';
      this.unmatchedCandidate = null;
    }

    notifyManualOverride() {
      this.lastTrackerApplied = null;
      this.lowerStreak = null;
      this.pending = null;
      this.lowerCandidate = null;
    }

    resetSession() {
      this.hasSyncedThisSession = false;
      this.pending = null;
      this.pendingLock = null;
      this.pendingMismatch = null;
      this.lastTrackerApplied = null;
      this.lowerStreak = null;
      this.unreadableStreak = 0;
      this.altDetectedNick = '';
      this.unmatchedCandidate = null;
      this.lowerCandidate = null;
    }

    /**
     * Evaluate one frame's recognized reading against simulator state.
     * @param {{ lv: number|null, pct: number|null, nick: string, fp: Uint8Array|null, fillRatio: number|null, fillConfident: boolean }} reading
     * @param {{ hasLevel: boolean, level: number|null, percent: number }} simState
     * @returns {{ status: string, apply?: { lv: number, pct: number, isLevelUp: boolean }, autoLockedNick?: string, altNick?: string, unmatchedCandidate?: { lv: number, pct: number, nick: string, fp: Uint8Array|null, canLock: boolean }, lowerCandidate?: { lv: number, pct: number }, detail?: string }}
     */
    process(reading, simState) {
      const { lv, pct, nick, fp, fillRatio, fillConfident } = reading;
      const hasSim = Boolean(simState && simState.hasLevel && simState.level !== null);
      const curLv = hasSim ? simState.level : null;
      const curPct = hasSim ? Number(simState.percent || 0) : 0;

      // 1) Unreadable or obscured frame
      if (lv === null || pct === null || isNaN(lv) || isNaN(pct)) {
        this.unreadableStreak++;
        this.pending = null;
        return {
          status: this.unreadableStreak >= 2 ? 'waiting' : 'transient-skip',
          detail: '인식 대기 (화면 가림·로딩·스킬 이펙트 무시 중)'
        };
      }

      this.unreadableStreak = 0;

      // 2) Nickname lock & saved-data matching (handles boss mules / alts even below Lv.275!)
      if (!this.lockedNickname) {
        if (!nick) {
          return { status: 'waiting', detail: '좌측 하단 캐릭터 닉네임 인식 대기 중' };
        }

        // If simulator already has saved character data, require match before auto-locking!
        if (hasSim && !matchesSavedCharacter(lv, pct, simState)) {
          this.pendingLock = null;
          this.pending = null;
          if (this.pendingMismatch && compareNicknames(this.pendingMismatch.nick, nick, this.pendingMismatch.fp, fp).match && this.pendingMismatch.lv === lv) {
            this.pendingMismatch.count++;
            this.pendingMismatch.pct = pct;
            if (fp) this.pendingMismatch.fp = fp;
          } else {
            this.pendingMismatch = { lv, pct, nick, fp, count: 1 };
          }
          if (this.pendingMismatch.count < 2) {
            return { status: 'locking', detail: `저장된 Lv.${curLv} 캐릭터와 대조 중...` };
          }
          const canLock = lv >= 275 && lv <= 299;
          this.unmatchedCandidate = { lv, pct, nick, fp, canLock };
          return {
            status: 'unmatched-char',
            unmatchedCandidate: this.unmatchedCandidate,
            detail: canLock
              ? `저장된 Lv.${curLv} ${curPct.toFixed(1)}%와 다름 (감지: Lv.${lv} ${nick} ${pct.toFixed(1)}%)`
              : `저장된 Lv.${curLv}와 다른 부캐 감지 (Lv.${lv} ${nick}) · 관아 본캐 접속 대기`
          };
        }

        // Range check before auto-locking
        if (lv < 275 || lv > 299) {
          this.pending = null;
          return {
            status: 'out-of-range',
            detail: `Lv.${lv} 감지됨 (시뮬레이터 지원 범위: Lv.275~299)`
          };
        }

        // Matches saved Quanah character -> confirm over 2 consecutive frames & auto-lock!
        this.pendingMismatch = null;
        this.unmatchedCandidate = null;
        if (this.pendingLock && compareNicknames(this.pendingLock.nick, nick, this.pendingLock.fp, fp).match) {
          this.pendingLock.count++;
          if (fp) this.pendingLock.fp = fp;
        } else {
          this.pendingLock = { nick, fp, count: 1 };
        }
        if (this.pendingLock.count < 2) {
          return { status: 'locking', detail: `관아 캐릭터 확인 중 (${nick} · Lv.${lv})` };
        }
        this.lockedNickname = this.pendingLock.nick;
        this.lockedFp = this.pendingLock.fp;
        this.pendingLock = null;
        // Let this frame flow straight into sync/tracking below and notify auto-lock!
        this._justAutoLocked = this.lockedNickname;
      } else {
        this._justAutoLocked = '';
        if (!nick) {
          this.pending = null;
          return { status: 'waiting', detail: '닉네임 영역 가림 감지 · 안전 대기 중' };
        }
        const cmp = compareNicknames(this.lockedNickname, nick, this.lockedFp, fp);
        if (!cmp.match) {
          this.pending = null;
          this.altDetectedNick = nick;
          return {
            status: 'alt-paused',
            altNick: nick,
            detail: `다른 캐릭터 감지 (${nick} · Lv.${lv}) · 관아 캐릭(${this.lockedNickname}) 복귀 대기`
          };
        }
        // Same character confirmed — refresh visual fingerprint if empty
        if (!this.lockedFp && fp) this.lockedFp = fp;
        this.altDetectedNick = '';

        // Range validation for locked character
        if (lv < 275 || lv > 299) {
          this.pending = null;
          return {
            status: 'out-of-range',
            detail: `Lv.${lv} 감지됨 (시뮬레이터 지원 범위: Lv.275~299)`
          };
        }
      }

      const autoLockedNick = this._justAutoLocked || '';
      this._justAutoLocked = '';

      // 3) Cross-check EXP % against visual gauge fill ratio if clearly visible
      const fillReliable = Boolean(fillConfident && typeof fillRatio === 'number' && !isNaN(fillRatio));
      if (fillReliable) {
        const diff = Math.abs(pct - fillRatio);
        // Real MapleStory bar fill matches EXP % within ~0.2-1.5%; reject digit glitches > 5.5% off
        if (diff > 5.5 && pct > 2.5 && pct < 97.5) {
          this.pending = null;
          this.lowerStreak = null;
          return {
            status: 'glitch-ignored',
            autoLockedNick,
            detail: `경험치 바 길이(${fillRatio.toFixed(1)}%)와 숫자(${pct.toFixed(3)}%) 불일치 무시`
          };
        }
      }

      // 4) Strict consecutive stable frame check
      // Scale realistic hunting delta with elapsed time between ticks so 15s background polling confirms smoothly
      // while still rejecting sudden single-frame high glitches (+1.5%, +5%, etc.)
      const nowTs = Date.now();
      const getMaxTickDelta = (prevTs) => {
        const dtSec = prevTs ? Math.max(1.5, (nowTs - prevTs) / 1000) : 2.0;
        return Math.min(1.2, Math.max(0.15, (dtSec / 1.5) * 0.15));
      };
      const isCloseToPending = (p) => {
        if (!p) return false;
        if (p.lv === lv) {
          const d = pct - p.pct;
          return d >= -0.001 && d <= getMaxTickDelta(p.ts);
        }
        return false;
      };

      if (isCloseToPending(this.pending)) {
        this.pending = { lv, pct, nick: this.lockedNickname, count: this.pending.count + 1, ts: nowTs };
      } else {
        this.pending = { lv, pct, nick: this.lockedNickname, count: 1, ts: nowTs };
      }

      // Determine required confirmation count based on jump magnitude from simulator state
      let neededFrames = 2;
      if (hasSim) {
        const deltaPct = lv === curLv ? (pct - curPct) : 0;
        if (lv === curLv && deltaPct > 5.0) {
          neededFrames = 4;
        } else if (lv === curLv && deltaPct > 0.35) {
          neededFrames = 3;
        } else if (lv === curLv + 1 && !(curPct >= 95.0 && pct <= 15.0)) {
          neededFrames = 3;
        } else if (lv > curLv + 1) {
          neededFrames = 4;
        }
      }

      if (this.pending.count < neededFrames) {
        return {
          status: this.hasSyncedThisSession ? 'tracking' : 'syncing',
          autoLockedNick,
          detail: `안정 프레임 확인 중 (${this.pending.count}/${neededFrames})`
        };
      }

      // 5) Safe Monotonic Application + Self-Healing Rollback Rules
      this.lastValid = { lv, pct, nick: this.lockedNickname };

      // Case A: Simulator currently empty -> apply immediately
      if (!hasSim) {
        this.hasSyncedThisSession = true;
        this.lowerCandidate = null;
        this.lowerStreak = null;
        this.pending = null;
        this.lastTrackerApplied = { lv, pct, ts: Date.now() };
        return {
          status: 'applied',
          autoLockedNick,
          apply: { lv, pct, isLevelUp: false, isCorrection: false },
          detail: `초기 동기화 완료 (Lv.${lv} ${pct.toFixed(3)}%)`
        };
      }

      // Compare (lv, pct) vs (curLv, curPct)
      const isSame = (lv === curLv && Math.abs(pct - curPct) < 0.0005);
      const isHigher = (lv > curLv) || (lv === curLv && pct >= curPct + 0.0005);

      if (isSame) {
        this.hasSyncedThisSession = true;
        this.lowerCandidate = null;
        this.lowerStreak = null;
        return {
          status: 'tracking',
          autoLockedNick,
          detail: `추적 중 · 최신 상태 일치`
        };
      }

      if (isHigher) {
        const isLevelUp = lv > curLv;
        const deltaPct = lv === curLv ? (pct - curPct) : 0;
        if (lv > curLv + 1 && this.hasSyncedThisSession) {
          return {
            status: 'glitch-ignored',
            autoLockedNick,
            detail: `비정상 레벨 점프 감지 (Lv.${curLv}→Lv.${lv}) 무시됨`
          };
        }
        // Any jump > 0.35% during active tracking MUST also agree with visual EXP bar fill if available
        if (this.hasSyncedThisSession && lv === curLv && deltaPct > 0.35 && fillReliable) {
          const maxFillErr = deltaPct > 5.0 ? 4.0 : 4.5;
          if (Math.abs(pct - fillRatio) > maxFillErr) {
            this.pending = null;
            return {
              status: 'glitch-ignored',
              autoLockedNick,
              detail: `갑작스런 상승(+${deltaPct.toFixed(2)}%)이 게이지(${fillRatio.toFixed(1)}%)와 불일치해 무시`
            };
          }
        }
        this.hasSyncedThisSession = true;
        this.lowerCandidate = null;
        this.lowerStreak = null;
        this.pending = null;
        this.lastTrackerApplied = { lv, pct, ts: Date.now() };
        return {
          status: 'applied',
          autoLockedNick,
          apply: { lv, pct, isLevelUp, isCorrection: false },
          detail: isLevelUp
            ? `레벨업 반영! Lv.${lv} ${pct.toFixed(3)}%`
            : `자동 반영: Lv.${lv} ${pct.toFixed(3)}%`
        };
      }

      // Case C: Reading is LOWER than current simulator state
      // 1) Ignore brief 1~3 frame downward glitches completely.
      // 2) Track sustained consistent lower readings for self-healing rollback if an earlier high misread slipped in!
      const maxLowerDelta = this.lowerStreak ? getMaxTickDelta(this.lowerStreak.ts) : 0.15;
      if (this.lowerStreak && this.lowerStreak.lv === lv && pct >= this.lowerStreak.pct - 0.001 && pct <= this.lowerStreak.pct + maxLowerDelta) {
        this.lowerStreak.count++;
        this.lowerStreak.pct = pct;
        this.lowerStreak.ts = nowTs;
      } else {
        this.lowerStreak = { lv, pct, firstPct: pct, count: 1, ts: nowTs };
      }

      const fillMatchesLower = !fillReliable || Math.abs(pct - fillRatio) <= 4.5 || pct <= 2.5 || pct >= 97.5;
      const curWasTrackerWritten = Boolean(
        this.lastTrackerApplied &&
        this.lastTrackerApplied.lv === curLv &&
        Math.abs(this.lastTrackerApplied.pct - curPct) < 0.001
      );
      const observedRealHuntingRise = this.lowerStreak.pct > this.lowerStreak.firstPct + 0.001;

      // Auto-heal conditions:
      // - If current high value was written by the tracker itself: 4 consecutive rock-solid frames at real lower value
      // - Even if persisted from earlier session/error: 5 consecutive frames with genuine upward hunting ticks + gauge match
      const shouldAutoHeal = fillMatchesLower && (
        (curWasTrackerWritten && this.lowerStreak.count >= 4) ||
        (observedRealHuntingRise && this.lowerStreak.count >= 5)
      );

      if (shouldAutoHeal) {
        this.hasSyncedThisSession = true;
        this.lowerCandidate = null;
        this.lowerStreak = null;
        this.pending = null;
        this.lastTrackerApplied = { lv, pct, ts: Date.now() };
        return {
          status: 'applied',
          autoLockedNick,
          apply: { lv, pct, isLevelUp: false, isCorrection: true },
          detail: `오인식 자동 보정: Lv.${lv} ${pct.toFixed(3)}% (실제 값 복구)`
        };
      }

      this.lowerCandidate = { lv, pct };
      return {
        status: 'lower-ignored',
        autoLockedNick,
        lowerCandidate: { lv, pct },
        detail: `인식값(Lv.${lv} ${pct.toFixed(3)}%)이 현재값보다 낮음 · 일시 오인식 확인 중 (${this.lowerStreak.count})`
      };
    }
  }

  // =========================================================================
  // 6. Background-Safe Inline Web Worker Timer & Lazy Tesseract Loader
  // =========================================================================
  function createBackgroundTimer(onTick, initialIntervalMs) {
    let worker = null;
    let workerUrl = null;
    let fallbackId = null;
    let currentMs = Math.max(500, Number(initialIntervalMs) || POLL_INTERVAL_VISIBLE_MS);
    let running = false;

    function start(msOverride) {
      if (msOverride !== undefined) {
        currentMs = Math.max(500, Number(msOverride) || POLL_INTERVAL_VISIBLE_MS);
      }
      stop();
      running = true;
      try {
        const code = [
          'let t = null;',
          'self.onmessage = function(e) {',
          '  if (e.data && e.data.cmd === "start") {',
          '    if (t) clearInterval(t);',
          '    const ms = Math.max(500, Number(e.data.ms) || 2000);',
          '    t = setInterval(function() { self.postMessage({ type: "tick", ts: Date.now() }); }, ms);',
          '  } else if (e.data && e.data.cmd === "stop") {',
          '    if (t) { clearInterval(t); t = null; }',
          '  }',
          '};'
        ].join('\n');
        const blob = new Blob([code], { type: 'application/javascript' });
        workerUrl = URL.createObjectURL(blob);
        worker = new Worker(workerUrl);
        worker.onmessage = function (e) {
          if (e.data && e.data.type === 'tick') onTick(e.data.ts);
        };
        worker.onerror = function () {
          // Graceful fallback to main-thread interval if worker blocked
          stop();
          running = true;
          fallbackId = setInterval(() => onTick(Date.now()), currentMs);
        };
        worker.postMessage({ cmd: 'start', ms: currentMs });
      } catch (err) {
        fallbackId = setInterval(() => onTick(Date.now()), currentMs);
      }
    }

    function setIntervalMs(nextMs) {
      const normalized = Math.max(500, Number(nextMs) || POLL_INTERVAL_VISIBLE_MS);
      if (normalized === currentMs && running) return;
      currentMs = normalized;
      if (!running) return;
      if (worker) {
        try {
          worker.postMessage({ cmd: 'start', ms: currentMs });
          return;
        } catch (e) {}
      }
      if (fallbackId !== null) {
        clearInterval(fallbackId);
        fallbackId = setInterval(() => onTick(Date.now()), currentMs);
      }
    }

    function stop() {
      running = false;
      if (worker) {
        try { worker.postMessage({ cmd: 'stop' }); } catch (e) {}
        try { worker.terminate(); } catch (e) {}
        worker = null;
      }
      if (workerUrl) {
        try { URL.revokeObjectURL(workerUrl); } catch (e) {}
        workerUrl = null;
      }
      if (fallbackId !== null) {
        clearInterval(fallbackId);
        fallbackId = null;
      }
    }

    return { start, stop, setIntervalMs, getIntervalMs: () => currentMs };
  }

  let tesseractLoadPromise = null;
  function loadTesseractScript() {
    if (global.Tesseract) return Promise.resolve(global.Tesseract);
    if (tesseractLoadPromise) return tesseractLoadPromise;
    tesseractLoadPromise = new Promise((resolve, reject) => {
      const script = document.createElement('script');
      script.src = TESSERACT_CDN_URL;
      script.async = true;
      script.crossOrigin = 'anonymous';
      script.onload = () => {
        if (global.Tesseract) resolve(global.Tesseract);
        else reject(new Error('Tesseract.js loaded without global Tesseract object'));
      };
      script.onerror = () => {
        tesseractLoadPromise = null;
        reject(new Error('Tesseract.js OCR 엔진을 불러오지 못했습니다. 네트워크 연결을 확인해 주세요.'));
      };
      document.head.appendChild(script);
    });
    return tesseractLoadPromise;
  }

  // =========================================================================
  // 7. Full Screen Share Tracking Controller & UI Wiring
  // =========================================================================
  function loadTrackerPrefs() {
    try {
      const raw = localStorage.getItem(TRACKER_STORAGE_KEY);
      if (!raw) {
        return {
          lockedNickname: '',
          tipSeen: false,
          manualAdjust: { expDx: 0, expDy: 0, expDw: 0, charDx: 0, charDy: 0, charDw: 0 }
        };
      }
      const parsed = JSON.parse(raw);
      return {
        lockedNickname: typeof parsed.lockedNickname === 'string' ? parsed.lockedNickname.trim() : '',
        tipSeen: Boolean(parsed && parsed.tipSeen),
        manualAdjust: Object.assign(
          { expDx: 0, expDy: 0, expDw: 0, charDx: 0, charDy: 0, charDw: 0 },
          parsed && parsed.manualAdjust ? parsed.manualAdjust : {}
        )
      };
    } catch (e) {
      return {
        lockedNickname: '',
        tipSeen: false,
        manualAdjust: { expDx: 0, expDy: 0, expDw: 0, charDx: 0, charDy: 0, charDw: 0 }
      };
    }
  }

  function saveTrackerPrefs(prefs) {
    try {
      localStorage.setItem(TRACKER_STORAGE_KEY, JSON.stringify({
        lockedNickname: prefs.lockedNickname || '',
        tipSeen: Boolean(prefs.tipSeen),
        manualAdjust: prefs.manualAdjust || { expDx: 0, expDy: 0, expDw: 0, charDx: 0, charDy: 0, charDw: 0 }
      }));
    } catch (e) {}
  }

  function isScreenShareSupported() {
    if (typeof navigator === 'undefined' || !navigator.mediaDevices || typeof navigator.mediaDevices.getDisplayMedia !== 'function') {
      return false;
    }
    // Hide on coarse-pointer small mobile screens (Out of scope: mobile screen sharing)
    const isMobileUA = /Android|iPhone|iPad|iPod/i.test(navigator.userAgent || '');
    const isSmallTouch = typeof window !== 'undefined' && window.matchMedia && window.matchMedia('(pointer: coarse) and (max-width: 900px)').matches;
    return !isMobileUA && !isSmallTouch;
  }

  function createController(bridge) {
    const prefs = loadTrackerPrefs();
    const filter = new TrackerStateFilter(prefs.lockedNickname);

    let active = false;
    let busy = false;
    let stream = null;
    let videoTrack = null;
    let imageCapture = null;
    let hiddenVideo = null;
    let ocrWorker = null;
    let ocrReady = false;
    let ocrLoading = false;
    let bgTimer = null;
    let grabFailCount = 0;

    // Reusable offscreen canvases (zero per-frame allocations)
    const frameCanvas = document.createElement('canvas');
    const frameCtx = frameCanvas.getContext('2d', { willReadFrequently: true });

    let lastLayout = null;
    let frameCount = 0;
    let lastCharFp = null;
    let lastCharVerified = null; // { lv, nick, ts }
    let lastAltReading = null;   // { lv, nick, fp }
    let lastUnmatched = null;    // { lv, pct, nick, fp, canLock }
    let lastReading = null;      // { lv, pct, nick, method, fillRatio, ts }
    let previewOpen = false;
    let nickEditorOpen = false;
    let uiStatus = 'idle';
    let uiDetail = '';

    // DOM refs (bound on mount)
    const ui = {};

    function canStartNow() {
      if (!bridge || typeof bridge.canStartTracking !== 'function') return true;
      return Boolean(bridge.canStartTracking());
    }

    function openNickEditor() {
      if (!ui.nickEditor || !ui.nickInput) return;
      nickEditorOpen = true;
      ui.nickInput.value = filter.lockedNickname || (lastReading && lastReading.nick) || '';
      ui.nickEditor.classList.remove('is-hidden');
      if (ui.btnEditNick) ui.btnEditNick.classList.add('is-open');
      ui.nickInput.focus();
      ui.nickInput.select();
    }

    function closeNickEditor() {
      nickEditorOpen = false;
      if (ui.nickEditor) ui.nickEditor.classList.add('is-hidden');
      if (ui.btnEditNick) ui.btnEditNick.classList.remove('is-open');
    }

    function commitManualNickname() {
      if (!ui.nickInput) return;
      const nextNick = String(ui.nickInput.value || '').trim();
      if (!nextNick) {
        if (bridge && bridge.showToast) {
          bridge.showToast('관아 캐릭터 닉네임을 입력하거나 [자동 재탐색]을 눌러 주세요.', 'warn');
        }
        ui.nickInput.focus();
        return;
      }
      filter.setLockedNickname(nextNick, null);
      prefs.lockedNickname = nextNick;
      saveTrackerPrefs(prefs);
      lastCharFp = null;
      lastCharVerified = null;
      lastAltReading = null;
      lastUnmatched = null;
      closeNickEditor();
      if (bridge && bridge.showToast) {
        bridge.showToast(`관아 캐릭터 닉네임을 "${nextNick}"(으)로 저장했습니다.`, 'success');
      }
      renderUI();
    }

    function mountUI() {
      ui.btnToggle = document.getElementById('btn-screen-tracker');
      ui.btnToggleLabel = document.getElementById('screen-tracker-btn-label');
      ui.strip = document.getElementById('screen-tracker-strip');
      ui.statusDot = document.getElementById('tracker-status-dot');
      ui.statusBadge = document.getElementById('tracker-status-badge');
      ui.charReadout = document.getElementById('tracker-char-readout');
      ui.detailText = document.getElementById('tracker-detail-text');
      ui.btnConfirmUnmatched = document.getElementById('btn-tracker-confirm-unmatched');
      ui.btnSwitchChar = document.getElementById('btn-tracker-switch-char');
      ui.btnSyncLower = document.getElementById('btn-tracker-sync-lower');
      ui.btnEditNick = document.getElementById('btn-tracker-edit-nick');
      ui.nickEditor = document.getElementById('tracker-nick-editor');
      ui.nickInput = document.getElementById('input-tracker-nick');
      ui.btnNickSave = document.getElementById('btn-tracker-nick-save');
      ui.btnNickAuto = document.getElementById('btn-tracker-nick-auto');
      ui.btnNickCancel = document.getElementById('btn-tracker-nick-cancel');
      ui.btnPreviewToggle = document.getElementById('btn-tracker-preview');
      ui.btnStop = document.getElementById('btn-tracker-stop');

      ui.previewDrawer = document.getElementById('tracker-preview-drawer');
      ui.previewExpCanvas = document.getElementById('tracker-preview-exp');
      ui.previewCharCanvas = document.getElementById('tracker-preview-char');
      ui.previewMeta = document.getElementById('tracker-preview-meta');
      ui.adjExpDx = document.getElementById('tracker-adj-exp-dx');
      ui.adjExpDy = document.getElementById('tracker-adj-exp-dy');
      ui.adjCharDx = document.getElementById('tracker-adj-char-dx');
      ui.adjCharDy = document.getElementById('tracker-adj-char-dy');
      ui.btnAdjReset = document.getElementById('btn-tracker-adj-reset');

      if (!ui.btnToggle) return;

      if (!isScreenShareSupported()) {
        ui.btnToggle.classList.add('is-hidden');
        return;
      }

      ui.btnToggle.classList.remove('is-hidden');

      ui.btnToggle.addEventListener('click', () => {
        if (active) {
          stop('사용자 종료');
          return;
        }
        if (!canStartNow()) {
          if (bridge && bridge.onLockedClick) {
            bridge.onLockedClick();
          } else if (bridge && bridge.showToast) {
            bridge.showToast('먼저 현재 레벨과 경험치 %를 입력 후 [확정]해 주세요.', 'warn');
          }
          return;
        }
        start();
      });

      if (ui.btnStop) {
        ui.btnStop.addEventListener('click', () => stop('사용자 종료'));
      }

      if (ui.btnPreviewToggle) {
        ui.btnPreviewToggle.addEventListener('click', () => {
          previewOpen = !previewOpen;
          syncPreviewDrawerUI();
        });
      }

      if (ui.btnEditNick) {
        ui.btnEditNick.addEventListener('click', () => {
          if (nickEditorOpen) closeNickEditor();
          else openNickEditor();
        });
      }

      if (ui.btnNickSave) {
        ui.btnNickSave.addEventListener('click', commitManualNickname);
      }

      if (ui.nickInput) {
        ui.nickInput.addEventListener('keydown', (e) => {
          if (e.key === 'Enter') {
            e.preventDefault();
            commitManualNickname();
          } else if (e.key === 'Escape') {
            e.preventDefault();
            closeNickEditor();
          }
        });
      }

      if (ui.btnNickAuto) {
        ui.btnNickAuto.addEventListener('click', () => {
          filter.clearLock();
          prefs.lockedNickname = '';
          saveTrackerPrefs(prefs);
          lastCharVerified = null;
          lastCharFp = null;
          lastUnmatched = null;
          closeNickEditor();
          if (bridge && bridge.showToast) {
            bridge.showToast('저장된 캐릭터 정보와 일치하는 닉네임을 화면에서 다시 자동 탐색합니다.', 'info');
          }
          renderUI();
        });
      }

      if (ui.btnNickCancel) {
        ui.btnNickCancel.addEventListener('click', closeNickEditor);
      }

      if (ui.btnConfirmUnmatched) {
        ui.btnConfirmUnmatched.addEventListener('click', () => {
          if (!lastUnmatched || !lastUnmatched.nick || !lastUnmatched.canLock) return;
          filter.setLockedNickname(lastUnmatched.nick, lastUnmatched.fp);
          prefs.lockedNickname = lastUnmatched.nick;
          saveTrackerPrefs(prefs);
          lastCharVerified = { lv: lastUnmatched.lv, nick: lastUnmatched.nick, ts: Date.now() };
          lastUnmatched = null;
          if (bridge && bridge.showToast) {
            bridge.showToast(`"${prefs.lockedNickname}"을(를) 관아 캐릭터로 지정했습니다.`, 'success');
          }
          renderUI();
        });
      }

      if (ui.btnSwitchChar) {
        ui.btnSwitchChar.addEventListener('click', () => {
          if (!lastAltReading || !lastAltReading.nick) return;
          filter.setLockedNickname(lastAltReading.nick, lastAltReading.fp);
          prefs.lockedNickname = lastAltReading.nick;
          saveTrackerPrefs(prefs);
          lastCharVerified = { lv: lastAltReading.lv, nick: lastAltReading.nick, ts: Date.now() };
          lastAltReading = null;
          if (bridge && bridge.showToast) {
            bridge.showToast(`관아 추적 캐릭터를 "${prefs.lockedNickname}"(으)로 변경했습니다.`, 'success');
          }
          renderUI();
        });
      }

      if (ui.btnSyncLower) {
        ui.btnSyncLower.addEventListener('click', () => {
          if (!filter.lowerCandidate) return;
          const { lv, pct } = filter.lowerCandidate;
          filter.hasSyncedThisSession = true;
          filter.lowerCandidate = null;
          if (bridge && bridge.applyCharacter) {
            bridge.applyCharacter(lv, pct, { isLevelUp: false, force: true });
          }
          if (bridge && bridge.showToast) {
            bridge.showToast(`인식값 Lv.${lv} ${pct.toFixed(3)}%로 현재 캐릭터를 맞췄습니다.`, 'success');
          }
          renderUI();
        });
      }

      // Bind manual ROI adjustment inputs
      const bindAdj = (el, key) => {
        if (!el) return;
        el.value = String(prefs.manualAdjust[key] || 0);
        el.addEventListener('input', () => {
          prefs.manualAdjust[key] = parseInt(el.value, 10) || 0;
          saveTrackerPrefs(prefs);
          lastLayout = null;
          lastCharFp = null;
        });
      };
      bindAdj(ui.adjExpDx, 'expDx');
      bindAdj(ui.adjExpDy, 'expDy');
      bindAdj(ui.adjCharDx, 'charDx');
      bindAdj(ui.adjCharDy, 'charDy');

      if (ui.btnAdjReset) {
        ui.btnAdjReset.addEventListener('click', () => {
          prefs.manualAdjust = { expDx: 0, expDy: 0, expDw: 0, charDx: 0, charDy: 0, charDw: 0 };
          saveTrackerPrefs(prefs);
          if (ui.adjExpDx) ui.adjExpDx.value = '0';
          if (ui.adjExpDy) ui.adjExpDy.value = '0';
          if (ui.adjCharDx) ui.adjCharDx.value = '0';
          if (ui.adjCharDy) ui.adjCharDy.value = '0';
          lastLayout = null;
          lastCharFp = null;
          if (bridge && bridge.showToast) bridge.showToast('인식 영역 보정값을 초기화했습니다.', 'info');
        });
      }

      // Adaptive polling: slow down to 15s lightweight ticks in background to minimize GPU contention,
      // and immediately refresh charts + grab 1 fresh frame at 2s cadence when returning to this tab.
      document.addEventListener('visibilitychange', () => {
        if (!active) return;
        syncVisibilityCadence();
        if (!document.hidden) {
          if (bridge && bridge.refreshVisibleCharts) {
            bridge.refreshVisibleCharts();
          }
          processTick();
        }
      });

      renderUI();
    }

    function ensureHiddenVideoFallback() {
      if (hiddenVideo || !stream) return hiddenVideo;
      hiddenVideo = document.createElement('video');
      hiddenVideo.muted = true;
      hiddenVideo.playsInline = true;
      hiddenVideo.autoplay = true;
      hiddenVideo.srcObject = stream;
      hiddenVideo.style.cssText = 'position:fixed;left:-9999px;top:-9999px;width:2px;height:2px;opacity:0.001;pointer-events:none;';
      document.body.appendChild(hiddenVideo);
      try { hiddenVideo.play().catch(() => {}); } catch (e) {}
      return hiddenVideo;
    }

    function syncVisibilityCadence() {
      if (!active || !bgTimer) return;
      const targetMs = document.hidden ? POLL_INTERVAL_HIDDEN_MS : POLL_INTERVAL_VISIBLE_MS;
      bgTimer.setIntervalMs(targetMs);
    }

    function syncPreviewDrawerUI() {
      if (!ui.previewDrawer) return;
      ui.previewDrawer.classList.toggle('is-hidden', !active || !previewOpen);
      if (ui.btnPreviewToggle) {
        ui.btnPreviewToggle.classList.toggle('is-open', previewOpen);
        ui.btnPreviewToggle.setAttribute('aria-expanded', String(previewOpen));
        ui.btnPreviewToggle.textContent = previewOpen ? '영역 닫기' : '영역 조정';
      }
    }

    function renderUI() {
      if (!ui.btnToggle) return;
      const unlocked = canStartNow();
      if (!unlocked && active) {
        stop();
        return;
      }
      ui.btnToggle.classList.toggle('is-active', active);
      ui.btnToggle.classList.toggle('is-locked', !active && !unlocked);
      ui.btnToggle.setAttribute('aria-disabled', String(!active && !unlocked));
      ui.btnToggle.title = !unlocked
        ? '먼저 내 캐릭터 레벨·경험치 %를 수동 입력 후 [확정]하면 화면 트래킹을 사용할 수 있습니다'
        : (active
          ? '클릭하면 화면 트래킹을 종료합니다'
          : 'PC 게임 창 화면 공유로 관아 캐릭터의 레벨·경험치 %를 자동 추적합니다 (100% 로컬 처리)');
      if (ui.btnToggleLabel) {
        ui.btnToggleLabel.textContent = active ? '트래킹 중' : '화면 트래킹';
      }
      if (ui.strip) {
        ui.strip.classList.toggle('is-hidden', !active);
      }
      if (!active) closeNickEditor();
      syncPreviewDrawerUI();
      if (!active) return;

      // Status badge styling
      const statusMap = {
        starting: { label: '준비 중', cls: 'is-warn' },
        locking: { label: '관아 캐릭 확인', cls: 'is-warn' },
        'unmatched-char': { label: '관아 캐릭 확인 필요', cls: 'is-alt' },
        syncing: { label: '동기화 중', cls: 'is-warn' },
        tracking: { label: '추적 중', cls: 'is-live' },
        applied: { label: '추적 중', cls: 'is-live' },
        'alt-paused': { label: '다른 캐릭터 · 일시 정지', cls: 'is-alt' },
        waiting: { label: '인식 대기', cls: 'is-warn' },
        'glitch-ignored': { label: '추적 중', cls: 'is-live' },
        'lower-ignored': { label: '낮은 값 무시 중', cls: 'is-warn' },
        'out-of-range': { label: '레벨 범위 외', cls: 'is-alt' }
      };
      const st = statusMap[uiStatus] || { label: '추적 중', cls: 'is-live' };

      if (ui.statusDot) {
        ui.statusDot.className = 'tracker-status-dot ' + st.cls;
      }
      if (ui.statusBadge) {
        ui.statusBadge.textContent = st.label;
        ui.statusBadge.className = 'tracker-status-badge ' + st.cls;
      }

      if (ui.charReadout) {
        const nickStr = filter.lockedNickname
          ? filter.lockedNickname
          : (lastUnmatched && lastUnmatched.nick ? `감지: ${lastUnmatched.nick}` : ((lastReading && lastReading.nick) || '관아 캐릭 탐색 중'));
        const lvVal = lastReading && lastReading.lv !== null
          ? lastReading.lv
          : (lastUnmatched && lastUnmatched.lv !== null ? lastUnmatched.lv : null);
        const pctVal = lastReading && lastReading.pct !== null
          ? lastReading.pct
          : (lastUnmatched && lastUnmatched.pct !== null ? lastUnmatched.pct : null);
        const lvStr = lvVal !== null ? `Lv.${lvVal}` : 'Lv.--';
        const pctStr = pctVal !== null ? `${pctVal.toFixed(3)}%` : '--.---%';
        ui.charReadout.innerHTML =
          `<strong class="tracker-nick">${escapeHtml(nickStr)}</strong>` +
          `<span class="tracker-sep">·</span>` +
          `<span class="tracker-val">${escapeHtml(lvStr)} ${escapeHtml(pctStr)}</span>`;
      }

      if (ui.detailText) {
        ui.detailText.textContent = uiDetail || '';
      }

      if (ui.btnConfirmUnmatched) {
        const showUnmatched = uiStatus === 'unmatched-char' && Boolean(lastUnmatched && lastUnmatched.canLock && lastUnmatched.nick);
        ui.btnConfirmUnmatched.classList.toggle('is-hidden', !showUnmatched);
        if (showUnmatched) {
          ui.btnConfirmUnmatched.textContent = `"${lastUnmatched.nick}" 관아 캐릭 지정`;
        }
      }

      if (ui.btnSwitchChar) {
        const showSwitch = uiStatus === 'alt-paused' && Boolean(lastAltReading && lastAltReading.nick && lastAltReading.lv >= 275 && lastAltReading.lv <= 299);
        ui.btnSwitchChar.classList.toggle('is-hidden', !showSwitch);
        if (showSwitch) {
          ui.btnSwitchChar.textContent = `"${lastAltReading.nick}"로 변경`;
        }
      }

      if (ui.btnSyncLower) {
        const showSyncLower = uiStatus === 'lower-ignored' && Boolean(filter.lowerCandidate);
        ui.btnSyncLower.classList.toggle('is-hidden', !showSyncLower);
      }

      if (ui.btnEditNick) {
        ui.btnEditNick.textContent = filter.lockedNickname ? '닉네임 수정' : '닉네임 지정';
      }
    }

    function escapeHtml(str) {
      return String(str || '').replace(/[&<>"']/g, (c) => (
        { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
      ));
    }

    async function ensureOcrWorker() {
      if (ocrReady && ocrWorker) return ocrWorker;
      if (ocrLoading) return null;
      ocrLoading = true;
      try {
        const Tesseract = await loadTesseractScript();
        const worker = await Tesseract.createWorker('eng', 1, {
          // 100% browser-local WASM worker; silent logging
          logger: () => {}
        });
        await worker.setParameters({
          tessedit_pageseg_mode: '7'
        });
        ocrWorker = worker;
        ocrReady = true;
        return ocrWorker;
      } catch (err) {
        ocrReady = false;
        uiDetail = err && err.message ? err.message : '로컬 OCR 엔진 초기화 실패';
        renderUI();
        return null;
      } finally {
        ocrLoading = false;
      }
    }

    async function start() {
      if (active) return;
      if (!canStartNow()) {
        if (bridge && bridge.onLockedClick) bridge.onLockedClick();
        return;
      }
      if (!isScreenShareSupported()) {
        if (bridge && bridge.showToast) {
          bridge.showToast('이 브라우저에서는 화면 공유 트래킹을 지원하지 않습니다. PC Chrome/Edge에서 이용해 주세요.', 'warn');
        }
        return;
      }

      try {
        stream = await navigator.mediaDevices.getDisplayMedia({
          video: {
            frameRate: { ideal: 1, max: 2 },
            cursor: 'never'
          },
          audio: false
        });
      } catch (err) {
        // User cancelled screen picker or denied permission
        if (err && err.name !== 'AbortError' && err.name !== 'NotAllowedError') {
          if (bridge && bridge.showToast) {
            bridge.showToast('화면 공유를 시작하지 못했습니다. 창 선택 후 다시 시도해 주세요.', 'warn');
          }
        }
        return;
      }

      const tracks = stream.getVideoTracks();
      if (!tracks || !tracks.length) {
        stop();
        return;
      }
      videoTrack = tracks[0];
      videoTrack.addEventListener('ended', () => stop('화면 공유가 종료되었습니다.'));

      // Single-pipeline capture: prefer ImageCapture.grabFrame() without running a duplicate GPU <video> decoder.
      // Only mount hidden <video> lazily if ImageCapture is unavailable or fails at runtime.
      imageCapture = (typeof global.ImageCapture === 'function') ? new global.ImageCapture(videoTrack) : null;
      grabFailCount = 0;
      if (!imageCapture) {
        ensureHiddenVideoFallback();
      }

      active = true;
      busy = false;
      frameCount = 0;
      lastLayout = null;
      lastCharFp = null;
      lastCharVerified = null;
      lastAltReading = null;
      lastUnmatched = null;
      lastReading = null;
      nickEditorOpen = false;
      filter.resetSession();
      uiStatus = 'starting';
      uiDetail = '로컬 OCR 준비 및 하단 바 자동 탐색 중... (백그라운드 15초 저빈도 절전)';
      renderUI();

      if (bridge && bridge.showToast) {
        bridge.showToast('화면 트래킹 시작! 다른 탭·최소화 시 15초 저빈도 절전 모드로 자동 전환됩니다.', 'info');
      }

      // Initialize OCR worker in parallel with first tick
      ensureOcrWorker().then(() => {
        if (active) processTick();
      });

      const initPollMs = document.hidden ? POLL_INTERVAL_HIDDEN_MS : POLL_INTERVAL_VISIBLE_MS;
      bgTimer = createBackgroundTimer(() => processTick(), initPollMs);
      bgTimer.start();
    }

    function stop(reason) {
      active = false;
      busy = false;
      grabFailCount = 0;
      if (bgTimer) {
        bgTimer.stop();
        bgTimer = null;
      }
      if (stream) {
        stream.getTracks().forEach((t) => {
          try { t.stop(); } catch (e) {}
        });
        stream = null;
      }
      videoTrack = null;
      imageCapture = null;
      if (hiddenVideo) {
        try { hiddenVideo.pause(); hiddenVideo.srcObject = null; } catch (e) {}
        try { hiddenVideo.remove(); } catch (e) {}
        hiddenVideo = null;
      }
      if (ocrWorker) {
        const w = ocrWorker;
        ocrWorker = null;
        ocrReady = false;
        try { w.terminate(); } catch (e) {}
      }
      previewOpen = false;
      uiStatus = 'idle';
      uiDetail = '';
      renderUI();
      if (reason && reason !== '사용자 종료' && bridge && bridge.showToast) {
        bridge.showToast(reason, 'info');
      }
    }

    function drawSourceToFrameCanvas(source, srcW, srcH, needFullFrame) {
      const sizeChanged = frameCanvas.width !== srcW || frameCanvas.height !== srcH;
      if (sizeChanged) {
        frameCanvas.width = srcW;
        frameCanvas.height = srcH;
      }
      // Once HUD layout is detected, copy ONLY the bottom HUD strip (~100px) to slash GPU->CPU readback ~85%
      if (!needFullFrame && !sizeChanged && lastLayout && lastLayout.detected && lastLayout.expRoi && lastLayout.charRoi) {
        const stripTop = Math.max(0, Math.min(lastLayout.expRoi.y, lastLayout.charRoi.y) - 10);
        const stripBot = Math.min(srcH, Math.max(lastLayout.expRoi.y + lastLayout.expRoi.h, lastLayout.charRoi.y + lastLayout.charRoi.h) + 10);
        const stripH = Math.max(1, stripBot - stripTop);
        frameCtx.drawImage(source, 0, stripTop, srcW, stripH, 0, stripTop, srcW, stripH);
        return { w: srcW, h: srcH, fullDrawn: false };
      }
      frameCtx.drawImage(source, 0, 0, srcW, srcH);
      return { w: srcW, h: srcH, fullDrawn: true };
    }

    async function grabCurrentFrame(needFullFrame) {
      // 1) Primary lightweight grabber: ImageCapture.grabFrame() (no continuous GPU <video> decoder)
      if (imageCapture && videoTrack && videoTrack.readyState === 'live' && videoTrack.enabled) {
        try {
          const bitmap = await imageCapture.grabFrame();
          if (bitmap && bitmap.width > 0 && bitmap.height > 0) {
            grabFailCount = 0;
            const res = drawSourceToFrameCanvas(bitmap, bitmap.width, bitmap.height, needFullFrame);
            bitmap.close();
            return res;
          }
          if (bitmap) bitmap.close();
        } catch (e) {
          grabFailCount++;
          if (grabFailCount >= 2) {
            ensureHiddenVideoFallback();
          }
        }
      }

      // 2) Lazy fallback: draw from mounted <video> only if ImageCapture is unavailable/failed
      if (hiddenVideo && hiddenVideo.readyState >= 2 && hiddenVideo.videoWidth > 0 && hiddenVideo.videoHeight > 0) {
        return drawSourceToFrameCanvas(hiddenVideo, hiddenVideo.videoWidth, hiddenVideo.videoHeight, needFullFrame);
      }
      return null;
    }

    function updatePreviewCanvases(layout, expImg, charImg, expRes, charRes) {
      if (!previewOpen || !ui.previewExpCanvas || !ui.previewCharCanvas) return;

      const drawZoomed = (targetCanvas, roi, maxW, maxH) => {
        const scale = Math.min(maxW / roi.w, maxH / roi.h, 3.0);
        const dw = Math.max(1, Math.round(roi.w * scale));
        const dh = Math.max(1, Math.round(roi.h * scale));
        targetCanvas.width = dw;
        targetCanvas.height = dh;
        const ctx = targetCanvas.getContext('2d');
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(frameCanvas, roi.x, roi.y, roi.w, roi.h, 0, 0, dw, dh);
      };

      drawZoomed(ui.previewExpCanvas, layout.expRoi, 380, 44);
      drawZoomed(ui.previewCharCanvas, layout.charRoi, 320, 56);

      if (ui.previewMeta) {
        const modeTxt = layout.detected ? '자동 탐색됨' : '기본 위치(보정 권장)';
        const expTxt = expRes ? `${expRes.rawText} (${expRes.method})` : '미인식';
        const charTxt = charRes && charRes.level !== null ? `Lv.${charRes.level} ${charRes.nickname || '-'}` : '미인식';
        const fillTxt = layout.bar && layout.bar.fillConfident ? ` · 게이지 ${layout.bar.fillRatio.toFixed(1)}%` : '';
        ui.previewMeta.textContent =
          `캡처 ${layout.frameW}×${layout.frameH} (${modeTxt}${fillTxt}) · EXP: ${expTxt} · 캐릭터: ${charTxt}`;
      }
    }

    async function processTick() {
      if (!active || busy) return;
      busy = true;
      try {
        const nextFrameNum = frameCount + 1;
        const wantRelocate = !lastLayout
          || !lastLayout.detected
          || (nextFrameNum % 20 === 0)
          || filter.unreadableStreak >= 2;

        const frame = await grabCurrentFrame(wantRelocate);
        if (!frame) return;

        frameCount = nextFrameNum;
        const needRelocate = wantRelocate
          || lastLayout.frameW !== frame.w
          || lastLayout.frameH !== frame.h;

        if (needRelocate) {
          const fullImg = frameCtx.getImageData(0, 0, frame.w, frame.h);
          lastLayout = detectHudLayout(fullImg, frame.w, frame.h, prefs.manualAdjust);
        }

        const layout = lastLayout;
        const expRoi = layout.expRoi;
        const charRoi = layout.charRoi;
        const expImg = frameCtx.getImageData(expRoi.x, expRoi.y, expRoi.w, expRoi.h);
        const charImg = frameCtx.getImageData(charRoi.x, charRoi.y, charRoi.w, charRoi.h);

        // 1) Read EXP % via ultra-fast MapleStory 5x7 bitmap matcher
        const barFillConfident = Boolean(layout.bar && layout.bar.fillConfident && typeof layout.bar.fillRatio === 'number');
        const fillRef = barFillConfident ? layout.bar.fillRatio : null;
        let expRes = parseExpPercentBitmap(expImg, expRoi.w, expRoi.h, fillRef);
        const expAmbiguous = Boolean(expRes && (expRes.minDigitScore < 0.80 || (typeof expRes.minMargin === 'number' && expRes.minMargin < 0.03)));
        const expFillMismatch = Boolean(
          expRes && barFillConfident && Math.abs(expRes.percent - layout.bar.fillRatio) > 5.5 && expRes.percent > 2.5 && expRes.percent < 97.5
        );

        // Fallback to Tesseract OCR if bitmap failed, had low confidence/margin, or disagreed with visual bar fill
        if ((!expRes || expAmbiguous || expFillMismatch) && ocrReady && ocrWorker) {
          const expCanvas = createExpOcrCanvas(expImg, expRoi.w, expRoi.h);
          await ocrWorker.setParameters({
            tessedit_pageseg_mode: '7',
            tessedit_char_whitelist: '0123456789.,%[] '
          });
          const res = await ocrWorker.recognize(expCanvas);
          const ocrExp = parseExpPercentFromOcr(res && res.data ? res.data.text : '', fillRef);
          if (ocrExp) {
            if (!expRes || expFillMismatch || expAmbiguous || (barFillConfident && Math.abs(ocrExp.percent - layout.bar.fillRatio) < Math.abs(expRes.percent - layout.bar.fillRatio))) {
              expRes = ocrExp;
            }
          } else if (expFillMismatch || expAmbiguous) {
            // Discard ambiguous/mismatched bitmap read instead of risking a false high digit
            expRes = null;
          }
        } else if (expFillMismatch || expAmbiguous) {
          expRes = null;
        }

        // 2) Read Lv.XXX + Nickname (skip Tesseract when visual fingerprint unchanged!)
        const charPrep = preprocessCharRoi(charImg, charRoi.w, charRoi.h);
        const now = Date.now();
        const fpSim = lastCharFp ? compareFingerprints(lastCharFp, charPrep.fingerprint) : 0;
        const nearLevelUp = Boolean(
          expRes && lastReading && lastReading.pct !== null &&
          ((lastReading.pct >= 98.5 && expRes.percent <= 2.0) || Math.abs(expRes.percent - lastReading.pct) > 50)
        );
        const canReuseChar = Boolean(
          lastCharVerified &&
          charPrep.hasText &&
          fpSim >= 0.95 &&
          !nearLevelUp &&
          (now - lastCharVerified.ts) < CHAR_REVERIFY_MS
        );

        let charRes = { level: null, nickname: '', rawText: '' };
        if (canReuseChar) {
          charRes = { level: lastCharVerified.lv, nickname: lastCharVerified.nick, rawText: 'cached' };
        } else if (charPrep.hasText && ocrReady && ocrWorker) {
          await ocrWorker.setParameters({
            tessedit_pageseg_mode: '7',
            tessedit_char_whitelist: ''
          });
          const res = await ocrWorker.recognize(charPrep.canvas);
          charRes = parseLevelAndNickname(res && res.data ? res.data.text : '');
          if (charRes.level !== null && charRes.nickname) {
            lastCharFp = charPrep.fingerprint;
            lastCharVerified = { lv: charRes.level, nick: charRes.nickname, ts: now };
          }
        }

        updatePreviewCanvases(layout, expImg, charImg, expRes, charRes);

        const prevLocked = filter.lockedNickname;
        const simState = bridge && bridge.getCharacterState ? bridge.getCharacterState() : { hasLevel: false, level: null, percent: 0 };

        const reading = {
          lv: charRes.level,
          pct: expRes ? expRes.percent : null,
          nick: charRes.nickname,
          fp: charPrep.hasText ? charPrep.fingerprint : null,
          fillRatio: layout.bar ? layout.bar.fillRatio : null,
          fillConfident: Boolean(layout.bar && layout.bar.fillConfident)
        };

        const outcome = filter.process(reading, simState);

        // Persist newly auto-locked nickname
        if (!prevLocked && filter.lockedNickname) {
          prefs.lockedNickname = filter.lockedNickname;
          saveTrackerPrefs(prefs);
          if (bridge && bridge.showToast) {
            bridge.showToast(`관아 캐릭터 "${filter.lockedNickname}" 자동 지정 완료! 이제 이 캐릭터만 추적합니다.`, 'success');
          }
        }

        if (outcome.status === 'unmatched-char' && outcome.unmatchedCandidate) {
          lastUnmatched = outcome.unmatchedCandidate;
          lastAltReading = null;
        } else if (outcome.status === 'alt-paused') {
          lastAltReading = { lv: reading.lv, nick: reading.nick, fp: reading.fp };
          lastUnmatched = null;
        } else if (outcome.status === 'applied' || outcome.status === 'tracking') {
          lastAltReading = null;
          lastUnmatched = null;
          lastReading = {
            lv: reading.lv,
            pct: reading.pct,
            nick: filter.lockedNickname || reading.nick,
            method: expRes ? expRes.method : '',
            fillRatio: reading.fillRatio,
            ts: now
          };
        }

        if (outcome.apply && bridge && bridge.applyCharacter) {
          bridge.applyCharacter(outcome.apply.lv, outcome.apply.pct, {
            isLevelUp: outcome.apply.isLevelUp,
            isCorrection: Boolean(outcome.apply.isCorrection)
          });
        }

        if (outcome.status !== 'transient-skip') {
          uiStatus = outcome.status;
          uiDetail = outcome.detail || '';
        }
        renderUI();
      } catch (err) {
        // Never crash the polling loop on a transient frame error
      } finally {
        busy = false;
      }
    }

    return {
      mountUI,
      start,
      stop,
      isActive: () => active,
      getCurrentPollIntervalMs: () => (bgTimer ? bgTimer.getIntervalMs() : 0),
      syncAvailability: () => renderUI(),
      notifyManualCharacterConfirm: () => filter.notifyManualOverride(),
      hasSeenTip: () => Boolean(prefs.tipSeen),
      markTipSeen: () => {
        if (!prefs.tipSeen) {
          prefs.tipSeen = true;
          saveTrackerPrefs(prefs);
        }
      }
    };
  }

  // Export clean API for both index.html and automated verification tests
  global.QuanahScreenTracker = {
    TRACKER_STORAGE_KEY,
    isScreenShareSupported,
    matchesSavedCharacter,
    createController,
    TrackerStateFilter,
    vision: {
      detectHudLayout,
      parseExpPercentBitmap,
      parseExpPercentFromOcr,
      createExpOcrCanvas,
      preprocessCharRoi,
      compareFingerprints,
      parseLevelAndNickname,
      compareNicknames
    }
  };
})(typeof window !== 'undefined' ? window : globalThis);
