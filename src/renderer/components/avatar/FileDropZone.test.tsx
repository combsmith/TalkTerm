// @vitest-environment jsdom
import { render, screen, fireEvent, createEvent } from '@testing-library/react';
import { describe, it, expect, vi } from 'vitest';
import { FileDropZone, SUPPORTED_UPLOAD_EXTENSIONS, isSupportedUploadPath } from './FileDropZone';

describe('SUPPORTED_UPLOAD_EXTENSIONS and isSupportedUploadPath', () => {
  it('exports the supported upload extensions', () => {
    expect(SUPPORTED_UPLOAD_EXTENSIONS).toEqual(['.pdf', '.txt', '.md', '.docx', '.csv', '.json']);
  });

  it('accepts supported extensions case-insensitively', () => {
    expect(isSupportedUploadPath('/docs/report.pdf')).toBe(true);
    expect(isSupportedUploadPath('/docs/REPORT.PDF')).toBe(true);
    expect(isSupportedUploadPath('/docs/notes.txt')).toBe(true);
    expect(isSupportedUploadPath('/docs/readme.Md')).toBe(true);
    expect(isSupportedUploadPath('C:\\Users\\demo\\proposal.DOCX')).toBe(true);
    expect(isSupportedUploadPath('/data/metrics.csv')).toBe(true);
    expect(isSupportedUploadPath('/data/config.JSON')).toBe(true);
  });

  it('rejects unsupported extensions, extensionless paths, and dotfiles', () => {
    expect(isSupportedUploadPath('/docs/image.png')).toBe(false);
    expect(isSupportedUploadPath('/docs/script.exe')).toBe(false);
    expect(isSupportedUploadPath('/docs/noext')).toBe(false);
    expect(isSupportedUploadPath('/dir.pdf/noext')).toBe(false);
    expect(isSupportedUploadPath('/docs/.pdf')).toBe(false);
    expect(isSupportedUploadPath('.md')).toBe(false);
  });
});

describe('FileDropZone', () => {
  it('renders children', () => {
    render(
      <FileDropZone onFilesDropped={vi.fn()}>
        <div>Content</div>
      </FileDropZone>,
    );
    expect(screen.getByText('Content')).toBeInTheDocument();
  });

  it('has data-testid for targeting', () => {
    render(
      <FileDropZone onFilesDropped={vi.fn()}>
        <div>Content</div>
      </FileDropZone>,
    );
    expect(screen.getByTestId('file-drop-zone')).toBeInTheDocument();
  });

  it('adds drag-active ring class on dragover', () => {
    render(
      <FileDropZone onFilesDropped={vi.fn()}>
        <div>Content</div>
      </FileDropZone>,
    );
    const dropZone = screen.getByTestId('file-drop-zone');
    fireEvent.dragOver(dropZone);
    expect(dropZone.className).toContain('ring-2');
  });

  it('removes drag-active ring class on dragleave', () => {
    render(
      <FileDropZone onFilesDropped={vi.fn()}>
        <div>Content</div>
      </FileDropZone>,
    );
    const dropZone = screen.getByTestId('file-drop-zone');
    fireEvent.dragOver(dropZone);
    fireEvent.dragLeave(dropZone);
    expect(dropZone.className).not.toContain('ring-2');
  });

  it('calls onFilesDropped with paths when files with non-empty paths are dropped', () => {
    const onFilesDropped = vi.fn();
    render(
      <FileDropZone onFilesDropped={onFilesDropped}>
        <div>Content</div>
      </FileDropZone>,
    );
    const dropZone = screen.getByTestId('file-drop-zone');

    const dropEvt = createEvent.drop(dropZone);
    Object.defineProperty(dropEvt, 'dataTransfer', {
      value: { files: [{ path: '/path/to/file.txt', name: 'file.txt' }] },
    });
    fireEvent(dropZone, dropEvt);

    expect(onFilesDropped).toHaveBeenCalledWith(['/path/to/file.txt']);
  });

  it('does not call onFilesDropped when all dropped file paths are empty', () => {
    const onFilesDropped = vi.fn();
    render(
      <FileDropZone onFilesDropped={onFilesDropped}>
        <div>Content</div>
      </FileDropZone>,
    );
    const dropZone = screen.getByTestId('file-drop-zone');

    const dropEvt = createEvent.drop(dropZone);
    Object.defineProperty(dropEvt, 'dataTransfer', {
      value: { files: [{ path: '', name: 'file.txt' }] },
    });
    fireEvent(dropZone, dropEvt);

    expect(onFilesDropped).not.toHaveBeenCalled();
  });

  it('handles null dataTransfer gracefully without throwing', () => {
    const onFilesDropped = vi.fn();
    render(
      <FileDropZone onFilesDropped={onFilesDropped}>
        <div>Content</div>
      </FileDropZone>,
    );
    const dropZone = screen.getByTestId('file-drop-zone');

    const dropEvt = createEvent.drop(dropZone);
    Object.defineProperty(dropEvt, 'dataTransfer', {
      value: null,
    });
    fireEvent(dropZone, dropEvt);

    expect(onFilesDropped).not.toHaveBeenCalled();
  });

  it('shows overlay badge while dragging and hides it on dragleave and drop', () => {
    render(
      <FileDropZone onFilesDropped={vi.fn()}>
        <div>Content</div>
      </FileDropZone>,
    );
    const dropZone = screen.getByTestId('file-drop-zone');
    const badgeText = 'Drop supported files (.pdf, .txt, .md, .docx, .csv, .json)';

    expect(screen.queryByText(badgeText)).not.toBeInTheDocument();

    fireEvent.dragOver(dropZone);
    expect(screen.getByText(badgeText)).toBeInTheDocument();

    fireEvent.dragLeave(dropZone);
    expect(screen.queryByText(badgeText)).not.toBeInTheDocument();

    fireEvent.dragOver(dropZone);
    expect(screen.getByText(badgeText)).toBeInTheDocument();

    const dropEvt = createEvent.drop(dropZone);
    Object.defineProperty(dropEvt, 'dataTransfer', {
      value: { files: [{ path: '/path/to/doc.pdf', name: 'doc.pdf' }] },
    });
    fireEvent(dropZone, dropEvt);
    expect(screen.queryByText(badgeText)).not.toBeInTheDocument();
  });

  it('splits dropped files into supported and unsupported callbacks', () => {
    const onFilesDropped = vi.fn();
    const onUnsupportedFiles = vi.fn();
    render(
      <FileDropZone onFilesDropped={onFilesDropped} onUnsupportedFiles={onUnsupportedFiles}>
        <div>Content</div>
      </FileDropZone>,
    );
    const dropZone = screen.getByTestId('file-drop-zone');

    const dropEvt = createEvent.drop(dropZone);
    Object.defineProperty(dropEvt, 'dataTransfer', {
      value: {
        files: [
          { path: '/path/to/report.PDF', name: 'report.PDF' },
          { path: '/path/to/photo.png', name: 'photo.png' },
          { path: 'C:\\temp\\archive.zip', name: 'archive.zip' },
          { path: '', name: 'ignored.txt' },
          { path: '/path/to/notes.md', name: 'notes.md' },
        ],
      },
    });
    fireEvent(dropZone, dropEvt);

    expect(onFilesDropped).toHaveBeenCalledWith(['/path/to/report.PDF', '/path/to/notes.md']);
    expect(onUnsupportedFiles).toHaveBeenCalledWith(['photo.png', 'archive.zip']);
  });

  it('calls only onUnsupportedFiles when all non-empty dropped files are unsupported', () => {
    const onFilesDropped = vi.fn();
    const onUnsupportedFiles = vi.fn();
    render(
      <FileDropZone onFilesDropped={onFilesDropped} onUnsupportedFiles={onUnsupportedFiles}>
        <div>Content</div>
      </FileDropZone>,
    );
    const dropZone = screen.getByTestId('file-drop-zone');

    const dropEvt = createEvent.drop(dropZone);
    Object.defineProperty(dropEvt, 'dataTransfer', {
      value: {
        files: [{ path: '/path/to/trailing/', name: 'folder-name' }],
      },
    });
    fireEvent(dropZone, dropEvt);

    expect(onFilesDropped).not.toHaveBeenCalled();
    expect(onUnsupportedFiles).toHaveBeenCalledWith(['folder-name']);
  });

  it('does not throw when unsupported files are dropped without onUnsupportedFiles', () => {
    const onFilesDropped = vi.fn();
    render(
      <FileDropZone onFilesDropped={onFilesDropped}>
        <div>Content</div>
      </FileDropZone>,
    );
    const dropZone = screen.getByTestId('file-drop-zone');

    const dropEvt = createEvent.drop(dropZone);
    Object.defineProperty(dropEvt, 'dataTransfer', {
      value: {
        files: [{ path: '/path/to/binary.exe', name: 'binary.exe' }],
      },
    });

    expect(() => {
      fireEvent(dropZone, dropEvt);
    }).not.toThrow();
    expect(onFilesDropped).not.toHaveBeenCalled();
  });
});
