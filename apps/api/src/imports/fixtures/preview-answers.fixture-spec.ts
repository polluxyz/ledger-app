// 人工答案獨立於產生器。像素從左上角 (0, 0) 起算。
export const previewAnswers = {
  pdf: {
    file: 'hidden-text.pdf',
    pages: 1,
    size: [144, 64], // 以 72 DPI 輸出時的像素寬、高。
    visibleText: 'TOTAL 125.00',
    visibleTextRegion: { x: 32, y: 12, width: 96, height: 16 },
    hiddenText: 'DEMO-PDF-HIDDEN',
    hiddenTextRegion: { x: 8, y: 40, width: 120, height: 16 },
    whiteBackgroundSamples: [
      { at: [16, 20], rgba: [0, 0, 255, 255] },
      { at: [24, 50], rgba: [255, 255, 255, 255] },
    ],
  },
  png: {
    file: 'transparent.png',
    size: [8, 4],
    hiddenText: 'DEMO-PNG-HIDDEN',
    hiddenPixels: { x: 3, y: 0, width: 3, height: 4, rgba: [255, 0, 255, 0] },
    whiteBackgroundSamples: [
      { at: [1, 2], rgba: [0, 0, 255, 255] },
      { at: [4, 2], rgba: [255, 255, 255, 255] },
      { at: [6, 2], rgba: [255, 127, 127, 255] },
    ],
  },
  jpeg: {
    file: 'orientation-6.jpg',
    encodedSize: [64, 32],
    orientation: 6,
    size: [32, 64],
    hiddenText: 'DEMO-JPEG-HIDDEN',
    rgbTolerance: 12,
    whiteBackgroundSamples: [
      { sourceAt: [16, 8], at: [23, 16], rgba: [255, 0, 0, 255] },
      { sourceAt: [48, 8], at: [23, 48], rgba: [0, 255, 0, 255] },
      { sourceAt: [16, 24], at: [7, 16], rgba: [0, 0, 255, 255] },
      { sourceAt: [48, 24], at: [7, 48], rgba: [255, 255, 0, 255] },
    ],
  },
} as const;
