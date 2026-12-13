/**
 * Right-to-left text (Urdu, Arabic captions, plan C20b): two fixes to
 * Fabric 7, for text whose `direction` is "rtl" (left-to-right text and text
 * on a path are left exactly as Fabric does them).
 *
 * KEEP IN SYNC: this file is identical in
 *   apps/api/src/lib/rtlText.ts                  (the server render)
 *   apps/web/components/app/editor/rtlText.ts    (the editor)
 * No imports; install it once on Fabric's text and textbox classes.
 *
 * 1. **Widths.** Fabric measures text letter by letter (in pairs), which
 *    suits Latin but not joined scripts: a Nastaliq (Urdu) word drawn joined
 *    is far wider than its letters measured apart (about 20% in Chrome), so
 *    lines wrapped too late, sat off centre and spilled out of their box.
 *    Words and lines are measured whole with the real text shaper, and the
 *    letter boxes scaled to match.
 * 2. **Line backgrounds** ("Dark box" / "Brand box" captions): Fabric mirrors
 *    them twice, shifting each box right by the line's empty space (a short
 *    last line's box lands far from its words). They're mirrored once.
 */

type Ctx = { fillStyle: unknown; fillRect: (x: number, y: number, w: number, h: number) => void };
type CharBox = { left: number; width: number; kernedWidth: number };
type TextLike = any;

type MeasureCtx = { font: string; textBaseline: string; measureText: (s: string) => { width: number } };

/**
 * Install both fixes. `makeContext` gives a 2D context to measure with (a
 * canvas element in the browser, a Skia canvas on the server).
 */
export function patchRtlText(TextClass: { prototype: TextLike }, TextboxClass: { prototype: TextLike }, makeContext: () => MeasureCtx) {
  const proto = TextClass.prototype;
  if (proto.__rtlFixed) return;
  let measurer: MeasureCtx | null = null;
  const widths = new Map<string, number>();
  /** The width of a run drawn joined, in the object's font at its size. */
  const shaped = (o: TextLike, text: string): number => {
    const font: string = o._getFontDeclaration(o, true);
    const key = `${font}|${text}`;
    let w = widths.get(key);
    if (w === undefined) {
      measurer = measurer ?? makeContext();
      o._setTextStyles(measurer, o, true);
      w = measurer.measureText(text).width;
      if (widths.size > 5000) widths.clear();
      widths.set(key, w);
    }
    return (w * o.fontSize) / o.CACHE_FONT_SIZE;
  };
  // Only plain right-to-left text: no path, no letter spacing, no per-letter styles (captions never have them).
  // (Fabric's own per-line style check can't be used here: it breaks while a textbox is wrapping.)
  const rtl = (o: TextLike) => o.direction === "rtl" && !o.path && o.charSpacing === 0 && (!o.styles || Object.keys(o.styles).length === 0);

  // 1. Whole lines: the letter boxes scaled so the line is as wide as it's drawn.
  const measureLine = proto._measureLine;
  proto._measureLine = function (this: TextLike, lineIndex: number) {
    const info = measureLine.call(this, lineIndex);
    if (!rtl(this) || !info.width) return info;
    const real = shaped(this, this._textLines[lineIndex].join(""));
    const k = real / info.width;
    if (!Number.isFinite(k) || Math.abs(k - 1) < 0.002) return info;
    for (const b of (this.__charBounds[lineIndex] ?? []) as (CharBox & { height: number })[]) {
      b.left *= k;
      b.width *= k;
      b.kernedWidth *= k;
    }
    info.width = real;
    return info;
  };
  // Whole words, so a textbox wraps where the joined line really ends.
  const measureWord = TextboxClass.prototype._measureWord;
  TextboxClass.prototype._measureWord = function (this: TextLike, word: string[], lineIndex: number, charOffset = 0) {
    if (!rtl(this)) return measureWord.call(this, word, lineIndex, charOffset);
    return shaped(this, word.join(""));
  };

  // 2. Line backgrounds mirrored once.
  const original = proto._renderTextLinesBackground;
  proto._renderTextLinesBackground = function (this: TextLike, ctx: Ctx) {
    if (this.direction !== "rtl" || this.path) return original.call(this, ctx);
    if (!this.textBackgroundColor && !this.styleHas("textBackgroundColor")) return;
    const originalFill = ctx.fillStyle;
    const leftOffset: number = this._getLeftOffset();
    let lineTopOffset: number = this._getTopOffset();
    for (let i = 0, len = this._textLines.length; i < len; i++) {
      const heightOfLine: number = this.getHeightOfLine(i);
      if (!this.textBackgroundColor && !this.styleHas("textBackgroundColor", i)) {
        lineTopOffset += heightOfLine;
        continue;
      }
      const lineLeftOffset: number = this._getLineLeftOffset(i);
      const bgHeight: number = this.getHeightOfLineImpl(i);
      // Boxes are measured from the line's right edge, leftwards (leftOffset + lineLeftOffset is that edge).
      const fill = (color: unknown, boxStart: number, boxWidth: number) => {
        if (!color) return;
        ctx.fillStyle = color;
        ctx.fillRect(leftOffset + lineLeftOffset - boxStart - boxWidth, lineTopOffset, boxWidth, bgHeight);
      };
      let boxWidth = 0;
      let boxStart = 0;
      let lastColor: unknown = this.getValueOfPropertyAt(i, 0, "textBackgroundColor");
      let currentColor: unknown = lastColor;
      const chars: CharBox[] = this.__charBounds[i] ?? [];
      for (let j = 0; j < this._textLines[i].length; j++) {
        const charBox = chars[j];
        if (!charBox) continue;
        currentColor = this.getValueOfPropertyAt(i, j, "textBackgroundColor");
        if (currentColor !== lastColor) {
          fill(lastColor, boxStart, boxWidth);
          boxStart = charBox.left;
          boxWidth = charBox.width;
          lastColor = currentColor;
        } else boxWidth += charBox.kernedWidth;
      }
      fill(currentColor, boxStart, boxWidth);
      lineTopOffset += heightOfLine;
    }
    ctx.fillStyle = originalFill;
    this._removeShadow(ctx);
  };
  proto.__rtlFixed = true;
}
