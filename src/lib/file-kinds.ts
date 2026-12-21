/** Predicates classifying workbench file types for native in-app rendering. */
export const isMarkdownFile = (p: string): boolean => /\.(md|markdown)$/i.test(p);
export const isHtmlFile = (p: string): boolean => /\.html?$/i.test(p);
export const isSvgFile = (p: string): boolean => /\.svg$/i.test(p);
export const isRasterImageFile = (p: string): boolean =>
  /\.(png|jpe?g|gif|webp|ico|avif|bmp)$/i.test(p);
export const isPdfFile = (p: string): boolean => /\.pdf$/i.test(p);
export const isVideoFile = (p: string): boolean => /\.(mp4|m4v|webm|mov|mkv)$/i.test(p);
export const isAudioFile = (p: string): boolean => /\.(mp3|wav|ogg|opus|m4a|flac|aac)$/i.test(p);
export const isBinaryPreviewFile = (p: string): boolean =>
  isRasterImageFile(p) || isPdfFile(p) || isVideoFile(p) || isAudioFile(p);
export const isNotebookFile = (p: string): boolean => /\.ipynb$/i.test(p);
export const isJsonlFile = (p: string): boolean => /\.(jsonl|ndjson)$/i.test(p);
export const isJsonFile = (p: string): boolean => /\.json$/i.test(p);
export const isCsvFile = (p: string): boolean => /\.(csv|tsv)$/i.test(p);
