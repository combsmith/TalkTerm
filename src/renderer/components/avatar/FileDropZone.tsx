import { useState, useCallback, type ReactElement, type DragEvent } from 'react';

export const SUPPORTED_UPLOAD_EXTENSIONS = [
  '.pdf',
  '.txt',
  '.md',
  '.docx',
  '.csv',
  '.json',
] as const;

function extractFileName(filePath: string): string {
  const lastSlash = Math.max(filePath.lastIndexOf('/'), filePath.lastIndexOf('\\'));
  return lastSlash === -1 ? filePath : filePath.slice(lastSlash + 1);
}

export function isSupportedUploadPath(filePath: string): boolean {
  const fileName = extractFileName(filePath).toLowerCase();
  const dotIndex = fileName.lastIndexOf('.');
  if (dotIndex <= 0) {
    return false;
  }
  const ext = fileName.slice(dotIndex);
  return (SUPPORTED_UPLOAD_EXTENSIONS as readonly string[]).includes(ext);
}

interface FileDropZoneProps {
  onFilesDropped: (paths: string[]) => void;
  onUnsupportedFiles?: (fileNames: string[]) => void;
  children: ReactElement;
}

export function FileDropZone({
  onFilesDropped,
  onUnsupportedFiles,
  children,
}: FileDropZoneProps): ReactElement {
  const [isDragging, setIsDragging] = useState(false);

  const handleDragOver = useCallback((e: DragEvent): void => {
    e.preventDefault();
    setIsDragging(true);
  }, []);

  const handleDragLeave = useCallback((): void => {
    setIsDragging(false);
  }, []);

  const handleDrop = useCallback(
    (e: DragEvent): void => {
      e.preventDefault();
      setIsDragging(false);
      const dataTransfer = e.dataTransfer as DataTransfer | null;
      if (dataTransfer === null) return;
      const files = Array.from(dataTransfer.files);
      const supportedPaths: string[] = [];
      const unsupportedNames: string[] = [];
      for (const file of files) {
        if (file.path === '') {
          continue;
        }
        if (isSupportedUploadPath(file.path)) {
          supportedPaths.push(file.path);
        } else {
          const baseName = extractFileName(file.path);
          unsupportedNames.push(baseName !== '' ? baseName : file.name);
        }
      }
      if (supportedPaths.length > 0) {
        onFilesDropped(supportedPaths);
      }
      if (unsupportedNames.length > 0) {
        onUnsupportedFiles?.(unsupportedNames);
      }
    },
    [onFilesDropped, onUnsupportedFiles],
  );

  return (
    <div
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className={`relative transition-colors ${isDragging ? 'ring-2 ring-primary ring-inset' : ''}`}
      data-testid="file-drop-zone"
    >
      {children}
      {isDragging && (
        <div
          className="pointer-events-none absolute inset-x-0 top-3 z-20 flex justify-center"
          role="status"
          aria-live="polite"
        >
          <span className="rounded-full bg-primary px-3 py-1 text-xs font-medium text-primary-foreground shadow">
            {`Drop supported files (${SUPPORTED_UPLOAD_EXTENSIONS.join(', ')})`}
          </span>
        </div>
      )}
    </div>
  );
}
