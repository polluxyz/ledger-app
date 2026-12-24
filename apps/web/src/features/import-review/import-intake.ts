/** 匯入附件的拖曳與貼上事件。 */
type TransferEvent = Pick<Event, 'defaultPrevented' | 'preventDefault' | 'stopPropagation'>;
type FileDrag = TransferEvent & { dataTransfer: DataTransfer | null };
type FilePaste = TransferEvent & { clipboardData: DataTransfer | null };

const imageExtensions: Readonly<Record<string, string>> = {
  'image/png': 'png',
  'image/jpeg': 'jpg',
  'image/webp': 'webp',
};

function pastedFiles(clipboard: DataTransfer, onlyImages: boolean): File[] {
  const files = Array.from(clipboard.files ?? []).filter(
    (file) => !onlyImages || file.type.startsWith('image/'),
  );
  if (files.length) return files;
  // 有些瀏覽器只在 items 提供圖片。只讀一個來源，避免重複讀取同一次貼上。
  return Array.from(clipboard.items ?? [])
    .filter((item) => item.kind === 'file' && (!onlyImages || item.type.startsWith('image/')))
    .map((item) => item.getAsFile())
    .filter((file): file is File => file !== null);
}

export function importIntakeEvents(onFiles?: (files: File[]) => void, onlyImages = true) {
  function take(event: TransferEvent, files: File[]) {
    if (event.defaultPrevented || !onFiles || files.length === 0) return;
    event.preventDefault();
    event.stopPropagation();
    onFiles([...new Set(files)]);
  }
  return {
    onDragOver: (event: FileDrag) => {
      if (onFiles && event.dataTransfer?.types?.includes('Files')) event.preventDefault();
    },
    onDrop: (event: FileDrag) => {
      take(event, Array.from(event.dataTransfer?.files ?? []));
    },
    onPaste: (event: FilePaste) => {
      if (!onFiles || event.defaultPrevented || !event.clipboardData) return;
      const files = [...new Set(pastedFiles(event.clipboardData, onlyImages))].map((file) => {
        const extension = imageExtensions[file.type];
        // 匯入用副檔名辨別來源。剪貼簿有時只提供格式，沒有可用的檔名。
        if (!extension || /\.(png|jpe?g|webp)$/i.test(file.name)) return file;
        return new File([file], `貼上的圖片.${extension}`, {
          type: file.type,
          lastModified: file.lastModified,
        });
      });
      take(event, files);
    },
  };
}
