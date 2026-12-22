import { ViewPlugin, type EditorView, type ViewUpdate } from "@codemirror/view";

/**
 * 光标的垂直对齐。
 *
 * CodeMirror 给的光标框就是这一行的**字体盒**（主字体的 ascent + descent），而汉字由系统字体
 * 补字，墨迹在字体盒里偏上还是偏下、偏多少，取决于系统：Windows 上约偏上 9%，macOS（宋体）约 5%。
 * 所以偏移量从当前字体现量，不写死。结果用百分比：`translateY` 的百分比按光标自身高度算，
 * 各级标题、各种字号下都成立。
 */
export type GlyphMetrics = Pick<
  TextMetrics,
  "actualBoundingBoxAscent" | "actualBoundingBoxDescent" | "fontBoundingBoxAscent" | "fontBoundingBoxDescent"
>;

/** 让光标中心对准汉字墨迹中心要移动的距离，占光标高度的百分比（负数是上移）。 */
export function caretShiftPercent(glyph: GlyphMetrics): number {
  const inkCenter = (glyph.actualBoundingBoxDescent - glyph.actualBoundingBoxAscent) / 2;
  const boxCenter = (glyph.fontBoundingBoxDescent - glyph.fontBoundingBoxAscent) / 2;
  const boxHeight = glyph.fontBoundingBoxAscent + glyph.fontBoundingBoxDescent;
  return ((inkCenter - boxCenter) / boxHeight) * 100;
}

/** 量字用大字号，避开小字号下字体盒取整的误差。 */
const PROBE_FONT_SIZE = "200px";

function measureGlyph(fontFamily: string): GlyphMetrics {
  const context = document.createElement("canvas").getContext("2d");
  if (!context) throw new Error("无法创建 2D 画布，量不到字体度量");
  context.font = `${PROBE_FONT_SIZE} ${fontFamily}`;
  return context.measureText("国");
}

export const caretAlignment = ViewPlugin.fromClass(
  class {
    private family = "";
    private readonly onFontsLoaded = () => {
      this.family = "";
      this.schedule();
    };

    constructor(private readonly view: EditorView) {
      document.fonts.addEventListener("loadingdone", this.onFontsLoaded);
      this.schedule();
    }

    update(update: ViewUpdate) {
      if (update.geometryChanged) this.schedule();
    }

    destroy() {
      document.fonts.removeEventListener("loadingdone", this.onFontsLoaded);
    }

    private schedule() {
      this.view.requestMeasure({
        key: this,
        read: (view) => getComputedStyle(view.contentDOM).fontFamily,
        write: (family, view) => {
          if (family === this.family) return;
          this.family = family;
          view.dom.style.setProperty("--caret-shift", `${caretShiftPercent(measureGlyph(family)).toFixed(2)}%`);
        },
      });
    }
  },
);

/**
 * 图片这类比文字高的行内 widget 会把自己的整个高度报成光标高度。放一个空的行内元素当「支柱」：
 * 它没有宽度、不参与换行，但它的盒子就是这一行文字的字体盒，光标照它取高度和位置。
 */
export function createCaretStrut(): HTMLElement {
  const strut = document.createElement("span");
  strut.className = "md-caret-strut";
  strut.setAttribute("aria-hidden", "true");
  return strut;
}

/** widget 左缘（`atEnd` 为右缘）的光标矩形：横向贴着 `box`，纵向取支柱。 */
export function caretRectBeside(
  box: Pick<DOMRect, "left" | "right">,
  strut: Pick<DOMRect, "top" | "bottom">,
  atEnd: boolean,
): { left: number; right: number; top: number; bottom: number } {
  const x = atEnd ? box.right : box.left;
  return { left: x, right: x, top: strut.top, bottom: strut.bottom };
}
