import { describe, expect, it } from "vitest";
import { caretRectBeside, caretShiftPercent } from "./caret";

const metrics = (inkAscent: number, inkDescent: number, boxAscent: number, boxDescent: number) => ({
  actualBoundingBoxAscent: inkAscent,
  actualBoundingBoxDescent: inkDescent,
  fontBoundingBoxAscent: boxAscent,
  fontBoundingBoxDescent: boxDescent,
});

describe("光标对准汉字墨迹", () => {
  it("墨迹与字体盒同心时不移动", () => {
    expect(caretShiftPercent(metrics(80, 20, 80, 20))).toBe(0);
  });

  it("墨迹整体偏上就上移同样的比例", () => {
    expect(caretShiftPercent(metrics(90, 10, 80, 20))).toBeCloseTo(-10);
  });

  it("结果是比例，与字号无关", () => {
    expect(caretShiftPercent(metrics(180, 14, 160, 40))).toBeCloseTo(caretShiftPercent(metrics(90, 7, 80, 20)));
  });
});

describe("图片旁的光标", () => {
  const image = { left: 100, right: 420 };
  const strut = { top: 70, bottom: 86 };

  it("横向贴图片边缘，高度取这一行的文字", () => {
    expect(caretRectBeside(image, strut, false)).toEqual({ left: 100, right: 100, top: 70, bottom: 86 });
    expect(caretRectBeside(image, strut, true)).toEqual({ left: 420, right: 420, top: 70, bottom: 86 });
  });
});
