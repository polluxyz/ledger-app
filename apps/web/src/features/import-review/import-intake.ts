/** 兩個桌機入口共用的附件事件與一次性頁面交接。 */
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

interface ImportIntake {
  id: number;
  ledgerId: string;
  token: string;
  files: File[];
  expiry: ReturnType<typeof setTimeout>;
}

let pending: ImportIntake | undefined;
let nextId = 0;

export function importIntakeId(state: unknown): number | undefined {
  if (state && typeof state === 'object' && 'importIntakeId' in state) {
    const id = state.importIntakeId;
    if (typeof id === 'number') return id;
  }
}

export function discardImportIntake(id: number | undefined): void {
  if (pending && pending.id === id) {
    clearTimeout(pending.expiry);
    pending = undefined;
  }
}

export function stageImportIntake(ledgerId: string, token: string, files: File[]) {
  discardImportIntake(pending?.id);
  const id = ++nextId;
  // 瀏覽器的導覽紀錄只拿到編號。檔案留在這個頁面的記憶體，取用後即清除。
  const expiry = setTimeout(() => discardImportIntake(id), 60_000);
  pending = { id, ledgerId, token, files, expiry };
  return { importIntakeId: id };
}

export function readImportIntake(
  id: number | undefined,
  ledgerId: string | undefined,
  token: string | null,
): File[] | undefined {
  if (pending && pending.id === id && pending.ledgerId === ledgerId && pending.token === token)
    return pending.files;
}
